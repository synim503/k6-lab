package ru.k6lab.server.generator;

import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import ru.k6lab.core.protocol.Messages;

import java.sql.Timestamp;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Queue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.locks.ReentrantLock;

/**
 * Метрики ресурсов генераторов (heartbeat). Последний снимок держим в памяти для UI, историю пишем батчами.
 * Retention - 7 дней.
 */
@Service
public class GeneratorMetricsService {

    private static final Logger log = LoggerFactory.getLogger(GeneratorMetricsService.class);
    private static final int PURGE_BATCH_SIZE = 10_000;
    private static final int PURGE_MAX_BATCHES_PER_RUN = 50;

    public record Row(long generatorId, Instant ts, Messages.Heartbeat hb, int activeRuns) {
    }

    private static final int MAX_BUFFERED = 50_000;
    private final JdbcTemplate jdbc;
    private final ru.k6lab.server.settings.SettingsService settings;
    private final TransactionTemplate writeTx;
    private final Queue<Row> buffer = new ConcurrentLinkedQueue<>();
    private final java.util.concurrent.atomic.AtomicInteger bufferSize = new java.util.concurrent.atomic.AtomicInteger();
    private final Map<Long, Row> latest = new ConcurrentHashMap<>();
    private final ReentrantLock flushLock = new ReentrantLock();

    public GeneratorMetricsService(JdbcTemplate jdbc, ru.k6lab.server.settings.SettingsService settings) {
        this(jdbc, settings, null);
    }

    @Autowired
    public GeneratorMetricsService(JdbcTemplate jdbc,
                                   ru.k6lab.server.settings.SettingsService settings,
                                   PlatformTransactionManager txm) {
        this.jdbc = jdbc;
        this.settings = settings;
        this.writeTx = txm != null ? new TransactionTemplate(txm) : null;
    }

    public void record(long generatorId, Messages.Heartbeat hb, int activeRuns) {
        Row row = new Row(generatorId, Instant.now(), hb, activeRuns);
        latest.put(generatorId, row);
        if (bufferSize.get() >= MAX_BUFFERED && buffer.poll() != null) {
            bufferSize.decrementAndGet();
        }
        buffer.add(row);
        bufferSize.incrementAndGet();
    }

    public Row latest(long generatorId) {
        return latest.get(generatorId);
    }

    public void forget(long generatorId) {
        latest.remove(generatorId);
        flushLock.lock();
        try {
            int removed = 0;
            var it = buffer.iterator();
            while (it.hasNext()) {
                Row r = it.next();
                if (r.generatorId() == generatorId) {
                    it.remove();
                    removed++;
                }
            }
            if (removed > 0) {
                bufferSize.addAndGet(-removed);
            }
        } finally {
            flushLock.unlock();
        }
    }

    @PreDestroy
    void shutdown() {
        flushAll();
    }

    @Scheduled(fixedDelay = 5000)
    public void flush() {
        flushBatch();
    }

    private void flushAll() {
        for (int i = 0; i < 12 && !buffer.isEmpty(); i++) {
            if (!flushBatch()) {
                break;
            }
        }
    }

    private boolean flushBatch() {
        flushLock.lock();
        try {
            List<Row> batch = new ArrayList<>();
            Row r;
            while ((r = buffer.poll()) != null && batch.size() < 5000) {
                bufferSize.decrementAndGet();
                batch.add(r);
            }
            if (batch.isEmpty()) {
                return false;
            }
            try {
                Runnable doInsert = () -> jdbc.batchUpdate(
                        "insert into generator_metrics (generator_id, ts, cpu, mem_used, mem_total, net_rx, net_tx,"
                                + " load1, disk_free, sockets, active_runs) "
                                + "select ?,?,?,?,?,?,?,?,?,?,? where exists (select 1 from generator where id = ?)",
                        batch, batch.size(), (ps, row) -> {
                            Messages.Heartbeat hb = row.hb();
                            ps.setLong(1, row.generatorId());
                            ps.setTimestamp(2, Timestamp.from(row.ts()));
                            ps.setFloat(3, (float) hb.cpuPct());
                            ps.setLong(4, hb.ramUsedBytes());
                            ps.setLong(5, hb.ramTotalBytes());
                            ps.setLong(6, hb.netRxBytesPerSec());
                            ps.setLong(7, hb.netTxBytesPerSec());
                            ps.setFloat(8, (float) hb.load1());
                            ps.setLong(9, hb.diskFreeBytes());
                            ps.setInt(10, hb.openSockets());
                            ps.setInt(11, row.activeRuns());
                            ps.setLong(12, row.generatorId());
                        });
                if (writeTx != null) {
                    writeTx.executeWithoutResult(st -> doInsert.run());
                } else {
                    doInsert.run();
                }
                return true;
            } catch (RuntimeException e) {
                log.warn("Не удалось записать метрики генераторов ({} строк): {}", batch.size(), e.toString());
                return false;
            }
        } finally {
            flushLock.unlock();
        }
    }

    @Scheduled(cron = "0 17 * * * *")
    public void purgeOld() {
        Duration retention = Duration.ofDays(Math.max(1, settings.metricsRetentionDays()));
        Timestamp cutoff = Timestamp.from(Instant.now().minus(retention));
        int total = 0;
        for (int i = 0; i < PURGE_MAX_BATCHES_PER_RUN; i++) {
            int n = jdbc.update(
                    "delete from generator_metrics where ctid in ("
                            + "select ctid from generator_metrics where ts < ? limit " + PURGE_BATCH_SIZE + ")",
                    cutoff);
            total += n;
            if (n < PURGE_BATCH_SIZE) {
                break;
            }
        }
        if (total > 0) {
            log.info("Удалено {} старых строк generator_metrics", total);
        }
    }
}
