package ru.k6lab.server.audit;

import org.springframework.data.domain.Page;
import org.springframework.data.domain.Pageable;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

import java.util.List;
import java.util.Locale;

public interface AuditLogRepository extends JpaRepository<AuditLog, Long> {

    @Query(value = """
            select a from AuditLog a
            where lower(coalesce(a.action, '')) like lower(concat('%', :q, '%'))
               or lower(coalesce(a.username, '')) like lower(concat('%', :q, '%'))
               or lower(coalesce(a.entityType, '')) like lower(concat('%', :q, '%'))
               or lower(coalesce(a.entityId, '')) like lower(concat('%', :q, '%'))
               or lower(coalesce(a.ip, '')) like lower(concat('%', :q, '%'))
            """,
            countQuery = """
            select count(a) from AuditLog a
            where lower(coalesce(a.action, '')) like lower(concat('%', :q, '%'))
               or lower(coalesce(a.username, '')) like lower(concat('%', :q, '%'))
               or lower(coalesce(a.entityType, '')) like lower(concat('%', :q, '%'))
               or lower(coalesce(a.entityId, '')) like lower(concat('%', :q, '%'))
               or lower(coalesce(a.ip, '')) like lower(concat('%', :q, '%'))
            """)
    Page<AuditLog> search(@Param("q") String q, Pageable pageable);

    @Query(value = """
            select a from AuditLog a
            where (:username = '' or lower(coalesce(a.username, '')) = :username)
              and (:action = '' or lower(coalesce(a.action, '')) = :action)
              and (:entityType = '' or lower(coalesce(a.entityType, '')) = :entityType)
              and (:qPattern = ''
                   or lower(coalesce(a.action, '')) like :qPattern
                   or lower(coalesce(a.username, '')) like :qPattern
                   or lower(coalesce(a.entityType, '')) like :qPattern
                   or lower(coalesce(a.entityId, '')) like :qPattern
                   or lower(coalesce(a.ip, '')) like :qPattern)
            """,
            countQuery = """
            select count(a) from AuditLog a
            where (:username = '' or lower(coalesce(a.username, '')) = :username)
              and (:action = '' or lower(coalesce(a.action, '')) = :action)
              and (:entityType = '' or lower(coalesce(a.entityType, '')) = :entityType)
              and (:qPattern = ''
                   or lower(coalesce(a.action, '')) like :qPattern
                   or lower(coalesce(a.username, '')) like :qPattern
                   or lower(coalesce(a.entityType, '')) like :qPattern
                   or lower(coalesce(a.entityId, '')) like :qPattern
                   or lower(coalesce(a.ip, '')) like :qPattern)
            """)
    Page<AuditLog> searchFiltered(@Param("qPattern") String qPattern,
                                  @Param("username") String username,
                                  @Param("action") String action,
                                  @Param("entityType") String entityType,
                                  Pageable pageable);

    @Query("select distinct a.username from AuditLog a where a.username is not null and a.username <> '' order by a.username asc")
    List<String> findDistinctUsernames();

    @Query("select distinct a.action from AuditLog a where a.action is not null and a.action <> '' order by a.action asc")
    List<String> findDistinctActions();

    @Query("select distinct a.entityType from AuditLog a where a.entityType is not null and a.entityType <> '' order by a.entityType asc")
    List<String> findDistinctEntityTypes();

    default Page<AuditLog> search(String q, String username, String action, String entityType, Pageable pageable) {
        String qNorm = (q == null || q.isBlank()) ? "" : q.trim().toLowerCase(Locale.ROOT);
        String uNorm = (username == null || username.isBlank() || "all".equalsIgnoreCase(username.trim()))
                ? "" : username.trim().toLowerCase(Locale.ROOT);
        String aNorm = (action == null || action.isBlank() || "all".equalsIgnoreCase(action.trim()))
                ? "" : action.trim().toLowerCase(Locale.ROOT);
        String eNorm = (entityType == null || entityType.isBlank() || "all".equalsIgnoreCase(entityType.trim()))
                ? "" : entityType.trim().toLowerCase(Locale.ROOT);
        if (qNorm.isEmpty() && uNorm.isEmpty() && aNorm.isEmpty() && eNorm.isEmpty()) {
            return findAll(pageable);
        }
        String qPattern = qNorm.isEmpty() ? "" : "%" + qNorm + "%";
        return searchFiltered(qPattern, uNorm, aNorm, eNorm, pageable);
    }
}
