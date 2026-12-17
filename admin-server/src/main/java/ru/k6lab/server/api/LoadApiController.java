package ru.k6lab.server.api;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.multipart.MultipartFile;
import ru.k6lab.core.util.ZipUtil;
import ru.k6lab.server.git.GitRepoService;
import ru.k6lab.server.load.K6ConfigOverrides;
import ru.k6lab.server.load.LoadForm;
import ru.k6lab.server.load.LoadJson;
import ru.k6lab.server.load.LoadOperation;
import ru.k6lab.server.load.LoadProfileStore;
import ru.k6lab.server.load.LoadService;
import ru.k6lab.server.load.ProfileImportService;
import ru.k6lab.server.load.RunPlan;
import ru.k6lab.server.load.RunPlanner;
import ru.k6lab.server.result.ChartTemplateStore;
import ru.k6lab.server.result.ChartVariableStore;
import ru.k6lab.server.schedule.ScheduledRunService;
import ru.k6lab.server.script.AdminHelper;
import ru.k6lab.server.script.K6Tool;
import ru.k6lab.server.script.Script;
import ru.k6lab.server.script.ScriptService;
import ru.k6lab.server.secret.Secret;
import ru.k6lab.server.secret.SecretService;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.Principal;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;

/** REST API конструктора нагрузки и профилей для React SPA. */
@RestController
@RequestMapping("/api/v1/scripts/{id}/load")
public class LoadApiController {

    private static final ObjectMapper MAPPER = new ObjectMapper();
    static final int MAX_IMPORT_BYTES = 10 * 1024 * 1024;

    static String readBoundedImportJson(String json, MultipartFile file) throws IOException {
        if (file != null && !file.isEmpty()) {
            if (file.getSize() > MAX_IMPORT_BYTES) {
                throw new IllegalArgumentException("Размер JSON для импорта не должен превышать 10 МБ");
            }
            try (var in = file.getInputStream()) {
                byte[] bytes = in.readNBytes(MAX_IMPORT_BYTES + 1);
                if (bytes.length > MAX_IMPORT_BYTES) {
                    throw new IllegalArgumentException("Размер JSON для импорта не должен превышать 10 МБ");
                }
                return new String(bytes, StandardCharsets.UTF_8);
            }
        }
        if (json != null && json.length() > MAX_IMPORT_BYTES) {
            throw new IllegalArgumentException("Размер JSON для импорта не должен превышать 10 МБ");
        }
        return json;
    }

    private final ScriptService scripts;
    private final GitRepoService gitRepos;
    private final LoadService load;
    private final RunPlanner planner;
    private final SecretService secrets;
    private final K6Tool k6;
    private final AdminHelper helper;
    private final LoadProfileStore profiles;
    private final ProfileImportService profileImport;
    private final ScheduledRunService scheduledRuns;
    private final ChartTemplateStore chartTemplates;
    private final ChartVariableStore chartVariables;

    public LoadApiController(ScriptService scripts, GitRepoService gitRepos, LoadService load,
                             RunPlanner planner, SecretService secrets, K6Tool k6,
                             AdminHelper helper, LoadProfileStore profiles,
                             ProfileImportService profileImport, ScheduledRunService scheduledRuns,
                             ChartTemplateStore chartTemplates, ChartVariableStore chartVariables) {
        this.scripts = scripts;
        this.gitRepos = gitRepos;
        this.load = load;
        this.planner = planner;
        this.secrets = secrets;
        this.k6 = k6;
        this.helper = helper;
        this.profiles = profiles;
        this.profileImport = profileImport;
        this.scheduledRuns = scheduledRuns;
        this.chartTemplates = chartTemplates;
        this.chartVariables = chartVariables;
    }

