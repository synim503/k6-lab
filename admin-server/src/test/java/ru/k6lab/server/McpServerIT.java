package ru.k6lab.server;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import ru.k6lab.server.mcp.ApiTokenService;
import ru.k6lab.server.mcp.McpController;
import ru.k6lab.server.settings.SettingsService;
import ru.k6lab.server.user.Role;
import ru.k6lab.server.user.UserRepository;
import ru.k6lab.server.user.UserService;

import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.user;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * Сквозная проверка встроенного MCP-сервера (/mcp и /mcp/sse), персональных API-токенов,
 * разграничения ролей (VIEWER / USER / ADMIN) и выполнения инструментов k6-lab.
 */
class McpServerIT extends AbstractIT {

    @Autowired
    MockMvc mvc;
    @Autowired
    UserService userService;
    @Autowired
    UserRepository userRepo;
    @Autowired
    ApiTokenService apiTokens;
    @Autowired
    SettingsService settings;

    private final ObjectMapper json = new ObjectMapper();
    private FakePrometheus prom;
    private String engineerUsername;

    @BeforeEach
    void setUp() throws Exception {
        prom = new FakePrometheus();
        prom.respond((q, t) -> Map.of("main", 42.0));
        settings.savePrometheus(prom.rwUrl(), prom.baseUrl(), SettingsService.AuthType.NONE, "", "", "");

        // Гарантируем наличие администратора и отдельного инженера НТ (USER)
        if (!userRepo.existsByUsername("admin")) {
            userService.create("admin", ADMIN_PASSWORD, Role.ADMIN);
        }
        engineerUsername = "mcp_eng_" + UUID.randomUUID().toString().substring(0, 8);
        userService.create(engineerUsername, "Eng#12345678", Role.USER);
    }

    @AfterEach
    void tearDown() {
        if (prom != null) {
            prom.close();
        }
    }

    @Test
    void mcpProtocolRoleScopingToolExecutionSseAndTokenRevocationWorkEndToEnd() throws Exception {
        // 1. Без токена и с неверным токеном /mcp отвечает 401 + WWW-Authenticate: Bearer
        mvc.perform(post("/mcp")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}"))
                .andExpect(status().isUnauthorized())
                .andExpect(header().string(HttpHeaders.WWW_AUTHENTICATE, "Bearer realm=\"k6-lab\""));

        mvc.perform(post("/mcp")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer k6lab_invalid_secret_token")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}"))
                .andExpect(status().isUnauthorized());

