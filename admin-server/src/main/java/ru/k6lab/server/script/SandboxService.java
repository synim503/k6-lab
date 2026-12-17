package ru.k6lab.server.script;

import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonIgnore;
import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.lang.Nullable;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.security.authentication.AnonymousAuthenticationToken;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.GrantedAuthority;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.stereotype.Service;
import ru.k6lab.core.script.ScriptAnalyzer;
import ru.k6lab.core.script.ScriptOptionsStripper;
import ru.k6lab.core.util.ZipUtil;
import ru.k6lab.server.common.SecretMasker;
import ru.k6lab.server.run.K6Flag;
import ru.k6lab.server.secret.SecretService;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

/**
 * Отладка нового скрипта: файлы из браузера кладутся во временный каталог, k6 выполняет одну функцию малым числом
 * VU/итераций прямо на сервере админки, вывод читается с позиции. Потом набор файлов сохраняется как обычный скрипт.
 * Процесс k6 запускается с пустым окружением (без переменных и секретов самой админки).
 */
@Service
public class SandboxService {

    private static final Logger log = LoggerFactory.getLogger(SandboxService.class);
    private static final ObjectMapper MAPPER = new ObjectMapper();
    static final int MAX_FILES = 500;
    static final long MAX_TOTAL_BYTES = 50L * 1024 * 1024;
    private static final int MAX_LINES = 20_000;
    private static final int MAX_LINE_CHARS = 65_536;
    private static final int MAX_SESSION_CHARS = 8 * 1024 * 1024;
    private static final int MAX_ACTIVE = 3;
    private static final long KEEP_MS = 30 * 60_000L;
    static final Set<String> SANDBOX_BLOCKING_KEYS;

    static {
        var keys = new java.util.LinkedHashSet<>(ScriptOptionsStripper.SANDBOX_BLOCKING_KEYS);
        keys.add("thresholds");
        keys.add("blockHostnames");
        keys.add("hosts");
        SANDBOX_BLOCKING_KEYS = java.util.Collections.unmodifiableSet(keys);
    }

    /** Файл из браузера: текст либо base64 (бинарные данные, сертификаты и т.п.), либо прямые байты из хранилища. */
    public record FileIn(String path, String text, String base64, @JsonIgnore byte[] rawBytes) {
        public FileIn(String path, String text, String base64) {
            this(path, text, base64, null);
        }

        @JsonCreator
        public static FileIn fromJson(@JsonProperty("path") String path,
                                      @JsonProperty("text") String text,
                                      @JsonProperty("base64") String base64) {
            return new FileIn(path, text, base64, null);
        }

        public static FileIn ofBytes(String path, byte[] rawBytes) {
            return new FileIn(path, null, null, rawBytes);
        }
    }

    public record RunRequest(List<FileIn> files, String entrypoint, String exec, Integer vus, Integer iterations,
                             Integer maxDurationSec, Map<String, String> env, List<String> flags) {
    }

    public record Line(long t, String level, String text) {
    }

    public record Chunk(List<Line> lines, int next, boolean done, Integer exitCode, String note) {
    }

    public record StartResult(String id, String entrypoint, String exec) {
    }

    private static final class Session {
        final String id;
        final Path dir;
        final SecretMasker masker;
        final String ownerUsername;
        final boolean adminSession;
        final List<Line> lines = new ArrayList<>();
        long totalChars;
        boolean truncatedNoticeAdded;
        volatile Process process;
        volatile boolean done;
        volatile Integer exitCode;
        volatile String note;
        final long created = System.currentTimeMillis();
        volatile long finished;
        final java.util.concurrent.CompletableFuture<Void> doneFuture = new java.util.concurrent.CompletableFuture<>();

        Session(String id, Path dir, SecretMasker masker, @Nullable String ownerUsername, boolean adminSession) {
            this.id = id;
            this.dir = dir;
            this.masker = masker != null ? masker : new SecretMasker();
            this.ownerUsername = ownerUsername;
            this.adminSession = adminSession;
        }
    }

    private final K6Tool k6;
    private final AdminHelper helper;
    @Nullable
    private final SecretService secrets;
    private final Map<String, Session> sessions = new ConcurrentHashMap<>();

    public SandboxService(K6Tool k6, AdminHelper helper) {
        this(k6, helper, null);
    }

    @Autowired
    public SandboxService(K6Tool k6, AdminHelper helper, @Nullable SecretService secrets) {
        this.k6 = k6;
        this.helper = helper;
        this.secrets = secrets;
    }

