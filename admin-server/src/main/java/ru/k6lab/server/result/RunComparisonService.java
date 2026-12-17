package ru.k6lab.server.result;

import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.data.domain.PageRequest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import ru.k6lab.core.runstate.RunStatus;
import ru.k6lab.server.run.Run;
import ru.k6lab.server.run.RunRepository;
import ru.k6lab.server.run.RunService;
import ru.k6lab.server.run.RunSnapshot;

import java.sql.Timestamp;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Аналитический сервис сравнения запусков (Baseline vs Candidate) и исторических трендов производительности скрипта.
 * Использует сохранённые срезы {@code run_result} пакетным SQL-запросом без N+1 обращений к БД и Prometheus.
 */
@Service
public class RunComparisonService {

    public static final String BASE_LOAD_LABEL = "Базовая нагрузка";

    private final RunRepository runRepo;
    private final RunService runService;
    private final StepResultService stepResults;
    private final JdbcTemplate jdbc;

    public RunComparisonService(RunRepository runRepo, RunService runService, StepResultService stepResults) {
        this(runRepo, runService, stepResults, null);
    }

    @Autowired
    public RunComparisonService(RunRepository runRepo, RunService runService, StepResultService stepResults,
                                JdbcTemplate jdbc) {
        this.runRepo = runRepo;
        this.runService = runService;
        this.stepResults = stepResults;
        this.jdbc = jdbc;
    }

    private record TrendRunRow(long id, Instant startedAt, Instant queuedAt, String status,
                               String conclusion, boolean baseline, String profileName, Integer versionNumber) {
    }

    /** Сравнение выбранных прогонов (до 10 за раз) в порядке переданных {@code ids}. */
    public List<Map<String, Object>> compare(List<Long> ids) {
        if (ids == null || ids.isEmpty()) {
            return List.of();
        }
        List<Long> orderedUnique = ids.stream()
                .filter(id -> id != null && id > 0)
                .distinct()
                .limit(10)
                .toList();
        if (orderedUnique.isEmpty()) {
            return List.of();
        }

        Map<Long, Run> runById = new LinkedHashMap<>();
        for (Run r : runRepo.findAllById(orderedUnique)) {
            runById.put(r.getId(), r);
        }
        Map<Long, ResultData> resultById = new LinkedHashMap<>(stepResults.loadMany(runById.keySet()));
        Map<Long, Integer> genCountByRun = new LinkedHashMap<>();
        runService.generatorsByRunIds(runById.keySet()).forEach((rid, list) -> genCountByRun.put(rid, list.size()));

        List<Map<String, Object>> out = new ArrayList<>(orderedUnique.size());
        for (Long id : orderedUnique) {
            Run r = runById.get(id);
            if (r == null) {
                continue;
            }
            ResultData data = resultById.get(id);
            if (data == null && r.getStatus().isTerminal()) {
                try {
                    data = stepResults.getOrCompute(id);
                } catch (RuntimeException ignored) {
                }
            }
            out.add(toCompareRunDto(r, data, genCountByRun.get(id)));
        }
        return out;
    }

