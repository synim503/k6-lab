package ru.k6lab.server.agent;

import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;
import ru.k6lab.core.protocol.Message;
import ru.k6lab.core.protocol.Messages;
import ru.k6lab.core.protocol.ProtocolCodec;

import java.io.IOException;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Deque;
import java.util.List;
import java.util.concurrent.ConcurrentLinkedDeque;

/** Живое WebSocket-соединение с агентом конкретного генератора. */
public class AgentSession {

    public enum TokenKind { ONE_TIME, PERMANENT }

    private final long generatorId;
    private final String generatorName;
    private final TokenKind tokenKind;
    private final WebSocketSession ws;
    private final Instant connectedAt = Instant.now();

    private volatile long lastSeq;
    private volatile long lastAckedToAgent;
    private volatile boolean helloReceived;
    private volatile Messages.Hello lastHello;
    private volatile Messages.Heartbeat lastHeartbeat;
    private volatile Instant lastHeartbeatAt;

    public AgentSession(long generatorId, String generatorName, TokenKind tokenKind, WebSocketSession ws) {
        this.generatorId = generatorId;
        this.generatorName = generatorName;
        this.tokenKind = tokenKind;
        this.ws = ws;
    }

    public void send(Message message) {
        if (message instanceof Messages.Ping p && p.pingId() != null) {
            recordPingSent(p.pingId());
        }
        try {
            ws.sendMessage(new TextMessage(ProtocolCodec.encode(message)));
        } catch (IOException | RuntimeException e) {
            if (message instanceof Messages.Ping p && p.pingId() != null) {
                pendingPings.remove(p.pingId());
            }
            throw new IllegalStateException("Не удалось отправить сообщение агенту " + generatorName + ": " + e, e);
        }
    }

    public void close(String reason) {
        try {
            ws.close(new org.springframework.web.socket.CloseStatus(4000, reason));
        } catch (IOException | RuntimeException ignored) {
            // уже закрыто
        }
    }

    /** Максимальный возраст замера часов: старше 90 с вытесняются, чтобы древний min(rtt) не маскировал дрейф часов. */
    public static final long MAX_SAMPLE_AGE_MS = 90_000L;
    private static final long MAX_SAMPLE_AGE_NANOS = java.util.concurrent.TimeUnit.MILLISECONDS.toNanos(MAX_SAMPLE_AGE_MS);
    private static final int MAX_PENDING_PINGS = 64;

    /** Замер смещения часов: смещение (агент минус сервер, мс), монотонная круговая задержка и монотонный момент замера. */
    private record OffsetSample(long offsetMs, long rttMs, long atNano) {
    }

    private final Deque<OffsetSample> samples = new java.util.ArrayDeque<>();
    private final java.util.Map<String, Long> pendingPings = java.util.Collections.synchronizedMap(
            new java.util.LinkedHashMap<>(16, 0.75f, false) {
                @Override
                protected boolean removeEldestEntry(java.util.Map.Entry<String, Long> eldest) {
                    return size() > MAX_PENDING_PINGS;
                }
            });
    private volatile Long lastPingAtNano;

    public void recordPingSent(String pingId) {
        if (pingId != null) {
            pendingPings.put(pingId, System.nanoTime());
        }
    }

    /** Возвращает монотонный System.nanoTime() отправки PING (и удаляет запись), либо null если pingId неизвестен. */
    public Long consumePingNano(String pingId) {
        return pingId == null ? null : pendingPings.remove(pingId);
    }

    private void evictStaleSamplesLocked(long nowNano) {
        while (!samples.isEmpty()) {
            OffsetSample first = samples.peekFirst();
            if (nowNano - first.atNano() > MAX_SAMPLE_AGE_NANOS) {
                samples.pollFirst();
            } else {
                break;
            }
        }
    }

    /**
     * Добавляет замер смещения часов и возвращает оценку: по замеру с наименьшей круговой задержкой из последних 8 за последние 90 с
     * (как в NTP: чем короче путь, тем меньше ошибка из-за несимметричной задержки). Одиночный медленный ответ не искажает оценку.
     */
    public long addOffsetSample(long offsetMs, long rttMs) {
        synchronized (samples) {
            long nowNano = System.nanoTime();
            evictStaleSamplesLocked(nowNano);
            samples.addLast(new OffsetSample(offsetMs, Math.max(0, rttMs), nowNano));
            while (samples.size() > 8) {
                samples.pollFirst();
            }
            Long best = clockOffsetMs();
            return best == null ? offsetMs : best;
        }
    }

    /** Совместимость: замер без измеренной задержки. */
    public long addOffsetSample(long offsetMs) {
        return addOffsetSample(offsetMs, 0);
    }

    /** Текущая оценка смещения часов агента (агент минус сервер, мс) либо null, если свежих замеров нет. */
    public Long clockOffsetMs() {
        synchronized (samples) {
            evictStaleSamplesLocked(System.nanoTime());
            return samples.stream().min(java.util.Comparator.comparingLong(OffsetSample::rttMs).thenComparing(
                    java.util.Comparator.comparingLong(OffsetSample::atNano).reversed())).map(OffsetSample::offsetMs).orElse(null);
        }
    }

    /** Сколько мс назад был последний замер (по монотонным часам); Long.MAX_VALUE, если свежих замеров нет. */
    public long lastSampleAgeMs() {
        synchronized (samples) {
            long nowNano = System.nanoTime();
            evictStaleSamplesLocked(nowNano);
            OffsetSample last = samples.peekLast();
            return last == null ? Long.MAX_VALUE : Math.max(0L, java.util.concurrent.TimeUnit.NANOSECONDS.toMillis(nowNano - last.atNano()));
        }
    }

    /** Забывает прежние замеры (часы могли уйти или быть выровнены после них). */
    public void resetOffsetSamples() {
        synchronized (samples) {
            samples.clear();
        }
    }

    /** Сколько мс прошло с последнего отправленного PING по монотонным часам (Long.MAX_VALUE, если ещё не отправлялся). */
    public long millisSinceLastPing() {
        Long last = lastPingAtNano;
        return last == null ? Long.MAX_VALUE : Math.max(0L, java.util.concurrent.TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - last));
    }

    public void markPing() {
        lastPingAtNano = System.nanoTime();
    }

    public long generatorId() {
        return generatorId;
    }

    public String generatorName() {
        return generatorName;
    }

    public TokenKind tokenKind() {
        return tokenKind;
    }

    public WebSocketSession socket() {
        return ws;
    }

    public Instant connectedAt() {
        return connectedAt;
    }

    public long lastSeq() {
        return lastSeq;
    }

    public void lastSeq(long v) {
        this.lastSeq = v;
    }

    public long lastAckedToAgent() {
        return lastAckedToAgent;
    }

    public void lastAckedToAgent(long v) {
        this.lastAckedToAgent = v;
    }

    public boolean helloReceived() {
        return helloReceived;
    }

    public void helloReceived(boolean v) {
        this.helloReceived = v;
    }

    public Messages.Hello lastHello() {
        return lastHello;
    }

    public void lastHello(Messages.Hello hello) {
        this.lastHello = hello;
    }

    public Messages.Heartbeat lastHeartbeat() {
        return lastHeartbeat;
    }

    public Instant lastHeartbeatAt() {
        return lastHeartbeatAt;
    }

    public void heartbeat(Messages.Heartbeat hb) {
        this.lastHeartbeat = hb;
        this.lastHeartbeatAt = Instant.now();
    }

    @Override
    public String toString() {
        return "AgentSession[" + generatorName + ", " + Arrays.asList(tokenKind) + "]";
    }
}
