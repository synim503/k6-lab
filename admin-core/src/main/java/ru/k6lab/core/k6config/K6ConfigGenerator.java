package ru.k6lab.core.k6config;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import ru.k6lab.core.k6config.GeneratedConfig.OpPlan;
import ru.k6lab.core.k6config.GeneratedConfig.PreviewRow;
import ru.k6lab.core.k6config.GeneratedConfig.Warning;
import ru.k6lab.core.model.OperationSpec;
import ru.k6lab.core.model.OperationSpec.Mode;
import ru.k6lab.core.profile.StepPlan;
import ru.k6lab.core.profile.StepWindow;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * Детерминированная генерация конфига k6 (--config) из модели нагрузки и профиля: один scenario на операцию,
 * {@code exec}, stages (разгон и удержание каждой ступени), VU, gracefulStop, env, thresholds из SLA.
 * Одинаковый вход всегда даёт побайтово одинаковый JSON (операции сортируются по имени).
 * <p>
 * Не используется abortOnFail (в распределённом режиме он срабатывал бы на каждом генераторе отдельно);
 * системный тег scenario не переопределяется.
 */
public final class K6ConfigGenerator {

    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final Pattern SAFE_NAME = Pattern.compile("^[A-Za-z0-9_-]{1,64}$");
    private static final Pattern SAFE_FN = Pattern.compile("^[A-Za-z_$][A-Za-z0-9_$]*$");

    private K6ConfigGenerator() {
    }

    public static GeneratedConfig generate(ConfigInput in) {
        List<Warning> warnings = new ArrayList<>();
        List<OperationSpec> ops = in.operations().stream().filter(OperationSpec::enabled)
                .sorted(Comparator.comparing(OperationSpec::name)).toList();
        if (ops.isEmpty()) {
            throw new IllegalArgumentException("В модели нет включённых операций");
        }
        if (in.steps().isEmpty()) {
            throw new IllegalArgumentException("В профиле нет ступеней");
        }
        validate(ops, in);

        List<StepPlan> steps = in.steps();
        List<StepWindow> windows = StepWindow.of(steps);
        int totalSec = StepWindow.totalSec(steps);

        ObjectNode root = MAPPER.createObjectNode();
        ArrayNode sysTags = root.putArray("systemTags");
        ConfigInput.SYSTEM_TAGS.forEach(sysTags::add);
        ArrayNode stats = root.putArray("summaryTrendStats");
        ConfigInput.TREND_STATS.forEach(stats::add);
        ObjectNode scenarios = root.putObject("scenarios");
        ObjectNode thresholds = MAPPER.createObjectNode();

        List<OpPlan> plans = new ArrayList<>();
        for (OperationSpec op : ops) {
            OpPlan plan = !op.profileDriven() ? customScenario(op, in, scenarios, warnings)
                    : op.mode() == Mode.OPEN ? openScenario(op, in, scenarios, warnings)
                    : closedScenario(op, in, scenarios, warnings);
            if (plan != null) {
                plans.add(plan);
                // пороги k6 считаются за весь тест на каждом генераторе и без helper прогрев исключить не умеют (нет тега phase):
                // у сценария с прогревом они дали бы ложное «thresholds не выполнены», поэтому не задаются - SLA оценивает админка
                if (in.usesHelper() || warmupEndSec(op) == 0) {
                    addThresholds(op, in.usesHelper(), thresholds);
                }
            }
        }
        if (plans.isEmpty()) {
            throw new IllegalArgumentException("Все операции имеют нулевую интенсивность - нагрузки не будет");
        }
        root.set("thresholds", thresholds);

        return new GeneratedConfig(root, List.copyOf(warnings), List.copyOf(plans), windows, totalSec,
                preview(plans, steps, windows));
    }

    private static void validate(List<OperationSpec> ops, ConfigInput in) {
        if (!Double.isFinite(in.preAllocFactor()) || in.preAllocFactor() <= 0) {
            throw new IllegalArgumentException("Коэффициент preAllocatedVUs должен быть конечным положительным числом");
        }
        if (!Double.isFinite(in.maxVusFactor()) || in.maxVusFactor() <= 0) {
            throw new IllegalArgumentException("Коэффициент maxVUs должен быть конечным положительным числом");
        }
        java.util.Set<String> seen = new java.util.HashSet<>();
        for (OperationSpec op : ops) {
            if (!SAFE_NAME.matcher(op.name()).matches()) {
                throw new IllegalArgumentException("Имя операции «" + op.name()
                        + "»: допустимы латиница, цифры, _ и - (до 64 символов), т.к. имя становится scenario и тегом метрик");
            }
            if (!seen.add(op.name())) {
                throw new IllegalArgumentException("Имя операции «" + op.name() + "» повторяется");
            }
            if (op.execFn() == null || !SAFE_FN.matcher(op.execFn()).matches()) {
                throw new IllegalArgumentException("Операция «" + op.name() + "»: некорректное имя exec-функции");
            }
            validateExecutor(op);
            if (op.mode() == Mode.CLOSED && op.profileDriven()) {
                if (!in.usesHelper()) {
                    throw new IllegalArgumentException("Операция «" + op.name() + "»: закрытая модель запрещена без admin.js "
                            + "(pacing попал бы во время операции). Используйте op() из __admin/admin.js или откройте модель");
                }
                if (op.pacingMs() == null || op.pacingMs() <= 0) {
                    throw new IllegalArgumentException("Операция «" + op.name() + "»: для закрытой модели нужен pacing > 0");
                }
            }
            if (!Double.isFinite(op.ratePerSec()) || op.ratePerSec() < 0) {
                throw new IllegalArgumentException("Операция «" + op.name() + "»: интенсивность не может быть отрицательной");
            }
            if (!Double.isFinite(op.expectedDurationSec()) || op.expectedDurationSec() < 0) {
                throw new IllegalArgumentException("Операция «" + op.name() + "»: некорректная ожидаемая длительность");
            }
            if (op.profileDriven() && op.mode() == Mode.OPEN && op.expectedDurationSec() <= 0) {
                throw new IllegalArgumentException("Операция «" + op.name() + "»: укажите ожидаемую длительность (нужна для расчёта VU)");
            }
            if (op.slaPercentile() != 90 && op.slaPercentile() != 95 && op.slaPercentile() != 99) {
                throw new IllegalArgumentException("Операция «" + op.name() + "»: перцентиль SLA - 90, 95 или 99");
            }
            if (!Double.isFinite(op.slaThresholdMs()) || op.slaThresholdMs() <= 0) {
                throw new IllegalArgumentException("Операция «" + op.name() + "»: порог SLA должен быть конечным числом больше 0");
            }
            if (!Double.isFinite(op.maxErrorPct()) || op.maxErrorPct() < 0 || op.maxErrorPct() > 100) {
                throw new IllegalArgumentException("Операция «" + op.name() + "»: допустимая доля ошибок должна быть от 0 до 100%");
            }
            if (op.fixedLevelPct() != null && (!Double.isFinite(op.fixedLevelPct()) || op.fixedLevelPct() < 0)) {
                throw new IllegalArgumentException("Операция «" + op.name() + "»: фиксированный уровень нагрузки должен быть конечным неотрицательным числом");
            }
        }
    }

