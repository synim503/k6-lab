package ru.k6lab.server.mcp;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.boot.info.BuildProperties;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.stereotype.Service;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;
import ru.k6lab.server.mcp.McpSchema.CallContext;
import ru.k6lab.server.mcp.McpSchema.PromptSpec;
import ru.k6lab.server.mcp.McpSchema.ToolSpec;

import java.io.IOException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Диспетчер JSON-RPC 2.0 протокола MCP (Model Context Protocol).
 * Поддерживает версии протокола 2025-06-18, 2025-03-26 (Streamable HTTP) и 2024-11-05 (HTTP+SSE).
 */
@Service
public class McpProtocolService {

    private static final Logger log = LoggerFactory.getLogger(McpProtocolService.class);

    public static final String DEFAULT_PROTOCOL_VERSION = "2025-03-26";
    private static final Set<String> SUPPORTED_VERSIONS = Set.of("2025-06-18", "2025-03-26", "2024-11-05");
    private static final long SESSION_TTL_MS = 6 * 3600_000L;
    private static final int MAX_SESSIONS = 1024;

    public static final class McpSession {
        private final String id;
        private final String username;
        private final long createdAtMs;
        private volatile long lastTouchedMs;
        private volatile SseEmitter emitter;

        public McpSession(String id, String username, long createdAtMs, SseEmitter emitter) {
            this.id = id;
            this.username = username;
            this.createdAtMs = createdAtMs;
            this.lastTouchedMs = createdAtMs;
            this.emitter = emitter;
        }

        public String id() {
            return id;
        }

        public String username() {
            return username;
        }

        public long createdAtMs() {
            return createdAtMs;
        }

        public long lastTouchedMs() {
            return lastTouchedMs;
        }

        public SseEmitter emitter() {
            return emitter;
        }

        public void touch() {
            this.lastTouchedMs = System.currentTimeMillis();
        }

        void setEmitter(SseEmitter emitter) {
            this.emitter = emitter;
            touch();
        }
    }

    public record DispatchResult(Object responsePayload, String assignedSessionId, boolean notificationOnly) {
    }

    private final McpToolService toolService;
    private final ObjectMapper compactMapper;
    private final String serverVersion;
    private final ConcurrentHashMap<String, McpSession> sessions = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, Future<?>> inFlightKeepAlives = new ConcurrentHashMap<>();
    private final ExecutorService keepAlivePool;

    public McpProtocolService(McpToolService toolService,
                              ObjectMapper springMapper,
                              ObjectProvider<BuildProperties> buildProps) {
        this.toolService = toolService;
        this.compactMapper = springMapper.copy().disable(SerializationFeature.WRITE_DATES_AS_TIMESTAMPS);
        BuildProperties bp = buildProps.getIfAvailable();
        this.serverVersion = bp != null && bp.getVersion() != null ? bp.getVersion() : "0.1.112";
        AtomicInteger threadNo = new AtomicInteger(1);
        this.keepAlivePool = new ThreadPoolExecutor(
                1, 4, 60L, TimeUnit.SECONDS,
                new ArrayBlockingQueue<>(256),
                r -> {
                    Thread t = new Thread(r, "mcp-sse-ka-" + threadNo.getAndIncrement());
                    t.setDaemon(true);
                    return t;
                },
                new ThreadPoolExecutor.AbortPolicy()
        );
    }

    @PreDestroy
    public void shutdown() {
        keepAlivePool.shutdownNow();
    }

    public String serverVersion() {
        return serverVersion;
    }

    public McpSession openSseSession(String username, SseEmitter emitter) {
        return openOrAttachSseSession(null, username, emitter);
    }