    public record SaveLoadPayload(LoadForm form, Map<String, String> env, String baseWarmupDuration,
                                  Boolean baseOverrideEnv, Boolean baseOverrideStop, Boolean baseOverrideSla,
                                  Boolean baseOverrideWarmup, Boolean baseOverrideData, Boolean baseOverrideGenerators,
                                  String mode, List<Long> targetProfileIds) {
    }

    public record SaveProfilePayload(String profileName, String folder, Long profileId, LoadForm form, Map<String, String> env,
                                     String baseWarmupDuration) {
    }

    public record IdsPayload(List<Long> ids) {
    }

    public record MoveFolderPayload(List<Long> ids, String folder) {
    }

    public record RenameFolderPayload(String oldFolder, String newFolder) {
    }

    public record RenamePayload(String name, String folder) {
    }

    public record ConfigPayload(String config) {
    }

    @GetMapping
    public Map<String, Object> getLoad(@PathVariable Long id,
                                       @RequestParam(required = false) Long profile,
                                       @RequestParam(required = false) Integer generators) {
        Script s = scripts.get(id);
        LoadForm f = load.toForm(id);
        Long loadedProfileId = null;
        String loadedProfileName = null;
        if (profile != null) {
            var p = profiles.find(id, profile)
                    .orElseThrow(() -> new IllegalArgumentException("Профиль не найден"));
            f = LoadJson.fromJson(p.data());
            load.filterAndCompleteForActiveVersion(id, f);
            LoadService.populateWarmupDurationFromOps(f);
            loadedProfileId = p.id();
            loadedProfileName = p.name();
        }
        int gens = Math.max(1, generators != null ? generators : (f.getGeneratorCount() != null ? f.getGeneratorCount() : s.getGeneratorCount()));
        return buildLoadState(s, f, gens, loadedProfileId, loadedProfileName);
    }

    @PostMapping
    public Map<String, Object> saveBase(@PathVariable Long id, @RequestBody SaveLoadPayload req) {
        Script s = scripts.get(id);
        LoadForm f = prepareForm(req.form(), req.env(), req.baseWarmupDuration());
        f.setBaseProfileActive(false);
        load.save(id, f);
        int gens = Math.max(1, f.getGeneratorCount() != null ? f.getGeneratorCount() : s.getGeneratorCount());
        Map<String, Object> state = buildLoadState(scripts.get(id), load.toForm(id), gens, null, null);
        state.put("ok", true);
        state.put("message", "Нагрузка сохранена");
        return state;
    }

    @PostMapping("/apply-base")
    public Map<String, Object> applyBase(@PathVariable Long id, @RequestBody SaveLoadPayload req, Principal user) {
        LoadForm f = prepareForm(req.form(), req.env(), req.baseWarmupDuration());
        boolean envFlag = Boolean.TRUE.equals(req.baseOverrideEnv());
        boolean stopFlag = Boolean.TRUE.equals(req.baseOverrideStop());
        boolean slaFlag = Boolean.TRUE.equals(req.baseOverrideSla());
        boolean warmupFlag = Boolean.TRUE.equals(req.baseOverrideWarmup());
        boolean dataFlag = Boolean.TRUE.equals(req.baseOverrideData());
        boolean gensFlag = Boolean.TRUE.equals(req.baseOverrideGenerators());

        f.setBaseOverrideEnv(envFlag);
        f.setBaseOverrideStop(stopFlag);
        f.setBaseOverrideSla(slaFlag);
        f.setBaseOverrideWarmup(warmupFlag);
        f.setBaseOverrideData(dataFlag);
        f.setBaseOverrideGenerators(gensFlag);

        LoadService.SyncMode syncMode = "REPLACE".equalsIgnoreCase(req.mode() == null ? "" : req.mode().strip())
                ? LoadService.SyncMode.REPLACE
                : LoadService.SyncMode.MERGE;
        LoadService.BaseSyncOptions syncOpts = new LoadService.BaseSyncOptions(
                envFlag,
                stopFlag,
                slaFlag,
                warmupFlag,
                dataFlag,
                gensFlag,
                syncMode,
                req.targetProfileIds()
        );
        if (!syncOpts.hasAnySection()) {
            throw new IllegalArgumentException("Выберите хотя бы один раздел для отправки в профили");
        }
        f.setBaseConfigSubmitted(true);
        f.setBaseProfileActive(false);
        load.save(id, f);
        int totalProfiles = profiles.list(id).size();
        var syncRes = load.syncBaseToProfilesDetailed(id, f, syncOpts, user != null ? user.getName() : "system");
        int updated = syncRes.updated();
        Script s = scripts.get(id);
        Map<String, Object> state = buildLoadState(s, load.toForm(id), s.getGeneratorCount(), null, null);
        state.put("ok", true);
        state.put("syncErrors", syncRes.errors());
        String modeTitle = syncMode == LoadService.SyncMode.REPLACE ? "замена полностью" : "добавление с перезаписью";
        String targetTitle = req.targetProfileIds() == null
                ? "во все профили (" + updated + ")"
                : "в выбранные профили (" + updated + " из " + totalProfiles + ")";
        String errSuffix = syncRes.errors().isEmpty()
                ? ""
                : " · пропущено из-за ошибок (" + syncRes.errors().size() + "): " + String.join("; ", syncRes.errors());
        state.put("message", (updated > 0
                ? "Параметры отправлены " + targetTitle + " · " + modeTitle
                : "Базовая нагрузка сохранена") + errSuffix);
        return state;
    }