    // ------------------------------------------------------------------ открытая модель

    private static OpPlan openScenario(OperationSpec op, ConfigInput in, ObjectNode scenarios, List<Warning> warnings) {
        List<StepPlan> steps = in.steps();
        double[] rates = new double[steps.size()];
        for (int i = 0; i < rates.length; i++) {
            rates[i] = op.ratePerSec() * op.levelFor(steps.get(i).levelPct()) / 100.0;
        }
        double peak = 0;
        for (double r : rates) {
            peak = Math.max(peak, r);
        }
        if (peak <= 0) {
            warnings.add(new Warning("ZERO_RATE", op.name(), "Интенсивность операции равна нулю на всех ступенях - scenario не создаётся"));
            return null;
        }
        TimeUnitSelector.Selection sel = TimeUnitSelector.select(rates);
        if (!sel.withinTolerance()) {
            double[] actual = new double[rates.length];
            for (int i = 0; i < rates.length; i++) {
                actual[i] = sel.actualPerSec(i);
            }
            warnings.add(new Warning("ROUNDING", op.name(), String.format(java.util.Locale.ROOT,
                    "Интенсивность нельзя выразить целым rate с ошибкой не более 1%% (максимальная ошибка %.2f%%). "
                            + "Заданная на пике %.4f оп/сек, фактическая %.4f оп/сек", sel.maxErrorPct(), peak,
                    maxOf(actual))));
        }

        Long scPre = op.scenario().get("preAllocatedVUs") instanceof Number n ? n.longValue() : null;
        Long scMax = op.scenario().get("maxVUs") instanceof Number n ? n.longValue() : null;
        long pre = op.preAllocatedOverride() != null ? op.preAllocatedOverride()
                : scPre != null ? Math.max(1, scPre)
                : Math.max(1, ceil(peak * op.expectedDurationSec() * in.preAllocFactor()));
        // k6 делит VU между execution segments целыми числами: если VU меньше числа генераторов, часть сегментов остаётся без VU,
        // их генераторы ничего не выполняют и сразу завершаются (работают только первые). Поэтому минимум - по VU на генератор.
        if (op.preAllocatedOverride() == null && scPre == null) {
            pre = Math.max(pre, Math.max(1, in.generatorCount()));
        }
        long max = op.maxVusOverride() != null ? op.maxVusOverride()
                : scMax != null ? Math.max(1, scMax)
                : Math.max(pre, ceil(pre * in.maxVusFactor()));
        if (max < pre) {
            max = pre;
        }

        ObjectNode sc = scenarios.putObject(op.name());
        sc.put("executor", "ramping-arrival-rate");
        sc.put("startRate", steps.get(0).rampSec() == 0 ? sel.targets()[0] : 0);
        sc.put("timeUnit", sel.unitSec() + "s");
        sc.put("preAllocatedVUs", pre);
        sc.put("maxVUs", max);
        ArrayNode stages = sc.putArray("stages");
        for (int i = 0; i < steps.size(); i++) {
            StepPlan s = steps.get(i);
            stages.addObject().put("duration", s.rampSec() + "s").put("target", sel.targets()[i]);
            stages.addObject().put("duration", s.holdSec() + "s").put("target", sel.targets()[i]);
        }
        sc.put("gracefulStop", in.gracefulStopSec() + "s");
        applyProfileScenarioTiming(sc, op);
        putExec(sc, op);
        putEnvAndTags(sc, op, null);

        // предупреждение: меньше одной итерации за timeUnit на генератор
        if (in.generatorCount() > 1) {
            for (int i = 0; i < sel.targets().length; i++) {
                if (sel.targets()[i] > 0 && sel.targets()[i] < in.generatorCount()) {
                    warnings.add(new Warning("LOW_RATE_PER_GENERATOR", op.name(), "На ступени " + steps.get(i).no()
                            + " на генератор приходится меньше 1 итерации за " + sel.unitSec() + " с ("
                            + sel.targets()[i] + " на " + in.generatorCount() + " генераторов): нагрузка будет неравномерной"));
                    break;
                }
            }
        }
        long[] vus = new long[rates.length];
        double[] actual = new double[rates.length];
        for (int i = 0; i < rates.length; i++) {
            actual[i] = sel.actualPerSec(i);
            vus[i] = ceil(actual[i] * op.expectedDurationSec());
        }
        return new OpPlan(op.name(), Mode.OPEN, sel.unitSec(), sel.targets(), actual, vus, pre, max, peak);
    }

    // ------------------------------------------------------------------ свой сценарий (любой исполнитель k6)

    /** Поля сценария, общие для всех исполнителей. */
    private static final java.util.Set<String> COMMON_KEYS = java.util.Set.of("startTime", "gracefulStop", "env", "tags");

    /** Поля исполнителей k6 (без общих); для ramping-arrival-rate - только то, что можно менять поверх расчёта по профилю. */
    private static final Map<String, java.util.Set<String>> EXECUTOR_KEYS = Map.of(
            "constant-vus", java.util.Set.of("vus", "duration", "warmup"),
            "ramping-vus", java.util.Set.of("startVUs", "stages", "gracefulRampDown", "warmup"),
            "constant-arrival-rate", java.util.Set.of("rate", "timeUnit", "duration", "preAllocatedVUs", "maxVUs", "warmup"),
            "ramping-arrival-rate", java.util.Set.of("startRate", "timeUnit", "stages", "preAllocatedVUs", "maxVUs", "warmup"),
            "per-vu-iterations", java.util.Set.of("vus", "iterations", "maxDuration"),
            "shared-iterations", java.util.Set.of("vus", "iterations", "maxDuration"),
            "externally-controlled", java.util.Set.of("vus", "maxVUs", "duration"));

    /** Исполнители k6, которые поддерживает админка. */
    public static java.util.Set<String> executors() {
        java.util.Set<String> all = new java.util.LinkedHashSet<>();
        all.add(OperationSpec.PROFILE_EXECUTOR); // по умолчанию - первым
        all.addAll(new java.util.TreeSet<>(EXECUTOR_KEYS.keySet()));
        return all;
    }

    /** Допустимые поля сценария для исполнителя (общие + свои). */
    public static java.util.Set<String> scenarioKeys(String executor) {
        java.util.Set<String> keys = new java.util.TreeSet<>(COMMON_KEYS);
        if ("externally-controlled".equals(executor)) {
            // k6 отвергает поле gracefulStop у externally-controlled фатальной ошибкой парсинга конфига
            keys.remove("gracefulStop");
        }
        keys.addAll(EXECUTOR_KEYS.getOrDefault(executor, java.util.Set.of()));
        return keys;
    }

