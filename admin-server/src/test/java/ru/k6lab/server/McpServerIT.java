package ru.k6lab.server;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.bouncycastle.asn1.x500.X500Name;
import org.bouncycastle.cert.jcajce.JcaX509CertificateConverter;
import org.bouncycastle.cert.jcajce.JcaX509v3CertificateBuilder;
import org.bouncycastle.operator.ContentSigner;
import org.bouncycastle.operator.jcajce.JcaContentSignerBuilder;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import ru.k6lab.core.runstate.RunStatus;
import ru.k6lab.server.generator.Generator;
import ru.k6lab.server.generator.GeneratorRepository;
import ru.k6lab.server.load.LoadForm;
import ru.k6lab.server.load.LoadService;
import ru.k6lab.server.mcp.ApiTokenService;
import ru.k6lab.server.mcp.McpController;
import ru.k6lab.server.result.ChartTemplateStore;
import ru.k6lab.server.run.Run;
import ru.k6lab.server.run.RunService;
import ru.k6lab.server.script.K6Tool;
import ru.k6lab.server.script.ScriptService;
import ru.k6lab.server.script.ScriptVersion;
import ru.k6lab.server.secret.SecretService;
import ru.k6lab.server.settings.SettingsService;
import ru.k6lab.server.user.Role;
import ru.k6lab.server.user.UserRepository;
import ru.k6lab.server.user.UserService;

