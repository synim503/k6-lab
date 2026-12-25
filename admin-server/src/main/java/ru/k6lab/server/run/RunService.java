package ru.k6lab.server.run;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.dao.OptimisticLockingFailureException;
import org.springframework.data.domain.PageRequest;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import ru.k6lab.core.runstate.RunStatus;
import ru.k6lab.server.audit.AuditService;
import ru.k6lab.server.generator.Generator;
import ru.k6lab.server.generator.GeneratorRepository;
import ru.k6lab.server.load.LoadCriteria;
import ru.k6lab.server.load.LoadOperation;
import ru.k6lab.server.load.LoadService;
import ru.k6lab.server.load.RunPlan;
import ru.k6lab.server.load.RunPlanner;
import ru.k6lab.server.script.Script;
import ru.k6lab.server.script.ScriptService;
import ru.k6lab.server.script.ScriptVersion;

import java.io.IOException;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.function.Consumer;

/** Запуски: постановка в очередь (валидация, snapshot), чтение, заключение инженера, эталон. */
@Service
public class RunService {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    /** Выбранный генератор и его вес (доля нагрузки). */
    public record GeneratorSel(Long generatorId, int weight) {
    }

    /**
     * Особые условия одного запуска (запуск по расписанию): env - полный набор переменных вместо заданных в скрипте (null - как в скрипте),
     * intensityPct - интенсивность по операциям в процентах от заданной в нагрузке (100 - без изменений); scheduleId - откуда запуск.
     */
    public record Overrides(Map<String, String> env, Map<String, Double> intensityPct, Long scheduleId, String scheduledBy,
                            Long profileId, String profileName) {

        public Overrides(Map<String, String> env, Map<String, Double> intensityPct, Long scheduleId, String scheduledBy) {
            this(env, intensityPct, scheduleId, scheduledBy, null, null);
        }

        public boolean scalesLoad() {
            return intensityPct != null && intensityPct.values().stream().anyMatch(v -> v != null && Math.abs(v - 100) > 1e-9);
        }
    }

    /** Живое управление интенсивностью: стартовый уровень и потолок регулировки, % от плана. */
    public record LiveControl(double startPct, double maxPct) {
    }

    public record CreateRequest(Long scriptId, List<GeneratorSel> generators, Run.FailurePolicy failurePolicy,
                                Integer prepareTimeoutSec, List<K6Flag> flags, Overrides overrides, LiveControl live,
                                boolean poolMode) {

        public CreateRequest(Long scriptId, List<GeneratorSel> generators, Run.FailurePolicy failurePolicy,
                             Integer prepareTimeoutSec, List<K6Flag> flags, Overrides overrides, LiveControl live) {
            this(scriptId, generators, failurePolicy, prepareTimeoutSec, flags, overrides, live, false);
        }

        public CreateRequest(Long scriptId, List<GeneratorSel> generators, Run.FailurePolicy failurePolicy,
                             Integer prepareTimeoutSec, List<K6Flag> flags, Overrides overrides) {
            this(scriptId, generators, failurePolicy, prepareTimeoutSec, flags, overrides, null, false);
        }

        public CreateRequest(Long scriptId, List<GeneratorSel> generators, Run.FailurePolicy failurePolicy, Integer prepareTimeoutSec,
                             List<K6Flag> flags) {
            this(scriptId, generators, failurePolicy, prepareTimeoutSec, flags, null, null, false);
        }

        public CreateRequest(Long scriptId, List<GeneratorSel> generators, Run.FailurePolicy failurePolicy, Integer prepareTimeoutSec) {
            this(scriptId, generators, failurePolicy, prepareTimeoutSec, List.of(), null, null, false);
        }
    }

    /** Ключ параметров живого управления в run.request. */
    public static final String LIVE_KEY = "liveControl";

    /** План живого управления запуска (null - обычный запуск). */
    @SuppressWarnings("unchecked")
    public static ru.k6lab.core.k6config.LiveControlPlan livePlan(Run run) {
        if (run == null || run.getRequest() == null || !(run.getRequest().get(LIVE_KEY) instanceof Map<?, ?> m)) {
            return null;
        }
        List<ru.k6lab.core.k6config.LiveControlPlan.Op> ops = new ArrayList<>();
        if (m.get("ops") instanceof List<?> l) {
            for (Object o : l) {
                if (o instanceof Map<?, ?> om) {
                    ops.add(new ru.k6lab.core.k6config.LiveControlPlan.Op(String.valueOf(om.get("name")), String.valueOf(om.get("execFn")),
                            num(om.get("ratePerSec")), num(om.get("expectedDurationSec"))));
                }
            }
        }
        int gens = run.getRequest().get("generators") instanceof List<?> g ? Math.max(1, g.size()) : 1;
        return ru.k6lab.core.k6config.LiveControlPlan.of(
                ops, num(m.get("maxPct")), (int) num(m.get("durationSec")), gens, num(m.get("maxRatePerSec")));
    }

    private static double num(Object v) {
        return v instanceof Number n ? n.doubleValue() : v == null ? 0 : Double.parseDouble(String.valueOf(v));
    }

    /** Процент без лишних нулей: 100, 72.5. */
    public static String fmtPct(double v) {
        return java.math.BigDecimal.valueOf(Math.round(v * 10) / 10.0).stripTrailingZeros().toPlainString();
    }

    /** Заменяет ступени запуска (живое управление: смена уровня закрывает текущую ступень и открывает новую). */
    public void replaceSteps(Long runId, List<RunStep> steps) {
        tx.executeWithoutResult(st -> {
            runSteps.deleteByRunId(runId);
            runSteps.flush();
            runSteps.saveAll(steps);
        });
    }

    /** Проверяет наличие указанного executor в scenarios конфига k6 (без хрупкого toString().contains). */
    public static boolean hasExecutor(JsonNode config, String executor) {
        if (config == null || executor == null) {
            return false;
        }
        JsonNode scs = config.path("scenarios");
        if (!scs.isObject()) {
            return false;
        }
        for (var it = scs.fields(); it.hasNext(); ) {
            if (executor.equals(it.next().getValue().path("executor").asText(""))) {
                return true;
            }
        }
        return false;
    }

