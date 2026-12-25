package ru.k6lab.server.api;

import org.springframework.data.domain.Page;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.multipart.MultipartFile;
import ru.k6lab.core.runstate.RunStatus;
import ru.k6lab.core.util.ZipUtil;
import ru.k6lab.server.git.GitClient;
import ru.k6lab.server.git.GitRepo;
import ru.k6lab.server.git.GitRepoService;
import ru.k6lab.server.load.LoadProfileStore;
import ru.k6lab.server.load.LoadService;
import ru.k6lab.server.run.Run;
import ru.k6lab.server.run.RunService;
import ru.k6lab.server.script.Script;
import ru.k6lab.server.script.ScriptService;
import ru.k6lab.server.script.ScriptVersion;
import ru.k6lab.server.ssh.SshExceptions;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;

/** REST API для скриптов, их версий и редактора с автосохранением. */
@RestController
@RequestMapping("/api/v1/scripts")
public class ScriptApiController {

    private static final com.fasterxml.jackson.databind.ObjectMapper PRETTY_MAPPER = new com.fasterxml.jackson.databind.ObjectMapper();
    private static final int MAX_INSPECT_JSON_CACHE = 256;
    private static final Map<String, String> INSPECT_JSON_CACHE = java.util.Collections.synchronizedMap(
            new LinkedHashMap<>(64, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, String> eldest) {
                    return size() > MAX_INSPECT_JSON_CACHE;
                }
            });

    private final ScriptService scripts;
    private final ru.k6lab.server.script.AdminHelper helper;
    private final GitRepoService gitRepos;
    private final ru.k6lab.server.git.GitBackupService gitBackup;
    private final LoadService load;
    private final LoadProfileStore profiles;
    private final RunService runs;
    private final ru.k6lab.server.run.RunOrchestrator orchestrator;
    private final ru.k6lab.server.result.RunComparisonService comparison;

    public ScriptApiController(ScriptService scripts,
                               ru.k6lab.server.script.AdminHelper helper,
                               GitRepoService gitRepos,
                               ru.k6lab.server.git.GitBackupService gitBackup,
                               LoadService load, LoadProfileStore profiles, RunService runs,
                               ru.k6lab.server.run.RunOrchestrator orchestrator,
                               ru.k6lab.server.result.RunComparisonService comparison) {
        this.scripts = scripts;
        this.helper = helper;
        this.gitRepos = gitRepos;
        this.gitBackup = gitBackup;
        this.load = load;
        this.profiles = profiles;
        this.runs = runs;
        this.orchestrator = orchestrator;
        this.comparison = comparison;
    }

    public record GitCreateRequest(String name, Long repoId, String ref, String entrypoint, String comment) {
    }

    public record GitImportRequest(Long repoId, String ref, String entrypoint, String comment) {
    }

    public record GitPushScriptRequest(Long repoId, String branch, String subdir, String mode, String commitMessage, Boolean bindScript) {
    }

    public record OpRequest(String name) {
    }

    public record AutosaveRequest(String file, String content, Boolean inPlace) {
    }

    @GetMapping
    public Map<String, Object> list() {
        List<Script> all = scripts.list();
        List<Long> scriptIds = all.stream().map(Script::getId).toList();
        Map<Long, Integer> profCounts = profiles.countsByScript();
        Map<Long, Run> activeByScript = new HashMap<>();
        java.util.Set<Long> activeOrQueuedScriptIds = new java.util.HashSet<>();
        for (Run r : runs.activeAndQueuedRuns()) {
            if (r.getScriptId() != null) {
                activeOrQueuedScriptIds.add(r.getScriptId());
                if (r.getStatus() != RunStatus.QUEUED) {
                    activeByScript.putIfAbsent(r.getScriptId(), r);
                }
            }
        }
        List<GitRepo> repos = gitRepos.list();
        Map<Long, GitRepo> repoMap = new HashMap<>();
        for (GitRepo r : repos) {
            repoMap.put(r.getId(), r);
        }
        Map<Long, ScriptVersion> latestByScript = scripts.latestByScriptIds(scriptIds);
        java.util.Set<Long> definedScripts = load.definedScriptIds(scriptIds, latestByScript);
        Map<Long, Run> lastRunByScript = runs.latestByScriptIds(scriptIds);

        List<Map<String, Object>> items = new ArrayList<>(all.size());
        for (Script s : all) {
            ScriptVersion latest = latestByScript.get(s.getId());
            boolean latestHasFiles = latest != null && scripts.hasFiles(latest);
            boolean hasActiveRun = activeOrQueuedScriptIds.contains(s.getId());
            Map<String, Object> dto = toScriptDto(s, repoMap.get(s.getGitRepoId()), latest, latestHasFiles, hasActiveRun);
            dto.put("loadDefined", definedScripts.contains(s.getId()));
            dto.put("profilesCount", profCounts.getOrDefault(s.getId(), 0));
            Run active = activeByScript.get(s.getId());
            dto.put("activeRun", active != null ? DashboardApiController.toRunSummaryDto(active) : null);
            Run recent = lastRunByScript.get(s.getId());
            dto.put("lastRun", recent != null ? DashboardApiController.toRunSummaryDto(recent) : null);
            items.add(dto);
        }
        return Map.of("items", items, "gitRepos", repos.stream().map(GitRepoApiController::toRepoDto).toList());
    }

    @PostMapping
    public Map<String, Object> createFromUpload(@RequestParam String name,
                                                @RequestParam(defaultValue = "") String description,
                                                @RequestParam(defaultValue = "") String entrypoint,
                                                @RequestParam(defaultValue = "") String comment,
                                                @RequestParam("file") MultipartFile file) throws IOException {
        try (InputStream in = file.getInputStream()) {
            ScriptVersion v = scripts.createFromUpload(name, description, file.getOriginalFilename(), in, entrypoint, comment);
            return Map.of("ok", true, "scriptId", v.getScriptId(), "versionId", v.getId(), "versionNumber", v.getNumber());
        }
    }

    @GetMapping("/admin-helper")
    public ResponseEntity<byte[]> adminHelper() {
        return ResponseEntity.ok()
                .contentType(org.springframework.http.MediaType.parseMediaType("text/javascript;charset=UTF-8"))
                .header(org.springframework.http.HttpHeaders.CONTENT_DISPOSITION,
                        org.springframework.http.ContentDisposition.attachment().filename("admin.js").build().toString())
                .body(helper.content());
    }

    @PostMapping("/git")
    public ResponseEntity<Map<String, Object>> createFromGit(@RequestBody GitCreateRequest req) throws IOException {
        try {
            ScriptVersion v = scripts.importFromGit(null, req.name(), req.repoId(), req.ref(), req.entrypoint(), req.comment());
            return ResponseEntity.ok(Map.of(
                    "ok", true,
                    "scriptId", v.getScriptId(),
                    "versionId", v.getId(),
                    "versionNumber", v.getNumber()
            ));
        } catch (GitClient.GitHostKeyException e) {
            return GitRepoApiController.hostKeyResponse(e, req.repoId());
        }
    }

    @GetMapping("/{id}")
    public Map<String, Object> detail(@PathVariable Long id,
                                      @RequestParam(defaultValue = "0") int page,
                                      @RequestParam(defaultValue = "20") int size,
                                      @RequestParam(required = false) RunStatus status) {
        Script s = scripts.get(id);
        GitRepo repo = s.getGitRepoId() != null ? safeRepo(s.getGitRepoId()) : null;
        List<ScriptVersion> vers = scripts.versionsOf(id);
        ScriptVersion latest = vers.isEmpty() ? null : vers.get(0);

        Page<Run> runPage = runs.searchPage(id, status, Math.max(0, page), Math.min(100, Math.max(1, size)));
        List<Run> activeOrQueuedForScript = runs.activeAndQueuedRuns().stream()
                .filter(r -> id.equals(r.getScriptId()))
                .toList();
        List<Run> activeForScript = activeOrQueuedForScript.stream()
                .filter(r -> r.getStatus() != RunStatus.QUEUED)
                .toList();
        boolean hasActiveRun = !activeOrQueuedForScript.isEmpty();

        List<Map<String, Object>> versionSummaries = new ArrayList<>(vers.size());
        List<Long> missingFiles = new ArrayList<>();
        boolean latestHasFiles = false;
        for (int i = 0; i < vers.size(); i++) {
            ScriptVersion v = vers.get(i);
            boolean hf = scripts.hasFiles(v);
            if (i == 0) {
                latestHasFiles = hf;
            }
            versionSummaries.add(toVersionSummaryDto(v, hf));
            if (!hf) {
                missingFiles.add(v.getId());
            }
        }

        var profList = profiles.list(id);
        var profStats = profiles.runStatsByProfile(id);
        List<Map<String, Object>> profDtos = profList.stream().map(p -> {
            var st = profStats.get(p.id());
            Map<String, Object> pm = new LinkedHashMap<>();
            pm.put("id", p.id());
            pm.put("name", p.name());
            pm.put("folder", p.folder() != null ? p.folder() : "");
            pm.put("updatedAt", p.updatedAt() != null ? p.updatedAt().toString() : "");
            pm.put("updatedBy", p.updatedBy() != null ? p.updatedBy() : "");
            pm.put("lastRunAt", st != null && st.lastRunAt() != null ? st.lastRunAt().toString() : null);
            pm.put("runCount", st != null ? st.runCount() : 0L);
            return pm;
        }).toList();
        List<Map<String, Object>> recentProfiles = profList.stream()
                .filter(p -> {
                    var st = profStats.get(p.id());
                    return st != null && st.lastRunAt() != null;
                })
                .sorted((a, b) -> profStats.get(b.id()).lastRunAt().compareTo(profStats.get(a.id()).lastRunAt()))
                .limit(5)
                .map(p -> {
                    var st = profStats.get(p.id());
                    Map<String, Object> pm = new LinkedHashMap<>();
                    pm.put("id", p.id());
                    pm.put("name", p.name());
                    pm.put("folder", p.folder() != null ? p.folder() : "");
                    pm.put("lastRunAt", st.lastRunAt().toString());
                    pm.put("runCount", st.runCount());
                    return pm;
                })
                .toList();

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("script", toScriptDto(s, repo, latest, latestHasFiles, hasActiveRun));
        out.put("latestVersion", latest != null ? toVersionDto(latest, latestHasFiles) : null);
        out.put("versions", versionSummaries);
        out.put("missingFiles", missingFiles);
        out.put("loadDefined", load.isDefined(id));
        out.put("profilesCount", profList.size());
        out.put("profiles", profDtos);
        out.put("recentProfiles", recentProfiles);
        out.put("activeOperations", load.activeOperations(id).stream().map(op -> {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("name", op.getName());
            m.put("execFn", op.getExecFn());
            m.put("executor", op.getExecutor());
            m.put("ratePerSec", op.getRatePerSec());
            m.put("expectedDurationSec", op.getExpectedDurationSec());
            m.put("slaPercentile", op.getSlaPercentile());
            m.put("slaThresholdMs", op.getSlaThresholdMs());
            m.put("maxErrorPct", op.getMaxErrorPct());
            m.put("failureSource", op.getFailureSource() != null ? op.getFailureSource().name() : "HTTP");
            m.put("enabled", op.isEnabled());
            return m;
        }).toList());
        out.put("activeRuns", activeForScript.stream().map(DashboardApiController::toRunSummaryDto).toList());
        out.put("runs", Map.of(
                "items", runPage.getContent().stream().map(DashboardApiController::toRunSummaryDto).toList(),
                "page", runPage.getNumber(),
                "size", runPage.getSize(),
                "totalElements", runPage.getTotalElements(),
                "totalPages", runPage.getTotalPages()
        ));
        out.put("gitRepos", gitRepos.list().stream().map(GitRepoApiController::toRepoDto).toList());
        return out;
    }

    @GetMapping("/{id}/trends")
    public Map<String, Object> trends(@PathVariable Long id,
                                      @RequestParam(required = false) String profileName,
                                      @RequestParam(defaultValue = "30") int limit) {
        scripts.get(id);
        return comparison.trends(id, profileName, limit);
    }

    @PostMapping("/{id}/delete")
    public Map<String, Object> delete(@PathVariable Long id) {
        scripts.delete(id);
        return Map.of("ok", true);
    }

    @PostMapping("/{id}/stop")
    public Map<String, Object> stopActiveRuns(@PathVariable Long id) {
        int stopped = 0;
        for (Run r : runs.activeRuns()) {
            if (id.equals(r.getScriptId())) {
                orchestrator.stop(r.getId(), "остановлено пользователем");
                stopped++;
            }
        }
        return Map.of("ok", true, "stopped", stopped);
    }

    @PostMapping("/{id}/versions")
    public Map<String, Object> uploadVersion(@PathVariable Long id,
                                             @RequestParam("file") MultipartFile file,
                                             @RequestParam(defaultValue = "") String entrypoint,
                                             @RequestParam(defaultValue = "") String comment) throws IOException {
        try (InputStream in = file.getInputStream()) {
            ScriptVersion v = scripts.addVersionFromUpload(id, file.getOriginalFilename(), in, entrypoint, comment);
            return Map.of("ok", true, "version", toVersionDto(v, true));
        }
    }

    @PostMapping("/{id}/git-import")
    public ResponseEntity<Map<String, Object>> gitImport(@PathVariable Long id, @RequestBody GitImportRequest req) throws IOException {
        try {
            ScriptVersion v = scripts.importFromGit(id, null, req.repoId(), req.ref(), req.entrypoint(), req.comment());
            return ResponseEntity.ok(Map.of("ok", true, "version", toVersionDto(v, true)));
        } catch (GitClient.GitHostKeyException e) {
            return GitRepoApiController.hostKeyResponse(e, req.repoId());
        }
    }

    @GetMapping("/{id}/git-check")
    public ResponseEntity<Map<String, Object>> gitCheck(@PathVariable Long id) throws IOException {
        try {
            List<GitClient.CommitInfo> commits = scripts.checkGitUpdates(id);
            List<Map<String, Object>> items = commits.stream().map(c -> {
                Map<String, Object> m = new LinkedHashMap<>();
                m.put("hash", c.hash());
                m.put("author", c.author());
                m.put("time", c.time());
                m.put("message", c.message());
                return m;
            }).toList();
            return ResponseEntity.ok(Map.of("ok", true, "commits", items));
        } catch (GitClient.GitHostKeyException e) {
            Script s = scripts.get(id);
            return GitRepoApiController.hostKeyResponse(e, s.getGitRepoId());
        }
    }

    @PostMapping("/{id}/git-latest")
    public ResponseEntity<Map<String, Object>> gitLatest(@PathVariable Long id) throws IOException {
        try {
            ScriptVersion v = scripts.importLatestOfBranch(id);
            return ResponseEntity.ok(Map.of("ok", true, "version", toVersionDto(v, true)));
        } catch (GitClient.GitHostKeyException e) {
            Script s = scripts.get(id);
            return GitRepoApiController.hostKeyResponse(e, s.getGitRepoId());
        }
    }

    @PostMapping("/{id}/push-git")
    @org.springframework.security.access.prepost.PreAuthorize("hasRole('ADMIN')")
    public ResponseEntity<Map<String, Object>> pushGit(@PathVariable Long id,
                                                       @RequestBody GitPushScriptRequest req,
                                                       org.springframework.security.core.Authentication auth) throws IOException {
        try {
            var outcome = gitBackup.pushScriptToTarget(
                    id,
                    req.repoId(),
                    req.branch(),
                    req.subdir(),
                    req.mode(),
                    req.commitMessage(),
                    req.bindScript(),
                    auth != null ? auth.getName() : "admin"
            );
            Script updated = scripts.get(id);
            GitRepo repo = updated.getGitRepoId() != null ? safeRepo(updated.getGitRepoId()) : null;
            ScriptVersion latest = scripts.latest(id).orElse(null);
            boolean latestHf = latest != null && scripts.hasFiles(latest);
            boolean hasActive = runs.activeAndQueuedRuns().stream().anyMatch(r -> id.equals(r.getScriptId()));
            return ResponseEntity.ok(Map.of(
                    "ok", true,
                    "outcome", outcome,
                    "script", toScriptDto(updated, repo, latest, latestHf, hasActive)
            ));
        } catch (GitClient.GitHostKeyException e) {
            return GitRepoApiController.hostKeyResponse(e, req.repoId());
        }
    }

    @GetMapping("/{id}/versions/{vid}")
    public Map<String, Object> versionDetail(@PathVariable Long id, @PathVariable Long vid) {
        Script s = scripts.get(id);
        ScriptVersion v = scripts.version(id, vid);
        boolean hasFiles = scripts.hasFiles(v);
        ScriptVersion latest = scripts.latest(id).orElse(v);
        boolean latestHasFiles = (latest != null && latest.getId().equals(v.getId()))
                ? hasFiles
                : (latest != null && scripts.hasFiles(latest));
        boolean hasActiveRun = runs.activeAndQueuedRuns().stream().anyMatch(r -> id.equals(r.getScriptId()));
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("script", toScriptDto(s, s.getGitRepoId() != null ? safeRepo(s.getGitRepoId()) : null,
                latest, latestHasFiles, hasActiveRun));
        out.put("version", toVersionDto(v, hasFiles));
        return out;
    }

    @PostMapping("/{id}/versions/{vid}/operations")
    public Map<String, Object> addOperation(@PathVariable Long id, @PathVariable Long vid, @RequestBody OpRequest req) {
        ScriptVersion v = scripts.addOperation(id, vid, req.name());
        return Map.of("ok", true, "version", toVersionDto(v, scripts.hasFiles(v)));
    }

    @PostMapping("/{id}/versions/{vid}/operations/delete")
    public Map<String, Object> removeOperation(@PathVariable Long id, @PathVariable Long vid, @RequestBody OpRequest req) {
        ScriptVersion v = scripts.removeOperation(id, vid, req.name());
        return Map.of("ok", true, "version", toVersionDto(v, scripts.hasFiles(v)));
    }

    @PostMapping("/{id}/versions/{vid}/rollback")
    public Map<String, Object> rollback(@PathVariable Long id, @PathVariable Long vid) throws IOException {
        ScriptVersion v = scripts.rollback(id, vid);
        return Map.of("ok", true, "version", toVersionDto(v, true));
    }

    @GetMapping("/{id}/versions/{vid}/file")
    public Map<String, Object> readFile(@PathVariable Long id, @PathVariable Long vid, @RequestParam String path) throws IOException {
        ScriptVersion v = scripts.version(id, vid);
        byte[] data = scripts.readVersionFile(v, path);
        if (data == null) {
            throw new IllegalArgumentException("Файл не найден: " + path);
        }
        if (data.length > 5 * 1024 * 1024) {
            throw new IllegalArgumentException("Файл слишком большой для веб-редактора (> 5 МБ)");
        }
        return Map.of("path", path, "content", new String(data, StandardCharsets.UTF_8));
    }

    @PostMapping("/{id}/versions/{vid}/autosave")
    public Map<String, Object> autosave(@PathVariable Long id, @PathVariable Long vid, @RequestBody AutosaveRequest req) throws IOException {
        boolean inPlace = req.inPlace() != null && req.inPlace();
        ScriptVersion v = scripts.autosaveEdit(id, vid, req.file(), req.content(), inPlace);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("versionId", v.getId());
        out.put("versionNumber", v.getNumber());
        out.put("valid", v.isValidForModel());
        out.put("invalidReason", v.getInvalidReason());
        out.put("warnings", v.getWarnings() == null ? List.of() : v.getWarnings());
        out.put("version", toVersionDto(v, true));
        return out;
    }

    private GitRepo safeRepo(Long repoId) {
        try {
            return gitRepos.get(repoId);
        } catch (RuntimeException e) {
            return null;
        }
    }

    public static Map<String, Object> toScriptDto(Script s, GitRepo repo) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", s.getId());
        m.put("name", s.getName());
        m.put("description", s.getDescription());
        m.put("gitRepoId", s.getGitRepoId());
        m.put("gitRepoName", repo != null ? repo.getName() : null);
        m.put("gitBranch", s.getGitBranch());
        m.put("gitEntrypoint", s.getGitEntrypoint());
        m.put("generatorCount", s.getGeneratorCount());
        m.put("createdAt", s.getCreatedAt());
        m.put("updatedAt", s.getUpdatedAt());
        return m;
    }

    public static Map<String, Object> toScriptDto(Script s, GitRepo repo,
                                                  ScriptVersion latest, boolean latestHasFiles,
                                                  boolean hasActiveRun) {
        Map<String, Object> m = toScriptDto(s, repo);
        m.put("latestVersion", latest != null ? toVersionSummaryDto(latest, latestHasFiles) : null);
        m.put("hasActiveRun", hasActiveRun);
        return m;
    }

    public static Map<String, Object> toVersionSummaryDto(ScriptVersion v, boolean hasFiles) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", v.getId());
        m.put("scriptId", v.getScriptId());
        m.put("number", v.getNumber());
        m.put("versionNumber", v.getNumber());
        m.put("source", v.getSource().name());
        m.put("sourceLabel", v.sourceLabel());
        m.put("comment", v.getComment());
        m.put("entrypoint", v.getEntrypoint());
        m.put("gitBranch", v.getGitBranch());
        m.put("gitRef", v.getGitRef());
        m.put("commitHash", v.getCommitHash());
        m.put("sizeBytes", v.getSizeBytes());
        m.put("validForModel", v.isValidForModel());
        m.put("invalidReason", v.getInvalidReason());
        m.put("operationsCount", v.getOperations() != null ? v.getOperations().size() : 0);
        m.put("filesCount", v.getFiles() != null ? v.getFiles().size() : 0);
        m.put("hasFiles", hasFiles);
        m.put("createdBy", v.getCreatedBy());
        m.put("createdAt", v.getCreatedAt());
        return m;
    }

    public static Map<String, Object> toVersionDto(ScriptVersion v, boolean hasFiles) {
        Map<String, Object> m = toVersionSummaryDto(v, hasFiles);
        m.put("sha256", v.getSha256());
        m.put("inspectStatus", v.getInspectStatus() != null ? v.getInspectStatus().name() : null);
        m.put("inspectError", v.getInspectError());
        String inspectJson = null;
        if (v.getInspectResult() != null) {
            String cacheKey = (v.getId() != null && v.getSha256() != null)
                    ? (v.getId() + ":" + v.getSha256())
                    : null;
            if (cacheKey != null) {
                inspectJson = INSPECT_JSON_CACHE.get(cacheKey);
            }
            if (inspectJson == null) {
                try {
                    inspectJson = PRETTY_MAPPER.writerWithDefaultPrettyPrinter().writeValueAsString(v.getInspectResult());
                    if (cacheKey != null && inspectJson != null) {
                        INSPECT_JSON_CACHE.put(cacheKey, inspectJson);
                    }
                } catch (IOException ignored) {
                }
            }
        }
        m.put("inspectJson", inspectJson);
        m.put("usesHelper", v.isUsesHelper());
        m.put("warnings", v.getWarnings() != null ? v.getWarnings() : List.of());
        m.put("operations", v.getOperations() != null ? v.getOperations() : List.of());
        m.put("files", v.getFiles() != null ? v.getFiles() : List.of());
        return m;
    }
}
