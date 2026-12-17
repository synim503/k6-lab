package ru.k6lab.server.load;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.ObjectWriter;
import org.springframework.stereotype.Service;
import ru.k6lab.core.k6config.ConfigInput;
import ru.k6lab.core.k6config.GeneratedConfig;
import ru.k6lab.core.k6config.IterationEstimator;
import ru.k6lab.core.k6config.K6ConfigGenerator;
import ru.k6lab.core.model.OperationSpec;
import ru.k6lab.core.profile.StepPlan;
import ru.k6lab.core.segment.DataSplitter;
import ru.k6lab.core.segment.Fraction;
import ru.k6lab.server.script.Script;
import ru.k6lab.server.script.ScriptService;
import ru.k6lab.server.script.ScriptVersion;
import ru.k6lab.server.testdata.DataFileStats;
import ru.k6lab.server.testdata.ScriptDataFile;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * Превращает скрипт с описанной нагрузкой в конфиг k6: последняя версия + операции + длительность -> ступень ->
 * {@link K6ConfigGenerator}. Все проблемы собираются в errors/warnings, чтобы превью показывало их, а не падало.
 */
@Service
public class RunPlanner {

    private static final ObjectWriter OVERRIDE_WRITER = new ObjectMapper().writerWithDefaultPrettyPrinter();

    static final int GRACEFUL_STOP_SEC = 30;
    static final int GRACEFUL_RAMP_DOWN_SEC = 30;

    private static final int MAX_DATA_ROW_CACHE_SIZE = 1024;

    private record DataRowCacheKey(long versionId, String sha256, String path, boolean hasHeader) {
    }

    private final java.util.Map<DataRowCacheKey, Long> dataRowCountCache = java.util.Collections.synchronizedMap(
            new java.util.LinkedHashMap<>(128, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(java.util.Map.Entry<DataRowCacheKey, Long> eldest) {
                    return size() > MAX_DATA_ROW_CACHE_SIZE;
                }
            });

    private final ScriptService scripts;
    private final LoadService load;
    private final ru.k6lab.server.settings.SettingsService settings;

    public RunPlanner(ScriptService scripts, LoadService load, ru.k6lab.server.settings.SettingsService settings) {
        this.scripts = scripts;
        this.load = load;
        this.settings = settings;
    }

    /** Убирает системный тег name (адрес запроса) из конфига, если он отключён в настройках. */
    private static boolean dropNameTag(JsonNode config) {
        boolean changed = false;
        if (config != null && config.path("systemTags") instanceof com.fasterxml.jackson.databind.node.ArrayNode tags) {
            for (int i = tags.size() - 1; i >= 0; i--) {
                if ("name".equals(tags.get(i).asText())) {
                    tags.remove(i);
                    changed = true;
                }
            }
        }
        return changed;
    }

    public RunPlan plan(Long scriptId, int generatorCount) {
        return plan(scriptId, generatorCount, null);
    }

    /** План запуска; built - нагрузка из профиля вместо сохранённой в скрипте (null - сохранённая). */
    public RunPlan plan(Long scriptId, int generatorCount, LoadService.BuiltLoad built) {
        Script script = scripts.get(scriptId);
        ScriptVersion version = scripts.latest(scriptId).orElse(null);
        List<LoadOperation> baseActiveOps = load.activeOf(version, load.operations(scriptId)).stream()
                .filter(LoadOperation::isEnabled).toList();
        return plan(script, version, baseActiveOps, generatorCount, built);
    }

