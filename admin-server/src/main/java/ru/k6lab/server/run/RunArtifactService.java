package ru.k6lab.server.run;

import jakarta.annotation.PostConstruct;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;
import ru.k6lab.core.util.ZipUtil;
import ru.k6lab.server.common.StorageService;
import ru.k6lab.server.script.AdminHelper;
import ru.k6lab.server.script.ScriptService;
import ru.k6lab.server.script.ScriptVersion;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Comparator;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Архив для запуска: версия скрипта + __admin/admin.js рядом с entrypoint. Код пользовательского скрипта не
 * меняется. Архив собирается один раз на версию (с проверкой sha256) и раздаётся агентам по одноразовым подписанным ссылкам.
 */
@Service
public class RunArtifactService {

    private static final Logger log = LoggerFactory.getLogger(RunArtifactService.class);
    private static final String CATEGORY = "run-artifacts";
    private static final int MAX_CACHE_ENTRIES = 200;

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
            Map<String, byte[]> files = ZipUtil.readAll(new ByteArrayInputStream(scripts.zipBytes(v)));
            files.put(AdminHelper.PATH, helper.content());
            // обёртка живого управления интенсивностью (используется только запусками в живом режиме)
            if (v.getEntrypoint() != null && !v.getEntrypoint().isBlank()) {
                files.put(ru.k6lab.core.k6config.LiveControlPlan.ENTRYPOINT,
                        ru.k6lab.core.k6config.LiveControlPlan.entrypointSource(v.getEntrypoint())
                                .getBytes(StandardCharsets.UTF_8));
            }
            byte[] zip = ZipUtil.write(files);
            var stored = storage.store(CATEGORY, "v" + versionId + "-l1.zip", new ByteArrayInputStream(zip));
            Artifact a = new Artifact(stored.key(), stored.sha256(), stored.size());
            evictIfNeeded(versionId);
            cache.put(versionId, new CachedEntry(v.getSha256(), v.getEntrypoint(), a, System.nanoTime()));
            return a;
        }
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