    public McpSession openOrAttachSseSession(String requestedSessionId, String username, SseEmitter emitter) {
        String sessionId = (requestedSessionId != null && !requestedSessionId.isBlank())
                ? requestedSessionId.strip()
                : UUID.randomUUID().toString();
        if (!sessions.containsKey(sessionId)) {
            ensureSessionCapacity();
        }
        final SseEmitter[] previousEmitter = new SseEmitter[1];
        McpSession session = sessions.compute(sessionId, (sid, existing) -> {
            if (existing != null) {
                if (!existing.username().equals(username)) {
                    throw new AccessDeniedException("Сессия принадлежит другому пользователю");
                }
                previousEmitter[0] = existing.emitter();
                existing.setEmitter(emitter);
                return existing;
            }
            return new McpSession(sid, username, System.currentTimeMillis(), emitter);
        });
        if (previousEmitter[0] != null && previousEmitter[0] != emitter) {
            completeEmitterQuietly(previousEmitter[0]);
        }
        Runnable cleanup = () -> {
            sessions.computeIfPresent(sessionId, (sid, cur) -> cur.emitter() == emitter ? null : cur);
            inFlightKeepAlives.remove(sessionId);
        };
        emitter.onCompletion(cleanup);
        emitter.onTimeout(cleanup);
        emitter.onError(e -> cleanup.run());
        return session;
    }

    public Optional<McpSession> getSession(String sessionId) {
        if (sessionId == null || sessionId.isBlank()) return Optional.empty();
        return Optional.ofNullable(sessions.get(sessionId.strip()));
    }

    public void dropSession(String sessionId) {
        if (sessionId == null || sessionId.isBlank()) return;
        String sid = sessionId.strip();
        McpSession removed = sessions.remove(sid);
        Future<?> ka = inFlightKeepAlives.remove(sid);
        if (ka != null && !ka.isDone()) {
            ka.cancel(true);
        }
        if (removed != null && removed.emitter() != null) {
            completeEmitterQuietly(removed.emitter());
        }
    }

    public void dropSessionsForUser(String username) {
        if (username == null || username.isBlank()) {
            return;
        }
        List<String> toDrop = new ArrayList<>();
        for (var e : sessions.entrySet()) {
            if (username.equals(e.getValue().username())) {
                toDrop.add(e.getKey());
            }
        }
        for (String sid : toDrop) {
            dropSession(sid);
        }
    }

    private static void completeEmitterQuietly(SseEmitter emitter) {
        if (emitter == null) {
            return;
        }
        try {
            synchronized (emitter) {
                emitter.complete();
            }
        } catch (RuntimeException ignored) {
        }
    }

    private void ensureSessionCapacity() {
        if (sessions.size() < MAX_SESSIONS) {
            return;
        }
        purgeExpiredSessions();
        while (sessions.size() >= MAX_SESSIONS) {
            String oldestId = null;
            long oldestTouch = Long.MAX_VALUE;
            for (var e : sessions.entrySet()) {
                long t = e.getValue().lastTouchedMs();
                if (t < oldestTouch) {
                    oldestTouch = t;
                    oldestId = e.getKey();
                }
            }
            if (oldestId == null) {
                break;
            }
            dropSession(oldestId);
        }
    }

    public boolean closeSession(String sessionId, String callerUsername) {
        if (sessionId == null || sessionId.isBlank()) return false;
        McpSession s = sessions.get(sessionId.strip());
        if (s == null || !s.username().equals(callerUsername)) {
            return false;
        }
        dropSession(s.id());
        return true;
    }