    /**
     * Единое построение и валидация {@link ru.k6lab.core.k6config.LiveControlPlan} для планирования и фактического создания запуска:
     * учитывает масштабирование {@code intensityPct}, ручные правки сценариев ({@code K6ConfigOverrides}) и {@code expectedDurationSec} операций.
     */
    public static ru.k6lab.core.k6config.LiveControlPlan buildLiveControlPlan(RunPlan plan, Map<String, Double> intensityPct,
                                                                              int genCount, double startPct, double maxPct) {
        ru.k6lab.core.k6config.LiveControlPlan.validateBounds(startPct, maxPct);
        if (plan == null || plan.config() == null) {
            throw new IllegalArgumentException("План запуска не сформирован");
        }
        int gens = Math.max(1, genCount);
        boolean scales = intensityPct != null && intensityPct.values().stream()
                .anyMatch(v -> v != null && Math.abs(v - 100.0) > 1e-9);
        JsonNode effectiveConfig = scales ? scaledConfig(plan.config(), intensityPct, gens) : plan.config();
        if (effectiveConfig != null && effectiveConfig.path("scenarios").isEmpty()) {
            throw new IllegalArgumentException("Все операции имеют нулевую интенсивность — нагрузки не будет");
        }
        if (plan.operations() == null || plan.operations().isEmpty()) {
            return ru.k6lab.core.k6config.LiveControlPlan.of(effectiveConfig, Map.of(), gens, startPct, maxPct);
        }
        List<ru.k6lab.core.k6config.LiveControlPlan.Op> liveOps = new ArrayList<>();
        boolean hasPositiveRate = false;
        double sumCapacityRate = 0.0;
        for (LoadOperation o : plan.operations()) {
            if (o == null || o.getName() == null || o.getName().isBlank()) {
                continue;
            }
            JsonNode sc = effectiveConfig == null ? null : effectiveConfig.path("scenarios").path(o.getName());
            JsonNode origSc = plan.config() == null ? null : plan.config().path("scenarios").path(o.getName());
            boolean hasSc = sc != null && sc.isObject();
            String execFn = hasSc && sc.hasNonNull("exec")
                    ? sc.get("exec").asText()
                    : (o.getExecFn() == null || o.getExecFn().isBlank() ? "default" : o.getExecFn());
            double effDur = o.getExpectedDurationSec() > 0 ? o.getExpectedDurationSec() : 1.0;
            double origArr = ru.k6lab.core.k6config.LiveControlPlan.scenarioArrivalRatePerSec(origSc);
            double ecCap = (origSc != null && origSc.isObject() && "externally-controlled".equals(origSc.path("executor").asText("")))
                    ? Math.max(origSc.path("vus").asDouble(0), origSc.path("maxVUs").asDouble(0)) / effDur
                    : 0.0;
            if (!o.isEnabled() || !hasSc) {
                // Оставляем операцию в списке ползунков со стартовой интенсивностью 0 оп/с, чтобы её можно было включить на лету
                double disabledPotential = Math.max(0.0, Math.max(o.getRatePerSec(), origArr));
                sumCapacityRate += Math.max(disabledPotential * (maxPct / 100.0), ecCap);
                liveOps.add(new ru.k6lab.core.k6config.LiveControlPlan.Op(
                        o.getName(), execFn, 0.0, o.getExpectedDurationSec()));
                continue;
            }
            Double pctVal = intensityPct != null ? intensityPct.get(o.getName()) : null;
            double pf = pctVal == null ? 1.0 : pctVal / 100.0;
            if (pf <= 0) {
                double zeroPotential = Math.max(0.0, Math.max(o.getRatePerSec(), origArr));
                sumCapacityRate += Math.max(zeroPotential * (maxPct / 100.0), ecCap);
                liveOps.add(new ru.k6lab.core.k6config.LiveControlPlan.Op(
                        o.getName(), execFn, 0.0, o.getExpectedDurationSec()));
                continue;
            }
            boolean scenarioOverridden = plan.baseConfig() == null
                    || !plan.baseConfig().path("scenarios").path(o.getName())
                    .equals(plan.config().path("scenarios").path(o.getName()));
            double rate;
            double levelFactor = (plan.script() != null && !plan.fromProfile() && plan.script().getLevelPct() > 0)
                    ? plan.script().getLevelPct() / 100.0 : 1.0;
            if (o.profileDriven() && !scenarioOverridden && o.getRatePerSec() > 0) {
                rate = o.getRatePerSec() * levelFactor * pf;
            } else {
                rate = ru.k6lab.core.k6config.LiveControlPlan.scenarioArrivalRatePerSec(sc);
                if (rate <= 0 && o.getRatePerSec() > 0) {
                    rate = o.getRatePerSec() * levelFactor * pf;
                } else if (rate <= 0 && "externally-controlled".equals(sc.path("executor").asText(""))) {
                    double vus = Math.max(0, sc.path("vus").asDouble(0));
                    rate = vus > 0 ? (vus / effDur) : 0.0;
                }
            }
            double cleanRate = Double.isFinite(rate) && rate > 0 ? rate : 0.0;
            if (cleanRate > 0) {
                hasPositiveRate = true;
            }
            double opPotential = Math.max(cleanRate, Math.max(o.getRatePerSec(), origArr));
            sumCapacityRate += Math.max(opPotential * (maxPct / 100.0), ecCap);
            liveOps.add(new ru.k6lab.core.k6config.LiveControlPlan.Op(
                    o.getName(), execFn, cleanRate, o.getExpectedDurationSec()));
        }
        // Если в профиле externally-controlled все операции стартовали с vus=0, берём maxVUs как 100% ориентир
        if (!hasPositiveRate && effectiveConfig != null) {
            for (int i = 0; i < liveOps.size(); i++) {
                var prev = liveOps.get(i);
                JsonNode sc = effectiveConfig.path("scenarios").path(prev.name());
                if (sc != null && sc.isObject() && "externally-controlled".equals(sc.path("executor").asText(""))) {
                    double maxV = Math.max(0, sc.path("maxVUs").asDouble(0));
                    double effDur = prev.expectedDurationSec() > 0 ? prev.expectedDurationSec() : 1.0;
                    if (maxV > 0) {
                        liveOps.set(i, new ru.k6lab.core.k6config.LiveControlPlan.Op(
                                prev.name(), prev.execFn(), maxV / effDur, prev.expectedDurationSec()));
                    }
                }
            }
        }
        long cfgDurSec = ru.k6lab.core.k6config.ConfigDuration.of(effectiveConfig).totalSec();
        int durationSec = (int) (cfgDurSec >= 10 ? cfgDurSec : 60);
        return ru.k6lab.core.k6config.LiveControlPlan.of(liveOps, maxPct, durationSec, gens, sumCapacityRate);
    }