    /** План запуска по уже загруженным сущностям скрипта/версии/базовых операций (устраняет N+1 при обходе десятков профилей). */
    public RunPlan plan(Script script, ScriptVersion version, List<LoadOperation> baseActiveOps,
                        int generatorCount, LoadService.BuiltLoad built) {
        Long scriptId = script.getId();
        List<String> errors = new ArrayList<>();
        List<String> warnings = new ArrayList<>();
        List<LoadOperation> safeBaseOps = baseActiveOps == null ? List.of() : baseActiveOps;
        List<LoadOperation> ops = (built == null ? safeBaseOps : load.activeOf(version, built.ops())).stream()
                .filter(LoadOperation::isEnabled).toList();
        List<StepPlan> steps = null;
        GeneratedConfig gen = null;
        String json = null;
        JsonNode finalConfig = null;
        List<String> overridePaths = List.of();
        if (version == null) {
            errors.add("У скрипта нет версий");
        } else if (!scripts.hasFiles(version)) {
            errors.add("Файлы версии v" + version.getNumber() + " отсутствуют в хранилище сервера (K6LAB_STORAGE_DIR, по умолчанию "
                    + "data/storage). Обычно так бывает после переустановки админки без переноса каталогов config/ и data/ "
                    + "прежней установки. Загрузите скрипт заново новой версией или верните каталог хранилища.");
        } else if (!version.isValidForModel()) {
            errors.add("Версия скрипта v" + version.getNumber() + " непригодна для запуска: " + version.getInvalidReason());
        }
        if (ops.isEmpty()) {
            errors.add("Не описана нагрузка: укажите интенсивность хотя бы для одной операции");
        }
        if (version != null && !ops.isEmpty()) {
            Set<String> available = scripts.operationNames(version);
            for (LoadOperation op : ops) {
                if (!available.contains(op.getExecFn())) {
                    errors.add("Операция «" + op.getName() + "»: функция " + op.getExecFn() + " не найдена в версии v" + version.getNumber()
                            + " (добавьте её на странице версии, если определение эвристикой неполное)");
                }
            }
            // информационное «из options вырезано» остаётся на странице версии: при запуске оно только шумит
            version.getWarnings().stream().filter(w -> !w.startsWith("Из options")).forEach(w -> warnings.add("Скрипт: " + w));
        }
        try {
            steps = List.of(new StepPlan(1, script.getLevelPct(), 0, script.getHoldSec(),
                    String.format(Locale.ROOT, "%.0f%%", script.getLevelPct())));
        } catch (IllegalArgumentException e) {
            errors.add(e.getMessage());
        }
        if (errors.isEmpty()) {
            try {
                List<OperationSpec> specs = ops.stream().map(LoadOperation::toSpec).toList();
                boolean usesHelper = version != null && version.isUsesHelper();
                gen = K6ConfigGenerator.generate(new ConfigInput(specs, steps, GRACEFUL_STOP_SEC, GRACEFUL_RAMP_DOWN_SEC,
                        generatorCount, 1.5, 3, usesHelper));
                if (!settings.urlNameTag()) {
                    dropNameTag(gen.config());
                }
                json = K6ConfigGenerator.toJson(gen);
                // ручные правки конфига k6 (maxVUs и т.п.) применяются только к базовой нагрузке, не протекая в независимые профили
                java.util.Map<String, Object> effectiveOverrides = built == null ? script.getK6Overrides() : java.util.Map.of();
                var applied = K6ConfigOverrides.apply(gen.config(), effectiveOverrides);
                finalConfig = applied.config();
                // ступени запуска: если в стадиях сценария ≥2 полок (поиск максимума), каждая полка становится ступенью отчёта;
                // если 1 полка с разгоном (подтверждение/стабильность) — разгон отделяется от удержания; иначе единственная ступень — весь тест
                steps = extractSteps(script, safeBaseOps, ops, finalConfig, built != null, steps);
                overridePaths = K6ConfigOverrides.paths(effectiveOverrides);
                if (!overridePaths.isEmpty()) {
                    json = OVERRIDE_WRITER.writeValueAsString(finalConfig);
                    warnings.add("Применены ручные правки конфига k6: " + String.join(", ", overridePaths));
                    warnings.addAll(applied.notes());
                }
                int gens = Math.max(1, generatorCount);
                finalConfig.path("scenarios").fields().forEachRemaining(e -> {
                    long maxVus = e.getValue().path("maxVUs").asLong(Long.MAX_VALUE);
                    long preVus = e.getValue().path("preAllocatedVUs").asLong(Long.MAX_VALUE);
                    long fixedVus = e.getValue().path("vus").asLong(Long.MAX_VALUE);
                    if (maxVus < gens || preVus < gens || fixedVus < gens) {
                        warnings.add("Сценарий «" + e.getKey() + "»: VU (" + (fixedVus == Long.MAX_VALUE ? "" : "vus " + fixedVus + ", ")
                                + "preAllocated " + (preVus == Long.MAX_VALUE ? "—" : preVus)
                                + ", max " + (maxVus == Long.MAX_VALUE ? "—" : maxVus) + ") меньше числа генераторов (" + gens
                                + "). k6 делит VU между генераторами целыми числами: часть генераторов не получит VU и ничего не выполнит. "
                                + "Увеличьте preAllocatedVUs и maxVUs хотя бы до числа генераторов.");
                    }
                });
                for (GeneratedConfig.Warning w : gen.warnings()) {
                    warnings.add((w.operation() == null ? "" : w.operation() + ": ") + w.message());
                }
                dataWarnings(script, version, finalConfig, gen, steps, generatorCount, warnings, built == null ? load.dataFiles(script.getId()) : built.dataFiles());
            } catch (IllegalArgumentException | JsonProcessingException e) {
                errors.add(e.getMessage());
            }
        }
        return new RunPlan(script, version, ops, steps, GRACEFUL_STOP_SEC, GRACEFUL_RAMP_DOWN_SEC, gen, finalConfig,
                json, errors, warnings, generatorCount, gen == null ? null : gen.config(), overridePaths, built != null);
    }

