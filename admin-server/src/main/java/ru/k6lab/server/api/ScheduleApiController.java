package ru.k6lab.server.api;

import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.multipart.MultipartFile;
import ru.k6lab.server.generator.Generator;
import ru.k6lab.server.generator.GeneratorRepository;
import ru.k6lab.server.load.LoadProfileStore;
import ru.k6lab.server.load.LoadService;
import ru.k6lab.server.load.ProfileImportService;
import ru.k6lab.server.load.RunPlan;
import ru.k6lab.server.load.RunPlanner;
import ru.k6lab.server.run.RunService;
import ru.k6lab.server.run.RunViewService;
import ru.k6lab.server.schedule.ScheduleGuardService;
import ru.k6lab.server.schedule.ScheduleGuardStore;
import ru.k6lab.server.schedule.ScheduleImportService;
import ru.k6lab.server.schedule.ScheduleTimelineService;
import ru.k6lab.server.schedule.ScheduledRunService;
import ru.k6lab.server.schedule.ScheduledRunStore;
import ru.k6lab.server.script.Script;
import ru.k6lab.server.script.ScriptService;
import ru.k6lab.server.script.ScriptVersion;
import ru.k6lab.server.ssh.SshCredentialService;

import java.io.IOException;
import java.security.Principal;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/** REST API планировщика очереди тестов и автопроверок метрик Prometheus/SSH. */
@RestController
@RequestMapping("/api/v1/schedule")
public class ScheduleApiController {

    private final ScheduledRunService schedule;
    private final ScheduleTimelineService timeline;
    private final ScheduleImportService scheduleImport;
    private final ProfileImportService profileImport;
    private final ScheduleGuardService guards;
    private final ScriptService scripts;
    private final LoadProfileStore profiles;
    private final LoadService load;
    private final RunPlanner planner;
    private final GeneratorRepository generators;
    private final SshCredentialService sshCreds;
    private final RunService runService;
    private final RunViewService runViews;

    private record CachedProfileMeta(long profileUpdatedMs, long versionId, int durationSec,
                                     Integer generatorCount, boolean valid, int opsCount) {
    }

    private record CachedBaseMeta(long scriptUpdatedMs, long versionId, boolean baseOk, int baseDurSec) {
    }

    private record ProfileHeader(long id, long scriptId, String name, String folder, long updatedMs) {
    }

    private static final Comparator<ProfileHeader> PROFILE_HEADER_ORDER = (a, b) -> {
        String fa = a.folder();
        String fb = b.folder();
        if (fa.isEmpty() != fb.isEmpty()) {
            return fa.isEmpty() ? -1 : 1;
        }
        int fc = ru.k6lab.core.util.NaturalSort.compare(fa, fb);
        if (fc != 0) {
            return fc;
        }
        return ru.k6lab.core.util.NaturalSort.compare(a.name(), b.name());
    };

    private final ConcurrentHashMap<Long, CachedProfileMeta> profileMetaCache = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<Long, CachedBaseMeta> baseMetaCache = new ConcurrentHashMap<>();
    private org.springframework.jdbc.core.JdbcTemplate jdbc;

