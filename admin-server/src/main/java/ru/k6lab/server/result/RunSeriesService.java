package ru.k6lab.server.result;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;
import ru.k6lab.core.prom.PromQueries;
import ru.k6lab.server.metrics.MetricNamesService;
import ru.k6lab.server.metrics.PrometheusClient;
import ru.k6lab.server.run.Run;
import ru.k6lab.server.run.RunEventBroadcaster;
import ru.k6lab.server.run.RunSnapshot;
import ru.k6lab.server.run.RunStep;
import ru.k6lab.server.run.RunStepRepository;
import ru.k6lab.server.settings.SettingsService;

import java.io.IOException;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Временные ряды run для графиков отчёта: от начала теста до конца, по операциям. Основной источник - range-запросы к
 * Prometheus (те же формулы, что у live-метрик); если Prometheus недоступен - точки, накопленные сервером во время теста.
 */
@Service
public class RunSeriesService {

    private static final Logger log = LoggerFactory.getLogger(RunSeriesService.class);
    private static final ObjectMapper MAPPER = new ObjectMapper();
    /** Не больше стольких точек на ряд: без «слепых зон» даже на 24-часовых прогонах. */
    static final int MAX_POINTS = 500;

    /** Точка ряда: минуты от начала теста и значение. */
    public record Pt(double min, double v) {
    }

    /** Ряды одной операции: факт и план интенсивности, перцентиль SLA, ошибки + пороги из snapshot. */
    public record OpSeries(String op, int pctN, double slaMs, double maxErrPct, List<Pt> actual, List<Pt> plan, List<Pt> pct,
                           List<Pt> err, double warmupMin) {

        /** Без прогрева. */
        public OpSeries(String op, int pctN, double slaMs, double maxErrPct, List<Pt> actual, List<Pt> plan, List<Pt> pct, List<Pt> err) {
            this(op, pctN, slaMs, maxErrPct, actual, plan, pct, err, 0);
        }

        public boolean hasData() {
            return !actual.isEmpty() || !pct.isEmpty() || !err.isEmpty();
        }
    }

    private final PrometheusClient prom;
    private final SettingsService settings;
    private final MetricNamesService names;
    private final RunEventBroadcaster broadcaster;
    private final RunStepRepository runSteps;

    public RunSeriesService(PrometheusClient prom, SettingsService settings, MetricNamesService names, RunEventBroadcaster broadcaster) {
        this(prom, settings, names, broadcaster, null);
    }

    @org.springframework.beans.factory.annotation.Autowired
    public RunSeriesService(PrometheusClient prom, SettingsService settings, MetricNamesService names,
                            RunEventBroadcaster broadcaster, RunStepRepository runSteps) {
        this.prom = prom;
        this.settings = settings;
        this.names = names;
        this.broadcaster = broadcaster;
        this.runSteps = runSteps;
    }

    public List<OpSeries> series(Run run, RunSnapshot snap) {
        return series(run, snap, null, null, null);
    }

    public List<OpSeries> series(Run run, RunSnapshot snap, Instant windowStart, Instant windowEnd) {
        return series(run, snap, windowStart, windowEnd, null);
    }

