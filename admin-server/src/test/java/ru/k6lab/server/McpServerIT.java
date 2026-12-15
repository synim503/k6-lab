package ru.k6lab.server;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import ru.k6lab.server.mcp.ApiTokenService;
import ru.k6lab.server.mcp.McpController;
import ru.k6lab.server.script.K6Tool;
import ru.k6lab.server.secret.SecretService;
import ru.k6lab.server.settings.SettingsService;
import ru.k6lab.server.user.Role;
import ru.k6lab.server.user.UserRepository;
import ru.k6lab.server.user.UserService;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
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
    @Autowired
    K6Tool k6Tool;
    @Autowired
    SecretService secretService;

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

    @Test
    void mcpSandboxDebugEndToEndWithRealK6CoversAllEdgeCases() throws Exception {
        Assumptions.assumeTrue(k6Tool.locate().isPresent(), "Бинарь k6 должен быть доступен на машине для живой проверки песочницы");

        String rawToken = apiTokens.create(engineerUsername, "Sandbox Debug E2E", Role.USER, 7).rawToken();

        // 1. UI MCP Playground (/api/v1/mcp/playground): запуск k6lab_run_sandbox прямо со встроенным exampleArgs из /api/v1/mcp/info
        String infoBody = mvc.perform(get("/api/v1/mcp/info")
                        .with(user(engineerUsername).roles("USER")))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        JsonNode infoJson = json.readTree(infoBody);
        JsonNode sandboxExampleArgs = null;
        for (JsonNode t : infoJson.path("tools")) {
            if ("k6lab_run_sandbox".equals(t.path("name").asText())) {
                sandboxExampleArgs = t.path("exampleArgs");
                break;
            }
        }
        assertThat(sandboxExampleArgs).isNotNull();

        String pgBody = mvc.perform(post("/api/v1/mcp/playground")
                        .with(user(engineerUsername).roles("USER"))
                        .with(csrf())
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(json.writeValueAsString(Map.of(
                                "tool", "k6lab_run_sandbox",
                                "arguments", sandboxExampleArgs
                        ))))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        JsonNode pgRes = json.readTree(pgBody);
        assertThat(pgRes.path("ok").asBoolean()).isTrue();
        assertThat(pgRes.path("isError").asBoolean()).isFalse();
        assertThat(pgRes.path("structured").path("ok").asBoolean()).isTrue();
        assertThat(pgRes.path("structured").path("exitCode").asInt()).isZero();
        assertThat(pgRes.path("structured").path("exec").asText()).isEqualTo("smokeOp");
        assertThat(pgRes.path("text").asText()).contains("Sandbox debug ok");

        // 2. Скрипт по конвенции k6-lab (export function без export default), CSV первым файлом, UTF-8 BOM, алиас text и путь ./main.js
        JsonNode adHocCall = callToolViaMcp(rawToken, "k6lab_run_sandbox", Map.of(
                "files", List.of(
                        Map.of("path", "data/users.csv", "content", "id,login\n1,alice\n2,bob\n"),
                        Map.of("path", "./main.js", "text",
                                "\uFEFFimport { op, check } from './__admin/admin.js';\n"
                                        + "const csv = open('./data/users.csv');\n"
                                        + "export function processUsers() {\n"
                                        + "  op(() => {\n"
                                        + "    check(csv, { 'has alice': (s) => s.includes('alice') });\n"
                                        + "    console.log('CSV_LINES=' + csv.trim().split(/\\r?\\n/).length);\n"
                                        + "  });\n"
                                        + "}\n")
                )
        ));
        assertThat(adHocCall.path("result").path("isError").asBoolean()).isFalse();
        JsonNode adHocOut = adHocCall.path("result").path("structuredContent");
        assertThat(adHocOut.path("ok").asBoolean()).isTrue();
        assertThat(adHocOut.path("exitCode").asInt()).isZero();
        assertThat(adHocOut.path("entrypoint").asText()).isEqualTo("main.js");
        assertThat(adHocOut.path("exec").asText()).isEqualTo("processUsers");
        assertThat(adHocOut.path("output").toString()).contains("CSV_LINES=3");

        // 3. Защита от тяжёлых options.stages / scenarios в коде скрипта (не должны перекрывать 1 VU / 2 итерации песочницы)
        long t0 = System.currentTimeMillis();
        JsonNode stagesCall = callToolViaMcp(rawToken, "k6lab_run_sandbox", Map.of(
                "vus", 1,
                "iterations", 2,
                "files", List.of(Map.of("path", "main.js", "content",
                        "import { check } from 'k6';\n"
                                + "export const options = {\n"
                                + "  stages: [{ duration: '10m', target: 150 }],\n"
                                + "  thresholds: { checks: ['rate==1.0'] }\n"
                                + "};\n"
                                + "let n = 0;\n"
                                + "export default function () {\n"
                                + "  n++;\n"
                                + "  check(n, { 'positive': (v) => v > 0 });\n"
                                + "  console.log('STAGE_GUARD_ITER=' + n);\n"
                                + "}\n"))
        ));
        long elapsedStagesMs = System.currentTimeMillis() - t0;
        JsonNode stagesOut = stagesCall.path("result").path("structuredContent");
        assertThat(stagesOut.path("ok").asBoolean()).isTrue();
        assertThat(stagesOut.path("exitCode").asInt()).isZero();
        assertThat(elapsedStagesMs).isLessThan(15_000L);
        String stagesLog = stagesOut.path("output").toString();
        assertThat(stagesLog)
                .contains("Из options скрипта для отладки исключены параметры нагрузки: stages")
                .contains("STAGE_GUARD_ITER=1")
                .contains("STAGE_GUARD_ITER=2")
                .doesNotContain("STAGE_GUARD_ITER=3");

        // 4. Флаги k6 (алиас INSECURE_SKIP_TLS_VERIFY, CLI --no-connection-reuse, http_debug_full) + раскрытие и маскирование ${secret:NAME}
        String secretName = "mcp_sbx_tok_" + UUID.randomUUID().toString().substring(0, 6);
        String secretRawValue = "TopSecretTokenValue#998877";
        secretService.save(secretName, "Токен для проверки MCP песочницы", secretRawValue);

        JsonNode secretAndHttpCall = callToolViaMcp(rawToken, "k6lab_run_sandbox", Map.of(
                "flags", List.of("INSECURE_SKIP_TLS_VERIFY", "--no-connection-reuse", "http_debug_full"),
                "env", Map.of(
                        "TARGET_URL", prom.baseUrl() + "/api/v1/query?query=up",
                        "AUTH_HEADER", "Bearer ${secret:" + secretName + "}"
                ),
                "files", List.of(Map.of("path", "main.js", "content",
                        "import http from 'k6/http';\n"
                                + "import { check } from 'k6';\n"
                                + "export function callProtectedApi() {\n"
                                + "  console.log('SECRET_LEN=' + __ENV.AUTH_HEADER.length + ' VAL=' + __ENV.AUTH_HEADER);\n"
                                + "  const res = http.get(__ENV.TARGET_URL, { headers: { 'X-Auth': __ENV.AUTH_HEADER } });\n"
                                + "  check(res, {\n"
                                + "    'http 200': (r) => r.status === 200,\n"
                                + "    'secret expanded': () => !__ENV.AUTH_HEADER.includes('${secret:') && __ENV.AUTH_HEADER.length > 20\n"
                                + "  });\n"
                                + "}\n"))
        ));
        assertThat(secretAndHttpCall.path("result").path("isError").asBoolean()).isFalse();
        String fullMcpText = secretAndHttpCall.toString();
        JsonNode secretOut = secretAndHttpCall.path("result").path("structuredContent");
        assertThat(secretOut.path("ok").asBoolean()).isTrue();
        assertThat(secretOut.path("exitCode").asInt()).isZero();
        // Секрет реально подставился внутри k6 ("Bearer " + 26 символов = 33), но в логах и HTTP-дампах замаскирован!
        assertThat(fullMcpText)
                .contains("SECRET_LEN=" + ("Bearer " + secretRawValue).length())
                .contains("VAL=Bearer ******")
                .doesNotContain(secretRawValue);

        // 5. Полный цикл существующего скрипта: base64-сертификат + датапул -> правка только main.js через k6lab_save_script (без потери файлов!)
        //    -> профиль нагрузки profileId -> отладка через k6lab_run_sandbox(scriptId, profileId)
        String pemContent = "-----BEGIN CERTIFICATE-----\nTEST_CERT_DATA_12345\n-----END CERTIFICATE-----\n";
        String pemB64 = Base64.getEncoder().encodeToString(pemContent.getBytes(StandardCharsets.UTF_8));
        String multiScriptName = "mcp-sandbox-multi-" + UUID.randomUUID().toString().substring(0, 6);

        JsonNode createMulti = callToolViaMcp(rawToken, "k6lab_save_script", Map.of(
                "name", multiScriptName,
                "entrypoint", "main.js",
                "env", Map.of("BASE_ONLY", "base_ok", "TENANT", "base_tenant"),
                "files", List.of(
                        Map.of("path", "certs/abyss_cert.pem", "base64", pemB64),
                        Map.of("path", "data/pool.dat", "content", "rowA\nrowB\n"),
                        Map.of("path", "main.js", "content",
                                "const cert = open('./certs/abyss_cert.pem');\n"
                                        + "const pool = open('./data/pool.dat');\n"
                                        + "export function sendBatch() {\n"
                                        + "  console.log('V1|' + __ENV.BASE_ONLY + '|' + __ENV.TENANT);\n"
                                        + "}\n")
                )
        ));
        assertThat(createMulti.path("result").path("isError").asBoolean()).isFalse();
        long multiScriptId = createMulti.path("result").path("structuredContent").path("scriptId").asLong();
        assertThat(createMulti.path("result").path("structuredContent").path("filesCount").asInt()).isEqualTo(3);

        // Создаём профиль нагрузки с переопределённым TENANT
        JsonNode saveProf = callToolViaMcp(rawToken, "k6lab_save_load_profile", Map.of(
                "scriptId", multiScriptId,
                "profileName", "ST Tenant 83",
                "env", Map.of("TENANT", "profile_83_tenant"),
                "operations", List.of(Map.of("execFn", "sendBatch", "name", "sendBatch", "enabled", true, "ratePerSec", 10))
        ));
        assertThat(saveProf.path("result").path("isError").asBoolean()).isFalse();
        long profileId = saveProf.path("result").path("structuredContent").path("profileId").asLong();

        // Обновляем ТОЛЬКО main.js через k6lab_save_script — сертификат и датапул должны автоматически сохраниться во 2-й версии!
        JsonNode updateMainOnly = callToolViaMcp(rawToken, "k6lab_save_script", Map.of(
                "scriptId", multiScriptId,
                "comment", "update main.js via MCP preserving certs & datapools",
                "files", List.of(Map.of("path", "main.js", "content",
                        "import { check } from 'k6';\n"
                                + "const cert = open('./certs/abyss_cert.pem');\n"
                                + "const pool = open('./data/pool.dat');\n"
                                + "export function sendBatch() {\n"
                                + "  check(cert, { 'cert intact': (c) => c.includes('TEST_CERT_DATA_12345') });\n"
                                + "  check(pool, { 'pool intact': (p) => p.includes('rowB') });\n"
                                + "  console.log('V2|' + __ENV.BASE_ONLY + '|' + __ENV.TENANT);\n"
                                + "}\n"))
        ));
        assertThat(updateMainOnly.path("result").path("isError").asBoolean()).isFalse();
        JsonNode updatedMeta = updateMainOnly.path("result").path("structuredContent");
        assertThat(updatedMeta.path("versionNumber").asInt()).isEqualTo(2);
        assertThat(updatedMeta.path("filesCount").asInt()).isEqualTo(3);

        // Чтение файла сертификата по пути ./certs/abyss_cert.pem через k6lab_get_script
        JsonNode getCertFile = callToolViaMcp(rawToken, "k6lab_get_script", Map.of(
                "scriptId", multiScriptId,
                "filePath", "./certs/abyss_cert.pem"
        ));
        assertThat(getCertFile.path("result").path("isError").asBoolean()).isFalse();
        assertThat(getCertFile.path("result").path("structuredContent")
                .path("sourceFiles").path("certs/abyss_cert.pem").asText()).contains("TEST_CERT_DATA_12345");

        // Запуск отладки по scriptId + profileId без передачи files
        JsonNode runSavedWithProfile = callToolViaMcp(rawToken, "k6lab_run_sandbox", Map.of(
                "scriptId", multiScriptId,
                "profileId", profileId
        ));
        JsonNode savedProfOut = runSavedWithProfile.path("result").path("structuredContent");
        assertThat(savedProfOut.path("ok").asBoolean()).isTrue();
        assertThat(savedProfOut.path("exitCode").asInt()).isZero();
        assertThat(savedProfOut.path("exec").asText()).isEqualTo("sendBatch");
        assertThat(savedProfOut.path("output").toString()).contains("V2|base_ok|profile_83_tenant");

        // Переопределение main.js на лету поверх scriptId с новым именем функции (без указания exec)
        JsonNode overrideFnCall = callToolViaMcp(rawToken, "k6lab_run_sandbox", Map.of(
                "scriptId", multiScriptId,
                "files", List.of(Map.of("path", "main.js", "content",
                        "const cert = open('./certs/abyss_cert.pem');\n"
                                + "export function renamedDebugOp() {\n"
                                + "  console.log('OVERRIDE_CERT_OK=' + cert.includes('TEST_CERT_DATA_12345'));\n"
                                + "}\n"))
        ));
        JsonNode overrideFnOut = overrideFnCall.path("result").path("structuredContent");
        assertThat(overrideFnOut.path("ok").asBoolean()).isTrue();
        assertThat(overrideFnOut.path("exec").asText()).isEqualTo("renamedDebugOp");
        assertThat(overrideFnOut.path("output").toString()).contains("OVERRIDE_CERT_OK=true");

        // 6. Ошибки скрипта (runtime-исключение внутри VU с exitCode=0 и ошибка инициализации с exitCode!=0),
        //    сохранение начала+хвоста при длинном логе и честный ok=false при таймауте waitSec
        JsonNode runtimeErrCall = callToolViaMcp(rawToken, "k6lab_run_sandbox", Map.of(
                "files", List.of(Map.of("path", "main.js", "content",
                        "export function brokenOp() { throw new Error('CUSTOM_SCRIPT_CRASH_42'); }\n"))
        ));
        JsonNode runtimeErrOut = runtimeErrCall.path("result").path("structuredContent");
        assertThat(runtimeErrCall.path("result").path("isError").asBoolean()).isFalse();
        assertThat(runtimeErrOut.path("ok").asBoolean()).isFalse();
        assertThat(runtimeErrOut.path("errorLinesCount").asInt()).isGreaterThanOrEqualTo(1);
        assertThat(runtimeErrOut.path("errors").toString()).contains("CUSTOM_SCRIPT_CRASH_42");
        assertThat(runtimeErrOut.path("output").toString()).contains("CUSTOM_SCRIPT_CRASH_42");

        JsonNode initErrCall = callToolViaMcp(rawToken, "k6lab_run_sandbox", Map.of(
                "files", List.of(Map.of("path", "main.js", "content",
                        "import missing from './does_not_exist.js';\nexport function brokenInit() {}\n"))
        ));
        JsonNode initErrOut = initErrCall.path("result").path("structuredContent");
        assertThat(initErrOut.path("ok").asBoolean()).isFalse();
        assertThat(initErrOut.path("exitCode").asInt()).isNotZero();

        // Длинный вывод > maxOutputLines: проверяем, что сохранились И первые строки, И хвост с последней строкой
        JsonNode longLogCall = callToolViaMcp(rawToken, "k6lab_run_sandbox", Map.of(
                "maxOutputLines", 60,
                "files", List.of(Map.of("path", "main.js", "content",
                        "export function chattyOp() {\n"
                                + "  for (let i = 1; i <= 180; i++) console.log('LOG_ITEM_' + i);\n"
                                + "}\n"))
        ));
        JsonNode longLogOut = longLogCall.path("result").path("structuredContent");
        assertThat(longLogOut.path("ok").asBoolean()).isTrue();
        assertThat(longLogOut.path("truncated").asBoolean()).isTrue();
        assertThat(longLogOut.path("output").toString())
                .contains("LOG_ITEM_1")
                .contains("пропущено")
                .contains("LOG_ITEM_180");

        // Зависший скрипт (sleep 25s при waitSec=2): должен принудительно остановиться, освободить слот и вернуть ok=false
        JsonNode timeoutCall = callToolViaMcp(rawToken, "k6lab_run_sandbox", Map.of(
                "waitSec", 2,
                "maxDurationSec", 30,
                "files", List.of(Map.of("path", "main.js", "content",
                        "import { sleep } from 'k6';\n"
                                + "export function hangOp() { sleep(25); }\n"))
        ));
        JsonNode timeoutOut = timeoutCall.path("result").path("structuredContent");
        assertThat(timeoutOut.path("timedOutWaiting").asBoolean()).isTrue();
        assertThat(timeoutOut.path("done").asBoolean()).isTrue();
        assertThat(timeoutOut.path("ok").asBoolean()).isFalse();
        assertThat(timeoutOut.path("note").asText()).contains("таймауту ожидания MCP");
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
