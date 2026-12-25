package ru.k6lab.server.api;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import ru.k6lab.core.runstate.RunStatus;
import ru.k6lab.server.deploy.Deployment;
import ru.k6lab.server.deploy.DeploymentRepository;
import ru.k6lab.server.generator.Generator;
import ru.k6lab.server.generator.GeneratorView;
import ru.k6lab.server.generator.GeneratorViewService;
import ru.k6lab.server.run.Run;
import ru.k6lab.server.run.RunService;
import ru.k6lab.server.run.RunViewService;
import ru.k6lab.server.schedule.ScheduleGuardService;
import ru.k6lab.server.schedule.ScheduleGuardStore;
import ru.k6lab.server.schedule.ScheduleTimelineService;
import ru.k6lab.server.schedule.ScheduledRunService;
import ru.k6lab.server.schedule.ScheduledRunStore;
import ru.k6lab.server.script.ScriptService;
import ru.k6lab.server.script.StorageHealth;

import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Сводные данные главной панели для React SPA. */
@RestController
@RequestMapping("/api/v1/dashboard")
public class DashboardApiController {

    private final GeneratorViewService generatorViews;
    private final DeploymentRepository deployments;
    private final RunService runs;
    private final RunViewService runViews;
    private final ScriptService scripts;
    private final StorageHealth storageHealth;
    private final org.springframework.jdbc.core.JdbcTemplate jdbc;
    private ScheduledRunService schedule;
    private ScheduleTimelineService timeline;
    private ScheduleGuardService guards;

    @org.springframework.beans.factory.annotation.Autowired(required = false)
    void setScheduleDeps(ScheduledRunService schedule,
                         ScheduleTimelineService timeline,
                         ScheduleGuardService guards) {
        this.schedule = schedule;
        this.timeline = timeline;
        this.guards = guards;
    }

    public DashboardApiController(GeneratorViewService generatorViews,
                                  DeploymentRepository deployments,
                                  RunService runs,
                                  RunViewService runViews,
                                  ScriptService scripts,
                                  StorageHealth storageHealth) {
        this(generatorViews, deployments, runs, runViews, scripts, storageHealth, null);
    }

    @org.springframework.beans.factory.annotation.Autowired
    public DashboardApiController(GeneratorViewService generatorViews,
                                  DeploymentRepository deployments,
                                  RunService runs,
                                  RunViewService runViews,
                                  ScriptService scripts,
                                  StorageHealth storageHealth,
                                  org.springframework.jdbc.core.JdbcTemplate jdbc) {
        this.generatorViews = generatorViews;
        this.deployments = deployments;
        this.runs = runs;
        this.runViews = runViews;
        this.scripts = scripts;
        this.storageHealth = storageHealth;
        this.jdbc = jdbc;
    }

