package ru.k6lab.server.result;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.context.event.EventListener;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import ru.k6lab.core.analysis.StepAnalysis;
import ru.k6lab.core.prom.PromQueries;
import ru.k6lab.server.load.LoadCriteria;
import ru.k6lab.server.load.LoadForm;
import ru.k6lab.server.load.LoadJson;
import ru.k6lab.server.load.LoadProfileStore;
import ru.k6lab.server.metrics.MetricNamesService;
import ru.k6lab.server.metrics.PrometheusClient;
import ru.k6lab.server.run.Run;
import ru.k6lab.server.run.RunGenerator;
import ru.k6lab.server.run.RunOrchestrator;
import ru.k6lab.server.run.RunService;
import ru.k6lab.server.run.RunSnapshot;
import ru.k6lab.server.run.RunStep;
import ru.k6lab.server.settings.SettingsService;

import java.io.IOException;
import java.sql.Timestamp;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/**
 * Итоги по ступеням после завершения run. Окно ступени: удержание без первых {@link #settleSec} секунд (выход на режим);
 * все значения - один instant-запрос на конце окна по диапазону окна (перцентили - только histogram_quantile по native
 * histograms, суммарно по всем генераторам; усреднения перцентилей нет). Результат сохраняется в run_result.
 */
@Service
public class StepResultService {

    private static final Logger log = LoggerFactory.getLogger(StepResultService.class);
    public static final int SETTLE_SEC = 20;
    /** Минимальная длина окна, при которой ступень вообще оценивается. */
    public static final int MIN_WINDOW_SEC = 10;
    /** Интервал проверок автостопа по реальному времени и шаг сетки оценки кастомных метрик (секунд). */
    public static final long CHECK_INTERVAL_SEC = 15L;
    /** Метрики приходят в Prometheus через remote write с задержкой: перед расчётом ждём. */
    static final long WAIT_BEFORE_COMPUTE_SEC = 5;
    /** Дольше этого не ждём, пока Prometheus получит последние сэмплы run. */
    static final long MAX_WAIT_FOR_METRICS_SEC = 90;
    /** Кеш предварительных итогов во время теста, чтобы частые обновления вкладки не перегружали Prometheus. */
    static final long PREVIEW_CACHE_TTL_MS = 10_000;

    private record PreviewEntry(ResultData data, long createdMs) {
    }

    /** Максимум записей в previewCache (защита от утечки, если тест никогда не вызвал RunFinished). */
    private static final int MAX_PREVIEW_CACHE = 100;
    private static final long WINDOW_CACHE_TTL_MS = 60_000L;

    private final java.util.concurrent.ConcurrentHashMap<Long, PreviewEntry> previewCache = new java.util.concurrent.ConcurrentHashMap<>();
    private final java.util.concurrent.ConcurrentHashMap<String, PreviewEntry> windowCache = new java.util.concurrent.ConcurrentHashMap<>();

    private final RunService runService;
    private final PrometheusClient prom;
    private final SettingsService settings;
    private final MetricNamesService names;
    private final ChartVariableStore chartVariables;
    private final ChartTemplateStore chartTemplates;
    private final ru.k6lab.server.script.ScriptService scripts;
    private final LoadProfileStore profiles;
    private final JdbcTemplate jdbc;
    private final ObjectMapper mapper;
    private final java.util.concurrent.ScheduledExecutorService worker = Executors.newScheduledThreadPool(2, r -> {
        Thread t = new Thread(r, "step-results");
        t.setDaemon(true);
        return t;
    });

    public StepResultService(RunService runService, PrometheusClient prom, SettingsService settings, MetricNamesService names,
                             ChartVariableStore chartVariables, ChartTemplateStore chartTemplates,
                             ru.k6lab.server.script.ScriptService scripts,
                             JdbcTemplate jdbc, ObjectMapper mapper) {
        this(runService, prom, settings, names, chartVariables, chartTemplates, scripts, null, jdbc, mapper);
    }

    @Autowired
    public StepResultService(RunService runService, PrometheusClient prom, SettingsService settings, MetricNamesService names,
                             ChartVariableStore chartVariables, ChartTemplateStore chartTemplates,
                             ru.k6lab.server.script.ScriptService scripts, LoadProfileStore profiles,
                             JdbcTemplate jdbc, ObjectMapper mapper) {
        this.runService = runService;
        this.prom = prom;
        this.settings = settings;
        this.names = names;
        this.chartVariables = chartVariables;
        this.chartTemplates = chartTemplates;
        this.scripts = scripts;
        this.profiles = profiles;
        this.jdbc = jdbc;
        this.mapper = mapper;
    }

    @PreDestroy
    void shutdown() {
        worker.shutdownNow();
    }

    @EventListener
    public void onFinished(RunOrchestrator.RunFinished ev) {
        long runId = ev.runId();
        previewCache.remove(runId);
        long deadline = System.currentTimeMillis() + (WAIT_BEFORE_COMPUTE_SEC + MAX_WAIT_FOR_METRICS_SEC) * 1000L;
        worker.schedule(() -> pollAndCompute(runId, deadline, 0), WAIT_BEFORE_COMPUTE_SEC, TimeUnit.SECONDS);
    }

    /**
     * Неблокирующе ждёт доставки последних сэмплов в Prometheus (перепланирует себя каждые 3 с без sleep в пуле)
     * и по готовности/дедлайну рассчитывает и сохраняет итоги. Транзиентные IOException не обрывают ожидание досрочно.
     */
    private void pollAndCompute(long runId, long deadlineMs, int emptyCount) {
        MDC.put("run_id", String.valueOf(runId));
        try {
            SettingsService.Prometheus p = settings.prometheus();
            if (p.configured() && System.currentTimeMillis() < deadlineMs) {
                Run run = runService.get(runId);
                Instant finished = run.getFinishedAt();
                if (finished != null) {
                    try {
                        PromQueries.Names n = names.names();
                        List<RunGenerator> gens = runService.generatorsOf(runId);
                        boolean multiGen = gens != null && gens.size() > 1;
                        Instant checkAt = Instant.now();
                        List<PrometheusClient.Sample> s = List.of();
                        if (multiGen) {
                            s = prom.query(p, PromQueries.minGeneratorLastSampleTime(n, runId), checkAt);
                        }
                        if (s.isEmpty() || !Double.isFinite(s.get(0).value())) {
                            s = prom.query(p, PromQueries.lastSampleTime(n, runId), checkAt);
                        }
                        boolean ready = !s.isEmpty() && Double.isFinite(s.get(0).value())
                                && s.get(0).value() >= finished.getEpochSecond() - settings.pushIntervalSec();
                        int nextEmpty = s.isEmpty() ? emptyCount + 1 : 0;
                        if (!ready && nextEmpty < 10 && System.currentTimeMillis() + 3000L < deadlineMs) {
                            worker.schedule(() -> pollAndCompute(runId, deadlineMs, nextEmpty), 3, TimeUnit.SECONDS);
                            return;
                        }
                    } catch (IOException e) {
                        log.debug("Run {}: ожидание метрик в Prometheus ({}), повторим через 3 с", runId, e.getMessage());
                        if (System.currentTimeMillis() + 3000L < deadlineMs) {
                            worker.schedule(() -> pollAndCompute(runId, deadlineMs, emptyCount), 3, TimeUnit.SECONDS);
                            return;
                        }
                    }
                }
            }
            compute(runId);
        } catch (RuntimeException e) {
            log.error("Run {}: не удалось рассчитать итоги", runId, e);
        } finally {
            MDC.remove("run_id");
        }
    }

    public Optional<ResultData> load(long runId) {
        List<String> rows = jdbc.queryForList("select data::text from run_result where run_id = ?", String.class, runId);
        if (rows.isEmpty()) {
            return Optional.empty();
        }
        try {
            return Optional.of(mapper.readValue(rows.get(0), ResultData.class));
        } catch (JsonProcessingException e) {
            log.warn("Run {}: итоги не читаются: {}", runId, e.getMessage());
            return Optional.empty();
        }
    }