    public static void validateExecutor(OperationSpec op) {
        java.util.Set<String> own = EXECUTOR_KEYS.get(op.executor());
        if (own == null) {
            throw new IllegalArgumentException("Операция «" + op.name() + "»: неизвестный исполнитель «" + op.executor()
                    + "». Допустимые: " + String.join(", ", executors()));
        }
        validateFiniteScenarioNumbers(op.name(), op.scenario());
        if (op.profileDriven()) {
            // у сценария по профилю поверх расчёта можно менять только время старта/завершения, VU, env и теги
            java.util.Set<String> allowed = java.util.Set.of("startTime", "gracefulStop", "preAllocatedVUs", "maxVUs", "env", "tags");
            for (String k : op.scenario().keySet()) {
                if (!allowed.contains(k)) {
                    throw new IllegalArgumentException("Операция «" + op.name() + "»: поле «" + k + "» задаётся профилем нагрузки "
                            + "(интенсивность, разгон, удержание). Здесь можно: " + String.join(", ", new java.util.TreeSet<>(allowed))
                            + ". Для полного управления добавьте свои stages (или выберите другого исполнителя)");
                }
            }
            return;
        }
        java.util.Set<String> keys = scenarioKeys(op.executor());
        for (String k : op.scenario().keySet()) {
            if (!keys.contains(k)) {
                throw new IllegalArgumentException("Операция «" + op.name() + "»: поле «" + k + "» не поддерживается исполнителем "
                        + op.executor() + ". Допустимые: " + String.join(", ", keys));
            }
        }
        if (op.scenario().containsKey("warmup")) {
            validateWarmup(op);
        }
        validateCustomRequiredAndTypes(op);
    }

    private static void validateCustomRequiredAndTypes(OperationSpec op) {
        Map<String, Object> sc = op.scenario();
        String ex = op.executor();
        for (String k : List.of("startTime", "gracefulStop", "gracefulRampDown")) {
            if (sc.get(k) != null) {
                double sec = validTimingSec(sc.get(k));
                if (!Double.isFinite(sec) || sec < 0) {
                    throw new IllegalArgumentException("Операция «" + op.name() + "»: некорректное значение длительности «" + k + "»");
                }
            }
        }
        for (String k : List.of("timeUnit", "maxDuration")) {
            if (sc.get(k) != null) {
                double sec = validTimingSec(sc.get(k));
                if (!Double.isFinite(sec) || sec <= 0) {
                    throw new IllegalArgumentException("Операция «" + op.name() + "»: поле «" + k + "» должно быть положительной длительностью");
                }
            }
        }
        if (sc.get("vus") != null) {
            double v = parseScenarioDouble(sc.get("vus"));
            double minVus = "externally-controlled".equals(ex) ? 0.0 : 1.0;
            if (!Double.isFinite(v) || v < minVus) {
                throw new IllegalArgumentException("Операция «" + op.name() + "»: поле «vus» должно быть числом >= " + (int) minVus);
            }
        }
        for (String k : List.of("startVUs", "startRate")) {
            if (sc.get(k) != null) {
                double v = parseScenarioDouble(sc.get(k));
                if (!Double.isFinite(v) || v < 0) {
                    throw new IllegalArgumentException("Операция «" + op.name() + "»: поле «" + k + "» должно быть неотрицательным числом");
                }
            }
        }
        for (String k : List.of("preAllocatedVUs", "maxVUs")) {
            if (sc.get(k) != null) {
                double v = parseScenarioDouble(sc.get(k));
                double min = ("maxVUs".equals(k) && "externally-controlled".equals(ex)) ? 0.0 : 1.0;
                if (!Double.isFinite(v) || v < min) {
                    throw new IllegalArgumentException("Операция «" + op.name() + "»: поле «" + k + "» должно быть числом >= " + (int) min);
                }
            }
        }
        switch (ex) {
            case "constant-vus", "externally-controlled" -> {
                double dur = validTimingSec(sc.get("duration"));
                if (!Double.isFinite(dur) || dur <= 0) {
                    throw new IllegalArgumentException("Операция «" + op.name() + "»: для исполнителя " + ex
                            + " укажите положительную длительность (duration)");
                }
            }
            case "constant-arrival-rate" -> {
                double dur = validTimingSec(sc.get("duration"));
                if (!Double.isFinite(dur) || dur <= 0) {
                    throw new IllegalArgumentException("Операция «" + op.name()
                            + "»: для исполнителя constant-arrival-rate укажите положительную длительность (duration)");
                }
                double rate = parseScenarioDouble(sc.get("rate"));
                if (!Double.isFinite(rate) || rate <= 0) {
                    throw new IllegalArgumentException("Операция «" + op.name()
                            + "»: для исполнителя constant-arrival-rate укажите положительную интенсивность (rate)");
                }
            }
            case "ramping-vus", "ramping-arrival-rate" -> {
                if (!(sc.get("stages") instanceof List<?> stages) || stages.isEmpty()) {
                    throw new IllegalArgumentException("Операция «" + op.name() + "»: для исполнителя " + ex
                            + " укажите непустой список стадий (stages)");
                }
                double totalSec = 0;
                for (int i = 0; i < stages.size(); i++) {
                    if (!(stages.get(i) instanceof Map<?, ?> st)) {
                        throw new IllegalArgumentException("Операция «" + op.name() + "»: стадия #" + (i + 1) + " должна быть объектом {duration, target}");
                    }
                    double stDur = validTimingSec(st.get("duration"));
                    if (!Double.isFinite(stDur) || stDur < 0) {
                        throw new IllegalArgumentException("Операция «" + op.name() + "»: у стадии #" + (i + 1)
                                + " укажите корректную длительность (duration)");
                    }
                    double target = parseScenarioDouble(st.get("target"));
                    if (!Double.isFinite(target) || target < 0) {
                        throw new IllegalArgumentException("Операция «" + op.name() + "»: у стадии #" + (i + 1)
                                + " укажите неотрицательный target");
                    }
                    totalSec += stDur;
                }
                if (totalSec <= 0) {
                    throw new IllegalArgumentException("Операция «" + op.name()
                            + "»: суммарная длительность стадий (stages) должна быть больше 0");
                }
            }
            case "per-vu-iterations", "shared-iterations" -> {
                double iters = parseScenarioDouble(sc.get("iterations"));
                if (!Double.isFinite(iters) || iters < 1) {
                    throw new IllegalArgumentException("Операция «" + op.name() + "»: для исполнителя " + ex
                            + " укажите iterations >= 1");
                }
            }
            default -> {
            }
        }
    }

    private static double parseScenarioDouble(Object v) {
        if (v instanceof Number n) {
            return Double.isFinite(n.doubleValue()) ? n.doubleValue() : Double.NaN;
        }
        if (v instanceof String s && !s.isBlank()) {
            try {
                double parsed = Double.parseDouble(s.trim());
                return Double.isFinite(parsed) ? parsed : Double.NaN;
            } catch (NumberFormatException e) {
                return Double.NaN;
            }
        }
        return Double.NaN;
    }

    private static double validTimingSec(Object v) {
        if (v == null) {
            return Double.NaN;
        }
        if (v instanceof Number n) {
            return Double.isFinite(n.doubleValue()) ? n.doubleValue() / 1000.0 : Double.NaN;
        }
        if (v instanceof String s) {
            String trimmed = s.trim();
            if (trimmed.isEmpty()) {
                return Double.NaN;
            }
            if (trimmed.matches("[0-9]*\\.?[0-9]+")) {
                try {
                    double ms = Double.parseDouble(trimmed);
                    return Double.isFinite(ms) ? ms / 1000.0 : Double.NaN;
                } catch (NumberFormatException e) {
                    return Double.NaN;
                }
            }
            return ConfigDuration.parse(trimmed, Double.NaN);
        }
        return Double.NaN;
    }

