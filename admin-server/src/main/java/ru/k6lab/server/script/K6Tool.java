package ru.k6lab.server.script;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;
import ru.k6lab.server.common.StorageService;
import ru.k6lab.server.config.AppProperties;
import ru.k6lab.server.distribution.DistributionArtifact;
import ru.k6lab.server.distribution.DistributionService;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.TimeUnit;

/**
 * k6 на сервере админки: {@code k6 inspect} при сохранении версии скрипта и
 * {@code k6 inspect --execution-requirements} для требований к ресурсам. k6 берётся из настроек, из дистрибутивов
 * (версия по умолчанию для архитектуры сервера) либо из PATH.
 */
@Component
public class K6Tool {

    private static final Logger log = LoggerFactory.getLogger(K6Tool.class);
    private static final ObjectMapper MAPPER = new ObjectMapper();

    public record Result(int exitCode, String stdout, String stderr, boolean timedOut) {
        public boolean ok() {
            return exitCode == 0 && !timedOut;
        }
    }

    public record Inspect(ScriptVersion.InspectStatus status, Map<String, Object> options, String error) {
    }

    private final AppProperties props;
    private final DistributionService distributions;
    private final StorageService storage;
    private volatile Path cached;
    private volatile long cachedAt;
    private volatile boolean negativeCached;
    private volatile long negativeCachedAt;
    private volatile String cachedVersion;
    private volatile Path cachedVersionPath;
    private static final long POSITIVE_CACHE_TTL_MS = 60_000L;
    private static final long NEGATIVE_CACHE_TTL_MS = 30_000L;
    private static final int MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
    private static final java.util.concurrent.Semaphore INSPECT_SEMAPHORE = new java.util.concurrent.Semaphore(4);
    private final java.util.concurrent.atomic.AtomicInteger readerThreadSeq = new java.util.concurrent.atomic.AtomicInteger(1);
    private final java.util.concurrent.ThreadPoolExecutor streamReader = createStreamReaderPool();

    private java.util.concurrent.ThreadPoolExecutor createStreamReaderPool() {
        java.util.concurrent.ThreadPoolExecutor pool = new java.util.concurrent.ThreadPoolExecutor(
                16, 16, 60L, TimeUnit.SECONDS,
                new java.util.concurrent.LinkedBlockingQueue<>(128),
                r -> {
                    Thread t = new Thread(r, "k6tool-io-" + readerThreadSeq.getAndIncrement());
                    t.setDaemon(true);
                    return t;
                },
                new java.util.concurrent.ThreadPoolExecutor.CallerRunsPolicy()
        );
        pool.allowCoreThreadTimeOut(true);
        return pool;
    }

    @jakarta.annotation.PreDestroy
    void shutdown() {
        streamReader.shutdownNow();
    }

    public K6Tool(AppProperties props, DistributionService distributions, StorageService storage) {
        this.props = props;
        this.distributions = distributions;
        this.storage = storage;
    }

    public void invalidateCache() {
        cached = null;
        cachedAt = 0L;
        negativeCached = false;
        negativeCachedAt = 0L;
        cachedVersion = null;
        cachedVersionPath = null;
    }

    public Optional<Path> locate() {
        long now = System.currentTimeMillis();
        Path cur = cached;
        if (cur != null && now - cachedAt < POSITIVE_CACHE_TTL_MS
                && (Files.isExecutable(cur) || "k6".equals(cur.toString()))) {
            return Optional.of(cur);
        }
        if (negativeCached && now - negativeCachedAt < NEGATIVE_CACHE_TTL_MS) {
            return Optional.empty();
        }
        synchronized (this) {
            now = System.currentTimeMillis();
            cur = cached;
            if (cur != null && now - cachedAt < POSITIVE_CACHE_TTL_MS
                    && (Files.isExecutable(cur) || "k6".equals(cur.toString()))) {
                return Optional.of(cur);
            }
            if (negativeCached && now - negativeCachedAt < NEGATIVE_CACHE_TTL_MS) {
                return Optional.empty();
            }
            cached = null;
            if (props.getK6Path() != null && !props.getK6Path().isBlank()) {
                Path p = Path.of(props.getK6Path());
                if (Files.isExecutable(p)) {
                    return remember(p);
                }
            }
            Optional<Path> fromArtifact = fromArtifact();
            if (fromArtifact.isPresent()) {
                return remember(fromArtifact.get());
            }
            Optional<Path> fromDist = fromDistDir();
            if (fromDist.isPresent()) {
                return remember(fromDist.get());
            }
            Optional<Path> fromPath = fromPath();
            if (fromPath.isPresent()) {
                return remember(fromPath.get());
            }
            negativeCached = true;
            negativeCachedAt = System.currentTimeMillis();
            return Optional.empty();
        }
    }