    /** Автоматически переводит старые профили с executor=externally-controlled в единый режим пометодных ползунков LiveControlPlan. */
    static LiveControl autoLiveControlFromExternallyControlled(JsonNode config) {
        double sumInitVus = 0.0;
        double sumMaxVus = 0.0;
        if (config != null && config.path("scenarios").isObject()) {
            for (var it = config.path("scenarios").fields(); it.hasNext(); ) {
                JsonNode sc = it.next().getValue();
                if ("externally-controlled".equals(sc.path("executor").asText(""))) {
                    double v = Math.max(0.0, sc.path("vus").asDouble(0.0));
                    double m = Math.max(v, sc.path("maxVUs").asDouble(v));
                    sumInitVus += v;
                    sumMaxVus += m;
                }
            }
        }
        if (sumInitVus <= 0 && sumMaxVus > 0) {
            return new LiveControl(1.0, 100.0);
        }
        double maxPct = 200.0;
        if (sumInitVus > 0 && sumMaxVus > sumInitVus) {
            maxPct = Math.min(ru.k6lab.core.k6config.LiveControlPlan.MAX_MAX_PCT,
                    Math.max(200.0, Math.ceil(sumMaxVus * 100.0 / sumInitVus)));
        }
        return new LiveControl(100.0, maxPct);
    }

    /** Конфиг k6 с интенсивностью, умноженной по операциям на заданные проценты (исходный конфиг плана не меняется). */
    static com.fasterxml.jackson.databind.JsonNode scaledConfig(com.fasterxml.jackson.databind.JsonNode config, Map<String, Double> pct) {
        return scaledConfig(config, pct, 1);
    }

    static com.fasterxml.jackson.databind.JsonNode scaledConfig(com.fasterxml.jackson.databind.JsonNode config, Map<String, Double> pct, int generatorCount) {
        if (config == null || pct == null || pct.isEmpty()) {
            return config;
        }
        com.fasterxml.jackson.databind.node.ObjectNode copy = config.deepCopy();
        pct.forEach((op, p) -> {
            if (p != null && copy.path("scenarios") instanceof com.fasterxml.jackson.databind.node.ObjectNode scenarios
                    && scenarios.path(op) instanceof com.fasterxml.jackson.databind.node.ObjectNode sc) {
                if (p <= 0) {
                    scenarios.remove(op);
                    if (copy.path("thresholds") instanceof com.fasterxml.jackson.databind.node.ObjectNode thr) {
                        List<String> drop = new ArrayList<>();
                        thr.fieldNames().forEachRemaining(k -> {
                            String compact = k.replace(" ", "");
                            if (compact.contains("scenario:" + op + "}") || compact.contains("scenario:" + op + ",")) {
                                drop.add(k);
                            }
                        });
                        drop.forEach(thr::remove);
                    }
                } else {
                    ru.k6lab.core.k6config.ScenarioScaler.scale(sc, p / 100.0, generatorCount);
                }
            }
        });
        return copy;
    }

    private final RunRepository runs;
    private final RunGeneratorRepository runGenerators;
    private final RunStepRepository runSteps;
    private final GeneratorRepository generators;
    private final RunPlanner planner;
    private final LoadService load;
    private final ScriptService scripts;
    private final List<RunGate> gates;
    private final AuditService audit;
    private final ru.k6lab.server.settings.SettingsService settings;
    private final org.springframework.beans.factory.ObjectProvider<ru.k6lab.server.agent.AgentSessionRegistry> registryProvider;
    private final TransactionTemplate tx;

    public RunService(RunRepository runs, RunGeneratorRepository runGenerators, RunStepRepository runSteps,
                      GeneratorRepository generators, RunPlanner planner, LoadService load, ScriptService scripts,
                      List<RunGate> gates,
                      AuditService audit, PlatformTransactionManager txm,
                      ru.k6lab.server.settings.SettingsService settings) {
        this(runs, runGenerators, runSteps, generators, planner, load, scripts, gates, audit, txm, settings, null);
    }

    @org.springframework.beans.factory.annotation.Autowired
    public RunService(RunRepository runs, RunGeneratorRepository runGenerators, RunStepRepository runSteps,
                      GeneratorRepository generators, RunPlanner planner, LoadService load, ScriptService scripts,
                      List<RunGate> gates,
                      AuditService audit, PlatformTransactionManager txm,
                      ru.k6lab.server.settings.SettingsService settings,
                      org.springframework.beans.factory.ObjectProvider<ru.k6lab.server.agent.AgentSessionRegistry> registryProvider) {
        this.runs = runs;
        this.runGenerators = runGenerators;
        this.runSteps = runSteps;
        this.generators = generators;
        this.planner = planner;
        this.load = load;
        this.scripts = scripts;
        this.gates = gates;
        this.audit = audit;
        this.settings = settings;
        this.registryProvider = registryProvider;
        this.tx = new TransactionTemplate(txm);
    }

    // ------------------------------------------------------------------ создание

    /** Возможные причины, по которым запуск сейчас недоступен (диагностика Prometheus и т.п.). */
    public Optional<String> blockReason() {
        for (RunGate g : gates) {
            Optional<String> r = g.blockReason();
            if (r.isPresent()) {
                return r;
            }
        }
        return Optional.empty();
    }