    private static boolean isFractionalPositiveOrNonInteger(double v) {
        return (v > 0 && Math.round(v) == 0) || Math.abs(v - Math.rint(v)) > 1e-9;
    }

    private static void validateFiniteScenarioNumbers(String opName, Map<String, Object> map) {
        if (map == null) {
            return;
        }
        for (Map.Entry<String, Object> e : map.entrySet()) {
            checkFiniteValue(opName, e.getKey(), e.getValue());
        }
    }

    private static void checkFiniteValue(String opName, String field, Object val) {
        if (val instanceof Number n && !Double.isFinite(n.doubleValue())) {
            throw new IllegalArgumentException("Операция «" + opName + "»: некорректное числовое значение поля «" + field + "»");
        } else if (val instanceof Map<?, ?> m) {
            m.forEach((k, v) -> checkFiniteValue(opName, field + "." + k, v));
        } else if (val instanceof List<?> list) {
            for (int i = 0; i < list.size(); i++) {
                checkFiniteValue(opName, field + "[" + i + "]", list.get(i));
            }
        }
    }

    // ------------------------------------------------------------------ прогрев

    /**
     * Прогрев сценария - начальный отрезок времени: его длительность и (только у ramping-*) своя интенсивность первой стадией.
     * Исполнитель не меняется. Метрики прогрева помечаются тегом phase=warmup (helper admin.js, по переменной
     * {@link #WARMUP_END_ENV}), в итоги, SLA и пороги k6 они не попадают.
     */
    public static final int WARMUP_MIN_SEC = 5;
    public static final int WARMUP_MAX_SEC = 3600;
    /** Переменная окружения сценария: секунда теста (в мс), до которой идёт прогрев. */
    public static final String WARMUP_END_ENV = "K6LAB_WARMUP_END_MS";

    private static boolean ramping(String executor) {
        return executor.startsWith("ramping-");
    }

    private static void validateWarmup(OperationSpec op) {
        Object w = op.scenario().get("warmup");
        if (!(w instanceof Map<?, ?> m)) {
            throw new IllegalArgumentException("Операция «" + op.name() + "»: прогрев задаётся длительностью (у ramping-* ещё и интенсивностью)");
        }
        if (m.get("stages") != null) {
            // прогрев - первые N стадий сценария: исполнитель со стадиями, N не больше их числа
            int total = op.scenario().get("stages") instanceof List<?> l ? l.size() : 0;
            if (!ramping(op.executor()) || !(m.get("stages") instanceof Number n) || n.intValue() < 1 || n.intValue() > total) {
                throw new IllegalArgumentException("Операция «" + op.name() + "»: прогрев - это первые стадии сценария ramping-*, "
                        + "их число от 1 до " + total);
            }
            return;
        }
        double sec = warmupDurationSec(m.get("duration"));
        if (!Double.isFinite(sec) || sec < WARMUP_MIN_SEC || sec > WARMUP_MAX_SEC) {
            throw new IllegalArgumentException("Операция «" + op.name() + "»: длительность прогрева от 5 секунд до 1 часа, например 2m или 90s");
        }
        Object t = m.get("target");
        if (t != null && !ramping(op.executor())) {
            throw new IllegalArgumentException("Операция «" + op.name() + "»: интенсивность прогрева задаётся только у ramping-* "
                    + "(у " + op.executor() + " прогрев - первые " + String.valueOf(m.get("duration")) + " сценария на заданной нагрузке)");
        }
        if (t != null && (!(t instanceof Number n) || !Double.isFinite(n.doubleValue()) || n.doubleValue() <= 0)) {
            throw new IllegalArgumentException("Операция «" + op.name() + "»: интенсивность прогрева должна быть больше 0 ("
                    + (op.executor().contains("arrival") ? "итераций за интервал" : "VU") + ")");
        }
        Object extVal = m.get("extend");
        if (extVal != null && !(extVal instanceof Boolean)) {
            throw new IllegalArgumentException("Операция «" + op.name() + "»: поле warmup.extend должно быть boolean");
        }
        boolean extend = Boolean.TRUE.equals(extVal);
        // У сценариев с фиксированной длительностью (constant-*) без extend=true или ramping-* без собственного warmup.target прогрев не добавляет
        // стадий, а отрезается от начала самого сценария: если прогрев >= длительности сценария, на основную фазу не останется времени
        if (!ramping(op.executor()) && !extend && op.scenario().get("duration") != null) {
            double durSec = ConfigDuration.seconds(op.scenario().get("duration"), 0);
            if (durSec > 0 && sec >= durSec) {
                throw new IllegalArgumentException("Операция «" + op.name() + "»: длительность прогрева (" + Math.round(sec)
                        + " с) должна быть меньше длительности сценария (" + Math.round(durSec) + " с)");
            }
        } else if (ramping(op.executor()) && t == null && op.scenario().get("stages") instanceof List<?> stList && !stList.isEmpty()) {
            double stagesDur = 0;
            for (Object st : stList) {
                if (st instanceof Map<?, ?> sm) {
                    stagesDur += Math.max(0, ConfigDuration.seconds(sm.get("duration"), 0));
                }
            }
            if (stagesDur > 0 && sec >= stagesDur) {
                throw new IllegalArgumentException("Операция «" + op.name() + "»: длительность прогрева (" + Math.round(sec)
                        + " с) должна быть меньше суммарной длительности стадий сценария (" + Math.round(stagesDur) + " с)");
            }
        }
    }

    /** Параметры прогрева операции или null, если его нет. */
    private static Map<?, ?> warmOf(OperationSpec op) {
        return op.scenario().get("warmup") instanceof Map<?, ?> m && !op.profileDriven() ? m : null;
    }

    /** Секунда теста, когда у операции заканчивается прогрев (старт сценария + длительность прогрева); 0 - прогрева нет. */
    public static int warmupEndSec(OperationSpec op) {
        Map<?, ?> w = warmOf(op);
        if (w == null) {
            return 0;
        }
        double start = ConfigDuration.seconds(op.scenario().get("startTime"), 0);
        if (w.get("stages") instanceof Number n && op.scenario().get("stages") instanceof List<?> stages) {
            double sum = 0;
            for (int i = 0; i < Math.min(n.intValue(), stages.size()); i++) {
                sum += stages.get(i) instanceof Map<?, ?> st ? ConfigDuration.seconds(st.get("duration"), 0) : 0;
            }
            return (int) Math.round(start + sum);
        }
        return (int) Math.round(start + warmupDurationSec(w.get("duration")));
    }

    /** Интенсивность прогрева в оп/с (только ramping-arrival-rate со своей интенсивностью прогрева); иначе плана по оп/с нет - 0. */
    public static double warmupRatePerSec(OperationSpec op) {
        Map<?, ?> w = warmOf(op);
        if (w == null || !"ramping-arrival-rate".equals(op.executor())) {
            return 0;
        }
        Object t = w.get("target");
        if (w.get("stages") != null && op.scenario().get("stages") instanceof List<?> stages && !stages.isEmpty()
                && stages.get(0) instanceof Map<?, ?> first) {
            t = first.get("target"); // интенсивность первой стадии прогрева
        }
        if (!(t instanceof Number n)) {
            return 0;
        }
        double unit = ConfigDuration.seconds(op.scenario().getOrDefault("timeUnit", "1s"), 1);
        return unit > 0 ? n.doubleValue() / unit : 0;
    }