    /** Исторические тренды завершённых запусков скрипта с фильтрацией по профилю нагрузки. */
    public Map<String, Object> trends(Long scriptId, String profileName, int limit) {
        int safeLimit = Math.max(2, Math.min(100, limit));
        if (jdbc == null) {
            return trendsLegacy(scriptId, profileName, safeLimit);
        }

        Set<String> profileNames = new LinkedHashSet<>();
        boolean[] hasBaseRuns = {false};
        jdbc.query("""
                select nullif(btrim(request ->> 'loadProfileName'), '') as prof_name,
                       max(id) as last_id
                from run
                where script_id = ?
                  and status in ('FINISHED', 'FAILED', 'ABORTED')
                group by nullif(btrim(request ->> 'loadProfileName'), '')
                order by last_id desc
                """, rs -> {
            String pName = rs.getString("prof_name");
            if (pName == null) {
                hasBaseRuns[0] = true;
            } else {
                profileNames.add(pName);
            }
        }, scriptId);

        List<String> profiles = new ArrayList<>();
        if (hasBaseRuns[0]) {
            profiles.add(BASE_LOAD_LABEL);
        }
        profiles.addAll(profileNames);

        String filter = profileName == null ? "" : profileName.trim();
        StringBuilder sql = new StringBuilder("""
                select id,
                       started_at,
                       queued_at,
                       status,
                       conclusion,
                       baseline,
                       nullif(btrim(request ->> 'loadProfileName'), '') as profile_name,
                       snapshot -> 'script' ->> 'versionNumber' as version_number
                from run
                where script_id = ?
                  and status in ('FINISHED', 'FAILED', 'ABORTED')
                """);
        List<Object> sqlArgs = new ArrayList<>(3);
        sqlArgs.add(scriptId);
        if (!filter.isEmpty()) {
            if (BASE_LOAD_LABEL.equalsIgnoreCase(filter) || "__base__".equalsIgnoreCase(filter)) {
                sql.append(" and nullif(btrim(request ->> 'loadProfileName'), '') is null");
            } else {
                sql.append(" and lower(btrim(request ->> 'loadProfileName')) = lower(?)");
                sqlArgs.add(filter);
            }
        }
        sql.append(" order by id desc limit ?");
        sqlArgs.add(safeLimit);

        List<TrendRunRow> rows = jdbc.query(sql.toString(), (rs, rowNum) -> {
            Timestamp sa = rs.getTimestamp("started_at");
            Timestamp qa = rs.getTimestamp("queued_at");
            return new TrendRunRow(
                    rs.getLong("id"),
                    sa != null ? sa.toInstant() : null,
                    qa != null ? qa.toInstant() : null,
                    rs.getString("status"),
                    rs.getString("conclusion"),
                    rs.getBoolean("baseline"),
                    rs.getString("profile_name"),
                    parseVersionNumber(rs.getString("version_number"))
            );
        }, sqlArgs.toArray());
        rows.sort(Comparator.comparingLong(TrendRunRow::id));

        Map<Long, ResultData> resultById = stepResults.loadMany(rows.stream().map(TrendRunRow::id).toList());

        List<Map<String, Object>> points = new ArrayList<>(rows.size());
        for (TrendRunRow r : rows) {
            ResultData data = resultById.get(r.id());
            SummaryMetrics sm = summarize(data);

            Map<String, Object> pt = new LinkedHashMap<>();
            pt.put("runId", r.id());
            pt.put("startedAt", r.startedAt() != null ? r.startedAt().toString()
                    : (r.queuedAt() != null ? r.queuedAt().toString() : null));
            pt.put("versionNumber", r.versionNumber());
            pt.put("profileName", r.profileName() != null ? r.profileName() : BASE_LOAD_LABEL);
            pt.put("status", r.status());
            pt.put("conclusion", r.conclusion());
            pt.put("baseline", r.baseline());
            pt.put("maxOkRps", sm.maxOkRps());
            pt.put("avgRps", sm.avgRps());
            pt.put("p95Ms", sm.p95Ms());
            pt.put("p99Ms", sm.p99Ms());
            pt.put("errorPct", sm.errorPct());
            points.add(pt);
        }

        Map<String, Object> resp = new LinkedHashMap<>();
        resp.put("profiles", profiles);
        resp.put("points", points);
        return resp;
    }

    private static Integer parseVersionNumber(String raw) {
        if (raw == null || raw.isBlank()) {
            return null;
        }
        try {
            return Integer.parseInt(raw.strip());
        } catch (NumberFormatException e) {
            return null;
        }
    }

    private Map<String, Object> trendsLegacy(Long scriptId, String profileName, int safeLimit) {
        List<Run> candidates = runRepo.findByScriptIdAndStatusInOrderByIdDesc(
                scriptId,
                List.of(RunStatus.FINISHED, RunStatus.FAILED, RunStatus.ABORTED),
                PageRequest.of(0, Math.min(250, safeLimit * 4))
        );

        Set<String> profileNames = new LinkedHashSet<>();
        boolean hasBaseRuns = false;
        for (Run r : candidates) {
            String pName = extractProfileName(r);
            if (pName == null) {
                hasBaseRuns = true;
            } else {
                profileNames.add(pName);
            }
        }
        List<String> profiles = new ArrayList<>();
        if (hasBaseRuns) {
            profiles.add(BASE_LOAD_LABEL);
        }
        profiles.addAll(profileNames);

        String filter = profileName == null ? "" : profileName.trim();
        List<Run> filtered = candidates.stream()
                .filter(r -> matchesProfileFilter(r, filter))
                .limit(safeLimit)
                .sorted(Comparator.comparing(Run::getId))
                .toList();

        Map<Long, ResultData> resultById = stepResults.loadMany(filtered.stream().map(Run::getId).toList());

        List<Map<String, Object>> points = new ArrayList<>(filtered.size());
        for (Run r : filtered) {
            ResultData data = resultById.get(r.getId());
            SummaryMetrics sm = summarize(data);

            Map<String, Object> pt = new LinkedHashMap<>();
            pt.put("runId", r.getId());
            pt.put("startedAt", r.getStartedAt() != null ? r.getStartedAt().toString()
                    : (r.getQueuedAt() != null ? r.getQueuedAt().toString() : null));
            pt.put("versionNumber", extractVersionNumber(r));
            String pName = extractProfileName(r);
            pt.put("profileName", pName != null ? pName : BASE_LOAD_LABEL);
            pt.put("status", r.getStatus().name());
            pt.put("conclusion", r.getConclusion());
            pt.put("baseline", r.isBaseline());
            pt.put("maxOkRps", sm.maxOkRps());
            pt.put("avgRps", sm.avgRps());
            pt.put("p95Ms", sm.p95Ms());
            pt.put("p99Ms", sm.p99Ms());
            pt.put("errorPct", sm.errorPct());
            points.add(pt);
        }

        Map<String, Object> resp = new LinkedHashMap<>();
        resp.put("profiles", profiles);
        resp.put("points", points);
        return resp;
    }

