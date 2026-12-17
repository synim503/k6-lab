package ru.k6lab.server.generator;

import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;
import ru.k6lab.core.protocol.Messages;
import ru.k6lab.server.agent.AgentSession;
import ru.k6lab.server.agent.AgentSessionRegistry;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.function.Supplier;

/** Короткие транзакции изменения состояния генератора из потока событий агента. */
@Service
public class GeneratorStateService {

    private final GeneratorRepository generators;
    private final ObjectProvider<AgentSessionRegistry> registryProvider;
    private final TransactionTemplate tx;
    private final java.util.concurrent.ConcurrentHashMap<Long, Object> statusLocks = new java.util.concurrent.ConcurrentHashMap<>();

    public GeneratorStateService(GeneratorRepository generators) {
        this(generators, null, null);
    }

    public GeneratorStateService(GeneratorRepository generators, ObjectProvider<AgentSessionRegistry> registryProvider) {
        this(generators, registryProvider, null);
    }

    @Autowired
    public GeneratorStateService(GeneratorRepository generators,
                                 ObjectProvider<AgentSessionRegistry> registryProvider,
                                 PlatformTransactionManager txm) {
        this.generators = generators;
        this.registryProvider = registryProvider;
        this.tx = txm != null ? new TransactionTemplate(txm) : null;
    }

    private Object lockFor(Long generatorId) {
        return statusLocks.computeIfAbsent(generatorId, k -> new Object());
    }

    private <T> T inTx(Supplier<T> action) {
        return tx != null ? tx.execute(st -> action.get()) : action.get();
    }

    private <T> T inTxWithRetry(Supplier<T> action) {
        for (int attempt = 0; ; attempt++) {
            try {
                return inTx(action);
            } catch (org.springframework.dao.OptimisticLockingFailureException
                     | jakarta.persistence.OptimisticLockException e) {
                if (attempt >= 3) {
                    throw e;
                }
            }
        }
    }

    /**
     * Обрабатывает рукопожатие конкретной сессии агента; возвращает пустой результат, если сессия уже вытеснена более новым подключением.
     */
    public java.util.OptionalLong onHello(AgentSession session, Messages.Hello hello) {
        long generatorId = session.generatorId();
        AgentSessionRegistry reg = registryProvider != null ? registryProvider.getIfAvailable() : null;
        if (reg != null && reg.get(generatorId).orElse(null) != session) {
            return java.util.OptionalLong.empty();
        }
        synchronized (lockFor(generatorId)) {
            if (reg != null && reg.get(generatorId).orElse(null) != session) {
                return java.util.OptionalLong.empty();
            }
            long lastSeq = persistHelloInTx(generatorId, hello, session.tokenKind());
            if (reg != null && reg.get(generatorId).orElse(null) != session) {
                return java.util.OptionalLong.empty();
            }
            // Мутируем именно эту проверенную сессию после коммита под тем же монитором генератора
            session.lastSeq(lastSeq);
            session.lastAckedToAgent(lastSeq);
            session.lastHello(hello);
            session.helloReceived(true);
            return java.util.OptionalLong.of(lastSeq);
        }
    }

    /** Возвращает seq, с которого сервер продолжает принимать события агента. */
    public long onHello(Long generatorId, Messages.Hello hello, AgentSession.TokenKind kind) {
        synchronized (lockFor(generatorId)) {
            long lastSeq = persistHelloInTx(generatorId, hello, kind);
            AgentSessionRegistry reg = registryProvider != null ? registryProvider.getIfAvailable() : null;
            if (reg != null) {
                reg.get(generatorId).ifPresent(s -> {
                    s.lastSeq(lastSeq);
                    s.lastAckedToAgent(lastSeq);
                    s.lastHello(hello);
                    s.helloReceived(true);
                });
            }
            return lastSeq;
        }
    }