    public Run create(CreateRequest req) throws IOException {
        blockReason().ifPresent(reason -> {
            throw new IllegalStateException(reason);
        });
        Script script = scripts.get(req.scriptId());

        // выбор генераторов
        List<GeneratorSel> sel = req.generators() == null ? List.of() : req.generators();
        if (sel.isEmpty()) {
            throw new IllegalArgumentException("Выберите генераторы");
        }
        Set<Long> seen = new HashSet<>();
        for (GeneratorSel g : sel) {
            if (g.weight() < 1) {
                throw new IllegalArgumentException("Вес генератора должен быть положительным целым");
            }
            if (!seen.add(g.generatorId())) {
                throw new IllegalArgumentException("Генератор выбран дважды");
            }
            if (!generators.existsById(g.generatorId())) {
                throw new IllegalArgumentException("Генератор не найден");
            }
        }
        int count = sel.size();

        // нагрузка из профиля (запуск по расписанию с профилем) вместо сохранённой в скрипте
        LoadService.BuiltLoad built = req.overrides() != null && req.overrides().profileId() != null
                ? load.fromProfile(script.getId(), req.overrides().profileId()) : null;
        RunPlan plan = planner.plan(script.getId(), count, built);
        if (!plan.ok()) {
            throw new IllegalArgumentException("Скрипт нельзя запустить: " + String.join("; ", plan.errors()));
        }

        Run run = new Run();
        run.setScriptId(script.getId());
        run.setScriptName(script.getName());
        run.setFailurePolicy(req.failurePolicy() == null ? Run.FailurePolicy.CONTINUE : req.failurePolicy());
        run.setPrepareTimeoutSec(req.prepareTimeoutSec() == null || req.prepareTimeoutSec() < 10 ? 120 : req.prepareTimeoutSec());
        Map<String, Object> request = new LinkedHashMap<>();
        request.put("generators", sel.stream().map(g -> Map.of("id", g.generatorId(), "weight", g.weight())).toList());
        if (req.poolMode()) {
            request.put("poolMode", true);
            request.put("generatorCount", count);
        }
        if (req.flags() != null && !req.flags().isEmpty()) {
            request.put("k6Flags", req.flags().stream().map(Enum::name).toList());
        }
        RunService.Overrides ov = req.overrides();
        if (ov != null && ov.scheduleId() != null) {
            request.put("scheduleId", ov.scheduleId());
        }
        if (ov != null && ov.profileId() != null) {
            request.put("loadProfileId", ov.profileId());
            if (ov.profileName() != null) {
                request.put("loadProfileName", ov.profileName());
            }
        }
        if (ov != null && ov.intensityPct() != null && !ov.intensityPct().isEmpty()) {
            Map<String, Double> nonDefaultIntensity = new LinkedHashMap<>();
            ov.intensityPct().forEach((opName, pctVal) -> {
                if (opName != null && pctVal != null && Math.abs(pctVal - 100.0) > 1e-9) {
                    nonDefaultIntensity.put(opName, pctVal);
                }
            });
            if (!nonDefaultIntensity.isEmpty()) {
                request.put("intensityPct", nonDefaultIntensity);
            }
        }
        run.setRequest(request);
        if (ov != null && ov.intensityPct() != null) {
            Set<String> known = plan.operations().stream().map(LoadOperation::getName).collect(java.util.stream.Collectors.toSet());
            for (String op : ov.intensityPct().keySet()) {
                if (!known.contains(op)) {
                    throw new IllegalArgumentException("Интенсивность задана для операции «" + op + "», которой нет в нагрузке скрипта");
                }
            }
        }
        JsonNode scaledEffectiveConfig = ov != null && ov.scalesLoad() ? scaledConfig(plan.config(), ov.intensityPct(), count) : plan.config();
        JsonNode effectiveConfig = scaledEffectiveConfig;
        if (effectiveConfig != null && effectiveConfig.path("scenarios").isEmpty()) {
            throw new IllegalArgumentException("Все операции имеют нулевую интенсивность — нагрузки не будет");
        }
        ru.k6lab.core.k6config.LiveControlPlan live = null;
        LiveControl effectiveLive = req.live();
        if (effectiveLive == null && hasExecutor(effectiveConfig, "externally-controlled")) {
            effectiveLive = autoLiveControlFromExternallyControlled(effectiveConfig);
        }
        if (effectiveLive != null) {
            // живой режим: интенсивность меняется числом VU и весами операций с ползунками по каждому методу
            double startPct = effectiveLive.startPct();
            live = buildLiveControlPlan(plan, ov == null ? null : ov.intensityPct(), count, startPct, effectiveLive.maxPct());
            int durationSec = live.durationSec();
            JsonNode prevConfig = effectiveConfig;
            com.fasterxml.jackson.databind.node.ObjectNode liveCfg = live.config(startPct);
            if (settings != null && !settings.urlNameTag()) {
                com.fasterxml.jackson.databind.node.ArrayNode sysTags = liveCfg.withArray("systemTags");
                for (int i = sysTags.size() - 1; i >= 0; i--) {
                    if ("name".equals(sysTags.get(i).asText())) {
                        sysTags.remove(i);
                    }
                }
            }
            // Сохраняем глобальный env (и не-нагрузочные опции конфига) в сценарии k6lab_live
            com.fasterxml.jackson.databind.node.ObjectNode liveScEnv = liveCfg.withObject("scenarios")
                    .withObject(ru.k6lab.core.k6config.LiveControlPlan.SCENARIO)
                    .withObject("env");
            Set<String> reservedLiveEnv = Set.of("K6LAB_LIVE_PLAN", "K6LAB_LIVE_PACING_MS", "PACING_MS",
                    ru.k6lab.core.k6config.K6ConfigGenerator.WARMUP_END_ENV);
            if (prevConfig != null && prevConfig.isObject()) {
                Set<String> reservedTop = Set.of("systemTags", "summaryTrendStats", "scenarios", "thresholds",
                        "stages", "vus", "duration", "iterations", "maxDuration");
                prevConfig.fields().forEachRemaining(e -> {
                    if (!reservedTop.contains(e.getKey())) {
                        liveCfg.set(e.getKey(), e.getValue().deepCopy());
                    }
                });
                if (prevConfig.path("env").isObject()) {
                    prevConfig.path("env").fields().forEachRemaining(e -> {
                        String k = e.getKey();
                        String val = e.getValue().asText("");
                        if (!reservedLiveEnv.contains(k) && !val.contains("${secret:") && !liveScEnv.has(k)) {
                            liveScEnv.put(k, val);
                        }
                    });
                }
                if (prevConfig.path("scenarios").isObject()) {
                    prevConfig.path("scenarios").fields().forEachRemaining(scEntry -> {
                        JsonNode scEnvNode = scEntry.getValue().path("env");
                        if (scEnvNode.isObject()) {
                            scEnvNode.fields().forEachRemaining(e -> {
                                String k = e.getKey();
                                String val = e.getValue().asText("");
                                if (!reservedLiveEnv.contains(k) && !val.contains("${secret:") && !liveScEnv.has(k)) {
                                    liveScEnv.put(k, val);
                                }
                            });
                        }
                    });
                }
            }
            Map<String, String> effectiveEnv = ov != null && ov.env() != null
                    ? ov.env()
                    : (built != null ? built.env() : script.getEnv());
            if (effectiveEnv != null) {
                effectiveEnv.forEach((k, v) -> {
                    if (k != null && v != null && !reservedLiveEnv.contains(k)) {
                        if (v.contains("${secret:")) {
                            liveScEnv.remove(k);
                        } else {
                            liveScEnv.put(k, v);
                        }
                    }
                });
            }
            effectiveConfig = liveCfg;
            Map<String, Object> lc = new LinkedHashMap<>();
            lc.put("startPct", startPct);
            lc.put("maxPct", live.maxPct());
            lc.put("maxRatePerSec", live.maxRatePerSec());
            lc.put("durationSec", durationSec);
            lc.put("pacingMs", live.pacingMs());
            lc.put("vusAt100", live.vusAt100());
            lc.put("maxVus", live.maxVus());
            lc.put("totalRatePerSec", live.totalRatePerSec());
            lc.put("ops", live.ops().stream().map(o -> {
                Map<String, Object> om = new LinkedHashMap<>();
                om.put("name", o.name());
                om.put("execFn", o.execFn());
                om.put("ratePerSec", o.ratePerSec());
                om.put("expectedDurationSec", o.expectedDurationSec());
                return om;
            }).toList());
            request.put(LIVE_KEY, lc);
            run.setRequest(request);
        }
        run.setK6Config(effectiveConfig);
        run.setScriptVersionId(plan.version().getId());
        RunSnapshot snapshot = buildSnapshot(plan, scaledEffectiveConfig, ov, built);
        if (live != null) {
            double startLevel = live.levelFor(live.vusFor(effectiveLive.startPct()));
            List<String> warn = new ArrayList<>(snapshot.warnings() == null ? List.of() : snapshot.warnings());
            warn.add(0, String.format(java.util.Locale.ROOT,
                    "Живое управление интенсивностью: старт %s%%, потолок %s%%, итерация каждые %d мс на VU, 100%% = %.1f VU",
                    fmtPct(startLevel), fmtPct(live.maxPct()), live.pacingMs(), live.vusAt100()));
            snapshot = snapshot.withLive(List.of(new RunSnapshot.StepInfo(1, fmtPct(startLevel) + "%", startLevel, 0, live.durationSec())), warn);
        }
        run.setSnapshot(MAPPER.convertValue(snapshot, new com.fasterxml.jackson.core.type.TypeReference<Map<String, Object>>() {
        }));
        var auth = SecurityContextHolder.getContext().getAuthentication();
        run.setCreatedBy(auth == null ? "system" : auth.getName());
        Run saved = runs.save(run);
        audit.record("run.create", "run", saved.getId(), Map.of("script", script.getName(), "generators", count));
        return saved;
    }