    private Map<String, Object> toCompareRunDto(Run r, ResultData data, Integer dbGenCount) {
        RunSnapshot snap = safeSnapshot(r);
        SummaryMetrics sm = summarize(data);

        Integer versionNumber = snap != null && snap.script() != null ? snap.script().versionNumber() : null;
        int genCount = dbGenCount != null && dbGenCount > 0
                ? dbGenCount
                : (snap != null && snap.generators() != null ? snap.generators().size() : 1);

        Long durationSec = null;
        Instant start = r.getPlannedStartAt() != null ? r.getPlannedStartAt() : r.getStartedAt();
        if (start != null && r.getFinishedAt() != null && !r.getFinishedAt().isBefore(start)) {
            durationSec = Duration.between(start, r.getFinishedAt()).getSeconds();
        }

        List<Map<String, Object>> opDtos = buildCompareOps(data, sm.representativeStep());
        List<Map<String, Object>> stepDtos = buildCompareSteps(data);

        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", r.getId());
        m.put("scriptId", r.getScriptId());
        m.put("scriptName", r.getScriptName());
        m.put("versionNumber", versionNumber);
        String pName = extractProfileName(r);
        m.put("profileName", pName != null ? pName : BASE_LOAD_LABEL);
        m.put("status", r.getStatus().name());
        m.put("conclusion", r.getConclusion());
        m.put("baseline", r.isBaseline());
        m.put("startedAt", r.getStartedAt() != null ? r.getStartedAt().toString()
                : (r.getQueuedAt() != null ? r.getQueuedAt().toString() : null));
        m.put("durationSec", durationSec);
        m.put("generatorCount", genCount);
        m.put("maxOkRps", sm.maxOkRps());
        m.put("avgRps", sm.avgRps());
        m.put("peakRps", sm.peakRps());
        m.put("p50Ms", sm.p50Ms());
        m.put("p90Ms", sm.p90Ms());
        m.put("p95Ms", sm.p95Ms());
        m.put("p99Ms", sm.p99Ms());
        m.put("errorPct", sm.errorPct());
        m.put("dropped", sm.dropped());
        m.put("operations", opDtos);
        m.put("steps", stepDtos);
        return m;
    }

    record SummaryMetrics(Double maxOkRps, Double avgRps, Double peakRps,
                          Double p50Ms, Double p90Ms, Double p95Ms, Double p99Ms,
                          Double errorPct, Double dropped,
                          ResultData.StepRow representativeStep) {
    }

