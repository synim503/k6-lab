package ru.k6lab.server.run;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import jakarta.annotation.PreDestroy;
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
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Live-данные run для SSE-подписчиков из памяти: ни одно событие не читается из БД. Для логов держится кольцевой буфер
 * (2000 строк) - новые подписчики получают недавнее прошлое сразу.
 * Отправка в сокеты браузеров выполняется асинхронно через ограниченную очередь на подписчика, чтобы медленный или
 * зависший клиент никогда не блокировал поток WebSocket агента или монитор прогона.
 */
@Component
public class RunEventBroadcaster {

    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final int BUFFER = 2000;
    /** Конечный таймаут SSE-подписки (30 минут), чтобы брошенные соединения не висели вечно. */
    private static final long SSE_TIMEOUT_MS = 30 * 60_000L;
    private static final long IDLE_EMPTY_CHANNEL_TTL_MS = 60_000L;
    private static final int MAX_CLOSED_TRACKED = 4096;
    private static final int SUB_QUEUE_CAPACITY = 256;

    public record Line(long ts, Long generatorId, String generator, String level, String text) {
    }

    private record OutboundEvent(String name, String data, String comment, boolean complete) {
        static OutboundEvent data(String name, String data) {
            return new OutboundEvent(name, data, null, false);
        }

        static OutboundEvent keepAlive() {
            return new OutboundEvent(null, null, "ka", false);
        }

        static OutboundEvent done(String data) {
            return new OutboundEvent("done", data != null ? data : "{}", null, true);
        }
    }

    private static final class Subscriber {
        final SseEmitter emitter;
        final List<Subscriber> owner;
        final ArrayBlockingQueue<OutboundEvent> queue = new ArrayBlockingQueue<>(SUB_QUEUE_CAPACITY);
        final AtomicBoolean draining = new AtomicBoolean(false);
        volatile boolean closed;

        Subscriber(SseEmitter emitter, List<Subscriber> owner) {
            this.emitter = emitter;
            this.owner = owner;
        }
    }

    private static final class Channel {
        final Deque<Line> logs = new ArrayDeque<>();
        final List<Subscriber> logSubs = new CopyOnWriteArrayList<>();
        final List<Subscriber> statusSubs = new CopyOnWriteArrayList<>();
        final List<Subscriber> metricSubs = new CopyOnWriteArrayList<>();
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
    private static final int MAX_ACTIVE_HISTORY_RUNS = 128;
    private final Map<Long, java.util.concurrent.ConcurrentLinkedDeque<String>> metricHistory = new ConcurrentHashMap<>();
    private final ExecutorService ssePool = Executors.newFixedThreadPool(4, r -> {
        Thread t = new Thread(r, "run-sse-sender");
        t.setDaemon(true);
        return t;
    });

    public RunEventBroadcaster() {
        this.orchestratorProvider = null;
    }

    @Autowired
    public RunEventBroadcaster(ObjectProvider<RunOrchestrator> orchestratorProvider) {
        this.orchestratorProvider = orchestratorProvider;
    }