import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.cert.X509Certificate;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Date;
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
    @Autowired
    ScriptService scriptService;
    @Autowired
    LoadService loadService;
    @Autowired
    RunService runService;
    @Autowired
    GeneratorRepository generatorRepo;
    @Autowired
    ChartTemplateStore chartStore;
    @Autowired
    JdbcTemplate jdbc;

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

        assertThat(viewerTools).contains("k6lab_overview", "k6lab_list_scripts", "k6lab_get_run_results",
                        "k6lab_export_run_report", "k6lab_query_prometheus")
                .doesNotContain("k6lab_save_script", "k6lab_start_run", "k6lab_list_audit_logs", "k6lab_check_prometheus_sources");
        assertThat(userTools).contains("k6lab_overview", "k6lab_save_script", "k6lab_save_load_profile", "k6lab_start_run", "k6lab_run_sandbox")
                .doesNotContain("k6lab_list_audit_logs", "k6lab_check_prometheus_sources");
        assertThat(adminTools).hasSize(29)
                .contains("k6lab_list_audit_logs", "k6lab_check_prometheus_sources", "k6lab_export_run_report");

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

        // 8. API-токен также работает для обычного REST API (/api/v1/**) через X-API-Key без CSRF-токена,
        // но ограниченный VIEWER-токен не может выпускать новые ADMIN-токены (защита от эскалации привилегий C-21)
        mvc.perform(get("/api/v1/scripts")
                        .header("X-API-Key", viewerRawToken))
                .andExpect(status().isOk());

        mvc.perform(post("/api/v1/mcp/tokens")
                        .header("X-API-Key", viewerRawToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"name\":\"escalate\",\"maxRole\":\"ADMIN\"}"))
                .andExpect(status().isForbidden());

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
        // Роли USER запрещено раскрывать глобальные секреты ${secret:...} в локальной песочнице (защита C-23), а для ADMIN секрет раскрывается и маскируется в логах
        String secretName = "mcp_sbx_tok_" + UUID.randomUUID().toString().substring(0, 6);
        String secretRawValue = "TopSecretTokenValue#998877";
        secretService.save(secretName, "Токен для проверки MCP песочницы", secretRawValue);

        Map<String, Object> secretSandboxArgs = Map.of(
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
        );

        JsonNode userSecretDenied = callToolViaMcp(rawToken, "k6lab_run_sandbox", secretSandboxArgs);
        assertThat(userSecretDenied.path("result").path("isError").asBoolean()).isTrue();

        String adminSandboxToken = apiTokens.create("admin", "Admin Sandbox Secret E2E", Role.ADMIN, 7).rawToken();
        JsonNode secretAndHttpCall = callToolViaMcp(adminSandboxToken, "k6lab_run_sandbox", secretSandboxArgs);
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

        // 7. Полный 20-файловый сценарий PVV (18 операций + default + setup, mTLS tlsAuth с gatm.pem/gatm_pkcs8.key,
        //    4 .dat-датапула, 3 LOGA-шаблона и 10 R5-шаблонов с UTF-8 BOM + фабричные экспорты R5_PVV_request_*)
        //    -> k6lab_save_load_profile (без явного enabled:true: открытая модель ratePerSec=0.1 и закрытая модель vus+pacingMs=10000)
        //    -> k6lab_run_sandbox (передача данных из setup() в операцию и флаг NO_SETUP)
        String[] mtls = generateTestMtlsPemAndPkcs8Key();
        List<String> r1Ops = List.of(
                "R1_PVV_LOGA_search", "R1_PVV_LOGA_SOLR_search", "R1_PVV_LOGA_facet_get", "R1_PVV_LOGA_history",
                "R1_PVV_MD_dashboards", "R1_PVV_MD_starred", "R1_PVV_MD_folders", "R1_PVV_MD_plugins"
        );
        List<String> r5Labels = List.of(
                "2_7_KB", "5_7_KB", "12_4_KB", "28_KB", "46_KB",
                "64_KB", "132_KB", "212_KB", "325_KB", "1_7_MB"
        );
        List<Map<String, Object>> pvvFiles = new ArrayList<>();
        pvvFiles.add(Map.of("path", "gatm.pem", "content", mtls[0]));
        pvvFiles.add(Map.of("path", "gatm_pkcs8.key", "content", mtls[1]));
        pvvFiles.add(Map.of("path", "index.dat", "content", "projA,idx-001\nprojB,idx-002\n"));
        pvvFiles.add(Map.of("path", "ose_obj.dat", "content", "pod,nginx\nnamespace,default\n"));
        pvvFiles.add(Map.of("path", "ose_obj_counter.dat", "content", "001\n002\n019\n"));
        pvvFiles.add(Map.of("path", "words-search.dat", "content", "ERROR\nWARN\nINFO\n"));
        // Добавляем UTF-8 BOM (\uFEFF) в JSON-шаблоны (как после Windows PowerShell Set-Content -Encoding UTF8)
        pvvFiles.add(Map.of("path", "loga_search.json", "content", "\uFEFF{\"query\":\"{{WORD}}\"}"));
        pvvFiles.add(Map.of("path", "loga_solr_search.json", "content", "\uFEFF{\"solr\":\"*:*\"}"));
        pvvFiles.add(Map.of("path", "loga_facet_get.json", "content", "\uFEFF{\"facet\":\"pod\"}"));
        for (String lbl : r5Labels) {
            pvvFiles.add(Map.of("path", "r5_" + lbl + ".json", "content", "\uFEFF{\"r5\":\"" + lbl + "\",\"payload\":\"ok\"}"));
        }

        StringBuilder pvvMain = new StringBuilder();
        pvvMain.append("\uFEFFimport { check } from 'k6';\n");
        pvvMain.append("import { op } from './__admin/admin.js';\n");
        pvvMain.append("const CERT = open('./gatm.pem');\n");
        pvvMain.append("const KEY = open('./gatm_pkcs8.key');\n");
        pvvMain.append("const IDX = open('./index.dat').trim().split('\\n');\n");
        pvvMain.append("const OSE = open('./ose_obj.dat').trim().split('\\n');\n");
        pvvMain.append("const CNT = open('./ose_obj_counter.dat').trim().split('\\n');\n");
        pvvMain.append("const WORDS = open('./words-search.dat').trim().split('\\n');\n");
        pvvMain.append("const LOGA_SEARCH = JSON.parse(open('./loga_search.json'));\n");
        pvvMain.append("const LOGA_SOLR = JSON.parse(open('./loga_solr_search.json'));\n");
        pvvMain.append("const LOGA_FACET = JSON.parse(open('./loga_facet_get.json'));\n");
        pvvMain.append("export const options = {\n");
        pvvMain.append("  insecureSkipTLSVerify: true,\n");
        pvvMain.append("  tlsAuth: [{ domains: ['pvv.internal.local'], cert: CERT, key: KEY }]\n");
        pvvMain.append("};\n");
        pvvMain.append("export function setup() {\n");
        pvvMain.append("  return { bootTag: 'PVV_SETUP_READY', idxCount: IDX.length, wordsCount: WORDS.length };\n");
        pvvMain.append("}\n");
        for (String r1 : r1Ops) {
            pvvMain.append("export function ").append(r1).append("(data) {\n");
            pvvMain.append("  op(() => {\n");
            pvvMain.append("    check(LOGA_SEARCH, { 'loga parsed': (o) => !!o.query });\n");
            pvvMain.append("    console.log('OP=").append(r1).append("|BOOT=' + (data ? data.bootTag : 'NO_DATA'));\n");
            pvvMain.append("  });\n");
            pvvMain.append("}\n");
        }
        // Фабрика для 10 операций R5_PVV_request_*
        pvvMain.append("function makeR5Operation(fileName, opName) {\n");
        pvvMain.append("  const parsed = JSON.parse(open('./' + fileName));\n");
        pvvMain.append("  return function (data) {\n");
        pvvMain.append("    op(() => {\n");
        pvvMain.append("      check(parsed, { 'r5 json valid': (p) => p.payload === 'ok' });\n");
        pvvMain.append("      console.log('R5_EXEC=' + opName + '|LABEL=' + parsed.r5 + '|BOOT=' + (data ? data.bootTag : 'NO_DATA') + '|CNT=' + CNT[2]);\n");
        pvvMain.append("    });\n");
        pvvMain.append("  };\n");
        pvvMain.append("}\n");
        for (String lbl : r5Labels) {
            String opName = "R5_PVV_request_" + lbl;
            pvvMain.append("export const ").append(opName)
                    .append(" = makeR5Operation('r5_").append(lbl).append(".json', '").append(opName).append("');\n");
        }
        pvvMain.append("export default function (data) { R1_PVV_LOGA_search(data); }\n");
        pvvFiles.add(Map.of("path", "main.js", "content", pvvMain.toString()));
        assertThat(pvvFiles).hasSize(20);

        String pvvName = "PVV-" + UUID.randomUUID().toString().substring(0, 6);
        JsonNode savePvv = callToolViaMcp(rawToken, "k6lab_save_script", Map.of(
                "name", pvvName,
                "entrypoint", "main.js",
                "description", "Порт 18 операций PVV с нагружатора на k6",
                "comment", "20 файлов PVV одним вызовом",
                "files", pvvFiles
        ));
        assertThat(savePvv.path("result").path("isError").asBoolean()).isFalse();
        JsonNode pvvMeta = savePvv.path("result").path("structuredContent");
        assertThat(pvvMeta.path("filesCount").asInt()).isEqualTo(20);
        assertThat(pvvMeta.path("validForModel").asBoolean())
                .as("k6 inspect обязан пройти успешно со всеми 20 файлами и tlsAuth: %s", pvvMeta.path("invalidReason"))
                .isTrue();
        Set<String> detectedPvvOps = new HashSet<>();
        for (JsonNode opNode : pvvMeta.path("operations")) {
            detectedPvvOps.add(opNode.path("name").asText());
        }
        assertThat(detectedPvvOps)
                .hasSize(19) // 18 операций + default (без setup)
                .containsAll(r1Ops)
                .contains("R5_PVV_request_2_7_KB", "R5_PVV_request_1_7_MB", "default")
                .doesNotContain("setup", "options");

        long pvvScriptId = pvvMeta.path("scriptId").asLong();

        // Создаём открытый профиль нагрузки всех 18 операций БЕЗ поля enabled:true (ratePerSec=0.1 => 1 запрос в 10 с, duration='10m')
        List<Map<String, Object>> openOps = new ArrayList<>();
        for (String r1 : r1Ops) {
            openOps.add(Map.of("execFn", r1, "ratePerSec", 0.1, "slaPercentile", 95, "slaThresholdMs", 1500));
        }
        for (String lbl : r5Labels) {
            openOps.add(Map.of("execFn", "R5_PVV_request_" + lbl, "ratePerSec", 0.1, "slaPercentile", 95, "slaThresholdMs", 3000));
        }
        JsonNode saveOpenProf = callToolViaMcp(rawToken, "k6lab_save_load_profile", Map.of(
                "scriptId", pvvScriptId,
                "profileName", "PVV ID 271-288 Open 10s",
                "duration", "10m",
                "operations", openOps
        ));
        assertThat(saveOpenProf.path("result").path("isError").asBoolean()).isFalse();
        JsonNode openProfMeta = saveOpenProf.path("result").path("structuredContent");
        assertThat(openProfMeta.path("enabledOperationsCount").asInt()).isEqualTo(18);
        assertThat(openProfMeta.path("planOk").asBoolean())
                .as("План открытого профиля из 18 операций обязан быть валидным: %s", openProfMeta.path("planErrors"))
                .isTrue();
        long openProfId = openProfMeta.path("profileId").asLong();

        JsonNode getOpenCfg = callToolViaMcp(rawToken, "k6lab_get_load_config", Map.of(
                "scriptId", pvvScriptId,
                "profileId", openProfId
        ));
        JsonNode openK6Scenarios = getOpenCfg.path("result").path("structuredContent").path("k6Config").path("scenarios");
        assertThat(openK6Scenarios.size()).isEqualTo(18);
        assertThat(openK6Scenarios.path("R1_PVV_LOGA_search").path("executor").asText()).isEqualTo("constant-arrival-rate");
        assertThat(openK6Scenarios.path("R1_PVV_LOGA_search").path("rate").asInt()).isEqualTo(1);
        assertThat(openK6Scenarios.path("R1_PVV_LOGA_search").path("timeUnit").asText()).isEqualTo("10s");
        assertThat(openK6Scenarios.path("R1_PVV_LOGA_search").path("duration").asText()).isEqualTo("10m");

        // Создаём закрытый профиль с pacing 10 с (vus=2, pacingMs=10000, duration='10m') также без enabled:true
        List<Map<String, Object>> closedOps = new ArrayList<>();
        for (String r1 : r1Ops) {
            closedOps.add(Map.of("execFn", r1, "vus", 1, "pacingMs", 10_000));
        }
        for (String lbl : r5Labels) {
            closedOps.add(Map.of("execFn", "R5_PVV_request_" + lbl, "vus", 1, "pacingMs", 10_000));
        }
        JsonNode saveClosedProf = callToolViaMcp(rawToken, "k6lab_save_load_profile", Map.of(
                "scriptId", pvvScriptId,
                "profileName", "PVV ID 271-288 Closed Pacing 10s",
                "duration", "10m",
                "operations", closedOps
        ));
        assertThat(saveClosedProf.path("result").path("isError").asBoolean()).isFalse();
        JsonNode closedProfMeta = saveClosedProf.path("result").path("structuredContent");
        assertThat(closedProfMeta.path("planOk").asBoolean())
                .as("План закрытого профиля с pacing 10s обязан быть валидным: %s", closedProfMeta.path("planErrors"))
                .isTrue();
        long closedProfId = closedProfMeta.path("profileId").asLong();

        JsonNode getClosedCfg = callToolViaMcp(rawToken, "k6lab_get_load_config", Map.of(
                "scriptId", pvvScriptId,
                "profileId", closedProfId
        ));
        JsonNode closedR5Sc = getClosedCfg.path("result").path("structuredContent")
                .path("k6Config").path("scenarios").path("R5_PVV_request_1_7_MB");
        assertThat(closedR5Sc.path("executor").asText()).isEqualTo("constant-vus");
        assertThat(closedR5Sc.path("vus").asInt()).isEqualTo(1);
        assertThat(closedR5Sc.path("duration").asText()).isEqualTo("10m");
        assertThat(closedR5Sc.path("env").path("PACING_MS").asText()).isEqualTo("10000");

        // Отладка конкретной R5-операции по scriptId с вызовом setup()
        JsonNode pvvSandboxRun = callToolViaMcp(rawToken, "k6lab_run_sandbox", Map.of(
                "scriptId", pvvScriptId,
                "exec", "R5_PVV_request_1_7_MB"
        ));
        JsonNode pvvSandboxOut = pvvSandboxRun.path("result").path("structuredContent");
        assertThat(pvvSandboxOut.path("ok").asBoolean())
                .as("Отладка PVV R5_PVV_request_1_7_MB должна пройти успешно: %s", pvvSandboxOut)
                .isTrue();
        assertThat(pvvSandboxOut.path("output").toString())
                .contains("R5_EXEC=R5_PVV_request_1_7_MB|LABEL=1_7_MB|BOOT=PVV_SETUP_READY|CNT=019");
    }

    private static String[] generateTestMtlsPemAndPkcs8Key() throws Exception {
        KeyPairGenerator kpg = KeyPairGenerator.getInstance("RSA");
        kpg.initialize(2048);
        KeyPair kp = kpg.generateKeyPair();
        Instant now = Instant.now();
        X500Name dn = new X500Name("CN=gatm-client.pvv.local,O=k6-lab-test");
        JcaX509v3CertificateBuilder cb = new JcaX509v3CertificateBuilder(
                dn,
                BigInteger.valueOf(System.nanoTime()),
                Date.from(now.minus(1, ChronoUnit.HOURS)),
                Date.from(now.plus(365, ChronoUnit.DAYS)),
                dn,
                kp.getPublic()
        );
        ContentSigner signer = new JcaContentSignerBuilder("SHA256withRSA").build(kp.getPrivate());
        X509Certificate cert = new JcaX509CertificateConverter().getCertificate(cb.build(signer));
        Base64.Encoder mime = Base64.getMimeEncoder(64, "\n".getBytes(StandardCharsets.US_ASCII));
        String certPem = "-----BEGIN CERTIFICATE-----\n" + mime.encodeToString(cert.getEncoded()) + "\n-----END CERTIFICATE-----\n";
        String keyPem = "-----BEGIN PRIVATE KEY-----\n" + mime.encodeToString(kp.getPrivate().getEncoded()) + "\n-----END PRIVATE KEY-----\n";
        return new String[]{certPem, keyPem};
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

    @Test
    void mcpExportRunReportSupportsAllFormatsRangeSelectorsChartFiltersAndResources() throws Exception {
        prom.respond((q, t) -> {
            if (q.contains("histogram_quantile")) {
                return Map.of("work", 115.0);
            }
            if (q.contains("k6_iterations_total")) {
                return Map.of("work", 12.0);
            }
            if (q.contains("cpu")) {
                return Map.of("node-1", 48.5);
            }
            return Map.of("main", 10.0);
        });

        String suffix = UUID.randomUUID().toString().substring(0, 8);
        ScriptVersion ver = scriptService.createFromUpload(
                "mcp-export-" + suffix,
                "Тест экспорта отчётов через MCP",
                "main.js",
                new java.io.ByteArrayInputStream("""
                        import http from 'k6/http';
                        export function work() { http.get('http://localhost/ping'); }
                        export default function () { work(); }
                        """.getBytes(StandardCharsets.UTF_8)),
                "",
                "init"
        );
        LoadForm lf = new LoadForm();
        LoadForm.OpForm op = new LoadForm.OpForm();
        op.setName("work");
        op.setExecFn("work");
        op.setRatePerSec(12.0);
        op.setExpectedDurationSec(0.1);
        op.setSlaPercentile(95);
        op.setSlaThresholdMs(300.0);
        op.setMaxErrorPct(1.0);
        lf.getOps().add(op);
        loadService.save(ver.getScriptId(), lf);
        chartStore.save(ver.getScriptId(), null, "CPU узлов",
                List.of(new ChartTemplateStore.Query("avg by (instance) (cpu_usage)", "{{instance}}")),
                "%", true, Map.of(), "mcp-it");

        Generator gen = new Generator();
        gen.setName("mcp-rep-gen-" + suffix);
        gen.setHost("127.0.0.1");
        gen.setInstallDir("/opt/k6-agent");
        gen.setServerUrl("ws://127.0.0.1:1/agent/ws");
        gen.setStatus(Generator.Status.INSTALLING);
        gen = generatorRepo.save(gen);

        Instant t0 = Instant.now().minusSeconds(1800).truncatedTo(ChronoUnit.SECONDS);
        int stepSec = 150;
        Run run = runService.create(new RunService.CreateRequest(
                ver.getScriptId(),
                List.of(new RunService.GeneratorSel(gen.getId(), 1)),
                Run.FailurePolicy.CONTINUE,
                60
        ));
        runService.update(run.getId(), r -> {
            r.setStatus(RunStatus.FINISHED);
            r.setStartedAt(t0);
            r.setPlannedStartAt(t0);
            r.setFinishedAt(t0.plusSeconds(3L * stepSec));
            r.setConclusion("Нагрузка выдерживается");
            r.setConclusionComment("Потерь и превышений SLA не зафиксировано.");
        });
        for (int i = 1; i <= 3; i++) {
            Instant ramp = t0.plusSeconds((long) (i - 1) * stepSec);
            jdbc.update("insert into run_step (run_id, step_no, label, level_pct, ramp_start_at, hold_start_at, hold_end_at) values (?,?,?,?,?,?,?)",
                    run.getId(), i, "Ступень " + i, 100.0 + 25.0 * (i - 1),
                    java.sql.Timestamp.from(ramp),
                    java.sql.Timestamp.from(ramp.plusSeconds(30)),
                    java.sql.Timestamp.from(ramp.plusSeconds(stepSec)));
        }
        long runId = run.getId();

        String viewerTok = apiTokens.create(engineerUsername, "Report Viewer", Role.VIEWER, 7).rawToken();
        String userTok = apiTokens.create(engineerUsername, "Report Engineer", Role.USER, 7).rawToken();

        // 1. Выгрузка Word (.docx) по плато удержания ступени #2 (stepNo=2, stepHoldOnly=true) с фильтром разделов и категорий графиков
        JsonNode docxResp = callToolViaMcp(viewerTok, "k6lab_export_run_report", Map.ofEntries(
                Map.entry("runId", runId),
                Map.entry("format", "docx"),
                Map.entry("stepNo", 2),
                Map.entry("stepHoldOnly", true),
                Map.entry("customTitle", "Отчёт по ступени 2"),
                Map.entry("sections", List.of("summary", "steps", "charts")),
                Map.entry("chartCategories", List.of("k6", "custom")),
                Map.entry("timeAxis", "abs"),
                Map.entry("warmup", "skip"),
                Map.entry("sortBy", "MAX"),
                Map.entry("sortDir", "DESC")
        ));
        assertThat(docxResp.path("result").path("isError").asBoolean()).isFalse();
        JsonNode docxMeta = json.readTree(docxResp.path("result").path("content").get(0).path("text").asText());
        assertThat(docxMeta.path("ok").asBoolean()).isTrue();
        assertThat(docxMeta.path("format").asText()).isEqualTo("docx");
        assertThat(docxMeta.path("reportWindow").path("startOffsetSec").asLong()).isEqualTo(180L);
        assertThat(docxMeta.path("reportWindow").path("durationSec").asLong()).isEqualTo(120L);
        assertThat(docxMeta.path("includedSections")).extracting(JsonNode::asText)
                .containsExactly("summary", "steps", "charts");

        // EmbeddedResource blob (content[1]) + structuredContent.contentBase64 содержат валидный ZIP/DOCX (PK\x03\x04)
        String docxBlob = docxResp.path("result").path("content").get(1).path("resource").path("blob").asText();
        assertThat(docxBlob).isNotBlank();
        byte[] docxBytes = Base64.getDecoder().decode(docxBlob);
        assertThat(docxBytes.length).isGreaterThan(1000);
        assertThat(docxBytes[0]).isEqualTo((byte) 'P');
        assertThat(docxBytes[1]).isEqualTo((byte) 'K');
        assertThat(docxResp.path("result").path("structuredContent").path("contentBase64").asText()).isEqualTo(docxBlob);

        // HTTP downloadPath отдаёт тот же DOCX по Bearer-токену без браузерной сессии
        String downloadPath = docxMeta.path("downloadPath").asText();
        byte[] httpDocxBytes = mvc.perform(get(java.net.URI.create(downloadPath))
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + viewerTok))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsByteArray();
        assertThat(httpDocxBytes[0]).isEqualTo((byte) 'P');
        assertThat(httpDocxBytes[1]).isEqualTo((byte) 'K');

        // 2. Выгрузка PDF с пресетом padding_5m («Фон до и после ±5 мин»)
        JsonNode pdfResp = callToolViaMcp(viewerTok, "k6lab_export_run_report", Map.of(
                "runId", runId,
                "format", "pdf",
                "rangePreset", "padding_5m"
        ));
        assertThat(pdfResp.path("result").path("isError").asBoolean()).isFalse();
        JsonNode pdfMeta = json.readTree(pdfResp.path("result").path("content").get(0).path("text").asText());
        assertThat(pdfMeta.path("reportWindow").path("startOffsetSec").asLong()).isEqualTo(-300L);
        assertThat(pdfMeta.path("reportWindow").path("endOffsetSec").asLong()).isEqualTo(300L);
        byte[] pdfBytes = Base64.getDecoder().decode(
                pdfResp.path("result").path("content").get(1).path("resource").path("blob").asText());
        assertThat(new String(pdfBytes, 0, 5, StandardCharsets.US_ASCII)).isEqualTo("%PDF-");

        // 3. Выгрузка HTML по локальному диапазону времени (YYYY-MM-DD HH:mm:ss) с фильтром onlyCharts
        java.time.format.DateTimeFormatter localFmt = java.time.format.DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss")
                .withZone(java.time.ZoneId.systemDefault());
        String localStart = localFmt.format(t0.plusSeconds(60));
        String localEnd = localFmt.format(t0.plusSeconds(360));
        JsonNode htmlResp = callToolViaMcp(viewerTok, "k6lab_export_run_report", Map.of(
                "runId", runId,
                "format", "html",
                "startIso", localStart,
                "endIso", localEnd,
                "customTitle", "HTML-выгрузка окна",
                "onlyCharts", List.of("CPU")
        ));
        assertThat(htmlResp.path("result").path("isError").asBoolean()).isFalse();
        String htmlContent = htmlResp.path("result").path("structuredContent").path("content").asText();
        assertThat(htmlContent).contains("HTML-выгрузка окна").contains("CPU узлов");

        // 4. Режимы url_only, md и json + RBAC на persistSettings
        JsonNode urlOnlyResp = callToolViaMcp(viewerTok, "k6lab_export_run_report", Map.of(
                "runId", runId,
                "format", "pdf",
                "delivery", "url_only",
                "fromStepNo", 1,
                "toStepNo", 2
        ));
        assertThat(urlOnlyResp.path("result").path("isError").asBoolean()).isFalse();
        assertThat(urlOnlyResp.path("result").path("content")).hasSize(1);
        assertThat(urlOnlyResp.path("result").path("structuredContent").path("includedInline").asBoolean()).isFalse();

        JsonNode viewerPersistDenied = callToolViaMcp(viewerTok, "k6lab_export_run_report", Map.of(
                "runId", runId,
                "format", "md",
                "stepNo", 3,
                "persistSettings", true
        ));
        assertThat(viewerPersistDenied.path("result").path("isError").asBoolean()).isTrue();

        JsonNode userPersistOk = callToolViaMcp(userTok, "k6lab_export_run_report", Map.of(
                "runId", runId,
                "format", "md",
                "stepNo", 3,
                "stepHoldOnly", true,
                "customTitle", "Закреплённое окно ступени 3",
                "persistSettings", true
        ));
        assertThat(userPersistOk.path("result").path("isError").asBoolean()).isFalse();
        assertThat(userPersistOk.path("result").path("content").get(0).path("text").asText())
                .contains("Закреплённое окно ступени 3");

        // После persistSettings=true чтение результатов без параметров использует сохранённое окно ступени 3 (startOffsetSec = 330)
        JsonNode savedResults = callToolViaMcp(viewerTok, "k6lab_get_run_results", Map.of("runId", runId));
        JsonNode savedResultsJson = json.readTree(savedResults.path("result").path("content").get(0).path("text").asText());
        assertThat(savedResultsJson.path("reportWindow").path("startOffsetSec").asLong()).isEqualTo(330L);

        // 5. MCP resources/read поддерживает бинарные report.docx и report.pdf
        JsonNode resDocx = mcpRpc(viewerTok, Map.of(
                "jsonrpc", "2.0",
                "id", 77,
                "method", "resources/read",
                "params", Map.of("uri", "k6lab://runs/" + runId + "/report.docx")
        ));
        byte[] resDocxBytes = Base64.getDecoder().decode(resDocx.path("result").path("contents").get(0).path("blob").asText());
        assertThat(resDocxBytes[0]).isEqualTo((byte) 'P');
        assertThat(resDocxBytes[1]).isEqualTo((byte) 'K');

        // 6. Выгрузка промежуточного отчёта через MCP прямо во время выполнения прогона (RUNNING, finishedAt == null)
        Run liveRun = runService.create(new RunService.CreateRequest(
                ver.getScriptId(),
                List.of(new RunService.GeneratorSel(gen.getId(), 1)),
                Run.FailurePolicy.CONTINUE,
                60
        ));
        Instant liveStart = Instant.now().minusSeconds(420).truncatedTo(ChronoUnit.SECONDS);
        runService.update(liveRun.getId(), r -> {
            r.setStatus(RunStatus.RUNNING);
            r.setStartedAt(liveStart);
            r.setPlannedStartAt(liveStart);
            r.setFinishedAt(null);
        });
        jdbc.update("insert into run_step (run_id, step_no, label, level_pct, ramp_start_at, hold_start_at, hold_end_at) values (?,?,?,?,?,?,?)",
                liveRun.getId(), 1, "Ступень 1", 100.0,
                java.sql.Timestamp.from(liveStart),
                java.sql.Timestamp.from(liveStart.plusSeconds(30)),
                java.sql.Timestamp.from(liveStart.plusSeconds(210)));

        JsonNode liveDocxResp = callToolViaMcp(viewerTok, "k6lab_export_run_report", Map.of(
                "runId", liveRun.getId(),
                "format", "docx",
                "stepNo", 1,
                "stepHoldOnly", true
        ));
        assertThat(liveDocxResp.path("result").path("isError").asBoolean()).isFalse();
        byte[] liveDocxBytes = Base64.getDecoder().decode(
                liveDocxResp.path("result").path("content").get(1).path("resource").path("blob").asText());
        assertThat(liveDocxBytes[0]).isEqualTo((byte) 'P');
        assertThat(liveDocxBytes[1]).isEqualTo((byte) 'K');

        JsonNode liveMdResp = callToolViaMcp(viewerTok, "k6lab_export_run_report", Map.of(
                "runId", liveRun.getId(),
                "format", "md"
        ));
        assertThat(liveMdResp.path("result").path("isError").asBoolean()).isFalse();
        assertThat(liveMdResp.path("result").path("content").get(0).path("text").asText())
                .contains("Предварительный отчёт")
                .contains("Выполняется (срез на");
    }
}
