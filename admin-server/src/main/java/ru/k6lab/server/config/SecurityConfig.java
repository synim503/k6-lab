package ru.k6lab.server.config;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.annotation.Order;
import org.springframework.security.config.annotation.method.configuration.EnableMethodSecurity;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configuration.EnableWebSecurity;
import org.springframework.security.config.annotation.web.configurers.AbstractHttpConfigurer;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.core.session.SessionRegistry;
import org.springframework.security.core.session.SessionRegistryImpl;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.authentication.UsernamePasswordAuthenticationFilter;
import org.springframework.security.web.context.NullSecurityContextRepository;
import ru.k6lab.server.mcp.ApiTokenAuthFilter;
import ru.k6lab.server.mcp.ApiTokenService;

@Configuration
@EnableWebSecurity
@EnableMethodSecurity
public class SecurityConfig {

    @Bean
    PasswordEncoder passwordEncoder() {
        return new BCryptPasswordEncoder();
    }

    @Bean
    SessionRegistry sessionRegistry() {
        return new SessionRegistryImpl();
    }

    /** Публикует события уничтожения HTTP-сессий Tomcat, чтобы SessionRegistryImpl не тёк памятью. */
    @Bean
    org.springframework.security.web.session.HttpSessionEventPublisher httpSessionEventPublisher() {
        return new org.springframework.security.web.session.HttpSessionEventPublisher();
    }

