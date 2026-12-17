package ru.k6lab.server.run;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import ru.k6lab.core.protocol.Messages;
import ru.k6lab.server.settings.SettingsService;

import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.sql.Timestamp;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Deque;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentLinkedDeque;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.locks.ReentrantLock;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Логи run. Выбор хранилища: партиционированная по дням таблица run_log. Поток ограничен лимитом агента
 * (200 строк/с на генератор), пакетная запись JdbcTemplate.batchUpdate раз в секунду. Retention - DROP PARTITION.
 * Для live-стрима есть in-memory буфер (см. {@link RunEventBroadcaster}), БД на каждое событие не читается.
 */
@Service
public class RunLogService {

    private static final Logger log = LoggerFactory.getLogger(RunLogService.class);
    private static final Pattern LEVEL = Pattern.compile("level=(debug|info|warn|warning|error|fatal)", Pattern.CASE_INSENSITIVE);
    private static final DateTimeFormatter PART = DateTimeFormatter.ofPattern("yyyyMMdd");
    /** Верхняя граница буфера логов в памяти для защиты от OOM при сбое БД. */
    private static final int MAX_QUEUED = 100_000;
    private static final int FLUSH_BATCH_SIZE = 10_000;
    private static final int MAX_BOUNDS_CACHE = 2048;
    private static final long ACTIVE_BOUNDS_TTL_MS = 30_000L;
    private static final long RETENTION_CACHE_TTL_MS = 30_000L;

    public record Row(long id, long runId, Long generatorId, Instant ts, String level, String line) {
        public Row(long runId, Long generatorId, Instant ts, String level, String line) {
            this(0L, runId, generatorId, ts, level, line);
        }
    }

    private record TimeBounds(Instant from, Instant to, boolean terminal, long fetchedAtMs) {
    }

