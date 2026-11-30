package ru.k6lab.server.run;

import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.JpaSpecificationExecutor;
import org.springframework.data.jpa.repository.Query;
import ru.k6lab.core.runstate.RunStatus;

import java.util.Collection;
import java.util.List;

public interface RunRepository extends JpaRepository<Run, Long>, JpaSpecificationExecutor<Run> {

    List<Run> findByStatusOrderByQueuedAtAsc(RunStatus status);

    List<Run> findByStatusIn(Collection<RunStatus> statuses);

    List<Run> findTop200ByOrderByIdDesc();

    List<Run> findByScriptIdOrderByIdDesc(Long scriptId);

    List<Run> findTop20ByScriptIdOrderByIdDesc(Long scriptId);

    List<Run> findByFinishedAtAfter(java.time.Instant cutoff);

    @Query("select r from Run r where r.finishedAt is not null and r.finishedAt >= :cutoff order by r.finishedAt desc")
    List<Run> findFinishedSince(java.time.Instant cutoff, org.springframework.data.domain.Pageable page);

    @Query("select r from Run r where (:scriptId is null or r.scriptId = :scriptId) "
            + "and (:status is null or r.status = :status) order by r.id desc")
    List<Run> search(Long scriptId, RunStatus status, org.springframework.data.domain.Pageable page);

    @Query(value = "select r from Run r where (:scriptId is null or r.scriptId = :scriptId) "
            + "and (:status is null or r.status = :status) order by r.id desc",
            countQuery = "select count(r) from Run r where (:scriptId is null or r.scriptId = :scriptId) "
            + "and (:status is null or r.status = :status)")
    org.springframework.data.domain.Page<Run> searchPage(Long scriptId, RunStatus status, org.springframework.data.domain.Pageable page);
}