        // Сессионная авторизация браузера НЕ принимается на /mcp (защита от CSRF через cookie)
        mvc.perform(post("/mcp")
                        .with(user("admin").roles("ADMIN"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}"))
                .andExpect(status().isUnauthorized());

        // 2. Выпуск персональных токенов через REST API (/api/v1/mcp/tokens) и проверка понижения прав
        String createUserTokBody = mvc.perform(post("/api/v1/mcp/tokens")
                        .with(user(engineerUsername).roles("USER"))
                        .with(csrf())
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(json.writeValueAsString(Map.of(
                                "name", "Cursor IDE (USER)",
                                "maxRole", "USER",
                                "expiresInDays", 30
                        ))))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        JsonNode createdUserTok = json.readTree(createUserTokBody);
        String userRawToken = createdUserTok.path("rawToken").asText();
        long userTokenId = createdUserTok.path("token").path("id").asLong();
        assertThat(userRawToken).startsWith("k6lab_");
        assertThat(createdUserTok.path("token").path("effectiveRole").asText()).isEqualTo("USER");

        // Инженер с ролью USER выпускает токен только для чтения (VIEWER) и НЕ может выпустить токен ADMIN
        ApiTokenService.CreatedToken viewerCreated = apiTokens.create(engineerUsername, "ReadOnly AI", Role.VIEWER, 7);
        String viewerRawToken = viewerCreated.rawToken();
        assertThat(viewerCreated.token().effectiveRole()).isEqualTo(Role.VIEWER);

        String escalatedResp = mvc.perform(post("/api/v1/mcp/tokens")
                        .with(user(engineerUsername).roles("USER"))
                        .with(csrf())
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(json.writeValueAsString(Map.of("name", "Escalated", "maxRole", "ADMIN"))))
                .andExpect(status().isBadRequest())
                .andReturn().getResponse().getContentAsString();
        assertThat(escalatedResp).contains("выше вашей роли");

        ApiTokenService.CreatedToken adminCreated = apiTokens.create("admin", "Admin MCP", Role.ADMIN, null);
        String adminRawToken = adminCreated.rawToken();

        // 3. MCP initialize + notifications/initialized по Streamable HTTP
        MvcResult initRes = mvc.perform(post("/mcp")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + userRawToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(json.writeValueAsString(Map.of(
                                "jsonrpc", "2.0",
                                "id", 1,
                                "method", "initialize",
                                "params", Map.of(
                                        "protocolVersion", "2025-03-26",
                                        "clientInfo", Map.of("name", "antigravity-test", "version", "1.0.0"),
                                        "capabilities", Map.of()
                                )
                        ))))
                .andExpect(status().isOk())
                .andReturn();

        String mcpSessionId = initRes.getResponse().getHeader(McpController.HEADER_MCP_SESSION);
        assertThat(mcpSessionId).isNotBlank();
        JsonNode initJson = json.readTree(initRes.getResponse().getContentAsString());
        assertThat(initJson.path("result").path("protocolVersion").asText()).isEqualTo("2025-03-26");
        assertThat(initJson.path("result").path("serverInfo").path("name").asText()).isEqualTo("k6-lab");

        mvc.perform(post("/mcp")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + userRawToken)
                        .header(McpController.HEADER_MCP_SESSION, mcpSessionId)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}"))
                .andExpect(status().isAccepted());

        // 4. Фильтрация tools/list по эффективной роли токена (VIEWER vs USER vs ADMIN)
        Set<String> viewerTools = listToolNames(viewerRawToken);
        Set<String> userTools = listToolNames(userRawToken);
        Set<String> adminTools = listToolNames(adminRawToken);

        assertThat(viewerTools).contains("k6lab_overview", "k6lab_list_scripts", "k6lab_get_run_results", "k6lab_query_prometheus")
                .doesNotContain("k6lab_save_script", "k6lab_start_run", "k6lab_list_audit_logs", "k6lab_check_prometheus_sources");
        assertThat(userTools).contains("k6lab_overview", "k6lab_save_script", "k6lab_save_load_profile", "k6lab_start_run", "k6lab_run_sandbox")
                .doesNotContain("k6lab_list_audit_logs", "k6lab_check_prometheus_sources");
        assertThat(adminTools).hasSize(27)
                .contains("k6lab_list_audit_logs", "k6lab_check_prometheus_sources");

        // Прямой вызов пишущего инструмента с VIEWER-токеном отклоняется на уровне tools/call
        JsonNode deniedCall = callToolViaMcp(viewerRawToken, "k6lab_save_script", Map.of(
                "name", "forbidden-script",
                "files", List.of(Map.of("path", "main.js", "content", "export default function() {}"))
        ));
        assertThat(deniedCall.path("result").path("isError").asBoolean()).isTrue();
        assertThat(deniedCall.path("result").path("content").get(0).path("text").asText()).contains("Недостаточно прав");

        // 5. Сквозное создание скрипта, профиля нагрузки с кастомным SLA (agg=AVG) и графика отчёта через MCP
        String scriptName = "mcp-auto-script-" + UUID.randomUUID().toString().substring(0, 6);
        JsonNode saveScriptCall = callToolViaMcp(userRawToken, "k6lab_save_script", Map.of(
                "name", scriptName,
                "description", "Создан через встроенный MCP-сервер",
                "entrypoint", "main.js",
                "comment", "v1 from MCP",
                "files", List.of(
                        Map.of("path", "main.js", "content",
                                "import { sleep } from 'k6';\n" +
                                "export function sendOrder() { sleep(0.01); }\n" +
                                "export default function () { sendOrder(); }\n")
                )
        ));
        assertThat(saveScriptCall.path("result").path("isError").asBoolean()).isFalse();
        JsonNode savedScriptData = json.readTree(saveScriptCall.path("result").path("content").get(0).path("text").asText());
        long scriptId = savedScriptData.path("scriptId").asLong();
        assertThat(scriptId).isPositive();
        assertThat(savedScriptData.path("createdNewScript").asBoolean()).isTrue();

        // Настраиваем базовую нагрузку и правило SLA со средним за ступень (agg=AVG)
        JsonNode saveLoadCall = callToolViaMcp(userRawToken, "k6lab_save_load_profile", Map.of(
                "scriptId", scriptId,
                "warmupDuration", "1m",
                "env", Map.of("TARGET_ENV", "stage"),
                "operations", List.of(Map.of(
                        "execFn", "sendOrder",
                        "name", "sendOrder",
                        "enabled", true,
                        "ratePerSec", 25,
                        "slaPercentile", 95,
                        "slaThresholdMs", 250.0,
                        "maxErrorPct", 1.0
                )),
                "customChecks", List.of(Map.of(
                        "name", "CPU SUT avg",
                        "promql", "avg_cpu_pct",
                        "cmp", "LTE",
                        "threshold", 80.0,
                        "unit", "%",
                        "stepSla", true,
                        "autoStop", false,
                        "agg", "AVG"
                ))
        ));
        assertThat(saveLoadCall.path("result").path("isError").asBoolean()).isFalse();
        JsonNode savedLoadData = json.readTree(saveLoadCall.path("result").path("content").get(0).path("text").asText());
        assertThat(savedLoadData.path("planOk").asBoolean()).isTrue();

        // Добавляем кастомный график отчёта
        JsonNode saveChartCall = callToolViaMcp(userRawToken, "k6lab_save_report_chart", Map.of(
                "scriptId", scriptId,
                "name", "CPU кластера",
                "unit", "%",
                "queries", List.of(Map.of("promql", "cpu_usage_pct{env=\"$CLUSTER\"}", "legend", "{{instance}}")),
                "scriptVariables", Map.of("CLUSTER", "prod-a")
        ));
        assertThat(saveChartCall.path("result").path("isError").asBoolean()).isFalse();

        // Читаем конфигурацию нагрузки и сам скрипт через VIEWER-токен
        JsonNode loadCfgCall = callToolViaMcp(viewerRawToken, "k6lab_get_load_config", Map.of("scriptId", scriptId));
        assertThat(loadCfgCall.path("result").path("isError").asBoolean()).isFalse();
        JsonNode loadCfg = json.readTree(loadCfgCall.path("result").path("content").get(0).path("text").asText());
        assertThat(loadCfg.path("planOk").asBoolean()).isTrue();
        assertThat(loadCfg.path("reportCharts")).hasSize(1);
        assertThat(loadCfg.path("chartVariables").path("CLUSTER").asText()).isEqualTo("prod-a");

        // Проверяем ресурсы (resources/read) и промпты (prompts/get)
        JsonNode resRead = mcpRpc(viewerRawToken, Map.of(
                "jsonrpc", "2.0",
                "id", 20,
                "method", "resources/read",
                "params", Map.of("uri", "k6lab://scripts/" + scriptId)
        ));
        assertThat(resRead.path("result").path("contents").get(0).path("text").asText()).contains("sendOrder");

        JsonNode guideRead = mcpRpc(viewerRawToken, Map.of(
                "jsonrpc", "2.0",
                "id", 21,
                "method", "resources/read",
                "params", Map.of("uri", "k6lab://guide/conventions")
        ));
        assertThat(guideRead.path("result").path("contents").get(0).path("text").asText()).contains("k6-lab");

        JsonNode promptRes = mcpRpc(viewerRawToken, Map.of(
                "jsonrpc", "2.0",
                "id", 22,
                "method", "prompts/get",
                "params", Map.of("name", "author-k6-script", "arguments", Map.of("protocol", "HTTP", "targetRps", "100"))
        ));
        assertThat(promptRes.path("result").path("messages")).hasSize(1);

        // 6. Админские инструменты инфраструктуры и аудита
        JsonNode promCheckCall = callToolViaMcp(adminRawToken, "k6lab_check_prometheus_sources", Map.of("ping", true));
        assertThat(promCheckCall.path("result").path("isError").asBoolean()).isFalse();
        JsonNode promCheckData = json.readTree(promCheckCall.path("result").path("content").get(0).path("text").asText());
        assertThat(promCheckData.path("sources").get(0).path("ok").asBoolean()).isTrue();

        JsonNode auditCall = callToolViaMcp(adminRawToken, "k6lab_list_audit_logs", Map.of("limit", 20));
        assertThat(auditCall.path("result").path("isError").asBoolean()).isFalse();

        // 7. Совместимый транспорт HTTP+SSE (/mcp/sse + /mcp/messages) и защита чужой SSE-сессии
        MvcResult sseRes = mvc.perform(get("/mcp/sse")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + userRawToken))
                .andExpect(status().isOk())
                .andReturn();
        String sseStream = sseRes.getResponse().getContentAsString();
        assertThat(sseStream).contains("event:endpoint").contains("/mcp/messages?sessionId=");
        String sseSessionId = sseStream.substring(sseStream.indexOf("sessionId=") + "sessionId=".length()).trim().split("\\s+")[0];