    // ------------------------------------------------------------------ файлы

    private static boolean isScriptOrJsonPath(String path) {
        if (path == null) return false;
        String low = path.toLowerCase(Locale.ROOT);
        return low.endsWith(".js") || low.endsWith(".mjs") || low.endsWith(".cjs")
                || low.endsWith(".ts") || low.endsWith(".json");
    }

    private static boolean isScriptPath(String path) {
        if (path == null) return false;
        String low = path.toLowerCase(Locale.ROOT);
        return low.endsWith(".js") || low.endsWith(".mjs") || low.endsWith(".cjs") || low.endsWith(".ts");
    }

    /** Проверенные файлы: безопасные пути, лимиты на число и размер, очистка UTF-8 BOM у скриптов/JSON. */
    static Map<String, byte[]> decode(List<FileIn> files) {
        if (files == null || files.isEmpty()) {
            throw new IllegalArgumentException("Добавьте хотя бы один файл");
        }
        if (files.size() > MAX_FILES) {
            throw new IllegalArgumentException("Слишком много файлов (максимум " + MAX_FILES + ")");
        }
        Map<String, byte[]> out = new LinkedHashMap<>();
        long total = 0;
        for (FileIn f : files) {
            String path = f.path() == null ? null : ZipUtil.safePath(f.path().trim());
            if (path == null) {
                throw new IllegalArgumentException("Недопустимый путь файла: " + f.path());
            }
            byte[] data;
            if (f.rawBytes() != null) {
                data = f.rawBytes();
                if (isScriptOrJsonPath(path) && data.length >= 3
                        && (data[0] & 0xFF) == 0xEF && (data[1] & 0xFF) == 0xBB && (data[2] & 0xFF) == 0xBF) {
                    byte[] strippedBom = new byte[data.length - 3];
                    System.arraycopy(data, 3, strippedBom, 0, strippedBom.length);
                    data = strippedBom;
                }
            } else if (f.base64() != null && !f.base64().isEmpty()) {
                data = Base64.getDecoder().decode(f.base64());
                if (isScriptOrJsonPath(path) && data.length >= 3
                        && (data[0] & 0xFF) == 0xEF && (data[1] & 0xFF) == 0xBB && (data[2] & 0xFF) == 0xBF) {
                    byte[] strippedBom = new byte[data.length - 3];
                    System.arraycopy(data, 3, strippedBom, 0, strippedBom.length);
                    data = strippedBom;
                }
            } else {
                String txt = f.text() == null ? "" : f.text();
                if (isScriptOrJsonPath(path) && !txt.isEmpty() && txt.charAt(0) == '\uFEFF') {
                    txt = txt.substring(1);
                }
                data = txt.getBytes(StandardCharsets.UTF_8);
            }
            total += data.length;
            if (total > MAX_TOTAL_BYTES) {
                throw new IllegalArgumentException("Файлы больше " + MAX_TOTAL_BYTES / 1024 / 1024 + " МБ");
            }
            if (out.put(path, data) != null) {
                throw new IllegalArgumentException("Файл указан дважды: " + path);
            }
        }
        return out;
    }

