package ru.k6lab.server.deploy;

import org.springframework.data.domain.PageRequest;
import org.springframework.data.domain.Pageable;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

import java.util.List;
import java.util.Optional;

public interface DeploymentRepository extends JpaRepository<Deployment, Long> {

    @Query("select new ru.k6lab.server.deploy.Deployment("
            + "d.id, d.generatorId, d.targetHost, d.operation, d.status, "
            + "d.error, d.startedBy, d.startedAt, d.finishedAt) "
            + "from Deployment d where d.generatorId = :generatorId order by d.startedAt desc")
    List<Deployment> findSummariesByGeneratorIdOrderByStartedAtDesc(@Param("generatorId") Long generatorId, Pageable pageable);

    @Query("select new ru.k6lab.server.deploy.Deployment("
            + "d.id, d.generatorId, d.targetHost, d.operation, d.status, "
            + "d.error, d.startedBy, d.startedAt, d.finishedAt) "
            + "from Deployment d order by d.startedAt desc")
    List<Deployment> findSummariesOrderByStartedAtDesc(Pageable pageable);

    default List<Deployment> findRecentSummaries(int limit) {
        return findSummariesOrderByStartedAtDesc(PageRequest.of(0, Math.max(1, limit)));
    }

    default List<Deployment> findRecentSummariesByGeneratorId(Long generatorId, int limit) {
        return findSummariesByGeneratorIdOrderByStartedAtDesc(generatorId, PageRequest.of(0, Math.max(1, limit)));
    }

    default List<Deployment> findTop50ByGeneratorIdOrderByStartedAtDesc(Long generatorId) {
        return findRecentSummariesByGeneratorId(generatorId, 50);
    }

    default List<Deployment> findTop50ByOrderByStartedAtDesc() {
        return findRecentSummaries(50);
    }

    Optional<Deployment> findFirstByGeneratorIdAndStatusIn(Long generatorId, List<Deployment.Status> statuses);

    List<Deployment> findByGeneratorIdAndStatus(Long generatorId, Deployment.Status status);

    List<Deployment> findByStatusIn(List<Deployment.Status> statuses);

    @Modifying
    @Query("update Deployment d set d.status = ru.k6lab.server.deploy.Deployment.Status.PENDING "
            + "where d.id = :id and d.status = ru.k6lab.server.deploy.Deployment.Status.WAITING_HOST_KEY")
    int claimHostKeyConfirm(@Param("id") Long id);

    @Modifying
    @Query("update Deployment d set d.status = ru.k6lab.server.deploy.Deployment.Status.FAILED, "
            + "d.error = :error, d.finishedAt = :now "
            + "where d.id = :id and d.status = ru.k6lab.server.deploy.Deployment.Status.WAITING_HOST_KEY")
    int claimHostKeyCancel(@Param("id") Long id, @Param("error") String error, @Param("now") java.time.Instant now);
}
