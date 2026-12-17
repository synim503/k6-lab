package ru.k6lab.server.mcp;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PreDestroy;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContext;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;
import ru.k6lab.server.mcp.McpSchema.CallContext;
import ru.k6lab.server.user.Role;

import java.io.IOException;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Встроенный MCP-сервер k6-lab.
 * Поддерживает современный транспорт Streamable HTTP (POST/GET/DELETE /mcp)
 * и совместимый транспорт HTTP+SSE (GET /mcp/sse + POST /mcp/messages?sessionId=...).
 */
@RestController
@RequestMapping("/mcp")
public class McpController {

    private static final Logger log = LoggerFactory.getLogger(McpController.class);

    public static final String HEADER_MCP_SESSION = "Mcp-Session-Id";
    /** Таймаут SSE-канала (30 минут; поддерживается периодическим keep-alive комментарием в McpProtocolService). */
    private static final long SSE_TIMEOUT_MS = 30 * 60_000L;

    private final McpProtocolService protocol;
    private final McpToolService tools;
    private final ObjectMapper mapper;
    private final ExecutorService sseDispatchPool;

    public McpController(McpProtocolService protocol, McpToolService tools, ObjectMapper mapper) {
        this.protocol = protocol;
        this.tools = tools;
        this.mapper = mapper;
        AtomicInteger threadNo = new AtomicInteger(1);
        this.sseDispatchPool = new ThreadPoolExecutor(
                2, 16, 60L, TimeUnit.SECONDS,
                new ArrayBlockingQueue<>(256),
                r -> {
                    Thread t = new Thread(r, "mcp-sse-dispatch-" + threadNo.getAndIncrement());
                    t.setDaemon(true);
                    return t;
                },
                new ThreadPoolExecutor.AbortPolicy()
        );
    }

    @PreDestroy
    public void shutdown() {
        sseDispatchPool.shutdownNow();
    }

    public static CallContext contextFrom(Authentication auth) {
        if (auth == null || !auth.isAuthenticated()) {
            throw new AccessDeniedException("Требуется аутентификация");
        }
        Role role = Role.VIEWER;
        if (auth.getAuthorities() != null) {
            for (var a : auth.getAuthorities()) {
                String g = a.getAuthority();
                if ("ROLE_ADMIN".equals(g)) {
                    role = Role.ADMIN;
                    break;
                }
                if ("ROLE_USER".equals(g)) {
                    role = Role.USER;
                }
            }
        }
        return new CallContext(auth.getName(), role);
    }

    // ==================== Streamable HTTP Transport (/mcp) ====================