    /**
     * Вычисляет сводные KPI прогона из {@link ResultData} без математически некорректного усреднения перцентилей:
     * перцентили берутся из репрезентативной ступени (подтверждённый максимум, либо первая ступень деградации,
     * либо единственная выполненная ступень), где они рассчитаны честным {@code histogram_quantile} по native histograms.
     */
    static SummaryMetrics summarize(ResultData data) {
        if (data == null || data.steps() == null || data.steps().isEmpty()) {
            return new SummaryMetrics(null, null, null, null, null, null, null, null, null, null);
        }
        List<ResultData.StepRow> executed = data.steps().stream()
                .filter(s -> !"NOT_RUN".equals(s.status()))
                .toList();
        if (executed.isEmpty()) {
            return new SummaryMetrics(null, null, null, null, null, null, null, null, null, null);
        }

        Double maxOkRps = null;
        ResultData.StepRow repStep;
        if (data.isStepTest()) {
            ResultData.MaxSummary mc = data.maxCapacity();
            if (mc != null && mc.confirmedStep() != null) {
                maxOkRps = mc.confirmedActualRps() != null ? mc.confirmedActualRps() : mc.confirmedTargetRps();
                repStep = mc.confirmedStep();
            } else if (mc != null && mc.firstFailedStep() != null) {
                repStep = mc.firstFailedStep();
            } else {
                repStep = executed.get(executed.size() - 1);
            }
        } else {
            repStep = executed.get(0);
            if ("SUCCESS".equals(repStep.status())) {
                maxOkRps = repStep.totalActualRate() != null ? repStep.totalActualRate() : repStep.totalTargetRate();
            }
        }

        double weightedRpsSum = 0.0;
        double weightSecSum = 0.0;
        Double peakRps = null;
        Double maxErr = null;
        double totalDropped = 0.0;
        boolean anyDropped = false;

        for (ResultData.StepRow s : executed) {
            Double stepRps = s.totalActualRate();
            long stepDur = stepDurationSec(s);
            if (stepRps != null && Double.isFinite(stepRps)) {
                weightedRpsSum += stepRps * stepDur;
                weightSecSum += stepDur;
                if (peakRps == null || stepRps > peakRps) {
                    peakRps = stepRps;
                }
            }
            Double sErr = s.maxErrorPct();
            if (sErr != null && Double.isFinite(sErr) && (maxErr == null || sErr > maxErr)) {
                maxErr = sErr;
            }
            if (s.ops() != null) {
                for (ResultData.OpRow op : s.ops()) {
                    if (op.dropped() != null && Double.isFinite(op.dropped())) {
                        totalDropped += op.dropped();
                        anyDropped = true;
                    }
                }
            }
        }
        if (!anyDropped && data.generators() != null) {
            for (var g : data.generators()) {
                if (g.dropped() != null && Double.isFinite(g.dropped())) {
                    totalDropped += g.dropped();
                    anyDropped = true;
                }
            }
        }

        Double avgRps = weightSecSum > 0 ? weightedRpsSum / weightSecSum : null;
        Double p50 = maxOpMetric(repStep, ResultData.OpRow::p50);
        Double p90 = maxOpMetric(repStep, ResultData.OpRow::p90);
        Double p95 = maxOpMetric(repStep, ResultData.OpRow::p95);
        Double p99 = maxOpMetric(repStep, ResultData.OpRow::p99);
        Double repErr = (data.isStepTest() && repStep != null) ? repStep.maxErrorPct() : maxErr;

        return new SummaryMetrics(maxOkRps, avgRps, peakRps, p50, p90, p95, p99, repErr, anyDropped ? totalDropped : null, repStep);
    }

    private static List<Map<String, Object>> buildCompareOps(ResultData data, ResultData.StepRow repStep) {
        if (data == null || data.steps() == null || repStep == null || repStep.ops() == null) {
            return List.of();
        }
        List<ResultData.StepRow> executed = data.steps().stream()
                .filter(s -> !"NOT_RUN".equals(s.status()))
                .toList();

        // Считаем средневзвешенный по времени RPS для каждой операции по всем выполненным ступеням,
        // а перцентили берём на репрезентативной ступени.
        Map<String, double[]> weightedByOp = new LinkedHashMap<>();
        Map<String, Boolean> allStepsOkByOp = new LinkedHashMap<>();
        for (ResultData.StepRow st : executed) {
            long dur = stepDurationSec(st);
            if (st.ops() == null) {
                continue;
            }
            for (ResultData.OpRow o : st.ops()) {
                if (o.actualRate() != null && Double.isFinite(o.actualRate())) {
                    double[] acc = weightedByOp.computeIfAbsent(o.operation(), k -> new double[2]);
                    acc[0] += o.actualRate() * dur;
                    acc[1] += dur;
                }
                allStepsOkByOp.merge(o.operation(), o.ok() && !o.dataMissing(), Boolean::logicalAnd);
            }
        }

        List<Map<String, Object>> out = new ArrayList<>(repStep.ops().size());
        for (ResultData.OpRow o : repStep.ops()) {
            double[] acc = weightedByOp.get(o.operation());
            Double avgRps = acc != null && acc[1] > 0 ? acc[0] / acc[1] : o.actualRate();
            Map<String, Object> om = new LinkedHashMap<>();
            om.put("name", o.operation());
            om.put("avgRps", finiteOrNull(avgRps));
            om.put("p50Ms", finiteOrNull(o.p50()));
            om.put("p90Ms", finiteOrNull(o.p90()));
            om.put("p95Ms", finiteOrNull(o.p95()));
            om.put("p99Ms", finiteOrNull(o.p99()));
            om.put("slaThresholdMs", o.slaMs());
            om.put("slaPercentile", o.slaPercentile());
            om.put("errorPct", finiteOrNull(o.errorPct()));
            Boolean slaOk = o.dataMissing() ? null
                    : (data.isStepTest() ? o.ok() : allStepsOkByOp.getOrDefault(o.operation(), o.ok()));
            om.put("slaOk", slaOk);
            out.add(om);
        }
        return out;
    }

