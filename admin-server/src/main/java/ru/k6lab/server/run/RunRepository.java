package ru.k6lab.server.run;

import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.JpaSpecificationExecutor;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;
import ru.k6lab.core.runstate.RunStatus;

import java.util.Collection;
import java.util.List;
import java.util.Optional;

public interface RunRepository extends JpaRepository<Run, Long>, JpaSpecificationExecutor<Run> {

    interface GroupCountsProjection {
        long getAllCount();
        long getActiveCount();
        long getOkCount();
        long getIssuesCount();
        long getStoppedCount();
    }

    interface TimeBoundsProjection {
        java.time.Instant getQueuedAt();
        java.time.Instant getStartedAt();
        java.time.Instant getFinishedAt();
    }

    @Query("select r.queuedAt as queuedAt, r.startedAt as startedAt, r.finishedAt as finishedAt from Run r where r.id = :id")
    Optional<TimeBoundsProjection> findTimeBoundsById(Long id);

    List<Run> findByStatusOrderByQueuedAtAsc(RunStatus status);

    List<Run> findByStatusIn(Collection<RunStatus> statuses);

    List<Run> findTop200ByOrderByIdDesc();

    List<Run> findByScriptIdOrderByIdDesc(Long scriptId);

    List<Run> findTop20ByScriptIdOrderByIdDesc(Long scriptId);

    List<Run> findByScriptIdAndStatusInOrderByIdDesc(Long scriptId, Collection<RunStatus> statuses, org.springframework.data.domain.Pageable page);

    List<Run> findByFinishedAtAfter(java.time.Instant cutoff);

    @Query("select r from Run r where r.finishedAt is not null and r.finishedAt >= :cutoff order by r.finishedAt desc")
    List<Run> findFinishedSince(java.time.Instant cutoff, org.springframework.data.domain.Pageable page);

    @Query("select r from Run r order by r.id desc")
    List<Run> searchAll(org.springframework.data.domain.Pageable page);

    @Query("select r from Run r where r.status = :status order by r.id desc")
    List<Run> searchAllByStatus(RunStatus status, org.springframework.data.domain.Pageable page);

    @Query("select r from Run r where r.scriptId = :scriptId order by r.id desc")
    List<Run> searchByScriptId(Long scriptId, org.springframework.data.domain.Pageable page);

    @Query("select r from Run r where r.scriptId = :scriptId and r.status = :status order by r.id desc")
    List<Run> searchByScriptIdAndStatus(Long scriptId, RunStatus status, org.springframework.data.domain.Pageable page);

    @Query(value = "select r from Run r order by r.id desc",
            countQuery = "select count(r) from Run r")
    org.springframework.data.domain.Page<Run> searchPageAll(org.springframework.data.domain.Pageable page);

    @Query(value = "select r from Run r where r.status = :status order by r.id desc",
            countQuery = "select count(r) from Run r where r.status = :status")
    org.springframework.data.domain.Page<Run> searchPageAllByStatus(RunStatus status, org.springframework.data.domain.Pageable page);

    @Query(value = "select r from Run r where r.scriptId = :scriptId order by r.id desc",
            countQuery = "select count(r) from Run r where r.scriptId = :scriptId")
    org.springframework.data.domain.Page<Run> searchPageByScriptId(Long scriptId, org.springframework.data.domain.Pageable page);

    @Query(value = "select r from Run r where r.scriptId = :scriptId and r.status = :status order by r.id desc",
            countQuery = "select count(r) from Run r where r.scriptId = :scriptId and r.status = :status")
    org.springframework.data.domain.Page<Run> searchPageByScriptIdAndStatus(Long scriptId, RunStatus status, org.springframework.data.domain.Pageable page);