    @GetMapping
    public Map<String, Object> dashboard() {
        List<GeneratorView> all = generatorViews.all();
        List<GeneratorView> shown = all.stream()
                .sorted(Comparator.comparingInt(DashboardApiController::priority)
                        .thenComparing(v -> v.g().getName(), String.CASE_INSENSITIVE_ORDER))
                .limit(6)
                .toList();

        long online = all.stream()
                .filter(v -> v.g().getStatus() == Generator.Status.ONLINE && !v.g().isMaintenance())
                .count();
        long busy = all.stream().filter(v -> v.g().isBusy()).count();
        List<Map<String, Object>> problems = all.stream()
                .filter(v -> v.g().getStatus() == Generator.Status.ERROR || v.g().getStatus() == Generator.Status.OFFLINE)
                .map(DashboardApiController::toGenDto)
                .toList();
        List<Map<String, Object>> hot = all.stream()
                .filter(GeneratorView::cpuHot)
                .map(DashboardApiController::toGenDto)
                .toList();
        List<Map<String, Object>> drift = all.stream()
                .filter(GeneratorView::hasDrift)
                .map(DashboardApiController::toGenDto)
                .toList();

        List<Run> active = runs.activeAndQueuedRuns();
        List<RunViewService.RunView> activeViews = runViews.views(active);
        List<Map<String, Object>> runningDtos = new ArrayList<>(activeViews.size());
        Map<Long, List<Long>> activeRunIdsByGen = new HashMap<>();
        for (RunViewService.RunView rv : activeViews) {
            runningDtos.add(toRunViewDto(rv));
            if (rv.run().getStatus() != RunStatus.QUEUED) {
                for (RunViewService.GenView gv : rv.generators()) {
                    Long gid = gv.rg().getGeneratorId();
                    if (gid != null && !gv.rg().getStatus().isDone()) {
                        List<Long> rids = activeRunIdsByGen.computeIfAbsent(gid, k -> new ArrayList<>());
                        if (!rids.contains(rv.run().getId())) {
                            rids.add(rv.run().getId());
                        }
                    }
                }
            }
        }
        runningDtos.sort((a, b) -> Long.compare(((Number) b.get("id")).longValue(), ((Number) a.get("id")).longValue()));

        Map<String, Object> summary = new LinkedHashMap<>();
        summary.put("totalGenerators", all.size());
        summary.put("onlineGenerators", online);
        summary.put("busyGenerators", busy);
        summary.put("problemsCount", problems.size());
        summary.put("hotCount", hot.size());
        summary.put("driftCount", drift.size());
        java.util.Set<String> missingNames = new java.util.HashSet<>(storageHealth.scriptsWithoutFiles());
        summary.put("runsCount", runs.count());
        if (jdbc != null) {
            if (missingNames.isEmpty()) {
                Long scCnt = jdbc.queryForObject("select count(*) from script", Long.class);
                summary.put("scriptsCount", scCnt != null ? scCnt.intValue() : 0);
                summary.put("scriptsWithoutFiles", List.of());
            } else {
                List<Map<String, Object>> scriptNames = jdbc.query(
                        "select id, name from script order by name asc",
                        (rs, rowNum) -> Map.of("id", rs.getLong(1), "name", rs.getString(2)));
                summary.put("scriptsCount", scriptNames.size());
                summary.put("scriptsWithoutFiles", scriptNames.stream()
                        .filter(s -> missingNames.contains(String.valueOf(s.get("name"))))
                        .toList());
            }
        } else {
            List<ru.k6lab.server.script.Script> allScripts = scripts.list();
            summary.put("scriptsCount", allScripts.size());
            summary.put("scriptsWithoutFiles", allScripts.stream()
                    .filter(s -> missingNames.contains(s.getName()))
                    .map(s -> Map.of("id", s.getId(), "name", s.getName()))
                    .toList());
        }
        summary.put("storagePath", storageHealth.storagePath() != null ? storageHealth.storagePath() : "");

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("summary", summary);
        out.put("running", runningDtos);
        out.put("generators", shown.stream().map(v -> {
            Map<String, Object> gm = toGenDto(v);
            List<Long> rids = activeRunIdsByGen.get(v.g().getId());
            if (rids != null && !rids.isEmpty()) {
                gm.put("activeRunIds", rids);
                gm.put("activeRunId", rids.get(0));
            }
            return gm;
        }).toList());
        out.put("problems", problems);
        out.put("hot", hot);
        out.put("drift", drift);
        out.put("recentDeployments", deployments.findRecentSummaries(8).stream()
                .map(DashboardApiController::toDeploymentDto)
                .toList());
        List<Map<String, Object>> lastRunSummaries = jdbc != null
                ? queryLastRunSummaries(8)
                : runs.search(null, null, 8).stream().map(DashboardApiController::toRunSummaryDto).toList();
        out.put("lastRuns", lastRunSummaries);
        out.put("scheduleSummary", buildScheduleSummary(all, active, lastRunSummaries));
        return out;
    }

