package ru.k6lab.server.mcp;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.boot.info.BuildProperties;
import org.springframework.scheduling.annotation.Scheduled;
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
import java.util.concurrent.ConcurrentHashMap;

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

    public record McpSession(String id, String username, long createdAtMs, SseEmitter emitter) {
    }

    public record DispatchResult(Object responsePayload, String assignedSessionId, boolean notificationOnly) {
    }

    private final McpToolService toolService;
    private final ObjectMapper prettyMapper;
    private final String serverVersion;
    private final ConcurrentHashMap<String, McpSession> sessions = new ConcurrentHashMap<>();

    public McpProtocolService(McpToolService toolService,
                              ObjectMapper springMapper,
                              ObjectProvider<BuildProperties> buildProps) {
        this.toolService = toolService;
        this.prettyMapper = springMapper.copy().disable(SerializationFeature.WRITE_DATES_AS_TIMESTAMPS);
        BuildProperties bp = buildProps.getIfAvailable();
        this.serverVersion = bp != null && bp.getVersion() != null ? bp.getVersion() : "0.1.92";
    }

    public String serverVersion() {
        return serverVersion;
    }

    public McpSession openSseSession(String username, SseEmitter emitter) {
        purgeExpiredSessions();
        String sessionId = UUID.randomUUID().toString();
        McpSession session = new McpSession(sessionId, username, System.currentTimeMillis(), emitter);
        sessions.put(sessionId, session);
        emitter.onCompletion(() -> sessions.remove(sessionId));
        emitter.onTimeout(() -> sessions.remove(sessionId));
        emitter.onError(e -> sessions.remove(sessionId));
        return session;
    }

    public Optional<McpSession> getSession(String sessionId) {
        if (sessionId == null || sessionId.isBlank()) return Optional.empty();
        return Optional.ofNullable(sessions.get(sessionId.strip()));
    }

    public boolean closeSession(String sessionId, String callerUsername) {
        if (sessionId == null || sessionId.isBlank()) return false;
        McpSession s = sessions.get(sessionId.strip());
        if (s == null || !s.username().equals(callerUsername)) {
            return false;
        }
        sessions.remove(s.id());
        if (s.emitter() != null) {
            try {
                s.emitter().complete();
            } catch (RuntimeException ignored) {
            }
        }
        return true;
    }

    public DispatchResult dispatch(JsonNode payload, String incomingSessionId, CallContext ctx) {
        purgeExpiredSessions();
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
        boolean hasId = req.has("id") && !req.get("id").isNull();
        Object id = hasId ? extractId(req.get("id")) : null;
        String method = req.hasNonNull("method") ? req.get("method").asText("").strip() : "";
        JsonNode params = req.has("params") && !req.get("params").isNull() ? req.get("params") : prettyMapper.createObjectNode();

        if (method.isEmpty()) {
            return hasId
                    ? new SingleResult(jsonRpcError(id, -32600, "Поле method обязательно"), null)
                    : new SingleResult(null, null);
        }

        // Уведомления клиента (notifications/initialized, notifications/cancelled и др.) не требуют ответа
        if (!hasId || method.startsWith("notifications/")) {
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
        sessions.computeIfAbsent(sessionId, sid -> new McpSession(sid, ctx.username(), System.currentTimeMillis(), null));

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
                + "k6lab_run_sandbox для быстрой отладки k6-кода, k6lab_get_run_results / k6lab_get_run_report_markdown / k6lab_compare_runs "
                + "для анализа ступеней и SLA, и k6lab_query_prometheus для прямых PromQL-запросов к источникам метрик.";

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
                : prettyMapper.createObjectNode();

        try {
            Object rawOut = spec.handler().execute(args, ctx);
            if (rawOut instanceof String textOut) {
                return jsonRpcResult(id, toolCallPayload(textOut, null, false));
            }
            String jsonText = prettyMapper.writerWithDefaultPrettyPrinter().writeValueAsString(rawOut);
            return jsonRpcResult(id, toolCallPayload(jsonText, rawOut, false));
        } catch (Exception e) {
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
        JsonNode effArgs = args != null && !args.isNull() ? args : prettyMapper.createObjectNode();
        long t0 = System.nanoTime();
        Object result = spec.handler().execute(effArgs, ctx);
        long elapsedMs = Math.max(1L, (System.nanoTime() - t0) / 1_000_000L);
        String formatted = result instanceof String s
                ? s
                : prettyMapper.writerWithDefaultPrettyPrinter().writeValueAsString(result);

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("isError", false);
        out.put("tool", toolName);
        out.put("elapsedMs", elapsedMs);
        out.put("text", formatted);
        out.put("structured", result instanceof String ? null : result);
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
                : prettyMapper.createObjectNode();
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
        String json = prettyMapper.writeValueAsString(payload);
        synchronized (emitter) {
            emitter.send(SseEmitter.event().name("message").data(json));
        }
    }

    @Scheduled(fixedDelay = 20_000)
    public void keepAliveSseSessions() {
        for (var entry : sessions.entrySet()) {
            SseEmitter emitter = entry.getValue().emitter();
            if (emitter == null) {
                continue;
            }
            try {
                synchronized (emitter) {
                    emitter.send(SseEmitter.event().comment("ka"));
                }
            } catch (IOException | IllegalStateException ex) {
                sessions.remove(entry.getKey());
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

    private static Object extractId(JsonNode n) {
        if (n == null || n.isNull()) return null;
        if (n.isIntegralNumber()) return n.longValue();
        if (n.isFloatingPointNumber()) return n.doubleValue();
        return n.asText();
    }

    private void purgeExpiredSessions() {
        long now = System.currentTimeMillis();
        sessions.entrySet().removeIf(e -> e.getValue().emitter() == null && now - e.getValue().createdAtMs() > SESSION_TTL_MS);
    }
}
