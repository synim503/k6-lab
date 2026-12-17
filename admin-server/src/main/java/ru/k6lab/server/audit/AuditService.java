package ru.k6lab.server.audit;

import jakarta.servlet.http.HttpServletRequest;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.web.authentication.WebAuthenticationDetails;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.context.request.RequestAttributes;
import org.springframework.web.context.request.RequestContextHolder;
import org.springframework.web.context.request.ServletRequestAttributes;
import ru.k6lab.server.mcp.ApiTokenAuthFilter.ApiTokenAuthDetails;

import java.util.Map;

/** Запись действий пользователей. Никогда не должна ронять основную операцию. */
@Service
public class AuditService {

    private static final Logger log = LoggerFactory.getLogger(AuditService.class);
    private static final int MAX_TEXT_LEN = 100;
    private static final int MAX_IP_LEN = 64;

    private final AuditLogRepository repo;
    private final TransactionTemplate requiresNewTx;

    public AuditService(AuditLogRepository repo) {
        this(repo, null);
    }

    @Autowired
    public AuditService(AuditLogRepository repo, PlatformTransactionManager txManager) {
        this.repo = repo;
        if (txManager != null) {
            TransactionTemplate tt = new TransactionTemplate(txManager);
            tt.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
            this.requiresNewTx = tt;
        } else {
            this.requiresNewTx = null;
        }
    }

    public void record(String action, String entityType, Object entityId, Map<String, Object> details) {
        try {
            AuditLog a = new AuditLog();
            a.setAction(truncate(action != null ? action : "unknown", MAX_TEXT_LEN));
            a.setEntityType(truncate(entityType, MAX_TEXT_LEN));
            a.setEntityId(entityId == null ? null : truncate(String.valueOf(entityId), MAX_TEXT_LEN));
            a.setDetails(details);
            Authentication auth = SecurityContextHolder.getContext().getAuthentication();
            String rawUser = (auth != null && auth.isAuthenticated() && auth.getName() != null && !auth.getName().isBlank())
                    ? auth.getName()
                    : "system";
            a.setUsername(truncate(rawUser, MAX_TEXT_LEN));
            String ip = null;
            RequestAttributes ra = RequestContextHolder.getRequestAttributes();
            if (ra instanceof ServletRequestAttributes sra) {
                HttpServletRequest req = sra.getRequest();
                if (req != null) {
                    ip = req.getRemoteAddr();
                }
            }
            if ((ip == null || ip.isBlank()) && auth != null) {
                Object authDetails = auth.getDetails();
                if (authDetails instanceof ApiTokenAuthDetails tokenDetails) {
                    ip = tokenDetails.remoteAddress();
                } else if (authDetails instanceof WebAuthenticationDetails webDetails) {
                    ip = webDetails.getRemoteAddress();
                }
            }
            a.setIp(truncate(ip, MAX_IP_LEN));
            if (requiresNewTx != null) {
                requiresNewTx.executeWithoutResult(st -> repo.saveAndFlush(a));
            } else {
                repo.saveAndFlush(a);
            }
        } catch (RuntimeException e) {
            log.warn("Не удалось записать аудит {}: {}", action, e.toString());
        }
    }

    private static String truncate(String s, int maxLen) {
        if (s == null) {
            return null;
        }
        return s.length() <= maxLen ? s : s.substring(0, maxLen);
    }
}