    public static byte[] zip(Map<String, byte[]> files) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        try (ZipOutputStream zos = new ZipOutputStream(bos)) {
            for (var e : files.entrySet()) {
                zos.putNextEntry(new ZipEntry(e.getKey()));
                zos.write(e.getValue());
                zos.closeEntry();
            }
        }
        return bos.toByteArray();
    }

    private static final int MAX_FINISHED_RETAINED = 10;
    private final java.util.concurrent.Semaphore activeSlots = new java.util.concurrent.Semaphore(MAX_ACTIVE);
    private final java.util.concurrent.ScheduledExecutorService killerScheduler = java.util.concurrent.Executors.newScheduledThreadPool(1, r -> {
        Thread t = new Thread(r, "sandbox-killer");
        t.setDaemon(true);
        return t;
    });

    // ------------------------------------------------------------------ запуск

    public String start(RunRequest req) throws IOException {
        return startDetailed(req).id();
    }

    public StartResult startDetailed(RunRequest req) throws IOException {
        return startDetailed(req, currentCallerUsername(), isCurrentCallerAdmin());
    }

    public StartResult startDetailed(RunRequest req, boolean callerIsAdmin) throws IOException {
        return startDetailed(req, currentCallerUsername(), callerIsAdmin);
    }

    public StartResult startDetailed(RunRequest req, @Nullable String ownerUsername, boolean callerIsAdmin) throws IOException {
        cleanup();
        boolean slotAcquired;
        try {
            slotAcquired = activeSlots.tryAcquire(15, TimeUnit.SECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Ожидание свободного слота песочницы прервано");
        }
        if (!slotAcquired) {
            throw new IllegalStateException("Уже идёт " + MAX_ACTIVE + " отладочных запусков: дождитесь завершения или остановите их");
        }
        boolean handoffToPump = false;
        Path dir = null;
        String id = null;
        Session s = null;
        try {
            Path k6bin = k6.locate().orElseThrow(() -> new IllegalStateException(
                    "k6 не найден на сервере админки: загрузите k6 для архитектуры сервера в «Дистрибутивы» или задайте K6LAB_K6_PATH"));
            Map<String, byte[]> files = decode(req.files());
            String entry = req.entrypoint() == null ? "" : req.entrypoint().trim();
            if (entry.isEmpty() || ZipUtil.safePath(entry) == null || !files.containsKey(ZipUtil.safePath(entry))) {
                throw new IllegalArgumentException("Укажите основной файл скрипта из добавленных");
            }
            entry = ZipUtil.safePath(entry);
            List<K6Flag> flags = K6Flag.parse(req.flags());

            List<String> preflightNotes = new ArrayList<>();
            String effectiveExec = req.exec() == null || req.exec().isBlank() ? "default" : req.exec().trim();
            if (isScriptPath(entry)) {
                String entrySource = new String(files.get(entry), StandardCharsets.UTF_8);
                var stripped = ScriptOptionsStripper.strip(entrySource, SANDBOX_BLOCKING_KEYS);
                if (stripped.changed()) {
                    entrySource = stripped.source();
                    files.put(entry, entrySource.getBytes(StandardCharsets.UTF_8));
                    preflightNotes.add("Из options скрипта для отладки исключены параметры нагрузки: "
                            + String.join(", ", stripped.removed()) + " (применены параметры песочницы)");
                }
                if ("default".equals(effectiveExec)) {
                    List<String> ops = ScriptAnalyzer.analyze(entrySource).operations().stream()
                            .map(ScriptAnalyzer.Operation::name)
                            .toList();
                    if (!ops.isEmpty() && !ops.contains(ScriptAnalyzer.DEFAULT_FUNCTION)) {
                        effectiveExec = ops.get(0);
                        preflightNotes.add("Функция default не экспортирована — автоматически выбрана операция: " + effectiveExec + "()");
                    }
                }
            }

            SecretMasker masker = new SecretMasker();
            Map<String, String> resolvedEnv = resolveEnvSecrets(req.env(), masker, callerIsAdmin);

            RunRequest effectiveReq = new RunRequest(
                    req.files(), entry, effectiveExec, req.vus(), req.iterations(), req.maxDurationSec(), resolvedEnv, req.flags()
            );

            dir = Files.createTempDirectory("k6lab-sandbox");
            for (var e : files.entrySet()) {
                Path p = dir.resolve(e.getKey()).normalize();
                if (!p.startsWith(dir)) {
                    throw new IllegalArgumentException("Недопустимый путь файла: " + e.getKey());
                }
                Files.createDirectories(p.getParent());
                Files.write(p, e.getValue());
            }
            Files.createDirectories(dir.resolve("__admin"));
            Files.write(dir.resolve("__admin/admin.js"), helper.content());
            Path cfg = dir.resolve("__sandbox-config.json");
            Files.writeString(cfg, config(effectiveReq, callerIsAdmin), StandardCharsets.UTF_8);

            List<String> cmd = new ArrayList<>(List.of(k6bin.toString(), "run", "--quiet", "--no-color", "--address=", "--config", cfg.toString()));
            flags.forEach(f -> cmd.add(f.getArg()));
            cmd.add(entry);

            ProcessBuilder pb = new ProcessBuilder(cmd).directory(dir.toFile()).redirectErrorStream(true);
            // пустое окружение: переменные и секреты самой админки скрипту не видны
            pb.environment().clear();
            String path = System.getenv("PATH");
            pb.environment().put("PATH", path == null ? "/usr/bin:/bin" : path);
            // на Windows (dev) без системных переменных Go-программы не стартуют
            for (String k : new String[]{"SystemRoot", "SYSTEMROOT", "TEMP", "TMP"}) {
                if (System.getenv(k) != null) {
                    pb.environment().put(k, System.getenv(k));
                }
            }
            pb.environment().put("HOME", dir.toString());
            pb.environment().put("K6_NO_USAGE_REPORT", "true");
            pb.environment().put("K6_NO_VERSION_CHECK", "true");
            pb.environment().put("K6_AUTO_EXTENSION_RESOLUTION", "false");
            resolvedEnv.forEach((k, v) -> {
                if (k != null && k.matches("[A-Za-z_][A-Za-z0-9_]*") && !isForbiddenSandboxEnvKey(k) && v != null) {
                    pb.environment().put(k, v);
                }
            });
            id = UUID.randomUUID().toString();
            s = new Session(id, dir, masker, ownerUsername, callerIsAdmin);
            sessions.put(id, s);
            Path finalDir = dir;
            add(s, "INFO", "$ k6 run " + String.join(" ", cmd.subList(2, cmd.size()).stream()
                    .map(a -> a.startsWith(finalDir.toString()) ? a.substring(finalDir.toString().length() + 1) : a).toList()));
            for (String note : preflightNotes) {
                add(s, "INFO", note);
            }
            s.process = pb.start();
            s.process.getOutputStream().close();
            int limit = Math.max(5, Math.min(req.maxDurationSec() == null ? 300 : req.maxDurationSec(), 3600));
            Session fs = s;
            Thread t = new Thread(() -> pump(fs, limit), "sandbox-" + id);
            t.setDaemon(true);
            handoffToPump = true;
            t.start();
            return new StartResult(id, entry, effectiveExec);
        } catch (IOException | RuntimeException e) {
            if (id != null) {
                sessions.remove(id);
            }
            if (s != null && s.process != null && s.process.isAlive()) {
                killTree(s.process, true);
            }
            if (dir != null) {
                deleteQuietly(dir);
            }
            throw e;
        } finally {
            if (!handoffToPump) {
                activeSlots.release();
            }
        }
    }

    @Nullable
    private static String currentCallerUsername() {
        Authentication auth = SecurityContextHolder.getContext().getAuthentication();
        if (auth == null || !auth.isAuthenticated() || auth instanceof AnonymousAuthenticationToken) {
            return null;
        }
        String name = auth.getName();
        return (name == null || name.isBlank()) ? null : name;
    }

    private static boolean isCurrentCallerAdmin() {
        Authentication auth = SecurityContextHolder.getContext().getAuthentication();
        if (auth == null || !auth.isAuthenticated() || auth instanceof AnonymousAuthenticationToken || auth.getAuthorities() == null) {
            return false;
        }
        for (GrantedAuthority ga : auth.getAuthorities()) {
            if ("ROLE_ADMIN".equals(ga.getAuthority())) {
                return true;
            }
        }
        return false;
    }

    private static void verifySessionAccess(Session s, @Nullable String callerUsername, boolean callerIsAdmin) {
        if (callerIsAdmin) {
            return;
        }
        if (!s.adminSession && Objects.equals(s.ownerUsername, callerUsername)) {
            return;
        }
        throw new AccessDeniedException("Нет доступа к чужому отладочному запуску песочницы");
    }

    private static boolean isForbiddenSandboxEnvKey(String key) {
        String up = key.toUpperCase(Locale.ROOT);
        return up.equals("PATH") || up.equals("HOME") || up.equals("SYSTEMROOT")
                || up.equals("TEMP") || up.equals("TMP")
                || up.equals("HTTP_PROXY") || up.equals("HTTPS_PROXY")
                || up.equals("ALL_PROXY") || up.equals("NO_PROXY")
                || up.equals("SSLKEYLOGFILE") || up.equals("GODEBUG") || up.equals("GOMEMLIMIT")
                || up.startsWith("K6_") || up.startsWith("XK6_")
                || up.startsWith("LD_") || up.startsWith("DYLD_")
                || up.startsWith("AWS_") || up.startsWith("GOOGLE_") || up.startsWith("AZURE_");
    }

    private Map<String, String> resolveEnvSecrets(Map<String, String> rawEnv, SecretMasker masker, boolean callerIsAdmin) {
        Map<String, String> out = new LinkedHashMap<>();
        if (rawEnv == null || rawEnv.isEmpty()) {
            return out;
        }
        Set<String> referenced = SecretService.referencedNames(rawEnv);
        Map<String, String> secretValues = Map.of();
        if (!referenced.isEmpty()) {
            if (!callerIsAdmin) {
                throw new AccessDeniedException(
                        "Использование глобальных секретов ${secret:...} в локальной песочнице доступно только администратору; для прогона с секретами используйте запуск на генераторе"
                );
            }
            if (secrets == null) {
                throw new IllegalStateException("Сервис секретов недоступен для раскрытия ${secret:...}");
            }
            secrets.requireExist(referenced);
            secretValues = secrets.resolve(referenced);
            masker.addAll(secretValues.values());
        }
        Map<String, String> resolvedSecrets = secretValues;
        rawEnv.forEach((k, v) -> {
            if (k == null) {
                return;
            }
            if (v == null || resolvedSecrets.isEmpty()) {
                out.put(k, v);
                return;
            }
            Matcher m = SecretService.REF.matcher(v);
            StringBuilder sb = new StringBuilder();
            while (m.find()) {
                String val = resolvedSecrets.getOrDefault(m.group(1), "");
                m.appendReplacement(sb, Matcher.quoteReplacement(val));
            }
            m.appendTail(sb);
            out.put(k, sb.toString());
        });
        return out;
    }

    /** Конфиг для k6: один сценарий, выполняющий выбранную функцию (или default), по умолчанию 1 VU и 1 итерация. */
    static String config(RunRequest req) {
        return config(req, false);
    }

    static String config(RunRequest req, boolean callerIsAdmin) {
        ObjectNode sc = MAPPER.createObjectNode();
        sc.put("executor", "per-vu-iterations");
        sc.put("vus", clamp(req.vus(), 1, 50, 1));
        sc.put("iterations", clamp(req.iterations(), 1, 1000, 1));
        sc.put("maxDuration", clamp(req.maxDurationSec(), 5, 3600, 300) + "s");
        // «default» - основная функция: поле exec для неё не задаётся
        if (req.exec() != null && !req.exec().isBlank() && !"default".equals(req.exec().trim())) {
            if (!req.exec().trim().matches("[A-Za-z_$][A-Za-z0-9_$]*")) {
                throw new IllegalArgumentException("Некорректное имя функции: " + req.exec());
            }
            sc.put("exec", req.exec().trim());
        }
        ObjectNode root = MAPPER.createObjectNode();
        ArrayNode blocked = root.putArray("blockHostnames");
        blocked.add("169.254.169.254");
        blocked.add("metadata.google.internal");
        blocked.add("100.100.100.200");
        if (!callerIsAdmin) {
            // Примечание: k6 blockHostnames принимает только DNS/IPv4-шаблоны без двоеточий (IPv6-литералы с ':' вызывают exitCode 104)
            blocked.add("127.0.0.1");
            blocked.add("0.0.0.0");
            blocked.add("localhost");
            blocked.add("*.localhost");
            blocked.add("ip6-localhost");
            blocked.add("ip6-loopback");
            blocked.add("metadata.goog");
        }
        root.putObject("scenarios").set("debug", sc);
        return root.toString();
    }

    private static int clamp(Integer v, int min, int max, int def) {
        return v == null ? def : Math.max(min, Math.min(max, v));
    }

    private void pump(Session s, int limitSec) {
        var timeoutTask = killerScheduler.schedule(() -> {
            if (s.process != null && s.process.isAlive()) {
                s.note = "Остановлено по времени (" + limitSec + " с)";
                killTree(s.process, true);
            }
        }, limitSec + 15L, TimeUnit.SECONDS);
        try (InputStreamReader r = new InputStreamReader(s.process.getInputStream(), StandardCharsets.UTF_8)) {
            char[] buf = new char[8192];
            StringBuilder lineBuf = new StringBuilder(256);
            boolean overflowed = false;
            boolean lastWasCr = false;
            int n;
            while ((n = r.read(buf)) != -1) {
                for (int i = 0; i < n; i++) {
                    char c = buf[i];
                    if (lastWasCr) {
                        lastWasCr = false;
                        if (c == '\n') {
                            continue;
                        }
                    }
                    if (c == '\r' || c == '\n') {
                        if (c == '\r') {
                            lastWasCr = true;
                        }
                        String line = overflowed ? lineBuf + "…" : lineBuf.toString();
                        add(s, level(line), line);
                        if (lineBuf.capacity() > 65_536) {
                            lineBuf = new StringBuilder(256);
                        } else {
                            lineBuf.setLength(0);
                        }
                        overflowed = false;
                    } else if (!overflowed) {
                        if (lineBuf.length() < MAX_LINE_CHARS) {
                            lineBuf.append(c);
                        } else {
                            overflowed = true;
                        }
                    }
                }
            }
            if (lineBuf.length() > 0 || overflowed) {
                String line = overflowed ? lineBuf + "…" : lineBuf.toString();
                add(s, level(line), line);
            }
            s.exitCode = s.process.waitFor();
        } catch (IOException | InterruptedException e) {
            if (e instanceof InterruptedException) {
                Thread.currentThread().interrupt();
            }
            if (s.note == null) {
                s.note = "Ошибка чтения вывода: " + e.getMessage();
            }
        } finally {
            timeoutTask.cancel(false);
            if (s.exitCode == null && s.process != null) {
                try {
                    if (s.process.waitFor(2, TimeUnit.SECONDS)) {
                        s.exitCode = s.process.exitValue();
                    }
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                } catch (IllegalThreadStateException ignored) {
                }
            }
            deleteQuietly(s.dir);
            s.finished = System.currentTimeMillis();
            s.done = true;
            activeSlots.release();
            s.doneFuture.complete(null);
        }
    }

    private static void add(Session s, String level, String text) {
        String masked = s.masker.mask(text == null ? "" : text);
        String t = masked.length() > MAX_LINE_CHARS ? masked.substring(0, MAX_LINE_CHARS) + "…" : masked;
        synchronized (s.lines) {
            if (s.lines.size() < MAX_LINES && s.totalChars + t.length() <= MAX_SESSION_CHARS) {
                s.lines.add(new Line(System.currentTimeMillis(), level, t));
                s.totalChars += t.length();
            } else if (!s.truncatedNoticeAdded) {
                s.truncatedNoticeAdded = true;
                s.lines.add(new Line(System.currentTimeMillis(), "WARN",
                        "… вывод обрезан (превышен лимит буфера отладки: " + MAX_LINES + " строк / 8 МБ)"));
            }
        }
    }

    /** Уровень по формату лога k6 (time="..." level=warning msg=...), для остального вывода (итог, console.log) - INFO. */
    static String level(String line) {
        if (line == null || line.isEmpty()) {
            return "INFO";
        }
        int msgIdx = line.indexOf(" msg=");
        String header = msgIdx > 0 ? line.substring(0, msgIdx) : line;
        int i = header.startsWith("level=") ? 0 : header.indexOf(" level=");
        if (i >= 0) {
            String rest = header.substring(i + (header.startsWith("level=") ? 6 : 7));
            if (rest.startsWith("error") || rest.startsWith("fatal") || rest.startsWith("panic")) {
                return "ERROR";
            }
            if (rest.startsWith("warn")) {
                return "WARN";
            }
            if (rest.startsWith("debug")) {
                return "DEBUG";
            }
            return "INFO";
        }
        if (line.startsWith("ERRO[")) {
            return "ERROR";
        }
        if (line.startsWith("WARN[")) {
            return "WARN";
        }
        return "INFO";
    }

    public Chunk read(String id, int from) {
        return read(id, from, currentCallerUsername(), isCurrentCallerAdmin());
    }

    public Chunk read(String id, int from, @Nullable String callerUsername, boolean callerIsAdmin) {
        Session s = sessions.get(id);
        if (s == null) {
            throw new IllegalArgumentException("Отладочный запуск не найден (возможно, истёк срок хранения)");
        }
        verifySessionAccess(s, callerUsername, callerIsAdmin);
        List<Line> part;
        int next;
        synchronized (s.lines) {
            int start = Math.max(0, Math.min(from, s.lines.size()));
            part = new ArrayList<>(s.lines.subList(start, s.lines.size()));
            next = s.lines.size();
        }
        return new Chunk(part, next, s.done, s.exitCode, s.masker.mask(s.note));
    }

    public void stop(String id) {
        stop(id, currentCallerUsername(), isCurrentCallerAdmin());
    }

    public void stop(String id, @Nullable String callerUsername, boolean callerIsAdmin) {
        Session s = sessions.get(id);
        if (s == null) {
            return;
        }
        verifySessionAccess(s, callerUsername, callerIsAdmin);
        if (s.process != null && s.process.isAlive()) {
            s.note = "Остановлено пользователем";
            killTree(s.process, false);
            // Эскалация в SIGKILL через 5 с, если скрипт завис и не реагирует на SIGTERM
            killerScheduler.schedule(() -> {
                if (s.process != null && s.process.isAlive()) {
                    killTree(s.process, true);
                }
            }, 5, TimeUnit.SECONDS);
        }
    }

    /** Ожидание завершения сессии без поллинга Thread.sleep. */
    public boolean awaitDone(String id, long timeout, TimeUnit unit) throws InterruptedException {
        Session s = sessions.get(id);
        if (s == null || s.done) {
            return true;
        }
        try {
            s.doneFuture.get(Math.max(1L, timeout), unit);
            return true;
        } catch (java.util.concurrent.TimeoutException | java.util.concurrent.ExecutionException e) {
            return s.done;
        }
    }

    /** Принудительная остановка по таймауту ожидания MCP с дожиданием завершения pump-потока и освобождения слота. */
    public void stopByWaitTimeout(String id, int waitSec, long awaitDoneMs) {
        Session s = sessions.get(id);
        if (s == null) {
            return;
        }
        if (s.process != null && s.process.isAlive()) {
            s.note = "Остановлено по таймауту ожидания MCP (" + waitSec + " с)";
            killTree(s.process, true);
        }
        if (!s.done) {
            try {
                s.doneFuture.get(Math.max(200L, awaitDoneMs), TimeUnit.MILLISECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            } catch (java.util.concurrent.TimeoutException | java.util.concurrent.ExecutionException ignored) {
            }
        }
    }

    /** Каталоги завершённых отладочных запусков удаляются по расписанию, а не только при следующем запуске. */
    @org.springframework.scheduling.annotation.Scheduled(fixedDelay = 600_000, initialDelay = 600_000)
    public void purge() {
        cleanup();
    }

    private void cleanup() {
        long now = System.currentTimeMillis();
        sessions.entrySet().removeIf(e -> {
            Session s = e.getValue();
            boolean old = s.done && now - s.finished > KEEP_MS;
            if (old) {
                deleteQuietly(s.dir);
            }
            return old;
        });
        // Ограничиваем число завершённых сессий в памяти, чтобы их буферы логов не росли бесконечно
        List<Map.Entry<String, Session>> finished = sessions.entrySet().stream()
                .filter(e -> e.getValue().done)
                .sorted(java.util.Comparator.comparingLong(e -> e.getValue().finished))
                .toList();
        int excess = finished.size() - MAX_FINISHED_RETAINED;
        for (int i = 0; i < excess; i++) {
            var e = finished.get(i);
            if (sessions.remove(e.getKey(), e.getValue())) {
                deleteQuietly(e.getValue().dir);
            }
        }
    }

    @jakarta.annotation.PreDestroy
    void shutdown() {
        killerScheduler.shutdownNow();
        for (Session s : sessions.values()) {
            if (s.process != null && s.process.isAlive()) {
                killTree(s.process, true);
            }
            deleteQuietly(s.dir);
        }
        sessions.clear();
    }

    private static void killTree(Process p, boolean force) {
        if (p == null) {
            return;
        }
        ProcessHandle handle = null;
        try {
            handle = p.toHandle();
        } catch (Exception ignored) {
        }
        // Сначала останавливаем родителя, чтобы он не породил новых потомков во время обхода дерева
        if (force) {
            p.destroyForcibly();
        } else {
            p.destroy();
        }
        if (handle != null) {
            try {
                handle.descendants().forEach(h -> {
                    if (force) {
                        h.destroyForcibly();
                    } else {
                        h.destroy();
                    }
                });
            } catch (Exception ignored) {
            }
        }
        if (force) {
            closeQuietly(p.getOutputStream());
            closeQuietly(p.getInputStream());
            closeQuietly(p.getErrorStream());
        }
    }

    private static void closeQuietly(java.io.Closeable c) {
        if (c == null) {
            return;
        }
        try {
            c.close();
        } catch (IOException ignored) {
        }
    }

    private static void deleteQuietly(Path dir) {
        if (dir == null || !Files.exists(dir)) {
            return;
        }
        try (var walk = Files.walk(dir)) {
            walk.sorted(Comparator.reverseOrder()).forEach(p -> p.toFile().delete());
        } catch (IOException e) {
            log.debug("Не удалось удалить {}: {}", dir, e.getMessage());
        }
    }
}
