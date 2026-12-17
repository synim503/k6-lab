package ru.k6lab.server.mcp;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.core.context.SecurityContext;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.web.filter.OncePerRequestFilter;
import ru.k6lab.server.audit.AuditService;
import ru.k6lab.server.config.AuthRateLimiter;
import ru.k6lab.server.user.Role;

import java.io.IOException;
import java.util.List;
import java.util.Map;
import java.util.Optional;

/**
 * Stateless-аутентификация по персональному API-токену (Authorization: Bearer k6lab_... или X-API-Key: k6lab_...).
 * Подключается внутри цепочек Spring Security (для /mcp/** и /api/v1/**), чтобы не регистрироваться дважды в контейнере сервлетов.
 */
public class ApiTokenAuthFilter extends OncePerRequestFilter {

    public static final String ATTR_API_TOKEN = "k6lab.apiToken";

    public record ApiTokenAuthDetails(long tokenId, long userId, Role maxRole, String remoteAddress) {
    }

    private final ApiTokenService tokens;
    private final boolean requireToken;
    private final AuthRateLimiter rateLimiter;
    private final AuditService audit;

    public ApiTokenAuthFilter(ApiTokenService tokens) {
        this(tokens, false, null, null);
    }

    public ApiTokenAuthFilter(ApiTokenService tokens, boolean requireToken) {
        this(tokens, requireToken, null, null);
    }

    public ApiTokenAuthFilter(ApiTokenService tokens, boolean requireToken, AuthRateLimiter rateLimiter, AuditService audit) {
        this.tokens = tokens;
        this.requireToken = requireToken;
        this.rateLimiter = rateLimiter;
        this.audit = audit;
    }

    public static boolean isApiTokenAuth(Authentication auth) {
        return auth != null && auth.getDetails() instanceof ApiTokenAuthDetails;
    }

    public static String extractRawToken(HttpServletRequest req) {
        String auth = req.getHeader("Authorization");
        if (auth != null && auth.length() > 7 && auth.regionMatches(true, 0, "Bearer ", 0, 7)) {
            String candidate = auth.substring(7).strip();
            if (!candidate.isEmpty()) {
                return candidate;
            }
        }
        String apiKey = req.getHeader("X-API-Key");
        if (apiKey != null && !apiKey.isBlank()) {
            return apiKey.strip();
        }
        return null;
    }

    public static boolean hasApiTokenHeader(HttpServletRequest req) {
        return extractRawToken(req) != null;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request,
                                    HttpServletResponse response,
                                    FilterChain filterChain) throws ServletException, IOException {
        String raw = extractRawToken(request);
        if (raw == null) {
            if (requireToken) {
                response.setStatus(HttpServletResponse.SC_UNAUTHORIZED);
                response.setHeader("WWW-Authenticate", "Bearer realm=\"k6-lab\"");
                response.setContentType("application/json;charset=UTF-8");
                response.getWriter().write("{\"ok\":false,\"error\":\"Требуется заголовок Authorization: Bearer k6lab_<токен>\"}");
                return;
            }
            filterChain.doFilter(request, response);
            return;
        }

        String remoteIp = request.getRemoteAddr();
        if (rateLimiter != null && rateLimiter.isBlocked(remoteIp)) {
            response.setStatus(429);
            response.setContentType("application/json;charset=UTF-8");
            response.getWriter().write("{\"ok\":false,\"error\":\"Слишком много неудачных попыток аутентификации, повторите через минуту\"}");
            return;
        }

        Optional<ApiTokenService.AuthenticatedToken> authenticated = tokens.authenticate(raw, remoteIp);
        if (authenticated.isEmpty()) {
            boolean nowBlocked = rateLimiter != null && rateLimiter.recordFailure(remoteIp);
            if (audit != null && (rateLimiter == null || rateLimiter.shouldAuditTokenFailure(remoteIp))) {
                String prefix = raw.substring(0, Math.min(10, raw.length()));
                audit.record("auth.token.failed", "auth", null, Map.of(
                        "ip", remoteIp != null ? remoteIp : "unknown",
                        "prefix", prefix
                ));
            }
            if (nowBlocked) {
                response.setStatus(429);
                response.setContentType("application/json;charset=UTF-8");
                response.getWriter().write("{\"ok\":false,\"error\":\"Слишком много неудачных попыток аутентификации, повторите через минуту\"}");
                return;
            }
            response.setStatus(HttpServletResponse.SC_UNAUTHORIZED);
            response.setHeader("WWW-Authenticate", "Bearer realm=\"k6-lab\"");
            response.setContentType("application/json;charset=UTF-8");
            response.getWriter().write("{\"ok\":false,\"error\":\"Недействительный, просроченный или отозванный API-токен\"}");
            return;
        }

        ApiTokenService.AuthenticatedToken tok = authenticated.get();
        UsernamePasswordAuthenticationToken authToken = new UsernamePasswordAuthenticationToken(
                tok.username(),
                null,
                List.of(new SimpleGrantedAuthority("ROLE_" + tok.effectiveRole().name()))
        );
        authToken.setDetails(new ApiTokenAuthDetails(tok.tokenId(), tok.userId(), tok.effectiveRole(), remoteIp));

        SecurityContext ctx = SecurityContextHolder.createEmptyContext();
        ctx.setAuthentication(authToken);
        SecurityContextHolder.setContext(ctx);
        request.setAttribute(ATTR_API_TOKEN, tok);

        filterChain.doFilter(request, response);
    }
}
