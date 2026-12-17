package ru.k6lab.server.run;

import jakarta.annotation.PostConstruct;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;
import ru.k6lab.core.k6config.LiveControlPlan;
import ru.k6lab.core.util.ZipUtil;
import ru.k6lab.server.common.StorageService;
import ru.k6lab.server.script.AdminHelper;
import ru.k6lab.server.script.ScriptService;
import ru.k6lab.server.script.ScriptVersion;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Comparator;
import java.util.HashSet;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;
import java.util.zip.ZipOutputStream;

/**
 * Архив для запуска: версия скрипта + __admin/admin.js рядом с entrypoint. Код пользовательского скрипта не
 * меняется. Архив собирается один раз на версию потоковым копированием на диске (без загрузки больших CSV-файлов
 * данных в кучу JVM) и раздаётся агентам по одноразовым подписанным ссылкам.
 */
@Service
public class RunArtifactService {

    private static final Logger log = LoggerFactory.getLogger(RunArtifactService.class);
    private static final String CATEGORY = "run-artifacts";
    private static final int MAX_CACHE_ENTRIES = 200;
    private static final int STREAM_BUFFER_SIZE = 65_536;

    public record Artifact(String storageKey, String sha256, long size) {
    }

    private record CachedEntry(String sourceSha256, String entrypoint, Artifact artifact, long touchedAtNano) {
        CachedEntry touch() {
            return new CachedEntry(sourceSha256, entrypoint, artifact, System.nanoTime());
        }
    }

    private final ScriptService scripts;
    private final AdminHelper helper;
    private final StorageService storage;
    private final ConcurrentHashMap<Long, CachedEntry> cache = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<Long, Object> buildLocks = new ConcurrentHashMap<>();

    public RunArtifactService(ScriptService scripts, AdminHelper helper, StorageService storage) {
        this.scripts = scripts;
        this.helper = helper;
        this.storage = storage;
    }

    @PostConstruct
    void cleanupOnStartup() {
        cache.clear();
        try {
            storage.deleteCategory(CATEGORY);
        } catch (IOException e) {
            log.warn("Не удалось очистить каталог временных артефактов {}: {}", CATEGORY, e.toString());
        }
    }

    public Artifact forVersion(ScriptVersion v) throws IOException {
        Long versionId = v.getId();
        CachedEntry fast = cache.get(versionId);
        if (isValid(fast, v)) {
            cache.replace(versionId, fast, fast.touch());
            return fast.artifact();
        }
        Object lock = buildLocks.computeIfAbsent(versionId, k -> new Object());
        synchronized (lock) {
            CachedEntry cur = cache.get(versionId);
            if (isValid(cur, v)) {
                cache.replace(versionId, cur, cur.touch());
                return cur.artifact();
            }
            if (cur != null) {
                cache.remove(versionId, cur);
                deleteQuietly(cur.artifact().storageKey());
            }
            Path tempZip = Files.createTempFile("k6lab-run-artifact-", ".zip");
            try {
                streamBuildZip(v, tempZip);
                StorageService.StoredFile stored;
                try (InputStream fis = new BufferedInputStream(Files.newInputStream(tempZip), STREAM_BUFFER_SIZE)) {
                    stored = storage.store(CATEGORY, "v" + versionId + "-l1.zip", fis);
                }
                Artifact a = new Artifact(stored.key(), stored.sha256(), stored.size());
                evictIfNeeded(versionId);
                cache.put(versionId, new CachedEntry(v.getSha256(), v.getEntrypoint(), a, System.nanoTime()));
                return a;
            } finally {
                try {
                    Files.deleteIfExists(tempZip);
                } catch (IOException ignored) {
                }
            }
        }
    }

    private InputStream openSourceZip(ScriptVersion v) throws IOException {
        if (v.getStorageKey() != null && !v.getStorageKey().isBlank() && storage.exists(v.getStorageKey())) {
            return storage.open(v.getStorageKey());
        }
        return new ByteArrayInputStream(scripts.zipBytes(v));
    }