    /**
     * Своя интенсивность прогрева у ramping-*: первая стадия держит заданное значение, затем секундный переход к прежнему началу
     * сценария (если оно задано) и его собственные стадии. Исполнитель остаётся прежним.
     */
    private static void applyWarmup(OperationSpec op, ObjectNode sc, Map<?, ?> warm, int gens) {
        if (!ramping(op.executor())) {
            if (Boolean.TRUE.equals(warm.get("extend")) && sc.has("duration")) {
                double baseDur = ConfigDuration.seconds(sc.get("duration"), 0);
                long warmSec = Math.round(warmupDurationSec(warm.get("duration")));
                if (baseDur > 0 && warmSec > 0) {
                    sc.put("duration", Math.round(baseDur + warmSec) + "s");
                }
            }
            return;
        }
        if (warm.get("stages") != null || !(warm.get("target") instanceof Number num)) {
            return; // прогрев - первые стадии самого сценария либо только отрезок времени: стадии не меняются
        }
        long sec = Math.round(warmupDurationSec(warm.get("duration")));
        double wt = num.doubleValue();
        boolean vu = op.executor().endsWith("vus");
        if (!vu) {
            double origUnit = ConfigDuration.seconds(formatTimingValue(op.scenario().getOrDefault("timeUnit", "1s")), 1.0);
            double scUnit = ConfigDuration.seconds(sc.path("timeUnit"), origUnit);
            if (origUnit > 0 && scUnit > 0 && Math.abs(scUnit - origUnit) > 1e-9) {
                wt = wt * (scUnit / origUnit);
            }
        }
        // k6 анмаршалит startVUs/startRate и stages[].target как int64 — всегда пишем целое число
        long target = vu ? Math.max(gens, Math.max(1L, Math.round(wt))) : Math.max(1L, Math.round(wt));
        String startField = vu ? "startVUs" : "startRate";
        long origStart = sc.path(startField).asLong(0);
        boolean needReturn = origStart != target;
        boolean hasTransition = needReturn && sec > 1;
        long warmHoldSec = hasTransition ? sec - 1 : sec;
        ArrayNode stages = MAPPER.createArrayNode();
        stages.addObject().put("duration", warmHoldSec + "s").put("target", target);
        if (hasTransition) {
            stages.addObject().put("duration", "1s").put("target", origStart);
        } else if (needReturn) {
            stages.addObject().put("duration", "0s").put("target", origStart);
        }
        sc.path("stages").forEach(stages::add);
        if (!vu && !sc.has("timeUnit")) {
            sc.put("timeUnit", "1s");
        }
        if (sc.path("maxVUs").isNumber() && sc.get("maxVUs").asLong() < target) {
            sc.put("maxVUs", target);
        }
        sc.set("stages", stages);
        sc.put(startField, target);
    }
    private static final java.util.Set<String> TIMING_KEYS = java.util.Set.of(
            "startTime", "gracefulStop", "duration", "maxDuration", "timeUnit", "gracefulRampDown");