    /** Пакетная загрузка сохранённых итогов run_result одним SQL-запросом (для сравнения прогонов и графиков трендов). */
    public Map<Long, ResultData> loadMany(java.util.Collection<Long> runIds) {
        if (runIds == null || runIds.isEmpty()) {
            return Map.of();
        }
        List<Long> ids = runIds.stream().filter(java.util.Objects::nonNull).distinct().toList();
        if (ids.isEmpty()) {
            return Map.of();
        }
        String placeholders = ids.stream().map(x -> "?").collect(java.util.stream.Collectors.joining(","));
        Map<Long, ResultData> out = new java.util.LinkedHashMap<>();
        jdbc.query("select run_id, data::text from run_result where run_id in (" + placeholders + ")", rs -> {
            long rid = rs.getLong(1);
            String json = rs.getString(2);
            if (json != null && !json.isBlank()) {
                try {
                    out.put(rid, mapper.readValue(json, ResultData.class));
                } catch (JsonProcessingException e) {
                    log.warn("Run {}: итоги не читаются: {}", rid, e.getMessage());
                }
            }
        }, ids.toArray());
        return out;
    }

    /**
     * Возвращает сохранённые итоги либо пересчитывает их.
     * Если в скрипте/снимке добавлены или изменены кастомные метрики Prometheus, автоматически пересчитывает итоги.
     */
    public ResultData getOrCompute(long runId) {
        Run run = runService.get(runId);
        if (run.getStatus() == null || !run.getStatus().isTerminal()) {
            return preview(runId, false);
        }
        Optional<ResultData> opt = load(runId);
        if (opt.isEmpty()) {
            return compute(runId);
        }
        ResultData d = opt.get();
        RunSnapshot snap = runService.snapshot(run);
        List<StepAnalysis.CustomCheck> expected = getEffectiveCustomChecks(run, snap);
        boolean hadSavedCustom = d.steps() != null
                && d.steps().stream().anyMatch(s -> s.customChecks() != null && !s.customChecks().isEmpty());
        if (d.prometheusOk() && expected.isEmpty() && !hadSavedCustom) {
            return d;
        }
        Map<String, String> vars = expected.isEmpty() ? Map.of() : varsForRun(run, snap);
        boolean hasEffectiveSteps = !effectiveSteps(run, snap == null ? RunSnapshot.EMPTY : snap).isEmpty();
        if (d.prometheusOk() && !needsCustomChecksRecompute(d, expected, runId, vars, hasEffectiveSteps)) {
            return d;
        }
        ResultData rebuilt = build(run, snap);
        boolean expiredRetention = run.getStatus().isTerminal() && !hasAnyActualRate(rebuilt) && hasAnyActualRate(d);
        if ((!rebuilt.prometheusOk() && d.prometheusOk()) || expiredRetention) {
            // Если Prometheus временно недоступен или данные прогона уже вышли из retention Prometheus,
            // НИКОГДА не затираем ранее сохранённые метрики ступеней k6 в run_result.
            if (expected.isEmpty() && hadSavedCustom) {
                ResultData stripped = stripCustomChecksFromResult(d);
                saveResultData(runId, stripped);
                return stripped;
            }
            return d;
        }
        saveResultData(runId, rebuilt);
        return rebuilt;
    }

    static boolean hasAnyActualRate(ResultData data) {
        if (data == null || data.steps() == null) {
            return false;
        }
        for (ResultData.StepRow step : data.steps()) {
            if (step.ops() == null) {
                continue;
            }
            for (ResultData.OpRow op : step.ops()) {
                if (op.actualRate() != null && Double.isFinite(op.actualRate())) {
                    return true;
                }
            }
        }
        return false;
    }

    private static ResultData stripCustomChecksFromResult(ResultData d) {
        if (d.steps() == null || d.steps().isEmpty()) {
            return d;
        }
        List<ResultData.StepRow> cleaned = d.steps().stream()
                .map(s -> new ResultData.StepRow(
                        s.stepNo(), s.label(), s.levelPct(), s.status(),
                        s.holdStart(), s.holdEnd(), s.windowStart(), s.windowEnd(),
                        s.reliable(), s.genCpuMax(), s.genOverloaded(),
                        s.reasons(), s.ops(), List.of()))
                .toList();
        return new ResultData(cleaned, d.prometheusOk(), d.error(), d.computedAt(), d.generators());
    }

    private ReportService reportService;

    @org.springframework.context.annotation.Lazy
    @Autowired(required = false)
    void setReportService(ReportService reportService) {
        this.reportService = reportService;
    }

    private void saveResultData(long runId, ResultData data) {
        previewCache.remove(runId);
        String prefix = runId + "|";
        windowCache.keySet().removeIf(k -> k.startsWith(prefix));
        try {
            jdbc.update("insert into run_result (run_id, data, computed_at) values (?, ?::jsonb, now()) "
                    + "on conflict (run_id) do update set data = excluded.data, computed_at = now()", runId, mapper.writeValueAsString(data));
        } catch (JsonProcessingException e) {
            throw new IllegalStateException(e);
        }
        if (reportService != null) {
            reportService.invalidateRun(runId);
        }
    }

    private static long normSourceId(Long sourceId) {
        return sourceId != null && sourceId > 0 ? sourceId : 0L;
    }

    static boolean needsCustomChecksRecompute(ResultData d, List<StepAnalysis.CustomCheck> expected,
                                              Map<String, String> vars, boolean hasEffectiveSteps) {
        return needsCustomChecksRecompute(d, expected, 0L, vars, hasEffectiveSteps);
    }