    /** Порт агентов: аутентификация токеном выполняется в handshake WebSocket, CSRF и сессии не нужны. */
    @Bean
    @Order(1)
    SecurityFilterChain agentChain(HttpSecurity http) throws Exception {
        http.securityMatcher("/agent/**")
                .csrf(AbstractHttpConfigurer::disable)
                .sessionManagement(s -> s.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .authorizeHttpRequests(a -> a.anyRequest().permitAll());
        return http.build();
    }

    /** Встроенный MCP-сервер (/mcp, /mcp/sse, /mcp/messages): строго stateless по Bearer API-токену без cookie-сессий. */
    @Bean
    @Order(2)
    SecurityFilterChain mcpChain(HttpSecurity http, ApiTokenService tokens, AuthRateLimiter rateLimiter,
                                 ru.k6lab.server.audit.AuditService audit) throws Exception {
        http.securityMatcher("/mcp", "/mcp/**")
                .csrf(AbstractHttpConfigurer::disable)
                .requestCache(AbstractHttpConfigurer::disable)
                .securityContext(sc -> sc.securityContextRepository(new NullSecurityContextRepository()))
                .sessionManagement(s -> s.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .addFilterBefore(new ApiTokenAuthFilter(tokens, true, rateLimiter, audit), UsernamePasswordAuthenticationFilter.class)
                .authorizeHttpRequests(a -> a.anyRequest().authenticated())
                .exceptionHandling(eh -> eh
                        .authenticationEntryPoint((req, res, ex) -> {
                            res.setStatus(401);
                            res.setHeader("WWW-Authenticate", "Bearer realm=\"k6-lab\"");
                            res.setContentType("application/json;charset=UTF-8");
                            res.getWriter().write("{\"ok\":false,\"error\":\"Требуется заголовок Authorization: Bearer k6lab_<токен>\"}");
                        })
                        .accessDeniedHandler((req, res, ex) -> {
                            res.setStatus(403);
                            res.setContentType("application/json;charset=UTF-8");
                            res.getWriter().write("{\"ok\":false,\"error\":\"Недостаточно прав у API-токена\"}");
                        }));
        return http.build();
    }

    @Bean
    org.springframework.security.web.csrf.CsrfTokenRepository csrfTokenRepository() {
        var csrfRepo = org.springframework.security.web.csrf.CookieCsrfTokenRepository.withHttpOnlyFalse();
        csrfRepo.setHeaderName("X-CSRF-TOKEN");
        // Единая видимость XSRF-TOKEN для параллельных вкладок HTTP (:8080) и HTTPS (:8443) одного стенда (аналогично HSTS max-age=0)
        csrfRepo.setCookieCustomizer(c -> c.secure(false));
        return csrfRepo;
    }

    @Bean
    @Order(3)
    SecurityFilterChain webChain(HttpSecurity http, SessionRegistry sessionRegistry, ApiTokenService tokens,
                                 AuthRateLimiter rateLimiter, ru.k6lab.server.audit.AuditService audit,
                                 org.springframework.security.web.csrf.CsrfTokenRepository csrfRepo) throws Exception {
        var csrfHandler = new org.springframework.security.web.csrf.CsrfTokenRequestAttributeHandler();

        var loginRateLimitFilter = new org.springframework.web.filter.OncePerRequestFilter() {
            @Override
            protected void doFilterInternal(jakarta.servlet.http.HttpServletRequest request,
                                            jakarta.servlet.http.HttpServletResponse response,
                                            jakarta.servlet.FilterChain filterChain)
                    throws jakarta.servlet.ServletException, java.io.IOException {
                if ("POST".equalsIgnoreCase(request.getMethod())
                        && "/login".equals(request.getServletPath())
                        && rateLimiter.isBlocked(request.getRemoteAddr())) {
                    response.setStatus(429);
                    response.setContentType("text/plain;charset=UTF-8");
                    response.getWriter().write("Слишком много неудачных попыток входа, повторите через минуту");
                    return;
                }
                filterChain.doFilter(request, response);
            }
        };

        http.csrf(c -> c
                        .csrfTokenRepository(csrfRepo)
                        .csrfTokenRequestHandler(csrfHandler)
                        .ignoringRequestMatchers(ApiTokenAuthFilter::hasApiTokenHeader))
                .addFilterBefore(loginRateLimitFilter, UsernamePasswordAuthenticationFilter.class)
                .addFilterBefore(new ApiTokenAuthFilter(tokens, false, rateLimiter, audit), UsernamePasswordAuthenticationFilter.class)
                .authorizeHttpRequests(a -> a
                        .requestMatchers("/login", "/css/**", "/js/**", "/webjars/**", "/favicon.ico",
                                "/app/**",
                                "/api/v1/auth/me", "/api/v1/auth/csrf", "/api/v1/auth/login", "/api/v1/auth/logout",
                                "/api/v1/tls/root-ca.crt",
                                "/actuator/health", "/actuator/health/**").permitAll()
                        .requestMatchers(org.springframework.http.HttpMethod.POST,
                                "/api/v1/auth/password", "/users/me/password", "/logout").authenticated()
                        .requestMatchers(org.springframework.http.HttpMethod.GET,
                                "/api/v1/tls/status", "/api/v1/tls/server.crt",
                                "/settings/report-charts/preview.png",
                                "/api/v1/settings/report-charts",
                                "/api/v1/settings/report-charts/preview.png").authenticated()
                        .requestMatchers("/distributions/**", "/ssh-credentials/**", "/users/**", "/settings/**",
                                "/audit/**", "/schedule/guards/**", "/tuning/**",
                                "/api/v1/distributions/**", "/api/v1/ssh-credentials/**", "/api/v1/users/**",
                                "/api/v1/settings/**", "/api/v1/audit/**", "/api/v1/schedule/guards/**",
                                "/api/v1/tuning/**", "/api/v1/git-backup/**",
                                "/api/v1/tls/regenerate", "/api/v1/tls/custom-ca", "/api/v1/tls/custom-server", "/api/v1/tls/reset-auto").hasRole("ADMIN")
                        .requestMatchers("/api/v1/sandbox/**", "/scripts/sandbox/**").hasAnyRole("ADMIN", "USER")
                        .requestMatchers("/secrets/**", "/api/v1/secrets/**", "/deployments/**", "/api/v1/deployments/**").hasAnyRole("ADMIN", "USER")
                        .requestMatchers(org.springframework.http.HttpMethod.POST, "/**").hasAnyRole("ADMIN", "USER")
                        .requestMatchers(org.springframework.http.HttpMethod.PUT, "/**").hasAnyRole("ADMIN", "USER")
                        .requestMatchers(org.springframework.http.HttpMethod.PATCH, "/**").hasAnyRole("ADMIN", "USER")
                        .requestMatchers(org.springframework.http.HttpMethod.DELETE, "/**").hasAnyRole("ADMIN", "USER")
                        .anyRequest().authenticated())
                .formLogin(f -> f.loginPage("/login")
                        .successHandler((req, res, auth) -> {
                            rateLimiter.clear(req.getRemoteAddr());
                            res.sendRedirect(req.getContextPath() + "/");
                        })
                        .failureHandler((req, res, ex) -> {
                            String ip = req.getRemoteAddr();
                            boolean blocked = rateLimiter.recordFailure(ip);
                            String username = req.getParameter("username");
                            if (username != null && username.length() > 120) {
                                username = username.substring(0, 120);
                            }
                            audit.record("auth.login.failed", "auth", null, java.util.Map.of(
                                    "username", username != null ? username : "",
                                    "ip", ip != null ? ip : "unknown"
                            ));
                            if (blocked) {
                                res.setStatus(429);
                                res.setContentType("text/plain;charset=UTF-8");
                                res.getWriter().write("Слишком много неудачных попыток входа, повторите через минуту");
                            } else {
                                res.sendRedirect(req.getContextPath() + "/login?error");
                            }
                        })
                        .permitAll())
                .logout(l -> l.logoutSuccessUrl("/login?logout"))
                .exceptionHandling(eh -> eh
                        .authenticationEntryPoint((req, res, ex) -> {
                            if (expectsJson(req)) {
                                res.setStatus(401);
                                res.setContentType("application/json;charset=UTF-8");
                                res.getWriter().write("{\"ok\":false,\"error\":\"Требуется вход в систему\"}");
                            } else {
                                new org.springframework.security.web.authentication.LoginUrlAuthenticationEntryPoint("/login")
                                        .commence(req, res, ex);
                            }
                        })
                        .accessDeniedHandler((req, res, ex) -> {
                            if (expectsJson(req)) {
                                res.setStatus(403);
                                res.setContentType("application/json;charset=UTF-8");
                                if (ex instanceof org.springframework.security.web.csrf.CsrfException) {
                                    res.getWriter().write("{\"ok\":false,\"csrf\":true,\"code\":\"CSRF_INVALID\",\"error\":\"Токен безопасности обновился, повторите действие\"}");
                                } else {
                                    res.getWriter().write("{\"ok\":false,\"csrf\":false,\"error\":\"Недостаточно прав\"}");
                                }
                            } else {
                                new org.springframework.security.web.access.AccessDeniedHandlerImpl()
                                        .handle(req, res, ex);
                            }
                        }))
                .sessionManagement(s -> s.maximumSessions(-1).sessionRegistry(sessionRegistry))
                // CSRF включён; htmx и React SPA передают токен заголовком X-CSRF-TOKEN.
                // HSTS отключён (max-age=0), чтобы браузер после входа на :8443 не блокировал параллельный HTTP-порт (:8080).
                .headers(h -> h
                        .frameOptions(fo -> fo.sameOrigin())
                        .httpStrictTransportSecurity(hsts -> hsts.maxAgeInSeconds(0)));
        return http.build();
    }

    private static boolean expectsJson(jakarta.servlet.http.HttpServletRequest req) {
        String uri = req.getRequestURI();
        if (uri != null && uri.startsWith("/api/")) {
            return true;
        }
        String accept = req.getHeader("Accept");
        if (accept != null && accept.toLowerCase(java.util.Locale.ROOT).contains("application/json")) {
            return true;
        }
        String xrw = req.getHeader("X-Requested-With");
        return xrw != null && !xrw.isBlank();
    }
}