    @Query("""
            select count(r) as allCount,
                   coalesce(sum(case when r.status in (ru.k6lab.core.runstate.RunStatus.QUEUED,
                        ru.k6lab.core.runstate.RunStatus.PREPARING,
                        ru.k6lab.core.runstate.RunStatus.RUNNING,
                        ru.k6lab.core.runstate.RunStatus.STOPPING) then 1 else 0 end), 0) as activeCount,
                   coalesce(sum(case when r.status = ru.k6lab.core.runstate.RunStatus.FINISHED
                        and r.thresholdsFailed = false and r.degraded = false and r.stopReason is null then 1 else 0 end), 0) as okCount,
                   coalesce(sum(case when r.status in (ru.k6lab.core.runstate.RunStatus.FINISHED,
                        ru.k6lab.core.runstate.RunStatus.FAILED,
                        ru.k6lab.core.runstate.RunStatus.ABORTED)
                        and (r.status = ru.k6lab.core.runstate.RunStatus.FAILED
                             or r.thresholdsFailed = true or r.degraded = true) then 1 else 0 end), 0) as issuesCount,
                   coalesce(sum(case when r.status in (ru.k6lab.core.runstate.RunStatus.FINISHED,
                        ru.k6lab.core.runstate.RunStatus.FAILED,
                        ru.k6lab.core.runstate.RunStatus.ABORTED)
                        and (r.status = ru.k6lab.core.runstate.RunStatus.ABORTED
                             or r.stopReason is not null) then 1 else 0 end), 0) as stoppedCount
            from Run r
            """)
    GroupCountsProjection aggregateGroupCountsAll();

    @Query("""
            select count(r) as allCount,
                   coalesce(sum(case when r.status in (ru.k6lab.core.runstate.RunStatus.QUEUED,
                        ru.k6lab.core.runstate.RunStatus.PREPARING,
                        ru.k6lab.core.runstate.RunStatus.RUNNING,
                        ru.k6lab.core.runstate.RunStatus.STOPPING) then 1 else 0 end), 0) as activeCount,
                   coalesce(sum(case when r.status = ru.k6lab.core.runstate.RunStatus.FINISHED
                        and r.thresholdsFailed = false and r.degraded = false and r.stopReason is null then 1 else 0 end), 0) as okCount,
                   coalesce(sum(case when r.status in (ru.k6lab.core.runstate.RunStatus.FINISHED,
                        ru.k6lab.core.runstate.RunStatus.FAILED,
                        ru.k6lab.core.runstate.RunStatus.ABORTED)
                        and (r.status = ru.k6lab.core.runstate.RunStatus.FAILED
                             or r.thresholdsFailed = true or r.degraded = true) then 1 else 0 end), 0) as issuesCount,
                   coalesce(sum(case when r.status in (ru.k6lab.core.runstate.RunStatus.FINISHED,
                        ru.k6lab.core.runstate.RunStatus.FAILED,
                        ru.k6lab.core.runstate.RunStatus.ABORTED)
                        and (r.status = ru.k6lab.core.runstate.RunStatus.ABORTED
                             or r.stopReason is not null) then 1 else 0 end), 0) as stoppedCount
            from Run r
            where r.scriptId = :scriptId
            """)
    GroupCountsProjection aggregateGroupCountsByScriptId(Long scriptId);

    @Query(value = "select distinct on (script_id) * from run where script_id in (:scriptIds) order by script_id, id desc", nativeQuery = true)
    List<Run> findLatestByScriptIds(Collection<Long> scriptIds);

    @Modifying(clearAutomatically = true, flushAutomatically = true)
    @Query(value = "update run set baseline = false, lock_version = lock_version + 1 "
            + "where script_id = :scriptId and baseline = true and id <> :excludeId "
            + "and btrim(coalesce(request ->> 'loadProfileId', '')) = :profileIdStr", nativeQuery = true)
    int clearBaselineForProfile(Long scriptId, String profileIdStr, Long excludeId);

    @Modifying(clearAutomatically = true, flushAutomatically = true)
    @Query(value = "update run set baseline = false, lock_version = lock_version + 1 "
            + "where script_id = :scriptId and baseline = true and id <> :excludeId "
            + "and btrim(coalesce(request ->> 'loadProfileId', '')) = ''", nativeQuery = true)
    int clearBaselineForBaseLoad(Long scriptId, Long excludeId);

    @Query(value = "select id from run where script_id = :scriptId and baseline = true "
            + "and btrim(coalesce(request ->> 'loadProfileId', '')) = :profileIdStr order by id desc limit 1", nativeQuery = true)
    Optional<Long> findBaselineRunIdForProfile(Long scriptId, String profileIdStr);

    @Query(value = "select id from run where script_id = :scriptId and baseline = true "
            + "and btrim(coalesce(request ->> 'loadProfileId', '')) = '' order by id desc limit 1", nativeQuery = true)
    Optional<Long> findBaselineRunIdForBaseLoad(Long scriptId);
}