    static boolean needsCustomChecksRecompute(ResultData d, List<StepAnalysis.CustomCheck> expected,
                                              long runId, Map<String, String> vars, boolean hasEffectiveSteps) {
        if (expected.isEmpty()) {
            // если ранее были сохранённые кастомные проверки, а теперь их удалили — пересчитываем
            return d.steps() != null && d.steps().stream().anyMatch(s -> s.customChecks() != null && !s.customChecks().isEmpty());
        }
        if (d.steps() == null || d.steps().isEmpty()) {
            return hasEffectiveSteps;
        }
        List<String> expSig = expected.stream()
                .map(c -> CustomChartService.title(c.name(), vars) + "|"
                        + CustomChartService.substituteVariables(c.promql(), runId, vars) + "|"
                        + c.normalizedCmp() + "|"
                        + c.threshold() + "|" + (c.unit() == null ? "" : c.unit()) + "|" + c.stepSla() + "|" + c.autoStop()
                        + "|" + c.normalizedAgg() + "|" + normSourceId(c.sourceId()))
                .toList();
        for (ResultData.StepRow s : d.steps()) {
            List<ResultData.CustomMetricRow> actual = s.customChecks();
            if (actual.size() != expSig.size()) {
                return true;
            }
            for (int i = 0; i < actual.size(); i++) {
                ResultData.CustomMetricRow a = actual.get(i);
                String actSig = a.name() + "|" + a.promql() + "|" + a.cmp() + "|" + a.threshold()
                        + "|" + (a.unit() == null ? "" : a.unit()) + "|" + a.stepSla() + "|" + a.autoStop()
                        + "|" + a.normalizedAgg() + "|" + normSourceId(a.sourceId());
                if (!expSig.get(i).equals(actSig)) {
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * Извлекает актуальные кастомные правила проверки метрик Prometheus без накопительного объединения со старым снимком:
     * 1) если прогон запускался по профилю нагрузки и этот профиль существует — берём актуальный список правил этого профиля
     *    (включая пустой список, если все правила удалены);
     * 2) иначе если существует скрипт — берём актуальный список правил базовой нагрузки скрипта (включая пустой список);
     * 3) только если скрипт недоступен (удалён или unit-тест без БД) — используем снимок прогона.
     */
    public List<StepAnalysis.CustomCheck> getEffectiveCustomChecks(Run run, RunSnapshot snap) {
        if (run != null && run.getScriptId() != null) {
            long scriptId = run.getScriptId();
            if (profiles != null) {
                Optional<LoadProfileStore.Profile> profOpt = findRunProfile(scriptId, run);
                if (profOpt.isPresent()) {
                    try {
                        LoadForm pf = LoadJson.fromJson(profOpt.get().data());
                        return pf.getStop() == null ? List.of() : LoadCriteria.customChecks(pf.getStop().toMap());
                    } catch (RuntimeException e) {
                        log.debug("Не удалось прочитать кастомные проверки профиля {} скрипта {}: {}",
                                profOpt.get().id(), scriptId, e.toString());
                    }
                }
            }
            if (scripts != null) {
                try {
                    ru.k6lab.server.script.Script s = scripts.get(scriptId);
                    if (s != null) {
                        return s.getStopCriteria() == null ? List.of() : LoadCriteria.customChecks(s.getStopCriteria());
                    }
                } catch (RuntimeException e) {
                    log.debug("Не удалось загрузить кастомные проверки скрипта {}: {}", scriptId, e.toString());
                }
            }
        }
        if (snap != null && snap.stopCriteria() != null) {
            return LoadCriteria.customChecks(snap.stopCriteria());
        }
        return List.of();
    }

    private Optional<LoadProfileStore.Profile> findRunProfile(long scriptId, Run run) {
        Map<String, Object> req = run.getRequest();
        if (req == null || req.isEmpty()) {
            return Optional.empty();
        }
        Object rawId = req.get("loadProfileId");
        Long pid = null;
        if (rawId instanceof Number n) {
            pid = n.longValue();
        } else if (rawId instanceof String s && !s.isBlank()) {
            try {
                pid = Long.parseLong(s.strip());
            } catch (NumberFormatException ignored) {
            }
        }
        if (pid != null) {
            Optional<LoadProfileStore.Profile> byId = profiles.find(scriptId, pid);
            if (byId.isPresent()) {
                return byId;
            }
        }
        Object rawName = req.get("loadProfileName");
        if (rawName instanceof String pname && !pname.isBlank()) {
            String trimmed = pname.strip();
            return profiles.list(scriptId).stream()
                    .filter(p -> trimmed.equals(p.name()))
                    .findFirst();
        }
        return Optional.empty();
    }

    /** Переменные для подстановки в PromQL кастомных метрик: переменные графиков скрипта, локальные переменные шаблонов графиков и env запуска. */
    public Map<String, String> varsForRun(Run run, RunSnapshot snap) {
        Map<String, String> vars = new java.util.LinkedHashMap<>();
        if (run != null && run.getScriptId() != null) {
            if (chartTemplates != null) {
                for (ChartTemplateStore.Template t : chartTemplates.list(run.getScriptId())) {
                    if (t.variables() != null) {
                        t.variables().forEach(vars::putIfAbsent);
                    }
                }
            }
            if (chartVariables != null) {
                vars.putAll(chartVariables.map(run.getScriptId()));
            }
        }
        if (snap != null && snap.env() != null) {
            snap.env().forEach(vars::putIfAbsent);
        }
        return vars;
    }

    /**
     * Предварительные итоги по уже пройденным и текущей ступеням во время активного запуска (без сохранения в run_result).
     * Результат кешируется на 10 с (при {@code force = true} пересчитывается сразу).
     */
    public ResultData preview(long runId, boolean force) {
        long nowMs = System.currentTimeMillis();
        if (!force) {
            PreviewEntry cached = previewCache.get(runId);
            if (cached != null && nowMs - cached.createdMs() < PREVIEW_CACHE_TTL_MS) {
                return cached.data();
            }
        }
        Run run = runService.get(runId);
        RunSnapshot snap = runService.snapshot(run);
        ResultData data = build(run, snap);
        long storedAt = System.currentTimeMillis();
        if (previewCache.size() >= MAX_PREVIEW_CACHE) {
            previewCache.entrySet().removeIf(e -> storedAt - e.getValue().createdMs() >= PREVIEW_CACHE_TTL_MS);
            if (previewCache.size() >= MAX_PREVIEW_CACHE) {
                previewCache.clear();
            }
        }
        previewCache.put(runId, new PreviewEntry(data, storedAt));
        return data;
    }

    /** Пересчёт итогов (кнопка «Пересчитать» и автоматически после завершения). */
    public ResultData compute(long runId) {
        Run run = runService.get(runId);
        RunSnapshot snap = runService.snapshot(run);
        ResultData data = build(run, snap);
        if (run.getStatus().isTerminal() && (!data.prometheusOk() || !hasAnyActualRate(data))) {
            Optional<ResultData> existing = load(runId);
            if (existing.isPresent() && existing.get().prometheusOk() && hasAnyActualRate(existing.get())) {
                log.info("Run {}: пропуск перезаписи run_result — Prometheus вернул ошибку или пустые данные ({}), сохранены прежние валидные итоги",
                        runId, data.error());
                return existing.get();
            }
        }
        saveResultData(runId, data);
        return data;
    }

    /**
     * Итоги прогона в пользовательском окне отчёта [clipStart..clipEnd] без перезаписи канонического run_result в БД.
     * Если окно не обрезает ни одну ступень (например, сдвиг только наружу -5м/+5м или обрезка прогрева), мгновенно возвращает обычные итоги.
     */
    public ResultData getForWindow(long runId, Instant clipStart, Instant clipEnd) {
        return getForWindow(runId, clipStart, clipEnd, false);
    }

    public ResultData getForWindow(long runId, Instant clipStart, Instant clipEnd, boolean forceRefresh) {
        Run run = runService.get(runId);
        boolean terminal = run.getStatus() != null && run.getStatus().isTerminal();
        boolean live = !terminal && (run.getStatus() == ru.k6lab.core.runstate.RunStatus.RUNNING
                || run.getStatus() == ru.k6lab.core.runstate.RunStatus.STOPPING
                || (run.getStatus() == ru.k6lab.core.runstate.RunStatus.PREPARING && run.getStartedAt() != null));
        if (!terminal && !live) {
            return load(runId).orElse(null);
        }
        if (clipStart == null && clipEnd == null) {
            return terminal ? (forceRefresh ? compute(runId) : getOrCompute(runId)) : preview(runId, forceRefresh);
        }
        RunSnapshot snap = runService.snapshot(run);
        if (!terminal) {
            return build(run, snap, clipStart, clipEnd);
        }
        ResultData base = forceRefresh ? compute(runId) : getOrCompute(runId);
        List<RunStep> steps = effectiveSteps(run, snap == null ? RunSnapshot.EMPTY : snap);
        boolean anyStepClipped = false;
        for (RunStep st : steps) {
            if (st.getHoldStartAt() != null && st.getHoldEndAt() != null) {
                if ((clipStart != null && clipStart.isAfter(st.getHoldStartAt()))
                        || (clipEnd != null && clipEnd.isBefore(st.getHoldEndAt()))) {
                    anyStepClipped = true;
                    break;
                }
            }
        }
        if (!anyStepClipped) {
            return base;
        }
        List<StepAnalysis.CustomCheck> customRules = getEffectiveCustomChecks(run, snap);
        Map<String, String> winVars = varsForRun(run, snap);
        String rulesSig = customRules.stream()
                .map(c -> CustomChartService.title(c.name(), winVars) + "|"
                        + CustomChartService.substituteVariables(c.promql(), runId, winVars) + "|"
                        + c.normalizedCmp() + "|" + c.threshold()
                        + "|" + (c.unit() == null ? "" : c.unit()) + "|" + c.stepSla() + "|" + c.autoStop()
                        + "|" + c.normalizedAgg() + "|" + normSourceId(c.sourceId()))
                .reduce("", (a, b) -> a + ";" + b);
        String cacheKey = runId + "|" + (clipStart != null ? clipStart.getEpochSecond() : "min")
                + "|" + (clipEnd != null ? clipEnd.getEpochSecond() : "max") + "|" + rulesSig.hashCode() + "|" + winVars.hashCode();
        long nowMs = System.currentTimeMillis();
        if (!forceRefresh) {
            PreviewEntry cached = windowCache.get(cacheKey);
            if (cached != null && nowMs - cached.createdMs() < WINDOW_CACHE_TTL_MS) {
                return cached.data();
            }
        }
        ResultData windowed = build(run, snap, clipStart, clipEnd);
        if ((!windowed.prometheusOk() || (!hasAnyActualRate(windowed) && !windowed.steps().isEmpty()))
                && base != null && hasAnyActualRate(base)) {
            windowed = filterSavedStepsByWindow(base, clipStart, clipEnd);
        }
        if (windowCache.size() >= MAX_PREVIEW_CACHE) {
            windowCache.entrySet().removeIf(e -> nowMs - e.getValue().createdMs() >= WINDOW_CACHE_TTL_MS);
            if (windowCache.size() >= MAX_PREVIEW_CACHE) {
                windowCache.clear();
            }
        }
        windowCache.put(cacheKey, new PreviewEntry(windowed, nowMs));
        return windowed;
    }

    private static ResultData filterSavedStepsByWindow(ResultData base, Instant clipStart, Instant clipEnd) {
        if (base == null || base.steps() == null || base.steps().isEmpty()) {
            return base;
        }
        List<ResultData.StepRow> filtered = new ArrayList<>();
        for (ResultData.StepRow s : base.steps()) {
            Instant hs = s.holdStart() != null ? s.holdStart() : s.windowStart();
            Instant he = s.holdEnd() != null ? s.holdEnd() : s.windowEnd();
            if (hs == null || he == null) {
                continue;
            }
            Instant effStart = (clipStart != null && clipStart.isAfter(hs)) ? clipStart : hs;
            Instant effEnd = (clipEnd != null && clipEnd.isBefore(he)) ? clipEnd : he;
            if (Duration.between(effStart, effEnd).getSeconds() >= MIN_WINDOW_SEC) {
                filtered.add(s);
            }
        }
        return new ResultData(filtered, base.prometheusOk(), base.error(), base.computedAt(), base.generators());
    }

    ResultData build(Run run, RunSnapshot snap) {
        return build(run, snap, null, null);
    }

    ResultData build(Run run, RunSnapshot snap, Instant clipStart, Instant clipEnd) {
        if (snap == null) {
            snap = RunSnapshot.EMPTY;
        }
        Instant now = Instant.now();
        List<RunGenerator> gens = runService.generatorsOf(run.getId());
        List<RunStep> runSteps = effectiveSteps(run, snap);
        List<GenCpuSample> cpuSamples = loadCpuSamples(run, gens, runSteps, now);
        List<ResultData.GenRow> genRows = genRows(run, gens, cpuSamples, now);
        SettingsService.Prometheus p = settings.prometheus();
        if (!p.configured()) {
            return new ResultData(List.of(), false, "Prometheus не настроен: итоги по ступеням недоступны", now, genRows);
        }
        StepAnalysis.SuccessCriteria criteria = LoadCriteria.success(snap.successCriteria());
        var stopCfg = LoadCriteria.stop(snap.stopCriteria());
        int stopConsecutive = Math.max(1, stopCfg.consecutive());
        long stopWindowSec = Math.max(15L, stopCfg.windowSec());
        List<StepAnalysis.CustomCheck> customRules = getEffectiveCustomChecks(run, snap);
        Map<String, String> vars = varsForRun(run, snap);
        Map<String, StepAnalysis.OpSla> sla = new HashMap<>();
        for (RunSnapshot.OpInfo o : snap.operations()) {
            if (o != null && o.enabled() && o.name() != null) {
                sla.put(o.name(), new StepAnalysis.OpSla(o.name(), o.slaPercentile(), o.slaThresholdMs(), o.maxErrorPct()));
            }
        }
        PromQueries.Names n = names.names();
        List<ResultData.StepRow> rows = new ArrayList<>();
        List<StepAnalysis.StepVerdict> verdicts = new ArrayList<>();
        Map<Integer, Double> levels = new HashMap<>();
        boolean terminal = run.getStatus() != null && run.getStatus().isTerminal();
        long lagTrim = run.getInitSec() == null ? 0 : settings.pushIntervalSec();
        Instant finished = run.getFinishedAt() != null ? run.getFinishedAt() : now.minusSeconds(lagTrim);
        String error = null;
        boolean hasClip = clipStart != null || clipEnd != null;
        for (RunStep step : runSteps) {
            levels.put(step.getStepNo(), step.getLevelPct());
            String label = step.getLabel();
            if (step.getHoldStartAt() == null || step.getHoldEndAt() == null) {
                if (hasClip) {
                    continue;
                }
                List<ResultData.CustomMetricRow> notRunCustom = customRules.stream()
                        .map(cr -> new ResultData.CustomMetricRow(
                                CustomChartService.title(cr.name(), vars),
                                CustomChartService.substituteVariables(cr.promql(), run.getId(), vars),
                                cr.normalizedCmp(),
                                cr.threshold(), cr.unit(), cr.stepSla(), cr.autoStop(),
                                null, "", true, true, cr.normalizedAgg(), cr.sourceId()))
                        .toList();
                rows.add(new ResultData.StepRow(step.getStepNo(), label, step.getLevelPct(), "NOT_RUN", step.getHoldStartAt(),
                        step.getHoldEndAt(), step.getHoldStartAt(), step.getHoldEndAt(), true, null, false,
                        List.of("ступень не была выполнена"), List.of(), notRunCustom));
                continue;
            }
            if (clipStart != null && !step.getHoldEndAt().isAfter(clipStart)) {
                continue;
            }
            if (clipEnd != null && !step.getHoldStartAt().isBefore(clipEnd)) {
                continue;
            }
            int holdSec = (int) Math.max(0L, Duration.between(step.getHoldStartAt(), step.getHoldEndAt()).getSeconds());
            Instant winStart = step.getHoldStartAt().plusSeconds(Math.min(SETTLE_SEC, holdSec / 4));
            boolean stepCompleted = !step.getHoldEndAt().isAfter(finished);
            Instant naturalUncutEnd = stepCompleted ? step.getHoldEndAt() : finished;
            Instant winEnd = naturalUncutEnd;
            // шкала привязана к первой точке метрик, а она появляется позже реального начала нагрузки (до интервала отправки k6): на столько же
            // позже реального конца оказался бы конец окна. Хвост без нагрузки занижал бы среднюю интенсивность, поэтому окно короче на интервал
            long trim = stepCompleted ? lagTrim : 0;
            if (Duration.between(winStart, winEnd).getSeconds() - trim >= 2L * MIN_WINDOW_SEC) {
                winEnd = winEnd.minusSeconds(trim);
            }
            if (clipStart != null && clipStart.isAfter(winStart)) {
                winStart = clipStart;
            }
            if (clipEnd != null && clipEnd.isBefore(winEnd)) {
                winEnd = clipEnd;
            }
            long winSec = Duration.between(winStart, winEnd).getSeconds();
            if (hasClip && winSec < MIN_WINDOW_SEC) {
                Instant relaxedStart = (clipStart != null && clipStart.isAfter(step.getHoldStartAt()))
                        ? clipStart : step.getHoldStartAt();
                long relaxedSec = Duration.between(relaxedStart, winEnd).getSeconds();
                if (relaxedSec >= MIN_WINDOW_SEC) {
                    winStart = relaxedStart;
                    winSec = relaxedSec;
                } else {
                    continue;
                }
            }
            if (winSec < MIN_WINDOW_SEC) {
                List<ResultData.CustomMetricRow> notRunCustom = customRules.stream()
                        .map(cr -> new ResultData.CustomMetricRow(
                                CustomChartService.title(cr.name(), vars),
                                CustomChartService.substituteVariables(cr.promql(), run.getId(), vars),
                                cr.normalizedCmp(),
                                cr.threshold(), cr.unit(), cr.stepSla(), cr.autoStop(),
                                null, "", true, true, cr.normalizedAgg(), cr.sourceId()))
                        .toList();
                String pendingReason;
                if (terminal) {
                    pendingReason = "ступень не была выполнена (тест завершён раньше)";
                } else if (step.getRampStartAt() != null && !now.isBefore(step.getRampStartAt()) && now.isBefore(step.getHoldEndAt())) {
                    pendingReason = "ступень выполняется — идёт разгон / стабилизация (данные появятся через несколько секунд)";
                } else {
                    pendingReason = "ожидает очереди (тест ещё выполняется)";
                }
                rows.add(new ResultData.StepRow(step.getStepNo(), label, step.getLevelPct(), "NOT_RUN", step.getHoldStartAt(),
                        step.getHoldEndAt(), winStart, winEnd, true, null, false,
                        List.of(pendingReason), List.of(), notRunCustom));
                continue;
            }
            try {
                boolean reliable = reliable(gens, step.getHoldStartAt(), winEnd);
                Double cpuMax = cpuMaxInWindow(cpuSamples, winStart, winEnd);
                boolean overloaded = cpuMax != null && cpuMax > criteria.maxCpuPct();
                List<StepAnalysis.OpMetrics> metrics = opMetrics(snap, n, run, step, winSec, winEnd, p);
                List<StepAnalysis.CustomCheckResult> evaluatedCustom = evaluateCustomChecks(
                        customRules, run.getId(), winStart, winEnd, winSec, vars, p, stopConsecutive, stopWindowSec);
                StepAnalysis.StepVerdict v = StepAnalysis.analyze(step.getStepNo(), reliable, overloaded, metrics, sla, criteria, evaluatedCustom, winSec);
                verdicts.add(v);
                List<ResultData.OpRow> ops = new ArrayList<>();
                for (StepAnalysis.OpMetrics m : metrics) {
                    StepAnalysis.OpSla s = sla.getOrDefault(m.operation(), new StepAnalysis.OpSla(m.operation(), 95, 500, 1.0));
                    StepAnalysis.OpVerdict ov = v.operations().stream()
                            .filter(x -> java.util.Objects.equals(x.operation(), m.operation()))
                            .findFirst()
                            .orElse(null);
                    ops.add(new ResultData.OpRow(m.operation(), s.percentile(), s.thresholdMs(), s.maxErrorPct(), m.targetRatePerSec(),
                            m.actualRatePerSec(), m.p50(), m.p90(), m.p95(), m.p99(), m.errorPct(), m.dropped(), m.deviationPct(),
                            ov != null && ov.ok(), ov == null || ov.dataMissing()));
                }
                List<ResultData.CustomMetricRow> customRows = evaluatedCustom.stream()
                        .map(cr -> new ResultData.CustomMetricRow(
                                cr.check().name(), cr.check().promql(), cr.check().normalizedCmp(),
                                cr.check().threshold(), cr.check().unit(), cr.check().stepSla(), cr.check().autoStop(),
                                cr.value(), cr.worstSeries(), cr.ok(), cr.dataMissing(), cr.check().normalizedAgg(), cr.check().sourceId()))
                        .toList();
                rows.add(new ResultData.StepRow(step.getStepNo(), label, step.getLevelPct(), v.status().name(), step.getHoldStartAt(),
                        step.getHoldEndAt(), winStart, winEnd, reliable, cpuMax, overloaded, v.reasons(), ops, customRows));
            } catch (IOException e) {
                error = "Ошибка запроса к Prometheus: " + e.getMessage();
                log.warn("Run {}: ступень {}: {}", run.getId(), step.getStepNo(), error);
                break;
            }
        }
        return new ResultData(rows, error == null, error, now, genRows);
    }

    /**
     * Ступени для расчёта итогов: если в БД одна сводная ступень (например, старый запуск до авторазбиения полок),
     * но в конфиге k6 есть ≥2 полок (поиск максимума), строим окна ступеней прямо из конфига.
     */
    private List<RunStep> effectiveSteps(Run run, RunSnapshot snap) {
        List<RunStep> saved = runService.stepsOf(run.getId());
        Instant base = run.getPlannedStartAt() != null ? run.getPlannedStartAt() : run.getStartedAt();
        if (saved.size() == 1 && run.getK6Config() != null && base != null) {
            int warmEnd = snap.warmup() != null ? snap.warmup().sec() : 0;
            Map<String, Double> nominalRates = new HashMap<>();
            if (snap.operations() != null) {
                for (RunSnapshot.OpInfo op : snap.operations()) {
                    if (!op.enabled() || op.ratePerSec() <= 0) {
                        continue;
                    }
                    JsonNode scNode = run.getK6Config().path("scenarios").path(op.name());
                    if ("ramping-vus".equals(scNode.path("executor").asText(""))) {
                        double pacingMs = scNode.path("env").path("PACING_MS").asDouble(0);
                        if (pacingMs > 0) {
                            nominalRates.put(op.name(), Math.ceil(op.ratePerSec() * (pacingMs / 1000.0) - 1e-9));
                        }
                    } else {
                        nominalRates.put(op.name(), op.ratePerSec());
                    }
                }
            }
            var plans = ru.k6lab.core.k6config.StageStepExtractor.extract(run.getK6Config(), warmEnd, nominalRates);
            if (plans.size() < 2) {
                plans = ru.k6lab.core.k6config.StageStepExtractor.extractSingleStepWithRamp(run.getK6Config(), warmEnd, nominalRates);
            }
            if (!plans.isEmpty() && (plans.size() >= 2 || (plans.get(0).rampSec() > 0
                    && saved.get(0).getHoldStartAt() != null && !saved.get(0).getHoldStartAt().isAfter(saved.get(0).getRampStartAt())))) {
                List<RunStep> out = new ArrayList<>(plans.size());
                for (var w : ru.k6lab.core.profile.StepWindow.of(plans)) {
                    RunStep rs = new RunStep();
                    rs.setRunId(run.getId());
                    rs.setStepNo(w.no());
                    rs.setLabel(w.label());
                    rs.setLevelPct(w.levelPct());
                    rs.setRampStartAt(base.plusSeconds(w.rampStartSec()));
                    rs.setHoldStartAt(base.plusSeconds(w.holdStartSec()));
                    rs.setHoldEndAt(base.plusSeconds(w.holdEndSec()));
                    out.add(rs);
                }
                return out;
            }
        }
        return saved;
    }

    private List<StepAnalysis.OpMetrics> opMetrics(RunSnapshot snap, PromQueries.Names n, Run run, RunStep step, long winSec,
                                                   Instant at, SettingsService.Prometheus p) throws IOException {
        long runId = run.getId();
        boolean helper = snap.usesHelper();
        List<String> opNames = snap.operations().stream().filter(RunSnapshot.OpInfo::enabled).map(RunSnapshot.OpInfo::name).toList();
        Map<Integer, Map<String, Double>> pct = new HashMap<>();
        for (int q : new int[]{50, 90, 95, 99}) {
            pct.put(q, prom.queryPercentilesByScenario(p, n, helper, q, runId, winSec, opNames, at));
        }
        Map<String, Double> rate = byScenario(prom.query(p, PromQueries.ratePerSec(n, runId, winSec), at));
        Map<String, Double> dropped = byScenario(prom.query(p, PromQueries.dropped(n, runId, winSec), at));
        Map<String, Double> errHelper = helper ? byScenario(prom.query(p, PromQueries.errorPct(n, PromQueries.FailureSource.HELPER, runId, winSec), at)) : Map.of();
        boolean anyHttp = !helper && snap.operations().stream().anyMatch(o -> o.enabled() && !"CHECKS".equals(o.failureSource()));
        boolean anyChecks = !helper && snap.operations().stream().anyMatch(o -> o.enabled() && "CHECKS".equals(o.failureSource()));
        Map<String, Double> errHttp = anyHttp ? prom.queryHttpErrorPctByScenario(p, n, runId, winSec, opNames, at) : Map.of();
        Map<String, Double> errChecks = anyChecks ? byScenario(prom.query(p, PromQueries.errorPct(n, PromQueries.FailureSource.CHECKS, runId, winSec), at)) : Map.of();

        double stepLevel = step != null ? step.getLevelPct() : 0.0;
        Map<String, Double> stepOpRates = step != null ? step.getOpRates() : null;
        List<StepAnalysis.OpMetrics> out = new ArrayList<>();
        for (RunSnapshot.OpInfo o : snap.operations()) {
            if (!o.enabled()) {
                continue;
            }
            double target;
            boolean disabledOnStep = false;
            if (stepOpRates != null && stepOpRates.containsKey(o.name())) {
                Double explicitRate = stepOpRates.get(o.name());
                target = (explicitRate != null && Double.isFinite(explicitRate)) ? Math.max(0.0, explicitRate) : 0.0;
                disabledOnStep = target == 0.0;
            } else {
                target = o.ratePerSec() * stepLevel / 100.0;
                // план по конфигу k6 (стадии сценария): средняя плановая интенсивность за то же окно, что и факт. Без этого у ramping-arrival-rate
                // цели не было вовсе и интенсивность в итогах не сверялась
                if (run.getK6Config() != null && run.getPlannedStartAt() != null) {
                    double toSec = Duration.between(run.getPlannedStartAt(), at).toMillis() / 1000.0;
                    Double planned = ru.k6lab.core.k6config.ScenarioPlan.averageRate(run.getK6Config().path("scenarios").path(o.name()), toSec - winSec, toSec);
                    if (planned != null) {
                        target = planned;
                    }
                }
            }
            Double err = helper ? errHelper.get(o.name()) : "CHECKS".equals(o.failureSource()) ? errChecks.get(o.name()) : errHttp.get(o.name());
            Double drop = dropped.get(o.name());
            // нет серии dropped = ни одной пропущенной итерации (k6 не создаёт счётчик до первого события)
            out.add(new StepAnalysis.OpMetrics(o.name(), target, rate.get(o.name()), pct.get(50).get(o.name()), pct.get(90).get(o.name()),
                    pct.get(95).get(o.name()), pct.get(99).get(o.name()), err, drop == null ? 0.0 : drop, disabledOnStep));
        }
        return out;
    }

    /** Ступень достоверна, если ни один генератор не был офлайн во время удержания (до конца окна). */
    static boolean reliable(List<RunGenerator> gens, Instant from, Instant to) {
        for (RunGenerator g : gens) {
            for (RunGenerator.Interval i : g.getOfflineIntervals()) {
                Instant end = i.to() == null ? Instant.MAX : i.to();
                if (i.from().isBefore(to) && end.isAfter(from)) {
                    return false;
                }
            }
        }
        return true;
    }

    private record GenCpuSample(long generatorId, long tsMs, double cpu) {
    }

    /** Загружает сэмплы CPU генераторов за весь диапазон запуска и ступеней одним SQL-запросом вместо 1 + N. */
    private List<GenCpuSample> loadCpuSamples(Run run, List<RunGenerator> gens, List<RunStep> steps, Instant now) {
        if (gens == null || gens.isEmpty()) {
            return List.of();
        }
        List<Long> ids = gens.stream().map(RunGenerator::getGeneratorId).filter(java.util.Objects::nonNull).distinct().toList();
        if (ids.isEmpty()) {
            return List.of();
        }
        Instant minFrom = run.getStartedAt() != null ? run.getStartedAt() : run.getQueuedAt();
        Instant maxTo = run.getFinishedAt() != null ? run.getFinishedAt() : now;
        if (steps != null) {
            for (RunStep st : steps) {
                if (st.getHoldStartAt() != null && (minFrom == null || st.getHoldStartAt().isBefore(minFrom))) {
                    minFrom = st.getHoldStartAt();
                }
                if (st.getHoldEndAt() != null && (maxTo == null || st.getHoldEndAt().isAfter(maxTo))) {
                    maxTo = st.getHoldEndAt();
                }
            }
        }
        if (minFrom == null || maxTo == null || maxTo.isBefore(minFrom)) {
            return List.of();
        }
        String placeholders = String.join(",", java.util.Collections.nCopies(ids.size(), "?"));
        Object[] args = new Object[ids.size() + 2];
        for (int i = 0; i < ids.size(); i++) {
            args[i] = ids.get(i);
        }
        args[ids.size()] = Timestamp.from(minFrom);
        args[ids.size() + 1] = Timestamp.from(maxTo);
        List<GenCpuSample> out = new ArrayList<>();
        jdbc.query("select generator_id, ts, cpu from generator_metrics where generator_id in (" + placeholders
                + ") and ts between ? and ? and cpu is not null", rs -> {
            Timestamp ts = rs.getTimestamp(2);
            double cpu = rs.getDouble(3);
            if (ts != null && !rs.wasNull() && Double.isFinite(cpu)) {
                out.add(new GenCpuSample(rs.getLong(1), ts.getTime(), cpu));
            }
        }, args);
        return out;
    }

    private static Double cpuMaxInWindow(List<GenCpuSample> samples, Instant from, Instant to) {
        if (samples == null || samples.isEmpty() || from == null || to == null) {
            return null;
        }
        long fromMs = from.toEpochMilli();
        long toMs = to.toEpochMilli();
        Double best = null;
        for (GenCpuSample s : samples) {
            if (s.tsMs() >= fromMs && s.tsMs() <= toMs) {
                if (best == null || s.cpu() > best) {
                    best = s.cpu();
                }
            }
        }
        return best;
    }

    private static List<ResultData.GenRow> genRows(Run run, List<RunGenerator> gens, List<GenCpuSample> cpuSamples, Instant now) {
        List<ResultData.GenRow> out = new ArrayList<>();
        Instant from = run.getStartedAt() != null ? run.getStartedAt() : run.getQueuedAt();
        Instant to = run.getFinishedAt() != null ? run.getFinishedAt() : now;
        Map<Long, Double> cpuByGen = new HashMap<>();
        if (from != null && to != null && cpuSamples != null && !cpuSamples.isEmpty()) {
            long fromMs = from.toEpochMilli();
            long toMs = to.toEpochMilli();
            for (GenCpuSample s : cpuSamples) {
                if (s.tsMs() >= fromMs && s.tsMs() <= toMs) {
                    cpuByGen.merge(s.generatorId(), s.cpu(), Math::max);
                }
            }
        }
        for (RunGenerator g : gens) {
            JsonNode s = g.getSummary();
            Double cpu = g.getGeneratorId() == null ? null : cpuByGen.get(g.getGeneratorId());
            out.add(new ResultData.GenRow(g.getGeneratorName(), g.getExitCode(), g.getStatus().name(), cpu,
                    metric(s, "iterations", "count"), metric(s, "dropped_iterations", "count"), metric(s, "http_reqs", "count"),
                    metric(s, "http_req_failed", "value")));
        }
        return out;
    }

    /** Значение из --summary-export: поля лежат либо прямо в метрике, либо в values (зависит от версии k6). */
    private static Double metric(JsonNode summary, String metric, String field) {
        if (summary == null) {
            return null;
        }
        JsonNode m = summary.path("metrics").path(metric);
        JsonNode v = m.has(field) ? m.get(field) : m.path("values").get(field);
        return v != null && v.isNumber() ? v.asDouble() : null;
    }

    private static Map<String, Double> byScenario(List<PrometheusClient.Sample> samples) {
        Map<String, Double> m = new HashMap<>();
        for (PrometheusClient.Sample s : samples) {
            String sc = s.labels().get("scenario");
            if (sc != null) {
                m.put(sc, s.value());
            }
        }
        return m;
    }

    /** Результат анализа серий кастомной метрики на окне ступени с защитой от одиночных всплесков. */
    record RangeEval(Double value, String worstSeries, boolean violated) {
    }

    /**
     * Оценивает серии временного ряда на окне ступени с учётом параметра {@code consecutive}:
     * ступень считается нарушенной, только если хотя бы одна серия нарушала порог непрерывно не меньше
     * {@code (consecutive - 1) * CHECK_INTERVAL_SEC} секунд (или на всех 100% точек короткого окна).
     * Разовые короткие всплески игнорируются, чтобы оценка ступени согласовывалась с автостопом.
     */
    static RangeEval evaluateSeriesSustained(List<PrometheusClient.Series> seriesList,
                                             StepAnalysis.CustomCheck rule,
                                             int consecutive,
                                             int stepSec) {
        boolean upperBound = "LTE".equals(rule.normalizedCmp()) || "LT".equals(rule.normalizedCmp());
        if (rule.observationOnly()) {
            Double obsWorstVal = null;
            String obsWorstLabel = "";
            for (PrometheusClient.Series sr : seriesList) {
                String label = formatSampleLabels(sr.labels());
                for (PrometheusClient.Point pt : sr.points()) {
                    double val = pt.value();
                    if (!Double.isFinite(val)) {
                        continue;
                    }
                    if (obsWorstVal == null || (upperBound ? val > obsWorstVal : val < obsWorstVal)) {
                        obsWorstVal = val;
                        obsWorstLabel = label;
                    }
                }
            }
            return new RangeEval(obsWorstVal, obsWorstLabel, false);
        }
        int reqConsecutive = Math.max(1, consecutive);
        double minSustainedSec = (reqConsecutive - 1) * (double) CHECK_INTERVAL_SEC;
        double maxGapSec = Math.max(30.0, 2.5 * Math.max(1, stepSec));

        Double worstSustainedVal = null;
        String worstSustainedLabel = "";
        Double worstPassingVal = null;
        String worstPassingLabel = "";

        for (PrometheusClient.Series sr : seriesList) {
            String label = formatSampleLabels(sr.labels());
            int totalFinite = 0;
            int totalViolating = 0;
            Double seriesWorstAll = null;
            Double seriesWorstSustained = null;

            boolean inRun = false;
            double runStartTs = 0.0;
            double runPrevTs = 0.0;
            int runCount = 0;
            Double runWorst = null;

            for (PrometheusClient.Point pt : sr.points()) {
                double val = pt.value();
                if (!Double.isFinite(val)) {
                    continue;
                }
                totalFinite++;
                if (seriesWorstAll == null || (upperBound ? val > seriesWorstAll : val < seriesWorstAll)) {
                    seriesWorstAll = val;
                }
                if (rule.passes(val)) {
                    if (inRun) {
                        double span = Math.max(0.0, runPrevTs - runStartTs);
                        if (reqConsecutive <= 1 || (runCount >= 2 && span + 1e-6 >= minSustainedSec)) {
                            if (seriesWorstSustained == null || (upperBound ? runWorst > seriesWorstSustained : runWorst < seriesWorstSustained)) {
                                seriesWorstSustained = runWorst;
                            }
                        }
                        inRun = false;
                    }
                    if (worstPassingVal == null || (upperBound ? val > worstPassingVal : val < worstPassingVal)) {
                        worstPassingVal = val;
                        worstPassingLabel = label;
                    }
                } else {
                    totalViolating++;
                    if (inRun && (pt.ts() - runPrevTs) > maxGapSec) {
                        double span = Math.max(0.0, runPrevTs - runStartTs);
                        if (reqConsecutive <= 1 || (runCount >= 2 && span + 1e-6 >= minSustainedSec)) {
                            if (seriesWorstSustained == null || (upperBound ? runWorst > seriesWorstSustained : runWorst < seriesWorstSustained)) {
                                seriesWorstSustained = runWorst;
                            }
                        }
                        inRun = false;
                    }
                    if (!inRun) {
                        inRun = true;
                        runStartTs = pt.ts();
                        runPrevTs = pt.ts();
                        runCount = 1;
                        runWorst = val;
                    } else {
                        runPrevTs = pt.ts();
                        runCount++;
                        if (upperBound ? val > runWorst : val < runWorst) {
                            runWorst = val;
                        }
                    }
                }
            }
            if (inRun) {
                double span = Math.max(0.0, runPrevTs - runStartTs);
                if (reqConsecutive <= 1 || (runCount >= 2 && span + 1e-6 >= minSustainedSec)) {
                    if (seriesWorstSustained == null || (upperBound ? runWorst > seriesWorstSustained : runWorst < seriesWorstSustained)) {
                        seriesWorstSustained = runWorst;
                    }
                }
            }
            if (seriesWorstSustained == null && (reqConsecutive <= 1 ? totalFinite > 0 : totalFinite >= 2) && totalViolating == totalFinite) {
                seriesWorstSustained = seriesWorstAll;
            }
            if (seriesWorstSustained != null) {
                if (worstSustainedVal == null || (upperBound ? seriesWorstSustained > worstSustainedVal : seriesWorstSustained < worstSustainedVal)) {
                    worstSustainedVal = seriesWorstSustained;
                    worstSustainedLabel = label;
                }
            }
        }
        if (worstSustainedVal != null) {
            return new RangeEval(worstSustainedVal, worstSustainedLabel, true);
        }
        if (worstPassingVal != null) {
            return new RangeEval(worstPassingVal, worstPassingLabel, false);
        }
        return new RangeEval(null, "", false);
    }

    /**
     * Оценивает серии временного ряда на окне ступени согласно выбранному способу агрегации правила {@code agg}:
     * WORST (по умолчанию) — худшее за ступень с защитой от одиночных всплесков,
     * AVG — среднее арифметическое за ступень (по каждой серии, затем наихудшая серия),
     * P95 — 95-й перцентиль за ступень (или p5 для нижнего порога GTE/GT),
     * LAST — значение последней точки на конец окна ступени.
     */
    static RangeEval evaluateSeriesByAgg(List<PrometheusClient.Series> seriesList,
                                         StepAnalysis.CustomCheck rule,
                                         int consecutive,
                                         int stepSec) {
        if (seriesList == null || seriesList.isEmpty()) {
            return new RangeEval(null, "", false);
        }
        boolean upperBound = rule.upperBound();
        return switch (rule.normalizedAgg()) {
            case "AVG" -> {
                Double bestMean = null;
                String bestLabel = "";
                for (PrometheusClient.Series sr : seriesList) {
                    double sum = 0.0;
                    int count = 0;
                    for (PrometheusClient.Point pt : sr.points()) {
                        double val = pt.value();
                        if (Double.isFinite(val)) {
                            sum += val;
                            count++;
                        }
                    }
                    if (count == 0) {
                        continue;
                    }
                    double mean = sum / count;
                    if (bestMean == null || (upperBound ? mean > bestMean : mean < bestMean)) {
                        bestMean = mean;
                        bestLabel = formatSampleLabels(sr.labels());
                    }
                }
                if (bestMean == null) {
                    yield new RangeEval(null, "", false);
                }
                yield new RangeEval(bestMean, bestLabel, !rule.observationOnly() && !rule.passes(bestMean));
            }
            case "P95" -> {
                double q = upperBound ? 0.95 : 0.05;
                Double bestQ = null;
                String bestLabel = "";
                for (PrometheusClient.Series sr : seriesList) {
                    double[] vals = sr.points().stream()
                            .mapToDouble(PrometheusClient.Point::value)
                            .filter(Double::isFinite)
                            .sorted()
                            .toArray();
                    if (vals.length == 0) {
                        continue;
                    }
                    double pos = q * (vals.length - 1);
                    int lo = (int) Math.floor(pos);
                    int hi = (int) Math.ceil(pos);
                    double qVal = lo == hi ? vals[lo] : vals[lo] + (pos - lo) * (vals[hi] - vals[lo]);
                    if (bestQ == null || (upperBound ? qVal > bestQ : qVal < bestQ)) {
                        bestQ = qVal;
                        bestLabel = formatSampleLabels(sr.labels());
                    }
                }
                if (bestQ == null) {
                    yield new RangeEval(null, "", false);
                }
                yield new RangeEval(bestQ, bestLabel, !rule.observationOnly() && !rule.passes(bestQ));
            }
            case "LAST" -> {
                Double bestLast = null;
                String bestLabel = "";
                for (PrometheusClient.Series sr : seriesList) {
                    Double lastVal = null;
                    double lastTs = Double.NEGATIVE_INFINITY;
                    for (PrometheusClient.Point pt : sr.points()) {
                        double val = pt.value();
                        if (Double.isFinite(val) && pt.ts() >= lastTs) {
                            lastTs = pt.ts();
                            lastVal = val;
                        }
                    }
                    if (lastVal == null) {
                        continue;
                    }
                    if (bestLast == null || (upperBound ? lastVal > bestLast : lastVal < bestLast)) {
                        bestLast = lastVal;
                        bestLabel = formatSampleLabels(sr.labels());
                    }
                }
                if (bestLast == null) {
                    yield new RangeEval(null, "", false);
                }
                yield new RangeEval(bestLast, bestLabel, !rule.observationOnly() && !rule.passes(bestLast));
            }
            default -> evaluateSeriesSustained(seriesList, rule, consecutive, stepSec);
        };
    }

    /**
     * Живая (мгновенная) оценка кастомных правил Prometheus в момент {@code at} для live-мониторинга и автостопа:
     * возвращает текущее наихудшее значение среди серий (без максимума за прошлые 60 с), чтобы одиночный
     * всплеск не держал проверку нарушенной несколько тиков подряд.
     */
    public List<StepAnalysis.CustomCheckResult> evaluateCustomChecksLive(List<StepAnalysis.CustomCheck> rules, long runId,
                                                                         Instant at, long windowSec,
                                                                         Map<String, String> vars, SettingsService.Prometheus p) {
        if (rules == null || rules.isEmpty()) {
            return List.of();
        }
        List<StepAnalysis.CustomCheckResult> out = new ArrayList<>(rules.size());
        for (StepAnalysis.CustomCheck rule : rules) {
            long liveWin = Math.max(15, windowSec);
            String varExpanded = CustomChartService.substituteVariables(rule.promql(), runId, vars);
            String q = CustomChartService.expand(rule.promql(), runId, liveWin, liveWin, vars);
            String renderedName = CustomChartService.title(rule.name(), vars);
            StepAnalysis.CustomCheck effectiveRule = new StepAnalysis.CustomCheck(
                    renderedName, varExpanded, rule.normalizedCmp(), rule.threshold(), rule.unit(),
                    rule.stepSla(), rule.autoStop(), rule.sourceId(), rule.normalizedAgg());
            boolean upperBound = "LTE".equals(effectiveRule.normalizedCmp()) || "LT".equals(effectiveRule.normalizedCmp());
            Double worstVal = null;
            String worstLabel = "";
            String queryError = null;
            try {
                List<PrometheusClient.Sample> samples = prom.query(ruleSource(rule, p), q, at);
                for (PrometheusClient.Sample s : samples) {
                    if (!Double.isFinite(s.value())) {
                        continue;
                    }
                    if (worstVal == null || (upperBound ? s.value() > worstVal : s.value() < worstVal)) {
                        worstVal = s.value();
                        worstLabel = formatSampleLabels(s.labels());
                    }
                }
            } catch (IOException | RuntimeException e) {
                queryError = e.getMessage() == null ? e.toString() : e.getMessage();
                log.warn("Run {}: ошибка live-запроса кастомной метрики «{}» ({}): {}", runId, rule.name(), q, queryError);
            }
            if (worstVal == null) {
                String errDesc = queryError != null ? "ошибка PromQL" : "";
                out.add(new StepAnalysis.CustomCheckResult(effectiveRule, null, errDesc, !effectiveRule.stepSla(), true));
            } else {
                boolean ok = effectiveRule.observationOnly() || effectiveRule.passes(worstVal);
                out.add(new StepAnalysis.CustomCheckResult(effectiveRule, worstVal, worstLabel, ok, false));
            }
        }
        return out;
    }

    /**
     * Вычисляет кастомные правила Prometheus на окне ступени [winStart..winEnd] с защитой от одиночных всплесков.
     * Все правила (как с {@code {range}}, так и мгновенные) оцениваются единообразно по сетке {@code query_range}
     * с шагом {@link #CHECK_INTERVAL_SEC} и тем же окном {@code stopWindowSec}, что и live-автостоп.
     */
    public List<StepAnalysis.CustomCheckResult> evaluateCustomChecks(List<StepAnalysis.CustomCheck> rules, long runId,
                                                                     Instant winStart, Instant winEnd, long winSec,
                                                                     Map<String, String> vars, SettingsService.Prometheus p) {
        var def = ru.k6lab.core.analysis.StopCriteriaEvaluator.Config.defaults(false);
        return evaluateCustomChecks(rules, runId, winStart, winEnd, winSec, vars, p, def.consecutive(), def.windowSec());
    }

    public List<StepAnalysis.CustomCheckResult> evaluateCustomChecks(List<StepAnalysis.CustomCheck> rules, long runId,
                                                                     Instant winStart, Instant winEnd, long winSec,
                                                                     Map<String, String> vars, SettingsService.Prometheus p,
                                                                     int consecutive) {
        var def = ru.k6lab.core.analysis.StopCriteriaEvaluator.Config.defaults(false);
        return evaluateCustomChecks(rules, runId, winStart, winEnd, winSec, vars, p, consecutive, def.windowSec());
    }

    public List<StepAnalysis.CustomCheckResult> evaluateCustomChecks(List<StepAnalysis.CustomCheck> rules, long runId,
                                                                     Instant winStart, Instant winEnd, long winSec,
                                                                     Map<String, String> vars, SettingsService.Prometheus p,
                                                                     int consecutive, long stopWindowSec) {
        if (rules == null || rules.isEmpty()) {
            return List.of();
        }
        long cleanStepRange = Math.max(1L, winSec);
        int step = (int) Math.max(CHECK_INTERVAL_SEC, Math.max(1L, winSec / 240L));
        long baseEvalWindow = Math.max(15L, Math.min(Math.max(15L, stopWindowSec), Math.max(15L, winSec)));
        long evalWindow = Math.max(baseEvalWindow, step);
        long rateWindow = Math.max(evalWindow, Math.max(60L, 4L * step));
        boolean canRange = winStart != null && winEnd != null && winEnd.isAfter(winStart);

        List<StepAnalysis.CustomCheckResult> out = new ArrayList<>(rules.size());
        for (StepAnalysis.CustomCheck rule : rules) {
            String varExpanded = CustomChartService.substituteVariables(rule.promql(), runId, vars);
            boolean usesStepRangeOnly = usesStepRangeWithoutSlidingRange(varExpanded);
            String q = CustomChartService.expand(rule.promql(), runId, evalWindow, rateWindow, cleanStepRange, vars);
            String renderedName = CustomChartService.title(rule.name(), vars);
            StepAnalysis.CustomCheck effectiveRule = new StepAnalysis.CustomCheck(
                    renderedName, varExpanded, rule.normalizedCmp(), rule.threshold(), rule.unit(),
                    rule.stepSla(), rule.autoStop(), rule.sourceId(), rule.normalizedAgg());
            boolean upperBound = effectiveRule.upperBound();
            Double resultVal = null;
            String resultLabel = "";
            boolean resultOk = true;
            String queryError = null;
            try {
                if (canRange && !usesStepRangeOnly) {
                    // Сканируем окно ступени по сетке step (evalWindow >= step без слепых дыр) и агрегируем по rule.normalizedAgg()
                    RangeEval ev = evaluateSeriesByAgg(prom.rangeSeries(ruleSource(rule, p), q, winStart, winEnd, step), effectiveRule, consecutive, step);
                    if (ev.value() != null) {
                        resultVal = ev.value();
                        resultLabel = ev.worstSeries();
                        resultOk = !ev.violated();
                    }
                }
                if (resultVal == null && winEnd != null) {
                    // Для правил с {step_range}/$__range без {range} вычисляем ровно окно ступени одним instant-запросом на winEnd
                    // (чтобы query_range в точке winStart не захватывал данные до начала ступени); также служит fallback при пустом range
                    List<PrometheusClient.Sample> samples = prom.query(ruleSource(rule, p), q, winEnd);
                    for (PrometheusClient.Sample s : samples) {
                        if (!Double.isFinite(s.value())) {
                            continue;
                        }
                        if (resultVal == null || (upperBound ? s.value() > resultVal : s.value() < resultVal)) {
                            resultVal = s.value();
                            resultLabel = formatSampleLabels(s.labels());
                        }
                    }
                    if (resultVal != null) {
                        resultOk = effectiveRule.observationOnly() || effectiveRule.passes(resultVal);
                    }
                }
            } catch (IOException | RuntimeException e) {
                queryError = e.getMessage() == null ? e.toString() : e.getMessage();
                log.warn("Run {}: ошибка запроса кастомной метрики «{}» ({}): {}", runId, rule.name(), q, queryError);
            }
            if (resultVal == null) {
                String errDesc = queryError != null ? "ошибка PromQL" : "";
                out.add(new StepAnalysis.CustomCheckResult(effectiveRule, null, errDesc, !effectiveRule.stepSla(), true));
            } else {
                out.add(new StepAnalysis.CustomCheckResult(effectiveRule, resultVal, resultLabel, resultOk, false));
            }
        }
        return out;
    }

    static boolean usesStepRangeWithoutSlidingRange(String s) {
        if (s == null || s.isEmpty()) {
            return false;
        }
        boolean hasStepRange = s.contains("{step_range}") || s.contains("{step_range_s}") || s.contains("{step_range_ms}");
        if (!hasStepRange) {
            return false;
        }
        boolean hasSlidingRange = s.contains("{range}") || s.contains("{range_s}") || s.contains("{range_ms}")
                || s.contains("{rate_range}") || s.contains("{rate_range_s}") || s.contains("{rate_range_ms}");
        return !hasSlidingRange;
    }

    private ru.k6lab.server.metrics.PrometheusSources sources;

    @Autowired(required = false)
    void setPrometheusSources(ru.k6lab.server.metrics.PrometheusSources sources) {
        this.sources = sources;
    }

    /** Источник Prometheus правила: без sourceId - тот же, что и для метрик k6 (основной). */
    SettingsService.Prometheus ruleSource(StepAnalysis.CustomCheck rule, SettingsService.Prometheus main) {
        if (rule.sourceId() == null || sources == null) {
            return main;
        }
        return sources.resolve(rule.sourceId());
    }

    private static String formatSampleLabels(Map<String, String> labels) {
        if (labels == null || labels.isEmpty()) {
            return "";
        }
        for (String preferred : List.of("instance", "host", "node", "pod", "service", "job", "db")) {
            String v = labels.get(preferred);
            if (v != null && !v.isBlank()) {
                return v;
            }
        }
        var first = labels.entrySet().iterator().next();
        return first.getKey() + "=" + first.getValue();
    }
}