    private static List<Map<String, Object>> buildCompareSteps(ResultData data) {
        if (data == null || data.steps() == null) {
            return List.of();
        }
        List<Map<String, Object>> out = new ArrayList<>(data.steps().size());
        for (ResultData.StepRow s : data.steps()) {
            Map<String, Object> sm = new LinkedHashMap<>();
            sm.put("stepNo", s.stepNo());
            sm.put("label", s.label());
            sm.put("levelPct", s.levelPct());
            sm.put("status", s.status());
            sm.put("targetRps", s.totalTargetRate());
            sm.put("actualRps", finiteOrNull(s.totalActualRate()));
            sm.put("worstP95Ms", maxOpMetric(s, ResultData.OpRow::p95));
            sm.put("errorPct", finiteOrNull(s.maxErrorPct()));
            out.add(sm);
        }
        return out;
    }

    private static Double maxOpMetric(ResultData.StepRow step, java.util.function.Function<ResultData.OpRow, Double> getter) {
        if (step == null || step.ops() == null) {
            return null;
        }
        Double best = null;
        for (ResultData.OpRow o : step.ops()) {
            Double v = getter.apply(o);
            if (v != null && Double.isFinite(v) && (best == null || v > best)) {
                best = v;
            }
        }
        return best;
    }

    private static long stepDurationSec(ResultData.StepRow s) {
        if (s.windowStart() != null && s.windowEnd() != null && s.windowEnd().isAfter(s.windowStart())) {
            return Math.max(1L, Duration.between(s.windowStart(), s.windowEnd()).getSeconds());
        }
        if (s.holdStart() != null && s.holdEnd() != null && s.holdEnd().isAfter(s.holdStart())) {
            return Math.max(1L, Duration.between(s.holdStart(), s.holdEnd()).getSeconds());
        }
        return 60L;
    }

    private static Double finiteOrNull(Double v) {
        return v != null && Double.isFinite(v) ? v : null;
    }

    private Integer extractVersionNumber(Run r) {
        if (r == null) {
            return null;
        }
        Map<String, Object> rawSnap = r.getSnapshot();
        if (rawSnap != null && !rawSnap.isEmpty()) {
            Object scObj = rawSnap.get("script");
            if (scObj instanceof Map<?, ?> scMap) {
                Object vn = scMap.get("versionNumber");
                if (vn instanceof Number n) {
                    return n.intValue();
                }
                if (vn != null) {
                    try {
                        return Integer.parseInt(String.valueOf(vn).strip());
                    } catch (NumberFormatException ignored) {
                    }
                }
            }
            return null;
        }
        RunSnapshot snap = safeSnapshot(r);
        return snap != null && snap.script() != null ? snap.script().versionNumber() : null;
    }

    private RunSnapshot safeSnapshot(Run r) {
        try {
            return runService.snapshot(r);
        } catch (RuntimeException e) {
            return null;
        }
    }

    private static String extractProfileName(Run r) {
        if (r.getRequest() == null) {
            return null;
        }
        Object raw = r.getRequest().get("loadProfileName");
        if (raw == null) {
            return null;
        }
        String s = String.valueOf(raw).trim();
        return s.isEmpty() ? null : s;
    }

    private static boolean matchesProfileFilter(Run r, String filter) {
        if (filter == null || filter.isEmpty()) {
            return true;
        }
        String pName = extractProfileName(r);
        if (BASE_LOAD_LABEL.equalsIgnoreCase(filter) || "__base__".equalsIgnoreCase(filter)) {
            return pName == null;
        }
        return filter.equalsIgnoreCase(pName != null ? pName : "");
    }
}
