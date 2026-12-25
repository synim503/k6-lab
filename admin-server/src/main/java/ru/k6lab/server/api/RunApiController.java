package ru.k6lab.server.api;

import org.springframework.data.domain.Page;
import org.springframework.http.ContentDisposition;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import ru.k6lab.core.k6config.ConfigDuration;
import ru.k6lab.core.profile.StepPlan;
import ru.k6lab.core.runstate.RunStatus;
import ru.k6lab.server.generator.Generator;
import ru.k6lab.server.generator.GeneratorRepository;
import ru.k6lab.server.git.GitRepoService;
import ru.k6lab.server.load.LoadForm;
import ru.k6lab.server.load.LoadProfileStore;
import ru.k6lab.server.load.LoadService;
import ru.k6lab.server.load.RunPlan;
import ru.k6lab.server.load.RunPlanner;
import ru.k6lab.server.metrics.RunHistoryService;
import ru.k6lab.server.result.ChartRenderer;
import ru.k6lab.server.result.CustomChartService;
import ru.k6lab.server.result.ResultData;
import ru.k6lab.server.result.RunComparisonService;
import ru.k6lab.server.result.StepResultService;
import ru.k6lab.server.run.K6Flag;
import ru.k6lab.server.run.Run;
import ru.k6lab.server.run.RunEventBroadcaster;
import ru.k6lab.server.run.RunLogService;
import ru.k6lab.server.run.RunOrchestrator;
import ru.k6lab.server.run.RunService;
import ru.k6lab.server.run.RunSnapshot;
import ru.k6lab.server.run.RunViewService;
import ru.k6lab.server.schedule.ScheduledRunService;
import ru.k6lab.server.script.Script;
import ru.k6lab.server.script.ScriptService;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.Principal;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** REST API запуска тестов, планирования со страницы скрипта, просмотра активных прогонов и итогов. */
@RestController
@RequestMapping("/api/v1")
public class RunApiController {

    private static final List<String> CONCLUSIONS = List.of(
            "Нагрузка выдерживается",
            "Есть нарушения SLA",
            "Деградация",
            "Результат недостоверен"
    );

    private static final int MAX_IMMUTABLE_RUN_META_CACHE = 512;
    private static final java.util.regex.Pattern CHART_VAR_PATTERN = java.util.regex.Pattern.compile(
            "\\$\\{([A-Za-z_][A-Za-z0-9_-]*)(?::[^}]*)?}|\\$([A-Za-z_][A-Za-z0-9_]*)|\\[\\[([A-Za-z_][A-Za-z0-9_-]*)(?::[^\\]]*)?]]");

    private record ImmutableRunMeta(long totalSec, double cpuHotThreshold, boolean hasWarmup) {
    }