    List<OpSeries> series(Run run, RunSnapshot snap, Instant windowStart, Instant windowEnd,
                          java.util.function.Predicate<String> titleFilter) {
        if (titleFilter != null) {
            boolean wantRate = titleFilter.test("Интенсивность: факт и план");
            boolean wantErr = titleFilter.test("Ошибки");
            boolean wantAnyPct = snap != null && snap.operations() != null
                    && snap.operations().stream().filter(RunSnapshot.OpInfo::enabled)
                    .anyMatch(o -> titleFilter.test("Время ответа: " + o.name()));
            if (!wantRate && !wantErr && !wantAnyPct) {
                return List.of();
            }
        }
        Instant baseStart = run.getPlannedStartAt() != null ? run.getPlannedStartAt() : run.getStartedAt();
        if (baseStart == null) {
            return List.of();
        }
        Instant baseEnd = run.getFinishedAt() != null ? run.getFinishedAt() : Instant.now();
        Instant qStart = windowStart != null ? windowStart : baseStart;
        Instant qEnd = windowEnd != null ? windowEnd : baseEnd;
        if (!qEnd.isAfter(qStart)) {
            qEnd = qStart.plusSeconds(15);
        }
        boolean isLive = run.getRequest() != null && run.getRequest().containsKey("liveControl");
        List<RunStep> liveSteps = (isLive && runSteps != null && run.getId() != null)
                ? runSteps.findByRunIdOrderByStepNoAsc(run.getId()) : List.of();
        List<OpSeries> out = List.of();
        SettingsService.Prometheus p = settings.prometheus();
        if (p.configured()) {
            try {
                out = fromPrometheus(run.getId(), run.getInitSec() != null, snap, p, baseStart, baseEnd, qStart, qEnd, liveSteps);
            } catch (IOException | RuntimeException e) {
                log.debug("Run {}: графики отчёта из Prometheus не получены: {}", run.getId(), e.toString());
            }
        }
        if (out.stream().noneMatch(OpSeries::hasData)) {
            out = fromHistory(run.getId(), snap, baseStart, baseEnd, liveSteps);
        }
        if (out.stream().noneMatch(OpSeries::hasData)) {
            return List.of();
        }
        List<OpSeries> planned = withConfigPlans(out, run.getK6Config());
        if (windowStart != null || windowEnd != null) {
            double minFrom = (qStart.getEpochSecond() - baseStart.getEpochSecond()) / 60.0;
            double minTo = (qEnd.getEpochSecond() - baseStart.getEpochSecond()) / 60.0;
            return clipToWindow(planned, minFrom, minTo);
        }
        return planned;
    }

    static List<OpSeries> clipToWindow(List<OpSeries> ops, double minFrom, double minTo) {
        if (ops == null || ops.isEmpty()) {
            return List.of();
        }
        List<OpSeries> out = new ArrayList<>(ops.size());
        for (OpSeries s : ops) {
            List<Pt> actual = clipPoints(s.actual(), minFrom, minTo, false);
            List<Pt> pct = clipPoints(s.pct(), minFrom, minTo, false);
            List<Pt> err = clipPoints(s.err(), minFrom, minTo, false);
            List<Pt> plan = clipPoints(s.plan(), minFrom, minTo, true);
            double effWarm = (s.warmupMin() > minFrom + 1e-6 && s.warmupMin() < minTo - 1e-6) ? s.warmupMin() : 0;
            out.add(new OpSeries(s.op(), s.pctN(), s.slaMs(), s.maxErrPct(), actual, plan, pct, err, effWarm));
        }
        return out;
    }

    static List<Pt> clipPoints(List<Pt> pts, double minFrom, double minTo, boolean interpolate) {
        if (pts == null || pts.isEmpty() || minTo < minFrom) {
            return List.of();
        }
        double eps = 1e-6;
        List<Pt> out = new ArrayList<>();
        if (!interpolate) {
            for (Pt p : pts) {
                if (p != null && p.min() >= minFrom - eps && p.min() <= minTo + eps) {
                    out.add(p);
                }
            }
            return out;
        }
        for (int i = 0; i < pts.size(); i++) {
            Pt cur = pts.get(i);
            if (cur == null) continue;
            if (i > 0) {
                Pt prev = pts.get(i - 1);
                if (prev != null && prev.min() < minFrom - eps && cur.min() > minFrom - eps) {
                    double span = cur.min() - prev.min();
                    if (span > eps) {
                        double v = prev.v() + ((minFrom - prev.min()) / span) * (cur.v() - prev.v());
                        out.add(new Pt(minFrom, v));
                    }
                }
                if (prev != null && prev.min() < minTo + eps && cur.min() > minTo + eps) {
                    double span = cur.min() - prev.min();
                    if (span > eps) {
                        double v = prev.v() + ((minTo - prev.min()) / span) * (cur.v() - prev.v());
                        out.add(new Pt(minTo, v));
                    }
                    break;
                }
            }
            if (cur.min() >= minFrom - eps && cur.min() <= minTo + eps) {
                out.add(cur);
            }
        }
        return out;
    }

