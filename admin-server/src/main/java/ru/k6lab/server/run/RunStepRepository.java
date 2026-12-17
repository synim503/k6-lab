package ru.k6lab.server.run;

import org.springframework.data.jpa.repository.JpaRepository;

import java.util.Collection;
import java.util.List;

public interface RunStepRepository extends JpaRepository<RunStep, Long> {

    List<RunStep> findByRunIdOrderByStepNoAsc(Long runId);

    List<RunStep> findByRunIdInOrderByRunIdAscStepNoAsc(Collection<Long> runIds);

    void deleteByRunId(Long runId);
}