    private Optional<Path> remember(Path p) {
        negativeCached = false;
        negativeCachedAt = 0L;
        cached = p;
        cachedAt = System.currentTimeMillis();
        return Optional.of(p);
    }

    private Optional<Path> fromArtifact() {
        String os = System.getProperty("os.name", "").toLowerCase();
        if (!os.contains("linux")) {
            return Optional.empty();
        }
        String arch = System.getProperty("os.arch", "");
        DistributionArtifact.Arch a = arch.equals("amd64") || arch.equals("x86_64") ? DistributionArtifact.Arch.LINUX_AMD64
                : arch.equals("aarch64") ? DistributionArtifact.Arch.LINUX_ARM64 : null;
        if (a == null) {
            return Optional.empty();
        }
        Optional<DistributionArtifact> art = distributions.defaultK6For(a);
        if (art.isEmpty()) {
            return Optional.empty();
        }
        try {
            Path dir = props.getStorageDir().resolve("tools").toAbsolutePath();
            Files.createDirectories(dir);
            Path bin = dir.resolve("k6-" + art.get().getSha256().substring(0, 12));
            if (!Files.isExecutable(bin)) {
                Path tmp = dir.resolve(bin.getFileName() + ".part");
                try (InputStream in = storage.open(art.get().getStorageKey())) {
                    Files.copy(in, tmp, StandardCopyOption.REPLACE_EXISTING);
                }
                tmp.toFile().setExecutable(true, false);
                Files.move(tmp, bin, StandardCopyOption.REPLACE_EXISTING);
                bin.toFile().setExecutable(true, false);
            }
            if (!Files.isExecutable(bin)) {
                log.warn("Бинарник k6 в {} не имеет прав на исполнение (возможно, раздел смонтирован с noexec) — пробуем dist/ или PATH", bin);
                return Optional.empty();
            }
            return Optional.of(bin);
        } catch (IOException e) {
            log.warn("Не удалось подготовить k6 из дистрибутива: {}", e.toString());
            return Optional.empty();
        }
    }

    /** Запасной поиск k6 прямо в каталоге dist/ портативной сборки (если в data/storage файла нет или раздел noexec). */
    private Optional<Path> fromDistDir() {
        String os = System.getProperty("os.name", "").toLowerCase();
        if (!os.contains("linux")) {
            return Optional.empty();
        }
        String arch = System.getProperty("os.arch", "");
        String dirArch = arch.equals("amd64") || arch.equals("x86_64") ? "linux-amd64"
                : arch.equals("aarch64") ? "linux-arm64" : null;
        if (dirArch == null || props.getDistDir() == null) {
            return Optional.empty();
        }
        Path dist = props.getDistDir().toAbsolutePath();
        for (Path candidate : List.of(dist.resolve("xk6").resolve("full").resolve(dirArch).resolve("k6"),
                dist.resolve("k6").resolve(dirArch).resolve("k6"))) {
            if (Files.isRegularFile(candidate)) {
                if (!Files.isExecutable(candidate)) {
                    candidate.toFile().setExecutable(true, false);
                }
                if (Files.isExecutable(candidate)) {
                    return Optional.of(candidate);
                }
            }
        }
        return Optional.empty();
    }