    private RunSnapshot buildSnapshot(RunPlan plan, JsonNode effectiveConfig, RunService.Overrides ov, LoadService.BuiltLoad built) {
        ScriptVersion v = plan.version();
        Script script = plan.script();
        List<RunSnapshot.OpInfo> ops = new ArrayList<>();
        for (LoadOperation o : plan.operations()) {
            // цель интенсивности в итогах - с учётом процента запуска по расписанию
            double f = ov == null || ov.intensityPct() == null || ov.intensityPct().get(o.getName()) == null ? 1 : ov.intensityPct().get(o.getName()) / 100.0;
            ops.add(new RunSnapshot.OpInfo(o.getName(), o.getExecFn(), o.getRatePerSec() * f, o.getExpectedDurationSec(),
                    o.getSlaPercentile(), o.getSlaThresholdMs(), o.getMaxErrorPct(), o.getFailureSource().name(), o.isEnabled() && f > 0,
                    ru.k6lab.core.k6config.K6ConfigGenerator.warmupRatePerSec(o.toSpec()) * f));
        }
        List<ru.k6lab.core.profile.StepPlan> effectiveSteps = (ov != null && ov.scalesLoad() && effectiveConfig != null)
                ? planner.extractSteps(script, v, plan.operations(), effectiveConfig, true)
                : plan.steps();
        List<RunSnapshot.StepInfo> steps = effectiveSteps.stream()
                .map(st -> new RunSnapshot.StepInfo(st.no(), st.label(), st.levelPct(), st.rampSec(), st.holdSec())).toList();
        List<RunSnapshot.DataFileInfo> data = (built != null ? built.dataFiles() : load.dataFiles(script.getId())).stream()
                .map(d -> new RunSnapshot.DataFileInfo(d.getPath(), d.getMode().name(), d.isHasHeader(), d.isConsumed())).toList();
        Map<String, Object> rawStop = new LinkedHashMap<>();
        if (built != null && built.stop() != null) {
            rawStop.putAll(built.stop());
        } else if (script.getStopCriteria() != null) {
            rawStop.putAll(script.getStopCriteria());
        }
        var stopCfg = LoadCriteria.stop(rawStop);
        var baseSuccess = LoadCriteria.success(script.getSuccessCriteria());
        var effectiveSuccess = (baseSuccess.maxDroppedPct() <= 0 && stopCfg.droppedEnabled() && stopCfg.maxDroppedPct() > 0)
                ? new ru.k6lab.core.analysis.StepAnalysis.SuccessCriteria(
                        baseSuccess.minRatePct(), baseSuccess.maxDropped(), baseSuccess.maxCpuPct(), stopCfg.maxDroppedPct())
                : baseSuccess;
        int actualWarmupSec = plan.warmupSec();
        return new RunSnapshot(
                new RunSnapshot.ScriptInfo(script.getId(), script.getName(), v.getId(), v.getNumber(), v.getSha256(), v.getEntrypoint(),
                        v.getSource().name(), v.getCommitHash(), v.getGitBranch()),
                ov != null && ov.env() != null ? new java.util.LinkedHashMap<>(ov.env()) : built != null ? new java.util.LinkedHashMap<>(built.env()) : script.getEnv(), ops, steps, plan.gracefulStopSec(), plan.gracefulRampDownSec(), data,
                LoadCriteria.stopToMap(stopCfg, LoadCriteria.customChecks(rawStop)),
                LoadCriteria.successToMap(effectiveSuccess), v != null && v.isUsesHelper(),
                List.of(), null, withScheduleNote(plan.warnings(), ov),
                actualWarmupSec <= 0 ? null : new RunSnapshot.Warmup(actualWarmupSec, 0));
    }

    /** Предупреждения плана плюс пометка, что запуск шёл по расписанию с изменённой нагрузкой или переменными. */
    private static List<String> withScheduleNote(List<String> warnings, Overrides ov) {
        if (ov == null || (ov.scheduleId() == null && ov.profileName() == null)) {
            return warnings;
        }
        List<String> out = new ArrayList<>(warnings);
        StringBuilder sb = new StringBuilder(ov.scheduleId() == null ? "Запуск с профилем нагрузки «" + ov.profileName() + "»"
                : "Запуск по расписанию (#" + ov.scheduleId() + ")");
        if (ov.scheduleId() != null && ov.profileName() != null) {
            sb.append(", профиль нагрузки «").append(ov.profileName()).append('»');
        }
        if (ov.scheduledBy() != null) {
            sb.append(", назначил ").append(ov.scheduledBy());
        }
        if (ov.scalesLoad()) {
            sb.append(". Интенсивность: ");
            ov.intensityPct().entrySet().stream().filter(e -> e.getValue() != null && Math.abs(e.getValue() - 100) > 1e-9)
                    .forEach(e -> sb.append(e.getKey()).append(' ').append(java.math.BigDecimal.valueOf(e.getValue()).stripTrailingZeros().toPlainString()).append("% "));
        }
        if (ov.env() != null) {
            sb.append(". Переменные заданы при планировании");
        }
        out.add(0, sb.toString().trim());
        return out;
    }

