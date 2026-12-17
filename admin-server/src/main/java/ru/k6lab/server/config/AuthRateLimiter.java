package ru.k6lab.server.config;

import org.springframework.stereotype.Component;

import java.util.Iterator;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Sliding-window ограничитель неудачных попыток аутентификации (веб-логин и Bearer/X-API-Key токены) по IP-адресу.
 */
@Component
public class AuthRateLimiter {

    private static final long WINDOW_MS = 60_000L;
    private static final int MAX_FAILURES_PER_WINDOW = 20;
    private static final long TOKEN_AUDIT_DEBOUNCE_MS = 10_000L;
    private static final int MAX_TRACKED_IPS = 4096;
    private static final long EVICT_INTERVAL_MS = 5_000L;

    private static final class Bucket {
        final long[] timestamps = new long[MAX_FAILURES_PER_WINDOW];
        int head = 0;
        int count = 0;
        volatile long lastFailureMs;
        long lastTokenAuditMs = 0L;

        Bucket(long initialMs) {
            this.lastFailureMs = initialMs;
        }

        synchronized boolean isBlocked(long nowMs) {
            prune(nowMs);
            return count >= MAX_FAILURES_PER_WINDOW;
        }

        synchronized boolean recordFailure(long nowMs) {
            prune(nowMs);
            lastFailureMs = nowMs;
            if (count < MAX_FAILURES_PER_WINDOW) {
                int idx = (head + count) % MAX_FAILURES_PER_WINDOW;
                timestamps[idx] = nowMs;
                count++;
            }
            return count >= MAX_FAILURES_PER_WINDOW;
        }

        synchronized boolean shouldAuditTokenFailure(long nowMs) {
            if (lastFailureMs == 0L) {
                lastFailureMs = nowMs;
            }
            if (nowMs - lastTokenAuditMs >= TOKEN_AUDIT_DEBOUNCE_MS) {
                lastTokenAuditMs = nowMs;
                return true;
            }
            return false;
        }

        private void prune(long nowMs) {
            while (count > 0 && nowMs - timestamps[head] > WINDOW_MS) {
                head = (head + 1) % MAX_FAILURES_PER_WINDOW;
                count--;
            }
        }
    }

    private final ConcurrentHashMap<String, Bucket> buckets = new ConcurrentHashMap<>();
    private final AtomicLong lastEvictMs = new AtomicLong(0L);
    private final Bucket overflowBucket = new Bucket(0L);

    public boolean isBlocked(String remoteIp) {
        long now = System.currentTimeMillis();
        String key = normalizeIp(remoteIp);
        Bucket b = buckets.get(key);
        if (b != null) {
            return b.isBlocked(now);
        }
        if (buckets.size() >= MAX_TRACKED_IPS) {
            maybeEvictExpired(now);
            if (buckets.size() >= MAX_TRACKED_IPS) {
                return overflowBucket.isBlocked(now);
            }
        }
        return false;
    }

    public boolean recordFailure(String remoteIp) {
        long now = System.currentTimeMillis();
        String key = normalizeIp(remoteIp);
        return resolveBucketForWrite(key, now).recordFailure(now);
    }

    public boolean shouldAuditTokenFailure(String remoteIp) {
        long now = System.currentTimeMillis();
        String key = normalizeIp(remoteIp);
        return resolveBucketForWrite(key, now).shouldAuditTokenFailure(now);
    }

    public void clear(String remoteIp) {
        buckets.remove(normalizeIp(remoteIp));
    }

    private Bucket resolveBucketForWrite(String key, long nowMs) {
        Bucket existing = buckets.get(key);
        if (existing != null) {
            return existing;
        }
        if (buckets.size() >= MAX_TRACKED_IPS) {
            maybeEvictExpired(nowMs);
            if (buckets.size() >= MAX_TRACKED_IPS) {
                return overflowBucket;
            }
        }
        Bucket created = new Bucket(nowMs);
        Bucket prev = buckets.putIfAbsent(key, created);
        if (prev != null) {
            return prev;
        }
        if (buckets.size() > MAX_TRACKED_IPS) {
            buckets.remove(key, created);
            return overflowBucket;
        }
        return created;
    }

    private void maybeEvictExpired(long nowMs) {
        long prev = lastEvictMs.get();
        if (nowMs - prev < EVICT_INTERVAL_MS) {
            return;
        }
        if (!lastEvictMs.compareAndSet(prev, nowMs)) {
            return;
        }
        evictExpired(nowMs);
    }

    private void evictExpired(long nowMs) {
        Iterator<Map.Entry<String, Bucket>> it = buckets.entrySet().iterator();
        while (it.hasNext()) {
            Map.Entry<String, Bucket> entry = it.next();
            if (nowMs - entry.getValue().lastFailureMs > WINDOW_MS) {
                it.remove();
            }
        }
    }

    private static String normalizeIp(String ip) {
        if (ip == null || ip.isBlank()) {
            return "unknown";
        }
        String s = ip.strip();
        return s.length() > 64 ? s.substring(0, 64) : s;
    }
}
