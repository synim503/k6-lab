package ru.k6lab.server.script;

import org.springframework.http.ResponseEntity;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.stereotype.Controller;
import org.springframework.ui.Model;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseBody;
import ru.k6lab.core.util.ZipUtil;
import ru.k6lab.server.run.K6Flag;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.util.Arrays;
import java.util.List;
import java.util.Map;

/** Режим отладки: собрать скрипт из файлов в браузере, выполнить на сервере, посмотреть лог и сохранить. */
@Controller
@RequestMapping("/scripts/sandbox")
@PreAuthorize("hasAnyRole('ADMIN', 'USER')")
public class SandboxController {

    private final SandboxService sandbox;
    private final ScriptService scripts;
    private final K6Tool k6;

    public SandboxController(SandboxService sandbox, ScriptService scripts, K6Tool k6) {
        this.sandbox = sandbox;
        this.scripts = scripts;
        this.k6 = k6;
    }

    @GetMapping
    public String page(@RequestParam(required = false) Long script, Model model) {
        model.addAttribute("scriptList", scripts.list());
        model.addAttribute("preselect", script);
        model.addAttribute("k6Flags", Arrays.asList(K6Flag.values()));
        model.addAttribute("k6Version", k6.version().orElse(null));
        return "scripts/sandbox";
    }

    @PostMapping("/run")
    @ResponseBody
    public ResponseEntity<Map<String, Object>> run(@RequestBody SandboxService.RunRequest req) {
        try {
            return ResponseEntity.ok(Map.of("id", sandbox.start(req)));
        } catch (AccessDeniedException e) {
            return ResponseEntity.status(403).body(Map.of("error", String.valueOf(e.getMessage())));
        } catch (IllegalArgumentException | IllegalStateException | IOException e) {
            return ResponseEntity.badRequest().body(Map.of("error", String.valueOf(e.getMessage())));
        }
    }

    @GetMapping("/{sid}/log")
    @ResponseBody
    public ResponseEntity<?> log(@PathVariable String sid, @RequestParam(defaultValue = "0") int from) {
        try {
            return ResponseEntity.ok(sandbox.read(sid, from));
        } catch (AccessDeniedException e) {
            return ResponseEntity.status(403).body(Map.of("error", e.getMessage()));
        } catch (IllegalArgumentException e) {
            return ResponseEntity.status(404).body(Map.of("error", e.getMessage()));
        }
    }

    /** Функции нагрузки в исходнике основного файла: тот же анализатор, что определяет операции при загрузке скрипта. */
    @PostMapping("/functions")
    @ResponseBody
    public Map<String, Object> functions(@RequestBody Map<String, String> body) {
        return analyzeFunctions(body);
    }

    public static Map<String, Object> analyzeFunctions(Map<String, String> body) {
        String source = body != null ? body.getOrDefault("source", "") : "";
        if (source == null || source.length() > 2_000_000) {
            return Map.of("functions", List.of());
        }
        return Map.of("functions", ru.k6lab.core.script.ScriptAnalyzer.analyze(source).operations().stream()
                .map(ru.k6lab.core.script.ScriptAnalyzer.Operation::name).toList());
    }

    @PostMapping("/{sid}/stop")
    @ResponseBody
    public ResponseEntity<Map<String, Object>> stop(@PathVariable String sid) {
        try {
            sandbox.stop(sid);
            return ResponseEntity.ok(Map.of("ok", true));
        } catch (AccessDeniedException e) {
            return ResponseEntity.status(403).body(Map.of("ok", false, "error", e.getMessage()));
        }
    }

    /** Лимит на загрузку существующего скрипта в отладчик: файлы целиком уходят в браузер. */
    public static final long MAX_LOAD_BYTES = 20L * 1024 * 1024;

    /** Файлы последней версии существующего скрипта для отладчика (текст как есть, остальное base64). */
    @GetMapping("/script/{id}")
    @ResponseBody
    public ResponseEntity<?> loadScript(@PathVariable Long id) {
        try {
            return ResponseEntity.ok(loadScriptPayload(scripts, id));
        } catch (IllegalArgumentException | IllegalStateException | IOException e) {
            return ResponseEntity.badRequest().body(Map.of("error", String.valueOf(e.getMessage())));
        }
    }