    private final JdbcTemplate jdbc;
    private final SettingsService settings;
    private final RunRepository runs;
    private final TransactionTemplate readOnlyTx;
    private final TransactionTemplate writeTx;
    private final Deque<Row> queue = new ConcurrentLinkedDeque<>();
    private final AtomicInteger queueSize = new AtomicInteger();
    private final AtomicLong droppedOnOverflow = new AtomicLong();
    private final ReentrantLock flushLock = new ReentrantLock();
    private final Map<Long, TimeBounds> boundsCache = Collections.synchronizedMap(
            new LinkedHashMap<>(256, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<Long, TimeBounds> eldest) {
                    return size() > MAX_BOUNDS_CACHE;
                }
            }
    );
    private volatile int cachedRetentionDays = 30;
    private volatile long retentionCachedAtMs = 0L;

    public RunLogService(JdbcTemplate jdbc, SettingsService settings, PlatformTransactionManager txm) {
        this(jdbc, settings, txm, null);
    }

    @Autowired
    public RunLogService(JdbcTemplate jdbc, SettingsService settings,
                         PlatformTransactionManager txm, RunRepository runs) {
        this.jdbc = jdbc;
        this.settings = settings;
        this.runs = runs;
        this.readOnlyTx = new TransactionTemplate(txm);
        this.readOnlyTx.setReadOnly(true);
        this.writeTx = new TransactionTemplate(txm);
    }

    private int effectiveRetentionDays() {
        long nowMs = System.currentTimeMillis();
        if (nowMs - retentionCachedAtMs > RETENTION_CACHE_TTL_MS) {
            try {
                cachedRetentionDays = Math.max(1, settings.logRetentionDays());
            } catch (RuntimeException ignored) {
            }
            retentionCachedAtMs = nowMs;
        }
        return cachedRetentionDays;
    }

    Instant clampTs(Instant ts) {
        Instant now = Instant.now();
        if (ts == null) {
            return now;
        }
        Instant minTs = now.minus(Duration.ofDays(effectiveRetentionDays()));
        Instant maxTs = now.plus(Duration.ofDays(1));
        if (ts.isBefore(minTs)) {
            return minTs;
        }
        if (ts.isAfter(maxTs)) {
            return maxTs;
        }
        return ts;
    }

    private void enqueue(Row r) {
        if (queueSize.get() >= MAX_QUEUED) {
            if (queue.poll() != null) {
                queueSize.decrementAndGet();
            }
            long dropped = droppedOnOverflow.incrementAndGet();
            if (dropped == 1 || dropped % 5000 == 0) {
                log.warn("Буфер run_log переполнен (>{}), отброшено {} старых строк", MAX_QUEUED, dropped);
            }
        }
        queue.addLast(r);
        queueSize.incrementAndGet();
    }

    private void requeueFront(List<Row> batch) {
        for (int i = batch.size() - 1; i >= 0; i--) {
            if (queueSize.get() >= MAX_QUEUED) {
                long dropped = droppedOnOverflow.incrementAndGet();
                if (dropped == 1 || dropped % 5000 == 0) {
                    log.warn("Буфер run_log переполнен (>{}), отброшено {} старых строк", MAX_QUEUED, dropped);
                }
                continue;
            }
            queue.offerFirst(batch.get(i));
            queueSize.incrementAndGet();
        }
    }

    /** Преобразует строки агента в записи лога (уровень определяется по k6-формату level=... до msg=). */
    public List<Row> add(long runId, Long generatorId, List<Messages.LogLine> lines) {
        if (lines == null || lines.isEmpty()) {
            return List.of();
        }
        List<Row> rows = new ArrayList<>(lines.size());
        for (Messages.LogLine l : lines) {
            if (l == null) {
                continue;
            }
            String text = l.line() == null ? "" : l.line();
            Instant clamped = clampTs(Instant.ofEpochMilli(l.ts()));
            Row r = new Row(runId, generatorId, clamped, level(text), text);
            enqueue(r);
            rows.add(r);
        }
        return rows;
    }

    public Row addSystem(long runId, String level, String line) {
        Row r = new Row(runId, null, clampTs(Instant.now()), level, line);
        enqueue(r);
        return r;
    }

    static String level(Messages.LogLine l) {
        return l == null || l.line() == null ? "INFO" : level(l.line());
    }

    static String level(String line) {
        if (line == null || line.isEmpty()) {
            return "INFO";
        }
        int msgIdx = line.indexOf(" msg=");
        String header = msgIdx >= 0 ? line.substring(0, msgIdx) : line;
        Matcher m = LEVEL.matcher(header);
        if (m.find()) {
            String v = m.group(1).toLowerCase();
            return switch (v) {
                case "warn", "warning" -> "WARN";
                case "error", "fatal" -> "ERROR";
                case "debug" -> "DEBUG";
                default -> "INFO";
            };
        }
        return "INFO";
    }

    @jakarta.annotation.PreDestroy
    void shutdown() {
        flushAll();
    }

    @Scheduled(fixedDelay = 1000)
    public void flush() {
        for (int i = 0; i < 5 && !queue.isEmpty(); i++) {
            if (!flushSingleBatch()) {
                break;
            }
        }
    }

    private void flushAll() {
        for (int i = 0; i < 15 && !queue.isEmpty(); i++) {
            if (!flushSingleBatch()) {
                break;
            }
        }
    }

    private boolean flushSingleBatch() {
        flushLock.lock();
        try {
            List<Row> batch = new ArrayList<>();
            Row r;
            while (batch.size() < FLUSH_BATCH_SIZE && (r = queue.poll()) != null) {
                queueSize.decrementAndGet();
                batch.add(r);
            }
            if (batch.isEmpty()) {
                return false;
            }
            try {
                writeTx.executeWithoutResult(st ->
                        jdbc.batchUpdate("insert into run_log (run_id, generator_id, ts, level, line) values (?, ?, ?, ?, ?)",
                                batch, batch.size(),
                                (ps, row) -> {
                                    ps.setLong(1, row.runId());
                                    if (row.generatorId() == null) {
                                        ps.setNull(2, java.sql.Types.BIGINT);
                                    } else {
                                        ps.setLong(2, row.generatorId());
                                    }
                                    ps.setTimestamp(3, Timestamp.from(row.ts()));
                                    ps.setString(4, row.level());
                                    ps.setString(5, row.line().replace("\u0000", ""));
                                })
                );
                return true;
            } catch (RuntimeException e) {
                log.warn("Не удалось записать {} строк лога (вернём в голову буфера для повтора): {}", batch.size(), e.toString());
                requeueFront(batch);
                return false;
            }
        } finally {
            flushLock.unlock();
        }
    }

    private TimeBounds boundsForRun(long runId) {
        long nowMs = System.currentTimeMillis();
        TimeBounds cached = boundsCache.get(runId);
        if (cached != null) {
            if (cached.terminal()) {
                return cached;
            }
            if (nowMs - cached.fetchedAtMs() < ACTIVE_BOUNDS_TTL_MS) {
                return new TimeBounds(cached.from(), Instant.ofEpochMilli(nowMs).plus(Duration.ofHours(30)), false, cached.fetchedAtMs());
            }
        }
        Instant now = Instant.ofEpochMilli(nowMs);
        if (runs != null) {
            try {
                var opt = runs.findTimeBoundsById(runId);
                if (opt.isPresent()) {
                    var p = opt.get();
                    Instant minRef = p.getQueuedAt() != null ? p.getQueuedAt() : p.getStartedAt();
                    if (p.getStartedAt() != null && (minRef == null || p.getStartedAt().isBefore(minRef))) {
                        minRef = p.getStartedAt();
                    }
                    if (minRef == null) {
                        minRef = now.minus(Duration.ofDays(effectiveRetentionDays()));
                    }
                    Instant from = minRef.minus(Duration.ofDays(1));
                    if (p.getFinishedAt() != null) {
                        Instant maxRef = p.getFinishedAt().isAfter(minRef) ? p.getFinishedAt() : minRef;
                        Instant to = maxRef.plus(Duration.ofDays(1));
                        TimeBounds tb = new TimeBounds(from, to, true, nowMs);
                        boundsCache.put(runId, tb);
                        return tb;
                    }
                    Instant to = now.plus(Duration.ofHours(30));
                    TimeBounds tb = new TimeBounds(from, to, false, nowMs);
                    boundsCache.put(runId, tb);
                    return tb;
                }
            } catch (RuntimeException ignored) {
            }
        }
        return new TimeBounds(
                now.minus(Duration.ofDays(effectiveRetentionDays() + 1L)),
                now.plus(Duration.ofHours(30)),
                false,
                nowMs
        );
    }

    private static final org.springframework.jdbc.core.RowMapper<Row> ROW_MAPPER = (rs, i) -> new Row(
            rs.getLong(1), rs.getLong(2), (Long) rs.getObject(3), rs.getTimestamp(4).toInstant(), rs.getString(5), rs.getString(6));

    /** Последние N строк (для страницы, если run уже не в памяти). */
    public List<Row> tail(long runId, int limit) {
        return tail(runId, limit, null, null);
    }

    /**
     * Чтение логов запуска с фильтрацией по {@code generatorId}, курсором {@code afterId} и диапазоном {@code ts}
     * для включения Partition Pruning PostgreSQL по дневным партициям {@code run_log}.
     */
    public List<Row> tail(long runId, int limit, Long generatorId, Long afterId) {
        int safeLimit = Math.max(1, Math.min(5000, limit));
        TimeBounds bounds = boundsForRun(runId);
        Timestamp fromTs = Timestamp.from(bounds.from());
        Timestamp toTs = Timestamp.from(bounds.to());
        if (afterId != null && afterId > 0) {
            if (generatorId != null) {
                return jdbc.query(
                        "select id, run_id, generator_id, ts, level, line from run_log "
                                + "where run_id = ? and generator_id = ? and id > ? and ts >= ? and ts <= ? order by id asc limit ?",
                        ROW_MAPPER, runId, generatorId, afterId, fromTs, toTs, safeLimit);
            }
            return jdbc.query(
                    "select id, run_id, generator_id, ts, level, line from run_log "
                            + "where run_id = ? and id > ? and ts >= ? and ts <= ? order by id asc limit ?",
                    ROW_MAPPER, runId, afterId, fromTs, toTs, safeLimit);
        }
        List<Row> rows;
        if (generatorId != null) {
            rows = jdbc.query(
                    "select id, run_id, generator_id, ts, level, line from run_log "
                            + "where run_id = ? and generator_id = ? and ts >= ? and ts <= ? order by id desc limit ?",
                    ROW_MAPPER, runId, generatorId, fromTs, toTs, safeLimit);
        } else {
            rows = jdbc.query(
                    "select id, run_id, generator_id, ts, level, line from run_log "
                            + "where run_id = ? and ts >= ? and ts <= ? order by id desc limit ?",
                    ROW_MAPPER, runId, fromTs, toTs, safeLimit);
        }
        Collections.reverse(rows);
        return rows;
    }

    /** Полный лог потоком (скачивание): сбрасываем буфер вне read-only транзакции, затем читаем из БД курсором с Partition Pruning. */
    public void writeFull(long runId, OutputStream out) throws IOException {
        flushAll();
        TimeBounds bounds = boundsForRun(runId);
        Timestamp fromTs = Timestamp.from(bounds.from());
        Timestamp toTs = Timestamp.from(bounds.to());
        try {
            readOnlyTx.executeWithoutResult(st -> jdbc.query(con -> {
                var ps = con.prepareStatement(
                        "select ts, generator_id, level, line from run_log where run_id = ? and ts >= ? and ts <= ? order by ts, id",
                        java.sql.ResultSet.TYPE_FORWARD_ONLY, java.sql.ResultSet.CONCUR_READ_ONLY);
                ps.setLong(1, runId);
                ps.setTimestamp(2, fromTs);
                ps.setTimestamp(3, toTs);
                ps.setFetchSize(2000);
                return ps;
            }, rs -> {
                try {
                    out.write((rs.getTimestamp(1).toInstant() + " [" + rs.getString(3) + "] gen=" + rs.getObject(2) + " "
                            + rs.getString(4) + "\n").getBytes(StandardCharsets.UTF_8));
                } catch (IOException e) {
                    throw new java.io.UncheckedIOException(e);
                }
            }));
        } catch (java.io.UncheckedIOException e) {
            throw e.getCause();
        }
    }

    // ------------------------------------------------------------------ партиции и retention

    /** Создаёт партиции на ближайшие дни и удаляет старше retention (под изолированными транзакциями и advisory lock). */
    @Scheduled(cron = "0 5 0 * * *")
    public void maintainPartitions() {
        try {
            ensurePartitions(LocalDate.now(ZoneOffset.UTC).minusDays(1), 14);
        } catch (RuntimeException e) {
            log.warn("Ошибка создания дневных партиций run_log: {}", e.toString());
        }
        try {
            int retention = Math.max(1, settings.logRetentionDays());
            writeTx.executeWithoutResult(st -> {
                Boolean locked = jdbc.queryForObject("select pg_try_advisory_xact_lock(73819201)", Boolean.class);
                if (Boolean.TRUE.equals(locked)) {
                    dropOld(retention);
                }
            });
        } catch (RuntimeException e) {
            log.warn("Ошибка очистки устаревших партиций run_log: {}", e.toString());
        }
    }

    @org.springframework.context.event.EventListener(org.springframework.boot.context.event.ApplicationReadyEvent.class)
    public void onStart() {
        try {
            maintainPartitions();
        } catch (RuntimeException e) {
            log.warn("Не удалось обслужить партиции run_log: {}", e.toString());
        }
    }

    void ensurePartitions(LocalDate from, int days) {
        for (int i = 0; i <= days + 1; i++) {
            LocalDate d = from.plusDays(i);
            String partName = "run_log_" + d.format(PART);
            String fromUtc = d + " 00:00:00+00";
            String toUtc = d.plusDays(1) + " 00:00:00+00";
            Instant dayStart = d.atStartOfDay(ZoneOffset.UTC).toInstant();
            Instant dayEnd = d.plusDays(1).atStartOfDay(ZoneOffset.UTC).toInstant();
            try {
                writeTx.executeWithoutResult(st -> {
                    Boolean locked = jdbc.queryForObject("select pg_try_advisory_xact_lock(73819201)", Boolean.class);
                    if (!Boolean.TRUE.equals(locked)) {
                        return;
                    }
                    Boolean exists = jdbc.queryForObject(
                            "select exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace "
                                    + "where n.nspname = current_schema() and c.relname = ?)",
                            Boolean.class, partName);
                    if (Boolean.TRUE.equals(exists)) {
                        return;
                    }
                    // Если в run_log_default уже успели попасть строки за этот день, временно извлекаем их,
                    // создаём партицию с явными UTC-границами и возвращаем строки уже в новую партицию в той же транзакции.
                    List<Row> displaced = jdbc.query(
                            "delete from only run_log_default where ts >= ? and ts < ? "
                                    + "returning id, run_id, generator_id, ts, level, line",
                            ROW_MAPPER, Timestamp.from(dayStart), Timestamp.from(dayEnd));
                    jdbc.execute("create table if not exists " + partName
                            + " partition of run_log for values from ('" + fromUtc + "') to ('" + toUtc + "')");
                    if (!displaced.isEmpty()) {
                        jdbc.batchUpdate(
                                "insert into run_log (run_id, generator_id, ts, level, line) values (?, ?, ?, ?, ?)",
                                displaced, displaced.size(),
                                (ps, row) -> {
                                    ps.setLong(1, row.runId());
                                    if (row.generatorId() == null) {
                                        ps.setNull(2, java.sql.Types.BIGINT);
                                    } else {
                                        ps.setLong(2, row.generatorId());
                                    }
                                    ps.setTimestamp(3, Timestamp.from(row.ts()));
                                    ps.setString(4, row.level());
                                    ps.setString(5, row.line().replace("\u0000", ""));
                                });
                        log.info("Партиция {}: перенесено {} строк из run_log_default", partName, displaced.size());
                    }
                });
            } catch (RuntimeException e) {
                log.warn("Не удалось создать партицию {} ({} .. {}): {}", partName, fromUtc, toUtc, e.toString());
            }
        }
    }

    int dropOld(int retentionDays) {
        LocalDate border = LocalDate.now(ZoneOffset.UTC).minusDays(retentionDays);
        List<String> parts = jdbc.queryForList("select c.relname from pg_inherits i join pg_class c on c.oid = i.inhrelid "
                + "join pg_class p on p.oid = i.inhparent where p.relname = 'run_log' and c.relname ~ '^run_log_[0-9]{8}$'", String.class);
        int dropped = 0;
        for (String name : parts) {
            LocalDate d = LocalDate.parse(name.substring("run_log_".length()), PART);
            if (d.isBefore(border)) {
                jdbc.execute("drop table if exists " + name);
                dropped++;
            }
        }
        jdbc.update("delete from run_log_default where ts < ?", Timestamp.from(Instant.now().minusSeconds(retentionDays * 86400L)));
        if (dropped > 0) {
            log.info("Удалено партиций логов старше {} дней: {}", retentionDays, dropped);
        }
        return dropped;
    }
}