    /**
     * Сценарий целиком из параметров операции (executor и поля как в options.scenarios): без ступеней профиля.
     * Все числовые длительности форматируются с единицами, а целочисленные поля k6 (int64) нормализуются в long.
     */
    private static OpPlan customScenario(OperationSpec op, ConfigInput in, ObjectNode scenarios, List<Warning> warnings) {
        ObjectNode sc = scenarios.putObject(op.name());
        sc.put("executor", op.executor());
        Map<String, Object> params = new LinkedHashMap<>(op.scenario());
        if ("externally-controlled".equals(op.executor())) {
            params.remove("gracefulStop");
        }
        Object env = params.remove("env");
        Object tags = params.remove("tags");
        Map<?, ?> warm = warmOf(op);
        params.remove("warmup"); // не поле k6: становится первой стадией сценария
        for (Map.Entry<String, Object> e : new ArrayList<>(params.entrySet())) {
            String k = e.getKey();
            Object val = e.getValue();
            if (TIMING_KEYS.contains(k) && val != null) {
                String formatted = formatTimingValue(val);
                params.put(k, formatted);
                sc.put(k, formatted);
            } else {
                sc.set(k, MAPPER.valueToTree(val));
            }
        }
        // Нормализация целочисленных полей k6 (Go int64 — дробные значения и X.0 вызывали бы exit code 255 при парсинге конфига)
        if (params.get("vus") != null) {
            double rawVus = parseScenarioDouble(params.get("vus"));
            long normVus = "externally-controlled".equals(op.executor())
                    ? Math.max(0L, Math.round(rawVus))
                    : Math.max(1L, Math.round(rawVus));
            params.put("vus", normVus);
            sc.put("vus", normVus);
        }
        if (params.get("startVUs") != null) {
            long normStartVus = Math.max(0L, Math.round(parseScenarioDouble(params.get("startVUs"))));
            params.put("startVUs", normStartVus);
            sc.put("startVUs", normStartVus);
        }
        if (params.get("iterations") != null) {
            long normIters = Math.max(1L, Math.round(parseScenarioDouble(params.get("iterations"))));
            params.put("iterations", normIters);
            sc.put("iterations", normIters);
        }
        if ("constant-arrival-rate".equals(op.executor()) && params.get("rate") != null) {
            double rawRate = parseScenarioDouble(params.get("rate"));
            double baseUnitSec = Math.max(1e-9, ConfigDuration.seconds(params.getOrDefault("timeUnit", "1s"), 1.0));
            if (isFractionalPositiveOrNonInteger(rawRate)) {
                double rps = rawRate / baseUnitSec;
                TimeUnitSelector.Selection sel = TimeUnitSelector.select(new double[]{rps});
                long normRate = Math.max(1L, sel.targets()[0]);
                String normUnit = sel.unitSec() + "s";
                params.put("rate", normRate);
                sc.put("rate", normRate);
                params.put("timeUnit", normUnit);
                sc.put("timeUnit", normUnit);
                if (!sel.withinTolerance()) {
                    warnings.add(new Warning("ROUNDING", op.name(), String.format(java.util.Locale.ROOT,
                            "Интенсивность нельзя выразить целым rate с ошибкой не более 1%% (максимальная ошибка %.2f%%). "
                                    + "Заданная %.4f оп/сек, фактическая %.4f оп/сек",
                            sel.maxErrorPct(), rps, sel.actualPerSec(0))));
                }
            } else {
                long normRate = Math.max(1L, Math.round(rawRate));
                params.put("rate", normRate);
                sc.put("rate", normRate);
            }
        } else if ("ramping-arrival-rate".equals(op.executor()) && params.get("stages") instanceof List<?> rawStages) {
            boolean hasStartRate = params.get("startRate") != null;
            double rawStartRate = hasStartRate ? parseScenarioDouble(params.get("startRate")) : 0.0;
            double baseUnitSec = Math.max(1e-9, ConfigDuration.seconds(params.getOrDefault("timeUnit", "1s"), 1.0));
            boolean anyFractional = hasStartRate && isFractionalPositiveOrNonInteger(rawStartRate);
            double[] stageTargets = new double[rawStages.size()];
            for (int i = 0; i < rawStages.size(); i++) {
                Map<?, ?> st = (Map<?, ?>) rawStages.get(i);
                stageTargets[i] = parseScenarioDouble(st.get("target"));
                if (isFractionalPositiveOrNonInteger(stageTargets[i])) {
                    anyFractional = true;
                }
            }
            if (warm != null && warm.get("target") != null) {
                double wt = parseScenarioDouble(warm.get("target"));
                if (Double.isFinite(wt) && isFractionalPositiveOrNonInteger(wt)) {
                    anyFractional = true;
                }
            }
            ArrayNode stagesNode = sc.putArray("stages");
            if (anyFractional) {
                boolean hasWarmTarget = warm != null && warm.get("target") != null
                        && Double.isFinite(parseScenarioDouble(warm.get("target")));
                double[] rpsArr = new double[1 + stageTargets.length + (hasWarmTarget ? 1 : 0)];
                rpsArr[0] = rawStartRate / baseUnitSec;
                double peakRps = rpsArr[0];
                for (int i = 0; i < stageTargets.length; i++) {
                    rpsArr[i + 1] = stageTargets[i] / baseUnitSec;
                    peakRps = Math.max(peakRps, rpsArr[i + 1]);
                }
                if (hasWarmTarget) {
                    rpsArr[rpsArr.length - 1] = parseScenarioDouble(warm.get("target")) / baseUnitSec;
                }
                TimeUnitSelector.Selection sel = TimeUnitSelector.select(rpsArr);
                String normUnit = sel.unitSec() + "s";
                params.put("timeUnit", normUnit);
                sc.put("timeUnit", normUnit);
                if (hasStartRate) {
                    long sr = Math.max(0L, sel.targets()[0]);
                    params.put("startRate", sr);
                    sc.put("startRate", sr);
                }
                for (int i = 0; i < rawStages.size(); i++) {
                    Map<?, ?> st = (Map<?, ?>) rawStages.get(i);
                    stagesNode.addObject()
                            .put("duration", formatTimingValue(st.get("duration")))
                            .put("target", Math.max(0L, sel.targets()[i + 1]));
                }
                if (!sel.withinTolerance()) {
                    double actualPeak = 0;
                    for (int i = 0; i < 1 + stageTargets.length; i++) {
                        actualPeak = Math.max(actualPeak, sel.actualPerSec(i));
                    }
                    warnings.add(new Warning("ROUNDING", op.name(), String.format(java.util.Locale.ROOT,
                            "Интенсивность нельзя выразить целым rate с ошибкой не более 1%% (максимальная ошибка %.2f%%). "
                                    + "Заданная на пике %.4f оп/сек, фактическая %.4f оп/сек",
                            sel.maxErrorPct(), peakRps, actualPeak)));
                }
            } else {
                if (hasStartRate) {
                    long sr = Math.max(0L, Math.round(rawStartRate));
                    params.put("startRate", sr);
                    sc.put("startRate", sr);
                }
                for (Object item : rawStages) {
                    Map<?, ?> st = (Map<?, ?>) item;
                    long tgt = Math.max(0L, Math.round(parseScenarioDouble(st.get("target"))));
                    stagesNode.addObject()
                            .put("duration", formatTimingValue(st.get("duration")))
                            .put("target", tgt);
                }
            }
        } else if ("ramping-vus".equals(op.executor()) && params.get("stages") instanceof List<?> rawStages) {
            ArrayNode stagesNode = sc.putArray("stages");
            for (Object item : rawStages) {
                Map<?, ?> st = (Map<?, ?>) item;
                double rawT = parseScenarioDouble(st.get("target"));
                long tgt = rawT <= 0 ? 0L : Math.max(1L, Math.round(rawT));
                stagesNode.addObject()
                        .put("duration", formatTimingValue(st.get("duration")))
                        .put("target", tgt);
            }
        }

        int gens = Math.max(1, in.generatorCount());
        // preAllocatedVUs и maxVUs задаются на ОДИН генератор: k6 делит VU между генераторами по сегментам, поэтому в общий конфиг
        // идёт значение, умноженное на число генераторов (так на каждом генераторе остаётся ровно заданный запас VU)
        for (String k : List.of("preAllocatedVUs", "maxVUs")) {
            if (params.get(k) != null) {
                double rawVal = parseScenarioDouble(params.get(k));
                if (Double.isFinite(rawVal)) {
                    long minPerGen = ("maxVUs".equals(k) && "externally-controlled".equals(op.executor()) && rawVal == 0) ? 0L : 1L;
                    long total = Math.max(minPerGen, Math.round(rawVal)) * gens;
                    params.put(k, total);
                    sc.put(k, total);
                }
            }
        }
        // Если у *-arrival-rate не заданы preAllocatedVUs / maxVUs — автоматически рассчитываем их, чтобы k6 не падал
        if ("constant-arrival-rate".equals(op.executor()) || "ramping-arrival-rate".equals(op.executor())) {
            double peakRps = LiveControlPlan.scenarioArrivalRatePerSec(sc);
            if (warm != null && warm.get("target") != null) {
                double wt = parseScenarioDouble(warm.get("target"));
                if (Double.isFinite(wt) && wt > 0) {
                    double origUnitSec = Math.max(1e-9, ConfigDuration.seconds(
                            formatTimingValue(op.scenario().getOrDefault("timeUnit", "1s")), 1.0));
                    peakRps = Math.max(peakRps, wt / origUnitSec);
                }
            }
            double expDur = op.expectedDurationSec() > 0 ? op.expectedDurationSec() : 0.3;
            if (params.get("preAllocatedVUs") == null) {
                long derivedPre = Math.max(gens, Math.max(1L, ceil(peakRps * expDur * in.preAllocFactor())));
                if (params.get("maxVUs") instanceof Number explicitMax) {
                    derivedPre = Math.max(gens, Math.min(derivedPre, explicitMax.longValue()));
                }
                params.put("preAllocatedVUs", derivedPre);
                sc.put("preAllocatedVUs", derivedPre);
            }
            if (params.get("maxVUs") == null) {
                long preTotal = ((Number) params.get("preAllocatedVUs")).longValue();
                long derivedMax = Math.max(preTotal, ceil(preTotal * in.maxVusFactor()));
                params.put("maxVUs", derivedMax);
                sc.put("maxVUs", derivedMax);
            }
        }
        if ("shared-iterations".equals(op.executor())) {
            long iterations = params.get("iterations") instanceof Number itN ? Math.max(1L, itN.longValue()) : 1L;
            if (gens > 1) {
                long curVus = params.get("vus") instanceof Number n ? Math.max(1L, n.longValue()) : 1L;
                if (curVus < gens) {
                    long raised = Math.min(iterations, (long) gens);
                    if (raised > curVus) {
                        params.put("vus", raised);
                        sc.put("vus", raised);
                    }
                }
                if (iterations < gens) {
                    warnings.add(new Warning("LOW_ITERATIONS_PER_GENERATOR", op.name(),
                            "У shared-iterations число итераций (" + iterations + ") меньше числа генераторов (" + gens
                                    + "): часть генераторов не получит итераций"));
                }
            }
            if (params.get("vus") instanceof Number n && n.longValue() > iterations) {
                params.put("vus", iterations);
                sc.put("vus", iterations);
            }
        } else if (gens > 1) {
            // vus - сама нагрузка (общая): меньше одного VU на генератор не делится, часть генераторов осталась бы без дела
            // (для externally-controlled vus=0 допустимо — сценарий стартует выключенным на 0 оп/с)
            if (params.get("vus") instanceof Number n && n.longValue() < gens
                    && !("externally-controlled".equals(op.executor()) && n.longValue() == 0L)) {
                params.put("vus", (long) gens);
                sc.put("vus", (long) gens);
            }
        }
        if (gens > 1 && "ramping-vus".equals(op.executor())) {
            long origPeakVu = sc.path("startVUs").asLong(0);
            boolean hasSubGenStage = origPeakVu > 0 && origPeakVu < gens;
            for (var st : sc.path("stages")) {
                long t = st.path("target").asLong(0);
                origPeakVu = Math.max(origPeakVu, t);
                if (t > 0 && t < gens) {
                    hasSubGenStage = true;
                }
            }
            if (origPeakVu > 0 && origPeakVu < gens) {
                if (sc.path("startVUs").asLong(0) > 0 && sc.path("startVUs").asLong(0) < gens) {
                    sc.put("startVUs", (long) gens);
                }
                if (sc.path("stages") instanceof ArrayNode stArr) {
                    for (var st : stArr) {
                        if (st instanceof ObjectNode stObj && stObj.path("target").asLong(0) > 0 && stObj.path("target").asLong(0) < gens) {
                            stObj.put("target", (long) gens);
                        }
                    }
                }
                warnings.add(new Warning("LOW_VUS_PER_GENERATOR", op.name(),
                        "Пиковое число VU сценария (" + origPeakVu + ") меньше числа генераторов (" + gens
                                + ") - поднято до " + gens + " (по 1 VU на генератор)"));
            } else if (hasSubGenStage) {
                warnings.add(new Warning("LOW_VUS_PER_GENERATOR", op.name(),
                        "На части стадий число VU меньше числа генераторов (" + gens + "): часть генераторов на этих стадиях будет простаивать"));
            }
        }
        if (params.get("maxVUs") instanceof Number mx && params.get("preAllocatedVUs") instanceof Number pr && mx.longValue() < pr.longValue()) {
            params.put("maxVUs", pr.longValue());
            sc.put("maxVUs", pr.longValue());
        }
        if (params.get("maxVUs") instanceof Number mx && params.get("vus") instanceof Number vu && mx.longValue() < vu.longValue()) {
            params.put("maxVUs", vu.longValue());
            sc.put("maxVUs", vu.longValue());
        }
        putExec(sc, op);
        Map<String, String> envMap = new java.util.TreeMap<>(op.env());
        envMap.putAll(stringMap(env));
        if (warm != null) {
            envMap.put(WARMUP_END_ENV, String.valueOf(warmupEndSec(op) * 1000L)); // helper по ней ставит тег phase=warmup
        }
        if (!envMap.isEmpty()) {
            ObjectNode e = sc.putObject("env");
            envMap.forEach(e::put);
        }
        Map<String, String> tagMap = new java.util.TreeMap<>(op.tags());
        tagMap.putAll(stringMap(tags));
        tagMap.remove("scenario"); // системный тег scenario = операция, не переопределяем
        if (!tagMap.isEmpty()) {
            ObjectNode t = sc.putObject("tags");
            tagMap.forEach(t::put);
        }
        if (warm != null) {
            applyWarmup(op, sc, warm, gens);
        }
        long maxVusVal = Math.max(number(params.get("maxVUs")), sc.path("maxVUs").asLong(0));
        long vus = Math.max(number(params.get("vus")), Math.max(number(params.get("preAllocatedVUs")), maxVusVal));
        long pre = Math.max(number(params.get("vus")), number(params.get("preAllocatedVUs")));
        if ("ramping-vus".equals(op.executor())) {
            long peakStageVu = sc.path("startVUs").asLong(0);
            for (var st : sc.path("stages")) {
                peakStageVu = Math.max(peakStageVu, st.path("target").asLong(0));
            }
            vus = Math.max(vus, peakStageVu);
            pre = Math.max(pre, peakStageVu);
        }
        double peakRate = 0;
        List<ScenarioPlan.Pt> poly = ScenarioPlan.polyline(sc);
        if (!poly.isEmpty()) {
            for (ScenarioPlan.Pt pt : poly) {
                peakRate = Math.max(peakRate, pt.rate());
            }
        } else if ("constant-arrival-rate".equals(op.executor()) && params.get("rate") != null) {
            double unitSec = ConfigDuration.seconds(params.getOrDefault("timeUnit", "1s"), 1);
            peakRate = unitSec > 0 ? number(params.get("rate")) / unitSec : 0;
        } else if (vus > 0 && op.expectedDurationSec() > 0) {
            peakRate = vus / op.expectedDurationSec();
        }
        int n = in.steps().size();
        double[] ratesPerStep = new double[n];
        long[] vusPerStep = new long[n];
        java.util.Arrays.fill(ratesPerStep, peakRate);
        java.util.Arrays.fill(vusPerStep, vus);
        return new OpPlan(op.name(), op.executor().contains("arrival") ? Mode.OPEN : Mode.CLOSED, 1, new long[0], ratesPerStep,
                vusPerStep, pre, vus, peakRate);
    }