    private Optional<Path> fromPath() {
        String pathEnv = System.getenv("PATH");
        boolean windows = System.getProperty("os.name", "").toLowerCase().contains("win");
        List<String> names = windows ? List.of("k6.exe", "k6") : List.of("k6");
        if (pathEnv != null && !pathEnv.isBlank()) {
            for (String entry : pathEnv.split(java.util.regex.Pattern.quote(java.io.File.pathSeparator))) {
                if (entry == null || entry.isBlank()) {
                    continue;
                }
                try {
                    Path dir = Path.of(entry.strip());
                    for (String name : names) {
                        Path candidate = dir.resolve(name);
                        if (Files.isRegularFile(candidate) && Files.isExecutable(candidate)) {
                            Result r = exec(List.of(candidate.toAbsolutePath().toString(), "version"), null, Duration.ofSeconds(10));
                            if (r.ok()) {
                                return Optional.of(candidate.toAbsolutePath());
                            }
                        }
                    }
                } catch (RuntimeException | IOException ignored) {
                }
            }
        }
        try {
            Result r = exec(List.of("k6", "version"), null, Duration.ofSeconds(10));
            return r.ok() ? Optional.of(Path.of("k6")) : Optional.empty();
        } catch (IOException e) {
            return Optional.empty();
        }
    }

    public Optional<String> version() {
        return locate().map(p -> {
            if (p.equals(cachedVersionPath) && cachedVersion != null) {
                return cachedVersion;
            }
            try {
                Result r = exec(List.of(p.toString(), "version"), null, Duration.ofSeconds(10));
                if (r.ok()) {
                    String v = r.stdout().lines().findFirst().orElse("");
                    cachedVersionPath = p;
                    cachedVersion = v;
                    return v;
                }
                return null;
            } catch (IOException e) {
                return null;
            }
        });
    }

    /** k6 inspect: опции скрипта (JSON со всеми полями, неустановленные - null). */
    public Inspect inspect(Path dir, String entrypoint) {
        Optional<Path> k6 = locate();
        if (k6.isEmpty()) {
            return new Inspect(ScriptVersion.InspectStatus.UNAVAILABLE, null,
                    "k6 не найден на сервере админки: загрузите k6 для архитектуры сервера в «Дистрибутивы» или задайте K6LAB_K6_PATH");
        }
        boolean acquired = false;
        try {
            acquired = INSPECT_SEMAPHORE.tryAcquire(60, TimeUnit.SECONDS);
            if (!acquired) {
                return new Inspect(ScriptVersion.InspectStatus.FAILED, null, "Очередь k6 inspect перегружена (таймаут ожидания слота 60 с)");
            }
            Result r = exec(List.of(k6.get().toString(), "inspect", entrypoint), dir, Duration.ofSeconds(60));
            if (!r.ok()) {
                String err = r.timedOut() ? "k6 inspect не завершился за 60 с" : tail(r.stderr().isBlank() ? r.stdout() : r.stderr());
                if (!r.timedOut() && err.contains("unknown modules")) {
                    // скрипт использует расширения xk6, которых нет в k6 на сервере админки: они есть в сборке на генераторах
                    return new Inspect(ScriptVersion.InspectStatus.UNAVAILABLE, null,
                            "Скрипт использует расширения xk6 (k6/x/...), которых нет в k6 на сервере админки");
                }
                return new Inspect(ScriptVersion.InspectStatus.FAILED, null, err);
            }
            Map<String, Object> options = MAPPER.readValue(r.stdout(), new TypeReference<>() {
            });
            return new Inspect(ScriptVersion.InspectStatus.OK, options, null);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return new Inspect(ScriptVersion.InspectStatus.FAILED, null, "Проверка k6 inspect прервана");
        } catch (IOException e) {
            return new Inspect(ScriptVersion.InspectStatus.FAILED, null, "Не удалось выполнить k6 inspect: " + e.getMessage());
        } finally {
            if (acquired) {
                INSPECT_SEMAPHORE.release();
            }
        }
    }