    private Map<String, Object> buildScheduleSummary(List<GeneratorView> allGens,
                                                     List<Run> activeRuns,
                                                     List<Map<String, Object>> lastRunSummaries) {
        Map<String, Object> m = new LinkedHashMap<>();
        boolean isPaused = schedule != null && schedule.paused();
        String pauseReason = schedule != null ? schedule.pauseReason() : null;
        String pausedBy = null;
        Instant pausedAt = null;
        if (isPaused && jdbc != null) {
            List<Instant> pausedTs = jdbc.query(
                    "select updated_at from setting where key = ?",
                    (rs, rn) -> {
                        java.sql.Timestamp ts = rs.getTimestamp(1);
                        return ts != null ? ts.toInstant() : null;
                    },
                    ScheduledRunService.PAUSED_KEY);
            if (!pausedTs.isEmpty()) {
                pausedAt = pausedTs.get(0);
            }
            List<String> byRows = jdbc.query(
                    "select username from audit_log where action = 'schedule.pause' order by id desc limit 1",
                    (rs, rn) -> rs.getString(1));
            if (!byRows.isEmpty()) {
                pausedBy = byRows.get(0);
            }
        }

        long runs24hCount = 0L;
        Instant cutoff24h = Instant.now().minusSeconds(24L * 3600L);
        if (jdbc != null) {
            Long cnt = jdbc.queryForObject(
                    "select count(*) from run where status in ('QUEUED', 'PREPARING', 'RUNNING', 'STOPPING') "
                            + "or (finished_at is not null and finished_at >= ?)",
                    Long.class,
                    java.sql.Timestamp.from(cutoff24h));
            runs24hCount = cnt != null ? cnt : 0L;
        } else {
            java.util.Set<Long> seen = new java.util.HashSet<>();
            for (Run r : activeRuns) {
                if (r.getId() != null) {
                    seen.add(r.getId());
                }
            }
            for (Map<String, Object> lr : lastRunSummaries) {
                Object idObj = lr.get("id");
                Object tsObj = lr.get("finishedAt") != null ? lr.get("finishedAt")
                        : (lr.get("startedAt") != null ? lr.get("startedAt") : lr.get("queuedAt"));
                if (idObj instanceof Number n && tsObj instanceof Instant inst && !inst.isBefore(cutoff24h)) {
                    seen.add(n.longValue());
                }
            }
            runs24hCount = seen.size();
        }

        List<ScheduledRunStore.Item> activeSched = schedule != null ? schedule.active() : List.of();
        List<ScheduledRunStore.Item> sortedUpcoming = activeSched.stream()
                .sorted(Comparator.comparing(ScheduledRunStore.Item::runAt))
                .limit(8)
                .toList();
        Map<Long, String> genNames = new HashMap<>(allGens.size());
        for (GeneratorView gv : allGens) {
            genNames.put(gv.g().getId(), gv.g().getName());
        }
        Map<Long, Integer> durByItem = (timeline != null && !sortedUpcoming.isEmpty())
                ? timeline.durationsForItems(sortedUpcoming)
                : Map.of();
        List<Map<String, Object>> nextSlots = new ArrayList<>(sortedUpcoming.size());
        for (ScheduledRunStore.Item it : sortedUpcoming) {
            Map<String, Object> sm = new LinkedHashMap<>();
            sm.put("id", it.id());
            sm.put("scriptId", it.scriptId());
            sm.put("scriptName", it.scriptName());
            sm.put("profileId", it.profileId());
            sm.put("profileName", it.profileName());
            sm.put("runAt", it.runAt());
            sm.put("createdBy", it.createdBy());
            sm.put("status", it.status().name());
            sm.put("pending", it.pending());
            Integer dur = durByItem != null ? durByItem.get(it.id()) : null;
            sm.put("durationSec", dur != null ? dur : (schedule != null ? schedule.durationSecOf(it) : null));
            sm.put("generatorIds", it.generatorIds());
            sm.put("generatorNames", it.generatorIds().stream()
                    .map(gid -> genNames.getOrDefault(gid, "#" + gid))
                    .toList());
            sm.put("generatorCount", it.generatorCount() != null
                    ? it.generatorCount()
                    : (!it.generatorIds().isEmpty() ? it.generatorIds().size() : 1));
            sm.put("shiftForward", it.shiftForward());
            nextSlots.add(sm);
        }

        List<Map<String, Object>> guardErrorDtos = new ArrayList<>();
        if (guards != null) {
            for (ScheduleGuardStore.Guard g : guards.list()) {
                if (g.enabled() && (g.lastStatus() == ScheduleGuardStore.LastStatus.PROM_ERROR
                        || g.lastStatus() == ScheduleGuardStore.LastStatus.SSH_ERROR)) {
                    Map<String, Object> gm = new LinkedHashMap<>();
                    gm.put("id", g.id());
                    gm.put("name", g.name());
                    gm.put("enabled", g.enabled());
                    gm.put("lastStatus", g.lastStatus().name());
                    gm.put("lastStatusTitle", g.lastStatus().title());
                    gm.put("lastGuardError", g.lastStatus().title());
                    gm.put("lastCheckedAt", g.lastCheckedAt());
                    guardErrorDtos.add(gm);
                }
            }
        }

        m.put("paused", isPaused);
        m.put("pauseReason", pauseReason);
        m.put("pausedBy", pausedBy);
        m.put("pausedAt", pausedAt);
        m.put("pendingCount", activeSched.size());
        m.put("runs24hCount", runs24hCount);
        m.put("nextSlots", nextSlots);
        m.put("guardErrors", guardErrorDtos);
        return m;
    }