    /** План - по стадиям сценария из конфига k6 (ломаная); у исполнителей без плана по оп/с остаётся прежний. */
    private static List<OpSeries> withConfigPlans(List<OpSeries> series, com.fasterxml.jackson.databind.JsonNode cfg) {
        if (cfg == null) {
            return series;
        }
        List<OpSeries> out = new ArrayList<>();
        for (OpSeries s : series) {
            var poly = ru.k6lab.core.k6config.ScenarioPlan.polyline(cfg.path("scenarios").path(s.op()));
            if (poly.isEmpty()) {
                out.add(s);
                continue;
            }
            List<Pt> plan = new ArrayList<>();
            poly.forEach(pt -> plan.add(new Pt(pt.sec() / 60.0, pt.rate())));
            out.add(new OpSeries(s.op(), s.pctN(), s.slaMs(), s.maxErrPct(), s.actual(), plan, s.pct(), s.err(), s.warmupMin()));
        }
        return out;
    }

    // ------------------------------------------------------------------ Prometheus

    private List<OpSeries> fromPrometheus(long runId, boolean reanchored, RunSnapshot snap, SettingsService.Prometheus p,
                                          Instant baseStart, Instant baseEnd, Instant qStart, Instant qEnd,
                                          List<RunStep> liveSteps)
            throws IOException {
        PromQueries.Names n = names.names();
        long totalSec = Math.max(1, qEnd.getEpochSecond() - qStart.getEpochSecond());
        int push = settings.pushIntervalSec();
        // шаг - не больше MAX_POINTS точек; окно не меньше шага, чтобы соседние точки покрывали 100% времени теста без слепых зон
        int step = (int) Math.max(push, (long) Math.ceil(totalSec / (double) MAX_POINTS));
        long window = Math.max(Math.max(15L, 3L * push), step);
        boolean helper = snap.usesHelper();
        List<String> opNames = snap.operations().stream().filter(RunSnapshot.OpInfo::enabled).map(RunSnapshot.OpInfo::name).toList();
        Map<Integer, Map<String, List<PrometheusClient.Point>>> pct = new HashMap<>();
        for (int q : snap.operations().stream().filter(RunSnapshot.OpInfo::enabled).map(RunSnapshot.OpInfo::slaPercentile).distinct().toList()) {
            pct.put(q, prom.rangePercentilesByScenario(p, n, helper, q, runId, window, opNames, qStart, qEnd, step));
        }
        Map<String, List<PrometheusClient.Point>> rate = prom.rangeByScenario(p, PromQueries.ratePerSec(n, runId, window), qStart, qEnd, step);
        Map<String, List<PrometheusClient.Point>> errHelper = helper
                ? prom.rangeByScenario(p, PromQueries.errorPct(n, PromQueries.FailureSource.HELPER, runId, window), qStart, qEnd, step) : Map.of();
        Map<String, List<PrometheusClient.Point>> errHttp = Map.of();
        Map<String, List<PrometheusClient.Point>> errChecks = Map.of();
        if (!helper && snap.operations().stream().anyMatch(o -> o.enabled() && !"CHECKS".equals(o.failureSource()))) {
            errHttp = prom.rangeHttpErrorPctByScenario(p, n, runId, window, opNames, qStart, qEnd, step);
        }
        if (!helper && snap.operations().stream().anyMatch(o -> o.enabled() && "CHECKS".equals(o.failureSource()))) {
            errChecks = prom.rangeByScenario(p, PromQueries.errorPct(n, PromQueries.FailureSource.CHECKS, runId, window), qStart, qEnd, step);
        }
        long t0 = baseStart.getEpochSecond();
        List<OpSeries> out = new ArrayList<>();
        for (RunSnapshot.OpInfo o : snap.operations()) {
            if (!o.enabled()) {
                continue;
            }
            var errSrc = helper ? errHelper : "CHECKS".equals(o.failureSource()) ? errChecks : errHttp;
            // в первые секунды окно захватывает время до старта: интенсивность делим на реально прошедшее время
            List<Pt> actual = new ArrayList<>();
            for (PrometheusClient.Point pt : withWarmup(rate, o.name())) {
                double elapsed = pt.ts() - t0;
                if (elapsed <= 0 || !Double.isFinite(pt.value())) {
                    continue;
                }
                double effectiveElapsed = reanchored ? Math.min(window, elapsed + push) : elapsed;
                actual.add(new Pt(elapsed / 60.0, effectiveElapsed < window ? pt.value() * window / effectiveElapsed : pt.value()));
            }
            out.add(new OpSeries(o.name(), o.slaPercentile(), o.slaThresholdMs(), o.maxErrorPct(), actual,
                    planOf(snap, o, liveSteps, baseStart, baseEnd),
                    toPts(withWarmup(pct.getOrDefault(o.slaPercentile(), Map.of()), o.name()), t0),
                    toPts(withWarmup(errSrc, o.name()), t0), warmupMin(snap)));
        }
        return out;
    }

