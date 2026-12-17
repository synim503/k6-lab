package ru.k6lab.server.mcp;

import com.fasterxml.jackson.databind.JsonNode;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import ru.k6lab.server.mcp.McpSchema.CallContext;
import ru.k6lab.server.mcp.McpSchema.PromptSpec;
import ru.k6lab.server.tls.TlsApiController;
import ru.k6lab.server.tls.TlsCertificateService;
import ru.k6lab.server.user.Role;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * REST API управления встроенным MCP-сервером и персональными API-токенами для React SPA (/app/mcp).
 */
@RestController
@RequestMapping("/api/v1/mcp")
public class McpManagementApiController {

    private final ApiTokenService tokens;
    private final McpToolService tools;
    private final McpProtocolService protocol;
    private final TlsCertificateService tls;

    public McpManagementApiController(ApiTokenService tokens,
                                      McpToolService tools,
                                      McpProtocolService protocol,
                                      TlsCertificateService tls) {
        this.tokens = tokens;
        this.tools = tools;
        this.protocol = protocol;
        this.tls = tls;
    }

    public record CreateTokenPayload(String name, String maxRole, Integer expiresInDays) {
    }

    public record PlaygroundPayload(String tool, JsonNode arguments) {
    }

    @GetMapping("/info")
    public Map<String, Object> info(@RequestParam(defaultValue = "false") boolean allTokens,
                                    HttpServletRequest req,
                                    Authentication auth) {
        CallContext ctx = McpController.contextFrom(auth);
        boolean isAdmin = ctx.role() == Role.ADMIN;

        List<String> allowedRoles = new ArrayList<>();
        allowedRoles.add(Role.VIEWER.name());
        if (ApiTokenService.roleRank(ctx.role()) >= ApiTokenService.roleRank(Role.USER)) {
            allowedRoles.add(Role.USER.name());
        }
        if (isAdmin) {
            allowedRoles.add(Role.ADMIN.name());
        }

        String origin = buildOrigin(req);
        Map<String, Object> tlsInfo = tls.statusDto(TlsApiController.effectiveHostHeader(req), isAdmin);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("serverName", "k6-lab");
        out.put("version", protocol.serverVersion());
        out.put("protocolVersion", McpProtocolService.DEFAULT_PROTOCOL_VERSION);
        out.put("streamableHttpUrl", origin + "/mcp");
        out.put("sseUrl", origin + "/mcp/sse");
        out.put("httpsEnabled", tlsInfo.get("enabled"));
        out.put("httpsActive", tlsInfo.get("active"));
        out.put("httpsPort", tlsInfo.get("httpsPort"));
        out.put("httpsStreamableUrl", tlsInfo.get("httpsMcpUrl"));
        out.put("httpsSseUrl", tlsInfo.get("httpsMcpSseUrl"));
        out.put("httpsAppUrl", tlsInfo.get("httpsAppUrl"));
        out.put("rootCaDownloadUrl", tlsInfo.get("rootCaDownloadUrl"));
        out.put("tlsDnsSans", tlsInfo.get("dnsSans"));
        out.put("tlsIpSans", tlsInfo.get("ipSans"));
        boolean apiTokenAuth = ApiTokenAuthFilter.isApiTokenAuth(auth) || ApiTokenAuthFilter.hasApiTokenHeader(req);
        out.put("username", ctx.username());
        out.put("userRole", ctx.role().name());
        out.put("allowedTokenRoles", allowedRoles);
        out.put("tokens", tokens.list(ctx.username(), allTokens && !apiTokenAuth, isAdmin && !apiTokenAuth).stream()
                .map(McpManagementApiController::toTokenDto)
                .toList());
        out.put("tools", tools.allTools().stream()
                .map(t -> t.toUiDto(ctx.role()))
                .toList());
        out.put("prompts", tools.allPrompts().stream()
                .map(PromptSpec::toMcpDescriptor)
                .toList());
        out.put("resources", tools.listResources());
        out.put("resourceTemplates", tools.listResourceTemplates());
        return out;
    }

