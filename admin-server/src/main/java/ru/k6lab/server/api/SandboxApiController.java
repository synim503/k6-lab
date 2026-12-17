package ru.k6lab.server.api;

import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import ru.k6lab.server.run.K6Flag;
import ru.k6lab.server.script.K6Tool;
import ru.k6lab.server.script.SandboxController;
import ru.k6lab.server.script.SandboxService;
import ru.k6lab.server.script.ScriptService;

import java.io.IOException;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.NoSuchElementException;

/** REST API отладчика скриптов (песочницы k6) для React SPA (/api/v1/sandbox/*). */
@RestController
@RequestMapping("/api/v1/sandbox")
@PreAuthorize("hasAnyRole('ADMIN', 'USER')")
public class SandboxApiController {

    private final SandboxService sandbox;
    private final ScriptService scripts;
    private final K6Tool k6;

    public SandboxApiController(SandboxService sandbox, ScriptService scripts, K6Tool k6) {
        this.sandbox = sandbox;
        this.scripts = scripts;
        this.k6 = k6;
    }

    @GetMapping("/init")
    public Map<String, Object> init() {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("scripts", scripts.list().stream().map(s -> Map.of(
                "id", s.getId(),
                "name", s.getName(),
                "description", s.getDescription() != null ? s.getDescription() : ""
        )).toList());
        out.put("k6Flags", Arrays.stream(K6Flag.values()).filter(f -> !f.isHttpDebug()).map(f -> Map.of(
                "name", f.name(),
                "arg", f.getArg(),
                "title", f.getTitle(),
                "description", f.getDescription(),
                "changesLoad", f.isChangesLoad()
        )).toList());
        out.put("k6Version", k6.version().orElse(null));
        return out;
    }

    @GetMapping("/script/{id}")
    public Map<String, Object> loadScript(@PathVariable Long id) throws IOException {
        return SandboxController.loadScriptPayload(scripts, id);
    }

    @PostMapping("/functions")
    public Map<String, Object> functions(@RequestBody(required = false) Map<String, String> body) {
        return SandboxController.analyzeFunctions(body);
    }

    @PostMapping("/run")
    public Map<String, Object> run(@RequestBody SandboxService.RunRequest req) throws IOException {
        return Map.of("ok", true, "id", sandbox.start(req));
    }

    @GetMapping("/{sid}/log")
    public SandboxService.Chunk log(@PathVariable String sid, @RequestParam(defaultValue = "0") int from) {
        try {
            return sandbox.read(sid, from);
        } catch (IllegalArgumentException e) {
            throw new NoSuchElementException(e.getMessage());
        }
    }

    @PostMapping("/{sid}/stop")
    public Map<String, Object> stop(@PathVariable String sid) {
        sandbox.stop(sid);
        return Map.of("ok", true);
    }

    @PostMapping("/save")
    public Map<String, Object> save(@RequestBody SandboxController.SaveRequest req) throws IOException {
        return SandboxController.savePayload(scripts, req);
    }
}
