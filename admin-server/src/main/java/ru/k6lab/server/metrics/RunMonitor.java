package ru.k6lab.server.metrics;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import ru.k6lab.core.analysis.StopCriteriaEvaluator;
import ru.k6lab.core.prom.PromQueries;
import ru.k6lab.core.runstate.RunStatus;
import ru.k6lab.server.run.Run;
import ru.k6lab.server.run.RunEventBroadcaster;
import ru.k6lab.server.run.RunLogService;
import ru.k6lab.server.run.RunOrchestrator;
import ru.k6lab.server.run.RunService;
import ru.k6lab.server.run.RunSnapshot;
import ru.k6lab.server.run.RunStep;
import ru.k6lab.server.load.LoadCriteria;
import ru.k6lab.server.settings.SettingsService;

import jakarta.annotation.PreDestroy;
import java.io.IOException;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Live-метрики активных run из Prometheus (раз в 5 с, один опрос на run независимо от числа зрителей) и серверные
 * критерии остановки (раз в 15 с, только на участках удержания). Все перцентили - из native histograms через
 * histogram_quantile за окно; abortOnFail k6 не используется.
 */
@Component
public class RunMonitor {

    private static final Logger log = LoggerFactory.getLogger(RunMonitor.class);
    private static final ObjectMapper MAPPER = new ObjectMapper();
    /** Задержка после разгона: первые секунды удержания не оцениваются (система выходит на режим). */
    public static final int SETTLE_SEC = 20;
    public static final int MIN_WINDOW_SEC = 15;
    /** Интервал проверок автостопа и пересчёта сводных метрик за весь тест по реальному времени (секунд). */
    public static final long STOP_CHECK_INTERVAL_SEC = ru.k6lab.server.result.StepResultService.CHECK_INTERVAL_SEC;
    /** Задержка метрик, если измерить её не удалось (данных ещё нет): интервал отправки k6 + приём Prometheus. */
    static final long DEFAULT_LAG_SEC = 15;
    static final long MAX_LAG_SEC = 120;
    private static final int MONITOR_THREADS = 4;
    private static final int MAX_LATEST_WHOLE_RUNS = 32;
    private static final AtomicInteger MONITOR_THREAD_SEQ = new AtomicInteger(1);

    record WholeSnapshot(long wholeSec, List<LiveRow> rows) {
    }

    static final class State {
        StopCriteriaEvaluator evaluator;
        Instant lastStopCheckAt;
        Instant lastWholeAt;
        int lastStep = -1;
        /** Строки таблицы за весь тест: пересчитываются реже live-строк (запросы по длинному диапазону дороже). */
        List<LiveRow> wholeRows;
        long wholeSec;
        /** Отложенная остановка при поиске максимума: автостоп сработал на triggerStep, допроходим ещё одну ступень до stopAt. */
        Integer pendingStopTriggerStep;
        Integer pendingStopAfterStep;
        String pendingStopReason;
        Instant pendingStopAt;
        boolean stopDispatched;
    }

    static boolean intervalElapsed(Instant last, Instant now, long intervalSec) {
        return last == null || now.isBefore(last) || java.time.Duration.between(last, now).getSeconds() >= intervalSec;
    }

    /** Интервал пересчёта сводных метрик «Весь тест»: от 15 с на коротких прогонах до 180 с на многочасовых. */
    static long wholeRecalcIntervalSec(long wholeSec) {
        return Math.max(STOP_CHECK_INTERVAL_SEC, Math.min(180L, wholeSec / 24L));
    }

    /** Строка live-таблицы по операции. */
    public record LiveRow(String operation, double targetRatePerSec, Double actualRatePerSec, Double percentileMs,
                          int slaPercentile, double slaThresholdMs, Double errorPct, double maxErrorPct, Double dropped,
                          boolean violation, List<String> reasons, Double iterationPercentileMs, Double droppedPerSec) {
        public LiveRow(String operation, double targetRatePerSec, Double actualRatePerSec, Double percentileMs,
                       int slaPercentile, double slaThresholdMs, Double errorPct, double maxErrorPct, Double dropped,
                       boolean violation, List<String> reasons, Double iterationPercentileMs) {
            this(operation, targetRatePerSec, actualRatePerSec, percentileMs, slaPercentile, slaThresholdMs,
                    errorPct, maxErrorPct, dropped, violation, reasons, iterationPercentileMs, null);
        }
    }