    @PostMapping("/tokens")
    public Map<String, Object> createToken(@RequestBody CreateTokenPayload payload,
                                           HttpServletRequest req,
                                           Authentication auth) {
        if (ApiTokenAuthFilter.isApiTokenAuth(auth) || ApiTokenAuthFilter.hasApiTokenHeader(req)) {
            throw new AccessDeniedException("Управление API-токенами доступно только из интерактивной веб-сессии");
        }
        CallContext ctx = McpController.contextFrom(auth);
        Role requestedRole = ctx.role();
        if (payload != null && payload.maxRole() != null && !payload.maxRole().isBlank()) {
            requestedRole = Role.valueOf(payload.maxRole().strip().toUpperCase(Locale.ROOT));
        }
        if (ApiTokenService.roleRank(requestedRole) > ApiTokenService.roleRank(ctx.role())) {
            throw new IllegalArgumentException("Нельзя выпустить токен с правами выше вашей роли (" + ctx.role() + ")");
        }
        ApiTokenService.CreatedToken created = tokens.create(
                ctx.username(),
                payload != null ? payload.name() : null,
                requestedRole,
                payload != null ? payload.expiresInDays() : null,
                ctx.role()
        );
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("token", toTokenDto(created.token()));
        out.put("rawToken", created.rawToken());
        return out;
    }

    @PostMapping("/tokens/{id}/revoke")
    public Map<String, Object> revokeToken(@PathVariable long id,
                                           HttpServletRequest req,
                                           Authentication auth) {
        if (ApiTokenAuthFilter.isApiTokenAuth(auth) || ApiTokenAuthFilter.hasApiTokenHeader(req)) {
            throw new AccessDeniedException("Управление API-токенами доступно только из интерактивной веб-сессии");
        }
        CallContext ctx = McpController.contextFrom(auth);
        boolean revoked = tokens.revoke(id, ctx.username(), ctx.role() == Role.ADMIN);
        return Map.of("ok", revoked, "id", id);
    }

    @PostMapping("/playground")
    public Map<String, Object> playground(@RequestBody PlaygroundPayload payload, Authentication auth) throws Exception {
        CallContext ctx = McpController.contextFrom(auth);
        if (payload == null || payload.tool() == null || payload.tool().isBlank()) {
            throw new IllegalArgumentException("Выберите инструмент MCP для запуска");
        }
        return protocol.executeToolDirect(payload.tool().strip(), payload.arguments(), ctx);
    }

    private static Map<String, Object> toTokenDto(ApiTokenService.TokenInfo t) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", t.id());
        m.put("userId", t.userId());
        m.put("username", t.username());
        m.put("userRole", t.userRole().name());
        m.put("name", t.name());
        m.put("tokenPrefix", t.tokenPrefix());
        m.put("maxRole", t.maxRole().name());
        m.put("effectiveRole", t.effectiveRole().name());
        m.put("expiresAt", t.expiresAt());
        m.put("lastUsedAt", t.lastUsedAt());
        m.put("lastUsedIp", t.lastUsedIp());
        m.put("revokedAt", t.revokedAt());
        m.put("createdAt", t.createdAt());
        m.put("active", t.active());
        return m;
    }

    private static String buildOrigin(HttpServletRequest req) {
        boolean trustedProxy = TlsApiController.isTrustedProxy(req);
        String proto = trustedProxy ? firstHeader(req, "X-Forwarded-Proto", req.getScheme()) : req.getScheme();
        String hostHeader = trustedProxy ? firstHeader(req, "X-Forwarded-Host", req.getHeader("Host")) : req.getHeader("Host");
        String ctxPath = req.getContextPath() != null ? req.getContextPath() : "";
        if (hostHeader != null && !hostHeader.isBlank()) {
            return proto + "://" + hostHeader.strip() + ctxPath;
        }
        int port = req.getServerPort();
        boolean stdPort = ("http".equalsIgnoreCase(proto) && port == 80) || ("https".equalsIgnoreCase(proto) && port == 443);
        return proto + "://" + req.getServerName() + (stdPort ? "" : ":" + port) + ctxPath;
    }

    private static String firstHeader(HttpServletRequest req, String name, String fallback) {
        String v = req.getHeader(name);
        if (v == null || v.isBlank()) return fallback;
        int comma = v.indexOf(',');
        return (comma > 0 ? v.substring(0, comma) : v).strip();
    }
}