        // Чужой пользователь не может писать в чужую SSE-сессию
        mvc.perform(post("/mcp/messages")
                        .param("sessionId", sseSessionId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + adminRawToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"jsonrpc\":\"2.0\",\"id\":99,\"method\":\"ping\"}"))
                .andExpect(status().isForbidden());

        // Владелец сессии успешно отправляет сообщение (по спецификации MCP HTTP+SSE ответ уходит в SSE-поток, POST возвращает 202 Accepted)
        mvc.perform(post("/mcp/messages")
                        .param("sessionId", sseSessionId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + userRawToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"jsonrpc\":\"2.0\",\"id\":100,\"method\":\"ping\"}"))
                .andExpect(status().isAccepted());

        // 8. API-токен также работает для обычного REST API (/api/v1/**) через X-API-Key без CSRF-токена
        mvc.perform(get("/api/v1/scripts")
                        .header("X-API-Key", viewerRawToken))
                .andExpect(status().isOk());

        String playgroundResp = mvc.perform(post("/api/v1/mcp/playground")
                        .header("X-API-Key", userRawToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(json.writeValueAsString(Map.of("tool", "k6lab_overview", "arguments", Map.of()))))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        assertThat(json.readTree(playgroundResp).path("isError").asBoolean()).isFalse();

        // Закрытие Streamable HTTP сессии и отзыв токена
        mvc.perform(delete("/mcp")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + userRawToken)
                        .header(McpController.HEADER_MCP_SESSION, mcpSessionId))
                .andExpect(status().isNoContent());

