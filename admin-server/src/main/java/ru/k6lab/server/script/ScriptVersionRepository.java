package ru.k6lab.server.script;

import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

import java.util.Collection;
import java.util.List;
import java.util.Optional;

public interface ScriptVersionRepository extends JpaRepository<ScriptVersion, Long> {

    List<ScriptVersion> findByScriptIdOrderByNumberDesc(Long scriptId);

    Optional<ScriptVersion> findFirstByScriptIdOrderByNumberDesc(Long scriptId);

    @Query("select v from ScriptVersion v where v.scriptId in :scriptIds and v.number = "
            + "(select max(v2.number) from ScriptVersion v2 where v2.scriptId = v.scriptId)")
    List<ScriptVersion> findLatestByScriptIds(@Param("scriptIds") Collection<Long> scriptIds);

    Optional<ScriptVersion> findFirstByScriptIdAndGitBranchOrderByNumberDesc(Long scriptId, String branch);

    Optional<ScriptVersion> findFirstByScriptIdAndCommitHashAndEntrypointOrderByNumberDesc(Long scriptId, String commitHash, String entrypoint);

    @Query("select coalesce(max(v.number), 0) from ScriptVersion v where v.scriptId = :scriptId")
    int maxNumber(Long scriptId);

    long countByScriptId(Long scriptId);
}