    @PostMapping("/profile")
    public Map<String, Object> saveProfile(@PathVariable Long id, @RequestBody SaveProfilePayload req, Principal user) {
        String name = req.profileName() == null ? "" : req.profileName().strip();
        LoadForm f = prepareForm(req.form(), req.env(), req.baseWarmupDuration());
        var saved = load.saveProfile(id, req.profileId(), name, req.folder(), f, user != null ? user.getName() : "system");
        Script s = scripts.get(id);
        int gens = Math.max(1, f.getGeneratorCount() != null ? f.getGeneratorCount() : s.getGeneratorCount());
        Map<String, Object> state = buildLoadState(s, f, gens, saved.id(), name);
        state.put("ok", true);
        state.put("savedProfileId", saved.id());
        state.put("updated", saved.updated());
        state.put("message", saved.updated() ? "Профиль «" + name + "» обновлён" : "Профиль «" + name + "» сохранён");
        return state;
    }

    @PostMapping("/profile/{pid}/delete")
    public Map<String, Object> deleteProfile(@PathVariable Long id, @PathVariable Long pid) {
        profiles.delete(id, pid);
        return Map.of("ok", true, "profiles", serializeProfiles(id, profiles.list(id)));
    }

    @PostMapping("/profiles/bulk-delete")
    public Map<String, Object> bulkDeleteProfiles(@PathVariable Long id, @RequestBody IdsPayload req) {
        int deleted = profiles.deleteMany(id, req.ids());
        return Map.of("ok", true, "deleted", deleted, "profiles", serializeProfiles(id, profiles.list(id)));
    }

    @PostMapping("/profiles/move-folder")
    public Map<String, Object> moveProfilesToFolder(@PathVariable Long id, @RequestBody MoveFolderPayload req, Principal user) {
        int moved = profiles.moveToFolder(id, req.ids(), req.folder(), user != null ? user.getName() : "system");
        return Map.of("ok", true, "moved", moved, "profiles", serializeProfiles(id, profiles.list(id)));
    }

    @PostMapping("/profiles/rename-folder")
    public Map<String, Object> renameProfileFolder(@PathVariable Long id, @RequestBody RenameFolderPayload req, Principal user) {
        int updated = profiles.renameFolder(id, req.oldFolder(), req.newFolder(), user != null ? user.getName() : "system");
        return Map.of("ok", true, "updated", updated, "profiles", serializeProfiles(id, profiles.list(id)));
    }