    /**
     * Извлекает ступени запуска из итогового (в т.ч. масштабированного по intensityPct) конфига k6 относительно 100% номинала скрипта.
     */
    public List<StepPlan> extractSteps(Script script, ScriptVersion version, List<LoadOperation> currentOps,
                                       JsonNode effectiveConfig, boolean computeSinglePct) {
        List<LoadOperation> baseActiveOps = (script == null || script.getId() == null) ? List.of()
                : load.activeOf(version, load.operations(script.getId())).stream().filter(LoadOperation::isEnabled).toList();
        return extractSteps(script, baseActiveOps, currentOps == null ? List.of() : currentOps,
                effectiveConfig, computeSinglePct, List.of());
    }

    List<StepPlan> extractSteps(Script script, List<LoadOperation> baseActiveOps, List<LoadOperation> currentOps,
                                JsonNode effectiveConfig, boolean computeSinglePct, List<StepPlan> fallbackSteps) {
        long spanSec = ru.k6lab.core.k6config.ConfigDuration.of(effectiveConfig).totalSec();
        if (spanSec <= 0) {
            return fallbackSteps;
        }
        List<LoadOperation> safeCurrent = currentOps == null ? List.of() : currentOps;
        int warmEnd = safeCurrent.stream()
                .filter(LoadOperation::isEnabled)
                .map(LoadOperation::toSpec)
                .mapToInt(K6ConfigGenerator::warmupEndSec)
                .max()
                .orElse(0);
        if (warmEnd == 0 && !computeSinglePct && script != null && script.getWarmupSec() > 0) {
            warmEnd = script.getWarmupSec();
        }
        List<LoadOperation> nominalSource = (baseActiveOps != null && !baseActiveOps.isEmpty())
                ? baseActiveOps
                : (computeSinglePct ? safeCurrent : List.of());
        java.util.Map<String, Double> nominalRates = resolveNominalRates(nominalSource, safeCurrent);
        java.util.Map<String, Double> nominalVus = resolveNominalVus(nominalSource, safeCurrent);
        List<StepPlan> extracted = ru.k6lab.core.k6config.StageStepExtractor.extract(
                effectiveConfig, warmEnd, nominalRates, nominalVus);
        if (extracted.size() >= 2) {
            return extracted;
        }
        List<StepPlan> singleWithRamp = ru.k6lab.core.k6config.StageStepExtractor.extractSingleStepWithRamp(
                effectiveConfig, warmEnd, nominalRates, nominalVus);
        if (!singleWithRamp.isEmpty()) {
            return singleWithRamp;
        }
        int minStartSec = minScenarioStartSec(effectiveConfig);
        int preHoldSec = Math.max(warmEnd, minStartSec);
        int ramp = (int) Math.min(preHoldSec, Math.max(0, spanSec - 1));
        double pct = computeSinglePct ? singleLevelPct(effectiveConfig, nominalRates, nominalVus) : 100.0;
        String lbl = pct == Math.rint(pct)
                ? String.format(Locale.ROOT, "%.0f%%", pct)
                : String.format(Locale.ROOT, "%.1f%%", pct);
        return List.of(new StepPlan(1, pct, ramp, (int) Math.max(1, Math.min(Integer.MAX_VALUE, spanSec - ramp)), lbl));
    }

