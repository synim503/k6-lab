package ru.k6lab.server.generator;

import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;

import java.time.Instant;
import java.util.List;
import java.util.Optional;

public interface GeneratorRepository extends JpaRepository<Generator, Long> {

    List<Generator> findAllByOrderByNameAsc();

    Optional<Generator> findByName(String name);

    boolean existsByNameIgnoreCase(String name);

    Optional<Generator> findByAgentTokenHash(String hash);

    Optional<Generator> findByOneTimeTokenHash(String hash);

    long countByStatus(Generator.Status status);

    @Query("select g from Generator g where g.status = ru.k6lab.server.generator.Generator.Status.ONLINE "
            + "and (g.lastHeartbeatAt is null or g.lastHeartbeatAt < :threshold)")
    List<Generator> findStaleOnline(Instant threshold);

    /** Захват генераторов под run: FOR UPDATE SKIP LOCKED - параллельные диспетчеры не захватят одни и те же. */
    @Query(value = "select * from generator where id in (:ids) and status = 'ONLINE' and maintenance = false "
            + "and active_runs < max_concurrent_runs for update skip locked", nativeQuery = true)
    List<Generator> lockAvailable(java.util.Collection<Long> ids);

    /** Захват явно выбранных генераторов в детерминированном порядке id (FOR UPDATE без ложного пропуска из-за 1-мс пульса). */
    @Query(value = "select * from generator where id in (:ids) and status = 'ONLINE' and maintenance = false "
            + "and active_runs < max_concurrent_runs order by id asc for update", nativeQuery = true)
    List<Generator> lockExplicit(java.util.Collection<Long> ids);

    /** Захват любых доступных генераторов пула (FOR UPDATE SKIP LOCKED). */
    @Query(value = "select * from generator where status = 'ONLINE' and maintenance = false "
            + "and active_runs < max_concurrent_runs order by name asc for update skip locked", nativeQuery = true)
    List<Generator> lockPoolAvailable();

    /** Точечные обновления из потока heartbeat без загрузки сущности и без конфликтов версий (заодно чинит рассинхрон OFFLINE -> ONLINE). */
    @Modifying
    @Query("update Generator g set g.lastHeartbeatAt = :ts, g.k6Version = :k6, g.agentVersion = :agent, "
            + "g.status = case when g.status = ru.k6lab.server.generator.Generator.Status.OFFLINE "
            + "then ru.k6lab.server.generator.Generator.Status.ONLINE else g.status end where g.id = :id")
    void touchHeartbeat(Long id, Instant ts, String k6, String agent);

    @Modifying
    @Query("update Generator g set g.clockOffsetMs = :offset where g.id = :id")
    void updateClockOffset(Long id, long offset);

    @Modifying
    @Query("update Generator g set g.lastSeq = :seq where g.id = :id")
    void updateLastSeq(Long id, long seq);

    /** Атомарный захват слота генератора без перезаписи полей сущности. */
    @Modifying
    @Query("update Generator g set g.activeRuns = g.activeRuns + 1 where g.id = :id")
    void incrementActiveRuns(Long id);

    /** Атомарное освобождение слота генератора без потери обновлений при параллельных reserve/release. */
    @Modifying
    @Query("update Generator g set g.activeRuns = case when g.activeRuns > 0 then g.activeRuns - 1 else 0 end where g.id = :id")
    void decrementActiveRuns(Long id);

    /** Сверка active_runs с фактическим числом незакрытых слотов run_generator (вызывается при старте сервера). */
    @Modifying
    @Query(value = "update generator g set active_runs = coalesce((select count(*) from run_generator rg "
            + "where rg.generator_id = g.id and rg.slot_released = false), 0) "
            + "where g.active_runs <> coalesce((select count(*) from run_generator rg "
            + "where rg.generator_id = g.id and rg.slot_released = false), 0)", nativeQuery = true)
    int reconcileActiveRuns();
}