    private long persistHelloInTx(Long generatorId, Messages.Hello hello, AgentSession.TokenKind kind) {
        return inTxWithRetry(() -> {
            Generator g = generators.findById(generatorId).orElseThrow();
            String incomingJournal = hello.journalId() != null && !hello.journalId().isBlank()
                    ? hello.journalId().trim() : null;
            long resolvedSeq;
            if (incomingJournal != null) {
                if (g.getJournalId() != null && !g.getJournalId().isBlank()
                        && !g.getJournalId().equals(incomingJournal)) {
                    // Переустановка агента / пересоздание локального журнала: начинаем приём событий с нуля
                    resolvedSeq = 0L;
                } else {
                    resolvedSeq = Math.min(g.getLastSeq(), hello.lastSeq());
                }
                g.setJournalId(incomingJournal);
            } else {
                // Совместимость со старыми агентами без journalId
                resolvedSeq = Math.min(g.getLastSeq(), hello.lastSeq());
            }
            g.setLastSeq(resolvedSeq);
            if (g.getStatus() != Generator.Status.REMOVING) {
                g.setStatus(Generator.Status.ONLINE);
            }
            g.setAgentVersion(hello.agentVersion());
            g.setK6Version(hello.k6Version());
            g.setLastHelloAt(Instant.now());
            g.setLastHeartbeatAt(Instant.now());
            if (kind == AgentSession.TokenKind.PERMANENT) {
                g.setOneTimeTokenHash(null);
                g.setOneTimeExpires(null);
            }
            generators.saveAndFlush(g);
            return resolvedSeq;
        });
    }

    @Transactional
    public void onHeartbeat(Long generatorId, Messages.Heartbeat hb) {
        generators.touchHeartbeat(generatorId, Instant.now(), hb.k6Version(), hb.agentVersion());
    }

    @Transactional
    public void saveLastSeq(Long generatorId, long seq) {
        generators.updateLastSeq(generatorId, seq);
    }

    /**
     * Фиксирует {@code last_seq} только если переданная сессия всё ещё является активным соединением генератора
     * (исключает затирание сброшенного {@code last_seq = 0} после реконнекта с новым {@code journalId}).
     */
    public boolean saveLastSeq(AgentSession session, long seq) {
        if (session == null || !session.helloReceived()) {
            return false;
        }
        long generatorId = session.generatorId();
        AgentSessionRegistry reg = registryProvider != null ? registryProvider.getIfAvailable() : null;
        if (reg != null && reg.get(generatorId).orElse(null) != session) {
            return false;
        }
        synchronized (lockFor(generatorId)) {
            if (reg != null && reg.get(generatorId).orElse(null) != session) {
                return false;
            }
            return Boolean.TRUE.equals(inTx(() -> {
                generators.updateLastSeq(generatorId, seq);
                return true;
            }));
        }
    }

    @Transactional
    public void saveClockOffset(Long generatorId, long offsetMs) {
        generators.updateClockOffset(generatorId, offsetMs);
    }

    public void markOffline(Long generatorId) {
        synchronized (lockFor(generatorId)) {
            inTxWithRetry(() -> {
                generators.findById(generatorId).ifPresent(g -> {
                    if (g.getStatus() == Generator.Status.ONLINE) {
                        g.setStatus(Generator.Status.OFFLINE);
                        generators.saveAndFlush(g);
                    }
                });
                return null;
            });
        }
    }

    /** Переводит генератор в OFFLINE только если за время гонки не успела подключиться новая сессия. */
    public boolean markOfflineIfDisconnected(Long generatorId, java.util.function.LongPredicate isConnected) {
        synchronized (lockFor(generatorId)) {
            if (isConnected.test(generatorId)) {
                return false;
            }
            return Boolean.TRUE.equals(inTxWithRetry(() -> {
                if (isConnected.test(generatorId)) {
                    return false;
                }
                generators.findById(generatorId).ifPresent(g -> {
                    if (g.getStatus() == Generator.Status.ONLINE) {
                        g.setStatus(Generator.Status.OFFLINE);
                        generators.saveAndFlush(g);
                    }
                });
                return true;
            }));
        }
    }

    /** ONLINE без heartbeat дольше порога и без живой сессии -> OFFLINE. */
    public List<Generator> markStaleOffline(Instant threshold, java.util.function.LongPredicate hasSession) {
        List<Generator> candidates = inTx(() -> generators.findStaleOnline(threshold));
        List<Generator> marked = new ArrayList<>();
        for (Generator cand : candidates) {
            Long id = cand.getId();
            synchronized (lockFor(id)) {
                if (hasSession.test(id)) {
                    continue;
                }
                Generator updated = inTxWithRetry(() -> generators.findById(id).map(fresh -> {
                    if (fresh.getStatus() == Generator.Status.ONLINE
                            && !hasSession.test(id)
                            && (fresh.getLastHeartbeatAt() == null || fresh.getLastHeartbeatAt().isBefore(threshold))) {
                        fresh.setStatus(Generator.Status.OFFLINE);
                        return generators.saveAndFlush(fresh);
                    }
                    return null;
                }).orElse(null));
                if (updated != null) {
                    marked.add(updated);
                }
            }
        }
        return marked;
    }
}
