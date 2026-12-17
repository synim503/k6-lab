package ru.k6lab.server.run;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

import java.io.IOException;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Deque;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;

/**
 * Live-данные run для SSE-подписчиков из памяти: ни одно событие не читается из БД. Для логов держится кольцевой буфер
 * (2000 строк) - новые подписчики получают недавнее прошлое сразу.
 */
@Component
public class RunEventBroadcaster {

    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final int BUFFER = 2000;
    /** Конечный таймаут SSE-подписки (30 минут), чтобы брошенные соединения не висели вечно. */
    private static final long SSE_TIMEOUT_MS = 30 * 60_000L;
    private static final long IDLE_EMPTY_CHANNEL_TTL_MS = 60_000L;
    private static final int MAX_CLOSED_TRACKED = 4096;

    public record Line(long ts, Long generatorId, String generator, String level, String text) {
    }

    private static final class Channel {
        final Deque<Line> logs = new ArrayDeque<>();
        final List<SseEmitter> logSubs = new CopyOnWriteArrayList<>();
        final List<SseEmitter> statusSubs = new CopyOnWriteArrayList<>();
        final List<SseEmitter> metricSubs = new CopyOnWriteArrayList<>();
        volatile String lastMetrics;
        volatile long lastActivityMs = System.currentTimeMillis();

        void touch() {
            this.lastActivityMs = System.currentTimeMillis();
        }

        boolean isEmptySubs() {
            return logSubs.isEmpty() && statusSubs.isEmpty() && metricSubs.isEmpty();
        }
    }