    /** Минуты от начала теста, когда заканчивается прогрев; 0 - прогрева не было. */
    static double warmupMin(RunSnapshot snap) {
        return snap == null || snap.warmup() == null ? 0 : snap.warmup().sec() / 60.0;
    }

    private static List<PrometheusClient.Point> withWarmup(Map<String, List<PrometheusClient.Point>> byScenario, String op) {
        List<PrometheusClient.Point> pts = byScenario.get(op);
        return pts == null ? List.of() : pts;
    }

    private static List<Pt> toPts(List<PrometheusClient.Point> src, long t0) {
        List<Pt> out = new ArrayList<>();
        if (src != null) {
            for (PrometheusClient.Point pt : src) {
                if (pt.ts() > t0 && Double.isFinite(pt.value())) {
                    out.add(new Pt((pt.ts() - t0) / 60.0, pt.value()));
                }
            }
        }
        return out;
    }

    /** План интенсивности: линейный разгон с нуля до цели и удержание (либо кусочно-постоянная линия по фактическим ступеням живого управления). */
    static List<Pt> planOf(RunSnapshot snap, RunSnapshot.OpInfo o) {
        return planOf(snap, o, null, null, null);
    }

    static List<Pt> planOf(RunSnapshot snap, RunSnapshot.OpInfo o, List<RunStep> liveSteps, Instant baseStart, Instant baseEnd) {
        if (liveSteps != null && !liveSteps.isEmpty() && baseStart != null) {
            List<Pt> livePlan = new ArrayList<>(liveSteps.size() * 2);
            for (int i = 0; i < liveSteps.size(); i++) {
                RunStep s = liveSteps.get(i);
                Instant sStart = s.getHoldStartAt() != null ? s.getHoldStartAt() : s.getRampStartAt();
                if (sStart == null) {
                    continue;
                }
                if (baseEnd != null && sStart.isAfter(baseEnd)) {
                    break;
                }
                Instant sEnd = s.getHoldEndAt();
                if (i + 1 < liveSteps.size()) {
                    RunStep next = liveSteps.get(i + 1);
                    Instant nextStart = next.getHoldStartAt() != null ? next.getHoldStartAt() : next.getRampStartAt();
                    if (nextStart != null && (sEnd == null || sEnd.isAfter(nextStart))) {
                        sEnd = nextStart;
                    }
                }
                if (baseEnd != null && (sEnd == null || sEnd.isAfter(baseEnd))) {
                    sEnd = baseEnd;
                }
                if (sEnd == null || sEnd.isBefore(sStart)) {
                    sEnd = sStart;
                }
                double target;
                if (s.getOpRates() != null && s.getOpRates().containsKey(o.name())) {
                    Double r = s.getOpRates().get(o.name());
                    target = (r != null && Double.isFinite(r)) ? Math.max(0.0, r) : 0.0;
                } else {
                    target = o.ratePerSec() * s.getLevelPct() / 100.0;
                }
                double min0 = Math.max(0.0, (sStart.toEpochMilli() - baseStart.toEpochMilli()) / 60_000.0);
                double min1 = Math.max(min0, (sEnd.toEpochMilli() - baseStart.toEpochMilli()) / 60_000.0);
                livePlan.add(new Pt(min0, target));
                livePlan.add(new Pt(min1, target));
            }
            if (!livePlan.isEmpty()) {
                return livePlan;
            }
        }
        if (snap == null || snap.steps() == null || snap.steps().isEmpty()) {
            return List.of();
        }
        List<Pt> plan = new ArrayList<>();
        double t = 0;
        plan.add(new Pt(0, 0));
        for (RunSnapshot.StepInfo s : snap.steps()) {
            double target = o.ratePerSec() * s.levelPct() / 100.0;
            if (s.no() == 1 && s.rampSec() > 0 && snap.warmup() != null) {
                // прогрев без своей интенсивности идёт на плане основной нагрузки
                double warm = o.warmRatePerSec() > 0 ? o.warmRatePerSec() : target;
                plan.set(0, new Pt(0, warm));
                t += s.rampSec();
                plan.add(new Pt(t / 60.0, warm));
                plan.add(new Pt(t / 60.0, target));
            } else if (s.rampSec() > 0) {
                t += s.rampSec();
                plan.add(new Pt(t / 60.0, target));
            } else {
                plan.add(new Pt(t / 60.0, target));
            }
            t += s.holdSec();
            plan.add(new Pt(t / 60.0, target));
        }
        return plan;
    }