    // ------------------------------------------------------------------ чтение

    public long count() {
        return runs.count();
    }

    public Run get(Long id) {
        return runs.findById(id).orElseThrow(() -> new IllegalArgumentException("Запуск не найден"));
    }

    public List<Run> search(Long scriptId, RunStatus status, int limit) {
        var pr = PageRequest.of(0, Math.max(1, Math.min(limit, 500)));
        if (scriptId == null) {
            return status == null ? runs.searchAll(pr) : runs.searchAllByStatus(status, pr);
        }
        return status == null ? runs.searchByScriptId(scriptId, pr) : runs.searchByScriptIdAndStatus(scriptId, status, pr);
    }

    /** Постраничный список запусков (для пагинации запусков на странице скрипта). */
    public org.springframework.data.domain.Page<Run> searchPage(Long scriptId, RunStatus status, int page, int size) {
        int safeSize = Math.max(5, Math.min(size, 100));
        int safePage = Math.max(0, page);
        var res = querySearchPage(scriptId, status, PageRequest.of(safePage, safeSize));
        if (res.getTotalPages() > 0 && safePage >= res.getTotalPages()) {
            res = querySearchPage(scriptId, status, PageRequest.of(res.getTotalPages() - 1, safeSize));
        }
        return res;
    }

    private org.springframework.data.domain.Page<Run> querySearchPage(Long scriptId, RunStatus status,
                                                                      org.springframework.data.domain.Pageable pr) {
        if (scriptId == null) {
            return status == null ? runs.searchPageAll(pr) : runs.searchPageAllByStatus(status, pr);
        }
        return status == null ? runs.searchPageByScriptId(scriptId, pr) : runs.searchPageByScriptIdAndStatus(scriptId, status, pr);
    }

    /** Расширенный поиск запусков с группировкой по итогам (ACTIVE / OK / ISSUES / STOPPED) и текстовым поиском. */
    public org.springframework.data.domain.Page<Run> searchFiltered(Long scriptId, RunStatus status,
                                                                     String group, String query,
                                                                     int page, int size) {
        if ((group == null || group.isBlank()) && (query == null || query.isBlank())) {
            return searchPage(scriptId, status, page, size);
        }
        int safeSize = Math.max(5, Math.min(size, 100));
        int safePage = Math.max(0, page);
        org.springframework.data.jpa.domain.Specification<Run> spec = (root, cq, cb) -> {
            List<jakarta.persistence.criteria.Predicate> preds = new ArrayList<>();
            if (scriptId != null) {
                preds.add(cb.equal(root.get("scriptId"), scriptId));
            }
            if (status != null) {
                preds.add(cb.equal(root.get("status"), status));
            }
            if (group != null && !group.isBlank()) {
                switch (group.trim().toUpperCase()) {
                    case "ACTIVE" -> preds.add(root.get("status").in(
                            RunStatus.QUEUED, RunStatus.PREPARING, RunStatus.RUNNING, RunStatus.STOPPING));
                    case "OK" -> preds.add(cb.and(
                            cb.equal(root.get("status"), RunStatus.FINISHED),
                            cb.isFalse(root.get("thresholdsFailed")),
                            cb.isFalse(root.get("degraded")),
                            cb.isNull(root.get("stopReason"))
                    ));
                    case "ISSUES" -> preds.add(cb.and(
                            root.get("status").in(RunStatus.FINISHED, RunStatus.FAILED, RunStatus.ABORTED),
                            cb.or(
                                    cb.equal(root.get("status"), RunStatus.FAILED),
                                    cb.isTrue(root.get("thresholdsFailed")),
                                    cb.isTrue(root.get("degraded"))
                            )
                    ));
                    case "STOPPED" -> preds.add(cb.and(
                            root.get("status").in(RunStatus.FINISHED, RunStatus.FAILED, RunStatus.ABORTED),
                            cb.or(
                                    cb.equal(root.get("status"), RunStatus.ABORTED),
                                    cb.isNotNull(root.get("stopReason"))
                            )
                    ));
                    default -> {
                    }
                }
            }
            if (query != null && !query.isBlank()) {
                String qNorm = query.trim().toLowerCase();
                String pattern = "%" + qNorm + "%";
                List<jakarta.persistence.criteria.Predicate> orPreds = new ArrayList<>();
                String digits = qNorm.startsWith("#") ? qNorm.substring(1).trim() : qNorm;
                if (!digits.isEmpty() && digits.chars().allMatch(Character::isDigit)) {
                    try {
                        orPreds.add(cb.equal(root.get("id"), Long.parseLong(digits)));
                    } catch (NumberFormatException ignored) {
                    }
                }
                orPreds.add(cb.like(cb.lower(root.get("scriptName")), pattern));
                orPreds.add(cb.like(cb.lower(cb.coalesce(root.get("createdBy"), "")), pattern));
                orPreds.add(cb.like(cb.lower(cb.coalesce(root.get("conclusion"), "")), pattern));
                orPreds.add(cb.like(cb.lower(cb.coalesce(root.get("stopReason"), "")), pattern));
                orPreds.add(cb.like(cb.lower(cb.coalesce(root.get("error"), "")), pattern));
                preds.add(cb.or(orPreds.toArray(jakarta.persistence.criteria.Predicate[]::new)));
            }
            return preds.isEmpty() ? cb.conjunction() : cb.and(preds.toArray(jakarta.persistence.criteria.Predicate[]::new));
        };

        var sort = org.springframework.data.domain.Sort.by(org.springframework.data.domain.Sort.Direction.DESC, "id");
        var res = runs.findAll(spec, PageRequest.of(safePage, safeSize, sort));
        if (res.getTotalPages() > 0 && safePage >= res.getTotalPages()) {
            res = runs.findAll(spec, PageRequest.of(res.getTotalPages() - 1, safeSize, sort));
        }
        return res;
    }