    public static Map<String, Object> loadScriptPayload(ScriptService scripts, Long id) throws IOException {
        Script s = scripts.get(id);
        ScriptVersion v = scripts.latest(id).orElseThrow(() -> new IllegalArgumentException("У скрипта нет версий"));
        Map<String, byte[]> files = ZipUtil.readAll(new ByteArrayInputStream(scripts.zipBytes(v)));
        long total = files.values().stream().mapToLong(b -> b.length).sum();
        if (total > MAX_LOAD_BYTES) {
            throw new IllegalArgumentException("Скрипт слишком большой для отладки в браузере: " + total / 1024 / 1024 + " МБ, максимум "
                    + MAX_LOAD_BYTES / 1024 / 1024 + " МБ");
        }
        List<SandboxService.FileIn> out = new java.util.ArrayList<>();
        for (var e : files.entrySet()) {
            String text = utf8(e.getValue());
            out.add(text != null ? new SandboxService.FileIn(e.getKey(), text, null)
                    : new SandboxService.FileIn(e.getKey(), null, java.util.Base64.getEncoder().encodeToString(e.getValue())));
        }
        Map<String, Object> body = new java.util.LinkedHashMap<>();
        body.put("id", s.getId());
        body.put("name", s.getName());
        body.put("version", v.getNumber());
        body.put("entrypoint", v.getEntrypoint());
        body.put("env", s.getEnv());
        body.put("files", out);
        return body;
    }

    /** Строгое декодирование UTF-8: null для бинарных данных (в т.ч. с нулевыми байтами). */
    private static String utf8(byte[] data) {
        for (byte b : data) {
            if (b == 0) {
                return null;
            }
        }
        try {
            return java.nio.charset.StandardCharsets.UTF_8.newDecoder()
                    .onMalformedInput(java.nio.charset.CodingErrorAction.REPORT)
                    .onUnmappableCharacter(java.nio.charset.CodingErrorAction.REPORT)
                    .decode(java.nio.ByteBuffer.wrap(data)).toString();
        } catch (java.nio.charset.CharacterCodingException e) {
            return null;
        }
    }

    /** scriptId задан - сохраняем как новую версию существующего скрипта, иначе создаём новый скрипт. */
    public record SaveRequest(String name, String description, String entrypoint, List<SandboxService.FileIn> files,
                              Long scriptId, String comment, Map<String, String> env) {
    }

    /** Имена переменных окружения: как у скрипта в нагрузке. */
    private static final java.util.regex.Pattern ENV_NAME = java.util.regex.Pattern.compile("^[A-Za-z_][A-Za-z0-9_]{0,100}$");

    public static Map<String, String> cleanEnv(Map<String, String> env) {
        Map<String, String> out = new java.util.LinkedHashMap<>();
        if (env != null) {
            env.forEach((k, v) -> {
                if (k == null || !ENV_NAME.matcher(k.strip()).matches()) {
                    throw new IllegalArgumentException("Переменная окружения «" + k + "»: допустимы латиница, цифры и _, имя не начинается с цифры");
                }
                out.put(k.strip(), v == null ? "" : v);
            });
        }
        return out;
    }

    public static Map<String, Object> savePayload(ScriptService scripts, SaveRequest req) throws IOException {
        Map<String, byte[]> files = SandboxService.decode(req.files());
        if (req.scriptId() != null) {
            ScriptVersion nv = scripts.addVersionFromFiles(req.scriptId(), files,
                    req.entrypoint() == null ? "" : req.entrypoint(),
                    req.comment() == null || req.comment().isBlank() ? "правка в режиме отладки" : req.comment());
            if (req.env() != null) {
                scripts.updateEnv(req.scriptId(), cleanEnv(req.env()));
            }
            return Map.of(
                    "ok", true,
                    "redirect", "/scripts/" + req.scriptId() + "/versions/" + nv.getId(),
                    "scriptId", req.scriptId(),
                    "version", nv.getNumber(),
                    "name", scripts.get(req.scriptId()).getName());
        }
        ScriptVersion v = scripts.createFromFiles(req.name() == null ? "" : req.name(),
                req.description() == null ? "" : req.description(), files,
                req.entrypoint() == null ? "" : req.entrypoint(), "создан в режиме отладки");
        if (req.env() != null && !req.env().isEmpty()) {
            scripts.updateEnv(v.getScriptId(), cleanEnv(req.env()));
        }
        return Map.of(
                "ok", true,
                "redirect", "/scripts/" + v.getScriptId(),
                "scriptId", v.getScriptId(),
                "version", v.getNumber(),
                "name", req.name() == null ? "" : req.name().strip());
    }

    /** Сохранение набора файлов как обычного скрипта (версия 1) или новой версии без схлопывания каталогов. */
    @PostMapping("/save")
    @ResponseBody
    public ResponseEntity<Map<String, Object>> save(@RequestBody SaveRequest req) {
        try {
            return ResponseEntity.ok(savePayload(scripts, req));
        } catch (IllegalArgumentException | IllegalStateException | IOException e) {
            return ResponseEntity.badRequest().body(Map.of("error", String.valueOf(e.getMessage())));
        }
    }
}