    public DispatchResult dispatch(JsonNode payload, String incomingSessionId, CallContext ctx) {
        if (incomingSessionId != null && !incomingSessionId.isBlank()) {
            McpSession existing = sessions.get(incomingSessionId.strip());
            if (existing != null) {
                if (!existing.username().equals(ctx.username())) {
                    throw new AccessDeniedException("Сессия принадлежит другому пользователю");
                }
                existing.touch();
            }
        }
        if (payload == null || payload.isNull()) {
            return new DispatchResult(jsonRpcError(null, -32700, "Пустое тело JSON-RPC запроса"), null, false);
        }

        if (payload.isArray()) {
            if (payload.isEmpty()) {
                return new DispatchResult(jsonRpcError(null, -32600, "Пустой пакет JSON-RPC"), null, false);
            }
            List<Map<String, Object>> responses = new ArrayList<>();
            String assignedSession = null;
            for (JsonNode item : payload) {
                SingleResult sr = handleSingle(item, incomingSessionId, ctx);
                if (sr.assignedSessionId() != null) {
                    assignedSession = sr.assignedSessionId();
                }
                if (sr.response() != null) {
                    responses.add(sr.response());
                }
            }
            if (responses.isEmpty()) {
                return new DispatchResult(null, assignedSession, true);
            }
            return new DispatchResult(responses, assignedSession, false);
        }

        if (!payload.isObject()) {
            return new DispatchResult(jsonRpcError(null, -32600, "Ожидался JSON-RPC объект или массив"), null, false);
        }

        SingleResult sr = handleSingle(payload, incomingSessionId, ctx);
        if (sr.response() == null) {
            return new DispatchResult(null, sr.assignedSessionId(), true);
        }
        return new DispatchResult(sr.response(), sr.assignedSessionId(), false);
    }

    private record SingleResult(Map<String, Object> response, String assignedSessionId) {
    }

    private SingleResult handleSingle(JsonNode req, String incomingSessionId, CallContext ctx) {
        if (req == null || !req.isObject()) {
            return new SingleResult(jsonRpcError(null, -32600, "Некорректный элемент JSON-RPC"), null);
        }
        boolean hasIdField = req.has("id");
        Object id = hasIdField ? extractId(req.get("id")) : null;
        String method = req.hasNonNull("method") ? req.get("method").asText("").strip() : "";
        JsonNode params = req.has("params") && !req.get("params").isNull() ? req.get("params") : compactMapper.createObjectNode();

        if (method.isEmpty()) {
            return hasIdField
                    ? new SingleResult(jsonRpcError(id, -32600, "Поле method обязательно"), null)
                    : new SingleResult(null, null);
        }

        // Уведомления клиента (отсутствует ключ "id" либо method начинается с "notifications/") не требуют ответа;
        // при этом "id": null в JSON-RPC 2.0 является валидным идентификатором запроса.
        if (!hasIdField || method.startsWith("notifications/")) {
            return new SingleResult(null, null);
        }

        try {
            return switch (method) {
                case "initialize" -> handleInitialize(id, params, incomingSessionId, ctx);
                case "ping" -> new SingleResult(jsonRpcResult(id, Map.of()), null);
                case "tools/list" -> handleToolsList(id, ctx);
                case "tools/call" -> new SingleResult(handleToolsCall(id, params, ctx), null);
                case "resources/list" -> new SingleResult(jsonRpcResult(id, Map.of("resources", toolService.listResources())), null);
                case "resources/templates/list" -> new SingleResult(
                        jsonRpcResult(id, Map.of("resourceTemplates", toolService.listResourceTemplates())), null);
                case "resources/read" -> new SingleResult(handleResourcesRead(id, params, ctx), null);
                case "prompts/list" -> new SingleResult(jsonRpcResult(id, Map.of(
                        "prompts", toolService.allPrompts().stream().map(PromptSpec::toMcpDescriptor).toList()
                )), null);
                case "prompts/get" -> new SingleResult(handlePromptsGet(id, params), null);
                default -> new SingleResult(jsonRpcError(id, -32601, "Метод MCP не поддерживается: " + method), null);
            };
        } catch (AccessDeniedException e) {
            throw e;
        } catch (IllegalArgumentException e) {
            return new SingleResult(jsonRpcError(id, -32602, e.getMessage() != null ? e.getMessage() : "Некорректные параметры"), null);
        } catch (Exception e) {
            log.warn("Ошибка обработки MCP-метода {}: {}", method, e.toString());
            return new SingleResult(jsonRpcError(id, -32603, e.getMessage() != null ? e.getMessage() : "Внутренняя ошибка сервера"), null);
        }
    }