    @PreDestroy
    void shutdown() {
        ssePool.shutdownNow();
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
        // Вытесняем в первую очередь завершённые прогоны; активные прогоны не вытесняются раньше завершённых
        while (metricHistory.size() > HISTORY_RUNS) {
            Long inactiveVictim = metricHistory.keySet().stream()
                    .filter(id -> id != runId && !isRunActive(id))
                    .min(Long::compare)
                    .orElse(null);
            if (inactiveVictim != null) {
                metricHistory.remove(inactiveVictim);
            } else if (metricHistory.size() > MAX_ACTIVE_HISTORY_RUNS) {
                Long fallback = metricHistory.keySet().stream()
                        .filter(id -> id != runId)
                        .min(Long::compare)
                        .orElse(null);
                if (fallback == null) {
                    break;
                }
                metricHistory.remove(fallback);
            } else {
                break;
            }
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
        Subscriber sub = new Subscriber(e, new CopyOnWriteArrayList<>());
        if (lines != null && !lines.isEmpty()) {
            sub.queue.offer(OutboundEvent.data("log", toJson(lines)));
        }
        sub.queue.offer(OutboundEvent.done("{}"));
        scheduleDrain(sub);
        return e;
    }

    /** Мгновенно завершённый SSE-поток для терминального run (не создаёт запись в channels). */
    public SseEmitter snapshotDone(String status) {
        SseEmitter e = new SseEmitter(5_000L);
        ObjectNode n = MAPPER.createObjectNode();
        if (status != null) {
            n.put("status", status);
        }
        Subscriber sub = new Subscriber(e, new CopyOnWriteArrayList<>());
        sub.queue.offer(OutboundEvent.done(n.toString()));
        scheduleDrain(sub);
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
        Subscriber sub = new Subscriber(e, c.logSubs);
        if (backlog != null && !backlog.isEmpty()) {
            sub.queue.offer(OutboundEvent.data("log", toJson(backlog)));
        }
        register(runId, c, c.logSubs, sub);
        scheduleDrain(sub);
        return e;
    }

    public SseEmitter subscribeStatus(long runId) {
        if (closedRuns.contains(runId)) {
            return snapshotDone(null);
        }
        Channel c = chForSubscribe(runId);
        c.touch();
        SseEmitter e = new SseEmitter(SSE_TIMEOUT_MS);
        Subscriber sub = new Subscriber(e, c.statusSubs);
        register(runId, c, c.statusSubs, sub);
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
        Subscriber sub = new Subscriber(e, c.metricSubs);
        String last = c.lastMetrics;
        if (last != null) {
            sub.queue.offer(OutboundEvent.data("metrics", last));
        }
        register(runId, c, c.metricSubs, sub);
        scheduleDrain(sub);
        return e;
    }

    /** Освобождает память завершённого run (подписчики уведомляются событием done и закрываются асинхронно). */
    public void close(long runId) {
        closedRuns.add(runId);
        Channel c = channels.remove(runId);
        if (c == null) {
            return;
        }
        for (List<Subscriber> subs : List.of(c.logSubs, c.statusSubs, c.metricSubs)) {
            for (Subscriber sub : subs) {
                enqueueDone(sub);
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
            for (List<Subscriber> subs : List.of(c.logSubs, c.statusSubs, c.metricSubs)) {
                for (Subscriber sub : subs) {
                    enqueue(sub, OutboundEvent.keepAlive());
                }
            }
            if (c.isEmptySubs() && !isRunActive(runId) && (closedRuns.contains(runId) || now - c.lastActivityMs > IDLE_EMPTY_CHANNEL_TTL_MS)) {
                channels.remove(runId, c);
            }
        }
    }

    private void register(long runId, Channel c, List<Subscriber> subs, Subscriber sub) {
        subs.add(sub);
        Runnable cleanup = () -> {
            sub.closed = true;
            subs.remove(sub);
            sub.queue.clear();
        };
        sub.emitter.onCompletion(cleanup);
        sub.emitter.onTimeout(cleanup);
        sub.emitter.onError(t -> cleanup.run());
        // Повторно проверяем closedRuns после регистрации, чтобы закрыть окно гонки с close(runId)
        if (closedRuns.contains(runId)) {
            subs.remove(sub);
            enqueueDone(sub);
            if (c.isEmptySubs()) {
                channels.remove(runId, c);
            }
        }
    }

    private void send(List<Subscriber> subs, String event, String data) {
        OutboundEvent ev = OutboundEvent.data(event, data);
        for (Subscriber sub : subs) {
            enqueue(sub, ev);
        }
    }

    private void enqueue(Subscriber sub, OutboundEvent ev) {
        if (sub.closed) {
            return;
        }
        if (!sub.queue.offer(ev)) {
            evictStalled(sub);
            return;
        }
        scheduleDrain(sub);
    }

    private void enqueueDone(Subscriber sub) {
        if (sub.closed) {
            return;
        }
        OutboundEvent done = OutboundEvent.done("{}");
        if (!sub.queue.offer(done)) {
            sub.queue.poll();
            if (!sub.queue.offer(done)) {
                evictStalled(sub);
                return;
            }
        }
        scheduleDrain(sub);
    }

    private void evictStalled(Subscriber sub) {
        sub.closed = true;
        sub.owner.remove(sub);
        sub.queue.clear();
        try {
            ssePool.execute(() -> {
                try {
                    synchronized (sub.emitter) {
                        sub.emitter.complete();
                    }
                } catch (RuntimeException ignored) {
                }
            });
        } catch (RejectedExecutionException ignored) {
        }
    }

    private void scheduleDrain(Subscriber sub) {
        if (sub.closed || sub.queue.isEmpty() || !sub.draining.compareAndSet(false, true)) {
            return;
        }
        try {
            ssePool.execute(() -> drain(sub));
        } catch (RejectedExecutionException ex) {
            sub.draining.set(false);
        }
    }

    private void drain(Subscriber sub) {
        try {
            OutboundEvent ev;
            while (!sub.closed && (ev = sub.queue.poll()) != null) {
                try {
                    synchronized (sub.emitter) {
                        if (ev.comment() != null) {
                            sub.emitter.send(SseEmitter.event().comment(ev.comment()));
                        } else {
                            sub.emitter.send(SseEmitter.event().name(ev.name()).data(ev.data()));
                        }
                        if (ev.complete()) {
                            sub.closed = true;
                            sub.owner.remove(sub);
                            sub.queue.clear();
                            sub.emitter.complete();
                            return;
                        }
                    }
                } catch (IOException | RuntimeException ex) {
                    sub.closed = true;
                    sub.owner.remove(sub);
                    sub.queue.clear();
                    try {
                        sub.emitter.complete();
                    } catch (RuntimeException ignored) {
                    }
                    return;
                }
            }
        } finally {
            sub.draining.set(false);
            if (!sub.closed && !sub.queue.isEmpty()) {
                scheduleDrain(sub);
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