    private static Map<String, String> stringMap(Object o) {
        Map<String, String> out = new java.util.TreeMap<>();
        if (o instanceof Map<?, ?> m) {
            m.forEach((k, v) -> out.put(String.valueOf(k), String.valueOf(v)));
        }
        return out;
    }

    private static long number(Object o) {
        return o instanceof Number n ? n.longValue() : 0;
    }

    /** Разбор длительности прогрева (UI-поле): «2m», «90s», «1m30s» или число секунд без единиц -> секунды. */
    private static double warmupDurationSec(Object v) {
        if (v == null) {
            return 0;
        }
        if (v instanceof Number n) {
            return n.doubleValue();
        }
        String s = String.valueOf(v).trim();
        if (s.matches("[0-9]*\\.?[0-9]+")) {
            return Double.parseDouble(s);
        }
        return ConfigDuration.parse(s, 0);
    }

    // ------------------------------------------------------------------ закрытая модель

    private static OpPlan closedScenario(OperationSpec op, ConfigInput in, ObjectNode scenarios, List<Warning> warnings) {
        List<StepPlan> steps = in.steps();
        double pacingSec = op.pacingMs() / 1000.0;
        // VU = интенсивность_в_сек * pacing_сек; либо задано явно (VU на уровне 100%)
        double baseVus = op.vusOverride() != null ? op.vusOverride() : op.ratePerSec() * pacingSec;
        if (baseVus <= 0) {
            warnings.add(new Warning("ZERO_RATE", op.name(), "Нулевая интенсивность/VU - scenario не создаётся"));
            return null;
        }
        if (op.expectedDurationSec() >= pacingSec && op.expectedDurationSec() > 0) {
            warnings.add(new Warning("PACING_TOO_SHORT", op.name(), String.format(java.util.Locale.ROOT,
                    "Ожидаемая длительность операции (%.2f с) не меньше pacing (%.2f с): заданная интенсивность достигнута не будет",
                    op.expectedDurationSec(), pacingSec)));
        }
        int gens = Math.max(1, in.generatorCount());
        long[] vus = new long[steps.size()];
        double[] rates = new double[steps.size()];
        long peakVus = 0;
        for (int i = 0; i < vus.length; i++) {
            double lvl = op.levelFor(steps.get(i).levelPct());
            long stepVus = ceil(baseVus * lvl / 100.0);
            if (stepVus > 0 && stepVus < gens) {
                stepVus = gens;
            }
            vus[i] = stepVus;
            rates[i] = vus[i] / pacingSec;
            peakVus = Math.max(peakVus, vus[i]);
        }
        ObjectNode sc = scenarios.putObject(op.name());
        sc.put("executor", "ramping-vus");
        sc.put("startVUs", steps.get(0).rampSec() == 0 ? vus[0] : 0);
        ArrayNode stages = sc.putArray("stages");
        for (int i = 0; i < steps.size(); i++) {
            StepPlan s = steps.get(i);
            stages.addObject().put("duration", s.rampSec() + "s").put("target", vus[i]);
            stages.addObject().put("duration", s.holdSec() + "s").put("target", vus[i]);
        }
        sc.put("gracefulRampDown", in.gracefulRampDownSec() + "s");
        sc.put("gracefulStop", in.gracefulStopSec() + "s");
        applyProfileScenarioTiming(sc, op);
        putExec(sc, op);
        putEnvAndTags(sc, op, String.valueOf(op.pacingMs()));
        double peakRate = peakVus / pacingSec;
        return new OpPlan(op.name(), Mode.CLOSED, 1, new long[0], rates, vus, peakVus, peakVus, peakRate);
    }

