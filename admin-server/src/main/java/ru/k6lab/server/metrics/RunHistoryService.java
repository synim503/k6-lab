package ru.k6lab.server.metrics;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;
import ru.k6lab.core.analysis.StepAnalysis;
import ru.k6lab.core.k6config.ScenarioPlan;
import ru.k6lab.core.prom.PromQueries;
import ru.k6lab.server.load.LoadCriteria;
import ru.k6lab.server.run.Run;
import ru.k6lab.server.run.RunService;
import ru.k6lab.server.run.RunSnapshot;
import ru.k6lab.server.run.RunStep;
import ru.k6lab.server.settings.SettingsService;

import java.io.IOException;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TreeSet;

/**
 * История метрик запуска из Prometheus: те же точки, что live-поток показывает во время теста (интенсивность, время ответа, ошибки,
 * dropped, VU), но по диапазону запроса. Нужна, когда в памяти сервера истории нет: запуск завершён давно или сервер перезапускался -
 * иначе вкладка «Метрики» старых запусков пуста, хотя данные в Prometheus есть (пока он их хранит).
 */
@Service
public class RunHistoryService {

    private static final Logger log = LoggerFactory.getLogger(RunHistoryService.class);
    private static final ObjectMapper MAPPER = new ObjectMapper();
    /** Не больше стольких точек на график: хватает для картинки, запрос остаётся дешёвым. */
    static final int MAX_POINTS = 1500;
    /** Завершённый запуск кэшируется, когда прошло достаточно времени, чтобы Prometheus принял последние сэмплы. */
    private static final Duration SETTLED = Duration.ofMinutes(3);
    private static final long ACTIVE_REBUILD_TTL_MS = 60_000L;
    private static final int CACHE_RUNS = 20;

    private record CachedHistory(List<String> points, long builtAtMs, boolean terminal, String signature) {
    }

