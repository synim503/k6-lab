package ru.k6lab.server.run;

import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

import java.time.Instant;
import java.util.Collection;
import java.util.List;
import java.util.Optional;

public interface RunGeneratorRepository extends JpaRepository<RunGenerator, Long> {

    List<RunGenerator> findByRunIdOrderBySeqIndexAsc(Long runId);

    List<RunGenerator> findByRunIdIn(Collection<Long> runIds);

    Optional<RunGenerator> findByRunIdAndGeneratorId(Long runId, Long generatorId);

    Optional<RunGenerator> findByRunIdAndArtifactTokenHash(Long runId, String hash);

    @Query("select rg.k6ApiPort from RunGenerator rg where rg.generatorId = :genId and rg.slotReleased = false and rg.k6ApiPort is not null")
    List<Integer> activePortsByGeneratorId(@Param("genId") Long genId);

    @Query("select rg.k6ApiPort from RunGenerator rg, ru.k6lab.server.generator.Generator g "
            + "where rg.generatorId = g.id and lower(g.host) = lower(:host) and rg.slotReleased = false and rg.k6ApiPort is not null")
    List<Integer> activePortsByHost(@Param("host") String host);

    @Query("select rg.k6ApiPort from RunGenerator rg where rg.generatorId = :genId and rg.slotReleased = false and rg.status not in :done and rg.k6ApiPort is not null")
    List<Integer> activePortsByGeneratorId(@Param("genId") Long genId, @Param("done") Collection<RunGenerator.Status> done);

    @Modifying
    @Query("update RunGenerator rg set rg.slotReleased = true where rg.id = :id and rg.slotReleased = false")
    int markSlotReleased(@Param("id") Long id);

    @Modifying
    @Query(value = "update run_generator rg set slot_released = true "
            + "where rg.slot_released = false and (rg.status in ('EXITED', 'FAILED', 'LOST') "
            + "or exists (select 1 from run r where r.id = rg.run_id and r.status in ('QUEUED', 'FINISHED', 'FAILED', 'ABORTED')))",
            nativeQuery = true)
    int releaseOrphanedSlots();

    @Modifying
    @Query("update RunGenerator rg set rg.artifactConsumedAt = :now where rg.id = :id")
    int touchArtifactConsumed(@Param("id") Long id, @Param("now") Instant now);

    @Modifying
    @Query("update RunGenerator rg set rg.artifactConsumedAt = :now where rg.id = :id and rg.artifactConsumedAt is null")
    int consumeArtifactIfUnused(@Param("id") Long id, @Param("now") Instant now);

    @Modifying
    @org.springframework.transaction.annotation.Transactional
    @Query("update RunGenerator rg set rg.lastVus = :vus, rg.lastIterations = :iter, rg.lastDropped = :drop where rg.id = :id")
    int updateCounters(@Param("id") Long id, @Param("vus") Long vus, @Param("iter") Long iter, @Param("drop") Long drop);
}