    /** Применяет startTime/gracefulStop из параметров сценария (для профильных open/closed сценариев). */
    private static void applyProfileScenarioTiming(ObjectNode sc, OperationSpec op) {
        for (String k : List.of("startTime", "gracefulStop")) {
            Object v = op.scenario().get(k);
            if (v != null) {
                sc.put(k, formatTimingValue(v));
            }
        }
    }

    /** Числовые длительности startTime/gracefulStop в JSON-конфиге k6 требуют суффикса единиц (в JS-опциях k6 число = мс). */
    private static String formatTimingValue(Object v) {
        if (v instanceof Number n) {
            return fmt(n.doubleValue()) + "ms";
        }
        String s = String.valueOf(v).trim();
        if (s.matches("[0-9]*\\.?[0-9]+")) {
            return s + "ms";
        }
        return s;
    }

    /** Для export default function поле exec не задаётся: k6 сам запускает основную функцию. */
    private static void putExec(ObjectNode sc, OperationSpec op) {
        if (!"default".equals(op.execFn())) {
            sc.put("exec", op.execFn());
        }
    }

    private static void putEnvAndTags(ObjectNode sc, OperationSpec op, String pacingMs) {
        Map<String, String> env = new java.util.TreeMap<>(op.env());
        env.putAll(stringMap(op.scenario().get("env")));
        if (pacingMs != null) {
            env.put("PACING_MS", pacingMs);
        }
        if (!env.isEmpty()) {
            ObjectNode e = sc.putObject("env");
            env.forEach(e::put);
        }
        Map<String, String> tags = new java.util.TreeMap<>(op.tags());
        tags.putAll(stringMap(op.scenario().get("tags")));
        tags.remove("scenario"); // системный тег scenario = операция, не переопределяем
        if (!tags.isEmpty()) {
            ObjectNode t = sc.putObject("tags");
            tags.forEach(t::put);
        }
    }

    // ------------------------------------------------------------------ thresholds

    private static void addThresholds(OperationSpec op, boolean helper, ObjectNode thresholds) {
        // с helper метрики операций несут тег phase: пороги k6 считаются только по основной части, ошибки прогрева в них не попадают
        String sel = helper && warmupEndSec(op) > 0 ? "{scenario:" + op.name() + ",phase:main}" : "{scenario:" + op.name() + "}";
        String pct = "p(" + op.slaPercentile() + ")<" + fmt(op.slaThresholdMs());
        double errFraction = op.maxErrorPct() / 100.0;
        if (helper) {
            thresholds.putArray("op_duration" + sel).add(pct);
            thresholds.putArray("op_failed" + sel).add("rate<" + fmt(errFraction));
        } else {
            // время запросов, а не итерации: итерация включает паузы и работу генератора
            thresholds.putArray("http_req_duration" + sel).add(pct);
            if (op.failureSource() == OperationSpec.FailureSource.CHECKS) {
                thresholds.putArray("checks" + sel).add("rate>" + fmt(1 - errFraction));
            } else {
                thresholds.putArray("http_req_failed" + sel).add("rate<" + fmt(errFraction));
            }
        }
    }

    // ------------------------------------------------------------------ превью

    private static List<PreviewRow> preview(List<OpPlan> plans, List<StepPlan> steps, List<StepWindow> windows) {
        List<PreviewRow> rows = new ArrayList<>();
        for (int i = 0; i < steps.size(); i++) {
            Map<String, Double> rate = new LinkedHashMap<>();
            Map<String, Long> vus = new LinkedHashMap<>();
            double total = 0;
            long totalVus = 0;
            for (OpPlan p : plans) {
                rate.put(p.name(), p.ratesPerSec()[i]);
                long v = p.vusPerStep()[i];
                vus.put(p.name(), v);
                total += p.ratesPerSec()[i];
                totalVus += v;
            }
            StepWindow w = windows.get(i);
            rows.add(new PreviewRow(steps.get(i).no(), steps.get(i).label(), steps.get(i).levelPct(), w.rampStartSec(),
                    w.holdStartSec(), w.holdEndSec(), rate, vus, total, totalVus));
        }
        return rows;
    }

    // ------------------------------------------------------------------ утилиты

    static long ceil(double v) {
        return (long) Math.ceil(v - 1e-9);
    }

    private static double maxOf(double[] a) {
        double m = 0;
        for (double v : a) {
            m = Math.max(m, v);
        }
        return m;
    }

    /** Компактное число без научной нотации и лишних нулей. */
    static String fmt(double v) {
        if (v == Math.rint(v) && Math.abs(v) < 1e15) {
            return Long.toString((long) v);
        }
        return new java.math.BigDecimal(v).round(new java.math.MathContext(10)).stripTrailingZeros().toPlainString();
    }

    /** Сериализация для хранения/сравнения. */
    public static String toJson(GeneratedConfig cfg) {
        try {
            return MAPPER.writerWithDefaultPrettyPrinter().writeValueAsString(cfg.config());
        } catch (com.fasterxml.jackson.core.JsonProcessingException e) {
            throw new IllegalStateException(e);
        }
    }
}