    /** Быстрая агрегация счётчиков статусов одним SQL-запросом без чтения тяжёлых JSON-колонок. */
    public Map<String, Long> groupCounts(Long scriptId) {
        RunRepository.GroupCountsProjection p = scriptId == null
                ? runs.aggregateGroupCountsAll()
                : runs.aggregateGroupCountsByScriptId(scriptId);
        Map<String, Long> m = new LinkedHashMap<>();
        m.put("all", p == null ? 0L : p.getAllCount());
        m.put("active", p == null ? 0L : p.getActiveCount());
        m.put("ok", p == null ? 0L : p.getOkCount());
        m.put("issues", p == null ? 0L : p.getIssuesCount());
        m.put("stopped", p == null ? 0L : p.getStoppedCount());
        return m;
    }

    /** Run, занимающие генераторы (для восстановления после рестарта сервера). */
    public List<Run> activeRuns() {
        return runs.findByStatusIn(List.of(RunStatus.PREPARING, RunStatus.RUNNING, RunStatus.STOPPING));
    }

    /** Последний запуск для каждого скрипта из переданного списка одним SQL-запросом (без N+1). */
    public Map<Long, Run> latestByScriptIds(java.util.Collection<Long> scriptIds) {
        if (scriptIds == null || scriptIds.isEmpty()) {
            return Map.of();
        }
        Map<Long, Run> out = new java.util.HashMap<>();
        for (Run r : runs.findLatestByScriptIds(scriptIds)) {
            if (r.getScriptId() != null) {
                out.put(r.getScriptId(), r);
            }
        }
        return out;
    }

    /** Run, уже занимающие или ожидающие выдачи генераторов (включая QUEUED, чтобы планировщик не бронировал те же хосты поверх них). */
    public List<Run> activeAndQueuedRuns() {
        return runs.findByStatusIn(List.of(RunStatus.QUEUED, RunStatus.PREPARING, RunStatus.RUNNING, RunStatus.STOPPING));
    }

    /** Идентификаторы генераторов, закреплённых за активным или стоящим в QUEUED запуском. */
    public List<Long> assignedGeneratorIds(Run r, List<RunGenerator> assigned) {
        List<Long> out = new ArrayList<>();
        if (assigned != null) {
            for (RunGenerator rg : assigned) {
                if (rg.getGeneratorId() != null && !rg.getStatus().isDone()) {
                    out.add(rg.getGeneratorId());
                }
            }
        }
        if (out.isEmpty() && r != null && r.getRequest() != null && r.getRequest().get("generators") instanceof List<?> sel) {
            for (Object item : sel) {
                if (item instanceof Map<?, ?> m && m.get("id") instanceof Number num) {
                    out.add(num.longValue());
                }
            }
        }
        return out;
    }

    /** Пакетно считает занятые и ожидающие в QUEUED слоты по каждому генератору одним батчем без N+1 запросов. */
    public Map<Long, Integer> activeAndQueuedSlotsByGenerator() {
        List<Run> activeList = activeAndQueuedRuns();
        if (activeList.isEmpty()) {
            return Map.of();
        }
        Map<Long, List<RunGenerator>> gensByRun = generatorsByRunIds(activeList.stream().map(Run::getId).toList());
        Map<Long, Integer> out = new java.util.HashMap<>();
        for (Run r : activeList) {
            for (Long gid : assignedGeneratorIds(r, gensByRun.getOrDefault(r.getId(), List.of()))) {
                out.merge(gid, 1, Integer::sum);
            }
        }
        return out;
    }

    /** Проверяет наличие живого WebSocket-соединения после HELLO (с совместимостью для бестокеновых фикстур интеграционных тестов). */
    public boolean isGeneratorLiveConnected(Generator g) {
        if (g == null || g.getId() == null) {
            return false;
        }
        ru.k6lab.server.agent.AgentSessionRegistry reg = registryProvider != null ? registryProvider.getIfAvailable() : null;
        if (reg != null && reg.isConnected(g.getId())) {
            return true;
        }
        return g.getAgentTokenHash() == null && g.getOneTimeTokenHash() == null;
    }

    /** Проверяет, может ли генератор прямо сейчас принять новый запуск с учётом живой сессии агента и очереди QUEUED. */
    public boolean isGeneratorFreeNow(Generator g, Map<Long, Integer> activeAndQueuedByGen) {
        if (g == null || g.getStatus() != Generator.Status.ONLINE || g.isMaintenance() || !isGeneratorLiveConnected(g)) {
            return false;
        }
        int maxSlots = Math.max(1, g.getMaxConcurrentRuns());
        int used = Math.max(g.getActiveRuns(),
                activeAndQueuedByGen != null ? activeAndQueuedByGen.getOrDefault(g.getId(), 0) : 0);
        return used < maxSlots;
    }

    public List<RunGenerator> generatorsOf(Long runId) {
        return runGenerators.findByRunIdOrderBySeqIndexAsc(runId);
    }

    /** Пакетная загрузка генераторов для набора запусков одним SQL-запросом (без N+1 на таймлайне). */
    public Map<Long, List<RunGenerator>> generatorsByRunIds(java.util.Collection<Long> runIds) {
        if (runIds == null || runIds.isEmpty()) {
            return Map.of();
        }
        Map<Long, List<RunGenerator>> out = new java.util.HashMap<>();
        for (RunGenerator rg : runGenerators.findByRunIdIn(runIds)) {
            out.computeIfAbsent(rg.getRunId(), k -> new ArrayList<>()).add(rg);
        }
        out.values().forEach(list -> list.sort(java.util.Comparator.comparingInt(RunGenerator::getSeqIndex)));
        return out;
    }

    /** Завершившиеся запуски начиная с указанного момента (с ограничением сверху). */
    public List<Run> finishedSince(Instant cutoff, int limit) {
        return runs.findFinishedSince(cutoff, PageRequest.of(0, Math.max(1, Math.min(500, limit))));
    }

    public List<RunStep> stepsOf(Long runId) {
        return runSteps.findByRunIdOrderByStepNoAsc(runId);
    }

    /** Пакетная загрузка ступеней для набора запусков одним SQL-запросом (без N+1 на дашборде и в списках). */
    public Map<Long, List<RunStep>> stepsByRunIds(java.util.Collection<Long> runIds) {
        if (runIds == null || runIds.isEmpty()) {
            return Map.of();
        }
        Map<Long, List<RunStep>> out = new java.util.HashMap<>();
        for (RunStep rs : runSteps.findByRunIdInOrderByRunIdAscStepNoAsc(runIds)) {
            out.computeIfAbsent(rs.getRunId(), k -> new ArrayList<>()).add(rs);
        }
        return out;
    }