    private SingleResult handleInitialize(Object id, JsonNode params, String incomingSessionId, CallContext ctx) {
        String requestedVer = params.hasNonNull("protocolVersion") ? params.get("protocolVersion").asText("").strip() : "";
        String negotiated = SUPPORTED_VERSIONS.contains(requestedVer) ? requestedVer : DEFAULT_PROTOCOL_VERSION;

        String sessionId = incomingSessionId != null && !incomingSessionId.isBlank()
                ? incomingSessionId.strip()
                : UUID.randomUUID().toString();
        if (!sessions.containsKey(sessionId)) {
            ensureSessionCapacity();
        }
        sessions.compute(sessionId, (sid, existing) -> {
            if (existing != null) {
                if (!existing.username().equals(ctx.username())) {
                    throw new AccessDeniedException("Сессия принадлежит другому пользователю");
                }
                existing.touch();
                return existing;
            }
            return new McpSession(sid, ctx.username(), System.currentTimeMillis(), null);
        });

        Map<String, Object> capabilities = new LinkedHashMap<>();
        capabilities.put("tools", Map.of("listChanged", false));
        capabilities.put("resources", Map.of("subscribe", false, "listChanged", false));
        capabilities.put("prompts", Map.of("listChanged", false));

        Map<String, Object> serverInfo = new LinkedHashMap<>();
        serverInfo.put("name", "k6-lab");
        serverInfo.put("version", serverVersion);

        String instructions = "Встроенный MCP-сервер платформы нагрузочного тестирования k6-lab (пользователь: " + ctx.username()
                + ", роль: " + ctx.role() + "). "
                + "Используйте k6lab_overview для общей сводки стенда, k6lab_list_scripts / k6lab_get_script для чтения скриптов, "
                + "k6lab_run_sandbox для быстрой отладки k6-кода, k6lab_get_run_results / k6lab_export_run_report / k6lab_get_run_report_markdown / k6lab_compare_runs "
                + "для анализа ступеней, выбора диапазона и выгрузки отчётов (DOCX/PDF/HTML/MD/JSON), и k6lab_query_prometheus для прямых PromQL-запросов к источникам метрик.";

        Map<String, Object> result = new LinkedHashMap<>();
        result.put("protocolVersion", negotiated);
        result.put("capabilities", capabilities);
        result.put("serverInfo", serverInfo);
        result.put("instructions", instructions);

        return new SingleResult(jsonRpcResult(id, result), sessionId);
    }

    private SingleResult handleToolsList(Object id, CallContext ctx) {
        List<Map<String, Object>> list = toolService.toolsForRole(ctx.role()).stream()
                .map(ToolSpec::toMcpDescriptor)
                .toList();
        return new SingleResult(jsonRpcResult(id, Map.of("tools", list)), null);
    }