    private void streamBuildZip(ScriptVersion v, Path targetZip) throws IOException {
        byte[] buf = new byte[STREAM_BUFFER_SIZE];
        Set<String> seen = new HashSet<>();
        int entries = 0;
        long totalBytes = 0L;
        try (InputStream rawIn = openSourceZip(v);
             ZipInputStream zis = new ZipInputStream(new BufferedInputStream(rawIn, STREAM_BUFFER_SIZE), StandardCharsets.UTF_8);
             ZipOutputStream zos = new ZipOutputStream(
                     new BufferedOutputStream(Files.newOutputStream(targetZip), STREAM_BUFFER_SIZE), StandardCharsets.UTF_8)) {
            ZipEntry entry;
            while ((entry = zis.getNextEntry()) != null) {
                if (++entries > ZipUtil.MAX_ENTRIES) {
                    throw new IllegalArgumentException("В архиве слишком много файлов (максимум " + ZipUtil.MAX_ENTRIES + ")");
                }
                if (entry.isDirectory()) {
                    zis.closeEntry();
                    continue;
                }
                String safe = ZipUtil.safePath(entry.getName());
                if (safe == null
                        || AdminHelper.PATH.equals(safe)
                        || LiveControlPlan.ENTRYPOINT.equals(safe)
                        || !seen.add(safe)) {
                    zis.closeEntry();
                    continue;
                }
                ZipEntry outEntry = new ZipEntry(safe);
                outEntry.setTime(0);
                zos.putNextEntry(outEntry);
                int n;
                while ((n = zis.read(buf)) >= 0) {
                    if (n == 0) {
                        continue;
                    }
                    totalBytes += n;
                    if (totalBytes > ZipUtil.MAX_TOTAL_BYTES) {
                        throw new IllegalArgumentException("Архив слишком большой (лимит " + (ZipUtil.MAX_TOTAL_BYTES >> 20) + " МБ)");
                    }
                    zos.write(buf, 0, n);
                }
                zos.closeEntry();
                zis.closeEntry();
            }

            writeGeneratedEntry(zos, AdminHelper.PATH, helper.content());
            if (v.getEntrypoint() != null && !v.getEntrypoint().isBlank()) {
                writeGeneratedEntry(zos, LiveControlPlan.ENTRYPOINT,
                        LiveControlPlan.entrypointSource(v.getEntrypoint()).getBytes(StandardCharsets.UTF_8));
            }
        }
    }

    private static void writeGeneratedEntry(ZipOutputStream zos, String path, byte[] bytes) throws IOException {
        ZipEntry ze = new ZipEntry(path);
        ze.setTime(0);
        zos.putNextEntry(ze);
        zos.write(bytes);
        zos.closeEntry();
    }

    private boolean isValid(CachedEntry entry, ScriptVersion v) {
        return entry != null
                && Objects.equals(entry.sourceSha256(), v.getSha256())
                && Objects.equals(entry.entrypoint(), v.getEntrypoint())
                && storage.exists(entry.artifact().storageKey());
    }

    private void evictIfNeeded(Long keepVersionId) {
        while (cache.size() >= MAX_CACHE_ENTRIES) {
            var victimOpt = cache.entrySet().stream()
                    .filter(e -> !Objects.equals(e.getKey(), keepVersionId))
                    .min(Comparator.comparingLong(e -> e.getValue().touchedAtNano()));
            if (victimOpt.isEmpty()) {
                break;
            }
            Long victimKey = victimOpt.get().getKey();
            CachedEntry removed = cache.remove(victimKey);
            if (removed != null) {
                deleteQuietly(removed.artifact().storageKey());
            }
        }
        if (buildLocks.size() > MAX_CACHE_ENTRIES * 2) {
            buildLocks.keySet().removeIf(id -> !Objects.equals(id, keepVersionId) && !cache.containsKey(id));
        }
    }

    private void deleteQuietly(String storageKey) {
        if (storageKey == null || storageKey.isBlank()) {
            return;
        }
        try {
            storage.delete(storageKey);
        } catch (IOException e) {
            log.debug("Не удалось удалить устаревший артефакт запуска {}: {}", storageKey, e.toString());
        }
    }
}