    /**
     * Номинальная интенсивность 100% из базовой модели нагрузки скрипта (load_operation):
     * учитываются операции с постоянным или однополочным целевым уровнем, чтобы многоступенчатый профиль
     * масштабировал проценты ступеней относительно 100% номинала, а не первой ступени.
     */
    private static java.util.Map<String, Double> resolveNominalRates(List<LoadOperation> baseOps, List<LoadOperation> currentOps) {
        if (baseOps == null || baseOps.isEmpty()) {
            return java.util.Map.of();
        }
        java.util.Map<String, Double> out = new java.util.LinkedHashMap<>();
        java.util.Map<String, Double> byExecFn = new java.util.LinkedHashMap<>();
        java.util.Set<String> ambiguousExecFns = new java.util.HashSet<>();
        for (LoadOperation bo : baseOps) {
            if (!bo.isEnabled() || !isSingleLevelBaseOp(bo)) {
                continue;
            }
            Double baseRate = singleLevelBaseRate(bo);
            if (baseRate == null || baseRate <= 0) {
                continue;
            }
            out.put(bo.getName(), baseRate);
            if (bo.getExecFn() != null) {
                if (byExecFn.containsKey(bo.getExecFn())) {
                    ambiguousExecFns.add(bo.getExecFn());
                } else {
                    byExecFn.put(bo.getExecFn(), baseRate);
                }
            }
        }
        for (LoadOperation op : currentOps) {
            if (!out.containsKey(op.getName()) && op.getExecFn() != null && !ambiguousExecFns.contains(op.getExecFn())) {
                Double rate = byExecFn.get(op.getExecFn());
                if (rate != null && rate > 0) {
                    out.put(op.getName(), rate);
                }
            }
        }
        return out;
    }

    private static Double singleLevelBaseRate(LoadOperation bo) {
        if (bo.getRatePerSec() > 0) {
            return bo.getRatePerSec();
        }
        if (bo.getScenario() == null) {
            return null;
        }
        String ex = bo.getExecutor();
        if ("constant-arrival-rate".equals(ex)) {
            Object rObj = bo.getScenario().get("rate");
            double r = rObj instanceof Number n ? n.doubleValue() : 0;
            double unit = Math.max(1e-9, ru.k6lab.core.k6config.ConfigDuration.seconds(
                    bo.getScenario().getOrDefault("timeUnit", "1s"), 1.0));
            return r > 0 ? r / unit : null;
        }
        if ("ramping-arrival-rate".equals(ex) && bo.getScenario().get("stages") instanceof Iterable<?> stages) {
            double start = bo.getScenario().get("startRate") instanceof Number sr ? sr.doubleValue() : 0.0;
            Double plateau = singleStagePlateauTarget(stages, start);
            if (plateau != null && plateau > 0) {
                double unit = Math.max(1e-9, ru.k6lab.core.k6config.ConfigDuration.seconds(
                        bo.getScenario().getOrDefault("timeUnit", "1s"), 1.0));
                return plateau / unit;
            }
        }
        return null;
    }

    private static java.util.Map<String, Double> resolveNominalVus(List<LoadOperation> baseOps, List<LoadOperation> currentOps) {
        if (baseOps == null || baseOps.isEmpty()) {
            return java.util.Map.of();
        }
        java.util.Map<String, Double> out = new java.util.LinkedHashMap<>();
        java.util.Map<String, Double> byExecFn = new java.util.LinkedHashMap<>();
        java.util.Set<String> ambiguousExecFns = new java.util.HashSet<>();
        for (LoadOperation bo : baseOps) {
            if (!bo.isEnabled()) {
                continue;
            }
            Double vu = singleLevelBaseVus(bo);
            if (vu == null || vu <= 0) {
                continue;
            }
            out.put(bo.getName(), vu);
            if (bo.getExecFn() != null) {
                if (byExecFn.containsKey(bo.getExecFn())) {
                    ambiguousExecFns.add(bo.getExecFn());
                } else {
                    byExecFn.put(bo.getExecFn(), vu);
                }
            }
        }
        for (LoadOperation op : currentOps) {
            if (!out.containsKey(op.getName()) && op.getExecFn() != null && !ambiguousExecFns.contains(op.getExecFn())) {
                Double vu = byExecFn.get(op.getExecFn());
                if (vu != null && vu > 0) {
                    out.put(op.getName(), vu);
                }
            }
        }
        return out;
    }