    @Autowired(required = false)
    void setJdbcTemplate(org.springframework.jdbc.core.JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public ScheduleApiController(ScheduledRunService schedule, ScheduleTimelineService timeline,
                                 ScheduleImportService scheduleImport, ProfileImportService profileImport,
                                 ScheduleGuardService guards, ScriptService scripts,
                                 LoadProfileStore profiles, LoadService load, RunPlanner planner,
                                 GeneratorRepository generators, SshCredentialService sshCreds,
                                 RunService runService) {
        this(schedule, timeline, scheduleImport, profileImport, guards, scripts, profiles, load, planner,
                generators, sshCreds, runService, null);
    }

    @Autowired
    public ScheduleApiController(ScheduledRunService schedule, ScheduleTimelineService timeline,
                                 ScheduleImportService scheduleImport, ProfileImportService profileImport,
                                 ScheduleGuardService guards, ScriptService scripts,
                                 LoadProfileStore profiles, LoadService load, RunPlanner planner,
                                 GeneratorRepository generators, SshCredentialService sshCreds,
                                 RunService runService, RunViewService runViews) {
        this.schedule = schedule;
        this.timeline = timeline;
        this.scheduleImport = scheduleImport;
        this.profileImport = profileImport;
        this.guards = guards;
        this.scripts = scripts;
        this.profiles = profiles;
        this.load = load;
        this.planner = planner;
        this.generators = generators;
        this.sshCreds = sshCreds;
        this.runService = runService;
        this.runViews = runViews;
    }

    public record IdsReq(List<Long> ids, String position) {
    }

    public record MoveReq(String position) {
    }

    public record ShiftReq(boolean shiftForward) {
    }

    public record BatchItemReq(Long scriptId, Long profileId, Integer repeatCount, Double intensityScalePct) {
    }

    public record BatchScheduleReq(List<BatchItemReq> items, String mode, String firstRunAt,
                                   List<Long> generatorIds, Integer count, Integer gapMinutes,
                                   Double intensityScalePct, Map<String, String> env, Boolean shiftForward) {
    }

    public record GuardReq(Long id, String name, Boolean enabled, String promql, String cmp,
                           Double threshold, String unit, String runWhen, String sshHost,
                           Integer sshPort, Long sshCredentialId, Boolean useSudo,
                           String script, Integer timeoutSec, Integer cooldownSec, Boolean blockOnFail,
                           Long promSourceId) {
    }

    public record TestPromqlReq(String promql, String cmp, Object threshold, String unit,
                                Long sourceId, Long promSourceId) {
    }

    public record TestSshReq(String sshHost, Integer sshPort, Long sshCredentialId,
                             Boolean useSudo, String script, Integer timeoutSec) {
    }

    @GetMapping
    public Map<String, Object> index(Authentication auth) {
        boolean isAdmin = auth != null && auth.getAuthorities().stream()
                .anyMatch(a -> "ROLE_ADMIN".equals(a.getAuthority()));
        List<Generator> allGens = generators.findAll().stream().sorted(Comparator.comparing(Generator::getName)).toList();
        Map<Long, String> genNames = new HashMap<>();
        allGens.forEach(g -> genNames.put(g.getId(), g.getName()));

        List<ScheduledRunStore.Item> recent = schedule.recent();
        Map<Long, Integer> durationsByItem = timeline.durationsForItems(recent);
        List<Map<String, Object>> items = recent.stream().map(it -> {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("id", it.id());
            m.put("scriptId", it.scriptId());
            m.put("scriptName", it.scriptName());
            m.put("profileId", it.profileId());
            m.put("profileName", it.profileName());
            m.put("runAt", it.runAt());
            m.put("createdAt", it.createdAt());
            m.put("createdBy", it.createdBy());
            m.put("generatorIds", it.generatorIds());
            m.put("generatorNames", it.generatorIds().stream().map(gid -> genNames.getOrDefault(gid, "#" + gid)).toList());
            m.put("generatorCount", it.generatorCount());
            m.put("env", it.env());
            m.put("intensity", it.intensity());
            m.put("liveControl", it.liveControl());
            m.put("k6Flags", it.k6Flags());
            m.put("status", it.status().name());
            m.put("pending", it.pending());
            m.put("runId", it.runId());
            m.put("error", it.error());
            m.put("finishedAt", it.finishedAt());
            m.put("shiftForward", it.shiftForward());
            Integer cachedDur = durationsByItem != null ? durationsByItem.get(it.id()) : null;
            m.put("durationSec", cachedDur != null ? cachedDur : schedule.durationSecOf(it));
            return m;
        }).toList();

        List<Script> allScripts = scripts.list();
        List<Long> allScriptIds = allScripts.stream().map(Script::getId).toList();
        Map<Long, Integer> usedSlots = runService.activeAndQueuedSlotsByGenerator();
        List<Map<String, Object>> scriptDtos;
        if (jdbc != null) {
            scriptDtos = buildScriptScheduleDtosLite(allScripts, allScriptIds);
        } else {
            Map<Long, ScriptVersion> latestByScript = scripts.latestByScriptIds(allScriptIds);
            Map<Long, List<LoadProfileStore.Profile>> profilesByScript = profiles.listByScripts(allScriptIds);
            scriptDtos = allScripts.stream()
                    .map(s -> toScriptScheduleDto(s, latestByScript.get(s.getId()), profilesByScript.getOrDefault(s.getId(), List.of())))
                    .toList();
        }

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("paused", schedule.paused());
        out.put("pauseReason", schedule.pauseReason());
        List<Map<String, Object>> activeRunDtos = runViews != null
                ? runViews.views(runService.activeAndQueuedRuns()).stream().map(DashboardApiController::toRunViewDto).toList()
                : runService.activeAndQueuedRuns().stream().map(DashboardApiController::toRunSummaryDto).toList();
        out.put("activeRuns", activeRunDtos);
        out.put("items", items);
        out.put("timeline", timeline.overview());
        out.put("guards", guards.list().stream().map(g -> toGuardDto(g, isAdmin)).toList());
        out.put("scripts", scriptDtos);
        out.put("generators", allGens.stream().map(g -> {
            boolean free = runService.isGeneratorFreeNow(g, usedSlots);
            return Map.<String, Object>of(
                    "id", g.getId(),
                    "name", g.getName(),
                    "host", g.getHost(),
                    "sshPort", g.getSshPort(),
                    "status", g.getStatus().name(),
                    "busy", g.isBusy() || usedSlots.getOrDefault(g.getId(), 0) > 0,
                    "availableForRuns", free
            );
        }).toList());
        out.put("sshCredentials", !isAdmin ? List.of() : sshCreds.list().stream().map(c -> Map.of(
                "id", c.getId(),
                "name", c.getName(),
                "username", c.getUsername()
        )).toList());
        return out;
    }

    @PostMapping("/pause")
    public Map<String, Object> pause(Principal user) {
        schedule.pause(user != null ? user.getName() : "system");
        return Map.of("ok", true);
    }

    @PostMapping("/resume")
    public Map<String, Object> resume(Principal user) {
        var res = schedule.resume(user != null ? user.getName() : "system");
        return Map.of("ok", true, "startedRunId", res.startedRunId() != null ? res.startedRunId() : 0L, "moved", res.moved());
    }

    @PostMapping("/{id}/start-now")
    public Map<String, Object> startNow(@PathVariable long id, Principal user) {
        var res = schedule.startNow(id, user != null ? user.getName() : "system");
        return Map.of("ok", true, "startedRunId", res.startedRunId() != null ? res.startedRunId() : 0L);
    }

    @PostMapping("/{id}/cancel")
    public Map<String, Object> cancel(@PathVariable long id, Principal user) {
        schedule.cancel(id, user != null ? user.getName() : "system");
        return Map.of("ok", true);
    }

    @PostMapping("/{id}/move")
    public Map<String, Object> move(@PathVariable long id, @RequestBody MoveReq req, Principal user) {
        String by = user != null ? user.getName() : "system";
        String pos = req.position() != null ? req.position() : "front";
        if ("up".equalsIgnoreCase(pos)) {
            schedule.stepPending(id, -1, by);
        } else if ("down".equalsIgnoreCase(pos)) {
            schedule.stepPending(id, 1, by);
        } else {
            var qp = "back".equalsIgnoreCase(pos)
                    ? ScheduledRunService.QueuePosition.BACK
                    : ScheduledRunService.QueuePosition.FRONT;
            schedule.movePending(id, qp, by);
        }
        return Map.of("ok", true);
    }

    @PostMapping("/{id}/requeue")
    public Map<String, Object> requeue(@PathVariable long id, @RequestBody MoveReq req, Principal user) {
        var qp = "back".equalsIgnoreCase(req.position())
                ? ScheduledRunService.QueuePosition.BACK
                : ScheduledRunService.QueuePosition.FRONT;
        var res = schedule.requeueScheduleItem(id, qp, user != null ? user.getName() : "system");
        return Map.of("ok", true, "scheduleId", res.scheduleId());
    }

    @PostMapping("/{id}/shift")
    public Map<String, Object> shift(@PathVariable long id, @RequestBody ShiftReq req, Principal user) {
        schedule.setShiftForward(id, req.shiftForward(), user != null ? user.getName() : "system");
        return Map.of("ok", true);
    }

    @PostMapping("/reorder")
    public Map<String, Object> reorder(@RequestBody IdsReq req, Principal user) {
        int cnt = schedule.reorderPending(req.ids(), user != null ? user.getName() : "system");
        return Map.of("ok", true, "count", cnt);
    }

    @PostMapping("/bulk-requeue")
    public Map<String, Object> bulkRequeue(@RequestBody IdsReq req, Principal user) {
        var qp = "back".equalsIgnoreCase(req.position())
                ? ScheduledRunService.QueuePosition.BACK
                : ScheduledRunService.QueuePosition.FRONT;
        int cnt = schedule.requeueMany(req.ids(), qp, user != null ? user.getName() : "system");
        return Map.of("ok", true, "count", cnt);
    }

    @PostMapping("/bulk-cancel")
    public Map<String, Object> bulkCancel(@RequestBody IdsReq req, Principal user) {
        int cnt = schedule.cancelMany(req.ids(), user != null ? user.getName() : "system");
        return Map.of("ok", true, "count", cnt);
    }

    @PostMapping("/cancel-all-pending")
    public Map<String, Object> cancelAllPending(Principal user) {
        int cnt = schedule.cancelAllPending(user != null ? user.getName() : "system");
        return Map.of("ok", true, "count", cnt);
    }

    @PostMapping("/clear-history")
    public Map<String, Object> clearHistory(Principal user) {
        int cnt = schedule.clearHistory(user != null ? user.getName() : "system");
        return Map.of("ok", true, "count", cnt);
    }

    @PostMapping("/import")
    public Map<String, Object> importSchedule(@RequestParam(required = false) String json,
                                              @RequestParam(required = false) MultipartFile file,
                                              @RequestParam(required = false) Integer gapMinutes,
                                              Principal user) throws IOException {
        String body = LoadApiController.readBoundedImportJson(json, file);
        var created = scheduleImport.importTests(body, gapMinutes, user != null ? user.getName() : "system");
        return Map.of("ok", true, "count", created.size(), "message", "Запланировано запусков: " + created.size());
    }

    @GetMapping("/timeline")
    public Map<String, Object> getTimeline(@RequestParam(required = false) Long from,
                                           @RequestParam(required = false) Long to) {
        return timeline.overview(from, to);
    }

    @GetMapping("/scripts/{id}/timeline")
    public Map<String, Object> getScriptTimeline(@PathVariable Long id,
                                                 @RequestParam(required = false) Long profile,
                                                 @RequestParam(required = false) Integer count) {
        return timeline.forScript(id, profile, count);
    }

    @PostMapping("/import-profiles")
    public Map<String, Object> importProfiles(@RequestParam(required = false) String json,
                                              @RequestParam(required = false) MultipartFile file,
                                              @RequestParam(defaultValue = "false") boolean scheduleSequential,
                                              @RequestParam(required = false) String runAt,
                                              @RequestParam(required = false) Integer count,
                                              @RequestParam(required = false) Integer repeatCount,
                                              @RequestParam(defaultValue = "5") int gapMinutes,
                                              @RequestParam(defaultValue = "true") boolean shift,
                                              Principal user) throws IOException {
        if (repeatCount != null && (repeatCount < 1 || repeatCount > 50)) {
            throw new IllegalArgumentException("Количество повторов каждого профиля: от 1 до 50");
        }
        String by = user != null ? user.getName() : "system";
        Instant firstAt = null;
        if (scheduleSequential && runAt != null && !runAt.isBlank()) {
            try {
                firstAt = Instant.parse(runAt.trim());
            } catch (java.time.format.DateTimeParseException e) {
                throw new IllegalArgumentException("Некорректная дата и время старта: " + runAt);
            }
        }
        String body = LoadApiController.readBoundedImportJson(json, file);
        var done = profileImport.importProfiles(null, body, by);
        long upd = done.stream().filter(ProfileImportService.Imported::updated).count();
        String msg = "Импортировано профилей: " + done.size() + (upd > 0 ? " (обновлено: " + upd + ")" : "");
        int scheduledCount = 0;
        if (scheduleSequential && !done.isEmpty()) {
            int repeats = repeatCount != null ? repeatCount : 1;
            List<ScheduledRunService.SequentialSpec> expandedSpecs = new ArrayList<>(done.size() * repeats);
            for (var x : done) {
                var spec = new ScheduledRunService.SequentialSpec(x.scriptId(), x.profileId());
                for (int r = 0; r < repeats; r++) {
                    expandedSpecs.add(spec);
                }
            }
            var ids = schedule.scheduleSequential(expandedSpecs, firstAt, count, Math.max(5, gapMinutes) * 60, shift, by);
            scheduledCount = ids.size();
            msg += ". Запланировано последовательно: " + scheduledCount;
        }
        return Map.of("ok", true, "count", done.size(), "scheduledCount", scheduledCount, "message", msg);
    }

    @PostMapping("/batch")
    public Map<String, Object> scheduleBatch(@RequestBody BatchScheduleReq req, Principal user) {
        String by = user != null ? user.getName() : "system";
        if (req == null || req.items() == null || req.items().isEmpty()) {
            throw new IllegalArgumentException("Выберите хотя бы один профиль для планирования");
        }
        List<ScheduledRunService.BatchItemSpec> specs = req.items().stream()
                .map(it -> {
                    if (it == null || it.scriptId() == null) {
                        throw new IllegalArgumentException("Не указан scriptId у элемента пакета");
                    }
                    return new ScheduledRunService.BatchItemSpec(
                            it.scriptId(),
                            it.profileId(),
                            it.repeatCount(),
                            it.intensityScalePct()
                    );
                })
                .toList();

        ScheduledRunService.BatchMode mode = ScheduledRunService.BatchMode.BACK;
        if (req.mode() != null && !req.mode().isBlank()) {
            mode = switch (req.mode().strip().toUpperCase()) {
                case "FRONT" -> ScheduledRunService.BatchMode.FRONT;
                case "AUTO" -> ScheduledRunService.BatchMode.AUTO;
                case "AT_TIME" -> ScheduledRunService.BatchMode.AT_TIME;
                default -> ScheduledRunService.BatchMode.BACK;
            };
        }
        Instant firstRunAt = (req.firstRunAt() != null && !req.firstRunAt().isBlank())
                ? Instant.parse(req.firstRunAt().strip())
                : null;
        int gapSec = (req.gapMinutes() != null ? Math.max(5, req.gapMinutes()) : 5) * 60;
        boolean shift = req.shiftForward() == null || req.shiftForward();

        var res = schedule.scheduleBatch(
                specs,
                mode,
                firstRunAt,
                req.generatorIds(),
                req.count(),
                gapSec,
                req.intensityScalePct(),
                req.env(),
                shift,
                by
        );

        List<Map<String, Object>> scheduledItems = res.items().stream().map(it -> {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("scheduleId", it.scheduleId());
            m.put("scriptId", it.scriptId());
            m.put("scriptName", it.scriptName());
            m.put("profileId", it.profileId());
            m.put("profileName", it.profileName());
            m.put("runAt", it.runAt());
            m.put("durationSec", it.durationSec());
            m.put("generatorIds", it.generatorIds());
            return m;
        }).toList();

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("count", res.items().size());
        out.put("shiftedCount", res.shiftedCount());
        out.put("firstRunAt", res.firstRunAt());
        out.put("lastFinishAt", res.lastFinishAt());
        out.put("items", scheduledItems);
        out.put("message", "В расписание добавлено прогонов: " + res.items().size()
                + (res.shiftedCount() > 0 ? " (сдвинуто записей очереди: " + res.shiftedCount() + ")" : ""));
        return out;
    }

    private List<Map<String, Object>> buildScriptScheduleDtosLite(List<Script> allScripts, List<Long> allScriptIds) {
        if (allScripts.isEmpty()) {
            return List.of();
        }
        if (baseMetaCache.size() > 1024) {
            baseMetaCache.clear();
        }
        if (profileMetaCache.size() > 4096) {
            profileMetaCache.clear();
        }
        String marks = String.join(",", java.util.Collections.nCopies(allScriptIds.size(), "?"));
        Object[] args = allScriptIds.toArray();

        Map<Long, Long> latestVerIdByScript = new HashMap<>(allScriptIds.size());
        jdbc.query("select distinct on (script_id) script_id, id from script_version where script_id in (" + marks
                + ") order by script_id, number desc", rs -> {
            latestVerIdByScript.put(rs.getLong(1), rs.getLong(2));
        }, args);

        Map<Long, List<ProfileHeader>> headersByScript = new HashMap<>();
        jdbc.query("select id, script_id, name, folder, updated_at from load_profile where script_id in (" + marks + ")", rs -> {
            long pid = rs.getLong("id");
            long sid = rs.getLong("script_id");
            String name = rs.getString("name");
            String folder = LoadProfileStore.normalizeFolder(rs.getString("folder"));
            java.sql.Timestamp ts = rs.getTimestamp("updated_at");
            long updMs = ts != null ? ts.getTime() : 0L;
            headersByScript.computeIfAbsent(sid, k -> new ArrayList<>())
                    .add(new ProfileHeader(pid, sid, name, folder, updMs));
        }, args);
        headersByScript.values().forEach(list -> list.sort(PROFILE_HEADER_ORDER));

        List<Map<String, Object>> out = new ArrayList<>(allScripts.size());
        for (Script s : allScripts) {
            long sid = s.getId();
            long versionId = latestVerIdByScript.getOrDefault(sid, 0L);
            long scriptUpdMs = s.getUpdatedAt() != null ? s.getUpdatedAt().toEpochMilli() : 0L;
            int defaultGens = Math.max(1, s.getGeneratorCount());

            ScriptVersion loadedLatest = null;
            boolean latestResolved = false;
            List<ru.k6lab.server.load.LoadOperation> baseActiveOps = null;

            CachedBaseMeta baseMeta = baseMetaCache.get(sid);
            if (baseMeta == null || baseMeta.scriptUpdatedMs() != scriptUpdMs || baseMeta.versionId() != versionId) {
                loadedLatest = versionId > 0 ? scripts.latest(sid).orElse(null) : null;
                latestResolved = true;
                baseActiveOps = load.activeOf(loadedLatest, load.operations(sid)).stream()
                        .filter(ru.k6lab.server.load.LoadOperation::isEnabled)
                        .toList();
                try {
                    RunPlan bp = planner.plan(s, loadedLatest, baseActiveOps, defaultGens, null);
                    baseMeta = new CachedBaseMeta(scriptUpdMs, versionId, bp.ok(), bp.totalSec() > 0 ? bp.totalSec() : 0);
                } catch (RuntimeException e) {
                    baseMeta = new CachedBaseMeta(scriptUpdMs, versionId, false, 0);
                }
                baseMetaCache.put(sid, baseMeta);
            }

            List<ProfileHeader> scriptProfiles = headersByScript.getOrDefault(sid, List.of());
            List<Map<String, Object>> profDtos = new ArrayList<>(scriptProfiles.size());
            for (ProfileHeader ph : scriptProfiles) {
                CachedProfileMeta meta = profileMetaCache.get(ph.id());
                if (meta == null || meta.profileUpdatedMs() != ph.updatedMs() || meta.versionId() != versionId) {
                    if (!latestResolved) {
                        loadedLatest = versionId > 0 ? scripts.latest(sid).orElse(null) : null;
                        latestResolved = true;
                        baseActiveOps = load.activeOf(loadedLatest, load.operations(sid)).stream()
                                .filter(ru.k6lab.server.load.LoadOperation::isEnabled)
                                .toList();
                    }
                    LoadProfileStore.Profile fullProf = profiles.find(sid, ph.id()).orElse(null);
                    Integer pgc = LoadService.profileGeneratorCount(fullProf);
                    int gens = pgc != null && pgc >= 1 ? pgc : defaultGens;
                    if (fullProf != null) {
                        try {
                            var built = load.fromProfile(s, loadedLatest, fullProf);
                            RunPlan pp = planner.plan(s, loadedLatest, baseActiveOps, gens, built);
                            meta = new CachedProfileMeta(
                                    ph.updatedMs(),
                                    versionId,
                                    pp.totalSec() > 0 ? pp.totalSec() : 0,
                                    pgc,
                                    pp.ok(),
                                    pp.operations() != null ? pp.operations().size() : 0
                            );
                        } catch (RuntimeException e) {
                            meta = new CachedProfileMeta(ph.updatedMs(), versionId, 0, pgc, false, 0);
                        }
                    } else {
                        meta = new CachedProfileMeta(ph.updatedMs(), versionId, 0, null, false, 0);
                    }
                    profileMetaCache.put(ph.id(), meta);
                }
                Map<String, Object> pm = new LinkedHashMap<>();
                pm.put("id", ph.id());
                pm.put("name", ph.name());
                pm.put("folder", ph.folder());
                pm.put("durationSec", meta.durationSec());
                pm.put("generatorCount", meta.generatorCount() != null ? meta.generatorCount() : defaultGens);
                pm.put("valid", meta.valid());
                pm.put("opsCount", meta.opsCount());
                profDtos.add(pm);
            }

            Map<String, Object> sm = new LinkedHashMap<>();
            sm.put("id", sid);
            sm.put("name", s.getName());
            sm.put("generatorCount", defaultGens);
            sm.put("baseOk", baseMeta.baseOk());
            sm.put("baseDurationSec", baseMeta.baseDurSec());
            sm.put("profiles", profDtos);
            out.add(sm);
        }
        return out;
    }

    private Map<String, Object> toScriptScheduleDto(Script s, ScriptVersion latest, List<LoadProfileStore.Profile> scriptProfiles) {
        long sid = s.getId();
        long versionId = latest != null ? latest.getId() : 0L;
        long scriptUpdMs = s.getUpdatedAt() != null ? s.getUpdatedAt().toEpochMilli() : 0L;
        int defaultGens = Math.max(1, s.getGeneratorCount());
        CachedBaseMeta baseMeta = baseMetaCache.get(sid);
        if (baseMeta == null || baseMeta.scriptUpdatedMs() != scriptUpdMs || baseMeta.versionId() != versionId) {
            try {
                RunPlan bp = planner.plan(sid, defaultGens);
                baseMeta = new CachedBaseMeta(scriptUpdMs, versionId, bp.ok(), bp.totalSec() > 0 ? bp.totalSec() : 0);
            } catch (RuntimeException e) {
                baseMeta = new CachedBaseMeta(scriptUpdMs, versionId, false, 0);
            }
            baseMetaCache.put(sid, baseMeta);
        }
        boolean baseOk = baseMeta.baseOk();
        int baseDurSec = baseMeta.baseDurSec();

        List<Map<String, Object>> profDtos = scriptProfiles.stream().map(p -> {
            long updMs = p.updatedAt() != null ? p.updatedAt().toEpochMilli() : 0L;
            CachedProfileMeta meta = profileMetaCache.get(p.id());
            if (meta == null || meta.profileUpdatedMs() != updMs || meta.versionId() != versionId) {
                Integer pgc = LoadService.profileGeneratorCount(p);
                int gens = pgc != null && pgc >= 1 ? pgc : defaultGens;
                try {
                    var built = load.fromProfile(sid, p);
                    RunPlan pp = planner.plan(sid, gens, built);
                    meta = new CachedProfileMeta(
                            updMs,
                            versionId,
                            pp.totalSec() > 0 ? pp.totalSec() : 0,
                            pgc,
                            pp.ok(),
                            pp.operations() != null ? pp.operations().size() : 0
                    );
                } catch (RuntimeException e) {
                    meta = new CachedProfileMeta(updMs, versionId, 0, pgc, false, 0);
                }
                profileMetaCache.put(p.id(), meta);
            }
            Map<String, Object> pm = new LinkedHashMap<>();
            pm.put("id", p.id());
            pm.put("name", p.name());
            pm.put("folder", p.folder() != null ? p.folder() : "");
            pm.put("durationSec", meta.durationSec());
            pm.put("generatorCount", meta.generatorCount() != null ? meta.generatorCount() : defaultGens);
            pm.put("valid", meta.valid());
            pm.put("opsCount", meta.opsCount());
            return pm;
        }).toList();

        Map<String, Object> sm = new LinkedHashMap<>();
        sm.put("id", sid);
        sm.put("name", s.getName());
        sm.put("generatorCount", defaultGens);
        sm.put("baseOk", baseOk);
        sm.put("baseDurationSec", baseDurSec);
        sm.put("profiles", profDtos);
        return sm;
    }

    // ---------- Prometheus / SSH Guards ----------

    @PostMapping("/guards")
    @PreAuthorize("hasRole('ADMIN')")
    public Map<String, Object> saveGuard(@RequestBody GuardReq req, Principal user) {
        if (req == null) {
            throw new IllegalArgumentException("Не переданы параметры автопроверки");
        }
        if (req.threshold() == null || !Double.isFinite(req.threshold())) {
            throw new IllegalArgumentException("Порог срабатывания должен быть числом");
        }
        String by = user != null ? user.getName() : "admin";
        Long effSourceId = req.promSourceId() != null
                ? req.promSourceId()
                : (req.id() != null ? guards.get(req.id()).promSourceId() : null);
        ScheduleGuardStore.GuardInput in = guards.validate(new ScheduleGuardStore.GuardInput(
                req.name(),
                req.enabled() == null || req.enabled(),
                req.promql(),
                ScheduleGuardStore.Cmp.parse(req.cmp()),
                req.threshold(),
                req.unit() != null ? req.unit() : "",
                ScheduleGuardStore.RunWhen.parse(req.runWhen()),
                req.sshHost(),
                req.sshPort() != null ? req.sshPort() : 22,
                req.sshCredentialId(),
                Boolean.TRUE.equals(req.useSudo()),
                req.script(),
                req.timeoutSec() != null ? req.timeoutSec() : 120,
                req.cooldownSec() != null ? req.cooldownSec() : 60,
                Boolean.TRUE.equals(req.blockOnFail()),
                effSourceId
        ));
        if (req.id() != null) {
            guards.update(req.id(), in, by);
            return Map.of("ok", true, "id", req.id());
        }
        long id = guards.create(in, by);
        return Map.of("ok", true, "id", id);
    }

    @PostMapping("/guards/{id}/toggle")
    @PreAuthorize("hasRole('ADMIN')")
    public Map<String, Object> toggleGuard(@PathVariable long id, @RequestBody Map<String, Boolean> body, Principal user) {
        guards.setEnabled(id, Boolean.TRUE.equals(body.get("enabled")), user != null ? user.getName() : "admin");
        return Map.of("ok", true);
    }

    @PostMapping("/guards/{id}/delete")
    @PreAuthorize("hasRole('ADMIN')")
    public Map<String, Object> deleteGuard(@PathVariable long id, Principal user) {
        guards.delete(id, user != null ? user.getName() : "admin");
        return Map.of("ok", true);
    }

    @PostMapping("/guards/{id}/check")
    @PreAuthorize("hasRole('ADMIN')")
    public Map<String, Object> checkGuard(@PathVariable long id) {
        var out = guards.checkAndRun(id, true, false, true, "ручная проверка");
        return Map.of("ok", !out.failed(), "message", out.message() != null ? out.message() : "Проверка выполнена");
    }

    @PostMapping("/guards/{id}/run-ssh")
    @PreAuthorize("hasRole('ADMIN')")
    public Map<String, Object> runGuardSsh(@PathVariable long id) {
        var out = guards.checkAndRun(id, true, true, true, "ручной запуск SSH");
        return Map.of("ok", !out.failed(), "message", out.message() != null ? out.message() : "SSH-скрипт выполнен");
    }

    @PostMapping("/guards/test-promql")
    @PreAuthorize("hasRole('ADMIN')")
    public Map<String, Object> testGuardPromql(@RequestBody(required = false) TestPromqlReq body,
                                               @RequestParam(required = false) String promql,
                                               @RequestParam(required = false) String cmp,
                                               @RequestParam(required = false) String threshold,
                                               @RequestParam(required = false) String unit,
                                               @RequestParam(required = false) Long sourceId) {
        String effPromql = body != null && body.promql() != null ? body.promql() : (promql != null ? promql : "");
        String effCmp = body != null && body.cmp() != null ? body.cmp() : (cmp != null ? cmp : "GT");
        String effThrStr = body != null && body.threshold() != null ? String.valueOf(body.threshold())
                : (threshold != null ? threshold : "0");
        String effUnit = body != null && body.unit() != null ? body.unit() : unit;
        Long effSource = body != null && (body.sourceId() != null || body.promSourceId() != null)
                ? (body.sourceId() != null ? body.sourceId() : body.promSourceId())
                : sourceId;

        Map<String, Object> out = new LinkedHashMap<>();
        double thr;
        try {
            thr = Double.parseDouble(effThrStr.trim().replace(',', '.'));
        } catch (NumberFormatException e) {
            out.put("ok", false);
            out.put("error", "Порог срабатывания должен быть числом");
            return out;
        }
        ScheduleGuardStore.Cmp c;
        try {
            c = ScheduleGuardStore.Cmp.parse(effCmp);
        } catch (IllegalArgumentException e) {
            out.put("ok", false);
            out.put("error", e.getMessage());
            return out;
        }
        var res = guards.testPromql(effPromql, c, thr, effUnit, effSource);
        out.put("ok", res.ok());
        out.put("triggered", res.triggered());
        out.put("worstValue", res.worstValue());
        out.put("formattedValue", res.formattedValue());
        out.put("worstSeries", res.worstSeries());
        out.put("thresholdText", res.thresholdText());
        out.put("message", res.message());
        out.put("error", res.error());
        List<Map<String, Object>> rows = new java.util.ArrayList<>();
        for (var sp : res.samples()) {
            Map<String, Object> r = new LinkedHashMap<>();
            r.put("series", sp.series());
            r.put("value", sp.value());
            r.put("formattedValue", sp.formattedValue());
            r.put("triggered", sp.triggered());
            rows.add(r);
        }
        out.put("samples", rows);
        return out;
    }

    @PostMapping("/guards/test-ssh")
    @PreAuthorize("hasRole('ADMIN')")
    public Map<String, Object> testGuardSsh(@RequestBody(required = false) TestSshReq body,
                                            @RequestParam(required = false) String sshHost,
                                            @RequestParam(required = false) Integer sshPort,
                                            @RequestParam(required = false) Long sshCredentialId,
                                            @RequestParam(required = false) Boolean useSudo,
                                            @RequestParam(required = false) String script,
                                            @RequestParam(required = false) Integer timeoutSec,
                                            Principal user) {
        String effHost = body != null && body.sshHost() != null ? body.sshHost() : (sshHost != null ? sshHost : "");
        int effPort = body != null && body.sshPort() != null ? body.sshPort() : (sshPort != null ? sshPort : 22);
        Long effCred = body != null && body.sshCredentialId() != null ? body.sshCredentialId() : sshCredentialId;
        boolean effSudo = body != null && body.useSudo() != null ? body.useSudo() : Boolean.TRUE.equals(useSudo);
        String effScript = body != null && body.script() != null ? body.script() : (script != null ? script : "");
        int effTimeout = body != null && body.timeoutSec() != null ? body.timeoutSec() : (timeoutSec != null ? timeoutSec : 120);

        String by = user != null ? user.getName() : "admin";
        var res = guards.testSsh(effHost, effPort, effCred, effSudo, effScript, effTimeout, by);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", res.ok());
        out.put("exitCode", res.exitCode());
        out.put("durationMs", res.durationMs());
        out.put("stdout", res.stdout());
        out.put("stderr", res.stderr());
        out.put("message", res.message());
        out.put("error", res.error());
        List<Map<String, Object>> hostRows = new java.util.ArrayList<>();
        List<Map<String, Object>> unconfirmedKeys = new java.util.ArrayList<>();
        for (var hr : res.hosts()) {
            Map<String, Object> hm = new LinkedHashMap<>();
            hm.put("host", hr.host());
            hm.put("port", hr.port());
            hm.put("label", hr.label());
            hm.put("ok", hr.ok());
            hm.put("exitCode", hr.exitCode());
            hm.put("durationMs", hr.durationMs());
            hm.put("stdout", hr.stdout());
            hm.put("stderr", hr.stderr());
            hm.put("error", hr.error());
            if (hr.unconfirmedHostKey() != null) {
                var hk = hr.unconfirmedHostKey();
                Map<String, Object> hkm = new LinkedHashMap<>();
                hkm.put("host", hk.host());
                hkm.put("port", hk.port());
                hkm.put("keyType", hk.keyType());
                hkm.put("fingerprint", hk.fingerprint());
                hkm.put("publicKey", hk.publicKey());
                hm.put("hostKey", hkm);
                unconfirmedKeys.add(hkm);
            }
            hostRows.add(hm);
        }
        out.put("hosts", hostRows);
        out.put("hostKeys", unconfirmedKeys);
        if (!unconfirmedKeys.isEmpty()) {
            out.put("hostKey", unconfirmedKeys.get(0));
        }
        return out;
    }

    private static Map<String, Object> toGuardDto(ScheduleGuardStore.Guard g, boolean includeSecretsAndScripts) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", g.id());
        m.put("name", g.name());
        m.put("enabled", g.enabled());
        m.put("promql", g.promql());
        m.put("promSourceId", g.promSourceId());
        m.put("cmp", g.cmp().name());
        m.put("threshold", g.threshold());
        m.put("thresholdText", g.formatThreshold());
        m.put("unit", g.unit());
        m.put("runWhen", g.runWhen().name());
        m.put("runWhenTitle", g.runWhen().title());
        m.put("sshHost", includeSecretsAndScripts ? g.sshHost() : null);
        m.put("sshPort", g.sshPort());
        m.put("hostSummary", g.hostSummary());
        m.put("sshCredentialId", includeSecretsAndScripts ? g.sshCredentialId() : null);
        m.put("useSudo", g.useSudo());
        m.put("script", includeSecretsAndScripts ? g.script() : null);
        m.put("timeoutSec", g.timeoutSec());
        m.put("cooldownSec", g.cooldownSec());
        m.put("blockOnFail", g.blockOnFail());
        m.put("lastCheckedAt", g.lastCheckedAt());
        m.put("lastValueText", g.formatValue());
        m.put("lastSeries", g.lastSeries());
        m.put("lastStatus", g.lastStatus() != null ? g.lastStatus().name() : null);
        m.put("lastStatusTitle", g.lastStatus() != null ? g.lastStatus().title() : null);
        m.put("lastOutput", includeSecretsAndScripts ? g.lastOutput() : null);
        return m;
    }
}