    private Map<String, Object> handleToolsCall(Object id, JsonNode params, CallContext ctx) {
        String toolName = params.hasNonNull("name") ? params.get("name").asText("").strip() : "";
        if (toolName.isEmpty()) {
            return jsonRpcError(id, -32602, "Не указано имя инструмента (params.name)");
        }
        Optional<ToolSpec> found = toolService.findTool(toolName);
        if (found.isEmpty()) {
            return jsonRpcError(id, -32602, "Инструмент не найден: " + toolName);
        }
        ToolSpec spec = found.get();
        if (!ctx.canExecute(spec.minRole())) {
            return jsonRpcResult(id, toolCallPayload(
                    "Недостаточно прав для вызова «" + toolName + "»: требуется роль " + spec.minRole() + ", текущая роль токена — " + ctx.role(),
                    null,
                    true
            ));
        }

        JsonNode args = params.has("arguments") && !params.get("arguments").isNull()
                ? params.get("arguments")
                : compactMapper.createObjectNode();

        try {
            Object rawOut = spec.handler().execute(args, ctx);
            if (rawOut instanceof McpSchema.RichToolResult rich) {
                List<Map<String, Object>> contents = new ArrayList<>(1 + (rich.extraContents() == null ? 0 : rich.extraContents().size()));
                contents.add(Map.of("type", "text", "text", rich.textSummary() != null ? rich.textSummary() : ""));
                if (rich.extraContents() != null) {
                    contents.addAll(rich.extraContents());
                }
                Map<String, Object> payload = new LinkedHashMap<>();
                payload.put("content", contents);
                if (rich.structured() != null) {
                    payload.put("structuredContent", rich.structured());
                }
                payload.put("isError", false);
                return jsonRpcResult(id, payload);
            }
            if (rawOut instanceof String textOut) {
                return jsonRpcResult(id, toolCallPayload(textOut, null, false));
            }
            String jsonText = compactMapper.writeValueAsString(rawOut);
            return jsonRpcResult(id, toolCallPayload(jsonText, rawOut, false));
        } catch (IllegalArgumentException | IllegalStateException e) {
            log.warn("Ошибка вызова MCP-инструмента {} (пользователь={}): {}", toolName, ctx.username(), e.getMessage());
            String msg = e.getMessage() != null && !e.getMessage().isBlank() ? e.getMessage() : e.toString();
            return jsonRpcResult(id, toolCallPayload("Ошибка выполнения " + toolName + ": " + msg, null, true));
        } catch (Exception e) {
            log.error("Непредвиденная ошибка выполнения MCP-инструмента {} (пользователь={})", toolName, ctx.username(), e);
            String msg = e.getMessage() != null && !e.getMessage().isBlank() ? e.getMessage() : e.toString();
            return jsonRpcResult(id, toolCallPayload("Ошибка выполнения " + toolName + ": " + msg, null, true));
        }
    }

    public Map<String, Object> executeToolDirect(String toolName, JsonNode args, CallContext ctx) throws Exception {
        ToolSpec spec = toolService.findTool(toolName)
                .orElseThrow(() -> new IllegalArgumentException("Инструмент не найден: " + toolName));
        if (!ctx.canExecute(spec.minRole())) {
            throw new org.springframework.security.access.AccessDeniedException(
                    "Требуется роль " + spec.minRole() + " (ваша роль: " + ctx.role() + ")"
            );
        }
        JsonNode effArgs = args != null && !args.isNull() ? args : compactMapper.createObjectNode();
        long t0 = System.nanoTime();
        Object result = spec.handler().execute(effArgs, ctx);
        long elapsedMs = Math.max(1L, (System.nanoTime() - t0) / 1_000_000L);
        String formatted;
        Object structuredOut;
        if (result instanceof McpSchema.RichToolResult rich) {
            formatted = rich.textSummary() != null ? rich.textSummary() : "";
            structuredOut = rich.structured();
        } else if (result instanceof String s) {
            formatted = s;
            structuredOut = null;
        } else {
            formatted = compactMapper.writerWithDefaultPrettyPrinter().writeValueAsString(result);
            structuredOut = result;
        }

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("isError", false);
        out.put("tool", toolName);
        out.put("elapsedMs", elapsedMs);
        out.put("text", formatted);
        out.put("structured", structuredOut);
        return out;
    }

    private Map<String, Object> handleResourcesRead(Object id, JsonNode params, CallContext ctx) throws Exception {
        String uri = params.hasNonNull("uri") ? params.get("uri").asText("").strip() : "";
        if (uri.isEmpty()) {
            return jsonRpcError(id, -32602, "Укажите params.uri");
        }
        return jsonRpcResult(id, toolService.readResource(uri, ctx));
    }

    private Map<String, Object> handlePromptsGet(Object id, JsonNode params) {
        String name = params.hasNonNull("name") ? params.get("name").asText("").strip() : "";
        PromptSpec spec = toolService.findPrompt(name)
                .orElseThrow(() -> new IllegalArgumentException("Промпт не найден: " + name));
        JsonNode args = params.has("arguments") && !params.get("arguments").isNull()
                ? params.get("arguments")
                : compactMapper.createObjectNode();
        String text = spec.renderer().render(args);

        Map<String, Object> result = new LinkedHashMap<>();
        result.put("description", spec.description());
        result.put("messages", List.of(Map.of(
                "role", "user",
                "content", Map.of("type", "text", "text", text)
        )));
        return jsonRpcResult(id, result);
    }

