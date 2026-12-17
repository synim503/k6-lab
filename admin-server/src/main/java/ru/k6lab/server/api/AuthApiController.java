package ru.k6lab.server.api;

import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.authentication.AnonymousAuthenticationToken;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.GrantedAuthority;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.web.authentication.logout.SecurityContextLogoutHandler;
import org.springframework.security.web.csrf.CsrfToken;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import ru.k6lab.server.web.GlobalModel;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Аутентификация, текущая сессия и CSRF-токен для React SPA. */
@RestController
@RequestMapping("/api/v1/auth")
public class AuthApiController {

    private static final int PRE_LOGIN_SESSION_TIMEOUT_SEC = 180;
    private static final int AUTH_SESSION_TIMEOUT_SEC = 12 * 3600;

    private final GlobalModel globalModel;
    private final ru.k6lab.server.user.UserService userService;
    private final ru.k6lab.server.tls.TlsCertificateService tls;
    private final org.springframework.core.env.Environment env;
    private final ru.k6lab.server.config.AuthRateLimiter rateLimiter;
    private final ru.k6lab.server.audit.AuditService audit;

    public AuthApiController(GlobalModel globalModel,
                             ru.k6lab.server.user.UserService userService,
                             ru.k6lab.server.tls.TlsCertificateService tls,
                             org.springframework.core.env.Environment env,
                             ru.k6lab.server.config.AuthRateLimiter rateLimiter,
                             ru.k6lab.server.audit.AuditService audit) {
        this.globalModel = globalModel;
        this.userService = userService;
        this.tls = tls;
        this.env = env;
        this.rateLimiter = rateLimiter;
        this.audit = audit;
    }

    public record LoginRequest(String username, String password) {
    }

    public record ChangePasswordRequest(String currentPassword, String newPassword) {
    }