    private List<Map<String, Object>> queryLastRunSummaries(int limit) {
        return jdbc.query("""
                select id, script_id, script_name, script_version_id, status, baseline, degraded, thresholds_failed,
                       conclusion, stop_reason, error, queued_at, started_at, finished_at, created_by,
                       request->>'loadProfileId' as prof_id,
                       request->>'loadProfileName' as prof_name,
                       request->>'scheduleId' as sched_id
                from run
                order by id desc
                limit ?
                """, (rs, rowNum) -> {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("id", rs.getLong("id"));
            long sid = rs.getLong("script_id");
            m.put("scriptId", rs.wasNull() ? null : sid);
            m.put("scriptName", rs.getString("script_name"));
            long svid = rs.getLong("script_version_id");
            m.put("scriptVersionId", rs.wasNull() ? null : svid);
            m.put("status", rs.getString("status"));
            m.put("baseline", rs.getBoolean("baseline"));
            m.put("degraded", rs.getBoolean("degraded"));
            m.put("thresholdsFailed", rs.getBoolean("thresholds_failed"));
            m.put("conclusion", rs.getString("conclusion"));
            m.put("stopReason", rs.getString("stop_reason"));
            m.put("error", rs.getString("error"));
            java.sql.Timestamp qa = rs.getTimestamp("queued_at");
            java.sql.Timestamp sa = rs.getTimestamp("started_at");
            java.sql.Timestamp fa = rs.getTimestamp("finished_at");
            m.put("queuedAt", qa != null ? qa.toInstant() : null);
            m.put("startedAt", sa != null ? sa.toInstant() : null);
            m.put("finishedAt", fa != null ? fa.toInstant() : null);
            m.put("createdBy", rs.getString("created_by"));
            m.put("loadProfileId", parseLongOrString(rs.getString("prof_id")));
            m.put("loadProfileName", rs.getString("prof_name"));
            m.put("scheduleId", parseLongOrString(rs.getString("sched_id")));
            return m;
        }, Math.max(1, limit));
    }

    private static Object parseLongOrString(String s) {
        if (s == null || s.isBlank()) {
            return null;
        }
        try {
            return Long.parseLong(s.strip());
        } catch (NumberFormatException e) {
            return s;
        }
    }

    private static int priority(GeneratorView v) {
        Generator.Status st = v.g().getStatus();
        if (st == Generator.Status.ERROR || st == Generator.Status.OFFLINE) {
            return 0;
        }
        return v.g().isBusy() ? 1 : 2;
    }