    public void sendOverSse(SseEmitter emitter, Object payload) throws IOException {
        String json = compactMapper.writeValueAsString(payload);
        synchronized (emitter) {
            emitter.send(SseEmitter.event().name("message").data(json));
        }
    }

    @Scheduled(fixedDelay = 20_000)
    public void keepAliveSseSessions() {
        inFlightKeepAlives.keySet().removeIf(sid -> !sessions.containsKey(sid));
        for (var entry : sessions.entrySet()) {
            String sid = entry.getKey();
            McpSession session = entry.getValue();
            SseEmitter emitter = session.emitter();
            if (emitter == null) {
                continue;
            }
            Future<?> prev = inFlightKeepAlives.get(sid);
            if (prev != null && !prev.isDone()) {
                log.warn("SSE-сессия MCP {} зависла при записи keep-alive — закрываем и удаляем", sid);
                dropSession(sid);
                continue;
            }
            try {
                Future<?> task = keepAlivePool.submit(() -> {
                    try {
                        synchronized (emitter) {
                            emitter.send(SseEmitter.event().comment("ka"));
                        }
                    } catch (IOException | RuntimeException ex) {
                        dropSession(sid);
                    }
                });
                inFlightKeepAlives.put(sid, task);
            } catch (RejectedExecutionException ignored) {
                // пул занят другими keep-alive задачами — проверим зависание на следующем тике
            }
        }
    }

    private static Map<String, Object> toolCallPayload(String text, Object structured, boolean isError) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("content", List.of(Map.of("type", "text", "text", text)));
        if (structured instanceof Map<?, ?>) {
            out.put("structuredContent", structured);
        }
        out.put("isError", isError);
        return out;
    }

    private static Map<String, Object> jsonRpcResult(Object id, Object result) {
        Map<String, Object> res = new LinkedHashMap<>();
        res.put("jsonrpc", "2.0");
        res.put("id", id);
        res.put("result", result);
        return res;
    }

    public static Map<String, Object> jsonRpcError(Object id, int code, String message) {
        Map<String, Object> res = new LinkedHashMap<>();
        res.put("jsonrpc", "2.0");
        res.put("id", id);
        res.put("error", Map.of("code", code, "message", message));
        return res;
    }

    public static Object extractRpcId(JsonNode req) {
        if (req != null && req.isObject() && req.has("id")) {
            return extractId(req.get("id"));
        }
        return null;
    }

    public static boolean hasRpcReplyTarget(JsonNode req) {
        if (req == null) {
            return false;
        }
        if (req.isObject()) {
            String method = req.hasNonNull("method") ? req.get("method").asText("").strip() : "";
            return req.has("id") && !method.startsWith("notifications/");
        }
        if (req.isArray()) {
            for (JsonNode item : req) {
                if (hasRpcReplyTarget(item)) {
                    return true;
                }
            }
        }
        return false;
    }

    private static Object extractId(JsonNode n) {
        if (n == null || n.isNull()) return null;
        if (n.isIntegralNumber()) return n.longValue();
        if (n.isFloatingPointNumber()) return n.doubleValue();
        return n.asText();
    }

    @Scheduled(fixedDelay = 60_000)
    public void purgeExpiredSessions() {
        long now = System.currentTimeMillis();
        List<String> expiredIds = new ArrayList<>();
        for (var e : sessions.entrySet()) {
            if (now - e.getValue().lastTouchedMs() > SESSION_TTL_MS) {
                expiredIds.add(e.getKey());
            }
        }
        for (String sid : expiredIds) {
            dropSession(sid);
        }
    }
}