    private static int minScenarioStartSec(JsonNode finalConfig) {
        JsonNode scenarios = finalConfig == null ? null : finalConfig.path("scenarios");
        if (scenarios == null || !scenarios.isObject() || scenarios.isEmpty()) {
            return 0;
        }
        double minStart = Double.POSITIVE_INFINITY;
        for (var it = scenarios.fields(); it.hasNext(); ) {
            JsonNode sc = it.next().getValue();
            double st = Math.max(0, ru.k6lab.core.k6config.ConfigDuration.seconds(sc.path("startTime"), 0));
            minStart = Math.min(minStart, st);
        }
        return Double.isFinite(minStart) && minStart > 0 ? (int) Math.round(minStart) : 0;
    }

    private static double singleLevelPct(JsonNode finalConfig,
                                         java.util.Map<String, Double> nominalRates,
                                         java.util.Map<String, Double> nominalVus) {
        JsonNode scenarios = finalConfig == null ? null : finalConfig.path("scenarios");
        if (scenarios == null || !scenarios.isObject()) {
            return 100.0;
        }
        double sumActualRps = 0;
        double sumNominalRps = 0;
        double sumActualVus = 0;
        double sumNominalVus = 0;
        for (var it = scenarios.fields(); it.hasNext(); ) {
            var e = it.next();
            String name = e.getKey();
            JsonNode sc = e.getValue();
            String ex = sc.path("executor").asText("");
            if (("constant-arrival-rate".equals(ex) || "ramping-arrival-rate".equals(ex)) && nominalRates.containsKey(name)) {
                double rps = ru.k6lab.core.k6config.LiveControlPlan.scenarioArrivalRatePerSec(sc);
                double nom = nominalRates.get(name);
                if (rps > 0 && nom > 0) {
                    sumActualRps += rps;
                    sumNominalRps += nom;
                }
            } else if (("constant-vus".equals(ex) || "externally-controlled".equals(ex) || "ramping-vus".equals(ex)) && nominalVus.containsKey(name)) {
                double vus = "ramping-vus".equals(ex) ? peakRampingVus(sc) : sc.path("vus").asDouble(0);
                double nom = nominalVus.get(name);
                if (vus > 0 && nom > 0) {
                    sumActualVus += vus;
                    sumNominalVus += nom;
                }
            }
        }
        if (sumActualRps > 0 && sumNominalRps > 0) {
            return Math.round((sumActualRps / sumNominalRps) * 1000.0) / 10.0;
        }
        if (sumActualVus > 0 && sumNominalVus > 0) {
            return Math.round((sumActualVus / sumNominalVus) * 1000.0) / 10.0;
        }
        return 100.0;
    }

    private static double peakRampingVus(JsonNode sc) {
        double peak = sc.path("startVUs").asDouble(0);
        for (JsonNode st : sc.path("stages")) {
            peak = Math.max(peak, st.path("target").asDouble(0));
        }
        return peak;
    }

    private static Double singleLevelBaseVus(LoadOperation bo) {
        String ex = bo.getExecutor();
        if (bo.getScenario() == null) {
            return null;
        }
        if ("constant-vus".equals(ex) || "externally-controlled".equals(ex)) {
            return bo.getScenario().get("vus") instanceof Number n && Double.isFinite(n.doubleValue()) && n.doubleValue() > 0
                    ? n.doubleValue() : null;
        }
        if ("ramping-vus".equals(ex) && bo.getScenario().get("stages") instanceof Iterable<?> stages) {
            return singleStagePlateauTarget(stages, bo.getScenario().get("startVUs") instanceof Number sv ? sv.doubleValue() : 0.0);
        }
        return null;
    }

    private static boolean isSingleLevelBaseOp(LoadOperation bo) {
        String ex = bo.getExecutor();
        if ("constant-arrival-rate".equals(ex) || OperationSpec.isProfile(ex, bo.getScenario())) {
            return true;
        }
        if ("ramping-arrival-rate".equals(ex) && bo.getScenario() != null && bo.getScenario().get("stages") instanceof Iterable<?> stages) {
            double start = bo.getScenario().get("startRate") instanceof Number sr ? sr.doubleValue() : 0.0;
            return singleStagePlateauTarget(stages, start) != null;
        }
        return false;
    }