    private final Map<Long, ImmutableRunMeta> immutableRunMetaCache = java.util.Collections.synchronizedMap(
            new LinkedHashMap<>(128, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<Long, ImmutableRunMeta> eldest) {
                    return size() > MAX_IMMUTABLE_RUN_META_CACHE;
                }
            });

    private final RunService runs;
    private final RunViewService runViews;
    private final RunOrchestrator orchestrator;
    private final RunEventBroadcaster broadcaster;
    private final RunHistoryService history;
    private final RunLogService runLogs;
    private final RunPlanner planner;
    private final ScriptService scripts;
    private final GitRepoService gitRepos;
    private final GeneratorRepository generators;
    private final ScheduledRunService schedule;
    private final LoadService load;
    private final LoadProfileStore profileStore;
    private final StepResultService results;
    private final RunComparisonService comparison;
    private final CustomChartService customCharts;
    private final ru.k6lab.server.result.ReportService reports;
    private final ru.k6lab.server.settings.SettingsService settings;
    private org.springframework.jdbc.core.JdbcTemplate jdbc;
    private com.fasterxml.jackson.databind.ObjectMapper objectMapper;
    private ru.k6lab.server.generator.GeneratorMetricsService generatorMetrics;
    private ru.k6lab.server.result.ChartTemplateStore chartTemplateStore;
    private ru.k6lab.server.result.ChartVariableStore chartVariableStore;
    private ru.k6lab.server.schedule.ScheduledRunStore scheduledRunStore;

    @org.springframework.beans.factory.annotation.Autowired(required = false)
    void setExtraDeps(org.springframework.jdbc.core.JdbcTemplate jdbc,
                      com.fasterxml.jackson.databind.ObjectMapper objectMapper,
                      ru.k6lab.server.generator.GeneratorMetricsService generatorMetrics,
                      ru.k6lab.server.result.ChartTemplateStore chartTemplateStore,
                      ru.k6lab.server.result.ChartVariableStore chartVariableStore,
                      ru.k6lab.server.schedule.ScheduledRunStore scheduledRunStore) {
        this.jdbc = jdbc;
        this.objectMapper = objectMapper;
        this.generatorMetrics = generatorMetrics;
        this.chartTemplateStore = chartTemplateStore;
        this.chartVariableStore = chartVariableStore;
        this.scheduledRunStore = scheduledRunStore;
    }

    public RunApiController(RunService runs, RunViewService runViews, RunOrchestrator orchestrator,
                            RunEventBroadcaster broadcaster, RunHistoryService history,
                            RunLogService runLogs, RunPlanner planner, ScriptService scripts,
                            GitRepoService gitRepos, GeneratorRepository generators,
                            ScheduledRunService schedule, LoadService load,
                            LoadProfileStore profileStore, StepResultService results,
                            RunComparisonService comparison,
                            CustomChartService customCharts,
                            ru.k6lab.server.result.ReportService reports,
                            ru.k6lab.server.settings.SettingsService settings) {
        this.runs = runs;
        this.runViews = runViews;
        this.orchestrator = orchestrator;
        this.broadcaster = broadcaster;
        this.history = history;
        this.runLogs = runLogs;
        this.planner = planner;
        this.scripts = scripts;
        this.gitRepos = gitRepos;
        this.generators = generators;
        this.schedule = schedule;
        this.load = load;
        this.profileStore = profileStore;
        this.results = results;
        this.comparison = comparison;
        this.customCharts = customCharts;
        this.reports = reports;
        this.settings = settings;
    }

    public record StartRunPayload(Long profileId, Integer count, List<Long> generatorIds,
                                  String httpDebug, List<String> flags,
                                  Boolean liveControl, Double liveStartPct, Double liveMaxPct) {
    }

    public record LevelPayload(Double levelPct, Map<String, Double> opRates, Map<String, Double> opPcts) {
    }

    public record ScheduleRunPayload(Long profileId, String runAt, String queuePosition,
                                     Integer count, List<Long> generatorIds, Boolean shift,
                                     Map<String, Double> intensityPct, Map<String, String> env, String envMode,
                                     String httpDebug, List<String> flags, List<String> k6Flags,
                                     Object liveControl, Double liveStartPct, Double liveMaxPct) {
    }

    public record ControlPayload(String action, Integer vus) {
    }

    public record ConclusionPayload(String conclusion, String comment, Map<String, Object> reportConfig) {
    }

    public Map<String, Object> runInit(Long id, Long profile) {
        return runInit(id, profile, null);
    }

    @GetMapping("/scripts/{id}/run-init")
    public Map<String, Object> runInit(@PathVariable Long id,
                                       @RequestParam(required = false) Long profile,
                                       @RequestParam(required = false) Long fromRun) {
        Script s = scripts.get(id);
        ru.k6lab.server.script.ScriptVersion latest = scripts.latest(id).orElse(null);
        boolean latestHasFiles = latest != null && scripts.hasFiles(latest);
        List<ru.k6lab.server.load.LoadOperation> baseActiveOps = load.activeOf(latest, load.operations(id)).stream()
                .filter(ru.k6lab.server.load.LoadOperation::isEnabled)
                .toList();
        List<Generator> allGens = generators.findAll().stream().sorted(Comparator.comparing(Generator::getName)).toList();
        RunPlan basePlan = planner.plan(s, latest, baseActiveOps, s.getGeneratorCount(), null);
        var profList = profileStore.list(id);

        Map<String, Object> detailsByProfile = new LinkedHashMap<>();
        detailsByProfile.put("", summaryOf(
                "Базовая нагрузка скрипта",
                basePlan,
                s.getEnv(),
                basePlan.operations().stream().map(o -> o.getName()).toList()
        ));

        Long firstValidProfileId = null;
        Map<Long, Integer> genCountByProfile = new LinkedHashMap<>();
        for (var p : profList) {
            Integer pgc = LoadService.profileGeneratorCount(p);
            int effGens = pgc != null && pgc >= 1 ? pgc : Math.max(1, s.getGeneratorCount());
            genCountByProfile.put(p.id(), effGens);
            try {
                var built = load.fromProfile(s, latest, p);
                RunPlan pp = planner.plan(s, latest, baseActiveOps, effGens, built);
                Map<String, Object> sum = summaryOf(p.name(), pp, built.env(), pp.operations().stream().map(o -> o.getName()).toList());
                sum.put("generatorCount", effGens);
                detailsByProfile.put(String.valueOf(p.id()), sum);
                if (firstValidProfileId == null && pp.ok()) {
                    firstValidProfileId = p.id();
                }
            } catch (RuntimeException e) {
                Map<String, Object> bad = new LinkedHashMap<>();
                bad.put("title", p.name());
                bad.put("durationSec", 0);
                bad.put("generatorCount", effGens);
                bad.put("env", Map.of());
                bad.put("errors", List.of(e.getMessage() != null ? e.getMessage() : "Профиль повреждён"));
                bad.put("ops", List.of());
                detailsByProfile.put(String.valueOf(p.id()), bad);
            }
        }

        Long selected = profile;
        boolean autoSelected = false;
        if (selected == null && !basePlan.ok() && firstValidProfileId != null) {
            selected = firstValidProfileId;
            autoSelected = true;
        }

        List<Run> activeAndQueued = runs.activeAndQueuedRuns();
        boolean hasActiveRun = activeAndQueued.stream().anyMatch(r -> id.equals(r.getScriptId()));
        Map<Long, Integer> usedSlots = runs.activeAndQueuedSlotsByGenerator();
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("script", ScriptApiController.toScriptDto(
                s,
                s.getGitRepoId() != null ? safeRepo(s.getGitRepoId()) : null,
                latest,
                latestHasFiles,
                hasActiveRun
        ));
        out.put("defaultCount", s.getGeneratorCount());
        out.put("freeCount", allGens.stream().filter(g -> runs.isGeneratorFreeNow(g, usedSlots)).count());
        out.put("baseOk", basePlan.ok());
        out.put("selectedProfileId", selected);
        out.put("autoSelectedProfile", autoSelected);
        out.put("blockReason", runs.blockReason().orElse(null));
        out.put("profiles", profList.stream().map(p -> {
            Map<String, Object> pm = new LinkedHashMap<>();
            pm.put("id", p.id());
            pm.put("name", p.name());
            pm.put("folder", p.folder() != null ? p.folder() : "");
            pm.put("generatorCount", genCountByProfile.getOrDefault(p.id(), Math.max(1, s.getGeneratorCount())));
            return pm;
        }).toList());
        out.put("profileDetails", detailsByProfile);
        out.put("pendingScheduleCount", schedule.pendingOf(id).size());
        out.put("generators", allGens.stream().map(g -> {
            boolean free = runs.isGeneratorFreeNow(g, usedSlots);
            Map<String, Object> gm = new LinkedHashMap<>();
            gm.put("id", g.getId());
            gm.put("name", g.getName());
            gm.put("host", g.getHost());
            gm.put("status", g.getStatus().name());
            gm.put("statusTitle", g.getStatus().getTitle());
            gm.put("busy", g.isBusy() || usedSlots.getOrDefault(g.getId(), 0) > 0);
            gm.put("availableForRuns", free);
            return gm;
        }).toList());
        out.put("k6Flags", Arrays.stream(K6Flag.values()).filter(f -> !f.isHttpDebug()).map(f -> Map.of(
                "name", f.name(),
                "arg", f.getArg(),
                "title", f.getTitle(),
                "description", f.getDescription(),
                "changesLoad", f.isChangesLoad()
        )).toList());
        if (fromRun != null) {
            Map<String, Object> fromRunDto = buildFromRunDto(fromRun, s);
            if (fromRunDto != null) {
                out.put("fromRun", fromRunDto);
            }
        }
        return out;
    }

    private Map<String, Object> buildFromRunDto(Long fromRunId, Script fallbackScript) {
        Run srcRun;
        try {
            srcRun = runs.get(fromRunId);
        } catch (RuntimeException e) {
            return null;
        }
        if (srcRun == null) {
            return null;
        }
        Map<String, Object> req = srcRun.getRequest() != null ? srcRun.getRequest() : Map.of();
        RunSnapshot snap = runs.snapshot(srcRun);
        Long srcScheduleId = parseOptionalLong(req.get("scheduleId"));
        ru.k6lab.server.schedule.ScheduledRunStore.Item schedItem =
                (srcScheduleId != null && scheduledRunStore != null)
                        ? scheduledRunStore.find(srcScheduleId).orElse(null)
                        : null;

        Long srcProfileId = schedItem != null && schedItem.profileId() != null
                ? schedItem.profileId()
                : parseOptionalLong(req.get("loadProfileId"));
        String srcProfileName = schedItem != null && schedItem.profileName() != null
                ? schedItem.profileName()
                : (req.get("loadProfileName") != null ? String.valueOf(req.get("loadProfileName")) : null);

        List<Long> genIds = new ArrayList<>(runs.generatorsOf(srcRun.getId()).stream()
                .map(ru.k6lab.server.run.RunGenerator::getGeneratorId)
                .filter(java.util.Objects::nonNull)
                .distinct()
                .sorted()
                .toList());
        if (genIds.isEmpty() && req.get("generators") instanceof List<?> sel) {
            for (Object item : sel) {
                if (item instanceof Map<?, ?> m && m.get("id") instanceof Number num) {
                    long gid = num.longValue();
                    if (!genIds.contains(gid)) {
                        genIds.add(gid);
                    }
                }
            }
            genIds.sort(Comparator.naturalOrder());
        }
        if (genIds.isEmpty() && schedItem != null && schedItem.generatorIds() != null) {
            genIds.addAll(schedItem.generatorIds());
        }

        boolean poolMode = schedItem != null ? schedItem.isPool() : Boolean.TRUE.equals(req.get("poolMode"));
        int genCount = (schedItem != null && schedItem.generatorCount() != null && schedItem.generatorCount() >= 1)
                ? schedItem.generatorCount()
                : (req.get("generatorCount") instanceof Number gn && gn.intValue() >= 1
                        ? gn.intValue()
                        : (!genIds.isEmpty() ? genIds.size() : Math.max(1, fallbackScript.getGeneratorCount())));

        Map<String, String> srcEnv = (schedItem != null && schedItem.env() != null)
                ? schedItem.env()
                : (snap != null && snap.env() != null ? snap.env() : Map.of());

        Map<String, Double> intensityMap = new LinkedHashMap<>();
        if (schedItem != null && schedItem.intensity() != null && !schedItem.intensity().isEmpty()) {
            intensityMap.putAll(schedItem.intensity());
        } else if (req.get("intensityPct") instanceof Map<?, ?> rawInt) {
            rawInt.forEach((k, v) -> {
                if (k != null && v instanceof Number num) {
                    intensityMap.put(String.valueOf(k), num.doubleValue());
                }
            });
        }

        List<String> flagsList = new ArrayList<>();
        if (schedItem != null && schedItem.k6Flags() != null && !schedItem.k6Flags().isEmpty()) {
            flagsList.addAll(schedItem.k6Flags());
        } else if (req.get("k6Flags") instanceof List<?> rawFlags) {
            for (Object f : rawFlags) {
                if (f != null) {
                    flagsList.add(String.valueOf(f));
                }
            }
        }
        String httpDebug = "none";
        if (flagsList.contains(K6Flag.HTTP_DEBUG_FULL.name())) {
            httpDebug = "full";
        } else if (flagsList.contains(K6Flag.HTTP_DEBUG.name())) {
            httpDebug = "headers";
        }

        Map<String, Object> liveMap = null;
        if (schedItem != null && schedItem.liveControl() != null && !schedItem.liveControl().isEmpty()) {
            liveMap = new LinkedHashMap<>(schedItem.liveControl());
            liveMap.putIfAbsent("enabled", true);
        } else if (req.get(RunService.LIVE_KEY) instanceof Map<?, ?> rawLive && !rawLive.isEmpty()) {
            liveMap = new LinkedHashMap<>();
            liveMap.put("enabled", true);
            if (rawLive.get("startPct") instanceof Number n) liveMap.put("startPct", n.doubleValue());
            if (rawLive.get("maxPct") instanceof Number n) liveMap.put("maxPct", n.doubleValue());
        }

        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", srcRun.getId());
        m.put("scriptId", srcRun.getScriptId());
        m.put("versionId", srcRun.getScriptVersionId());
        m.put("scriptVersionId", srcRun.getScriptVersionId());
        m.put("profileId", srcProfileId);
        m.put("loadProfileId", srcProfileId);
        m.put("profileName", srcProfileName);
        m.put("loadProfileName", srcProfileName);
        m.put("poolMode", poolMode);
        m.put("generatorCount", genCount);
        m.put("generatorIds", poolMode ? List.of() : genIds);
        m.put("assignedGeneratorIds", genIds);
        m.put("scheduleId", srcScheduleId);
        m.put("shiftForward", schedItem == null || schedItem.shiftForward());
        m.put("env", srcEnv);
        m.put("envText", LoadForm.formatKv(srcEnv));
        m.put("hasScheduleEnv", schedItem != null && schedItem.env() != null);
        m.put("intensityPct", intensityMap);
        m.put("k6Flags", flagsList);
        m.put("httpDebug", httpDebug);
        m.put("liveControl", liveMap);
        m.put("reportConfig", srcRun.getReportConfig());
        return m;
    }

    private static Long parseOptionalLong(Object val) {
        if (val instanceof Number n) {
            return n.longValue();
        }
        if (val instanceof String s && !s.isBlank()) {
            try {
                return Long.parseLong(s.strip());
            } catch (NumberFormatException ignored) {
                return null;
            }
        }
        return null;
    }

    @PostMapping("/scripts/{id}/run")
    public Map<String, Object> startRun(@PathVariable Long id, @RequestBody StartRunPayload req) throws IOException {
        List<String> flagIds = new ArrayList<>(req.flags() != null ? req.flags() : List.of());
        if ("headers".equals(req.httpDebug())) {
            flagIds.add(K6Flag.HTTP_DEBUG.name());
        } else if ("full".equals(req.httpDebug())) {
            flagIds.add(K6Flag.HTTP_DEBUG_FULL.name());
        }
        List<K6Flag> flags = K6Flag.parse(flagIds);

        List<Long> explicitIds = req.generatorIds() == null
                ? List.of()
                : req.generatorIds().stream().filter(java.util.Objects::nonNull).distinct().sorted().toList();
        List<Long> chosen;
        boolean poolMode = explicitIds.isEmpty();
        if (!poolMode) {
            chosen = explicitIds;
        } else {
            Integer profCount = req.count() == null && req.profileId() != null
                    ? LoadService.profileGeneratorCount(profileStore.find(id, req.profileId()).orElse(null))
                    : null;
            int n = req.count() != null ? req.count() : (profCount != null ? profCount : scripts.get(id).getGeneratorCount());
            if (n < 1) {
                throw new IllegalArgumentException("Число генераторов должно быть не меньше 1");
            }
            Map<Long, Integer> usedSlots = runs.activeAndQueuedSlotsByGenerator();
            List<Long> free = generators.findAll().stream()
                    .filter(g -> runs.isGeneratorFreeNow(g, usedSlots))
                    .sorted(Comparator.comparing(Generator::getName))
                    .map(Generator::getId)
                    .toList();
            if (free.size() < n) {
                throw new IllegalArgumentException("Свободных генераторов: " + free.size() + ", а нужно " + n);
            }
            chosen = free.subList(0, n);
        }
        List<RunService.GeneratorSel> sel = chosen.stream()
                .map(gid -> new RunService.GeneratorSel(gid, 1))
                .toList();
        RunService.Overrides ov = null;
        if (req.profileId() != null) {
            String pName = load.fromProfile(id, req.profileId()).profileName();
            ov = new RunService.Overrides(null, Map.of(), null, null, req.profileId(), pName);
        }
        RunService.LiveControl live = Boolean.TRUE.equals(req.liveControl())
                ? new RunService.LiveControl(req.liveStartPct() == null ? 100 : req.liveStartPct(),
                req.liveMaxPct() == null ? 200 : req.liveMaxPct())
                : null;
        Run run = runs.create(new RunService.CreateRequest(id, sel, Run.FailurePolicy.CONTINUE, 120, flags, ov, live, poolMode));
        if ((req.generatorIds() == null || req.generatorIds().isEmpty()) && req.count() != null && req.count() >= 1) {
            scripts.rememberGeneratorCount(id, req.count());
        }
        return Map.of("ok", true, "runId", run.getId());
    }

    @PostMapping("/scripts/{id}/schedule")
    public Map<String, Object> scheduleRun(@PathVariable Long id, @RequestBody ScheduleRunPayload req, Principal user) {
        String by = user != null ? user.getName() : "system";
        List<Long> gids = req.generatorIds() != null ? req.generatorIds() : List.of();
        Map<String, String> env = null;
        if ("custom".equalsIgnoreCase(req.envMode())) {
            env = req.env() != null ? req.env() : Map.of();
        } else if (req.env() != null && !req.env().isEmpty()) {
            env = req.env();
        }
        Map<String, Double> pct = req.intensityPct() != null ? req.intensityPct() : Map.of();
        Map<String, Object> liveCtrl = extractScheduleLiveControl(req.liveControl(), req.liveStartPct(), req.liveMaxPct());
        List<String> flagNames = extractScheduleFlags(req.flags(), req.k6Flags(), req.httpDebug());

        if ("front".equalsIgnoreCase(req.queuePosition()) || "back".equalsIgnoreCase(req.queuePosition())) {
            ScheduledRunService.QueuePosition pos = "front".equalsIgnoreCase(req.queuePosition())
                    ? ScheduledRunService.QueuePosition.FRONT
                    : ScheduledRunService.QueuePosition.BACK;
            var enq = schedule.enqueueParams(id, req.profileId(), gids, req.count(), env, pct, pos, by, liveCtrl, flagNames);
            return Map.of(
                    "ok", true,
                    "scheduleId", enq.scheduleId(),
                    "runAt", enq.runAt(),
                    "message", "Добавлено в очередь на " + enq.runAt()
            );
        }

        Instant runAt = (req.runAt() != null && !req.runAt().isBlank()) ? Instant.parse(req.runAt().trim()) : null;
        boolean shift = Boolean.TRUE.equals(req.shift());
        long sid = schedule.schedule(id, runAt, gids, req.count(), env, pct, req.profileId(), by, shift, liveCtrl, flagNames);
        return Map.of("ok", true, "scheduleId", sid, "message", "Запуск поставлен в расписание (#" + sid + ")");
    }

    private static Map<String, Object> extractScheduleLiveControl(Object rawLive, Double startPct, Double maxPct) {
        if (rawLive instanceof Map<?, ?> m && !m.isEmpty()) {
            if (Boolean.FALSE.equals(m.get("enabled"))) {
                return null;
            }
            Map<String, Object> out = new LinkedHashMap<>();
            m.forEach((k, v) -> {
                if (k != null && v != null) {
                    out.put(String.valueOf(k), v);
                }
            });
            if (!out.containsKey("startPct") && startPct != null) {
                out.put("startPct", startPct);
            }
            if (!out.containsKey("maxPct") && maxPct != null) {
                out.put("maxPct", maxPct);
            }
            return out;
        }
        if (Boolean.TRUE.equals(rawLive)) {
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("startPct", startPct != null ? startPct : 100.0);
            out.put("maxPct", maxPct != null ? maxPct : 200.0);
            return out;
        }
        return null;
    }

    private static List<String> extractScheduleFlags(List<String> flags, List<String> k6Flags, String httpDebug) {
        List<String> out = new ArrayList<>();
        if (flags != null) {
            out.addAll(flags);
        }
        if (k6Flags != null) {
            for (String f : k6Flags) {
                if (f != null && !out.contains(f)) {
                    out.add(f);
                }
            }
        }
        if ("headers".equalsIgnoreCase(httpDebug)) {
            out.add(K6Flag.HTTP_DEBUG.name());
        } else if ("full".equalsIgnoreCase(httpDebug)) {
            out.add(K6Flag.HTTP_DEBUG_FULL.name());
        }
        return K6Flag.parse(out).stream().map(Enum::name).toList();
    }

    @GetMapping("/runs")
    public Map<String, Object> listRuns(@RequestParam(required = false) Long scriptId,
                                        @RequestParam(required = false) RunStatus status,
                                        @RequestParam(required = false) String group,
                                        @RequestParam(required = false) String q,
                                        @RequestParam(defaultValue = "0") int page,
                                        @RequestParam(defaultValue = "30") int size) {
        Page<Run> p = runs.searchFiltered(scriptId, status, group, q, Math.max(0, page), Math.min(100, Math.max(1, size)));
        List<Run> filteredActive = runs.activeAndQueuedRuns().stream()
                .filter(r -> scriptId == null || scriptId.equals(r.getScriptId()))
                .sorted(Comparator.comparing(Run::getId).reversed())
                .toList();
        List<Map<String, Object>> activeDtos = runViews.views(filteredActive).stream()
                .map(DashboardApiController::toRunViewDto)
                .toList();
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("items", p.getContent().stream().map(DashboardApiController::toRunSummaryDto).toList());
        out.put("activeRuns", activeDtos);
        out.put("counts", runs.groupCounts(scriptId));
        out.put("page", p.getNumber());
        out.put("size", p.getSize());
        out.put("totalElements", p.getTotalElements());
        out.put("totalPages", p.getTotalPages());
        out.put("scripts", scripts.list().stream().map(s -> Map.of("id", s.getId(), "name", s.getName())).toList());
        return out;
    }

    @GetMapping("/runs/compare")
    public Map<String, Object> compareRuns(@RequestParam(defaultValue = "") String ids) {
        List<Long> parsedIds = Arrays.stream(ids.split(","))
                .map(String::trim)
                .filter(s -> !s.isEmpty())
                .map(s -> {
                    try {
                        return Long.parseLong(s);
                    } catch (NumberFormatException e) {
                        return null;
                    }
                })
                .filter(v -> v != null && v > 0)
                .distinct()
                .toList();
        return Map.of("runs", comparison.compare(parsedIds));
    }

    public Map<String, Object> runDetail(Long id) {
        return runDetail(id, false);
    }

    @GetMapping("/runs/{id:\\d+}")
    public Map<String, Object> runDetail(@PathVariable Long id,
                                         @RequestParam(defaultValue = "false") boolean lite) {
        if (lite) {
            ImmutableRunMeta cachedMeta = immutableRunMetaCache.get(id);
            if (cachedMeta != null && jdbc != null && generatorMetrics != null) {
                return buildLiteRunDetailFromJdbc(id, cachedMeta);
            }
        }
        RunViewService.RunView rv = runViews.view(id);
        Run r = rv.run();
        cacheImmutableRunMeta(r, rv);

        Map<String, Object> runDto = DashboardApiController.toRunViewDto(rv);
        Map<String, Object> reportCfg = r.getReportConfig();
        runDto.put("initSec", r.getInitSec());
        runDto.put("k6Flags", r.getRequest() != null ? r.getRequest().get("k6Flags") : null);
        if (!lite) {
            runDto.put("baselineRunId", runs.findBaselineRunId(r));
        }
        runDto.put("isExternallyControlled", rv.canControl());
        runDto.put("liveControl", liveControlDto(r, rv.steps(), orchestrator.liveOpRates(r.getId())));
        runDto.put("reportConfig", reportCfg);

        String grafanaUrl = buildGrafanaUrl(r);

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("run", runDto);
        out.put("reportConfig", reportCfg);
        if (!lite) {
            out.put("snapshot", rv.snapshot());
        }
        out.put("steps", rv.steps());
        if (!lite) {
            out.put("k6Config", r.getK6Config());
        }
        out.put("conclusion", r.getConclusion());
        out.put("conclusionComment", r.getConclusionComment());
        out.put("failurePolicyTitle", r.getFailurePolicy().getTitle());
        out.put("grafanaUrl", grafanaUrl);
        if (!lite) {
            out.put("envRows", ru.k6lab.server.result.ReportFormat.envRows(rv.snapshot().env(), r.getK6Config()));
            out.put("customChecksConfig", results.getEffectiveCustomChecks(r, rv.snapshot()).stream().map(cc -> {
                Map<String, Object> cm = new LinkedHashMap<>();
                cm.put("name", cc.name());
                cm.put("promql", cc.promql());
                cm.put("thresholdText", cc.observationOnly() ? "—" : cc.formatThreshold());
                cm.put("stepSla", cc.stepSla());
                cm.put("autoStop", cc.autoStop());
                cm.put("agg", cc.normalizedAgg());
                cm.put("aggTitle", cc.aggTitle());
                cm.put("aggShort", cc.aggShortTitle());
                if (cc.sourceId() != null) {
                    cm.put("sourceId", cc.sourceId());
                }
                return cm;
            }).toList());
        }
        out.put("generators", mapRunGenerators(rv.generators()));
        return out;
    }

    private void cacheImmutableRunMeta(Run r, RunViewService.RunView rv) {
        if (r == null || r.getId() == null) {
            return;
        }
        double hotThreshold = 80.0;
        RunSnapshot snap = rv.snapshot();
        Object rawMaxCpu = (snap != null && snap.stopCriteria() != null) ? snap.stopCriteria().get("maxCpuPct") : null;
        if (rawMaxCpu instanceof Number n && n.doubleValue() > 0) {
            hotThreshold = n.doubleValue();
        }
        boolean hasWarmup = snap != null && snap.warmup() != null;
        immutableRunMetaCache.put(r.getId(), new ImmutableRunMeta(rv.totalSec(), hotThreshold, hasWarmup));
    }

    private String buildGrafanaUrl(Run r) {
        String tpl = settings.get(ru.k6lab.server.settings.SettingsService.GRAFANA_URL_TPL, "");
        if (!tpl.isBlank() && r.getStartedAt() != null) {
            Instant end = r.getFinishedAt() != null ? r.getFinishedAt() : Instant.now().plusSeconds(60);
            return ru.k6lab.core.util.PromQlTemplate.renderUrl(tpl, r.getStartedAt(), end, r.getId());
        }
        return null;
    }

    private static List<Map<String, Object>> mapRunGenerators(List<RunViewService.GenView> generators) {
        return generators.stream().map(gv -> {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("id", gv.rg().getId());
            m.put("generatorId", gv.rg().getGeneratorId());
            m.put("generatorName", gv.rg().getGeneratorName());
            m.put("status", gv.rg().getStatus().name());
            m.put("k6Status", gv.live() != null ? gv.live().k6Status() : null);
            m.put("exitCode", gv.rg().getExitCode());
            m.put("segment", gv.rg().segment());
            m.put("weight", gv.rg().getWeight());
            m.put("droppedLogLines", gv.rg().getDroppedLogLines());
            m.put("cpu", gv.cpu());
            m.put("memPct", gv.memPct());
            m.put("cpuHot", gv.cpuHot());
            m.put("offline", gv.offline());
            m.put("vus", gv.live() != null ? gv.live().vus() : gv.rg().getLastVus());
            m.put("vusMax", gv.live() != null ? gv.live().vusMax() : null);
            m.put("iterations", gv.live() != null ? gv.live().iterations() : gv.rg().getLastIterations());
            m.put("dropped", gv.live() != null ? gv.live().dropped() : gv.rg().getLastDropped());
            m.put("prepareError", gv.rg().getPrepareError());
            return m;
        }).toList();
    }

    @SuppressWarnings("unchecked")
    private Map<String, Object> buildLiteRunDetailFromJdbc(Long id, ImmutableRunMeta meta) {
        List<Run> rows = jdbc.query("""
                select id, script_id, script_name, script_version_id, status, baseline, degraded, thresholds_failed,
                       failure_policy, stop_reason, error, request::text as req_json,
                       queued_at, planned_start_at, started_at, init_sec, finished_at,
                       conclusion, conclusion_comment, created_by
                from run
                where id = ?
                """, (rs, rn) -> {
            Run r = new Run();
            r.setId(rs.getLong("id"));
            long sid = rs.getLong("script_id");
            r.setScriptId(rs.wasNull() ? null : sid);
            r.setScriptName(rs.getString("script_name"));
            long svid = rs.getLong("script_version_id");
            r.setScriptVersionId(rs.wasNull() ? null : svid);
            r.setStatus(RunStatus.valueOf(rs.getString("status")));
            r.setBaseline(rs.getBoolean("baseline"));
            r.setDegraded(rs.getBoolean("degraded"));
            r.setThresholdsFailed(rs.getBoolean("thresholds_failed"));
            String fp = rs.getString("failure_policy");
            if (fp != null && !fp.isBlank()) {
                r.setFailurePolicy(Run.FailurePolicy.valueOf(fp));
            }
            r.setStopReason(rs.getString("stop_reason"));
            r.setError(rs.getString("error"));
            String reqJson = rs.getString("req_json");
            if (reqJson != null && !reqJson.isBlank() && objectMapper != null) {
                try {
                    Map<String, Object> parsed = objectMapper.readValue(reqJson, Map.class);
                    if (parsed != null) {
                        r.setRequest(parsed);
                    }
                } catch (Exception ignored) {
                }
            }
            java.sql.Timestamp qa = rs.getTimestamp("queued_at");
            java.sql.Timestamp pa = rs.getTimestamp("planned_start_at");
            java.sql.Timestamp sa = rs.getTimestamp("started_at");
            java.sql.Timestamp fa = rs.getTimestamp("finished_at");
            if (qa != null) r.setQueuedAt(qa.toInstant());
            if (pa != null) r.setPlannedStartAt(pa.toInstant());
            if (sa != null) r.setStartedAt(sa.toInstant());
            int initVal = rs.getInt("init_sec");
            r.setInitSec(rs.wasNull() ? null : initVal);
            if (fa != null) r.setFinishedAt(fa.toInstant());
            r.setConclusion(rs.getString("conclusion"));
            r.setConclusionComment(rs.getString("conclusion_comment"));
            r.setCreatedBy(rs.getString("created_by"));
            return r;
        }, id);
        if (rows.isEmpty()) {
            throw new IllegalArgumentException("Запуск не найден");
        }
        Run r = rows.get(0);
        List<ru.k6lab.server.run.RunStep> steps = runs.stepsOf(id);
        List<ru.k6lab.server.run.RunGenerator> assignedGens = runs.generatorsOf(id);
        var live = orchestrator.liveGenerators(id);
        Instant viewNow = Instant.now();
        boolean showLiveTelemetry = !r.getStatus().isTerminal() && r.getStatus() != RunStatus.QUEUED;
        double hotThreshold = meta.cpuHotThreshold();
        List<RunViewService.GenView> genViews = assignedGens.stream().map(rg -> {
            var lg = live.stream()
                    .filter(l -> l.generatorId() == (rg.getGeneratorId() == null ? -1 : rg.getGeneratorId()))
                    .findFirst()
                    .orElse(null);
            boolean genOffline = lg != null && lg.offline();
            var m = (showLiveTelemetry && !genOffline && rg.getGeneratorId() != null)
                    ? generatorMetrics.latest(rg.getGeneratorId())
                    : null;
            boolean fresh = m != null && m.ts() != null && Math.abs(java.time.Duration.between(m.ts(), viewNow).getSeconds()) <= 45;
            Double cpu = fresh ? m.hb().cpuPct() : null;
            Double mem = (!fresh || m.hb().ramTotalBytes() == 0) ? null : 100.0 * m.hb().ramUsedBytes() / m.hb().ramTotalBytes();
            return new RunViewService.GenView(rg, lg, cpu, mem, cpu != null && cpu > hotThreshold, genOffline);
        }).toList();

        long total = meta.totalSec();
        long elapsed = 0;
        Integer current = null;
        String phase = null;
        boolean initializing = false;
        long initElapsed = 0;
        boolean promConfigured = settings.prometheus().configured();
        if (r.getPlannedStartAt() != null && !r.getStatus().isTerminal() && r.getStatus() != RunStatus.QUEUED) {
            Instant now = Instant.now();
            elapsed = Math.max(0, java.time.Duration.between(r.getPlannedStartAt(), now).getSeconds());
            boolean loadSeen = live.stream().anyMatch(l -> l.vus() > 0 || l.iterations() > 0);
            if (r.getStatus() == RunStatus.RUNNING && r.getInitSec() == null && elapsed >= 15 && promConfigured && !loadSeen) {
                initializing = true;
                initElapsed = elapsed;
                elapsed = 0;
            }
            for (ru.k6lab.server.run.RunStep s : steps) {
                if (!now.isBefore(s.getRampStartAt()) && now.isBefore(s.getHoldEndAt())) {
                    current = s.getStepNo();
                    phase = initializing
                            ? "инициализация скрипта"
                            : now.isBefore(s.getHoldStartAt())
                                    ? (meta.hasWarmup() && s.getStepNo() == 1 ? "прогрев" : "разгон")
                                    : "удержание";
                }
            }
        } else if (r.getStartedAt() != null && r.getFinishedAt() != null) {
            elapsed = java.time.Duration.between(
                    r.getPlannedStartAt() != null ? r.getPlannedStartAt() : r.getStartedAt(),
                    r.getFinishedAt()
            ).getSeconds();
        }
        int pct = total <= 0 ? 0 : (int) Math.min(100, Math.round(100.0 * elapsed / total));
        if (r.getStatus() == RunStatus.FINISHED) {
            pct = 100;
        }
        boolean active = r.getStatus().isActive() || r.getStatus() == RunStatus.QUEUED;
        boolean canControl = r.getStatus() == RunStatus.RUNNING && orchestrator.supportsControl(id);
        RunViewService.RunView rv = new RunViewService.RunView(
                r, RunSnapshot.EMPTY, genViews, steps, current, phase, elapsed, total, pct,
                active, canControl, orchestrator.isActive(id), initializing, initElapsed
        );

        Map<String, Object> runDto = DashboardApiController.toRunViewDto(rv);
        Map<String, Object> reportCfg = r.getReportConfig();
        runDto.put("initSec", r.getInitSec());
        runDto.put("k6Flags", r.getRequest() != null ? r.getRequest().get("k6Flags") : null);
        runDto.put("isExternallyControlled", rv.canControl());
        runDto.put("liveControl", liveControlDto(r, steps, orchestrator.liveOpRates(id)));
        runDto.put("reportConfig", reportCfg);

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("run", runDto);
        out.put("reportConfig", reportCfg);
        out.put("steps", steps);
        out.put("conclusion", r.getConclusion());
        out.put("conclusionComment", r.getConclusionComment());
        out.put("failurePolicyTitle", r.getFailurePolicy().getTitle());
        out.put("grafanaUrl", buildGrafanaUrl(r));
        out.put("generators", mapRunGenerators(genViews));
        return out;
    }

    @PostMapping("/runs/{id}/requeue")
    public Map<String, Object> requeueRun(@PathVariable Long id,
                                          @RequestBody(required = false) Map<String, String> body,
                                          Principal user) {
        String posStr = body != null ? body.getOrDefault("position", "back") : "back";
        ScheduledRunService.QueuePosition pos = "front".equalsIgnoreCase(posStr)
                ? ScheduledRunService.QueuePosition.FRONT
                : ScheduledRunService.QueuePosition.BACK;
        var res = schedule.requeueRun(id, pos, user != null ? user.getName() : "system");
        String where = pos == ScheduledRunService.QueuePosition.FRONT
                ? "в начало очереди (после текущего запуска)"
                : "в конец очереди";
        String shifted = res.shiftedCount() > 0 ? ", сдвинуто ожидающих записей: " + res.shiftedCount() : "";
        String msg = "Прогон #" + id + " («" + res.title() + "») добавлен " + where
                + " (#" + res.scheduleId() + " · старт " + new ru.k6lab.server.result.ReportFormat().dt(res.runAt()) + shifted + ")";
        return Map.of(
                "ok", true,
                "scheduleId", res.scheduleId(),
                "runAt", res.runAt(),
                "shiftedCount", res.shiftedCount(),
                "message", msg
        );
    }

    public Map<String, Object> runLogs(Long id, int limit, Long generatorId, Long afterId) {
        return runLogs(id, limit, generatorId, afterId, null);
    }

    @GetMapping("/runs/{id}/logs")
    public Map<String, Object> runLogs(@PathVariable Long id,
                                       @RequestParam(defaultValue = "400") int limit,
                                       @RequestParam(required = false) Long generatorId,
                                       @RequestParam(required = false) Long afterId,
                                       @RequestParam(required = false) String level) {
        List<RunLogService.Row> rows = runLogs.tail(id, Math.min(2000, Math.max(50, limit)), generatorId, afterId, level);
        var mapped = rows.stream()
                .map(r -> {
                    Map<String, Object> lm = new LinkedHashMap<>();
                    lm.put("id", r.id());
                    lm.put("ts", r.ts());
                    lm.put("generatorId", r.generatorId() != null ? r.generatorId() : 0L);
                    lm.put("level", r.level() != null ? r.level() : "INFO");
                    lm.put("line", r.line() != null ? r.line() : "");
                    return lm;
                })
                .toList();
        return Map.of("lines", mapped);
    }

    @GetMapping(value = "/runs/{id}/metrics/history", produces = MediaType.APPLICATION_JSON_VALUE)
    public String runMetricsHistory(@PathVariable Long id,
                                    @RequestParam(required = false) Long afterTs) {
        List<String> live = broadcaster.metricsHistory(id);
        try {
            live = history.completeAfter(runs.get(id), live, afterTs);
        } catch (IllegalArgumentException e) {
            if (afterTs != null && afterTs > 0) {
                live = List.of();
            }
        }
        List<String> clean = live.stream().filter(s -> s != null && !s.isBlank()).toList();
        return "[" + String.join(",", clean) + "]";
    }

    @PostMapping("/runs/{id}/baseline")
    public Map<String, Object> setBaseline(@PathVariable Long id,
                                           @RequestBody(required = false) Map<String, Object> body) {
        boolean next = body == null || !body.containsKey("baseline") || Boolean.TRUE.equals(body.get("baseline"));
        Run updated = runs.setBaseline(id, next);
        Map<String, Object> res = new LinkedHashMap<>();
        res.put("ok", true);
        res.put("baseline", updated.isBaseline());
        res.put("baselineRunId", runs.findBaselineRunId(updated));
        return res;
    }

    @GetMapping(value = "/runs/{id}/report.md", produces = "text/markdown;charset=UTF-8")
    public ResponseEntity<byte[]> reportMarkdown(@PathVariable Long id,
                                                 @RequestParam(defaultValue = "false") boolean inline,
                                                 @RequestParam(required = false) Long fromOffset,
                                                 @RequestParam(required = false) Long toOffset,
                                                 @RequestParam(required = false) String preset,
                                                 @RequestParam(required = false) Integer stepNo,
                                                 @RequestParam(required = false) Integer fromStepNo,
                                                 @RequestParam(required = false) Integer toStepNo,
                                                 @RequestParam(defaultValue = "false") boolean stepHoldOnly,
                                                 @RequestParam(required = false) String startIso,
                                                 @RequestParam(required = false) String endIso,
                                                 @RequestParam(required = false) String title,
                                                 @RequestParam(required = false) String sections) {
        Run run = runs.get(id);
        var win = reports.resolveRange(run, new ru.k6lab.server.result.ReportService.RangeRequest(
                preset, stepNo, fromStepNo, toStepNo, stepHoldOnly, startIso, endIso, fromOffset, toOffset));
        List<String> parsedSections = (sections == null || sections.isBlank())
                ? null
                : Arrays.stream(sections.split(",")).map(String::trim).filter(s -> !s.isEmpty()).toList();
        var cfg = (title != null || parsedSections != null)
                ? ru.k6lab.server.result.ReportService.buildExportConfig(
                run, title, parsedSections, null, null, null, null, null, null, win.startOffsetSec(), win.endOffsetSec())
                : null;
        byte[] body = reports.renderMarkdown(id, cfg, win.startOffsetSec(), win.endOffsetSec()).getBytes(StandardCharsets.UTF_8);
        ResponseEntity.BodyBuilder b = ResponseEntity.ok()
                .contentType(new MediaType("text", "markdown", StandardCharsets.UTF_8));
        if (!inline) {
            b.header(HttpHeaders.CONTENT_DISPOSITION,
                    ContentDisposition.attachment().filename("run-" + id + "-report.md").build().toString());
        }
        return b.body(body);
    }

    @PostMapping("/runs/{id}/stop")
    public Map<String, Object> stop(@PathVariable Long id) {
        orchestrator.stop(id, "остановлено пользователем");
        return Map.of("ok", true);
    }

    @PostMapping("/runs/{id}/abort")
    public Map<String, Object> abort(@PathVariable Long id) {
        orchestrator.abort(id);
        return Map.of("ok", true);
    }

    @PostMapping("/runs/{id}/control")
    public Map<String, Object> control(@PathVariable Long id, @RequestBody ControlPayload req) {
        orchestrator.control(id, req.action(), req.vus());
        return Map.of("ok", true);
    }

    /** Живое управление интенсивностью: общий уровень в % от плана ИЛИ пометодно (opRates/opPcts) — новая ступень в отчёте. */
    @PostMapping("/runs/{id}/level")
    public Map<String, Object> setLevel(@PathVariable Long id, @RequestBody LevelPayload req, Principal user) {
        if (req == null) {
            throw new IllegalArgumentException("Укажите levelPct или opRates / opPcts");
        }
        String who = user != null ? user.getName() : "system";
        boolean hasOp = (req.opRates() != null && !req.opRates().isEmpty())
                || (req.opPcts() != null && !req.opPcts().isEmpty());
        RunOrchestrator.LevelChange ch;
        if (hasOp) {
            ch = orchestrator.setOpRates(id, req.opRates(), req.opPcts(), who);
        } else if (req.levelPct() != null) {
            ch = orchestrator.setLevel(id, req.levelPct(), who);
        } else {
            throw new IllegalArgumentException("Укажите уровень интенсивности levelPct или карту операций opRates / opPcts");
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("levelPct", ch.appliedPct());
        out.put("vus", ch.vus());
        out.put("stepNo", ch.stepNo());
        out.put("targetRatePerSec", ch.targetRatePerSec());
        out.put("opRates", ch.opRates());
        return out;
    }

    /** Состояние живого управления для страницы запуска (null - обычный запуск). */
    static Map<String, Object> liveControlDto(Run r, List<ru.k6lab.server.run.RunStep> steps, Map<String, Double> liveRates) {
        var plan = RunService.livePlan(r);
        if (plan == null) {
            return null;
        }
        double level = r.getRequest().get(RunService.LIVE_KEY) instanceof Map<?, ?> m && m.get("startPct") instanceof Number n
                ? plan.levelFor(plan.vusFor(n.doubleValue())) : 100;
        Map<String, Double> effectiveRates = liveRates;
        if (steps != null && !steps.isEmpty()) {
            ru.k6lab.server.run.RunStep lastStep = steps.stream()
                    .max(Comparator.comparingInt(ru.k6lab.server.run.RunStep::getStepNo))
                    .get();
            level = lastStep.getLevelPct();
            if ((effectiveRates == null || effectiveRates.isEmpty())
                    && lastStep.getOpRates() != null && !lastStep.getOpRates().isEmpty()) {
                effectiveRates = lastStep.getOpRates();
            }
        }
        final double effLevel = level;
        List<Map<String, Object>> opDtos = new ArrayList<>();
        double totalCurrentRate = 0.0;
        for (var o : plan.ops()) {
            double curRate = effectiveRates != null && effectiveRates.containsKey(o.name())
                    ? effectiveRates.get(o.name())
                    : Math.round(o.ratePerSec() * effLevel / 100.0 * 1000.0) / 1000.0;
            totalCurrentRate += curRate;
            double curPct = o.ratePerSec() > 0 ? Math.round(curRate / o.ratePerSec() * 1000.0) / 10.0 : 0;
            Map<String, Object> om = new LinkedHashMap<>();
            om.put("name", o.name());
            om.put("ratePerSec", o.ratePerSec());
            om.put("currentRatePerSec", curRate);
            om.put("currentPct", curPct);
            opDtos.add(om);
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("levelPct", effLevel);
        out.put("maxPct", plan.maxPct());
        out.put("maxRatePerSec", plan.maxRatePerSec());
        out.put("vus", plan.vusFor(effLevel));
        out.put("vusAt100", plan.vusAt100());
        out.put("maxVus", plan.maxVus());
        out.put("pacingMs", plan.pacingMs());
        out.put("totalRatePerSec", plan.totalRatePerSec());
        out.put("targetRatePerSec", effectiveRates != null && !effectiveRates.isEmpty()
                ? Math.round(totalCurrentRate * 1000.0) / 1000.0
                : plan.totalRatePerSec() * effLevel / 100.0);
        out.put("stepPct", plan.vusAt100() > 0 ? Math.round(1000.0 / plan.vusAt100()) / 10.0 : 100);
        out.put("ops", opDtos);
        return out;
    }

    @GetMapping("/runs/{id}/results")
    public Map<String, Object> runResults(@PathVariable Long id,
                                          @RequestParam(defaultValue = "false") boolean refresh,
                                          @RequestParam(defaultValue = "true") boolean includeCharts,
                                          @RequestParam(required = false) Boolean skipWarmup,
                                          @RequestParam(required = false) String warmup,
                                          @RequestParam(required = false) String time,
                                          @RequestParam(required = false) String sort,
                                          @RequestParam(required = false) String dir,
                                          @RequestParam(required = false) Long fromOffset,
                                          @RequestParam(required = false) Long toOffset) {
        Run run = runs.get(id);
        boolean terminal = run.getStatus().isTerminal();
        boolean livePreview = !terminal && (run.getStatus() == RunStatus.RUNNING || run.getStatus() == RunStatus.STOPPING);
        var win = reports.resolveWindow(run, fromOffset, toOffset);
        ResultData data;
        if (win.shifted() && win.start() != null) {
            data = results.getForWindow(id, win.start(), win.end(), refresh);
        } else if (terminal) {
            data = refresh ? results.compute(id) : results.getOrCompute(id);
        } else if (livePreview) {
            data = results.preview(id, refresh);
        } else {
            data = results.load(id).orElse(null);
        }

        RunSnapshot snap = runs.snapshot(run);
        long warmSec = ru.k6lab.server.result.ReportService.warmupSec(snap);
        Boolean effAbs = time == null || time.isBlank() ? null
                : ("abs".equalsIgnoreCase(time.trim()) ? Boolean.TRUE : ("rel".equalsIgnoreCase(time.trim()) ? Boolean.FALSE : null));
        Boolean effSkip = parseWarmupParam(warmup, skipWarmup);
        ru.k6lab.server.result.ChartStyle.SortBy effSort = parseSortByParam(sort);
        ru.k6lab.server.result.ChartStyle.SortDir effDir = parseSortDirParam(dir);

        ru.k6lab.server.result.ReportConfig reportCfg = ru.k6lab.server.result.ReportConfig.fromRun(run);
        List<Map<String, Object>> charts = List.of();
        List<Map<String, Object>> chartsMeta;
        if (includeCharts && data != null && data.prometheusOk()) {
            try {
                var imgs = reports.allChartsForEditor(run, snap, data, effAbs, effSort, effDir, effSkip, fromOffset, toOffset);
                charts = imgs.stream().map(im -> {
                    Map<String, Object> cm = new LinkedHashMap<>();
                    cm.put("category", im.category());
                    cm.put("title", im.title());
                    cm.put("dataUri", im.dataUri());
                    cm.put("included", im.included());
                    return cm;
                }).toList();
            } catch (RuntimeException | LinkageError | InternalError | java.awt.AWTError e) {
                // графики не должны ронять экран итогов (например, на сервере без шрифтов для headless AWT)
                org.slf4j.LoggerFactory.getLogger(RunApiController.class).warn("Run {}: графики отчёта не построены: {}", id, e.toString());
            }
            chartsMeta = !charts.isEmpty()
                    ? charts.stream().map(cm -> {
                        Map<String, Object> mm = new LinkedHashMap<>();
                        mm.put("category", cm.get("category"));
                        mm.put("title", cm.get("title"));
                        mm.put("included", cm.get("included"));
                        return mm;
                    }).toList()
                    : buildChartsMeta(run, snap, data, reportCfg);
        } else {
            chartsMeta = buildChartsMeta(run, snap, data, reportCfg);
        }

        Map<String, Object> maxMeta = null;
        if (data != null) {
            var mc = data.maxCapacity();
            if (mc != null) {
                Map<String, Object> mm = new LinkedHashMap<>();
                mm.put("headline", mc.headline());
                mm.put("detail", mc.detail());
                mm.put("css", mc.css());
                mm.put("allPassed", mc.allPassed());
                mm.put("confirmedStepNo", mc.confirmedStep() != null ? mc.confirmedStep().stepNo() : null);
                mm.put("firstFailedStepNo", mc.firstFailedStep() != null ? mc.firstFailedStep().stepNo() : null);
                maxMeta = mm;
            }
        }

        Map<String, Object> winDto = new LinkedHashMap<>();
        winDto.put("baseStart", win.baseStart());
        winDto.put("baseEnd", win.baseEnd());
        winDto.put("start", win.start());
        winDto.put("end", win.end());
        winDto.put("startOffsetSec", win.startOffsetSec());
        winDto.put("endOffsetSec", win.endOffsetSec());
        winDto.put("shifted", win.shifted());
        winDto.put("durationSec", win.durationSec());
        winDto.put("durationLabel", win.durationLabel());
        winDto.put("shiftLabel", win.shiftLabel());

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("terminal", terminal);
        out.put("livePreview", livePreview);
        out.put("defaultTitle", ru.k6lab.server.result.ReportService.defaultTitle(run));
        out.put("reportConfig", reportCfg.toMap());
        out.put("reportWindow", winDto);
        out.put("warmupSec", warmSec);
        out.put("conclusions", CONCLUSIONS);
        out.put("conclusion", run.getConclusion());
        out.put("conclusionComment", run.getConclusionComment());
        out.put("data", data);
        out.put("maxSummary", maxMeta);
        out.put("charts", charts);
        out.put("chartsMeta", chartsMeta);
        return out;
    }

    /**
     * Формирует легковесный список заголовков и категорий графиков прогона без выполнения PromQL и Java2D рендера PNG
     * (для конструктора экспорта отчёта при {@code includeCharts=false}).
     */
    private List<Map<String, Object>> buildChartsMeta(Run run, RunSnapshot snap, ResultData data,
                                                      ru.k6lab.server.result.ReportConfig cfg) {
        List<Map<String, Object>> out = new ArrayList<>();
        List<String> k6Ops = new ArrayList<>();
        if (snap != null && snap.operations() != null) {
            for (RunSnapshot.OpInfo op : snap.operations()) {
                if (op != null && op.enabled() && op.name() != null && !op.name().isBlank()) {
                    k6Ops.add(op.name());
                }
            }
        }
        if (k6Ops.isEmpty() && data != null && data.steps() != null) {
            for (ResultData.StepRow s : data.steps()) {
                if (s != null && s.ops() != null && !s.ops().isEmpty()) {
                    for (ResultData.OpRow op : s.ops()) {
                        if (op != null && op.operation() != null && !op.operation().isBlank()) {
                            k6Ops.add(op.operation());
                        }
                    }
                    break;
                }
            }
        }
        if (!k6Ops.isEmpty()) {
            out.add(chartMetaEntry("k6", "Интенсивность: факт и план", cfg));
            for (String op : k6Ops) {
                out.add(chartMetaEntry("k6", "Время ответа: " + op, cfg));
            }
            out.add(chartMetaEntry("k6", "Ошибки", cfg));
        }

        if (data != null && data.isStepTest() && data.steps() != null) {
            List<ResultData.StepRow> executedSteps = data.steps().stream()
                    .filter(s -> !"NOT_RUN".equals(s.status()) && s.ops() != null && !s.ops().isEmpty())
                    .toList();
            if (executedSteps.size() >= 2) {
                List<String> stepOps = executedSteps.get(0).ops().stream()
                        .map(ResultData.OpRow::operation)
                        .filter(n -> n != null && !n.isBlank())
                        .toList();
                for (String op : stepOps) {
                    out.add(chartMetaEntry("steps", "Время ответа: " + op, cfg));
                }
                out.add(chartMetaEntry("steps", "Выполнение плана по интенсивности", cfg));
                out.add(chartMetaEntry("steps", "Ошибки", cfg));
            }
        }

        java.util.Set<String> existingCustomLower = new java.util.HashSet<>();
        if (run != null && run.getScriptId() != null && chartTemplateStore != null) {
            Map<String, String> scriptVars = chartVariableStore != null
                    ? chartVariableStore.map(run.getScriptId())
                    : Map.of();
            for (ru.k6lab.server.result.ChartTemplateStore.Template t : chartTemplateStore.enabled(run.getScriptId())) {
                Map<String, String> mergedVars = new LinkedHashMap<>(scriptVars);
                if (t.variables() != null) {
                    mergedVars.putAll(t.variables());
                }
                String renderedTitle = renderChartTitle(t.name(), mergedVars);
                existingCustomLower.add(t.name().strip().toLowerCase(java.util.Locale.ROOT));
                existingCustomLower.add(renderedTitle.strip().toLowerCase(java.util.Locale.ROOT));
                out.add(chartMetaEntry("custom", renderedTitle, cfg));
            }
        }

        List<ru.k6lab.core.analysis.StepAnalysis.CustomCheck> effectiveChecks = results.getEffectiveCustomChecks(run, snap);
        if (!effectiveChecks.isEmpty()) {
            Map<String, String> runVars = results.varsForRun(run, snap);
            for (ru.k6lab.core.analysis.StepAnalysis.CustomCheck cc : effectiveChecks) {
                if (cc == null || cc.promql() == null || cc.promql().isBlank()) {
                    continue;
                }
                String renderedTitle = renderChartTitle(cc.name(), runVars);
                if (existingCustomLower.contains(renderedTitle.strip().toLowerCase(java.util.Locale.ROOT))) {
                    continue;
                }
                String chartTitle = cc.observationOnly()
                        ? renderedTitle
                        : renderedTitle + " (SLA " + cc.formatThreshold() + ")";
                out.add(chartMetaEntry("sla", chartTitle, cfg));
            }
        }
        return out;
    }

    private static Map<String, Object> chartMetaEntry(String category, String title,
                                                      ru.k6lab.server.result.ReportConfig cfg) {
        Map<String, Object> cm = new LinkedHashMap<>();
        cm.put("category", category);
        cm.put("title", title);
        cm.put("included", cfg == null || cfg.isChartIncluded(title));
        return cm;
    }

    private static String renderChartTitle(String rawName, Map<String, String> vars) {
        if (rawName == null || rawName.isEmpty()) {
            return "";
        }
        if (vars == null || vars.isEmpty() || (rawName.indexOf('$') < 0 && !rawName.contains("[["))) {
            return rawName;
        }
        Map<String, String> shown = new LinkedHashMap<>();
        vars.forEach((k, v) -> {
            if (k != null && v != null && !v.contains("{")) {
                shown.put(k, (".*".equals(v) || "$__all".equals(v)) ? "все" : v);
            }
        });
        String cur = rawName;
        for (int pass = 0; pass < 2; pass++) {
            java.util.regex.Matcher m = CHART_VAR_PATTERN.matcher(cur);
            StringBuilder sb = new StringBuilder();
            boolean changed = false;
            while (m.find()) {
                String name = m.group(1) != null ? m.group(1) : (m.group(2) != null ? m.group(2) : m.group(3));
                String rep = null;
                if ("__all".equals(name)) {
                    rep = "все";
                } else if (name != null && shown.containsKey(name)) {
                    rep = shown.get(name);
                }
                if (rep != null) {
                    m.appendReplacement(sb, java.util.regex.Matcher.quoteReplacement(rep));
                    changed = true;
                } else {
                    m.appendReplacement(sb, java.util.regex.Matcher.quoteReplacement(m.group()));
                }
            }
            m.appendTail(sb);
            cur = sb.toString();
            if (!changed || (cur.indexOf('$') < 0 && !cur.contains("[["))) {
                break;
            }
        }
        return cur;
    }

    @PostMapping("/runs/{id}/conclusion")
    public Map<String, Object> saveConclusion(@PathVariable Long id, @RequestBody ConclusionPayload req) {
        runs.setReportDetails(id, req.conclusion(), req.comment(), req.reportConfig());
        return Map.of("ok", true, "reportConfig", ru.k6lab.server.result.ReportConfig.fromRun(runs.get(id)).toMap());
    }

    @PostMapping("/runs/{id}/report-config")
    public Map<String, Object> saveReportConfig(@PathVariable Long id, @RequestBody Map<String, Object> req) {
        runs.setReportConfigOnly(id, req);
        return Map.of("ok", true, "reportConfig", ru.k6lab.server.result.ReportConfig.fromRun(runs.get(id)).toMap());
    }

    private static Boolean parseWarmupParam(String warmup, Boolean legacySkipWarmup) {
        if (warmup != null && !warmup.isBlank()) {
            String v = warmup.trim().toLowerCase(java.util.Locale.ROOT);
            if ("skip".equals(v) || "after".equals(v) || "true".equals(v) || "1".equals(v)) return Boolean.TRUE;
            if ("include".equals(v) || "all".equals(v) || "false".equals(v) || "0".equals(v)) return Boolean.FALSE;
        }
        return legacySkipWarmup;
    }

    private static ru.k6lab.server.result.ChartStyle.SortBy parseSortByParam(String s) {
        if (s == null || s.isBlank()) return null;
        try {
            return ru.k6lab.server.result.ChartStyle.SortBy.valueOf(s.trim().toUpperCase(java.util.Locale.ROOT));
        } catch (IllegalArgumentException e) {
            return null;
        }
    }

    private static ru.k6lab.server.result.ChartStyle.SortDir parseSortDirParam(String s) {
        if (s == null || s.isBlank()) return null;
        try {
            return ru.k6lab.server.result.ChartStyle.SortDir.valueOf(s.trim().toUpperCase(java.util.Locale.ROOT));
        } catch (IllegalArgumentException e) {
            return null;
        }
    }

    private static Map<String, Object> summaryOf(String title, RunPlan p, Map<String, String> env, List<String> opNames) {
        int dur = 0;
        if (p.config() != null) {
            long span = ConfigDuration.of(p.config()).totalSec();
            if (span > 0) dur = (int) Math.min(Integer.MAX_VALUE, span);
        }
        if (dur == 0 && p.steps() != null) {
            dur = p.steps().stream().mapToInt(StepPlan::totalSec).sum();
        }
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("title", title);
        m.put("durationSec", dur);
        m.put("env", env != null ? env : Map.of());
        m.put("envText", LoadForm.formatKv(env != null ? env : Map.of()));
        m.put("opNames", opNames);
        m.put("errors", p.errors());
        m.put("ops", p.operations().stream().map(o -> Map.of(
                "name", o.getName(),
                "execFn", o.getExecFn(),
                "ratePerSec", o.getRatePerSec(),
                "executor", o.getExecutor(),
                "slaPercentile", o.getSlaPercentile(),
                "slaThresholdMs", o.getSlaThresholdMs()
        )).toList());
        return m;
    }

    private ru.k6lab.server.git.GitRepo safeRepo(Long repoId) {
        try {
            return gitRepos.get(repoId);
        } catch (RuntimeException e) {
            return null;
        }
    }
}