    private final PrometheusClient prom;
    private final SettingsService settings;
    private final RunMonitor monitor;
    private final RunService runService;
    private final Map<Long, CachedHistory> cache = Collections.synchronizedMap(
            new LinkedHashMap<>(CACHE_RUNS, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<Long, CachedHistory> eldest) {
                    return size() > CACHE_RUNS;
                }
            }
    );
    private final Map<Long, CachedHistory> activeRebuildCache = Collections.synchronizedMap(
            new LinkedHashMap<>(CACHE_RUNS, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<Long, CachedHistory> eldest) {
                    return size() > CACHE_RUNS;
                }
            }
    );
    private final Map<String, List<String>> completeCache = Collections.synchronizedMap(
            new LinkedHashMap<>(CACHE_RUNS * 2, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, List<String>> eldest) {
                    return size() > CACHE_RUNS * 2;
                }
            }
    );

    public RunHistoryService(PrometheusClient prom, SettingsService settings, RunMonitor monitor, RunService runService) {
        this.prom = prom;
        this.settings = settings;
        this.monitor = monitor;
        this.runService = runService;
    }

    private String cacheSignature(Run run, SettingsService.Prometheus p) {
        RunSnapshot snap = run != null ? runService.snapshot(run) : null;
        return monitor.customChecksSignature(run, snap) + "|" + (p != null ? String.valueOf(p.queryUrl()) : "");
    }

    /** Точки метрик запуска в формате live-сообщений (JSON-строки по времени); пусто, если Prometheus не настроен или данных нет. */
    public List<String> rebuild(Run run) {
        SettingsService.Prometheus p = settings.prometheus();
        if (!p.configured() || run.getPlannedStartAt() == null) {
            return List.of();
        }
        boolean terminal = run.getStatus() != null && run.getStatus().isTerminal();
        boolean settled = terminal && run.getFinishedAt() != null
                && Duration.between(run.getFinishedAt(), Instant.now()).compareTo(SETTLED) > 0;
        Long runId = run.getId();
        String sig = cacheSignature(run, p);
        if (settled && runId != null) {
            CachedHistory settledHit = cache.get(runId);
            if (settledHit != null && sig.equals(settledHit.signature())) {
                return settledHit.points();
            }
        }
        long nowMs = System.currentTimeMillis();
        if (runId != null) {
            CachedHistory recent = activeRebuildCache.get(runId);
            if (recent != null && recent.terminal() == terminal && sig.equals(recent.signature())
                    && (nowMs - recent.builtAtMs()) < ACTIVE_REBUILD_TTL_MS) {
                return recent.points();
            }
        }
        List<String> out;
        try {
            out = build(run, p);
            if (!out.isEmpty()) {
                out = List.copyOf(finalizeHistory(run, out));
            }
        } catch (IOException | RuntimeException e) {
            log.debug("История метрик run {} из Prometheus не восстановлена: {}", runId, e.toString());
            return List.of();
        }
        long builtMs = System.currentTimeMillis();
        if (settled && runId != null && !out.isEmpty()) {
            activeRebuildCache.remove(runId);
            cache.put(runId, new CachedHistory(out, builtMs, true, sig));
        } else if (runId != null) {
            // Кэшируем в т.ч. пустой ответ (negative cache на 60 с), чтобы старые запуски за пределами retention не бомбили Prometheus
            activeRebuildCache.put(runId, new CachedHistory(out.isEmpty() ? List.of() : out, builtMs, terminal, sig));
        }
        return out;
    }

    /**
     * Полная история для страницы: точки из памяти сервера, а если они начинаются заметно позже старта теста (сервер перезапускали
     * посреди теста), недостающее начало восстанавливается из Prometheus и стыкуется с ними.
     */
    public List<String> complete(Run run, List<String> memory) {
        if (memory.isEmpty()) {
            // rebuild() уже возвращает финализированный и закэшированный список (включая rowsAll и customChecks)
            return rebuild(run);
        }
        boolean terminal = run != null && run.getId() != null && run.getStatus() != null && run.getStatus().isTerminal();
        SettingsService.Prometheus p = settings.prometheus();
        String completeKey = null;
        if (terminal) {
            completeKey = run.getId() + ":" + memory.size() + ":" + cacheSignature(run, p);
            List<String> cached = completeCache.get(completeKey);
            if (cached != null) {
                return cached;
            }
        }
        List<String> finalized;
        if (run == null || run.getPlannedStartAt() == null || !p.configured()) {
            finalized = finalizeHistory(run, memory);
        } else {
            long first = tsOf(memory.get(0));
            long gapMs = first - run.getPlannedStartAt().toEpochMilli();
            if (first <= 0 || gapMs <= Math.max(60, 4L * settings.pushIntervalSec()) * 1000) {
                finalized = finalizeHistory(run, memory);
            } else {
                List<String> restored = rebuild(run);
                List<String> out = new ArrayList<>();
                for (String s : restored) {
                    if (tsOf(s) < first) {
                        out.add(s);
                    }
                }
                if (out.isEmpty()) {
                    finalized = finalizeHistory(run, memory);
                } else {
                    out.addAll(memory);
                    finalized = finalizeHistory(run, out);
                }
            }
        }
        if (terminal && completeKey != null && !finalized.isEmpty()) {
            List<String> immutable = List.copyOf(finalized);
            completeCache.put(completeKey, immutable);
            return immutable;
        }
        return finalized;
    }

    /**
     * Инкрементальная выдача точек метрик после {@code afterTs} (мс эпохи) для живого опроса за O(K) с конца списка.
     * Если {@code afterTs == null || afterTs <= 0}, возвращает полную историю {@link #complete(Run, List)}.
     */
    public List<String> completeAfter(Run run, List<String> memory, Long afterTs) {
        if (afterTs == null || afterTs <= 0) {
            return complete(run, memory);
        }
        if (memory != null && !memory.isEmpty()) {
            long firstTs = tsOf(memory.get(0));
            if (firstTs > 0 && firstTs <= afterTs) {
                List<String> delta = tailAfter(memory, afterTs);
                return delta.isEmpty() ? List.of() : finalizeHistory(run, delta);
            }
        }
        return tailAfter(complete(run, memory == null ? List.of() : memory), afterTs);
    }

    /**
     * Выбирает хвост отсортированного по времени списка точек строго после {@code afterTs},
     * сканируя с конца за O(K) и останавливаясь сразу при {@code ts <= afterTs}.
     */
    static List<String> tailAfter(List<String> sortedPoints, long afterTs) {
        if (sortedPoints == null || sortedPoints.isEmpty()) {
            return List.of();
        }
        List<String> rev = new ArrayList<>();
        for (int i = sortedPoints.size() - 1; i >= 0; i--) {
            String s = sortedPoints.get(i);
            if (s == null || s.isBlank()) {
                continue;
            }
            long ts = tsOf(s);
            if (ts <= 0) {
                continue;
            }
            if (ts <= afterTs) {
                break;
            }
            rev.add(s);
        }
        if (rev.isEmpty()) {
            return List.of();
        }
        Collections.reverse(rev);
        return List.copyOf(rev);
    }

    /**
     * Подклеивает сводку «Весь тест» к последней точке. Для активных прогонов НЕ вызывает синхронный пересчёт
     * {@code withLatestCustomChecks} (кастомные метрики считает один {@link RunMonitor} с учётом lag и warmup).
     */
    private List<String> finalizeHistory(Run run, List<String> points) {
        if (points == null || points.isEmpty()) {
            return List.of();
        }
        Long runId = run != null ? run.getId() : null;
        List<String> withWhole = monitor.withLatestWhole(runId, points);
        if (run == null || run.getStatus() == null || !run.getStatus().isTerminal()) {
            return withWhole;
        }
        return withLatestCustomChecks(run, withWhole);
    }

    /** Дополняет последнюю точку истории завершённого прогона актуальными кастомными метриками Prometheus (в т.ч. добавленными после завершения). */
    private List<String> withLatestCustomChecks(Run run, List<String> points) {
        if (points == null || points.isEmpty()) {
            return List.of();
        }
        if (run == null || run.getStatus() == null || !run.getStatus().isTerminal()) {
            return points;
        }
        try {
            String lastRaw = points.get(points.size() - 1);
            RunSnapshot snap = runService.snapshot(run);
            boolean hasCustomChecks = monitor.hasEffectiveCustomChecks(run, snap);
            SettingsService.Prometheus p = settings.prometheus();
            boolean needsRowsAll = p.configured()
                    && run.getId() != null
                    && !lastRaw.contains("\"rowsAll\"")
                    && !lastRaw.contains("\"phase\":\"init\"");
            if (!hasCustomChecks && !lastRaw.contains("\"customChecks\"") && !needsRowsAll) {
                return points;
            }
            ObjectNode last = (ObjectNode) MAPPER.readTree(lastRaw);
            if (!p.configured()) {
                if (!hasCustomChecks && last.has("customChecks")) {
                    last.remove("customChecks");
                    List<String> copy = new ArrayList<>(points);
                    copy.set(copy.size() - 1, last.toString());
                    return copy;
                }
                return points;
            }
            boolean modified = false;
            Instant start = run.getPlannedStartAt() != null ? run.getPlannedStartAt() : run.getStartedAt();
            Instant end = run.getFinishedAt() != null ? run.getFinishedAt() : Instant.now();
            List<RunStep> steps = run.getId() != null ? runService.stepsOf(run.getId()) : List.of();
            if (!last.has("rowsAll") && !"init".equals(last.path("phase").asText()) && run.getId() != null && !steps.isEmpty()) {
                Instant holdStart = steps.get(0).getHoldStartAt() != null ? steps.get(0).getHoldStartAt() : start;
                if (holdStart != null && end != null) {
                    long whole = end.getEpochSecond() - holdStart.getEpochSecond();
                    if (whole >= monitor.minWindowSec()) {
                        RunStep lastStep = steps.get(steps.size() - 1);
                        RunStep wholeStep = RunMonitor.syntheticWholeStep(run, snap, steps, holdStart, end, lastStep);
                        Double wholeLevel = wholeStep != null ? wholeStep.getLevelPct() : lastStep.getLevelPct();
                        List<RunMonitor.LiveRow> rows = monitor.liveRows(snap, wholeStep, wholeLevel,
                                run.getId(), whole, end, p, run.getK6Config(), run.getPlannedStartAt(), true);
                        last.put("wholeSec", whole);
                        RunMonitor.putRows(last.putArray("rowsAll"), rows);
                        modified = true;
                    }
                }
            }
            if (hasCustomChecks && start != null && end != null && end.isAfter(start)) {
                RunStep lastActiveStep = null;
                Instant activeWindowStart = start;
                Instant evalEnd = end;
                for (RunStep s : steps) {
                    Instant sStart = s.getHoldStartAt() != null ? s.getHoldStartAt() : s.getRampStartAt();
                    if (sStart != null && sStart.isBefore(end)) {
                        lastActiveStep = s;
                        activeWindowStart = sStart;
                        if (s.getHoldEndAt() != null && s.getHoldEndAt().isBefore(end) && s.getHoldEndAt().isAfter(sStart)) {
                            evalEnd = s.getHoldEndAt();
                        } else {
                            evalEnd = end;
                        }
                    }
                }
                long lastDataMs = last.path("dataTs").asLong(last.path("ts").asLong(0));
                if (lastDataMs > 0) {
                    Instant lastData = Instant.ofEpochMilli(lastDataMs);
                    if (lastData.isAfter(activeWindowStart) && lastData.isBefore(evalEnd)) {
                        evalEnd = lastData;
                    }
                }
                long stopWin = Math.max(15L, LoadCriteria.stop(snap.stopCriteria()).windowSec());
                long activeSpan = Math.max(15L, evalEnd.getEpochSecond() - activeWindowStart.getEpochSecond());
                long totalSpan = Math.max(15L, evalEnd.getEpochSecond() - start.getEpochSecond());
                long winSec = Math.max(15L, Math.min(stopWin, Math.min(activeSpan, totalSpan)));
                boolean warm = monitor.inWarmup(snap, start, lastActiveStep, evalEnd);
                monitor.evaluateAndPutCustomChecks(last, run, snap, evalEnd.minusSeconds(winSec), evalEnd, winSec, warm, p);
                modified = true;
            } else if (!hasCustomChecks && last.has("customChecks")) {
                last.remove("customChecks");
                modified = true;
            }
            if (modified) {
                List<String> copy = new ArrayList<>(points);
                copy.set(copy.size() - 1, last.toString());
                return copy;
            }
        } catch (IOException | RuntimeException e) {
            log.debug("Кастомные метрики в истории run {}: {}", run.getId(), e.toString());
        }
        return points;
    }

    static long tsOf(String json) {
        if (json == null || json.isEmpty()) {
            return 0;
        }
        int idx = json.indexOf("\"ts\":");
        if (idx >= 0 && idx < 64) {
            int p = idx + 5;
            int len = json.length();
            while (p < len && json.charAt(p) == ' ') {
                p++;
            }
            long val = 0;
            int digits = 0;
            while (p < len) {
                char c = json.charAt(p);
                if (c >= '0' && c <= '9') {
                    val = val * 10 + (c - '0');
                    digits++;
                    p++;
                } else {
                    break;
                }
            }
            if (digits > 0 && (p == len || json.charAt(p) == ',' || json.charAt(p) == '}' || Character.isWhitespace(json.charAt(p)))) {
                return val;
            }
        }
        try {
            return MAPPER.readTree(json).path("ts").asLong(0);
        } catch (IOException e) {
            return 0;
        }
    }

    private List<String> build(Run run, SettingsService.Prometheus p) throws IOException {
        RunSnapshot snap = runService.snapshot(run);
        PromQueries.Names n = monitor.metricNames();
        Instant start = run.getPlannedStartAt();
        Instant end = run.getFinishedAt() != null ? run.getFinishedAt().plusSeconds(settings.pushIntervalSec()) : Instant.now();
        long totalSec = Math.max(1, end.getEpochSecond() - start.getEpochSecond());
        int push = settings.pushIntervalSec();
        int step = (int) Math.max(push, (long) Math.ceil(totalSec / (double) MAX_POINTS));
        long window = Math.max(Math.max(15L, 3L * push), step);
        long runId = run.getId();
        boolean helper = snap.usesHelper();
        List<RunSnapshot.OpInfo> ops = snap.operations().stream().filter(RunSnapshot.OpInfo::enabled).toList();
        List<String> opNames = ops.stream().map(RunSnapshot.OpInfo::name).toList();
        List<Integer> percentiles = ops.stream().map(RunSnapshot.OpInfo::slaPercentile).distinct().toList();

        Map<Integer, Map<String, List<PrometheusClient.Point>>> iter = new HashMap<>();
        for (int q : percentiles) {
            iter.put(q, prom.rangeByScenario(p, PromQueries.iterationPercentileMs(n, q, runId, window), start, end, step));
        }
        Map<Integer, Map<String, List<PrometheusClient.Point>>> pct = new HashMap<>();
        for (int q : percentiles) {
            pct.put(q, prom.rangePercentilesByScenario(p, n, helper, q, runId, window, opNames, start, end, step, iter.get(q)));
        }
        Map<String, List<PrometheusClient.Point>> rate = prom.rangeByScenario(p, PromQueries.ratePerSec(n, runId, window), start, end, step);
        Map<String, List<PrometheusClient.Point>> dropped = prom.rangeByScenario(p, PromQueries.dropped(n, runId, window), start, end, step);
        Map<String, List<PrometheusClient.Point>> errHelper = helper
                ? prom.rangeByScenario(p, PromQueries.errorPct(n, PromQueries.FailureSource.HELPER, runId, window), start, end, step) : Map.of();
        Map<String, List<PrometheusClient.Point>> errHttp = ops.stream().anyMatch(o -> !helper && !"CHECKS".equals(o.failureSource()))
                ? prom.rangeHttpErrorPctByScenario(p, n, runId, window, opNames, start, end, step) : Map.of();
        Map<String, List<PrometheusClient.Point>> errChecks = ops.stream().anyMatch(o -> !helper && "CHECKS".equals(o.failureSource()))
                ? prom.rangeByScenario(p, PromQueries.errorPct(n, PromQueries.FailureSource.CHECKS, runId, window), start, end, step) : Map.of();
        Map<Long, Double> vus = byTime(prom.rangePoints(p, PromQueries.totalVus(n, runId), start, end, step));
        Map<Long, Double> vusMax = byTime(prom.rangePoints(p, PromQueries.totalVusMax(n, runId), start, end, step));

        // моменты времени - все, где есть хоть какие-то данные
        TreeSet<Long> times = new TreeSet<>();
        collect(times, rate);
        pct.values().forEach(m -> collect(times, m));
        collect(times, errHttp);
        collect(times, errChecks);
        collect(times, errHelper);
        times.addAll(vus.keySet());
        if (times.isEmpty()) {
            return List.of();
        }
        Map<String, Map<Long, Double>> rateAt = index(rate), droppedAt = index(dropped);
        Map<String, Map<Long, Double>> errHelperAt = index(errHelper);
        Map<String, Map<Long, Double>> errHttpAt = index(errHttp);
        Map<String, Map<Long, Double>> errChecksAt = index(errChecks);
        Map<Integer, Map<String, Map<Long, Double>>> pctByQ = new HashMap<>();
        pct.forEach((q, m) -> pctByQ.put(q, index(m)));
        Map<Integer, Map<String, Map<Long, Double>>> iterByQ = new HashMap<>();
        iter.forEach((q, m) -> iterByQ.put(q, index(m)));

        Map<String, Map<Long, Double>> errAt = new HashMap<>();
        Map<String, Map<Long, Double>> pctAt = new HashMap<>(), iterAt = new HashMap<>();
        for (RunSnapshot.OpInfo o : ops) {
            Map<String, Map<Long, Double>> errSrc = helper ? errHelperAt : "CHECKS".equals(o.failureSource()) ? errChecksAt : errHttpAt;
            errAt.put(o.name(), errSrc.getOrDefault(o.name(), Map.of()));
            pctAt.put(o.name(), pctByQ.getOrDefault(o.slaPercentile(), Map.of()).getOrDefault(o.name(), Map.of()));
            iterAt.put(o.name(), iterByQ.getOrDefault(o.slaPercentile(), Map.of()).getOrDefault(o.name(), Map.of()));
        }
        List<RunStep> steps = runService.stepsOf(runId);
        Instant holdStart = (!steps.isEmpty() && steps.get(0).getHoldStartAt() != null) ? steps.get(0).getHoldStartAt() : start;
        JsonNode cfg = run.getK6Config();
        long t0 = start.getEpochSecond();
        boolean reanchored = run.getInitSec() != null;
        StepAnalysis.SuccessCriteria criteria = LoadCriteria.success(snap.successCriteria());

        List<String> out = new ArrayList<>();
        for (long t : times) {
            double elapsed = t - t0;
            if (elapsed <= 0) {
                continue;
            }
            Instant ptInstant = Instant.ofEpochSecond(t);
            RunStep cur = null;
            for (RunStep s : steps) {
                Instant rStart = s.getRampStartAt() != null ? s.getRampStartAt() : s.getHoldStartAt();
                if (rStart != null && !ptInstant.isBefore(rStart) && (s.getHoldEndAt() == null || ptInstant.isBefore(s.getHoldEndAt()))) {
                    cur = s;
                }
            }
            int stepNo = cur != null ? cur.getStepNo() : (steps.isEmpty() ? 1 : steps.get(steps.size() - 1).getStepNo());
            Instant curHold = (cur != null && cur.getHoldStartAt() != null) ? cur.getHoldStartAt() : holdStart;
            boolean inHold = curHold != null && !ptInstant.isBefore(curHold);
            long intoHold = inHold ? (t - curHold.getEpochSecond()) : 0L;
            boolean settledHold = inHold && (steps.isEmpty() || intoHold >= monitor.minWindowSec());
            boolean warm = monitor.inWarmup(snap, start, cur, ptInstant);
            String phase = warm ? "warmup" : (inHold ? "hold" : "ramp");
            ObjectNode m = MAPPER.createObjectNode();
            m.put("ts", t * 1000);
            m.put("dataTs", t * 1000);
            m.put("step", stepNo);
            m.put("phase", phase);
            m.put("elapsedSec", (long) elapsed);
            m.put("windowSec", window);
            RunMonitor.putD(m, "vus", vus.get(t));
            RunMonitor.putD(m, "vusMax", vusMax.get(t));
            ArrayNode rows = m.putArray("rows");
            for (RunSnapshot.OpInfo o : ops) {
                ObjectNode r = rows.addObject();
                r.put("op", o.name());
                Double planned = cfg == null ? null : ScenarioPlan.ratePerSec(cfg.path("scenarios").path(o.name()), elapsed);
                Double plannedBefore = (cfg == null || planned == null)
                        ? null
                        : ScenarioPlan.ratePerSec(cfg.path("scenarios").path(o.name()), Math.max(0.0, elapsed - window));
                boolean steady = planned == null
                        || (plannedBefore != null && Math.abs(planned - plannedBefore) <= 0.01 * Math.max(planned, plannedBefore));
                double target;
                if (cur != null && cur.getOpRates() != null && cur.getOpRates().containsKey(o.name())) {
                    Double explicit = cur.getOpRates().get(o.name());
                    target = explicit != null && Double.isFinite(explicit) ? Math.max(0.0, explicit) : 0.0;
                } else if (planned != null) {
                    target = planned;
                } else if (cur != null && run.getRequest() != null && run.getRequest().containsKey("liveControl")) {
                    target = o.ratePerSec() * cur.getLevelPct() / 100.0;
                } else {
                    target = o.ratePerSec();
                }
                r.put("target", target);
                Double actualRaw = rateAt.getOrDefault(o.name(), Map.of()).get(t);
                // в первые секунды окно захватывает время до старта: интенсивность делим на реально прошедшее время (с учётом pushInterval до reanchor)
                double effectiveElapsed = reanchored ? Math.min(window, elapsed + push) : elapsed;
                Double actual = actualRaw == null ? null : (effectiveElapsed < window ? actualRaw * window / effectiveElapsed : actualRaw);
                RunMonitor.putD(r, "actual", actual);
                Double pctVal = pctAt.get(o.name()).get(t);
                RunMonitor.putD(r, "pct", pctVal);
                RunMonitor.putD(r, "iterPct", iterAt.get(o.name()).get(t));
                r.put("pctN", o.slaPercentile());
                r.put("sla", o.slaThresholdMs());
                Double errVal = errAt.get(o.name()).get(t);
                RunMonitor.putD(r, "err", errVal);
                r.put("maxErr", o.maxErrorPct());
                Double droppedVal = droppedAt.getOrDefault(o.name(), Map.of()).get(t);
                RunMonitor.putD(r, "dropped", droppedVal);
                Double droppedPerSec = droppedVal == null ? null : round2(droppedVal / (double) window);
                RunMonitor.putD(r, "droppedPerSec", droppedPerSec);

                List<String> reasons = new ArrayList<>();
                if (!warm) {
                    if (pctVal != null && pctVal > o.slaThresholdMs()) {
                        reasons.add("p" + o.slaPercentile() + " > SLA");
                    }
                    if (errVal != null && errVal > o.maxErrorPct()) {
                        reasons.add("ошибки > порога");
                    }
                    if (actual != null && target > 0 && settledHold && steady && actual < target * criteria.minRatePct() / 100.0) {
                        reasons.add(String.format(Locale.ROOT, "интенсивность < %.0f%% цели", criteria.minRatePct()));
                    }
                    if (droppedVal != null && droppedVal > 0) {
                        double rawDropPerSec = droppedVal / (double) window;
                        double allowedDropRate = target > 0 && criteria.maxDropped() > 0
                                ? criteria.maxDropped() / Math.max(1.0, (double) window)
                                : Math.max(0.0, criteria.maxDropped());
                        boolean absExceeded = droppedVal > criteria.maxDropped() && rawDropPerSec > allowedDropRate;
                        boolean pctExceeded;
                        if (criteria.maxDroppedPct() > 0) {
                            double denomRate = target > 0 ? target : (actual != null ? actual + rawDropPerSec : rawDropPerSec);
                            double dropPct = denomRate > 0 ? (rawDropPerSec / denomRate) * 100.0 : 0.0;
                            pctExceeded = dropPct > criteria.maxDroppedPct();
                        } else {
                            pctExceeded = true;
                        }
                        if (absExceeded && pctExceeded) {
                            reasons.add("дроп операций");
                        }
                    }
                }
                r.put("violation", !reasons.isEmpty());
                ArrayNode rs = r.putArray("reasons");
                reasons.forEach(rs::add);
            }
            out.add(m.toString());
        }
        addWholeTest(out, run, snap, steps, holdStart, p, end);
        return out;
    }

    /** Таблица «Весь тест» для последней точки: те же показатели за период от конца прогрева до конца теста. */
    private void addWholeTest(List<String> out, Run run, RunSnapshot snap, List<RunStep> steps, Instant holdStart,
                              SettingsService.Prometheus p, Instant end) {
        if (out.isEmpty() || steps.isEmpty() || holdStart == null) {
            return;
        }
        Instant at = run.getFinishedAt() != null ? run.getFinishedAt() : end;
        long whole = at.getEpochSecond() - holdStart.getEpochSecond();
        if (whole < monitor.minWindowSec()) {
            return;
        }
        try {
            RunStep wholeStep = RunMonitor.syntheticWholeStep(run, snap, steps, holdStart, at, steps.get(0));
            Double wholeLevel = wholeStep != null ? wholeStep.getLevelPct() : steps.get(0).getLevelPct();
            List<RunMonitor.LiveRow> rows = monitor.liveRows(snap, wholeStep, wholeLevel, run.getId(), whole, at, p,
                    run.getK6Config(), run.getPlannedStartAt(), true);
            ObjectNode last = (ObjectNode) MAPPER.readTree(out.get(out.size() - 1));
            last.put("wholeSec", whole);
            RunMonitor.putRows(last.putArray("rowsAll"), rows);
            out.set(out.size() - 1, last.toString());
        } catch (IOException | RuntimeException e) {
            log.debug("Показатели за весь тест run {}: {}", run.getId(), e.toString());
        }
    }

    private static double round2(double v) {
        return Math.round(v * 100.0) / 100.0;
    }

    private static void collect(TreeSet<Long> times, Map<String, List<PrometheusClient.Point>> byScenario) {
        byScenario.values().forEach(l -> l.forEach(pt -> times.add((long) pt.ts())));
    }

    private static Map<String, Map<Long, Double>> index(Map<String, List<PrometheusClient.Point>> byScenario) {
        Map<String, Map<Long, Double>> out = new HashMap<>();
        byScenario.forEach((op, pts) -> out.put(op, byTime(pts)));
        return out;
    }

    private static Map<Long, Double> byTime(List<PrometheusClient.Point> pts) {
        Map<Long, Double> m = new HashMap<>();
        pts.forEach(pt -> m.put((long) pt.ts(), pt.value()));
        return m;
    }
}