    private final RunService runService;
    private final RunOrchestrator orchestrator;
    private final PrometheusClient prom;
    private final SettingsService settings;
    private final MetricNamesService names;
    private final RunEventBroadcaster broadcaster;
    private final RunLogService logs;
    private final ru.k6lab.server.result.StepResultService stepResults;
    private final ru.k6lab.server.result.ChartVariableStore chartVariables;
    private final Map<Long, State> states = new ConcurrentHashMap<>();
    private final Set<Long> inFlightRuns = ConcurrentHashMap.newKeySet();
    private final ExecutorService monitorPool = Executors.newFixedThreadPool(MONITOR_THREADS, r -> {
        Thread t = new Thread(r, "run-monitor-" + MONITOR_THREAD_SEQ.getAndIncrement());
        t.setDaemon(true);
        return t;
    });
    private final Map<Long, WholeSnapshot> latestWhole = Collections.synchronizedMap(
            new LinkedHashMap<>(MAX_LATEST_WHOLE_RUNS, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<Long, WholeSnapshot> eldest) {
                    return size() > MAX_LATEST_WHOLE_RUNS;
                }
            }
    );

    public RunMonitor(RunService runService, RunOrchestrator orchestrator, PrometheusClient prom, SettingsService settings,
                      MetricNamesService names, RunEventBroadcaster broadcaster, RunLogService logs,
                      ru.k6lab.server.result.StepResultService stepResults,
                      ru.k6lab.server.result.ChartVariableStore chartVariables) {
        this.runService = runService;
        this.orchestrator = orchestrator;
        this.prom = prom;
        this.settings = settings;
        this.names = names;
        this.broadcaster = broadcaster;
        this.logs = logs;
        this.stepResults = stepResults;
        this.chartVariables = chartVariables;
    }

    @PreDestroy
    void shutdown() {
        monitorPool.shutdownNow();
    }

    @Scheduled(fixedDelay = 5000, initialDelay = 20_000)
    public void tick() {
        SettingsService.Prometheus p = settings.prometheus();
        if (!p.configured()) {
            return;
        }
        for (Run run : runService.activeRuns()) {
            // на остановке графики продолжают идти (k6 завершает итерации), критерии остановки уже не оцениваются
            if ((run.getStatus() != RunStatus.RUNNING && run.getStatus() != RunStatus.STOPPING) || run.getPlannedStartAt() == null) {
                continue;
            }
            Long runId = run.getId();
            if (runId == null || !inFlightRuns.add(runId)) {
                continue;
            }
            try {
                monitorPool.execute(() -> {
                    MDC.put("run_id", String.valueOf(runId));
                    try {
                        monitor(run, p);
                    } catch (IOException e) {
                        log.debug("Live-метрики run {}: {}", runId, e.toString());
                    } catch (RuntimeException e) {
                        log.warn("Ошибка live-мониторинга run {}", runId, e);
                    } finally {
                        MDC.remove("run_id");
                        inFlightRuns.remove(runId);
                    }
                });
            } catch (RejectedExecutionException e) {
                inFlightRuns.remove(runId);
                log.debug("Пул мониторинга остановлен/перегружен для run {}: {}", runId, e.toString());
            }
        }
        states.keySet().removeIf(id -> !inFlightRuns.contains(id) && !orchestrator.isActive(id));
    }

    private void monitor(Run run, SettingsService.Prometheus p) throws IOException {
        RunSnapshot snap = runService.snapshot(run);
        Instant wall = Instant.now();
        // шкала запуска привязана к реальному началу нагрузки по данным Prometheus: пока k6 инициализирует скрипт, нагрузки (и метрик) нет
        if (run.getInitSec() == null) {
            var started = prom.firstTimestamp(p, PromQueries.runStarted(names.names(), run.getId()), run.getPlannedStartAt().minusSeconds(60), wall);
            if (started.isPresent()) {
                orchestrator.reanchor(run.getId(), started.get());
                return; // со следующего такта границы ступеней уже сдвинуты
            }
            long since = Math.max(0, wall.getEpochSecond() - run.getPlannedStartAt().getEpochSecond());
            boolean loadSeen = orchestrator.liveGenerators(run.getId()).stream().anyMatch(l -> l.vus() > 0 || l.iterations() > 0);
            if (since >= 60 && loadSeen) {
                // Цель могла зависнуть (VU работают, но ни одна итерация не завершилась): привязываемся к plannedStartAt,
                // чтобы не ослепить live-мониторинг и автостоп
                orchestrator.reanchor(run.getId(), run.getPlannedStartAt());
                return;
            }
            if (since >= 15 && !loadSeen) {
                ObjectNode init = MAPPER.createObjectNode();
                init.put("ts", wall.toEpochMilli());
                init.put("phase", "init");
                init.put("initSec", since);
                broadcaster.publishMetrics(run.getId(), init.toString());
            }
            return;
        }
        // метрики приходят в Prometheus с задержкой: всё считаем на момент последних полученных данных, а не на «сейчас»,
        // иначе окно «удержания» захватывает ещё разгон и интенсивность выглядит заниженной
        long lag = measureLag(run, snap, p, wall);
        Instant now = wall.minusSeconds(lag);
        List<RunStep> steps = runService.stepsOf(run.getId());
        RunStep current = null;
        for (RunStep s : steps) {
            if (!now.isBefore(s.getRampStartAt()) && now.isBefore(s.getHoldEndAt())) {
                current = s;
            }
        }
        long elapsed = Math.max(0, now.getEpochSecond() - run.getPlannedStartAt().getEpochSecond());
        boolean hold = current != null && !now.isBefore(current.getHoldStartAt());
        long intoHold = hold ? now.getEpochSecond() - current.getHoldStartAt().getEpochSecond() : 0;

        State st = states.computeIfAbsent(run.getId(), k -> new State());
        if (st.evaluator == null) {
            st.evaluator = new StopCriteriaEvaluator(LoadCriteria.stop(snap.stopCriteria()));
        }
        // в окне rate/increase должно быть минимум два-три сэмпла; синхронизируем окно с stopCriteria.windowSec,
        // чтобы evaluateStop переиспользовал уже посчитанные rows без третьего вызова liveRows
        long minWindow = minWindowSec();
        long targetWindow = Math.max(minWindow, st.evaluator.config().windowSec());
        long window = (hold && intoHold - SETTLE_SEC >= minWindow)
                ? Math.max(minWindow, Math.min(targetWindow, intoHold - SETTLE_SEC))
                : Math.max(minWindow, Math.min(targetWindow, hold ? Math.max(minWindow, intoHold) : Math.max(minWindow, elapsed)));

        int stepNo = current == null ? 0 : current.getStepNo();
        if (stepNo != st.lastStep) {
            boolean resetNeeded = st.lastStep <= 0 || stepNo <= 0;
            st.lastStep = stepNo;
            // Между активными ступенями (например, 3 -> 4 в поиске максимума) серию нарушений не сбрасываем:
            // если деградация началась в конце ступени N и продолжилась на N+1, счётчик consecutive должен дойти до срабатывания.
            if (resetNeeded) {
                st.evaluator.reset();
            }
        }

        // сверку с целью делаем, только когда окно целиком лежит после стабилизации ступени (как и в итогах по ступеням):
        // иначе в окно попадает хвост разгона/переключения уровня и факт выходит заниженным
        boolean settled = hold && intoHold - SETTLE_SEC >= window;
        List<LiveRow> rows = liveRows(snap, current, settled ? current.getLevelPct() : null, run.getId(), window, now, p,
                run.getK6Config(), run.getPlannedStartAt(), false);
        // те же показатели за весь тест (без прогрева): интервал масштабируется с длительностью прогона clamp(whole / 24, 15, 180) с
        Instant wholeFrom = !steps.isEmpty() && !now.isBefore(steps.get(0).getHoldStartAt())
                ? steps.get(0).getHoldStartAt() : run.getPlannedStartAt();
        long whole = Math.max(0, now.getEpochSecond() - wholeFrom.getEpochSecond());
        if (whole >= minWindow && (st.wholeRows == null || intervalElapsed(st.lastWholeAt, wall, wholeRecalcIntervalSec(whole)))) {
            try {
                RunStep wholeStep = syntheticWholeStep(run, snap, steps, wholeFrom, now, current);
                Double wholeLevel = wholeStep != null ? wholeStep.getLevelPct() : (hold && current != null ? current.getLevelPct() : null);
                st.wholeRows = liveRows(snap, wholeStep, wholeLevel, run.getId(), whole, now, p,
                        run.getK6Config(), run.getPlannedStartAt(), true);
                st.wholeSec = whole;
                st.lastWholeAt = wall;
                latestWhole.put(run.getId(), new WholeSnapshot(whole, List.copyOf(st.wholeRows)));
            } catch (IOException | RuntimeException e) {
                log.debug("Run {}: показатели за весь тест: {}", run.getId(), e.toString());
            }
        }
        ObjectNode json = MAPPER.createObjectNode();
        json.put("ts", wall.toEpochMilli());
        json.put("dataTs", now.toEpochMilli());
        json.put("lagSec", lag);
        json.put("step", stepNo);
        boolean warm = inWarmup(snap, run.getPlannedStartAt(), current, now);
        json.put("phase", current == null ? "" : warm ? "warmup" : hold ? "hold" : "ramp");
        // системные метрики: VU задействованные и максимум по всем генераторам (вкладка «Системные метрики»)
        PromQueries.Names n0 = names.names();
        putD(json, "vus", scalar(prom.query(p, PromQueries.totalVus(n0, run.getId()), now)));
        putD(json, "vusMax", scalar(prom.query(p, PromQueries.totalVusMax(n0, run.getId()), now)));
        json.put("elapsedSec", elapsed);
        json.put("windowSec", window);
        putRows(json.putArray("rows"), rows);
        // rowsAll храним отдельно в latestWhole и подклеиваем только к последней точке при выдаче истории,
        // чтобы не дублировать тяжёлый массив во всех 3000 исторических точках в памяти
        long stopWindow = Math.max(15L, st.evaluator.config().windowSec());
        long customAvail = hold
                ? (intoHold >= SETTLE_SEC ? Math.max(15L, intoHold - SETTLE_SEC) : Math.max(15L, intoHold))
                : Math.max(15L, elapsed);
        long customWindow = Math.max(15L, Math.min(stopWindow, customAvail));
        List<ru.k6lab.core.analysis.StepAnalysis.CustomCheckResult> customEval =
                evaluateAndPutCustomChecks(json, run, snap, now.minusSeconds(customWindow), now, customWindow, warm, p);
        evaluateStop(run, snap, st, steps, current, hold, intoHold, minWindow, window, rows, customEval, now, wall, p, stepNo);
        if (st.pendingStopAt != null && !st.stopDispatched) {
            ObjectNode pending = json.putObject("autoStopPending");
            pending.put("triggerStep", st.pendingStopTriggerStep);
            pending.put("stopAfterStep", st.pendingStopAfterStep);
            pending.put("reason", st.pendingStopReason == null ? "" : st.pendingStopReason);
            pending.put("remainingSec", Math.max(0L, st.pendingStopAt.getEpochSecond() - now.getEpochSecond()));
        }
        broadcaster.publishMetrics(run.getId(), json.toString());
    }

    /** Подклеивает актуальную сводку «Весь тест» (wholeSec + rowsAll) только к последней точке списка истории. */
    List<String> withLatestWhole(Long runId, List<String> points) {
        if (runId == null || points == null || points.isEmpty()) {
            return points == null ? List.of() : points;
        }
        WholeSnapshot ws = latestWhole.get(runId);
        if (ws == null || ws.rows() == null) {
            return points;
        }
        try {
            ObjectNode last = (ObjectNode) MAPPER.readTree(points.get(points.size() - 1));
            if (last.has("rowsAll") || "init".equals(last.path("phase").asText())) {
                return points;
            }
            last.put("wholeSec", ws.wholeSec());
            putRows(last.putArray("rowsAll"), ws.rows());
            List<String> copy = new ArrayList<>(points);
            copy.set(copy.size() - 1, last.toString());
            return copy;
        } catch (IOException | RuntimeException e) {
            return points;
        }
    }

    boolean hasEffectiveCustomChecks(Run run, RunSnapshot snap) {
        return !stepResults.getEffectiveCustomChecks(run, snap).isEmpty();
    }

    String customChecksSignature(Run run, RunSnapshot snap) {
        var checks = stepResults.getEffectiveCustomChecks(run, snap);
        if (checks.isEmpty()) {
            return "";
        }
        var vars = stepResults.varsForRun(run, snap);
        return checks.toString() + "|" + vars.toString();
    }

    static RunStep syntheticWholeStep(Run run, RunSnapshot snap, List<RunStep> steps, Instant from, Instant to, RunStep fallback) {
        if (steps == null || steps.isEmpty() || from == null || to == null || !to.isAfter(from)) {
            return fallback;
        }
        boolean isLive = run != null && run.getRequest() != null && run.getRequest().get("liveControl") != null;
        boolean hasOpRates = steps.stream().anyMatch(s -> s.getOpRates() != null && !s.getOpRates().isEmpty());
        if (!isLive && !hasOpRates && run != null && run.getK6Config() != null) {
            return fallback;
        }
        long totalMs = 0L;
        double weightedLevel = 0.0;
        List<RunSnapshot.OpInfo> enabledOps = snap != null && snap.operations() != null
                ? snap.operations().stream().filter(RunSnapshot.OpInfo::enabled).toList()
                : List.of();
        Map<String, Double> weightedOpRates = new LinkedHashMap<>();
        for (int i = 0; i < steps.size(); i++) {
            RunStep s = steps.get(i);
            Instant sStart = s.getHoldStartAt() != null ? s.getHoldStartAt() : s.getRampStartAt();
            if (sStart == null || !sStart.isBefore(to)) {
                continue;
            }
            Instant sEnd = s.getHoldEndAt();
            if (i + 1 < steps.size()) {
                RunStep next = steps.get(i + 1);
                Instant nextStart = next.getHoldStartAt() != null ? next.getHoldStartAt() : next.getRampStartAt();
                if (nextStart != null && (sEnd == null || sEnd.isAfter(nextStart))) {
                    sEnd = nextStart;
                }
            }
            if (sEnd == null || sEnd.isAfter(to)) {
                sEnd = to;
            }
            Instant ovStart = sStart.isBefore(from) ? from : sStart;
            Instant ovEnd = sEnd.isAfter(to) ? to : sEnd;
            long durMs = java.time.Duration.between(ovStart, ovEnd).toMillis();
            if (durMs <= 0L) {
                continue;
            }
            totalMs += durMs;
            weightedLevel += s.getLevelPct() * durMs;
            if (isLive || hasOpRates) {
                for (RunSnapshot.OpInfo o : enabledOps) {
                    Double explicit = s.getOpRates() != null ? s.getOpRates().get(o.name()) : null;
                    double opRate = (explicit != null && Double.isFinite(explicit))
                            ? Math.max(0.0, explicit)
                            : (o.ratePerSec() * s.getLevelPct() / 100.0);
                    weightedOpRates.merge(o.name(), opRate * durMs, Double::sum);
                }
            }
        }
        if (totalMs <= 0L) {
            return fallback;
        }
        RunStep syn = new RunStep();
        syn.setStepNo(fallback != null ? fallback.getStepNo() : steps.get(steps.size() - 1).getStepNo());
        syn.setHoldStartAt(from);
        syn.setHoldEndAt(to);
        syn.setRampStartAt(from);
        syn.setLevelPct(weightedLevel / (double) totalMs);
        if (!weightedOpRates.isEmpty()) {
            Map<String, Double> avgRates = new LinkedHashMap<>();
            for (var e : weightedOpRates.entrySet()) {
                avgRates.put(e.getKey(), e.getValue() / (double) totalMs);
            }
            syn.setOpRates(avgRates);
        }
        return syn;
    }

    List<ru.k6lab.core.analysis.StepAnalysis.CustomCheckResult> evaluateAndPutCustomChecks(
            ObjectNode json, Run run, RunSnapshot snap, Instant winStart, Instant winEnd, long windowSec,
            boolean warm, SettingsService.Prometheus p) {
        List<ru.k6lab.core.analysis.StepAnalysis.CustomCheck> customRules = stepResults.getEffectiveCustomChecks(run, snap);
        if (customRules.isEmpty()) {
            json.remove("customChecks");
            return List.of();
        }
        Map<String, String> vars = stepResults.varsForRun(run, snap);
        List<ru.k6lab.core.analysis.StepAnalysis.CustomCheckResult> customEval =
                stepResults.evaluateCustomChecksLive(customRules, run.getId(), winEnd, windowSec, vars, p);
        ArrayNode ca = json.putArray("customChecks");
        for (var cr : customEval) {
            ObjectNode co = ca.addObject();
            co.put("name", cr.check().name());
            co.put("cmp", cr.check().cmpSymbol());
            co.put("threshold", cr.check().threshold());
            co.put("thresholdText", cr.check().formatThreshold());
            co.put("unit", cr.check().unit() == null ? "" : cr.check().unit());
            co.put("stepSla", cr.check().stepSla());
            co.put("autoStop", cr.check().autoStop());
            co.put("agg", cr.check().normalizedAgg());
            co.put("aggShort", cr.check().aggShortTitle());
            putD(co, "value", cr.value());
            co.put("worstSeries", cr.worstSeries() == null ? "" : cr.worstSeries());
            boolean violation = !warm && !cr.check().observationOnly() && !cr.ok() && cr.value() != null;
            co.put("violation", violation);
            co.put("reason", violation ? cr.check().formatViolation(cr.value(), cr.worstSeries()) : "");
        }
        return customEval;
    }

    static void putRows(ArrayNode ra, List<LiveRow> rows) {
        for (LiveRow r : rows) {
            ObjectNode o = ra.addObject();
            o.put("op", r.operation());
            o.put("target", r.targetRatePerSec());
            putD(o, "actual", r.actualRatePerSec());
            putD(o, "pct", r.percentileMs());
            putD(o, "iterPct", r.iterationPercentileMs()); // время метода целиком (итерации): здоровье генератора, не SLA
            o.put("pctN", r.slaPercentile());
            o.put("sla", r.slaThresholdMs());
            putD(o, "err", r.errorPct());
            o.put("maxErr", r.maxErrorPct());
            putD(o, "dropped", r.dropped());
            putD(o, "droppedPerSec", r.droppedPerSec());
            o.put("violation", r.violation());
            ArrayNode rs = o.putArray("reasons");
            r.reasons().forEach(rs::add);
        }
    }

    /**
     * Серверные критерии остановки: раз в 15 с, только на удержании после settle.
     * В режиме поиска максимума (≥ 2 ступеней и extraStepOnMaxSearch=true) после обнаружения условий автостопа
     * на ступени N тест не обрывается мгновенно, а проходит ещё одну ступень (N+1) и останавливается по её завершении.
     */
    void evaluateStop(Run run, RunSnapshot snap, State st, List<RunStep> steps, RunStep current, boolean hold, long intoHold,
                      long minWindow, long window, List<LiveRow> rows,
                      List<ru.k6lab.core.analysis.StepAnalysis.CustomCheckResult> customEval,
                      Instant now, Instant wall, SettingsService.Prometheus p, int stepNo) throws IOException {
        if (stepNo != st.lastStep) {
            boolean resetNeeded = st.lastStep <= 0 || stepNo <= 0;
            st.lastStep = stepNo;
            if (resetNeeded) {
                st.evaluator.reset();
            }
        }
        if (st.pendingStopAt != null) {
            if (!st.stopDispatched && run.getStatus() == RunStatus.RUNNING && !now.isBefore(st.pendingStopAt)) {
                String tail = st.pendingStopAfterStep > st.pendingStopTriggerStep
                        ? "ступень " + st.pendingStopTriggerStep + "; завершена контрольная ступень " + st.pendingStopAfterStep
                        : "ступень " + st.pendingStopTriggerStep + "; ступень завершена";
                String text = "критерий остановки: " + st.pendingStopReason + " (" + tail + ")";
                log.warn("Run {}: {}", run.getId(), text);
                logs.addSystem(run.getId(), "ERROR", "Завершена ступень " + st.pendingStopAfterStep
                        + " после срабатывания автостопа на ступени " + st.pendingStopTriggerStep + " — останавливаем тест.");
                st.stopDispatched = true;
                try {
                    orchestrator.stop(run.getId(), text);
                } catch (IllegalStateException e) {
                    log.debug("Остановка по отложенному критерию не выполнена: {}", e.getMessage());
                }
            }
            return;
        }
        StopCriteriaEvaluator.Config cfg = st.evaluator.config();
        boolean hasCustomAutoStop = customEval != null && customEval.stream().anyMatch(cr -> cr.check().autoStop());
        boolean warm = snap != null && inWarmup(snap, run != null ? run.getPlannedStartAt() : null, current, now);
        boolean k6Ready = cfg.anyEnabled() && hold && intoHold - SETTLE_SEC >= minWindow;
        boolean customReady = hasCustomAutoStop && hold && !warm && intoHold - SETTLE_SEC >= minWindow;
        if ((k6Ready || customReady)
                && intervalElapsed(st.lastStopCheckAt, wall, STOP_CHECK_INTERVAL_SEC)
                && run.getStatus() == RunStatus.RUNNING) {
            st.lastStopCheckAt = wall;
            List<StopCriteriaEvaluator.Sample> samples = new ArrayList<>();
            long evalWindowSec = cfg.windowSec();
            if (k6Ready) {
                long w = Math.max(minWindow, Math.min(cfg.windowSec(), intoHold - SETTLE_SEC));
                evalWindowSec = w;
                List<LiveRow> evalRows = w == window ? rows : liveRows(snap, current, current.getLevelPct(), run.getId(), w, now, p, run.getK6Config(), run.getPlannedStartAt(), false);
                for (LiveRow r : evalRows) {
                    Double actualForRateStop = r.targetRatePerSec() > 0 ? r.actualRatePerSec() : null;
                    samples.add(new StopCriteriaEvaluator.Sample(r.operation(), r.percentileMs(), r.slaThresholdMs(), r.errorPct(),
                            r.maxErrorPct(), actualForRateStop, r.targetRatePerSec(), r.dropped(), r.droppedPerSec()));
                }
            }
            List<StopCriteriaEvaluator.CustomSample> customSamples = new ArrayList<>();
            if (customReady && customEval != null) {
                int idx = 0;
                for (var cr : customEval) {
                    idx++;
                    if (cr.check().autoStop() && cr.value() != null) {
                        boolean violated = !cr.ok();
                        String msg = violated ? cr.check().formatViolation(cr.value(), cr.worstSeries()) : "";
                        customSamples.add(new StopCriteriaEvaluator.CustomSample(idx + ":" + cr.check().name(), violated, msg));
                    }
                }
            }
            Optional<String> reason = st.evaluator.evaluate(samples, customSamples, evalWindowSec);
            if (reason.isPresent()) {
                boolean isLiveOrManual = (run.getRequest() != null && run.getRequest().get("liveControl") != null)
                        || (run.getId() != null && orchestrator.supportsControl(run.getId()));
                boolean isMaxSearch = !isLiveOrManual && steps != null && steps.size() >= 2;
                if (isMaxSearch && cfg.extraStepOnMaxSearch() && current != null) {
                    RunStep nextStep = steps.stream()
                            .filter(s -> s.getStepNo() > stepNo)
                            .min(java.util.Comparator.comparingInt(RunStep::getStepNo))
                            .orElse(null);
                    if (nextStep != null && nextStep.getHoldEndAt() != null) {
                        st.pendingStopTriggerStep = stepNo;
                        st.pendingStopAfterStep = nextStep.getStepNo();
                        st.pendingStopReason = reason.get();
                        st.pendingStopAt = nextStep.getHoldEndAt();
                        log.warn("Run {}: обнаружены условия автостопа на ступени {} ({}) — поиск максимума: допроходим контрольную ступень {}",
                                run.getId(), stepNo, reason.get(), nextStep.getStepNo());
                        logs.addSystem(run.getId(), "WARN", "Обнаружены условия автостопа на ступени " + stepNo + " (" + reason.get()
                                + "). Поиск максимума: проходим ещё одну ступень (ступень " + nextStep.getStepNo()
                                + "), после чего тест будет остановлен.");
                        return;
                    }
                }
                String text = "критерий остановки: " + reason.get() + " (ступень " + stepNo + ")";
                log.warn("Run {}: {}", run.getId(), text);
                logs.addSystem(run.getId(), "ERROR", "Сработал " + text);
                st.stopDispatched = true;
                try {
                    orchestrator.stop(run.getId(), text);
                } catch (IllegalStateException e) {
                    log.debug("Остановка по критерию не выполнена: {}", e.getMessage());
                }
            }
        }
    }

    /** Минимальное окно live-расчётов: не меньше 15 с и не меньше трёх интервалов отправки метрик. */
    public long minWindowSec() {
        return Math.max(MIN_WINDOW_SEC, 3L * settings.pushIntervalSec());
    }

    /** Сколько секунд назад Prometheus получил последний сэмпл run; нет данных - значение по умолчанию. */
    private long measureLag(Run run, RunSnapshot snap, SettingsService.Prometheus p, Instant wall) {
        try {
            PromQueries.Names n = names.names();
            boolean multiGen = snap != null && snap.generators() != null && snap.generators().size() > 1;
            List<PrometheusClient.Sample> s = List.of();
            if (multiGen) {
                s = prom.query(p, PromQueries.minGeneratorLastSampleTime(n, run.getId()), wall);
            }
            if (s.isEmpty() || !Double.isFinite(s.get(0).value())) {
                s = prom.query(p, PromQueries.lastSampleTime(n, run.getId()), wall);
            }
            if (!s.isEmpty() && Double.isFinite(s.get(0).value())) {
                long lag = Math.round(wall.getEpochSecond() - s.get(0).value());
                return Math.max(0, Math.min(MAX_LAG_SEC, lag));
            }
        } catch (IOException | RuntimeException e) {
            log.debug("Задержка метрик run {}: {}", run.getId(), e.toString());
        }
        return Math.max(DEFAULT_LAG_SEC, settings.pushIntervalSec() + 10L);
    }

    /** Доля планового уровня в момент at: на разгоне нагрузка растёт линейно с нуля, а не стоит на целевом значении. */
    static double rampFraction(RunStep step, Instant at) {
        if (step == null || step.getStepNo() != 1 || !step.getHoldStartAt().isAfter(step.getRampStartAt())) {
            return 1;
        }
        double total = java.time.Duration.between(step.getRampStartAt(), step.getHoldStartAt()).toMillis();
        double done = java.time.Duration.between(step.getRampStartAt(), at).toMillis();
        return Math.max(0, Math.min(1, done / total));
    }

    /** Значения по операциям за окно, заканчивающееся at. Перцентили - histogram_quantile по native histograms. */
    /**
     * Прогрев активен исключительно в течение явно настроенной длительности прогрева (snap.warmup().durationSec() > 0).
     * Первые секунды полки Ступени 1 без прогрева никогда не подавляются.
     */
    boolean inWarmup(RunSnapshot snap, RunStep step, Instant at) {
        return inWarmup(snap, step != null && step.getStepNo() == 1 ? step.getRampStartAt() : null, step, at);
    }

    boolean inWarmup(RunSnapshot snap, Instant started, RunStep step, Instant at) {
        if (snap == null || snap.warmup() == null || snap.warmup().durationSec() <= 0 || at == null) {
            return false;
        }
        Instant base = started != null ? started : (step != null && step.getStepNo() == 1 ? step.getRampStartAt() : null);
        return base != null && at.isBefore(base.plusSeconds(snap.warmup().durationSec()));
    }

    /** План интенсивности операции по конфигу k6 (стадии сценария) на момент at; null - плана по оп/с у этого исполнителя нет. */
    private static Double plan(com.fasterxml.jackson.databind.JsonNode cfg, String op, Instant start, Instant at) {
        if (cfg == null || start == null) {
            return null;
        }
        com.fasterxml.jackson.databind.JsonNode sc = cfg.path("scenarios").path(op);
        return sc.isMissingNode() ? null : ru.k6lab.core.k6config.ScenarioPlan.ratePerSec(sc, java.time.Duration.between(start, at).toMillis() / 1000.0);
    }

    /** average - окно длинное (весь тест): план - средний за окно, а не на момент at. */
    /** Для восстановления истории завершённого запуска (см. {@link RunHistoryService}). */
    PromQueries.Names metricNames() {
        return names.names();
    }

    List<LiveRow> liveRows(RunSnapshot snap, RunStep step, Double levelOrNull, long runId, long windowSec, Instant at,
                           SettingsService.Prometheus p, com.fasterxml.jackson.databind.JsonNode cfg, Instant start, boolean average) throws IOException {
        PromQueries.Names n = names.names();
        boolean helper = snap.usesHelper();
        List<String> opNames = snap.operations().stream().filter(RunSnapshot.OpInfo::enabled).map(RunSnapshot.OpInfo::name).toList();
        List<Integer> percentiles = snap.operations().stream()
                .filter(RunSnapshot.OpInfo::enabled)
                .map(RunSnapshot.OpInfo::slaPercentile)
                .distinct()
                .toList();
        Map<Integer, Map<String, Double>> iterPct = new HashMap<>();
        for (int q : percentiles) {
            iterPct.put(q, byScenario(prom.query(p, PromQueries.iterationPercentileMs(n, q, runId, windowSec), at)));
        }
        Map<Integer, Map<String, Double>> pct = new HashMap<>();
        for (int q : percentiles) {
            pct.put(q, prom.queryPercentilesByScenario(p, n, helper, q, runId, windowSec, opNames, at, iterPct.get(q)));
        }
        Map<String, Double> rate = byScenario(prom.query(p, PromQueries.ratePerSec(n, runId, windowSec), at));
        // В live-режиме (average=false) дроп операций оцениваем в моменте за короткий тик minWindowSec(), а не накопительно за минуту
        long dropWin = average ? Math.max(1L, windowSec) : Math.max(1L, Math.min(windowSec, minWindowSec()));
        Map<String, Double> dropped = byScenario(prom.query(p, PromQueries.dropped(n, runId, dropWin), at));
        Map<String, Double> errHelper = helper ? byScenario(prom.query(p, PromQueries.errorPct(n, PromQueries.FailureSource.HELPER, runId, windowSec), at)) : Map.of();
        Map<String, Double> errHttp = Map.of();
        Map<String, Double> errChecks = Map.of();
        boolean anyHttp = !helper && snap.operations().stream().anyMatch(o -> o.enabled() && !"CHECKS".equals(o.failureSource()));
        boolean anyChecks = !helper && snap.operations().stream().anyMatch(o -> o.enabled() && "CHECKS".equals(o.failureSource()));
        if (anyHttp) {
            errHttp = prom.queryHttpErrorPctByScenario(p, n, runId, windowSec, opNames, at);
        }
        if (anyChecks) {
            errChecks = byScenario(prom.query(p, PromQueries.errorPct(n, PromQueries.FailureSource.CHECKS, runId, windowSec), at));
        }

        // прогрев: пока он идёт (только явно настроенный warmup), цель - заданная интенсивность прогрева (оп/с), нарушения не отмечаем
        boolean warm = inWarmup(snap, start, step, at);
        boolean warmNow = warm;
        var criteria = LoadCriteria.success(snap.successCriteria());
        List<LiveRow> rows = new ArrayList<>();
        for (RunSnapshot.OpInfo o : snap.operations()) {
            if (!o.enabled()) {
                continue;
            }
            double level = levelOrNull != null ? levelOrNull : step == null ? 0 : step.getLevelPct();
            Double explicitOpRate = (step != null && step.getOpRates() != null && step.getOpRates().containsKey(o.name()))
                    ? step.getOpRates().get(o.name())
                    : null;
            // у прогрева без своей интенсивности план тот же, что и у основной нагрузки (это только отрезок времени)
            // план берётся из конфига k6 (стадии сценария: у ramping-arrival-rate он растёт линейно по стадиям); без плана по оп/с - прежний расчёт
            Double planned = plan(cfg, o.name(), start, at);
            if (average && planned != null) {
                double toSec = java.time.Duration.between(start, at).toMillis() / 1000.0;
                planned = ru.k6lab.core.k6config.ScenarioPlan.averageRate(cfg.path("scenarios").path(o.name()), toSec - windowSec, toSec);
            }
            double target;
            if (explicitOpRate != null && Double.isFinite(explicitOpRate)) {
                target = Math.max(0.0, explicitOpRate);
            } else {
                target = planned != null ? planned
                        : warmNow && levelOrNull == null
                        ? (o.warmRatePerSec() > 0 ? o.warmRatePerSec() : o.ratePerSec() * level / 100.0)
                        : o.ratePerSec() * level / 100.0 * (levelOrNull != null ? 1 : rampFraction(step, at));
            }
            // сверка факта с целью - только при ровном плане на всём окне: на разгоне стадии факт за окно закономерно ниже цели
            Double plannedBefore = planned == null ? null : plan(cfg, o.name(), start, at.minusSeconds(windowSec));
            boolean steady = average || planned == null || (plannedBefore != null && Math.abs(planned - plannedBefore) <= 0.01 * Math.max(planned, plannedBefore));
            Double actual = rate.get(o.name());
            Double p95 = pct.getOrDefault(o.slaPercentile(), Map.of()).get(o.name());
            Double err = (helper ? errHelper : "CHECKS".equals(o.failureSource()) ? errChecks : errHttp).get(o.name());
            Double drop = dropped.get(o.name());
            Double dropPerSec = drop == null ? null : drop / (double) dropWin;
            List<String> reasons = new ArrayList<>();
            if (!warm) {
                if (p95 != null && p95 > o.slaThresholdMs()) {
                    reasons.add("p" + o.slaPercentile() + " > SLA");
                }
                if (err != null && err > o.maxErrorPct()) {
                    reasons.add("ошибки > порога");
                }
                if (actual != null && target > 0 && levelOrNull != null && steady && actual < target * criteria.minRatePct() / 100.0) {
                    reasons.add(String.format(java.util.Locale.ROOT, "интенсивность < %.0f%% цели", criteria.minRatePct()));
                }
                if (dropPerSec != null && dropPerSec > 0) {
                    double allowedDropRate = target > 0 && criteria.maxDropped() > 0
                            ? criteria.maxDropped() / Math.max(1.0, (double) dropWin)
                            : Math.max(0.0, (double) criteria.maxDropped());
                    boolean absExceeded = drop == null
                            ? dropPerSec > allowedDropRate
                            : (drop > criteria.maxDropped() && dropPerSec > allowedDropRate);
                    boolean pctExceeded;
                    if (criteria.maxDroppedPct() > 0) {
                        double denomRate = target > 0 ? target : (actual != null ? actual + dropPerSec : dropPerSec);
                        double dropPct = denomRate > 0 ? (dropPerSec / denomRate) * 100.0 : 0.0;
                        pctExceeded = dropPct > criteria.maxDroppedPct();
                    } else {
                        pctExceeded = true;
                    }
                    if (absExceeded && pctExceeded) {
                        reasons.add("дроп операций");
                    }
                }
            }
            rows.add(new LiveRow(o.name(), target, actual, p95, o.slaPercentile(), o.slaThresholdMs(), err, o.maxErrorPct(), drop,
                    !reasons.isEmpty(), reasons, iterPct.getOrDefault(o.slaPercentile(), Map.of()).get(o.name()), dropPerSec));
        }
        return rows;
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

    /** Значение запроса-агрегата sum(...): один сэмпл без меток либо null, если данных нет. */
    private static Double scalar(List<PrometheusClient.Sample> samples) {
        return samples.isEmpty() ? null : samples.get(0).value();
    }

    static void putD(ObjectNode o, String k, Double v) {
        if (v != null && Double.isFinite(v)) {
            o.put(k, v);
        }
    }
}
