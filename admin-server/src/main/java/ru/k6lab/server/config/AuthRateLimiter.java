package ru.k6lab.server.config;

import org.springframework.stereotype.Component;

import java.util.Iterator;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Sliding-window ограничитель неудачных попыток аутентификации (веб-логин и Bearer/X-API-Key токены) по IP-адресу.
 */
@Component
public class AuthRateLimiter {

    private static final long WINDOW_MS = 60_000L;
    private static final int MAX_FAILURES_PER_WINDOW = 20;
    private static final long TOKEN_AUDIT_DEBOUNCE_MS = 10_000L;
    private static final int MAX_TRACKED_IPS = 4096;

    private static final class Bucket {
        final long[] timestamps = new long[MAX_FAILURES_PER_WINDOW];
        int head = 0;
        int count = 0;
        long lastFailureMs = 0L;
        long lastTokenAuditMs = 0L;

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

    public boolean isBlocked(String remoteIp) {
        String key = normalizeIp(remoteIp);
        Bucket b = buckets.get(key);
        return b != null && b.isBlocked(System.currentTimeMillis());
    }

    public boolean recordFailure(String remoteIp) {
        long now = System.currentTimeMillis();
        if (buckets.size() >= MAX_TRACKED_IPS) {
            evictExpired(now);
        }
        String key = normalizeIp(remoteIp);
        Bucket b = buckets.computeIfAbsent(key, k -> new Bucket());
        return b.recordFailure(now);
    }

    public boolean shouldAuditTokenFailure(String remoteIp) {
        long now = System.currentTimeMillis();
        String key = normalizeIp(remoteIp);
        Bucket b = buckets.computeIfAbsent(key, k -> new Bucket());
        return b.shouldAuditTokenFailure(now);
    }

    public void clear(String remoteIp) {
        buckets.remove(normalizeIp(remoteIp));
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