    private final ObjectProvider<RunOrchestrator> orchestratorProvider;
    private final Map<Long, Channel> channels = new ConcurrentHashMap<>();
    private final Set<Long> closedRuns = Collections.synchronizedSet(
            Collections.newSetFromMap(new LinkedHashMap<>(256, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<Long, Boolean> eldest) {
                    return size() > MAX_CLOSED_TRACKED;
                }
            })
    );

    /** Все точки live-метрик run с начала теста: новая вкладка видит графики целиком, а не только то, что пришло после открытия. */
    private static final int METRIC_HISTORY = 3000;
    /** Сколько последних точек остаётся подробными при прореживании: старая часть истории редеет вдвое, но запуск виден целиком, сколько бы он ни шёл. */
    private static final int METRIC_KEEP_FULL = 1000;
    private static final int HISTORY_RUNS = 15;
    private final Map<Long, java.util.concurrent.ConcurrentLinkedDeque<String>> metricHistory = new ConcurrentHashMap<>();

    public RunEventBroadcaster() {
        this.orchestratorProvider = null;
    }

    @Autowired
    public RunEventBroadcaster(ObjectProvider<RunOrchestrator> orchestratorProvider) {
        this.orchestratorProvider = orchestratorProvider;
    }

    private boolean canCreateChannelForPublish(long runId) {
        if (closedRuns.contains(runId)) {
            return false;
        }
        RunOrchestrator orch = orchestratorProvider != null ? orchestratorProvider.getIfAvailable() : null;
        return orch == null || orch.isActive(runId);
    }

    private boolean isRunActive(long runId) {
        if (closedRuns.contains(runId)) {
            return false;
        }
        RunOrchestrator orch = orchestratorProvider != null ? orchestratorProvider.getIfAvailable() : null;
        return orch != null && orch.isActive(runId);
    }

    private Channel chForSubscribe(long runId) {
        return channels.computeIfAbsent(runId, k -> new Channel());
    }

    private Channel chForPublish(long runId) {
        Channel existing = channels.get(runId);
        if (existing != null) {
            return existing;
        }
        if (!canCreateChannelForPublish(runId)) {
            return null;
        }
        Channel created = channels.computeIfAbsent(runId, k -> new Channel());
        if (closedRuns.contains(runId)) {
            channels.remove(runId, created);
            return null;
        }
        return created;
    }

    // ------------------------------------------------------------------ публикация

    public void publishLog(long runId, List<Line> lines) {
        if (lines == null || lines.isEmpty()) {
            return;
        }
        Channel c = chForPublish(runId);
        if (c == null) {
            return;
        }
        c.touch();
        synchronized (c.logs) {
            for (Line l : lines) {
                c.logs.addLast(l);
                if (c.logs.size() > BUFFER) {
                    c.logs.removeFirst();
                }
            }
        }
        if (!c.logSubs.isEmpty()) {
            send(c.logSubs, "log", toJson(lines));
        }
    }

    /** Сигнал «статус run/генераторов изменился»: страница перечитывает фрагмент. */
    public void publishStatus(long runId, String status) {
        Channel c = channels.get(runId);
        if (c == null || c.statusSubs.isEmpty()) {
            return;
        }
        c.touch();
        ObjectNode n = MAPPER.createObjectNode();
        n.put("status", status);
        send(c.statusSubs, "status", n.toString());
    }

    public void publishMetrics(long runId, String json) {
        var history = metricHistory.computeIfAbsent(runId, k -> new java.util.concurrent.ConcurrentLinkedDeque<>());
        synchronized (history) {
            history.addLast(json);
            if (history.size() > METRIC_HISTORY) {
                thin(history);
            }
        }
        // помним последние запуски, а не все: старые вытесняются
        while (metricHistory.size() > HISTORY_RUNS) {
            metricHistory.keySet().stream().filter(id -> id != runId).min(Long::compare).ifPresent(metricHistory::remove);
        }
        Channel c = chForPublish(runId);
        if (c == null) {
            return;
        }
        c.touch();
        c.lastMetrics = json;
        if (!c.metricSubs.isEmpty()) {
            send(c.metricSubs, "metrics", json);
        }
    }

    // ------------------------------------------------------------------ подписка

    /** Одноразовая выдача логов для завершённого run без регистрации в channels (без утечки памяти). */
    public SseEmitter snapshotLogs(List<Line> lines) {
        SseEmitter e = new SseEmitter(5_000L);
        try {
            if (lines != null && !lines.isEmpty()) {
                e.send(SseEmitter.event().name("log").data(toJson(lines)));
            }
            e.send(SseEmitter.event().name("done").data("{}"));
            e.complete();
        } catch (IOException | IllegalStateException ex) {
            e.completeWithError(ex);
        }
        return e;
    }

    /** Мгновенно завершённый SSE-поток для терминального run (не создаёт запись в channels). */
    public SseEmitter snapshotDone(String status) {
        SseEmitter e = new SseEmitter(5_000L);
        try {
            ObjectNode n = MAPPER.createObjectNode();
            if (status != null) {
                n.put("status", status);
            }
            e.send(SseEmitter.event().name("done").data(n.toString()));
            e.complete();
        } catch (IOException | IllegalStateException ex) {
            e.completeWithError(ex);
        }
        return e;
    }

    public SseEmitter subscribeLogs(long runId, List<Line> fallbackFromDb) {
        if (closedRuns.contains(runId)) {
            return snapshotLogs(fallbackFromDb);
        }
        Channel c = chForSubscribe(runId);
        c.touch();
        SseEmitter e = new SseEmitter(SSE_TIMEOUT_MS);
        List<Line> backlog;
        synchronized (c.logs) {
            backlog = new ArrayList<>(c.logs);
        }
        if (backlog.isEmpty()) {
            backlog = fallbackFromDb;
        }
        // отправляем бэклог ДО регистрации в subs, чтобы избежать конкурентного e.send() и перепутывания порядка
        try {
            if (backlog != null && !backlog.isEmpty()) {
                synchronized (e) {
                    e.send(SseEmitter.event().name("log").data(toJson(backlog)));
                }
            }
        } catch (IOException | IllegalStateException ex) {
            e.completeWithError(ex);
            return e;
        }
        register(c.logSubs, e);
        return e;
    }

    public SseEmitter subscribeStatus(long runId) {
        if (closedRuns.contains(runId)) {
            return snapshotDone(null);
        }
        Channel c = chForSubscribe(runId);
        c.touch();
        SseEmitter e = new SseEmitter(SSE_TIMEOUT_MS);
        register(c.statusSubs, e);
        return e;
    }

    /** Прореживание: последние METRIC_KEEP_FULL точек без изменений, старая часть - каждая вторая (первая точка остаётся). */
    static void thin(java.util.Deque<String> history) {
        List<String> all = new ArrayList<>(history);
        int cut = Math.max(0, all.size() - METRIC_KEEP_FULL);
        history.clear();
        for (int i = 0; i < all.size(); i++) {
            if (i >= cut || i % 2 == 0) {
                history.addLast(all.get(i));
            }
        }
    }

    /** Точки метрик run с самого начала (JSON-строки по порядку времени; давние точки реже). */
    public List<String> metricsHistory(long runId) {
        var h = metricHistory.get(runId);
        if (h == null) {
            return List.of();
        }
        synchronized (h) {
            return List.copyOf(h);
        }
    }

    public SseEmitter subscribeMetrics(long runId) {
        if (closedRuns.contains(runId)) {
            return snapshotDone(null);
        }
        Channel c = chForSubscribe(runId);
        c.touch();
        SseEmitter e = new SseEmitter(SSE_TIMEOUT_MS);
        String last = c.lastMetrics;
        if (last != null) {
            try {
                synchronized (e) {
                    e.send(SseEmitter.event().name("metrics").data(last));
                }
            } catch (IOException | IllegalStateException ex) {
                e.completeWithError(ex);
                return e;
            }
        }
        register(c.metricSubs, e);
        return e;
    }

    /** Освобождает память завершённого run (подписчики уведомляются событием done и закрываются). */
    public void close(long runId) {
        closedRuns.add(runId);
        Channel c = channels.remove(runId);
        if (c == null) {
            return;
        }
        for (List<SseEmitter> subs : List.of(c.logSubs, c.statusSubs, c.metricSubs)) {
            for (SseEmitter e : subs) {
                try {
                    synchronized (e) {
                        e.send(SseEmitter.event().name("done").data("{}"));
                        e.complete();
                    }
                } catch (IOException | IllegalStateException ignored) {
                    try {
                        e.complete();
                    } catch (RuntimeException ignored2) {
                    }
                }
            }
            subs.clear();
        }
    }

    /** Keep-alive: SSE-соединения не должны молчать, иначе прокси их рвут; пустые неактивные каналы удаляются. */
    @Scheduled(fixedDelay = 20_000)
    public void keepAlive() {
        long now = System.currentTimeMillis();
        for (var entry : channels.entrySet()) {
            long runId = entry.getKey();
            Channel c = entry.getValue();
            for (List<SseEmitter> subs : List.of(c.logSubs, c.statusSubs, c.metricSubs)) {
                for (SseEmitter e : subs) {
                    try {
                        synchronized (e) {
                            e.send(SseEmitter.event().comment("ka"));
                        }
                    } catch (IOException | IllegalStateException ex) {
                        subs.remove(e);
                    }
                }
            }
            if (c.isEmptySubs() && !isRunActive(runId) && (closedRuns.contains(runId) || now - c.lastActivityMs > IDLE_EMPTY_CHANNEL_TTL_MS)) {
                channels.remove(runId, c);
            }
        }
    }

    private void register(List<SseEmitter> subs, SseEmitter e) {
        subs.add(e);
        e.onCompletion(() -> subs.remove(e));
        e.onTimeout(() -> subs.remove(e));
        e.onError(t -> subs.remove(e));
    }

    private void send(List<SseEmitter> subs, String event, String data) {
        for (SseEmitter e : subs) {
            try {
                synchronized (e) {
                    e.send(SseEmitter.event().name(event).data(data));
                }
            } catch (IOException | IllegalStateException ex) {
                subs.remove(e);
            }
        }
    }

    static String toJson(List<Line> lines) {
        ArrayNode arr = MAPPER.createArrayNode();
        for (Line l : lines) {
            ObjectNode o = arr.addObject();
            o.put("t", l.ts());
            if (l.generator() != null) {
                o.put("g", l.generator());
            }
            o.put("l", l.level());
            o.put("m", l.text());
        }
        return arr.toString();
    }
}