    // ------------------------------------------------------------------ точки, накопленные во время теста

    private List<OpSeries> fromHistory(long runId, RunSnapshot snap, Instant start, Instant baseEnd, List<RunStep> liveSteps) {
        List<String> raw = broadcaster.metricsHistory(runId);
        if (raw.isEmpty()) {
            return List.of();
        }
        Map<String, List<Pt>> actual = new HashMap<>();
        Map<String, List<Pt>> pct = new HashMap<>();
        Map<String, List<Pt>> err = new HashMap<>();
        for (String json : raw) {
            try {
                JsonNode m = MAPPER.readTree(json);
                long ts = m.path("dataTs").asLong(m.path("ts").asLong(0));
                double min = (ts / 1000.0 - start.getEpochSecond()) / 60.0;
                if (min <= 0) {
                    continue;
                }
                for (JsonNode r : m.path("rows")) {
                    String op = r.path("op").asText();
                    if (r.hasNonNull("actual")) {
                        double val = r.path("actual").asDouble(Double.NaN);
                        if (Double.isFinite(val)) {
                            actual.computeIfAbsent(op, k -> new ArrayList<>()).add(new Pt(min, val));
                        }
                    }
                    if (r.hasNonNull("pct")) {
                        double val = r.path("pct").asDouble(Double.NaN);
                        if (Double.isFinite(val)) {
                            pct.computeIfAbsent(op, k -> new ArrayList<>()).add(new Pt(min, val));
                        }
                    }
                    if (r.hasNonNull("err")) {
                        double val = r.path("err").asDouble(Double.NaN);
                        if (Double.isFinite(val)) {
                            err.computeIfAbsent(op, k -> new ArrayList<>()).add(new Pt(min, val));
                        }
                    }
                }
            } catch (IOException e) {
                // битая точка в истории - пропускаем
            }
        }
        if (snap == null || snap.operations() == null) {
            return List.of();
        }
        List<OpSeries> out = new ArrayList<>();
        for (RunSnapshot.OpInfo o : snap.operations()) {
            if (o != null && o.enabled()) {
                out.add(new OpSeries(o.name(), o.slaPercentile(), o.slaThresholdMs(), o.maxErrorPct(),
                        actual.getOrDefault(o.name(), List.of()), planOf(snap, o, liveSteps, start, baseEnd),
                        pct.getOrDefault(o.name(), List.of()),
                        err.getOrDefault(o.name(), List.of()), warmupMin(snap)));
            }
        }
        return out;
    }
}