    public RunSnapshot snapshot(Run run) {
        if (run == null || run.getSnapshot() == null || run.getSnapshot().isEmpty()) {
            return RunSnapshot.EMPTY;
        }
        RunSnapshot snap = MAPPER.convertValue(run.getSnapshot(), RunSnapshot.class);
        return snap != null ? snap : RunSnapshot.EMPTY;
    }

    public ScriptVersion versionOf(Run run) {
        return scripts.version(run.getScriptVersionId());
    }

    // ------------------------------------------------------------------ изменение

    /** Изменение run в короткой транзакции с повтором при конфликте версий. */
    public Run update(Long id, Consumer<Run> change) {
        for (int attempt = 0; ; attempt++) {
            try {
                return tx.execute(st -> {
                    Run r = runs.findById(id).orElseThrow();
                    change.accept(r);
                    return runs.saveAndFlush(r);
                });
            } catch (OptimisticLockingFailureException e) {
                if (attempt >= 4) {
                    throw e;
                }
            }
        }
    }

    public RunGenerator updateGenerator(Long id, Consumer<RunGenerator> change) {
        return tx.execute(st -> {
            RunGenerator g = runGenerators.findById(id).orElseThrow();
            change.accept(g);
            return runGenerators.save(g);
        });
    }

    public void updateGeneratorCounters(Long id, long vus, long iterations, long dropped) {
        tx.executeWithoutResult(st -> runGenerators.updateCounters(id, vus, iterations, dropped));
    }

    public boolean consumeArtifact(Long runGeneratorId, Instant now) {
        return Boolean.TRUE.equals(tx.execute(st -> runGenerators.consumeArtifactIfUnused(runGeneratorId, now) > 0));
    }

    public void touchArtifactConsumed(Long runGeneratorId, Instant now) {
        tx.executeWithoutResult(st -> runGenerators.touchArtifactConsumed(runGeneratorId, now));
    }

    public void saveSteps(Long runId, List<RunStep> steps) {
        tx.executeWithoutResult(st -> {
            runSteps.deleteByRunId(runId);
            runSteps.flush();
            runSteps.saveAll(steps);
        });
    }

    /** Атомарно обновляет plannedStartAt/initSec запуска и пересохраняет run_step в одной транзакции (с повтором при конфликте версий). */
    public Run updatePlannedStartAndSteps(Long runId, Instant plannedStartAt, Integer initSec, List<RunStep> steps) {
        for (int attempt = 0; ; attempt++) {
            try {
                return tx.execute(st -> {
                    Run r = runs.findById(runId).orElseThrow();
                    r.setPlannedStartAt(plannedStartAt);
                    if (initSec != null) {
                        r.setInitSec(initSec);
                    }
                    Run saved = runs.saveAndFlush(r);
                    runSteps.deleteByRunId(runId);
                    runSteps.flush();
                    runSteps.saveAll(steps);
                    return saved;
                });
            } catch (OptimisticLockingFailureException e) {
                if (attempt >= 4) {
                    throw e;
                }
            }
        }
    }

    public void setConclusion(Long runId, String conclusion, String comment) {
        setReportDetails(runId, conclusion, comment, null);
    }

    public void setReportDetails(Long runId, String conclusion, String comment, Map<String, Object> reportConfig) {
        update(runId, r -> {
            if (conclusion != null) {
                r.setConclusion(conclusion.isBlank() ? null : conclusion.strip());
            } else if (reportConfig == null) {
                r.setConclusion(null);
            }
            if (comment != null) {
                r.setConclusionComment(comment.isBlank() ? null : comment.replace("\r\n", "\n").strip());
            } else if (reportConfig == null) {
                r.setConclusionComment(null);
            }
            if (reportConfig != null) {
                Map<String, Object> reqCopy = r.getRequest() != null
                        ? new LinkedHashMap<>(r.getRequest())
                        : new LinkedHashMap<>();
                reqCopy.put("reportConfig", ru.k6lab.server.result.ReportConfig.fromMap(reportConfig).toMap());
                r.setRequest(reqCopy);
            }
        });
        audit.record("run.conclusion", "run", runId, null);
    }

    public void setReportConfigOnly(Long runId, Map<String, Object> reportConfig) {
        update(runId, r -> {
            Map<String, Object> reqCopy = r.getRequest() != null
                    ? new LinkedHashMap<>(r.getRequest())
                    : new LinkedHashMap<>();
            reqCopy.put("reportConfig", ru.k6lab.server.result.ReportConfig.fromMap(reportConfig).toMap());
            r.setRequest(reqCopy);
        });
        audit.record("run.report_config", "run", runId, null);
    }

    /**
     * Закрепляет/снимает эталонный (baseline) флаг на прогоне. При установке {@code baseline = true}
     * снимает прежний эталон того же {@code (scriptId, loadProfileId)}, чтобы у пары скрипт/профиль был один эталон.
     */
    public Run setBaseline(Long runId, boolean baseline) {
        Run updated = tx.execute(st -> {
            Run r = runs.findById(runId).orElseThrow(() -> new IllegalArgumentException("Запуск не найден"));
            if (baseline && r.getScriptId() != null) {
                Object lp = r.getRequest() != null ? r.getRequest().get("loadProfileId") : null;
                String profileStr = lp == null ? "" : String.valueOf(lp).trim();
                if (!profileStr.isEmpty()) {
                    runs.clearBaselineForProfile(r.getScriptId(), profileStr, r.getId());
                } else {
                    runs.clearBaselineForBaseLoad(r.getScriptId(), r.getId());
                }
            }
            r.setBaseline(baseline);
            return runs.saveAndFlush(r);
        });
        audit.record("run.baseline", "run", runId, Map.of("baseline", updated.isBaseline()));
        return updated;
    }

    /** Возвращает ID текущего эталонного прогона для той же пары {@code (scriptId, loadProfileId)}, если он назначен. */
    public Long findBaselineRunId(Run run) {
        if (run == null || run.getScriptId() == null) {
            return null;
        }
        Object lp = run.getRequest() != null ? run.getRequest().get("loadProfileId") : null;
        String profileStr = lp == null ? "" : String.valueOf(lp).trim();
        if (!profileStr.isEmpty()) {
            return runs.findBaselineRunIdForProfile(run.getScriptId(), profileStr).orElse(null);
        }
        return runs.findBaselineRunIdForBaseLoad(run.getScriptId()).orElse(null);
    }

    public JsonNode config(Run run) {
        return run.getK6Config();
    }

    public Generator generator(Long id) {
        return generators.findById(id).orElse(null);
    }
}