    private static Double singleStagePlateauTarget(Iterable<?> stages, double initialPrev) {
        double prev = initialPrev;
        Double singlePlateau = null;
        for (Object item : stages) {
            if (!(item instanceof java.util.Map<?, ?> st)) {
                continue;
            }
            double dur = ru.k6lab.core.k6config.ConfigDuration.seconds(st.get("duration"), 0);
            double target = 0;
            if (st.get("target") instanceof Number tn && Double.isFinite(tn.doubleValue())) {
                target = tn.doubleValue();
            } else if (st.get("target") != null) {
                try {
                    double parsed = Double.parseDouble(String.valueOf(st.get("target")).trim());
                    if (Double.isFinite(parsed)) {
                        target = parsed;
                    }
                } catch (NumberFormatException ignored) {
                }
            }
            if (dur >= 10 && target > 0 && Math.abs(target - prev) < 1e-9) {
                if (singlePlateau == null) {
                    singlePlateau = target;
                } else if (Math.abs(singlePlateau - target) > 1e-9) {
                    return null; // многоступенчатый профиль в самой базовой модели — не является одиночным 100% номиналом
                }
            }
            prev = target;
        }
        return singlePlateau;
    }

    /** Предупреждение: после нарезки на генератор приходится меньше строк, чем ожидаемых итераций. */
    private void dataWarnings(Script script, ScriptVersion v, com.fasterxml.jackson.databind.JsonNode finalConfig,
                              GeneratedConfig gen, List<StepPlan> steps, int generators,
                              List<String> warnings, List<ScriptDataFile> files) {
        if (v == null || files == null) {
            return;
        }
        List<ScriptDataFile> splitFiles = files.stream()
                .filter(f -> f.getMode() == ScriptDataFile.Mode.SPLIT && f.isConsumed())
                .toList();
        if (splitFiles.isEmpty()) {
            return;
        }
        double total = IterationEstimator.totalFromConfig(finalConfig, gen, steps);
        double perGenerator = total / Math.max(1, generators);
        String sha = v.getSha256() == null ? "" : v.getSha256();
        long versionId = v.getId() == null ? 0L : v.getId();
        java.util.Map<String, Long> rowsByPath = new java.util.LinkedHashMap<>();
        java.util.Map<String, Boolean> uncachedTargets = new java.util.LinkedHashMap<>();
        for (ScriptDataFile f : splitFiles) {
            DataRowCacheKey key = new DataRowCacheKey(versionId, sha, f.getPath(), f.isHasHeader());
            Long cached = versionId > 0 ? dataRowCountCache.get(key) : null;
            if (cached != null) {
                rowsByPath.put(f.getPath(), cached);
            } else {
                uncachedTargets.put(f.getPath(), f.isHasHeader());
            }
        }
        if (!uncachedTargets.isEmpty()) {
            java.io.InputStream zipStream;
            try {
                zipStream = scripts.openZipStream(v);
            } catch (IOException e) {
                return;
            }
            try (java.io.InputStream in = zipStream) {
                java.util.Map<String, Long> counted = DataFileStats.countRowsBatch(in, uncachedTargets);
                for (ScriptDataFile f : splitFiles) {
                    if (uncachedTargets.containsKey(f.getPath())) {
                        long rows = counted.getOrDefault(f.getPath(), -1L);
                        rowsByPath.put(f.getPath(), rows);
                        if (versionId > 0) {
                            dataRowCountCache.put(new DataRowCacheKey(versionId, sha, f.getPath(), f.isHasHeader()), rows);
                        }
                    }
                }
            } catch (IOException e) {
                for (String path : uncachedTargets.keySet()) {
                    warnings.add("Не удалось прочитать файл данных " + path);
                }
            }
        }
        for (ScriptDataFile f : splitFiles) {
            Long rowsObj = rowsByPath.get(f.getPath());
            if (rowsObj == null) {
                continue;
            }
            long rows = rowsObj;
            if (rows < 0) {
                warnings.add("Файл данных " + f.getPath() + " отсутствует в версии v" + v.getNumber());
                continue;
            }
            long perGen = DataSplitter.range(rows, Fraction.ZERO, Fraction.of(1, Math.max(1, generators))).count();
            if (perGen < perGenerator) {
                warnings.add(String.format(Locale.ROOT, "Данные %s: после нарезки на %d генераторов на каждый приходится ~%d строк, "
                        + "а ожидается ~%.0f итераций - данные закончатся (если они расходуются)", f.getPath(), generators,
                        perGen, perGenerator));
            }
        }
    }
}