    @GetMapping("/csrf")
    public Map<String, Object> csrf(CsrfToken csrfToken) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("csrfToken", csrfToken != null ? csrfToken.getToken() : null);
        out.put("csrfHeader", csrfToken != null ? csrfToken.getHeaderName() : "X-CSRF-TOKEN");
        return out;
    }

    @GetMapping("/me")
    public Map<String, Object> me(HttpServletRequest request, CsrfToken csrfToken) {
        Authentication auth = SecurityContextHolder.getContext().getAuthentication();
        boolean authenticated = auth != null && auth.isAuthenticated() && !(auth instanceof AnonymousAuthenticationToken);
        List<String> roles = authenticated
                ? auth.getAuthorities().stream().map(GrantedAuthority::getAuthority).toList()
                : List.of();
        boolean isAdmin = roles.contains("ROLE_ADMIN");

        // CSRF-токен хранится в cookie (CookieCsrfTokenRepository), поэтому чтение csrfToken.getToken()
        // НЕ создаёт серверную HttpSession для анонимных клиентов.
        String tokenVal = csrfToken != null ? csrfToken.getToken() : null;
        String headerName = csrfToken != null ? csrfToken.getHeaderName() : "X-CSRF-TOKEN";
        var session = request.getSession(false);
        if (session != null) {
            if (!authenticated) {
                session.setMaxInactiveInterval(PRE_LOGIN_SESSION_TIMEOUT_SEC);
            } else if (session.getMaxInactiveInterval() > 0 && session.getMaxInactiveInterval() <= PRE_LOGIN_SESSION_TIMEOUT_SEC) {
                session.setMaxInactiveInterval(AUTH_SESSION_TIMEOUT_SEC);
            }
        }

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("authenticated", authenticated);
        out.put("username", authenticated ? auth.getName() : null);
        out.put("isAdmin", isAdmin);
        out.put("roles", roles);
        out.put("buildLabel", globalModel.buildLabel());
        out.put("csrfToken", tokenVal);
        out.put("csrfHeader", headerName);
        out.put("httpsActive", tls.isHttpsActive());
        out.put("httpsPort", tls.effectiveHttpsPort());
        out.put("httpPort", effectiveHttpPort());
        return out;
    }

    private int effectiveHttpPort() {
        String local = env.getProperty("local.server.port");
        if (local != null) {
            try {
                int p = Integer.parseInt(local.strip());
                if (p > 0) return p;
            } catch (NumberFormatException ignored) {
            }
        }
        String cfg = env.getProperty("server.port", "8080");
        try {
            int p = Integer.parseInt(cfg.strip());
            return p > 0 ? p : 8080;
        } catch (NumberFormatException e) {
            return 8080;
        }
    }

    @PostMapping("/login")
    public ResponseEntity<Map<String, Object>> login(@RequestBody LoginRequest body,
                                                     HttpServletRequest request,
                                                     CsrfToken csrfToken) {
        String ip = request.getRemoteAddr();
        if (rateLimiter != null && rateLimiter.isBlocked(ip)) {
            return ResponseEntity.status(HttpStatus.TOO_MANY_REQUESTS)
                    .body(Map.of("ok", false, "error", "Слишком много неудачных попыток входа, повторите через минуту"));
        }
        String user = body == null || body.username() == null ? "" : body.username().trim();
        String pass = body == null || body.password() == null ? "" : body.password();
        if (user.isEmpty() || pass.isEmpty()) {
            return ResponseEntity.badRequest().body(Map.of("ok", false, "error", "Введите логин и пароль"));
        }
        try {
            Authentication cur = SecurityContextHolder.getContext().getAuthentication();
            if (cur != null && cur.isAuthenticated() && !(cur instanceof AnonymousAuthenticationToken)) {
                request.logout();
            }
            request.login(user, pass);
            if (rateLimiter != null) {
                rateLimiter.clear(ip);
            }
            request.changeSessionId();
            var authSession = request.getSession(false);
            if (authSession != null) {
                authSession.setMaxInactiveInterval(AUTH_SESSION_TIMEOUT_SEC);
            }
            Map<String, Object> sessionData = me(request, csrfToken);
            sessionData.put("ok", true);
            return ResponseEntity.ok(sessionData);
        } catch (ServletException e) {
            boolean nowBlocked = rateLimiter != null && rateLimiter.recordFailure(ip);
            if (audit != null) {
                String safeUser = user.length() > 120 ? user.substring(0, 120) : user;
                audit.record("auth.login.failed", "auth", null, Map.of(
                        "username", safeUser,
                        "ip", ip != null ? ip : "unknown"
                ));
            }
            if (nowBlocked) {
                return ResponseEntity.status(HttpStatus.TOO_MANY_REQUESTS)
                        .body(Map.of("ok", false, "error", "Слишком много неудачных попыток входа, повторите через минуту"));
            }
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
                    .body(Map.of("ok", false, "error", "Неверный логин или пароль"));
        }
    }

    @PostMapping("/logout")
    public Map<String, Object> logout(HttpServletRequest request, HttpServletResponse response, CsrfToken csrfToken) {
        Authentication auth = SecurityContextHolder.getContext().getAuthentication();
        new SecurityContextLogoutHandler().logout(request, response, auth);
        Map<String, Object> out = me(request, csrfToken);
        out.put("ok", true);
        return out;
    }

    @PostMapping("/password")
    public ResponseEntity<Map<String, Object>> changePassword(@RequestBody(required = false) ChangePasswordRequest body,
                                                              HttpServletRequest request,
                                                              Authentication auth) {
        if (auth == null || !auth.isAuthenticated() || auth instanceof AnonymousAuthenticationToken) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
                    .body(Map.of("ok", false, "error", "Требуется вход в систему"));
        }
        if (body == null) {
            return ResponseEntity.badRequest().body(Map.of("ok", false, "error", "Передайте текущий и новый пароль"));
        }
        var session = request.getSession(false);
        String curSessionId = session != null ? session.getId() : null;
        userService.changeOwnPassword(auth.getName(), body.currentPassword(), body.newPassword(), curSessionId);
        if (session != null) {
            request.changeSessionId();
        }
        return ResponseEntity.ok(Map.of("ok", true));
    }
}