    public static Map<String, Object> toGenDto(GeneratorView v) {
        Generator g = v.g();
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", g.getId());
        m.put("name", g.getName());
        m.put("host", g.getHost());
        m.put("sshPort", g.getSshPort());
        m.put("status", g.getStatus().name());
        m.put("statusLabel", v.statusLabel());
        m.put("maintenance", g.isMaintenance());
        m.put("busy", g.isBusy());
        m.put("connected", v.connected());
        m.put("availableForRuns", g.isAvailableForRuns());
        m.put("cpu", v.cpu());
        m.put("memPct", v.memPct());
        m.put("netRx", v.netRx());
        m.put("netTx", v.netTx());
        m.put("load1", v.load1());
        m.put("diskFreeGb", v.diskFreeGb());
        m.put("sockets", v.sockets());
        m.put("cpuHot", v.cpuHot());
        m.put("clockOffsetMs", v.clockOffsetMs());
        m.put("clockWarn", v.clockWarn());
        m.put("clockBad", v.clockBad());
        m.put("agentVersion", g.getAgentVersion());
        m.put("k6Version", g.getK6Version());
        m.put("agentDrift", v.agentDrift());
        m.put("k6Drift", v.k6Drift());
        m.put("hasDrift", v.hasDrift());
        m.put("defaultAgent", v.defaultAgent());
        m.put("defaultK6", v.defaultK6());
        m.put("activeRuns", g.getActiveRuns());
        m.put("maxConcurrentRuns", g.getMaxConcurrentRuns());
        m.put("lastHeartbeatAt", g.getLastHeartbeatAt());
        return m;
    }

    public static Map<String, Object> toRunViewDto(RunViewService.RunView rv) {
        Run r = rv.run();
        Map<String, Object> m = toRunSummaryDto(r);
        m.put("currentStep", rv.currentStep());
        m.put("totalSteps", rv.steps().size());
        m.put("currentPhase", rv.currentPhase());
        m.put("elapsedSec", rv.elapsedSec());
        m.put("totalSec", rv.totalSec());
        m.put("progressPct", rv.progressPct());
        m.put("canStop", rv.canStop());
        m.put("canControl", rv.canControl());
        m.put("live", rv.live());
        m.put("initializing", rv.initializing());
        m.put("initElapsedSec", rv.initElapsedSec());
        m.put("maxCpu", rv.maxCpu());
        m.put("offlineCount", rv.offlineCount());
        m.put("hotCount", rv.hotCount());
        m.put("generatorsCount", rv.generators().size());
        List<String> genNamesList = rv.generators().stream()
                .map(gv -> gv.rg().getGeneratorName())
                .filter(n -> n != null && !n.isBlank())
                .distinct()
                .toList();
        m.put("generatorNames", genNamesList);
        m.put("genNames", String.join(", ", genNamesList));
        return m;
    }

    public static Map<String, Object> toRunSummaryDto(Run r) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", r.getId());
        m.put("scriptId", r.getScriptId());
        m.put("scriptName", r.getScriptName());
        m.put("scriptVersionId", r.getScriptVersionId());
        m.put("status", r.getStatus().name());
        m.put("baseline", r.isBaseline());
        m.put("degraded", r.isDegraded());
        m.put("thresholdsFailed", r.isThresholdsFailed());
        m.put("conclusion", r.getConclusion());
        m.put("stopReason", r.getStopReason());
        m.put("error", r.getError());
        m.put("queuedAt", r.getQueuedAt());
        m.put("startedAt", r.getStartedAt());
        m.put("finishedAt", r.getFinishedAt());
        m.put("createdBy", r.getCreatedBy());
        Object profName = r.getRequest() != null ? r.getRequest().get("loadProfileName") : null;
        Object profId = r.getRequest() != null ? r.getRequest().get("loadProfileId") : null;
        Object schedId = r.getRequest() != null ? r.getRequest().get("scheduleId") : null;
        m.put("loadProfileId", profId);
        m.put("loadProfileName", profName);
        m.put("scheduleId", schedId);
        return m;
    }

    public static Map<String, Object> toDeploymentDto(Deployment d) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", d.getId());
        m.put("generatorId", d.getGeneratorId());
        m.put("targetHost", d.getTargetHost());
        m.put("operation", d.getOperation().name());
        m.put("status", d.getStatus().name());
        m.put("error", d.getError());
        m.put("startedBy", d.getStartedBy());
        m.put("startedAt", d.getStartedAt());
        m.put("finishedAt", d.getFinishedAt());
        return m;
    }
}