    /** k6 inspect --execution-requirements --config: максимум VU и длительность для итогового конфига. */
    public Result requirements(Path dir, String entrypoint, String configJson) throws IOException {
        Optional<Path> k6 = locate();
        if (k6.isEmpty()) {
            throw new IOException("k6 не найден на сервере админки");
        }
        boolean acquired = false;
        Path cfg = Files.createTempFile(dir, "k6cfg", ".json");
        try {
            acquired = INSPECT_SEMAPHORE.tryAcquire(60, TimeUnit.SECONDS);
            if (!acquired) {
                throw new IOException("Очередь k6 inspect перегружена (таймаут ожидания слота 60 с)");
            }
            Files.writeString(cfg, configJson, StandardCharsets.UTF_8);
            return exec(List.of(k6.get().toString(), "inspect", "--execution-requirements", "--config",
                    cfg.toAbsolutePath().toString(), entrypoint), dir, Duration.ofSeconds(60));
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IOException("Прервано ожидание слота k6 inspect", e);
        } finally {
            if (acquired) {
                INSPECT_SEMAPHORE.release();
            }
            Files.deleteIfExists(cfg);
        }
    }

    private Result exec(List<String> cmd, Path dir, Duration timeout) throws IOException {
        ProcessBuilder pb = new ProcessBuilder(new ArrayList<>(cmd));
        if (dir != null) {
            pb.directory(dir.toFile());
        }
        // очищаем окружение, чтобы секреты и переменные админки (БД, пароли, токены) не утекли в k6 inspect
        Map<String, String> env = pb.environment();
        env.clear();
        String path = System.getenv("PATH");
        env.put("PATH", path == null ? "/usr/bin:/bin" : path);
        for (String k : new String[]{"SystemRoot", "SYSTEMROOT", "TEMP", "TMP"}) {
            if (System.getenv(k) != null) {
                env.put(k, System.getenv(k));
            }
        }
        if (dir != null) {
            env.put("HOME", dir.toAbsolutePath().toString());
        } else if (System.getenv("HOME") != null) {
            env.put("HOME", System.getenv("HOME"));
        }
        env.put("K6_NO_USAGE_REPORT", "true");
        env.put("K6_NO_VERSION_CHECK", "true");
        env.put("K6_NO_COLOR", "true");
        // без интернета и без зависаний: k6 не докачивает расширения сам (скрипты с k6/x/... проверяются статически)
        env.put("K6_AUTO_EXTENSION_RESOLUTION", "false");
        Process p = pb.start();
        p.getOutputStream().close();
        var out = java.util.concurrent.CompletableFuture.supplyAsync(() -> read(p.getInputStream()), streamReader);
        var err = java.util.concurrent.CompletableFuture.supplyAsync(() -> read(p.getErrorStream()), streamReader);
        try {
            if (!p.waitFor(timeout.toMillis(), TimeUnit.MILLISECONDS)) {
                killProcessTree(p);
                out.cancel(true);
                err.cancel(true);
                return new Result(-1, "", "", true);
            }
            return new Result(p.exitValue(), out.get(5, TimeUnit.SECONDS), err.get(5, TimeUnit.SECONDS), false);
        } catch (InterruptedException e) {
            killProcessTree(p);
            out.cancel(true);
            err.cancel(true);
            Thread.currentThread().interrupt();
            throw new IOException("Прервано", e);
        } catch (java.util.concurrent.ExecutionException | java.util.concurrent.TimeoutException e) {
            killProcessTree(p);
            out.cancel(true);
            err.cancel(true);
            throw new IOException("Не удалось прочитать вывод k6", e);
        }
    }

    private static void killProcessTree(Process p) {
        if (p == null) {
            return;
        }
        ProcessHandle handle = null;
        try {
            handle = p.toHandle();
        } catch (Exception ignored) {
        }
        p.destroyForcibly();
        if (handle != null) {
            try {
                handle.descendants().forEach(ProcessHandle::destroyForcibly);
            } catch (Exception ignored) {
            }
        }
        closeQuietly(p.getOutputStream());
        closeQuietly(p.getInputStream());
        closeQuietly(p.getErrorStream());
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

    private static String read(InputStream in) {
        try (in) {
            java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) {
                int remaining = MAX_OUTPUT_BYTES - bos.size();
                if (remaining > 0) {
                    bos.write(buf, 0, Math.min(n, remaining));
                }
            }
            return bos.toString(StandardCharsets.UTF_8);
        } catch (IOException e) {
            return "";
        }
    }

    private static String tail(String s) {
        String t = s.strip();
        return t.length() > 2000 ? "…" + t.substring(t.length() - 2000) : t;
    }
}