        mvc.perform(post("/api/v1/mcp/tokens/" + userTokenId + "/revoke")
                        .with(user(engineerUsername).roles("USER"))
                        .with(csrf()))
                .andExpect(status().isOk());

        // Отозванный токен мгновенно перестаёт работать
        mvc.perform(post("/mcp")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + userRawToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"ping\"}"))
                .andExpect(status().isUnauthorized());
    }

    private Set<String> listToolNames(String rawToken) throws Exception {
        JsonNode resp = mcpRpc(rawToken, Map.of("jsonrpc", "2.0", "id", 10, "method", "tools/list"));
        Set<String> names = new HashSet<>();
        for (JsonNode t : resp.path("result").path("tools")) {
            names.add(t.path("name").asText());
        }
        return names;
    }

    private JsonNode callToolViaMcp(String rawToken, String toolName, Map<String, Object> arguments) throws Exception {
        return mcpRpc(rawToken, Map.of(
                "jsonrpc", "2.0",
                "id", 50,
                "method", "tools/call",
                "params", Map.of("name", toolName, "arguments", arguments)
        ));
    }

    private JsonNode mcpRpc(String rawToken, Map<String, Object> payload) throws Exception {
        String body = mvc.perform(post("/mcp")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + rawToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(json.writeValueAsString(payload)))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        return json.readTree(body);
    }
}