    @PostMapping(consumes = MediaType.ALL_VALUE)
    public ResponseEntity<Object> handleStreamablePost(
            @RequestBody(required = false) String rawBody,
            @RequestHeader(value = HEADER_MCP_SESSION, required = false) String sessionId,
            Authentication auth
    ) {
        CallContext ctx = contextFrom(auth);
        if (rawBody == null || rawBody.isBlank()) {
            return ResponseEntity.badRequest()
                    .contentType(MediaType.APPLICATION_JSON)
                    .body(McpProtocolService.jsonRpcError(null, -32700, "Пустое тело запроса"));
        }
        JsonNode parsed;
        try {
            parsed = mapper.readTree(rawBody);
        } catch (JsonProcessingException e) {
            return ResponseEntity.badRequest()
                    .contentType(MediaType.APPLICATION_JSON)
                    .body(McpProtocolService.jsonRpcError(null, -32700, "Невалидный JSON: " + e.getOriginalMessage()));
        }

        Object rpcId = McpProtocolService.extractRpcId(parsed);
        if (sessionId != null && !sessionId.isBlank() && !isInitializeRequest(parsed)) {
            var optSession = protocol.getSession(sessionId);
            if (optSession.isEmpty()) {
                return ResponseEntity.status(HttpStatus.NOT_FOUND)
                        .contentType(MediaType.APPLICATION_JSON)
                        .body(McpProtocolService.jsonRpcError(rpcId, -32001, "Сессия MCP не найдена или истекла: " + sessionId.strip()));
            }
        }

        McpProtocolService.DispatchResult result;
        try {
            result = protocol.dispatch(parsed, sessionId, ctx);
        } catch (AccessDeniedException e) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN)
                    .contentType(MediaType.APPLICATION_JSON)
                    .body(McpProtocolService.jsonRpcError(rpcId, -32001, e.getMessage()));
        } catch (Exception e) {
            log.error("Ошибка обработки MCP POST запроса", e);
            return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR)
                    .contentType(MediaType.APPLICATION_JSON)
                    .body(McpProtocolService.jsonRpcError(rpcId, -32603, "Внутренняя ошибка MCP-сервера"));
        }
        HttpHeaders headers = new HttpHeaders();
        String outSession = result.assignedSessionId() != null ? result.assignedSessionId() : sessionId;
        if (outSession != null && !outSession.isBlank()) {
            headers.set(HEADER_MCP_SESSION, outSession.strip());
        }

        if (result.notificationOnly()) {
            return new ResponseEntity<>(null, headers, HttpStatus.ACCEPTED);
        }
        headers.setContentType(MediaType.APPLICATION_JSON);
        return new ResponseEntity<>(result.responsePayload(), headers, HttpStatus.OK);
    }

    @GetMapping
    public Object handleStreamableGet(
            @RequestHeader(value = HttpHeaders.ACCEPT, required = false) String accept,
            @RequestHeader(value = HEADER_MCP_SESSION, required = false) String sessionId,
            HttpServletResponse response,
            Authentication auth
    ) throws IOException {
        CallContext ctx = contextFrom(auth);
        String acc = accept != null ? accept.toLowerCase(Locale.ROOT) : "";
        if (acc.contains("text/event-stream")) {
            SseEmitter emitter = new SseEmitter(SSE_TIMEOUT_MS);
            McpProtocolService.McpSession session;
            try {
                session = protocol.openOrAttachSseSession(sessionId, ctx.username(), emitter);
            } catch (AccessDeniedException e) {
                return ResponseEntity.status(HttpStatus.FORBIDDEN)
                        .contentType(MediaType.APPLICATION_JSON)
                        .body(Map.of("ok", false, "error", e.getMessage()));
            }
            response.setHeader(HEADER_MCP_SESSION, session.id());
            try {
                synchronized (emitter) {
                    emitter.send(SseEmitter.event().comment("k6-lab mcp stream connected"));
                }
            } catch (IOException e) {
                protocol.dropSession(session.id());
                throw e;
            }
            return emitter;
        }

        Map<String, Object> meta = new LinkedHashMap<>();
        meta.put("ok", true);
        meta.put("name", "k6-lab");
        meta.put("version", protocol.serverVersion());
        meta.put("protocol", "Model Context Protocol (MCP)");
        meta.put("protocolVersion", McpProtocolService.DEFAULT_PROTOCOL_VERSION);
        meta.put("transports", List.of("streamable-http (/mcp)", "http-sse (/mcp/sse)"));
        meta.put("authenticatedUser", ctx.username());
        meta.put("effectiveRole", ctx.role().name());
        meta.put("availableToolsCount", tools.toolsForRole(ctx.role()).size());
        return ResponseEntity.ok(meta);
    }

    @DeleteMapping
    public ResponseEntity<Void> handleStreamableDelete(
            @RequestHeader(value = HEADER_MCP_SESSION, required = false) String sessionId,
            Authentication auth
    ) {
        CallContext ctx = contextFrom(auth);
        if (sessionId == null || sessionId.isBlank()) {
            return ResponseEntity.notFound().build();
        }
        var opt = protocol.getSession(sessionId);
        if (opt.isEmpty()) {
            return ResponseEntity.notFound().build();
        }
        if (!opt.get().username().equals(ctx.username())) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN).build();
        }
        protocol.closeSession(sessionId, ctx.username());
        return ResponseEntity.noContent().build();
    }

    // ==================== Legacy HTTP + SSE Transport (/mcp/sse & /mcp/messages) ====================

    @GetMapping(value = "/sse", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public SseEmitter handleSseConnect(HttpServletRequest req, Authentication auth) throws IOException {
        CallContext ctx = contextFrom(auth);
        SseEmitter emitter = new SseEmitter(SSE_TIMEOUT_MS);
        McpProtocolService.McpSession session = protocol.openSseSession(ctx.username(), emitter);
        String ctxPath = req.getContextPath() != null ? req.getContextPath() : "";
        String messagesEndpoint = ctxPath + "/mcp/messages?sessionId=" + session.id();
        try {
            synchronized (emitter) {
                emitter.send(SseEmitter.event().name("endpoint").data(messagesEndpoint));
            }
        } catch (IOException e) {
            protocol.dropSession(session.id());
            throw e;
        }
        return emitter;
    }

    @PostMapping(value = "/messages", consumes = MediaType.ALL_VALUE)
    public ResponseEntity<Object> handleSseMessage(
            @RequestParam("sessionId") String sessionId,
            @RequestBody(required = false) String rawBody,
            Authentication auth
    ) {
        CallContext ctx = contextFrom(auth);
        var optSession = protocol.getSession(sessionId);
        if (optSession.isEmpty() || optSession.get().emitter() == null) {
            return ResponseEntity.status(HttpStatus.NOT_FOUND)
                    .contentType(MediaType.APPLICATION_JSON)
                    .body(Map.of("ok", false, "error", "SSE-сессия MCP не найдена или закрыта: " + sessionId));
        }
        McpProtocolService.McpSession session = optSession.get();
        if (!session.username().equals(ctx.username())) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN)
                    .contentType(MediaType.APPLICATION_JSON)
                    .body(Map.of("ok", false, "error", "Сессия принадлежит другому пользователю"));
        }

        if (rawBody == null || rawBody.isBlank()) {
            return ResponseEntity.badRequest()
                    .contentType(MediaType.APPLICATION_JSON)
                    .body(McpProtocolService.jsonRpcError(null, -32700, "Пустое тело запроса"));
        }
        JsonNode parsed;
        try {
            parsed = mapper.readTree(rawBody);
        } catch (JsonProcessingException e) {
            return ResponseEntity.badRequest()
                    .contentType(MediaType.APPLICATION_JSON)
                    .body(McpProtocolService.jsonRpcError(null, -32700, "Невалидный JSON: " + e.getOriginalMessage()));
        }
        if (!isValidJsonRpcEnvelope(parsed)) {
            return ResponseEntity.badRequest()
                    .contentType(MediaType.APPLICATION_JSON)
                    .body(McpProtocolService.jsonRpcError(null, -32600, "Некорректный конверт JSON-RPC"));
        }

        session.touch();
        Object rpcId = McpProtocolService.extractRpcId(parsed);
        boolean expectsReply = McpProtocolService.hasRpcReplyTarget(parsed);
        Authentication reqAuth = SecurityContextHolder.getContext().getAuthentication();
        final Authentication workerAuth = reqAuth != null ? reqAuth : auth;
        try {
            sseDispatchPool.execute(() -> {
                SecurityContext secCtx = SecurityContextHolder.createEmptyContext();
                secCtx.setAuthentication(workerAuth);
                SecurityContextHolder.setContext(secCtx);
                SseEmitter emitter = session.emitter();
                try {
                    McpProtocolService.DispatchResult result = protocol.dispatch(parsed, session.id(), ctx);
                    emitter = session.emitter();
                    if (!result.notificationOnly() && result.responsePayload() != null && emitter != null) {
                        protocol.sendOverSse(emitter, result.responsePayload());
                    }
                } catch (AccessDeniedException adEx) {
                    log.warn("Отказ в доступе при обработке MCP SSE-сообщения (sessionId={}): {}", session.id(), adEx.getMessage());
                    sendSseErrorSafely(session, emitter, expectsReply, rpcId, -32001,
                            adEx.getMessage() != null ? adEx.getMessage() : "Недостаточно прав");
                } catch (IOException ioEx) {
                    log.warn("Ошибка отправки ответа в SSE-сессию MCP {} ({}): закрываем сессию",
                            session.id(), ioEx.toString());
                    protocol.dropSession(session.id());
                } catch (Throwable ex) {
                    log.error("Ошибка асинхронной обработки MCP SSE-сообщения (sessionId={})", session.id(), ex);
                    sendSseErrorSafely(session, emitter, expectsReply, rpcId, -32603, "Внутренняя ошибка MCP-сервера");
                } finally {
                    SecurityContextHolder.clearContext();
                }
            });
        } catch (RejectedExecutionException rex) {
            log.warn("Пул обработки MCP SSE-сообщений переполнен (sessionId={})", session.id());
            return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE)
                    .contentType(MediaType.APPLICATION_JSON)
                    .body(McpProtocolService.jsonRpcError(rpcId, -32000, "Сервер MCP перегружен, повторите запрос позже"));
        }
        return ResponseEntity.accepted().build();
    }

    private void sendSseErrorSafely(McpProtocolService.McpSession session,
                                    SseEmitter emitter,
                                    boolean expectsReply,
                                    Object rpcId,
                                    int code,
                                    String message) {
        if (!expectsReply) {
            return;
        }
        SseEmitter eff = emitter != null ? emitter : session.emitter();
        if (eff == null) {
            return;
        }
        try {
            protocol.sendOverSse(eff, McpProtocolService.jsonRpcError(rpcId, code, message));
        } catch (IOException | RuntimeException sendEx) {
            protocol.dropSession(session.id());
        }
    }

    private static boolean isInitializeRequest(JsonNode node) {
        if (node == null) {
            return false;
        }
        if (node.isObject()) {
            return "initialize".equals(node.path("method").asText(""));
        }
        if (node.isArray()) {
            for (JsonNode item : node) {
                if (item != null && item.isObject() && "initialize".equals(item.path("method").asText(""))) {
                    return true;
                }
            }
        }
        return false;
    }

    private static boolean isValidJsonRpcEnvelope(JsonNode node) {
        if (node == null || node.isNull()) {
            return false;
        }
        if (node.isObject()) {
            return node.hasNonNull("method") && !node.get("method").asText("").isBlank();
        }
        if (node.isArray() && !node.isEmpty()) {
            for (JsonNode item : node) {
                if (item == null || !item.isObject() || !item.hasNonNull("method") || item.get("method").asText("").isBlank()) {
                    return false;
                }
            }
            return true;
        }
        return false;
    }
}