    @PostMapping("/profile/{pid}/duplicate")
    public Map<String, Object> duplicateProfile(@PathVariable Long id, @PathVariable Long pid, Principal user) {
        var copy = profiles.duplicate(id, pid, user != null ? user.getName() : "system");
        return Map.of("ok", true, "profileId", copy.id(), "profileName", copy.name(), "profiles", serializeProfiles(id, profiles.list(id)));
    }

    @PostMapping("/profile/{pid}/rename")
    public Map<String, Object> renameProfile(@PathVariable Long id, @PathVariable Long pid,
                                             @RequestBody RenamePayload req, Principal user) {
        String who = user != null ? user.getName() : "system";
        var upd = profiles.rename(id, pid, req.name(), who);
        if (req.folder() != null) {
            profiles.moveToFolder(id, List.of(pid), req.folder(), who);
            upd = profiles.find(id, pid).orElse(upd);
        }
        return Map.of("ok", true, "profileId", upd.id(), "profileName", upd.name(), "folder", upd.folder(),
                "profiles", serializeProfiles(id, profiles.list(id)));
    }

    @PostMapping("/profiles/import")
    public Map<String, Object> importProfiles(@PathVariable Long id,
                                              @RequestParam(required = false) String json,
                                              @RequestParam(required = false) MultipartFile file,
                                              @RequestParam(defaultValue = "false") boolean scheduleSequential,
                                              @RequestParam(required = false) String runAt,
                                              @RequestParam(required = false) Integer count,
                                              @RequestParam(required = false) Integer repeatCount,
                                              @RequestParam(defaultValue = "5") int gapMinutes,
                                              @RequestParam(defaultValue = "false") boolean shift,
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
                throw new IllegalArgumentException("Некорректная дата и время старта: " + runAt.trim());
            }
        }
        String body = readBoundedImportJson(json, file);
        var done = profileImport.importProfiles(id, body, by);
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
            var ids = scheduledRuns.scheduleSequential(expandedSpecs, firstAt, count, Math.max(5, gapMinutes) * 60, shift, by);
            scheduledCount = ids.size();
            msg += ". Запланировано последовательно: " + scheduledCount;
        }
        return Map.of(
                "ok", true,
                "importedCount", done.size(),
                "scheduledCount", scheduledCount,
                "message", msg,
                "profiles", serializeProfiles(id, profiles.list(id))
        );
    }

    @PostMapping("/k6-config")
    public Map<String, Object> saveK6Config(@PathVariable Long id, @RequestBody ConfigPayload req) {
        RunPlan base = planner.plan(id, scripts.get(id).getGeneratorCount());
        if (base.baseConfig() == null) {
            throw new IllegalArgumentException("Сначала опишите и сохраните базовую нагрузку: " + String.join("; ", base.errors()));
        }
        JsonNode edited;
        try {
            edited = MAPPER.readTree(req.config());
        } catch (IOException e) {
            throw new IllegalArgumentException("Некорректный JSON: " + e.getMessage());
        }
        if (edited == null || !edited.isObject() || !edited.path("scenarios").isObject()) {
            throw new IllegalArgumentException("Конфиг должен быть JSON-объектом с полем scenarios");
        }
        if (!scenarioNames(edited.path("scenarios")).equals(scenarioNames(base.baseConfig().path("scenarios")))) {
            throw new IllegalArgumentException("Сценарии нельзя добавлять и удалять вручную");
        }
        for (var e : (Iterable<Map.Entry<String, JsonNode>>) () -> edited.path("scenarios").fields()) {
            if (!e.getValue().isObject() || !e.getValue().hasNonNull("executor")) {
                throw new IllegalArgumentException("У сценария «" + e.getKey() + "» должен быть executor");
            }
        }
        ObjectNode patch = K6ConfigOverrides.diff(base.baseConfig(), edited);
        var overrides = K6ConfigOverrides.toMap(patch);
        if (!overrides.isEmpty() && k6.locate().isPresent() && base.version() != null) {
            String err = validateWithK6(base, K6ConfigOverrides.apply(base.baseConfig(), overrides).config().toString(),
                    base.script() != null ? base.script().getEnv() : Map.of());
            if (err != null) {
                throw new IllegalArgumentException("k6 не принял конфиг: " + err);
            }
        }
        load.saveK6Overrides(id, overrides);
        Script s = scripts.get(id);
        Map<String, Object> state = buildLoadState(s, load.toForm(id), s.getGeneratorCount(), null, null);
        state.put("ok", true);
        state.put("message", overrides.isEmpty() ? "Правок нет: конфиг совпадает с расчётным"
                : "Конфиг k6 сохранён (ручных правок: " + K6ConfigOverrides.paths(overrides).size() + ")");
        return state;
    }

    @PostMapping("/k6-config/reset")
    public Map<String, Object> resetK6Config(@PathVariable Long id) {
        load.saveK6Overrides(id, new LinkedHashMap<>());
        Script s = scripts.get(id);
        Map<String, Object> state = buildLoadState(s, load.toForm(id), s.getGeneratorCount(), null, null);
        state.put("ok", true);
        state.put("message", "Ручные правки конфига сброшены");
        return state;
    }

    @PostMapping("/requirements")
    public Map<String, Object> requirements(@PathVariable Long id, @RequestParam(required = false) Long profile) {
        Script s = scripts.get(id);
        var version = scripts.latest(id).orElse(null);
        List<LoadOperation> baseActiveOps = load.activeOf(version, load.operations(id)).stream()
                .filter(LoadOperation::isEnabled).toList();
        LoadService.BuiltLoad built = null;
        int effGens = s.getGeneratorCount();
        Map<String, String> inspectEnv = s.getEnv();
        if (profile != null) {
            var p = profiles.find(id, profile)
                    .orElseThrow(() -> new IllegalArgumentException("Профиль нагрузки не найден"));
            Integer profGens = LoadService.profileGeneratorCount(p);
            if (profGens != null) {
                effGens = profGens;
            }
            built = load.fromProfile(s, version, p);
            inspectEnv = built.env();
        }
        RunPlan plan = planner.plan(s, version, baseActiveOps, Math.max(1, effGens), built);
        if (plan.configJson() == null || plan.version() == null) {
            throw new IllegalArgumentException(String.join("; ", plan.errors()));
        }
        Path dir = null;
        try {
            dir = Files.createTempDirectory("k6lab-req");
            try (InputStream zs = scripts.openZipStream(plan.version())) {
                ZipUtil.extract(zs, dir);
            }
            Files.createDirectories(dir.resolve("__admin"));
            Files.write(dir.resolve("__admin/admin.js"), helper.content());
            String entry = LoadService.prepareInspectEntrypoint(dir, plan.version(), inspectEnv);
            K6Tool.Result r = k6.requirements(dir, entry, plan.configJson());
            if (!r.ok()) {
                throw new IllegalArgumentException(r.timedOut() ? "k6 inspect не завершился за 60 с" : r.stderr().strip());
            }
            var node = MAPPER.readTree(r.stdout());
            return Map.of(
                    "ok", true,
                    "maxVus", node.path("maxVUs").asText("?"),
                    "totalDuration", node.path("totalDuration").asText("?")
            );
        } catch (IOException e) {
            throw new IllegalArgumentException(e.getMessage());
        } finally {
            if (dir != null) {
                try (var walk = Files.walk(dir)) {
                    walk.sorted(Comparator.reverseOrder()).forEach(p -> p.toFile().delete());
                } catch (IOException ignored) {
                }
            }
        }
    }

    private static LoadForm prepareForm(LoadForm in, Map<String, String> envMap, String baseWarmupDuration) {
        LoadForm f = in != null ? in : new LoadForm();
        if (envMap != null) {
            f.setEnv(envMap);
        }
        if (baseWarmupDuration != null) {
            f.setBaseWarmupDuration(baseWarmupDuration);
            f.setBaseConfigSubmitted(true);
        }
        if (f.getOps() == null) {
            f.setOps(new ArrayList<>());
        }
        if (f.getDataFiles() == null) {
            f.setDataFiles(new ArrayList<>());
        }
        if (f.getStop() == null) {
            f.setStop(new LoadForm.StopForm());
        }
        return f;
    }

    private RunPlan planFor(Script s, ru.k6lab.server.script.ScriptVersion version, List<LoadOperation> baseActiveOps,
                            int generators, LoadProfileStore.Profile loadedProfile, Long profileIdFallback) {
        int gens = Math.max(1, generators);
        if (loadedProfile == null && profileIdFallback == null) {
            return planner.plan(s, version, baseActiveOps, gens, null);
        }
        try {
            LoadProfileStore.Profile p = loadedProfile != null
                    ? loadedProfile
                    : profiles.find(s.getId(), profileIdFallback)
                    .orElseThrow(() -> new IllegalArgumentException("Профиль нагрузки не найден (возможно, удалён)"));
            return planner.plan(s, version, baseActiveOps, gens, load.fromProfile(s, version, p));
        } catch (IllegalArgumentException e) {
            return new RunPlan(s, version, List.of(), List.of(), 30, 30,
                    null, null, null, List.of(e.getMessage()), List.of(), gens, null, List.of());
        }
    }

    private Map<String, Object> buildLoadState(Script s, LoadForm f, int generators,
                                               Long loadedProfileId, String loadedProfileName) {
        Long id = s.getId();
        var latest = scripts.latest(id).orElse(null);
        List<LoadOperation> baseActiveOps = load.activeOf(latest, load.operations(id)).stream()
                .filter(LoadOperation::isEnabled).toList();
        var profList = profiles.list(id);

        LoadProfileStore.Profile loadedProfObj = null;
        String loadedFolder = "";
        if (loadedProfileId != null) {
            for (var p : profList) {
                if (p.id() == loadedProfileId) {
                    loadedProfObj = p;
                    loadedFolder = p.folder() != null ? p.folder() : "";
                    break;
                }
            }
        }

        int gens = Math.max(1, generators);
        RunPlan plan = planFor(s, latest, baseActiveOps, gens, loadedProfObj, loadedProfileId);
        boolean baseDefined = !baseActiveOps.isEmpty();
        boolean hasReadyProfile = !baseDefined && profList.stream().anyMatch(p -> {
            try {
                Integer pg = LoadService.profileGeneratorCount(p);
                int effGen = pg != null ? pg : gens;
                return planner.plan(s, latest, baseActiveOps, effGen, load.fromProfile(s, latest, p)).ok();
            } catch (IllegalArgumentException e) {
                return false;
            }
        });

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("script", ScriptApiController.toScriptDto(s, s.getGitRepoId() != null ? safeRepo(s.getGitRepoId()) : null));
        out.put("loadedProfileId", loadedProfileId);
        out.put("loadedProfileName", loadedProfileName);
        out.put("loadedProfileFolder", loadedFolder);
        out.put("baseDefined", baseDefined);
        out.put("hasReadyProfile", hasReadyProfile);
        out.put("basePushDefaults", Map.of(
                "env", f.isBaseOverrideEnv(),
                "stop", f.isBaseOverrideStop(),
                "sla", f.isBaseOverrideSla(),
                "warmup", f.isBaseOverrideWarmup(),
                "data", f.isBaseOverrideData(),
                "generators", f.isBaseOverrideGenerators()
        ));
        out.put("form", f);
        out.put("env", f.resolveEnv());
        out.put("baseWarmupDuration", f.getBaseWarmupDuration());
        var auth = org.springframework.security.core.context.SecurityContextHolder.getContext().getAuthentication();
        boolean canReadSecrets = auth != null && auth.getAuthorities().stream()
                .anyMatch(a -> "ROLE_ADMIN".equals(a.getAuthority()) || "ROLE_USER".equals(a.getAuthority()));
        out.put("profiles", serializeProfiles(id, profList));
        out.put("secretNames", canReadSecrets ? secrets.list().stream().map(Secret::getName).toList() : List.of());
        out.put("scriptCharts", chartTemplates.list(id));
        out.put("chartVariables", chartVariables.list(id));
        out.put("staleOps", List.of());
        out.put("operationNames", latest != null ? latest.operationNames() : List.of());
        out.put("plan", Map.of(
                "ok", plan.ok(),
                "errors", plan.errors(),
                "warnings", plan.warnings(),
                "configJson", plan.configJson() != null ? plan.configJson() : "",
                "baseConfigJson", plan.baseConfig() != null ? plan.baseConfig().toPrettyString() : "",
                "overridePaths", plan.overridePaths(),
                "generatorCount", plan.generatorCount(),
                "totalSec", plan.totalSec()
        ));
        return out;
    }

    private List<Map<String, Object>> serializeProfiles(Long scriptId, List<LoadProfileStore.Profile> list) {
        Map<Long, LoadProfileStore.ProfileRunStats> stats = profiles.runStatsByProfile(scriptId);
        List<Map<String, Object>> out = new ArrayList<>(list.size());
        for (var p : list) {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("id", p.id());
            m.put("name", p.name());
            m.put("folder", p.folder() != null ? p.folder() : "");
            m.put("updatedAt", p.updatedAt());
            m.put("updatedBy", p.updatedBy());
            var st = stats.get(p.id());
            m.put("lastRunAt", st != null ? st.lastRunAt() : null);
            m.put("runCount", st != null ? st.runCount() : 0L);
            try {
                m.put("data", MAPPER.readTree(p.data()));
            } catch (IOException e) {
                m.put("data", Map.of());
            }
            out.add(m);
        }
        return out;
    }

    private ru.k6lab.server.git.GitRepo safeRepo(Long repoId) {
        try {
            return gitRepos.get(repoId);
        } catch (RuntimeException e) {
            return null;
        }
    }

    private static Set<String> scenarioNames(JsonNode scenarios) {
        Set<String> out = new TreeSet<>();
        scenarios.fieldNames().forEachRemaining(out::add);
        return out;
    }

    private String validateWithK6(RunPlan plan, String configJson, Map<String, String> rawEnv) {
        Path dir = null;
        try {
            dir = Files.createTempDirectory("k6lab-cfg");
            try (InputStream zs = scripts.openZipStream(plan.version())) {
                ZipUtil.extract(zs, dir);
            }
            Files.createDirectories(dir.resolve("__admin"));
            Files.write(dir.resolve("__admin/admin.js"), helper.content());
            String entry = LoadService.prepareInspectEntrypoint(dir, plan.version(), rawEnv);
            K6Tool.Result r = k6.requirements(dir, entry, configJson);
            if (r.timedOut()) {
                return "Проверка конфигурации через k6 inspect превысила таймаут (60 с)";
            }
            if (!r.ok()) {
                String s = r.stderr().isBlank() ? r.stdout() : r.stderr();
                return s.strip().lines().reduce((a, b) -> b).orElse("ошибка");
            }
            return null;
        } catch (IOException e) {
            return "Не удалось проверить конфиг через k6: " + (e.getMessage() == null ? e.toString() : e.getMessage());
        } finally {
            if (dir != null) {
                try (var walk = Files.walk(dir)) {
                    walk.sorted(Comparator.reverseOrder()).forEach(p -> p.toFile().delete());
                } catch (IOException ignored) {
                }
            }
        }
    }
}
