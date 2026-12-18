package ru.k6lab.server.mcp;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.data.domain.Page;
import org.springframework.data.domain.PageRequest;
import org.springframework.data.domain.Sort;
import org.springframework.stereotype.Service;
import ru.k6lab.core.k6config.ConfigDuration;
import ru.k6lab.core.k6config.ProfileConverter;
import ru.k6lab.core.model.OperationSpec;
import ru.k6lab.core.runstate.RunStatus;
import ru.k6lab.core.script.ScriptAnalyzer;
import ru.k6lab.core.util.ZipUtil;
import ru.k6lab.server.api.DashboardApiController;
import ru.k6lab.server.api.ScriptApiController;
import ru.k6lab.server.audit.AuditLog;
import ru.k6lab.server.audit.AuditLogRepository;
import ru.k6lab.server.audit.AuditService;
import ru.k6lab.server.common.Hashes;
import ru.k6lab.server.generator.Generator;
import ru.k6lab.server.generator.GeneratorRepository;
import ru.k6lab.server.generator.GeneratorView;
import ru.k6lab.server.generator.GeneratorViewService;
import ru.k6lab.server.git.GitRepo;
import ru.k6lab.server.git.GitRepoService;
import ru.k6lab.server.load.LoadForm;
import ru.k6lab.server.load.LoadJson;
import ru.k6lab.server.load.LoadOperation;
import ru.k6lab.server.load.LoadProfileStore;
import ru.k6lab.server.load.LoadService;
import ru.k6lab.server.load.RunPlan;
import ru.k6lab.server.load.RunPlanner;
import ru.k6lab.server.mcp.McpSchema.CallContext;
import ru.k6lab.server.mcp.McpSchema.PromptArg;
import ru.k6lab.server.mcp.McpSchema.PromptSpec;
import ru.k6lab.server.mcp.McpSchema.ToolSpec;
import ru.k6lab.server.metrics.PrometheusClient;
import ru.k6lab.server.metrics.PrometheusSources;
import ru.k6lab.server.result.ChartStyle;
import ru.k6lab.server.result.ChartTemplateController;
import ru.k6lab.server.result.ChartTemplateStore;
import ru.k6lab.server.result.ChartVariableStore;
import ru.k6lab.server.result.CustomChartService;
import ru.k6lab.server.result.ReportConfig;
import ru.k6lab.server.result.ReportFormat;
import ru.k6lab.server.result.ReportService;
import ru.k6lab.server.result.ResultData;
import ru.k6lab.server.result.RunComparisonService;
import ru.k6lab.server.result.StepResultService;
import ru.k6lab.server.run.K6Flag;
import ru.k6lab.server.run.Run;
import ru.k6lab.server.run.RunLogService;
import ru.k6lab.server.run.RunOrchestrator;
import ru.k6lab.server.run.RunService;
import ru.k6lab.server.run.RunSnapshot;
import ru.k6lab.server.run.RunStep;
import ru.k6lab.server.run.RunViewService;
import ru.k6lab.server.schedule.ScheduleGuardService;
import ru.k6lab.server.schedule.ScheduledRunService;
import ru.k6lab.server.schedule.ScheduledRunStore;
import ru.k6lab.server.script.SandboxService;
import ru.k6lab.server.script.Script;
import ru.k6lab.server.script.ScriptService;
import ru.k6lab.server.script.ScriptVersion;
import ru.k6lab.server.settings.SettingsService;
import ru.k6lab.server.testdata.ScriptDataFile;
import ru.k6lab.server.user.Role;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.URLEncoder;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collection;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.regex.Pattern;
import java.util.stream.Stream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

import static ru.k6lab.server.mcp.McpSchema.optBool;
import static ru.k6lab.server.mcp.McpSchema.optDouble;
import static ru.k6lab.server.mcp.McpSchema.optDoubleMap;
import static ru.k6lab.server.mcp.McpSchema.optInt;
import static ru.k6lab.server.mcp.McpSchema.optLong;
import static ru.k6lab.server.mcp.McpSchema.optLongList;
import static ru.k6lab.server.mcp.McpSchema.optStr;
import static ru.k6lab.server.mcp.McpSchema.optStrList;
import static ru.k6lab.server.mcp.McpSchema.optStrMap;
import static ru.k6lab.server.mcp.McpSchema.reqLong;
import static ru.k6lab.server.mcp.McpSchema.reqStr;
import static ru.k6lab.server.mcp.McpSchema.schema;

/**
 * Каталог встроенных MCP-инструментов, ресурсов и промптов k6-lab.
 * Все операции выполняются в контексте аутентифицированного пользователя/токена с проверкой ролей и записью аудита.
 */
@Service
public class McpToolService {

    public static final String CAT_ANALYTICS = "analytics";
    public static final String CAT_RUNS = "runs";
    public static final String CAT_CONSTRUCTOR = "constructor";
    public static final String CAT_INFRA = "infra";

    private static final ObjectMapper MAPPER = new ObjectMapper()
            .findAndRegisterModules()
            .disable(com.fasterxml.jackson.databind.SerializationFeature.WRITE_DATES_AS_TIMESTAMPS);

    private final RunService runs;
    private final RunViewService runViews;
    private final RunOrchestrator orchestrator;
    private final RunLogService runLogs;
    private final RunPlanner planner;
    private final ScriptService scripts;
    private final GitRepoService gitRepos;
    private final SandboxService sandbox;
    private final LoadService load;
    private final LoadProfileStore profileStore;
    private final StepResultService results;
    private final RunComparisonService comparison;
    private final ReportService reports;
    private final ChartTemplateStore chartTemplates;
    private final ChartVariableStore chartVariables;
    private final ScheduledRunService schedule;
    private final ScheduleGuardService guards;
    private final GeneratorViewService generatorViews;
    private final GeneratorRepository generatorRepo;
    private final PrometheusClient prom;
    private final PrometheusSources promSources;
    private final SettingsService settings;
    private final AuditLogRepository auditRepo;
    private final AuditService audit;

    private final List<ToolSpec> tools;
    private final Map<String, ToolSpec> toolMap;
    private final List<PromptSpec> prompts;

    public McpToolService(RunService runs,
                          RunViewService runViews,
                          RunOrchestrator orchestrator,
                          RunLogService runLogs,
                          RunPlanner planner,
                          ScriptService scripts,
                          GitRepoService gitRepos,
                          SandboxService sandbox,
                          LoadService load,
                          LoadProfileStore profileStore,
                          StepResultService results,
                          RunComparisonService comparison,
                          ReportService reports,
                          ChartTemplateStore chartTemplates,
                          ChartVariableStore chartVariables,
                          ScheduledRunService schedule,
                          ScheduleGuardService guards,
                          GeneratorViewService generatorViews,
                          GeneratorRepository generatorRepo,
                          PrometheusClient prom,
                          PrometheusSources promSources,
                          SettingsService settings,
                          AuditLogRepository auditRepo,
                          AuditService audit) {
        this.runs = runs;
        this.runViews = runViews;
        this.orchestrator = orchestrator;
        this.runLogs = runLogs;
        this.planner = planner;
        this.scripts = scripts;
        this.gitRepos = gitRepos;
        this.sandbox = sandbox;
        this.load = load;
        this.profileStore = profileStore;
        this.results = results;
        this.comparison = comparison;
        this.reports = reports;
        this.chartTemplates = chartTemplates;
        this.chartVariables = chartVariables;
        this.schedule = schedule;
        this.guards = guards;
        this.generatorViews = generatorViews;
        this.generatorRepo = generatorRepo;
        this.prom = prom;
        this.promSources = promSources;
        this.settings = settings;
        this.auditRepo = auditRepo;
        this.audit = audit;

        this.tools = buildTools();
        Map<String, ToolSpec> m = new LinkedHashMap<>();
        for (ToolSpec t : this.tools) {
            m.put(t.name(), t);
        }
        this.toolMap = Map.copyOf(m);
        this.prompts = buildPrompts();
    }

    public List<ToolSpec> allTools() {
        return tools;
    }

    public List<ToolSpec> toolsForRole(Role role) {
        return tools.stream()
                .filter(t -> ApiTokenService.roleRank(role) >= ApiTokenService.roleRank(t.minRole()))
                .toList();
    }

    public Optional<ToolSpec> findTool(String name) {
        return name == null ? Optional.empty() : Optional.ofNullable(toolMap.get(name));
    }

    public List<PromptSpec> allPrompts() {
        return prompts;
    }

    public Optional<PromptSpec> findPrompt(String name) {
        if (name == null) return Optional.empty();
        return prompts.stream().filter(p -> p.name().equals(name)).findFirst();
    }

    // ==================== MCP Resources ====================

    public List<Map<String, Object>> listResources() {
        return List.of(
                Map.of(
                        "uri", "k6lab://status/overview",
                        "name", "Сводка стенда k6-lab",
                        "description", "Текущие активные прогоны, свободные генераторы, расписание и статус источников Prometheus",
                        "mimeType", "application/json"
                ),
                Map.of(
                        "uri", "k6lab://guide/conventions",
                        "name", "Справочник скриптов, профилей нагрузки и PromQL-макросов k6-lab",
                        "description", "Правила экспорта функций k6, макросы $RUN_ID и {step_range}, режимы агрегации ступеней WORST/AVG/P95/LAST и сдвиг окна отчёта",
                        "mimeType", "text/markdown"
                )
        );
    }

    public List<Map<String, Object>> listResourceTemplates() {
        return List.of(
                Map.of(
                        "uriTemplate", "k6lab://scripts/{scriptId}",
                        "name", "Карточка и исходный код скрипта k6",
                        "description", "Метаданные скрипта, операции, профили нагрузки и код файлов активной версии",
                        "mimeType", "application/json"
                ),
                Map.of(
                        "uriTemplate", "k6lab://runs/{runId}/report.md",
                        "name", "Markdown-отчёт нагрузочного прогона",
                        "description", "Полный текстовый отчёт по ступеням, SLA, кастомным метрикам Prometheus и выводу инженера",
                        "mimeType", "text/markdown"
                ),
                Map.of(
                        "uriTemplate", "k6lab://runs/{runId}/report.html",
                        "name", "HTML-отчёт нагрузочного прогона со встроенными графиками",
                        "description", "Самодостаточный HTML-отчёт с таблицами ступеней, SLA и PNG-графиками",
                        "mimeType", "text/html"
                ),
                Map.of(
                        "uriTemplate", "k6lab://runs/{runId}/report.docx",
                        "name", "Word-отчёт (.docx) нагрузочного прогона",
                        "description", "Готовый документ Microsoft Word (.docx) с таблицами SLA и графиками (base64 blob)",
                        "mimeType", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                ),
                Map.of(
                        "uriTemplate", "k6lab://runs/{runId}/report.pdf",
                        "name", "PDF-отчёт нагрузочного прогона",
                        "description", "Готовый PDF-документ отчёта со встроенными шрифтами и графиками (base64 blob)",
                        "mimeType", "application/pdf"
                )
        );
    }

    public Map<String, Object> readResource(String uri, CallContext ctx) throws Exception {
        if ("k6lab://status/overview".equals(uri)) {
            String json = MAPPER.writerWithDefaultPrettyPrinter().writeValueAsString(overviewTool(MAPPER.createObjectNode(), ctx));
            return Map.of("contents", List.of(Map.of("uri", uri, "mimeType", "application/json", "text", json)));
        }
        if ("k6lab://guide/conventions".equals(uri)) {
            return Map.of("contents", List.of(Map.of("uri", uri, "mimeType", "text/markdown", "text", conventionsMarkdown())));
        }
        if (uri != null && uri.startsWith("k6lab://scripts/")) {
            long sid = Long.parseLong(uri.substring("k6lab://scripts/".length()).trim());
            var node = MAPPER.createObjectNode().put("scriptId", sid).put("includeSource", true);
            String json = MAPPER.writerWithDefaultPrettyPrinter().writeValueAsString(getScriptTool(node));
            return Map.of("contents", List.of(Map.of("uri", uri, "mimeType", "application/json", "text", json)));
        }
        if (uri != null && uri.startsWith("k6lab://runs/")) {
            String rest = uri.substring("k6lab://runs/".length()).trim();
            int slash = rest.indexOf('/');
            if (slash > 0) {
                long rid = Long.parseLong(rest.substring(0, slash).trim());
                String leaf = rest.substring(slash + 1).trim();
                return switch (leaf) {
                    case "report.md" -> Map.of("contents", List.of(Map.of(
                            "uri", uri, "mimeType", "text/markdown",
                            "text", reports.renderMarkdown(rid, null, null, null))));
                    case "report.html" -> Map.of("contents", List.of(Map.of(
                            "uri", uri, "mimeType", "text/html",
                            "text", reports.renderHtml(rid))));
                    case "report.docx" -> Map.of("contents", List.of(Map.of(
                            "uri", uri,
                            "mimeType", "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                            "blob", Base64.getEncoder().encodeToString(reports.renderDocx(rid)))));
                    case "report.pdf" -> Map.of("contents", List.of(Map.of(
                            "uri", uri, "mimeType", "application/pdf",
                            "blob", Base64.getEncoder().encodeToString(reports.renderPdf(rid)))));
                    default -> throw new IllegalArgumentException("Ресурс не найден: " + uri);
                };
            }
        }
        throw new IllegalArgumentException("Ресурс не найден: " + uri);
    }

    private static String conventionsMarkdown() {
        return """
                # Правила проектирования тестов и PromQL в k6-lab

                1. **Операции скрипта (`export function <opName>()`)**:
                   - Каждая бизнес-операция оформляется отдельной экспортируемой функцией `export function myOp() { ... }`.
                   - Опции нагрузки (`export const options = ...`) в коде задавать не нужно — `k6-lab` генерирует `scenarios`, распределение сегментов между генераторами и теги `test_run_id` автоматически из конструктора нагрузки или профиля.
                2. **Профили нагрузки и поиск максимума**:
                   - Базовая нагрузка хранит общие `env`, прогрев (`warmupDuration`), правила автостопа и SLA.
                   - Именованные профили (`ST 100%`, `Поиск максимума 50-250%` и т.д.) задают конкретные ступени и интенсивности операций (`ratePerSec`, `executor`).
                3. **Кастомные проверки SLA / автостопа и графики отчёта (PromQL)**:
                   - Поддерживаются макросы `$RUN_ID` (ID запуска), `{step_range}` (фактическая длительность текущей ступени, например `300s`, для точного среднего `rate(metric[{step_range}])`), а также переменные графиков скрипта `$VAR` / `${VAR}`.
                   - Способ расчёта метрики за ступень (`agg`): `WORST` (худшая точка), `AVG` (среднее за ступень), `P95` (95-й перцентиль), `LAST` (значение на конец ступени).
                   - `sourceId`: `null`/`0` — основной Prometheus стенда; `> 0` — дополнительный источник Prometheus/VictoriaMetrics из настроек.
                4. **Окно отчёта (`startOffsetSec` / `endOffsetSec`)**:
                   - Положительный `startOffsetSec` (например `+120`) и отрицательный `endOffsetSec` (например `-300`) подрезают шумный старт или аварийный хвост при расчёте SLA ступеней и графиков без изменения исходного `run_result` в БД.
                   - Отрицательный `startOffsetSec` и положительный `endOffsetSec` расширяют графики наружу для показа фона до теста и остывания после теста.
                """;
    }

    // ==================== MCP Prompts ====================

    private List<PromptSpec> buildPrompts() {
        return List.of(
                new PromptSpec(
                        "analyze-run",
                        "Глубокий анализ нагрузочного прогона",
                        "Проверить SLA ступеней, точку деградации, логи ошибок, кастомные метрики Prometheus и подготовить вывод инженера",
                        List.of(
                                new PromptArg("runId", "ID запуска в k6-lab", true),
                                new PromptArg("saveConclusion", "Сохранить ли готовый вывод в карточку запуска (true/false)", false)
                        ),
                        args -> {
                            String rid = optStr(args, "runId");
                            boolean save = optBool(args, "saveConclusion", false);
                            return "Проведи полный инженерный разбор нагрузочного прогона #" + (rid != null ? rid : "<runId>") + " в k6-lab:\n" +
                                    "1. Вызови `k6lab_get_run` и `k6lab_get_run_results` для прогона #" + (rid != null ? rid : "<runId>") + ".\n" +
                                    "2. Если у прогона есть `baselineRunId`, вызови `k6lab_compare_runs` для сравнения с эталоном.\n" +
                                    "3. Проверь ошибки в логах генераторов через `k6lab_get_run_logs` (с фильтром `level=\"ERROR\"` и общим хвостом).\n" +
                                    "4. При необходимости проверь дополнительные PromQL-метрики инфраструктуры через `k6lab_query_prometheus`.\n" +
                                    "5. Сформулируй чёткий инженерный вердикт (подтверждённый максимум, узкое место, динамика p95/p99 и ошибок)" +
                                    (save ? " и запиши его в прогон через `k6lab_save_run_conclusion`." : ".");
                        }
                ),
                new PromptSpec(
                        "author-k6-script",
                        "Разработка и отладка скрипта k6 в песочнице",
                        "Создать скрипт k6 под стандарты k6-lab, проверить его в песочнице и настроить профиль нагрузки",
                        List.of(
                                new PromptArg("goal", "Описание тестируемого API / сценария и целевых RPS / SLA", true)
                        ),
                        args -> {
                            String goal = optStr(args, "goal");
                            return "Создай и отладь нагрузочный тест в k6-lab для задачи: " + (goal != null ? goal : "<описание>") + "\n" +
                                    "1. Оформи каждую операцию как `export function <opName>()` без жёстко зашитого `options.scenarios`.\n" +
                                    "2. Сначала прогони код через `k6lab_run_sandbox` (1 VU, 1-2 итерации) и убедись, что `exitCode == 0` и нет ошибок.\n" +
                                    "3. Сохрани скрипт через `k6lab_save_script` и настрой базовую нагрузку и профиль через `k6lab_save_load_profile`.";
                        }
                ),
                new PromptSpec(
                        "compare-with-baseline",
                        "Регрессионное сравнение прогона с эталоном",
                        "Сравнить результаты прогона с эталонным запуском (Baseline) и историческим трендом скрипта",
                        List.of(new PromptArg("runId", "ID проверяемого запуска", true)),
                        args -> {
                            String rid = optStr(args, "runId");
                            return "Выполни регрессионный анализ запуска #" + (rid != null ? rid : "<runId>") + ":\n" +
                                    "1. Получи карточку запуска `k6lab_get_run` и вызови `k6lab_compare_runs` с `runIds: [" + (rid != null ? rid : "0") + "]` (эталон подтянется автоматически).\n" +
                                    "2. Вызови `k6lab_get_script_trends` для оценки динамики по последним прогонам профиля.\n" +
                                    "3. Выдели операции с ростом задержек p95/p99, ростом ошибок или снижением пропускной способности.";
                        }
                )
        );
    }

    // ==================== All 27 MCP Tools ====================

    private List<ToolSpec> buildTools() {
        List<ToolSpec> list = new ArrayList<>();

        // -------------------- 1. АНАЛИТИКА И ОТЧЁТЫ --------------------

        list.add(new ToolSpec(
                "k6lab_overview",
                CAT_ANALYTICS,
                "Сводка стенда k6-lab",
                "Возвращает общую картину стенда: активные и недавние запуски, количество скриптов, статус генераторов (свободны/заняты/офлайн), очередь расписания и подключённые источники Prometheus.",
                Role.VIEWER, true, false, true,
                schema().build(),
                Map.of(),
                this::overviewTool
        ));

        List<String> runStatusEnum = Stream.concat(
                Arrays.stream(RunStatus.values()).map(Enum::name),
                Stream.of("STOPPED", "CANCELLED")
        ).distinct().toList();

        list.add(new ToolSpec(
                "k6lab_list_runs",
                CAT_ANALYTICS,
                "Список и поиск запусков",
                "Поиск нагрузочных прогонов с фильтрацией по скрипту, статусу (QUEUED, PREPARING, RUNNING, STOPPING, FINISHED, FAILED, ABORTED), группе или текстовому запросу.",
                Role.VIEWER, true, false, true,
                schema()
                        .integer("scriptId", "Фильтр по ID скрипта (необязательно)", false)
                        .strEnum("status", "Фильтр по точному статусу запуска", runStatusEnum, false)
                        .str("group", "Группа фильтра (active, finished, failed, baseline)", false)
                        .str("query", "Поиск по названию скрипта, профиля или ID", false)
                        .integer("page", "Номер страницы с 0 (по умолчанию 0)", false)
                        .integer("size", "Размер страницы 1..100 (по умолчанию 20)", false)
                        .build(),
                Map.of("size", 10),
                (args, ctx) -> {
                    Long scriptId = optLong(args, "scriptId");
                    String stRaw = optStr(args, "status");
                    RunStatus st = parseMcpRunStatus(stRaw);
                    String group = optStr(args, "group");
                    String q = optStr(args, "query");
                    int page = optInt(args, "page", 0, 0, 10_000);
                    int size = optInt(args, "size", 20, 1, 100);
                    Page<Run> p = runs.searchFiltered(scriptId, st, group, q, page, size);
                    List<Run> activeList = runs.activeAndQueuedRuns().stream()
                            .filter(r -> scriptId == null || scriptId.equals(r.getScriptId()))
                            .sorted(Comparator.comparing(Run::getId).reversed())
                            .toList();
                    List<Map<String, Object>> active = runViews.views(activeList).stream()
                            .map(DashboardApiController::toRunViewDto)
                            .toList();
                    Map<String, Object> out = new LinkedHashMap<>();
                    out.put("activeRuns", active);
                    out.put("items", p.getContent().stream().map(DashboardApiController::toRunSummaryDto).toList());
                    out.put("counts", runs.groupCounts(scriptId));
                    out.put("page", p.getNumber());
                    out.put("size", p.getSize());
                    out.put("totalElements", p.getTotalElements());
                    out.put("totalPages", p.getTotalPages());
                    return out;
                }
        ));

        list.add(new ToolSpec(
                "k6lab_get_run",
                CAT_ANALYTICS,
                "Детали запуска и снимок параметров",
                "Возвращает полную карточку запуска: статус, тайминги, ступени, переменные окружения, операции, правила кастомных проверок SLA/автостопа, статистику генераторов, ссылку в Grafana и ID эталона (baselineRunId).",
                Role.VIEWER, true, false, true,
                schema()
                        .integer("runId", "ID запуска", true)
                        .bool("includeK6Config", "Включить ли полный сгенерированный JSON-конфиг k6 (по умолчанию false)", false)
                        .build(),
                Map.of("runId", 1),
                (args, ctx) -> {
                    long id = reqLong(args, "runId");
                    boolean incCfg = optBool(args, "includeK6Config", false);
                    RunViewService.RunView rv = runViews.view(id);
                    Run r = rv.run();
                    Map<String, Object> runDto = DashboardApiController.toRunViewDto(rv);
                    runDto.put("initSec", r.getInitSec());
                    runDto.put("k6Flags", r.getRequest() != null ? r.getRequest().get("k6Flags") : null);
                    runDto.put("baselineRunId", runs.findBaselineRunId(r));
                    runDto.put("isExternallyControlled", rv.canControl());

                    Map<String, Object> out = new LinkedHashMap<>();
                    out.put("run", runDto);
                    out.put("conclusion", r.getConclusion());
                    out.put("conclusionComment", r.getConclusionComment());
                    out.put("reportConfig", ReportConfig.fromRun(r).toMap());
                    out.put("steps", rv.steps());
                    out.put("snapshot", rv.snapshot());
                    out.put("envRows", ReportFormat.envRows(rv.snapshot().env(), r.getK6Config()));
                    out.put("customChecksConfig", results.getEffectiveCustomChecks(r, rv.snapshot()).stream().map(cc -> {
                        Map<String, Object> cm = new LinkedHashMap<>();
                        cm.put("name", cc.name());
                        cm.put("promql", cc.promql());
                        cm.put("thresholdText", cc.observationOnly() ? "—" : cc.formatThreshold());
                        cm.put("stepSla", cc.stepSla());
                        cm.put("autoStop", cc.autoStop());
                        cm.put("agg", cc.normalizedAgg());
                        cm.put("aggTitle", cc.aggTitle());
                        cm.put("sourceId", cc.sourceId());
                        return cm;
                    }).toList());
                    out.put("generators", rv.generators().stream().map(gv -> {
                        Map<String, Object> gm = new LinkedHashMap<>();
                        gm.put("generatorId", gv.rg().getGeneratorId());
                        gm.put("generatorName", gv.rg().getGeneratorName());
                        gm.put("status", gv.rg().getStatus().name());
                        gm.put("exitCode", gv.rg().getExitCode());
                        gm.put("segment", gv.rg().segment());
                        gm.put("cpu", gv.cpu());
                        gm.put("memPct", gv.memPct());
                        gm.put("cpuHot", gv.cpuHot());
                        gm.put("offline", gv.offline());
                        gm.put("vus", gv.live() != null ? gv.live().vus() : gv.rg().getLastVus());
                        gm.put("iterations", gv.live() != null ? gv.live().iterations() : gv.rg().getLastIterations());
                        gm.put("dropped", gv.live() != null ? gv.live().dropped() : gv.rg().getLastDropped());
                        return gm;
                    }).toList());
                    if (incCfg) {
                        out.put("k6Config", r.getK6Config());
                    }
                    return out;
                }
        ));

        list.add(new ToolSpec(
                "k6lab_get_run_results",
                CAT_ANALYTICS,
                "Итоги ступеней и SLA запуска (с выбором диапазона)",
                "Возвращает рассчитанные метрики по ступеням (фактический и плановый RPS, p50/p90/p95/p99, % ошибок, dropped, кастомные проверки Prometheus, причины нарушения SLA и подтверждённый максимум). Поддерживает выбор диапазона по пресету (rangePreset: full, skip_warmup, last_5m..last_6h), номеру/интервалу ступеней (stepNo, fromStepNo..toStepNo), точным ISO-границам (startIso/endIso) или сдвигам (fromOffsetSec/toOffsetSec) без изменения исходного результата в БД.",
                Role.VIEWER, true, false, true,
                schema()
                        .integer("runId", "ID запуска", true)
                        .strEnum("rangePreset", "Быстрый пресет диапазона (saved, full, skip_warmup, last_5m, last_10m, last_15m, last_30m, last_1h, last_2h, last_6h)", ReportService.RANGE_PRESETS, false)
                        .integer("stepNo", "Рассчитать окно только для одной конкретной ступени (1..N)", false)
                        .integer("fromStepNo", "Начальная ступень диапазона (1..N)", false)
                        .integer("toStepNo", "Конечная ступень диапазона (1..N)", false)
                        .bool("stepHoldOnly", "При выборе ступени брать только плато удержания (hold) без разгона (ramp)", false)
                        .str("startIso", "Начало интервала в ISO-8601 (например 2026-12-18T06:10:00Z)", false)
                        .str("endIso", "Конец интервала в ISO-8601 (например 2026-12-18T06:40:00Z)", false)
                        .integer("fromOffsetSec", "Сдвиг начала окна в секундах (+обрезать старт, -добавить фон до старта)", false)
                        .integer("toOffsetSec", "Сдвиг конца окна в секундах (-обрезать хвост, +добавить остывание после финиша)", false)
                        .bool("refresh", "Принудительно пересчитать метрики из Prometheus (по умолчанию false)", false)
                        .build(),
                Map.of("runId", 1),
                (args, ctx) -> {
                    long id = reqLong(args, "runId");
                    boolean refresh = optBool(args, "refresh", false);

                    Run run = runs.get(id);
                    RunSnapshot snap = runs.snapshot(run);
                    List<RunStep> runSteps = runs.stepsOf(id);
                    boolean terminal = run.getStatus().isTerminal();
                    boolean livePreview = !terminal && (run.getStatus() == RunStatus.RUNNING || run.getStatus() == RunStatus.STOPPING);
                    var win = reports.resolveRange(run, snap, runSteps, null, extractRangeRequest(args, "fromOffsetSec", "toOffsetSec"));

                    ResultData data;
                    if (win.shifted() && win.start() != null) {
                        data = results.getForWindow(id, win.start(), win.end(), refresh);
                    } else if (terminal) {
                        data = refresh ? results.compute(id) : results.getOrCompute(id);
                    } else if (livePreview) {
                        data = results.preview(id, refresh);
                    } else {
                        data = results.load(id).orElse(null);
                    }

                    Map<String, Object> maxMeta = null;
                    if (data != null && data.maxCapacity() != null) {
                        var mc = data.maxCapacity();
                        Map<String, Object> mm = new LinkedHashMap<>();
                        mm.put("headline", mc.headline());
                        mm.put("detail", mc.detail());
                        mm.put("allPassed", mc.allPassed());
                        mm.put("confirmedStepNo", mc.confirmedStep() != null ? mc.confirmedStep().stepNo() : null);
                        mm.put("firstFailedStepNo", mc.firstFailedStep() != null ? mc.firstFailedStep().stepNo() : null);
                        maxMeta = mm;
                    }

                    Map<String, Object> winDto = toWindowDto(win);

                    Map<String, Object> out = new LinkedHashMap<>();
                    out.put("runId", id);
                    out.put("status", run.getStatus().name());
                    out.put("terminal", terminal);
                    out.put("livePreview", livePreview);
                    out.put("warmupSec", ReportService.warmupSec(snap));
                    out.put("reportWindow", winDto);
                    out.put("reportConfig", ReportConfig.fromRun(run).toMap());
                    out.put("stepsTimeline", runSteps.stream().map(McpToolService::toStepTimelineDto).toList());
                    out.put("conclusion", run.getConclusion());
                    out.put("conclusionComment", run.getConclusionComment());
                    out.put("maxSummary", maxMeta);
                    out.put("data", data);
                    if (run.getScriptId() != null) {
                        out.put("customReportCharts", chartTemplates.list(run.getScriptId()).stream().map(t -> Map.of(
                                "id", t.id(),
                                "name", t.name(),
                                "unit", t.unit() != null ? t.unit() : "",
                                "enabled", t.enabled(),
                                "queries", t.queries()
                        )).toList());
                    }
                    return out;
                }
        ));

        list.add(new ToolSpec(
                "k6lab_get_run_report_markdown",
                CAT_ANALYTICS,
                "Готовый Markdown-отчёт запуска",
                "Формирует полный текстовый отчёт по запуску в формате Markdown (сводка, конфигурация, переменные, таблицы по ступеням, SLA, кастомные метрики, генераторы) с поддержкой выбора временного диапазона (пресет, ступень, ISO-интервал или сдвиги) и фильтрации разделов — готов для анализа или публикации в Confluence / Jira.",
                Role.VIEWER, true, false, true,
                schema()
                        .integer("runId", "ID запуска", true)
                        .strEnum("rangePreset", "Быстрый пресет диапазона (saved, full, skip_warmup, last_5m, last_10m, last_15m, last_30m, last_1h, last_2h, last_6h)", ReportService.RANGE_PRESETS, false)
                        .integer("stepNo", "Сформировать отчёт по окну одной конкретной ступени (1..N)", false)
                        .integer("fromStepNo", "Начальная ступень диапазона (1..N)", false)
                        .integer("toStepNo", "Конечная ступень диапазона (1..N)", false)
                        .bool("stepHoldOnly", "При выборе ступени брать только плато удержания (hold) без разгона", false)
                        .str("startIso", "Начало интервала отчёта в ISO-8601 (например 2026-12-18T06:10:00Z)", false)
                        .str("endIso", "Конец интервала отчёта в ISO-8601 (например 2026-12-18T06:40:00Z)", false)
                        .integer("fromOffsetSec", "Опциональный сдвиг начала окна отчёта в секундах", false)
                        .integer("toOffsetSec", "Опциональный сдвиг конца окна отчёта в секундах", false)
                        .str("customTitle", "Пользовательский заголовок отчёта", false)
                        .array("sections", "Список разделов для включения (summary, config, env, steps, generators)",
                                Map.of("type", "string", "enum", ReportConfig.SECTION_KEYS), false)
                        .build(),
                Map.of("runId", 1, "rangePreset", "saved"),
                (args, ctx) -> {
                    long id = reqLong(args, "runId");
                    Run run = runs.get(id);
                    RunSnapshot snap = runs.snapshot(run);
                    List<RunStep> runSteps = runs.stepsOf(id);
                    var win = reports.resolveRange(run, snap, runSteps, null, extractRangeRequest(args, "fromOffsetSec", "toOffsetSec"));
                    String customTitle = optStr(args, "customTitle");
                    List<String> sections = args.hasNonNull("sections") ? optStrList(args, "sections") : null;
                    ReportConfig cfg = (customTitle != null || (sections != null && !sections.isEmpty()))
                            ? ReportService.buildExportConfig(run, customTitle, sections, null, null, null, null, null, null,
                            win.startOffsetSec(), win.endOffsetSec())
                            : null;
                    return reports.renderMarkdown(id, cfg, win.startOffsetSec(), win.endOffsetSec());
                }
        ));

        list.add(new ToolSpec(
                "k6lab_export_run_report",
                CAT_ANALYTICS,
                "Выгрузка полного отчёта запуска (DOCX / PDF / HTML / MD / JSON)",
                "Универсальный экспорт полного отчёта по нагрузочному прогону со встроенными графиками и таблицами SLA в форматах Word (.docx), PDF (.pdf), самодостаточный HTML (.html), Markdown (.md) или JSON. Поддерживает гибкий выбор временного диапазона (как в Grafana: пресеты full / skip_warmup / last_5m..last_6h, выбор конкретной ступени stepNo или интервала ступеней fromStepNo..toStepNo, точные ISO-границы startIso/endIso, сдвиги fromOffsetSec/toOffsetSec), фильтр разделов и графиков (sections, includeCharts, onlyCharts, excludedCharts), настройки оси времени (abs/rel), обрезки прогрева (skip/include), сортировки легенды (MAX/MEAN/LAST) и сохранение настроек в карточку запуска.",
                Role.VIEWER, true, false, true,
                schema()
                        .integer("runId", "ID запуска", true)
                        .strEnum("format", "Формат выгружаемого отчёта: docx (Word с графиками), pdf, html (самодостаточный с PNG), md (Markdown), json",
                                List.of("docx", "pdf", "html", "md", "json"), false)
                        .strEnum("rangePreset", "Быстрый пресет диапазона: saved (из настроек запуска), full (весь тест), skip_warmup (без прогрева), padding_5m (фон до и после ±5 мин), padding_15m (фон ±15 мин), last_5m, last_10m, last_15m, last_30m, last_1h, last_2h, last_6h",
                                ReportService.RANGE_PRESETS, false)
                        .integer("stepNo", "Выгрузить отчёт по диапазону одной конкретной ступени нагрузки (1..N)", false)
                        .integer("fromStepNo", "Начальная ступень диапазона (1..N)", false)
                        .integer("toStepNo", "Конечная ступень диапазона (1..N)", false)
                        .bool("stepHoldOnly", "При выборе по ступени брать только плато удержания (hold) без разгона (ramp)", false)
                        .str("startIso", "Точное начало диапазона в ISO-8601 (например 2026-12-18T06:10:00Z)", false)
                        .str("endIso", "Точный конец диапазона в ISO-8601 (например 2026-12-18T06:40:00Z)", false)
                        .integer("fromOffsetSec", "Сдвиг начала окна в секундах относительно старта теста (+обрезать старт, -добавить фон до теста)", false)
                        .integer("toOffsetSec", "Сдвиг конца окна в секундах относительно финиша теста (-обрезать хвост, +добавить остывание после теста)", false)
                        .str("customTitle", "Пользовательский заголовок отчёта", false)
                        .array("sections", "Разделы отчёта: summary (сводка и вывод), config (конфигурация и SLA), env (переменные), steps (таблицы ступеней), charts (графики), generators (генераторы)",
                                Map.of("type", "string", "enum", ReportConfig.SECTION_KEYS), false)
                        .bool("includeCharts", "Включить (true) или отключить (false) рендер графиков в отчёте", false)
                        .array("chartCategories", "Фильтр категорий графиков (как вкладки в UI): k6 (ряды k6), steps (по ступеням), custom (скрипт/дашборд), sla (SLA Prometheus)",
                                Map.of("type", "string", "enum", ReportService.CHART_CATEGORIES), false)
                        .array("onlyCharts", "Оставить только графики, чьи названия содержат указанные подстроки (например ['Интенсивность', 'CPU'])",
                                Map.of("type", "string"), false)
                        .array("excludedCharts", "Точные названия графиков, которые нужно исключить из отчёта",
                                Map.of("type", "string"), false)
                        .strEnum("timeAxis", "Ось времени на графиках: abs (реальное время ЧЧ:ММ) или rel (минуты от старта теста)",
                                List.of("abs", "rel"), false)
                        .strEnum("warmup", "Отображение прогрева на графиках: skip (скрыть прогрев) или include (показывать прогрев)",
                                List.of("skip", "include"), false)
                        .strEnum("sortBy", "Сортировка серий в легенде графиков: MAX (по пику), MEAN (по среднему), LAST (по последнему), NONE",
                                List.of("NONE", "MAX", "MEAN", "LAST"), false)
                        .strEnum("sortDir", "Направление сортировки серий в легенде: DESC (по убыванию) или ASC (по возрастанию)",
                                List.of("DESC", "ASC"), false)
                        .strEnum("delivery", "Способ возврата файла: auto (встроенный ресурс/контент до maxInlineBytes, иначе ссылка), inline (встроенный MCP resource/контент + structuredContent), base64_text (также включить contentBase64 прямо в текстовый JSON), url_only (только метаданные и HTTP-ссылка скачивания)",
                                List.of("auto", "inline", "base64_text", "url_only"), false)
                        .integer("maxInlineBytes", "Максимальный размер файла в байтах для встраивания в режиме auto (по умолчанию 4194304 = 4 МБ)", false)
                        .bool("persistSettings", "Сохранить выбранные диапазон, заголовок, разделы и настройки графиков в карточку запуска (требуется роль USER/ADMIN)", false)
                        .build(),
                Map.of("runId", 1, "format", "docx", "rangePreset", "saved", "warmup", "skip", "timeAxis", "abs"),
                this::exportRunReportTool
        ));

        list.add(new ToolSpec(
                "k6lab_get_run_logs",
                CAT_ANALYTICS,
                "Логи генераторов по запуску",
                "Читает хвост логов k6 с генераторов по указанному запуску с возможностью фильтрации по уровню (ERROR, WARN, INFO) и конкретному генератору.",
                Role.VIEWER, true, false, true,
                schema()
                        .integer("runId", "ID запуска", true)
                        .integer("limit", "Максимум строк 50..2000 (по умолчанию 300)", false)
                        .integer("generatorId", "Фильтр по ID генератора (необязательно)", false)
                        .integer("afterId", "Вернуть только записи с id > afterId (необязательно)", false)
                        .strEnum("level", "Фильтр по уровню сообщений", List.of("ERROR", "WARN", "INFO", "DEBUG"), false)
                        .build(),
                Map.of("runId", 1, "limit", 200),
                (args, ctx) -> {
                    long id = reqLong(args, "runId");
                    int limit = optInt(args, "limit", 300, 50, 2000);
                    Long genId = optLong(args, "generatorId");
                    Long afterId = optLong(args, "afterId");
                    String lvl = optStr(args, "level");
                    List<RunLogService.Row> rows = runLogs.tail(id, limit, genId, afterId, lvl);
                    var filtered = rows.stream()
                            .map(r -> {
                                Map<String, Object> lm = new LinkedHashMap<>();
                                lm.put("id", r.id());
                                lm.put("ts", r.ts());
                                lm.put("generatorId", r.generatorId() != null ? r.generatorId() : 0L);
                                lm.put("level", r.level() != null ? r.level() : "INFO");
                                lm.put("line", r.line() != null ? r.line() : "");
                                return lm;
                            })
                            .toList();
                    return Map.of("runId", id, "count", filtered.size(), "lines", filtered);
                }
        ));

        list.add(new ToolSpec(
                "k6lab_compare_runs",
                CAT_ANALYTICS,
                "Сравнение запусков и сравнение с эталоном",
                "Сравнивает показатели двух и более запусков (RPS, p50/p95/p99, ошибки, ступени). Если передан только один runId, автоматически находит закреплённый эталон (Baseline) этого скрипта и сравнивает с ним.",
                Role.VIEWER, true, false, true,
                schema()
                        .array("runIds", "Список ID запусков для сравнения (если указан 1 ID, эталон подбирается автоматически)",
                                Map.of("type", "integer"), true)
                        .build(),
                Map.of("runIds", List.of(1)),
                (args, ctx) -> {
                    List<Long> ids = new ArrayList<>(optLongList(args, "runIds"));
                    if (ids.isEmpty()) {
                        throw new IllegalArgumentException("Передайте хотя бы один ID запуска в runIds");
                    }
                    if (ids.size() == 1) {
                        Run target = runs.get(ids.get(0));
                        Long baseId = runs.findBaselineRunId(target);
                        if (baseId != null && !baseId.equals(target.getId())) {
                            ids = List.of(baseId, target.getId());
                        }
                    }
                    return Map.of("comparedRunIds", ids, "runs", comparison.compare(ids));
                }
        ));

        list.add(new ToolSpec(
                "k6lab_get_script_trends",
                CAT_ANALYTICS,
                "Исторический тренд показателей скрипта",
                "Возвращает динамику результатов прошлых запусков скрипта (по всем запускам или конкретному профилю нагрузки): интенсивность, задержки, ошибки и подтверждённые ступени.",
                Role.VIEWER, true, false, true,
                schema()
                        .integer("scriptId", "ID скрипта", true)
                        .str("profileName", "Фильтр по названию профиля нагрузки (необязательно)", false)
                        .integer("limit", "Количество последних запусков 2..100 (по умолчанию 30)", false)
                        .build(),
                Map.of("scriptId", 1, "limit", 20),
                (args, ctx) -> {
                    long scriptId = reqLong(args, "scriptId");
                    scripts.get(scriptId);
                    String profileName = optStr(args, "profileName");
                    int limit = optInt(args, "limit", 30, 2, 100);
                    return comparison.trends(scriptId, profileName, limit);
                }
        ));

        list.add(new ToolSpec(
                "k6lab_query_prometheus",
                CAT_ANALYTICS,
                "Запрос PromQL к Prometheus / VictoriaMetrics",
                "Выполняет мгновенный (instant) или интервальный (range) PromQL-запрос к основному или дополнительному источнику Prometheus (sourceId). Поддерживает автоподстановку переменных скрипта ($VAR), $RUN_ID и {step_range}, а также автоматическую привязку интервала к времени запуска runId.",
                Role.VIEWER, true, false, true,
                schema()
                        .str("promql", "Выражение PromQL (поддерживаются $RUN_ID, {step_range} и переменные графиков скрипта)", true)
                        .integer("sourceId", "ID источника Prometheus (не задан или 0 — основной источник стенда)", false)
                        .integer("runId", "ID запуска для подстановки $RUN_ID и (при mode='range' без startIso/endIso) интервала времени этого запуска", false)
                        .integer("scriptId", "ID скрипта для подстановки его переменных графиков (если runId не указан)", false)
                        .strEnum("mode", "Режим запроса: instant (на один момент времени) или range (временной ряд)", List.of("instant", "range"), false)
                        .str("atIso", "Момент времени ISO-8601 для instant-запроса (по умолчанию конец runId или текущее время)", false)
                        .str("startIso", "Начало интервала ISO-8601 для range-запроса", false)
                        .str("endIso", "Конец интервала ISO-8601 для range-запроса", false)
                        .integer("stepSec", "Шаг дискретизации в секундах для range-запроса (по умолчанию авто 15..60 с)", false)
                        .integer("rangeSec", "Длительность окна в секундах для подстановки макроса {step_range} (по умолчанию 60)", false)
                        .objectMap("vars", "Дополнительные переменные для подстановки в запрос", "string", false)
                        .build(),
                Map.of("promql", "up", "mode", "instant"),
                this::queryPrometheusTool
        ));

        list.add(new ToolSpec(
                "k6lab_list_prometheus_metrics",
                CAT_ANALYTICS,
                "Список источников, метрик и меток Prometheus",
                "Возвращает список доступных источников Prometheus (основной + дополнительные), имена метрик с поиском по подстроке и список меток выбранной метрики.",
                Role.VIEWER, true, false, true,
                schema()
                        .integer("sourceId", "ID источника Prometheus (0 или пусто — основной)", false)
                        .str("search", "Подстрока для фильтрации имён метрик (например 'k6_' или 'node_cpu')", false)
                        .str("metric", "Имя метрики, для которой нужно вернуть список меток (labels)", false)
                        .integer("limit", "Максимум возвращаемых имён метрик 10..2000 (по умолчанию 200)", false)
                        .build(),
                Map.of("search", "k6_", "limit", 100),
                (args, ctx) -> {
                    Long sourceId = optLong(args, "sourceId");
                    String search = optStr(args, "search");
                    String metric = optStr(args, "metric");
                    int limit = optInt(args, "limit", 200, 10, 2000);

                    Map<String, Object> out = new LinkedHashMap<>();
                    out.put("sources", promSources.options());
                    var p = promSources.resolve(sourceId);
                    out.put("selectedSource", promSources.name(sourceId));
                    out.put("queryable", p.queryable());
                    if (!p.queryable()) {
                        out.put("metrics", List.of());
                        out.put("error", "Источник Prometheus не настроен для чтения запросов");
                        return out;
                    }
                    String needle = search != null ? search.toLowerCase(Locale.ROOT) : null;
                    List<String> allNames = prom.metricNames(p);
                    List<String> matched = allNames.stream()
                            .filter(n -> needle == null || n.toLowerCase(Locale.ROOT).contains(needle))
                            .sorted()
                            .limit(limit)
                            .toList();
                    out.put("totalMetricsInSource", allNames.size());
                    out.put("metrics", matched);
                    if (metric != null) {
                        out.put("metricLabels", prom.labelNames(p, metric).stream().sorted().toList());
                    }
                    return out;
                }
        ));

        list.add(new ToolSpec(
                "k6lab_save_run_conclusion",
                CAT_ANALYTICS,
                "Сохранить вывод инженера, эталон, диапазон и настройки отчёта",
                "Записывает в карточку запуска итоговую оценку (вердикт), аналитический комментарий инженера, пользовательский заголовок отчёта, временной диапазон отчёта (по пресету rangePreset, ступени stepNo/fromStepNo..toStepNo, ISO-границам startIso/endIso или сдвигам startOffsetSec/endOffsetSec), состав разделов (sections), исключённые графики, настройки оси времени/прогрева/легенды и опционально закрепляет запуск как эталон (Baseline).",
                Role.USER, false, false, true,
                schema()
                        .integer("runId", "ID запуска", true)
                        .strEnum("conclusion", "Итоговый вердикт по прогону",
                                List.of("Нагрузка выдерживается", "Есть нарушения SLA", "Деградация", "Результат недостоверен"), false)
                        .str("comment", "Подробный аналитический вывод инженера для отчёта (HTML/PDF/Word/Markdown)", false)
                        .str("customTitle", "Пользовательский заголовок отчёта (необязательно)", false)
                        .strEnum("rangePreset", "Быстрый пресет диапазона отчёта (saved, full, skip_warmup, last_5m..last_6h)", ReportService.RANGE_PRESETS, false)
                        .integer("stepNo", "Выставить окно отчёта по конкретной ступени (1..N)", false)
                        .integer("fromStepNo", "Начальная ступень окна отчёта (1..N)", false)
                        .integer("toStepNo", "Конечная ступень окна отчёта (1..N)", false)
                        .bool("stepHoldOnly", "При выборе ступени брать только плато удержания (hold) без разгона", false)
                        .str("startIso", "Начало окна отчёта в ISO-8601", false)
                        .str("endIso", "Конец окна отчёта в ISO-8601", false)
                        .integer("startOffsetSec", "Сдвиг начала окна отчёта в секундах (0 — от старта теста)", false)
                        .integer("endOffsetSec", "Сдвиг конца окна отчёта в секундах (0 — до финиша теста)", false)
                        .array("sections", "Включаемые разделы отчёта (summary, config, env, steps, charts, generators)",
                                Map.of("type", "string", "enum", ReportConfig.SECTION_KEYS), false)
                        .bool("includeCharts", "Включить (true) или скрыть (false) раздел графиков", false)
                        .array("excludedCharts", "Названия графиков, исключённых из экспорта отчёта",
                                Map.of("type", "string"), false)
                        .strEnum("timeAxis", "Ось времени по умолчанию: abs или rel", List.of("abs", "rel"), false)
                        .strEnum("warmup", "Отображение прогрева по умолчанию: skip или include", List.of("skip", "include"), false)
                        .strEnum("sortBy", "Сортировка легенды графиков по умолчанию: NONE, MAX, MEAN, LAST", List.of("NONE", "MAX", "MEAN", "LAST"), false)
                        .strEnum("sortDir", "Направление сортировки легенды: DESC или ASC", List.of("DESC", "ASC"), false)
                        .bool("baseline", "Закрепить (true) или снять (false) отметку эталонного прогона (Baseline)", false)
                        .build(),
                Map.of("runId", 1, "conclusion", "Нагрузка выдерживается"),
                (args, ctx) -> {
                    long id = reqLong(args, "runId");
                    Run current = runs.get(id);
                    String conc = args.has("conclusion") ? optStr(args, "conclusion") : current.getConclusion();
                    String comm = args.has("comment") ? (args.get("comment").isNull() ? "" : args.get("comment").asText("")) : current.getConclusionComment();

                    ReportService.RangeRequest rangeReq = extractRangeRequest(args, "startOffsetSec", "endOffsetSec");
                    Long resolvedStartOff = null;
                    Long resolvedEndOff = null;
                    if (rangeReq.hasAnyOverride()) {
                        var win = reports.resolveRange(current, runs.snapshot(current), runs.stepsOf(id), null, rangeReq);
                        resolvedStartOff = win.startOffsetSec();
                        resolvedEndOff = win.endOffsetSec();
                    }
                    String customTitle = args.has("customTitle")
                            ? (optStr(args, "customTitle") != null ? optStr(args, "customTitle") : "")
                            : null;
                    List<String> sections = args.hasNonNull("sections") ? optStrList(args, "sections") : null;
                    Boolean includeCharts = optBool(args, "includeCharts");
                    List<String> excludedCharts = args.hasNonNull("excludedCharts") ? optStrList(args, "excludedCharts") : null;
                    ReportConfig mergedCfg = ReportService.buildExportConfig(
                            current,
                            customTitle,
                            sections,
                            includeCharts,
                            excludedCharts,
                            optStr(args, "timeAxis"),
                            optStr(args, "warmup"),
                            optStr(args, "sortBy"),
                            optStr(args, "sortDir"),
                            resolvedStartOff,
                            resolvedEndOff
                    );
                    runs.setReportDetails(id, conc, comm, mergedCfg.toMap());

                    Boolean base = optBool(args, "baseline");
                    if (base != null) {
                        runs.setBaseline(id, base);
                    }
                    audit.record("mcp.run.conclusion", "run", id, Map.of(
                            "conclusion", conc != null ? conc : "",
                            "baseline", base != null ? base : current.isBaseline()
                    ));
                    Run updated = runs.get(id);
                    return Map.of(
                            "ok", true,
                            "runId", id,
                            "conclusion", updated.getConclusion() != null ? updated.getConclusion() : "",
                            "baseline", updated.isBaseline(),
                            "reportWindow", toWindowDto(reports.resolveWindow(updated, null, null)),
                            "reportConfig", ReportConfig.fromRun(updated).toMap()
                    );
                }
        ));

        // -------------------- 2. УПРАВЛЕНИЕ ЗАПУСКАМИ И РАСПИСАНИЕМ --------------------

        list.add(new ToolSpec(
                "k6lab_start_run",
                CAT_RUNS,
                "Запустить нагрузочный прогон",
                "Немедленно запускает нагрузочный тест по скрипту (с базовой нагрузкой или выбранным профилем profileId) на указанном количестве свободных генераторов или конкретном списке generatorIds.",
                Role.USER, false, false, false,
                schema()
                        .integer("scriptId", "ID скрипта", true)
                        .integer("profileId", "ID профиля нагрузки (не задан — используется базовая нагрузка скрипта)", false)
                        .integer("generatorCount", "Количество свободных генераторов (по умолчанию из настроек профиля/скрипта)", false)
                        .array("generatorIds", "Явный список ID генераторов (необязательно)", Map.of("type", "integer"), false)
                        .strEnum("httpDebug", "Отладка HTTP-запросов: headers или full", List.of("none", "headers", "full"), false)
                        .array("flags", "Дополнительные флаги k6: HTTP_DEBUG, HTTP_DEBUG_FULL, VERBOSE, THROW, INSECURE_TLS, NO_CONN_REUSE, NO_VU_CONN_REUSE, DISCARD_BODIES, NO_SETUP, NO_TEARDOWN, NO_THRESHOLDS (также принимаются CLI-флаги вида --insecure-skip-tls-verify)",
                                Map.of("type", "string"), false)
                        .bool("liveControl", "Живое управление интенсивностью: уровень (% от плана) можно менять во время прогона через k6lab_set_run_intensity, каждая смена — новая ступень отчёта", false)
                        .number("liveStartPct", "Стартовый уровень живого прогона, % от плана (по умолчанию 100)", false)
                        .number("liveMaxPct", "Потолок регулировки живого прогона, % от плана (100..1000, по умолчанию 200; под него заранее создаются VU)", false)
                        .build(),
                Map.of("scriptId", 1),
                (args, ctx) -> {
                    long scriptId = reqLong(args, "scriptId");
                    Long profileId = optLong(args, "profileId");
                    Integer count = optInt(args, "generatorCount");
                    List<Long> genIds = optLongList(args, "generatorIds");
                    String httpDebug = optStr(args, "httpDebug");
                    RunService.LiveControl live = optBool(args, "liveControl", false)
                            ? new RunService.LiveControl(
                            optDouble(args, "liveStartPct") != null ? optDouble(args, "liveStartPct") : 100,
                            optDouble(args, "liveMaxPct") != null ? optDouble(args, "liveMaxPct") : 200)
                            : null;
                    List<String> flagIds = new ArrayList<>(optStrList(args, "flags"));
                    if ("headers".equalsIgnoreCase(httpDebug)) {
                        flagIds.add(K6Flag.HTTP_DEBUG.name());
                    } else if ("full".equalsIgnoreCase(httpDebug)) {
                        flagIds.add(K6Flag.HTTP_DEBUG_FULL.name());
                    }
                    List<K6Flag> flags = K6Flag.parse(flagIds);

                    List<Long> explicitIds = genIds == null
                            ? List.of()
                            : genIds.stream().filter(java.util.Objects::nonNull).distinct().sorted().toList();
                    boolean poolMode = explicitIds.isEmpty();
                    List<Long> chosen;
                    if (!poolMode) {
                        chosen = explicitIds;
                    } else {
                        Integer profCount = count == null && profileId != null
                                ? LoadService.profileGeneratorCount(profileStore.find(scriptId, profileId).orElse(null))
                                : null;
                        int n = count != null ? count : (profCount != null ? profCount : scripts.get(scriptId).getGeneratorCount());
                        if (n < 1) {
                            throw new IllegalArgumentException("Число генераторов должно быть не меньше 1");
                        }
                        Map<Long, Integer> usedSlots = runs.activeAndQueuedSlotsByGenerator();
                        List<Long> free = generatorRepo.findAll().stream()
                                .filter(g -> runs.isGeneratorFreeNow(g, usedSlots))
                                .sorted(Comparator.comparing(Generator::getName))
                                .map(Generator::getId)
                                .toList();
                        if (free.size() < n) {
                            throw new IllegalArgumentException("Свободных генераторов: " + free.size() + ", а требуется: " + n);
                        }
                        chosen = free.subList(0, n);
                    }

                    List<RunService.GeneratorSel> sel = chosen.stream()
                            .map(gid -> new RunService.GeneratorSel(gid, 1))
                            .toList();
                    RunService.Overrides ov = null;
                    if (profileId != null) {
                        String pName = load.fromProfile(scriptId, profileId).profileName();
                        ov = new RunService.Overrides(null, Map.of(), null, null, profileId, pName);
                    }
                    Run run = runs.create(new RunService.CreateRequest(scriptId, sel, Run.FailurePolicy.CONTINUE, 120, flags, ov, live, poolMode));
                    audit.record("mcp.run.start", "run", run.getId(), Map.of("scriptId", scriptId, "generators", chosen));
                    return Map.of(
                            "ok", true,
                            "runId", run.getId(),
                            "status", run.getStatus().name(),
                            "scriptId", scriptId,
                            "profileId", profileId != null ? profileId : 0L,
                            "generatorIds", chosen,
                            "liveControl", live != null
                    );
                }
        ));

        list.add(new ToolSpec(
                "k6lab_set_run_intensity",
                CAT_RUNS,
                "Изменить интенсивность выполняющегося прогона",
                "Живое управление интенсивностью для прогона, запущенного с liveControl=true (в одном процессе k6 без перезапуска). "
                        + "Можно либо задать общий уровень levelPct (% от плана — все операции масштабируются пропорционально), "
                        + "либо менять отдельные операции на лету через opRates (оп/с) и/или opPcts (% от базы операции; 0 — выключить операцию). "
                        + "Неуказанные в opRates/opPcts операции сохраняют текущий уровень. Каждая смена открывает новую ступень отчёта.",
                Role.USER, false, false, false,
                schema()
                        .integer("runId", "ID выполняющегося запуска (запущен с liveControl=true)", true)
                        .number("levelPct", "Общий уровень, % от плана (0..потолок liveMaxPct) — сбрасывает перекосы к базовым пропорциям", false)
                        .objectMap("opRates", "Пометодная интенсивность в оп/с: { \"имяОперации\": 25.0, \"другая\": 0 }", "number", false)
                        .objectMap("opPcts", "Пометодная интенсивность в % от базы операции: { \"имяОперации\": 150, \"другая\": 0 }", "number", false)
                        .build(),
                Map.of("runId", 1, "opRates", Map.of("search", 25.0, "insert", 10.0)),
                (args, ctx) -> {
                    long runId = reqLong(args, "runId");
                    Double level = optDouble(args, "levelPct");
                    Map<String, Double> opRates = optDoubleMap(args, "opRates");
                    Map<String, Double> opPcts = optDoubleMap(args, "opPcts");
                    boolean hasOp = !opRates.isEmpty() || !opPcts.isEmpty();
                    String who = ctx.username() + " (MCP)";
                    RunOrchestrator.LevelChange ch;
                    if (hasOp) {
                        ch = orchestrator.setOpRates(runId, opRates, opPcts, who);
                    } else if (level != null) {
                        ch = orchestrator.setLevel(runId, level, who);
                    } else {
                        throw new IllegalArgumentException("Укажите levelPct или opRates / opPcts");
                    }
                    audit.record("mcp.run.level", "run", runId, Map.of("levelPct", ch.appliedPct(), "vus", ch.vus()));
                    Map<String, Object> out = new LinkedHashMap<>();
                    out.put("ok", true);
                    out.put("runId", runId);
                    out.put("levelPct", ch.appliedPct());
                    out.put("vus", ch.vus());
                    out.put("stepNo", ch.stepNo());
                    out.put("targetRatePerSec", ch.targetRatePerSec());
                    out.put("opRates", ch.opRates());
                    return out;
                }
        ));

        list.add(new ToolSpec(
                "k6lab_stop_run",
                CAT_RUNS,
                "Остановить или прервать запуск",
                "Останавливает выполняющийся прогон: режим 'graceful' (по умолчанию) мягко завершает текущие итерации k6, режим 'abort' принудительно убивает процессы k6 на генераторах.",
                Role.USER, false, true, true,
                schema()
                        .integer("runId", "ID выполняющегося запуска", true)
                        .strEnum("mode", "Режим остановки: graceful (мягкая) или abort (принудительная)",
                                List.of("graceful", "abort"), false)
                        .str("reason", "Причина остановки для отображения в карточке запуска", false)
                        .build(),
                Map.of("runId", 1, "mode", "graceful"),
                (args, ctx) -> {
                    long runId = reqLong(args, "runId");
                    String mode = optStr(args, "mode");
                    String reason = optStr(args, "reason");
                    if ("abort".equalsIgnoreCase(mode)) {
                        orchestrator.abort(runId);
                        audit.record("mcp.run.abort", "run", runId, Map.of());
                        return Map.of("ok", true, "runId", runId, "mode", "abort");
                    }
                    String msg = reason != null ? reason : "остановлено через MCP (" + ctx.username() + ")";
                    orchestrator.stop(runId, msg);
                    audit.record("mcp.run.stop", "run", runId, Map.of("reason", msg));
                    return Map.of("ok", true, "runId", runId, "mode", "graceful", "reason", msg);
                }
        ));

        list.add(new ToolSpec(
                "k6lab_control_run_vus",
                CAT_RUNS,
                "Управление VU на лету (externally-controlled)",
                "Позволяет ставить нагрузку на паузу (pause), возобновлять (resume) или менять целевое суммарное число виртуальных пользователей (scale) на лету для запусков с исполнителем externally-controlled (на одном или нескольких генераторах).",
                Role.USER, false, false, true,
                schema()
                        .integer("runId", "ID активного запуска", true)
                        .strEnum("action", "Действие: pause, resume или scale", List.of("pause", "resume", "scale"), true)
                        .integer("vus", "Целевое суммарное число VU на кластер (обязательно для action='scale'; k6 сам делит VU между генераторами)", false)
                        .build(),
                Map.of("runId", 1, "action", "scale", "vus", 50),
                (args, ctx) -> {
                    long runId = reqLong(args, "runId");
                    String action = reqStr(args, "action").toLowerCase(Locale.ROOT);
                    Integer vus = optInt(args, "vus");
                    orchestrator.control(runId, action, vus);
                    audit.record("mcp.run.control", "run", runId, Map.of("action", action, "vus", vus != null ? vus : -1));
                    return Map.of("ok", true, "runId", runId, "action", action, "vus", vus != null ? vus : 0);
                }
        ));

        list.add(new ToolSpec(
                "k6lab_list_schedule",
                CAT_RUNS,
                "Очередь и расписание запусков",
                "Возвращает состояние планировщика (активен / на паузе), ожидающие и недавние записи очереди расписания, активные прогоны и настроенные автопроверки (guards).",
                Role.VIEWER, true, false, true,
                schema()
                        .bool("pendingOnly", "Вернуть только ожидающие старта записи очереди (по умолчанию false)", false)
                        .build(),
                Map.of("pendingOnly", false),
                (args, ctx) -> {
                    boolean pendingOnly = optBool(args, "pendingOnly", false);
                    Map<Long, String> genNames = new HashMap<>();
                    generatorRepo.findAll().forEach(g -> genNames.put(g.getId(), g.getName()));

                    List<Map<String, Object>> items = schedule.recent().stream()
                            .filter(it -> !pendingOnly || it.pending())
                            .map(it -> scheduleItemDto(it, genNames))
                            .toList();

                    Map<String, Object> out = new LinkedHashMap<>();
                    out.put("paused", schedule.paused());
                    out.put("pauseReason", schedule.pauseReason());
                    out.put("activeRuns", runs.activeRuns().stream().map(DashboardApiController::toRunSummaryDto).toList());
                    out.put("items", items);
                    out.put("guardsCount", guards.list().size());
                    return out;
                }
        ));

        list.add(new ToolSpec(
                "k6lab_schedule_run",
                CAT_RUNS,
                "Поставить запуск в очередь или расписание",
                "Добавляет тест в очередь расписания (queuePosition='front' — сразу после текущего теста, 'back' — в конец очереди), планирует на точное время ISO-8601 (runAt) или повторно ставит в очередь прошлый запуск (requeueRunId).",
                Role.USER, false, false, false,
                schema()
                        .integer("scriptId", "ID скрипта (обязателен, если не задан requeueRunId)", false)
                        .integer("requeueRunId", "ID существующего запуска для повторной постановки в очередь с его параметрами", false)
                        .integer("profileId", "ID профиля нагрузки (пусто — базовая нагрузка скрипта)", false)
                        .strEnum("queuePosition", "Позиция в живой очереди: front или back (если не задано runAt)", List.of("front", "back"), false)
                        .str("runAt", "Точное время запуска в формате ISO-8601 UTC (например '2026-12-15T01:00:00Z')", false)
                        .integer("generatorCount", "Число генераторов (необязательно)", false)
                        .array("generatorIds", "Конкретные ID генераторов (необязательно)", Map.of("type", "integer"), false)
                        .bool("shiftForward", "Разрешить автоматический сдвиг вперёд при задержке предыдущего теста", false)
                        .objectMap("env", "Переопределения переменных окружения KEY -> VALUE", "string", false)
                        .objectMap("intensityPct", "Масштаб интенсивности по операциям (%) OP_NAME -> PCT", "number", false)
                        .build(),
                Map.of("scriptId", 1, "queuePosition", "back"),
                (args, ctx) -> {
                    Long requeueId = optLong(args, "requeueRunId");
                    String qPosRaw = optStr(args, "queuePosition");
                    if (requeueId != null) {
                        var pos = "front".equalsIgnoreCase(qPosRaw)
                                ? ScheduledRunService.QueuePosition.FRONT
                                : ScheduledRunService.QueuePosition.BACK;
                        var enq = schedule.requeueRun(requeueId, pos, ctx.username());
                        return Map.of(
                                "ok", true,
                                "scheduleId", enq.scheduleId(),
                                "runAt", enq.runAt(),
                                "shiftedCount", enq.shiftedCount(),
                                "title", enq.title()
                        );
                    }
                    long scriptId = reqLong(args, "scriptId");
                    Long profileId = optLong(args, "profileId");
                    Integer count = optInt(args, "generatorCount");
                    List<Long> gids = optLongList(args, "generatorIds");
                    Map<String, String> rawEnv = (args != null && args.hasNonNull("env")) ? optStrMap(args, "env") : Map.of();
                    Map<String, String> mergedEnv = null;
                    if (!rawEnv.isEmpty()) {
                        Map<String, String> baseEnv = profileId != null
                                ? load.fromProfile(scriptId, profileId).env()
                                : scripts.get(scriptId).getEnv();
                        mergedEnv = new LinkedHashMap<>();
                        if (baseEnv != null) {
                            mergedEnv.putAll(baseEnv);
                        }
                        mergedEnv.putAll(rawEnv);
                    }
                    Map<String, Double> pct = optDoubleMap(args, "intensityPct");
                    String runAtStr = optStr(args, "runAt");

                    if (runAtStr == null && qPosRaw == null) {
                        qPosRaw = "back";
                    }
                    if (qPosRaw != null && runAtStr == null) {
                        var pos = "front".equalsIgnoreCase(qPosRaw)
                                ? ScheduledRunService.QueuePosition.FRONT
                                : ScheduledRunService.QueuePosition.BACK;
                        var enq = schedule.enqueueParams(scriptId, profileId, gids, count, mergedEnv, pct, pos, ctx.username());
                        return Map.of(
                                "ok", true,
                                "scheduleId", enq.scheduleId(),
                                "runAt", enq.runAt(),
                                "shiftedCount", enq.shiftedCount()
                        );
                    }
                    Instant runAt = Instant.parse(runAtStr);
                    boolean shift = optBool(args, "shiftForward", true);
                    long sid = schedule.schedule(scriptId, runAt, gids, count, mergedEnv, pct, profileId, ctx.username(), shift);
                    return Map.of("ok", true, "scheduleId", sid, "runAt", runAt);
                }
        ));

        list.add(new ToolSpec(
                "k6lab_cancel_scheduled_run",
                CAT_RUNS,
                "Отменить запланированный запуск",
                "Отменяет ожидающую запись из очереди/расписания по её scheduleId.",
                Role.USER, false, true, true,
                schema()
                        .integer("scheduleId", "ID записи в расписании", true)
                        .build(),
                Map.of("scheduleId", 1),
                (args, ctx) -> {
                    long sid = reqLong(args, "scheduleId");
                    schedule.cancel(sid, ctx.username());
                    return Map.of("ok", true, "scheduleId", sid);
                }
        ));

        // -------------------- 3. КОНСТРУКТОР ТЕСТОВ (СКРИПТЫ, ПЕСОЧНИЦА, ПРОФИЛИ, ГРАФИКИ) --------------------

        list.add(new ToolSpec(
                "k6lab_list_scripts",
                CAT_CONSTRUCTOR,
                "Список скриптов k6",
                "Возвращает все нагрузочные скрипты стенда с информацией об активной версии, количестве профилей нагрузки, активном и последнем прогоне.",
                Role.VIEWER, true, false, true,
                schema().build(),
                Map.of(),
                (args, ctx) -> {
                    List<Script> all = scripts.list();
                    List<Long> scriptIds = all.stream().map(Script::getId).toList();
                    Map<Long, Integer> profCounts = profileStore.countsByScript();
                    Map<Long, Run> activeByScript = new HashMap<>();
                    for (Run r : runs.activeRuns()) {
                        if (r.getScriptId() != null) activeByScript.putIfAbsent(r.getScriptId(), r);
                    }
                    Map<Long, GitRepo> repoMap = new HashMap<>();
                    for (GitRepo r : gitRepos.list()) repoMap.put(r.getId(), r);
                    Map<Long, ScriptVersion> latestByScript = scripts.latestByScriptIds(scriptIds);
                    Set<Long> definedScripts = load.definedScriptIds(scriptIds, latestByScript);
                    Map<Long, Run> lastByScript = runs.latestByScriptIds(scriptIds);

                    List<Map<String, Object>> items = new ArrayList<>(all.size());
                    for (Script s : all) {
                        ScriptVersion latestVer = latestByScript.get(s.getId());
                        Map<String, Object> dto = ScriptApiController.toScriptDto(s, repoMap.get(s.getGitRepoId()));
                        dto.put("latestVersion", latestVer != null
                                ? ScriptApiController.toVersionSummaryDto(latestVer, scripts.hasFiles(latestVer))
                                : null);
                        dto.put("loadDefined", definedScripts.contains(s.getId()));
                        dto.put("profilesCount", profCounts.getOrDefault(s.getId(), 0));
                        Run act = activeByScript.get(s.getId());
                        dto.put("activeRun", act != null ? DashboardApiController.toRunSummaryDto(act) : null);
                        Run last = lastByScript.get(s.getId());
                        dto.put("lastRun", last != null ? DashboardApiController.toRunSummaryDto(last) : null);
                        items.add(dto);
                    }
                    return Map.of("count", items.size(), "items", items);
                }
        ));

        list.add(new ToolSpec(
                "k6lab_get_script",
                CAT_CONSTRUCTOR,
                "Детали и исходный код скрипта k6",
                "Возвращает карточку скрипта, версии, профили нагрузки, экспортированные операции и текст файлов выбранной (или активной последней) версии.",
                Role.VIEWER, true, false, true,
                schema()
                        .integer("scriptId", "ID скрипта", true)
                        .integer("versionId", "ID конкретной версии (не задан — последняя активная версия)", false)
                        .str("filePath", "Путь конкретного файла внутри архива версии для чтения (необязательно)", false)
                        .bool("includeSource", "Включить ли исходный код текстовых файлов .js/.mjs/.ts/.json (по умолчанию true)", false)
                        .build(),
                Map.of("scriptId", 1, "includeSource", true),
                (args, ctx) -> getScriptTool(args)
        ));

        list.add(new ToolSpec(
                "k6lab_save_script",
                CAT_CONSTRUCTOR,
                "Создать скрипт или новую версию скрипта k6",
                "Создаёт новый скрипт (если scriptId не указан) либо загружает новую версию существующего скрипта. При обновлении существующего scriptId по умолчанию сохраняет все остальные файлы предыдущей версии (CSV-датапулы, сертификаты, модули), накладывая переданные files поверх них.",
                Role.USER, false, false, false,
                schema()
                        .integer("scriptId", "ID существующего скрипта для добавления новой версии (не указывайте при создании нового скрипта)", false)
                        .str("name", "Название нового скрипта (обязательно при создании нового скрипта)", false)
                        .str("description", "Описание скрипта (для нового скрипта)", false)
                        .str("entrypoint", "Главный файл запуска (например 'main.js' или 'script.js'; по умолчанию entrypoint предыдущей версии или main.js)", false)
                        .str("comment", "Комментарий к создаваемой версии", false)
                        .array("files", "Список новых или изменённых файлов: [{ path: 'main.js', content: '...' }] либо [{ path: 'cert.p12', base64: '...' }]",
                                Map.of(
                                        "type", "object",
                                        "properties", Map.of(
                                                "path", Map.of("type", "string", "description", "Относительный путь файла, например main.js или lib/helper.js"),
                                                "content", Map.of("type", "string", "description", "Текстовое содержимое файла в UTF-8"),
                                                "base64", Map.of("type", "string", "description", "Бинарное содержимое файла в Base64 (для сертификатов/архивов)")
                                        ),
                                        "required", List.of("path")
                                ), true)
                        .array("deleteFiles", "Список путей файлов для удаления из новой версии (при обновлении scriptId)", Map.of("type", "string"), false)
                        .bool("replaceAllFiles", "Если true — не переносить файлы предыдущей версии scriptId, оставить только переданные files (по умолчанию false)", false)
                        .array("operations", "Явный список имён экспортируемых JS-операций для регистрации в версии (необязательно; дополняет автоматическое распознавание)", Map.of("type", "string"), false)
                        .objectMap("env", "Переменные окружения скрипта KEY -> VALUE (необязательно)", "string", false)
                        .bool("replaceEnv", "Если true — полностью заменить переменные env скрипта переданной картой (по умолчанию false — объединить)", false)
                        .build(),
                Map.of(
                        "name", "demo-api-test",
                        "entrypoint", "main.js",
                        "files", List.of(Map.of("path", "main.js", "content", "import http from 'k6/http';\nexport function ping() { http.get('http://localhost/'); }\nexport default function () {}\n"))
                ),
                this::saveScriptTool
        ));

        list.add(new ToolSpec(
                "k6lab_run_sandbox",
                CAT_CONSTRUCTOR,
                "Отладить скрипт k6 в песочнице",
                "Запускает изолированный отладочный прогон k6 прямо на сервере малым числом VU/итераций — по переданным файлам (files) и/или по существующему scriptId (с автоматической подстановкой файлов версии, env профиля profileId и безопасным раскрытием/маскированием ${secret:...}) — дожидается завершения и возвращает exitCode и лог stdout/stderr.",
                Role.USER, false, false, false,
                schema()
                        .integer("scriptId", "ID существующего скрипта (если files не переданы, файлы берутся из его версии; если переданы — накладываются поверх)", false)
                        .integer("versionId", "ID версии скрипта (по умолчанию последняя)", false)
                        .integer("profileId", "ID профиля нагрузки для подстановки его переменных env и выбора операции (необязательно)", false)
                        .array("files", "Файлы для отладки [{ path, content }] либо [{ path, base64 }] (вместо scriptId или поверх него)",
                                Map.of(
                                        "type", "object",
                                        "properties", Map.of(
                                                "path", Map.of("type", "string", "description", "Относительный путь файла, например main.js"),
                                                "content", Map.of("type", "string", "description", "Текстовое содержимое файла в UTF-8"),
                                                "base64", Map.of("type", "string", "description", "Бинарное содержимое файла в Base64")
                                        ),
                                        "required", List.of("path")
                                ), false)
                        .str("entrypoint", "Основной файл запуска (по умолчанию entrypoint версии или main.js)", false)
                        .str("exec", "Имя экспортированной функции для вызова (по умолчанию default или первая экспортированная операция)", false)
                        .integer("vus", "Число виртуальных пользователей 1..20 (по умолчанию 1)", false)
                        .integer("iterations", "Число итераций на VU 1..200 (по умолчанию 1)", false)
                        .integer("maxDurationSec", "Ограничение времени выполнения k6 в секундах 5..120 (по умолчанию 20)", false)
                        .integer("waitSec", "Сколько секунд ждать завершения процесса 2..130 (по умолчанию maxDurationSec + 10)", false)
                        .integer("maxOutputLines", "Максимум возвращаемых строк лога 50..5000 (по умолчанию 800, сохраняются начало и хвост вывода)", false)
                        .objectMap("env", "Переменные окружения KEY -> VALUE для отладочного прогона (поддерживаются ссылки ${secret:NAME})", "string", false)
                        .array("flags", "Флаги k6: HTTP_DEBUG, HTTP_DEBUG_FULL, VERBOSE, THROW, INSECURE_TLS, NO_CONN_REUSE, NO_VU_CONN_REUSE, DISCARD_BODIES, NO_SETUP, NO_TEARDOWN, NO_THRESHOLDS (также принимаются CLI-флаги вида --insecure-skip-tls-verify)",
                                Map.of("type", "string"), false)
                        .build(),
                Map.of(
                        "files", List.of(Map.of(
                                "path", "main.js",
                                "content", "import { op, check } from './__admin/admin.js';\n\nexport function smokeOp() {\n  op(() => {\n    check(200, { 'status 200': (s) => s === 200 });\n    console.log('Sandbox debug ok');\n  });\n}\n"
                        )),
                        "vus", 1,
                        "iterations", 1,
                        "maxDurationSec", 15
                ),
                this::runSandboxTool
        ));

        list.add(new ToolSpec(
                "k6lab_get_load_config",
                CAT_CONSTRUCTOR,
                "Прочитать нагрузку, профили, SLA и графики скрипта",
                "Возвращает настройки базовой нагрузки скрипта или конкретного профиля (profileId): операции, интенсивность, сценарии, прогрев, env, правила автостопа, кастомные PromQL-проверки SLA (с режимом agg), список всех профилей, шаблоны графиков отчёта и итоговый JSON-конфиг k6.",
                Role.VIEWER, true, false, true,
                schema()
                        .integer("scriptId", "ID скрипта", true)
                        .integer("profileId", "ID профиля нагрузки (пусто — базовая нагрузка скрипта)", false)
                        .build(),
                Map.of("scriptId", 1),
                (args, ctx) -> {
                    long scriptId = reqLong(args, "scriptId");
                    Long profileId = optLong(args, "profileId");
                    Script s = scripts.get(scriptId);
                    LoadForm f;
                    String profileName = null;
                    String folder = null;
                    if (profileId != null) {
                        var p = profileStore.find(scriptId, profileId)
                                .orElseThrow(() -> new IllegalArgumentException("Профиль #" + profileId + " не найден"));
                        f = LoadJson.fromJson(p.data());
                        load.filterAndCompleteForActiveVersion(scriptId, f);
                        profileName = p.name();
                        folder = p.folder();
                    } else {
                        f = load.toForm(scriptId);
                    }
                    int gens = Math.max(1, f.getGeneratorCount() != null ? f.getGeneratorCount() : s.getGeneratorCount());
                    RunPlan plan = profileId != null
                            ? planner.plan(scriptId, gens, load.fromProfile(scriptId, profileId))
                            : planner.plan(scriptId, gens);

                    Map<String, Object> out = new LinkedHashMap<>();
                    out.put("scriptId", scriptId);
                    out.put("scriptName", s.getName());
                    out.put("profileId", profileId);
                    out.put("profileName", profileName);
                    out.put("folder", folder);
                    out.put("generatorCount", gens);
                    out.put("baseWarmupDuration", f.getBaseWarmupDuration());
                    out.put("env", LoadForm.parseKv(f.getEnvText()));
                    out.put("operations", f.getOps());
                    out.put("stopAndSla", f.getStop());
                    out.put("planOk", plan.ok());
                    out.put("planErrors", plan.errors());
                    out.put("stepsCount", plan.steps() != null ? plan.steps().size() : 0);
                    out.put("k6Config", plan.config());
                    out.put("profiles", profileStore.list(scriptId).stream().map(p -> Map.of(
                            "id", p.id(),
                            "name", p.name(),
                            "folder", p.folder() != null ? p.folder() : ""
                    )).toList());
                    out.put("reportCharts", chartTemplates.list(scriptId));
                    out.put("chartVariables", chartVariables.map(scriptId));
                    return out;
                }
        ));

        list.add(new ToolSpec(
                "k6lab_save_load_profile",
                CAT_CONSTRUCTOR,
                "Сохранить базовую нагрузку или профиль нагрузки",
                "Настраивает и сохраняет базовую нагрузку скрипта (если profileName не указан) либо создаёт/обновляет именованный профиль нагрузки (profileName): интенсивность и исполнители по операциям, сценарии/ступени, прогрев, переменные окружения и кастомные PromQL-проверки SLA/автостопа.",
                Role.USER, false, false, true,
                schema()
                        .integer("scriptId", "ID скрипта", true)
                        .str("profileName", "Название профиля для создания/обновления (оставьте пустым для сохранения базовой нагрузки скрипта)", false)
                        .str("folder", "Папка профиля нагрузки (необязательно)", false)
                        .integer("baseFromProfileId", "Взять за основу существующий profileId перед применением изменений (необязательно)", false)
                        .integer("generatorCount", "Рекомендуемое число генераторов 1..200", false)
                        .str("duration", "Общая длительность удержания ступени/профиля (например '10m', '600s', '1h'; по умолчанию 5m)", false)
                        .number("holdMinutes", "Длительность удержания в минутах (альтернатива duration, например 10)", false)
                        .number("levelPct", "Общий масштаб интенсивности профиля в процентах (по умолчанию 100)", false)
                        .str("warmupDuration", "Длительность прогрева базовой нагрузки (например '2m', '30s' или '' без прогрева)", false)
                        .objectMap("env", "Переменные окружения KEY -> VALUE (объединяются с текущими или заменяют их)", "string", false)
                        .bool("replaceEnv", "Если true — полностью заменить переменные env переданной картой (по умолчанию false — объединить)", false)
                        .bool("replaceOperations", "Если true — выключить все операции, не перечисленные в operations (по умолчанию false)", false)
                        .array("operations", "Настройки операций (перечисленные операции включаются автоматически, если не задано enabled:false): [{ execFn, name, enabled, ratePerSec, vus, iterations, duration, pacingMs, executor, slaPercentile, slaThresholdMs, maxErrorPct, expectedDurationSec, failureSource, scenario }]",
                                Map.of("type", "object"), false)
                        .array("dataFiles", "Режимы файлов данных/сертификатов: [{ path, mode: 'SHARED' | 'SPLIT', hasHeader, consumed }]",
                                Map.of("type", "object"), false)
                        .array("customChecks", "Кастомные проверки Prometheus (SLA ступеней / автостоп): [{ name, promql, cmp, threshold, unit, stepSla, autoStop, agg, sourceId }]",
                                Map.of("type", "object"), false)
                        .prop("autoStop", Map.of(
                                "type", "object",
                                "description", "Настройки автостопа: { rateEnabled, minRatePct, droppedEnabled, maxDroppedPct, errorsEnabled, percentileEnabled, slaMultiplier, consecutive, windowSec, extraStepOnMaxSearch }"
                        ), false)
                        .build(),
                Map.of(
                        "scriptId", 1,
                        "profileName", "ST 100%",
                        "operations", List.of(Map.of("execFn", "ping", "ratePerSec", 50, "slaPercentile", 95, "slaThresholdMs", 300))
                ),
                this::saveLoadProfileTool
        ));

        list.add(new ToolSpec(
                "k6lab_save_report_chart",
                CAT_CONSTRUCTOR,
                "Создать, обновить или удалить график отчёта скрипта",
                "Управляет кастомными PromQL-графиками отчёта и переменными графиков скрипта ($VAR). Позволяет добавлять мультизапросные графики с выбором источника Prometheus (sourceId), обновлять переменные или удалять график.",
                Role.USER, false, false, true,
                schema()
                        .integer("scriptId", "ID скрипта", true)
                        .integer("chartId", "ID существующего шаблона графика (для обновления или удаления)", false)
                        .bool("delete", "Если true — удалить график с указанным chartId", false)
                        .str("name", "Название графика в отчёте (например 'CPU серверов SUT')", false)
                        .str("unit", "Единица измерения по оси Y (например '%', 'мс', 'МБ/с')", false)
                        .bool("enabled", "Включён ли график в отчёт (по умолчанию true)", false)
                        .array("queries", "Список PromQL-запросов графика: [{ promql: '...', legend: '{{instance}}', sourceId: 0 }]",
                                Map.of(
                                        "type", "object",
                                        "properties", Map.of(
                                                "promql", Map.of("type", "string"),
                                                "legend", Map.of("type", "string"),
                                                "sourceId", Map.of("type", "integer")
                                        ),
                                        "required", List.of("promql")
                                ), false)
                        .objectMap("chartVariables", "Локальные переменные этого графика KEY -> VALUE", "string", false)
                        .objectMap("scriptVariables", "Общие переменные графиков всего скрипта KEY -> VALUE (upsert)", "string", false)
                        .build(),
                Map.of(
                        "scriptId", 1,
                        "name", "CPU SUT",
                        "unit", "%",
                        "queries", List.of(Map.of("promql", "100 - avg by (instance) (irate(node_cpu_seconds_total{mode=\"idle\"}[1m])) * 100", "legend", "{{instance}}"))
                ),
                this::saveReportChartTool
        ));

        // -------------------- 4. ИНФРАСТРУКТУРА И АУДИТ --------------------

        list.add(new ToolSpec(
                "k6lab_list_generators",
                CAT_INFRA,
                "Статус генераторов нагрузки",
                "Возвращает состояние всех генераторов нагрузки стенда: статус агента, доступность для запусков, CPU, RAM, свободный диск, смещение часов (NTP), версии k6-agent и k6.",
                Role.VIEWER, true, false, true,
                schema().build(),
                Map.of(),
                (args, ctx) -> {
                    List<GeneratorView> all = generatorViews.all();
                    boolean isAdmin = ctx.canExecute(Role.ADMIN);
                    List<Map<String, Object>> items = all.stream().map(v -> {
                        Map<String, Object> dto = DashboardApiController.toGenDto(v);
                        if (isAdmin) {
                            Generator g = v.g();
                            dto.put("installMode", g.getInstallMode() != null ? g.getInstallMode().name() : "SYSTEM");
                            dto.put("installDir", g.getInstallDir());
                            dto.put("osName", g.getOsName());
                            dto.put("arch", g.getArch());
                            dto.put("serverUrl", g.getServerUrl());
                        }
                        return dto;
                    }).toList();
                    long available = all.stream().filter(v -> v.g().isAvailableForRuns()).count();
                    long busy = all.stream().filter(v -> v.g().isBusy()).count();
                    return Map.of(
                            "total", items.size(),
                            "availableForRuns", available,
                            "busy", busy,
                            "items", items
                    );
                }
        ));

        list.add(new ToolSpec(
                "k6lab_check_prometheus_sources",
                CAT_INFRA,
                "Проверка источников Prometheus (ADMIN)",
                "Проверяет подключение и отзывчивость основного и всех дополнительных источников Prometheus/VictoriaMetrics (быстрый пинг и задержка в мс без раскрытия секретов).",
                Role.ADMIN, true, false, true,
                schema()
                        .bool("ping", "Выполнить живую сетевую проверку каждого источника (по умолчанию true)", false)
                        .build(),
                Map.of("ping", true),
                (args, ctx) -> {
                    boolean doPing = optBool(args, "ping", true);
                    List<Map<String, Object>> outList = new ArrayList<>();

                    // 1) Основной источник
                    outList.add(checkSinglePromSource(0L, "Основной Prometheus", promSources.resolve(null), doPing));
                    // 2) Дополнительные источники
                    for (var src : promSources.list()) {
                        outList.add(checkSinglePromSource(src.id(), src.name(), promSources.resolve(src.id()), doPing));
                    }
                    return Map.of("sources", outList);
                }
        ));

        list.add(new ToolSpec(
                "k6lab_list_audit_logs",
                CAT_INFRA,
                "Журнал аудита системы (ADMIN)",
                "Поиск и просмотр записей системного журнала аудита действий пользователей и MCP-агентов.",
                Role.ADMIN, true, false, true,
                schema()
                        .str("query", "Поисковая строка по пользователю, действию или типу сущности (необязательно)", false)
                        .integer("page", "Номер страницы с 0 (по умолчанию 0)", false)
                        .integer("size", "Размер страницы 1..100 (по умолчанию 30)", false)
                        .build(),
                Map.of("size", 20),
                (args, ctx) -> {
                    String q = optStr(args, "query");
                    int page = optInt(args, "page", 0, 0, 10_000);
                    int size = optInt(args, "size", 30, 1, 100);
                    var pr = PageRequest.of(page, size, Sort.by(Sort.Direction.DESC, "ts", "id"));
                    Page<AuditLog> p = (q == null) ? auditRepo.findAll(pr) : auditRepo.search(q, pr);
                    return Map.of(
                            "items", p.getContent(),
                            "page", p.getNumber(),
                            "size", p.getSize(),
                            "totalElements", p.getTotalElements(),
                            "totalPages", p.getTotalPages()
                    );
                }
        ));

        return List.copyOf(list);
    }

    // ==================== Tool Implementations ====================

    private Map<String, Object> overviewTool(JsonNode args, CallContext ctx) {
        List<GeneratorView> gens = generatorViews.all();
        long online = gens.stream().filter(v -> v.g().getStatus() == Generator.Status.ONLINE && !v.g().isMaintenance()).count();
        long available = gens.stream().filter(v -> v.g().isAvailableForRuns()).count();
        long busy = gens.stream().filter(v -> v.g().isBusy()).count();

        List<Run> activeList = runs.activeAndQueuedRuns().stream()
                .sorted(Comparator.comparing(Run::getId).reversed())
                .toList();
        List<Map<String, Object>> activeRuns = runViews.views(activeList).stream()
                .map(DashboardApiController::toRunViewDto)
                .toList();
        List<Map<String, Object>> recentRuns = runs.search(null, null, 8).stream()
                .map(DashboardApiController::toRunSummaryDto)
                .toList();
        List<ScheduledRunStore.Item> pendingSched = schedule.recent().stream()
                .filter(ScheduledRunStore.Item::pending)
                .limit(10)
                .toList();

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("authenticatedAs", Map.of("username", ctx.username(), "role", ctx.role().name()));
        out.put("generators", Map.of(
                "total", gens.size(),
                "online", online,
                "availableForRuns", available,
                "busy", busy
        ));
        out.put("scriptsCount", scripts.list().size());
        out.put("activeRuns", activeRuns);
        out.put("recentRuns", recentRuns);
        out.put("schedule", Map.of(
                "paused", schedule.paused(),
                "pauseReason", schedule.pauseReason() != null ? schedule.pauseReason() : "",
                "pendingCount", pendingSched.size()
        ));
        out.put("prometheus", Map.of(
                "primaryConfigured", settings.prometheus().configured(),
                "sources", promSources.options()
        ));
        return out;
    }

    private Map<String, Object> queryPrometheusTool(JsonNode args, CallContext ctx) throws IOException {
        String rawPromql = reqStr(args, "promql");
        Long sourceId = optLong(args, "sourceId");
        Long runId = optLong(args, "runId");
        Long scriptId = optLong(args, "scriptId");
        String mode = optStr(args, "mode");
        if (mode == null) mode = "instant";

        var p = promSources.resolve(sourceId);
        if (!p.queryable()) {
            throw new IllegalArgumentException("Источник Prometheus (" + promSources.name(sourceId) + ") не настроен для выполнения PromQL-запросов");
        }

        Run targetRun = runId != null ? runs.get(runId) : null;
        Long effScriptId = scriptId != null ? scriptId : (targetRun != null ? targetRun.getScriptId() : null);
        Map<String, String> mergedVars = new LinkedHashMap<>();
        if (effScriptId != null) {
            mergedVars.putAll(chartVariables.map(effScriptId));
        }
        mergedVars.putAll(optStrMap(args, "vars"));

        long rangeSec = optInt(args, "rangeSec", 60, 1, 86_400);
        long effRunId = targetRun != null ? targetRun.getId() : 0L;
        String expanded = CustomChartService.expandQuery(rawPromql, effRunId, rangeSec, mergedVars);

        if ("range".equalsIgnoreCase(mode)) {
            Instant start;
            Instant end;
            String startIso = optStr(args, "startIso");
            String endIso = optStr(args, "endIso");
            if (startIso != null && endIso != null) {
                start = Instant.parse(startIso);
                end = Instant.parse(endIso);
            } else if (targetRun != null && targetRun.getStartedAt() != null) {
                start = targetRun.getPlannedStartAt() != null ? targetRun.getPlannedStartAt() : targetRun.getStartedAt();
                end = targetRun.getFinishedAt() != null ? targetRun.getFinishedAt() : Instant.now();
            } else {
                end = Instant.now();
                start = end.minusSeconds(900);
            }
            if (!end.isAfter(start)) {
                end = start.plusSeconds(60);
            }
            long spanSec = Math.max(15L, end.getEpochSecond() - start.getEpochSecond());
            int minStep = Math.max(1, (int) Math.ceil(spanSec / 10_000.0));
            int autoStep = Math.max(minStep, (int) Math.max(5L, Math.min(300L, spanSec / 120L)));
            int requestedStep = optInt(args, "stepSec", autoStep, 1, 86_400);
            int stepSec = Math.max(minStep, requestedStep);

            List<PrometheusClient.Series> allSeries = prom.rangeSeries(p, expanded, start, end, stepSec);
            List<Map<String, Object>> seriesDtos = new ArrayList<>();
            int totalPoints = 0;
            for (PrometheusClient.Series sr : allSeries.stream().limit(100).toList()) {
                List<Map<String, Object>> ptDtos = sr.points().stream().map(pt -> Map.<String, Object>of(
                        "ts", Instant.ofEpochMilli((long) (pt.ts() * 1000.0)).toString(),
                        "value", pt.value()
                )).toList();
                totalPoints += ptDtos.size();
                Map<String, Object> sm = new LinkedHashMap<>();
                sm.put("labels", sr.labels());
                sm.put("labelText", sr.labelText());
                sm.put("pointsCount", ptDtos.size());
                sm.put("points", ptDtos);
                seriesDtos.add(sm);
            }
            @SuppressWarnings("unchecked")
            List<Map<String, Object>> firstPts = seriesDtos.isEmpty()
                    ? List.of()
                    : (List<Map<String, Object>>) seriesDtos.get(0).get("points");

            Map<String, Object> out = new LinkedHashMap<>();
            out.put("ok", true);
            out.put("mode", "range");
            out.put("source", promSources.name(sourceId));
            out.put("expandedQuery", expanded);
            out.put("start", start.toString());
            out.put("end", end.toString());
            out.put("stepSec", stepSec);
            out.put("totalSeries", allSeries.size());
            out.put("series", seriesDtos);
            out.put("pointsCount", totalPoints);
            out.put("points", firstPts);
            return out;
        }

        String atIso = optStr(args, "atIso");
        Instant at = atIso != null ? Instant.parse(atIso)
                : (targetRun != null && targetRun.getFinishedAt() != null ? targetRun.getFinishedAt() : Instant.now());

        List<PrometheusClient.Sample> samples = prom.query(p, expanded, at);
        List<Map<String, Object>> sampleDtos = samples.stream().limit(100).map(s -> {
            Map<String, Object> sm = new LinkedHashMap<>();
            sm.put("labels", s.labels());
            sm.put("value", Double.isFinite(s.value()) ? s.value() : null);
            return sm;
        }).toList();

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("mode", "instant");
        out.put("source", promSources.name(sourceId));
        out.put("expandedQuery", expanded);
        out.put("evaluatedAt", at.toString());
        out.put("totalSeries", samples.size());
        out.put("samples", sampleDtos);
        return out;
    }

    private static final List<String> PREFERRED_ENTRYPOINTS = List.of("main.js", "script.js", "index.js", "test.js");
    private static final Pattern MCP_ENV_NAME = Pattern.compile("^[A-Za-z_][A-Za-z0-9_]{0,100}$");

    private Map<String, Object> getScriptTool(JsonNode args) throws IOException {
        long scriptId = reqLong(args, "scriptId");
        Long versionId = optLong(args, "versionId");
        String filePath = optStr(args, "filePath");
        boolean includeSource = optBool(args, "includeSource", true);

        Script s = scripts.get(scriptId);
        GitRepo repo = s.getGitRepoId() != null ? safeRepo(s.getGitRepoId()) : null;
        List<ScriptVersion> vers = scripts.versionsOf(scriptId);
        ScriptVersion targetVer = versionId != null
                ? scripts.version(scriptId, versionId)
                : (vers.isEmpty() ? null : vers.get(0));

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("script", ScriptApiController.toScriptDto(s, repo));
        out.put("loadDefined", load.isDefined(scriptId));
        out.put("profiles", profileStore.list(scriptId).stream().map(p -> Map.of(
                "id", p.id(),
                "name", p.name(),
                "folder", p.folder() != null ? p.folder() : "",
                "updatedAt", p.updatedAt() != null ? p.updatedAt().toString() : ""
        )).toList());
        out.put("versions", vers.stream().limit(20)
                .map(v -> ScriptApiController.toVersionSummaryDto(v, scripts.hasFiles(v)))
                .toList());

        if (targetVer != null) {
            boolean hasFiles = scripts.hasFiles(targetVer);
            out.put("version", ScriptApiController.toVersionDto(targetVer, hasFiles));
            if (hasFiles && (filePath != null || includeSource)) {
                byte[] zipBytes = scripts.zipBytes(targetVer);
                Map<String, String> sourceFiles = new LinkedHashMap<>();
                Map<String, String> binaryFiles = new LinkedHashMap<>();
                boolean contentTruncated = false;
                List<String> omittedFiles = new ArrayList<>();
                if (filePath != null) {
                    String safePath = ZipUtil.safePath(filePath);
                    if (safePath == null) {
                        throw new IllegalArgumentException("Недопустимый путь файла: " + filePath);
                    }
                    byte[] raw = ZipUtil.read(new ByteArrayInputStream(zipBytes), safePath);
                    if (raw == null) {
                        throw new IllegalArgumentException("Файл не найден в версии скрипта: " + safePath);
                    }
                    String text = tryDecodeUtf8(raw);
                    if (text != null) {
                        sourceFiles.put(safePath, text);
                    } else {
                        binaryFiles.put(safePath, Base64.getEncoder().encodeToString(raw));
                    }
                } else if (targetVer.getFiles() != null) {
                    final long maxInlineBudget = 128 * 1024L;
                    long budget = maxInlineBudget;
                    Set<String> candidatePaths = new LinkedHashSet<>();
                    for (ScriptVersion.FileEntry fe : targetVer.getFiles()) {
                        String p = fe.path();
                        if (p != null && isInlineSourceExt(p) && fe.size() <= maxInlineBudget) {
                            candidatePaths.add(p);
                        }
                    }
                    Map<String, byte[]> extracted = readSelectedZipEntries(zipBytes, candidatePaths, maxInlineBudget * 2);
                    for (ScriptVersion.FileEntry fe : targetVer.getFiles()) {
                        String p = fe.path();
                        if (p == null || !isInlineSourceExt(p)) {
                            continue;
                        }
                        byte[] raw = extracted.get(p);
                        if (raw == null || fe.size() > budget || raw.length > budget || budget <= 0) {
                            contentTruncated = true;
                            omittedFiles.add(p);
                            continue;
                        }
                        String text = tryDecodeUtf8(raw);
                        if (text != null) {
                            budget -= raw.length;
                            sourceFiles.put(p, text);
                        }
                    }
                }
                out.put("sourceFiles", sourceFiles);
                if (!binaryFiles.isEmpty()) {
                    out.put("binaryFiles", binaryFiles);
                }
                out.put("contentTruncated", contentTruncated);
                if (contentTruncated) {
                    out.put("omittedFiles", omittedFiles);
                }
            }
        }
        return out;
    }

    private Map<String, Object> saveScriptTool(JsonNode args, CallContext ctx) throws IOException {
        Long scriptId = optLong(args, "scriptId");
        String name = optStr(args, "name");
        String description = optStr(args, "description");
        String entrypoint = optStr(args, "entrypoint");
        String comment = optStr(args, "comment");
        boolean replaceAllFiles = optBool(args, "replaceAllFiles", false);
        List<String> deleteFiles = optStrList(args, "deleteFiles");

        JsonNode filesNode = args != null ? args.get("files") : null;
        if (filesNode == null || !filesNode.isArray() || filesNode.isEmpty()) {
            throw new IllegalArgumentException("Передайте непустой массив files: [{ path, content }] или [{ path, base64 }]");
        }

        Map<String, byte[]> fileBytes = new LinkedHashMap<>();
        String prevEntrypoint = null;
        if (scriptId != null && !replaceAllFiles) {
            Optional<ScriptVersion> latestOpt = scripts.latest(scriptId);
            if (latestOpt.isPresent() && scripts.hasFiles(latestOpt.get())) {
                ScriptVersion prev = latestOpt.get();
                prevEntrypoint = prev.getEntrypoint();
                fileBytes.putAll(ZipUtil.readAll(new ByteArrayInputStream(scripts.zipBytes(prev))));
            }
            for (String del : deleteFiles) {
                String safeDel = ZipUtil.safePath(del);
                if (safeDel != null) {
                    fileBytes.remove(safeDel);
                }
            }
        }

        List<String> uploadedPaths = new ArrayList<>();
        for (JsonNode fn : filesNode) {
            SandboxService.FileIn parsed = parseMcpFileNode(fn);
            byte[] data = parsed.base64() != null
                    ? Base64.getDecoder().decode(parsed.base64())
                    : (parsed.text() != null ? parsed.text() : "").getBytes(StandardCharsets.UTF_8);
            fileBytes.put(parsed.path(), data);
            uploadedPaths.add(parsed.path());
        }

        if (fileBytes.isEmpty()) {
            throw new IllegalArgumentException("Набор файлов версии скрипта пуст");
        }

        String effEntry;
        if (entrypoint != null) {
            effEntry = ZipUtil.safePath(entrypoint);
            if (effEntry == null || !fileBytes.containsKey(effEntry)) {
                throw new IllegalArgumentException("entrypoint «" + entrypoint + "» должен указывать на один из файлов версии: " + fileBytes.keySet());
            }
        } else if (prevEntrypoint != null && fileBytes.containsKey(prevEntrypoint)) {
            effEntry = prevEntrypoint;
        } else {
            effEntry = chooseScriptEntrypoint(uploadedPaths.isEmpty() ? fileBytes.keySet() : uploadedPaths, fileBytes.keySet());
        }

        ScriptVersion savedVer;
        if (scriptId == null) {
            if (name == null) {
                throw new IllegalArgumentException("Для создания нового скрипта укажите параметр name");
            }
            savedVer = scripts.createFromFiles(
                    name,
                    description != null ? description : "",
                    fileBytes,
                    effEntry,
                    comment != null ? comment : "Создано через MCP (" + ctx.username() + ")"
            );
        } else {
            savedVer = scripts.addVersionFromFiles(
                    scriptId,
                    fileBytes,
                    effEntry,
                    comment != null ? comment : "Обновлено через MCP (" + ctx.username() + ")"
            );
        }

        List<String> manualOperations = optStrList(args, "operations");
        for (String manualOp : manualOperations) {
            if (manualOp != null && !manualOp.isBlank()) {
                savedVer = scripts.addOperation(savedVer.getScriptId(), savedVer.getId(), manualOp.strip());
            }
        }

        if (args != null && args.hasNonNull("env")) {
            boolean replaceEnv = optBool(args, "replaceEnv", false);
            Script targetScript = scripts.get(savedVer.getScriptId());
            Map<String, String> mergedEnv = new LinkedHashMap<>();
            if (!replaceEnv && targetScript.getEnv() != null) {
                mergedEnv.putAll(targetScript.getEnv());
            }
            optStrMap(args, "env").forEach((k, v) -> {
                if (!MCP_ENV_NAME.matcher(k).matches()) {
                    throw new IllegalArgumentException("Некорректное имя переменной окружения «" + k + "»");
                }
                mergedEnv.put(k, v);
            });
            scripts.updateEnv(savedVer.getScriptId(), mergedEnv);
        }

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("createdNewScript", scriptId == null);
        out.put("scriptId", savedVer.getScriptId());
        out.put("versionId", savedVer.getId());
        out.put("versionNumber", savedVer.getNumber());
        out.put("entrypoint", savedVer.getEntrypoint());
        out.put("filesCount", savedVer.getFiles() != null ? savedVer.getFiles().size() : fileBytes.size());
        out.put("validForModel", savedVer.isValidForModel());
        out.put("invalidReason", savedVer.getInvalidReason());
        out.put("operations", savedVer.getOperations() != null ? savedVer.getOperations() : List.of());
        out.put("warnings", savedVer.getWarnings() != null ? savedVer.getWarnings() : List.of());
        return out;
    }

    private Map<String, Object> runSandboxTool(JsonNode args, CallContext ctx) throws Exception {
        Long scriptId = optLong(args, "scriptId");
        Long versionId = optLong(args, "versionId");
        Long profileId = optLong(args, "profileId");
        String requestedEntrypoint = optStr(args, "entrypoint");
        String requestedExec = optStr(args, "exec");
        int vus = optInt(args, "vus", 1, 1, 20);
        int iterations = optInt(args, "iterations", 1, 1, 200);
        int maxDurationSec = optInt(args, "maxDurationSec", 20, 5, 120);
        Integer rawWaitSec = optInt(args, "waitSec");
        int waitSec = rawWaitSec != null
                ? Math.max(2, Math.min(130, rawWaitSec))
                : Math.min(130, Math.max(30, maxDurationSec + 10));
        int maxOutputLines = optInt(args, "maxOutputLines", 800, 50, 5000);
        Map<String, String> env = new LinkedHashMap<>();
        List<String> flags = optStrList(args, "flags");

        Map<String, SandboxService.FileIn> mergedFiles = new LinkedHashMap<>();
        ScriptVersion ver = null;
        List<String> profileEnabledOps = new ArrayList<>();
        if (scriptId != null) {
            Script s = scripts.get(scriptId);
            if (s.getEnv() != null) {
                env.putAll(s.getEnv());
            }
            if (profileId != null) {
                var prof = profileStore.find(scriptId, profileId)
                        .orElseThrow(() -> new IllegalArgumentException("Профиль нагрузки #" + profileId + " не найден"));
                LoadForm pf = LoadJson.fromJson(prof.data());
                env.putAll(LoadForm.parseKv(pf.getEnvText()));
                if (pf.getOps() != null) {
                    for (LoadForm.OpForm op : pf.getOps()) {
                        if (op != null && op.isEnabled() && !op.blank()) {
                            String fn = op.getExecFn() != null && !op.getExecFn().isBlank() ? op.getExecFn().strip() : op.getName().strip();
                            if (!fn.isEmpty()) {
                                profileEnabledOps.add(fn);
                            }
                        }
                    }
                }
            }
            ver = versionId != null
                    ? scripts.version(scriptId, versionId)
                    : scripts.latest(scriptId).orElseThrow(() -> new IllegalArgumentException("У скрипта нет версий"));
            byte[] zipBytes = scripts.zipBytes(ver);
            Map<String, byte[]> extracted = ZipUtil.readAll(new ByteArrayInputStream(zipBytes));
            for (var e : extracted.entrySet()) {
                mergedFiles.put(e.getKey(), SandboxService.FileIn.ofBytes(e.getKey(), e.getValue()));
            }
        } else if (profileId != null) {
            throw new IllegalArgumentException("Для использования profileId укажите также scriptId");
        }

        env.putAll(optStrMap(args, "env"));

        List<String> inlinePaths = new ArrayList<>();
        JsonNode filesNode = args != null ? args.get("files") : null;
        if (filesNode != null && !filesNode.isNull()) {
            if (!filesNode.isArray()) {
                throw new IllegalArgumentException("Параметр files должен быть массивом объектов [{ path, content }]");
            }
            for (JsonNode fn : filesNode) {
                SandboxService.FileIn fileIn = parseMcpFileNode(fn);
                mergedFiles.put(fileIn.path(), fileIn);
                inlinePaths.add(fileIn.path());
            }
        }

        if (mergedFiles.isEmpty()) {
            throw new IllegalArgumentException("Укажите scriptId либо передайте массив files для запуска в песочнице");
        }

        String entrypoint;
        if (requestedEntrypoint != null) {
            String safeEntry = ZipUtil.safePath(requestedEntrypoint);
            if (safeEntry == null || !mergedFiles.containsKey(safeEntry)) {
                throw new IllegalArgumentException("Указанный entrypoint «" + requestedEntrypoint
                        + "» не найден среди файлов: " + mergedFiles.keySet());
            }
            entrypoint = safeEntry;
        } else if (ver != null && ver.getEntrypoint() != null && mergedFiles.containsKey(ver.getEntrypoint())) {
            entrypoint = ver.getEntrypoint();
        } else {
            entrypoint = chooseScriptEntrypoint(inlinePaths.isEmpty() ? mergedFiles.keySet() : inlinePaths, mergedFiles.keySet());
        }

        String exec = requestedExec;
        if (exec == null) {
            List<String> analyzedOps = extractFileOperations(mergedFiles.get(entrypoint));
            for (String profFn : profileEnabledOps) {
                if (analyzedOps.isEmpty() || analyzedOps.contains(profFn)) {
                    exec = profFn;
                    break;
                }
            }
            if (exec == null && !analyzedOps.isEmpty()) {
                exec = analyzedOps.get(0);
            }
            if (exec == null && ver != null && ver.getOperations() != null && !ver.getOperations().isEmpty()) {
                exec = ver.getOperations().get(0).name();
            }
        }

        boolean isAdmin = ctx.role() == Role.ADMIN;
        SandboxService.StartResult started = sandbox.startDetailed(new SandboxService.RunRequest(
                new ArrayList<>(mergedFiles.values()),
                entrypoint,
                exec,
                vus,
                iterations,
                maxDurationSec,
                env,
                flags
        ), ctx.username(), isAdmin);
        String sessionId = started.id();

        sandbox.awaitDone(sessionId, waitSec, java.util.concurrent.TimeUnit.SECONDS);
        SandboxService.Chunk latest = sandbox.read(sessionId, 0, ctx.username(), isAdmin);
        boolean timedOutWaiting = false;
        if (!latest.done()) {
            timedOutWaiting = true;
            sandbox.stopByWaitTimeout(sessionId, waitSec, 5_000L);
            latest = sandbox.read(sessionId, 0, ctx.username(), isAdmin);
        }

        List<String> formattedLines = formatSandboxOutput(latest.lines(), maxOutputLines);
        long errorLinesCount = latest.lines().stream()
                .filter(l -> "ERROR".equalsIgnoreCase(l.level()))
                .count();
        List<String> errors = latest.lines().stream()
                .filter(l -> "ERROR".equalsIgnoreCase(l.level()))
                .limit(25)
                .map(SandboxService.Line::text)
                .toList();
        boolean ok = !timedOutWaiting
                && latest.done()
                && latest.exitCode() != null
                && latest.exitCode() == 0
                && latest.note() == null
                && errorLinesCount == 0;

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", ok);
        out.put("sessionId", sessionId);
        out.put("entrypoint", started.entrypoint());
        out.put("exec", started.exec());
        out.put("done", latest.done());
        out.put("timedOutWaiting", timedOutWaiting);
        out.put("exitCode", latest.exitCode());
        out.put("errorLinesCount", errorLinesCount);
        if (!errors.isEmpty()) {
            out.put("errors", errors);
        }
        out.put("note", latest.note());
        out.put("linesCount", latest.lines().size());
        out.put("truncated", latest.lines().size() > maxOutputLines);
        out.put("output", formattedLines);
        return out;
    }

    private static SandboxService.FileIn parseMcpFileNode(JsonNode fn) {
        if (fn == null || !fn.isObject()) {
            throw new IllegalArgumentException("Каждый элемент files должен быть объектом { path, content | base64 }");
        }
        String rawPath = reqStr(fn, "path");
        String safePath = ZipUtil.safePath(rawPath);
        if (safePath == null) {
            throw new IllegalArgumentException("Недопустимый путь файла: " + rawPath);
        }
        boolean hasBase64 = fn.hasNonNull("base64") && !fn.get("base64").asText("").isBlank();
        boolean hasContent = fn.has("content") && !fn.get("content").isNull();
        boolean hasText = fn.has("text") && !fn.get("text").isNull();
        if (!hasBase64 && !hasContent && !hasText) {
            throw new IllegalArgumentException("Для файла «" + safePath + "» укажите текстовое поле content либо бинарное поле base64");
        }
        if (hasBase64) {
            String b64 = fn.get("base64").asText("").strip();
            int comma = b64.indexOf(',');
            if (b64.startsWith("data:") && comma > 0) {
                b64 = b64.substring(comma + 1).strip();
            }
            try {
                Base64.getDecoder().decode(b64);
            } catch (IllegalArgumentException e) {
                throw new IllegalArgumentException("Некорректный Base64 для файла «" + safePath + "»: " + e.getMessage());
            }
            return new SandboxService.FileIn(safePath, null, b64);
        }
        String text = hasContent ? fn.get("content").asText("") : fn.get("text").asText("");
        return new SandboxService.FileIn(safePath, text, null);
    }

    private static String chooseScriptEntrypoint(Collection<String> preferredOrder, Set<String> allPaths) {
        for (String std : PREFERRED_ENTRYPOINTS) {
            if (allPaths.contains(std)) {
                return std;
            }
        }
        for (String p : preferredOrder) {
            if (isJsCodeExt(p) && allPaths.contains(p)) {
                return p;
            }
        }
        for (String p : allPaths) {
            if (isJsCodeExt(p)) {
                return p;
            }
        }
        return preferredOrder.isEmpty() ? allPaths.iterator().next() : preferredOrder.iterator().next();
    }

    private static boolean isJsCodeExt(String path) {
        if (path == null) return false;
        String low = path.toLowerCase(Locale.ROOT);
        return low.endsWith(".js") || low.endsWith(".mjs") || low.endsWith(".cjs") || low.endsWith(".ts");
    }

    private static boolean isInlineSourceExt(String path) {
        if (path == null) return false;
        String low = path.toLowerCase(Locale.ROOT);
        return isJsCodeExt(low) || low.endsWith(".json") || low.endsWith(".yaml") || low.endsWith(".yml")
                || low.endsWith(".proto") || low.endsWith(".avsc") || low.endsWith(".graphql")
                || low.endsWith(".gql") || low.endsWith(".sql");
    }

    private static List<String> extractFileOperations(SandboxService.FileIn file) {
        if (file == null || !isJsCodeExt(file.path())) {
            return List.of();
        }
        String src;
        if (file.text() != null) {
            src = file.text();
        } else if (file.rawBytes() != null) {
            src = tryDecodeUtf8(file.rawBytes());
        } else if (file.base64() != null && !file.base64().isEmpty()) {
            src = tryDecodeUtf8(Base64.getDecoder().decode(file.base64()));
        } else {
            src = null;
        }
        if (src == null || src.isBlank()) {
            return List.of();
        }
        return ScriptAnalyzer.analyze(src).operations().stream()
                .map(ScriptAnalyzer.Operation::name)
                .toList();
    }

    private static String tryDecodeUtf8(byte[] data) {
        if (data == null) return null;
        for (byte b : data) {
            if (b == 0) {
                return null;
            }
        }
        try {
            return StandardCharsets.UTF_8.newDecoder()
                    .onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT)
                    .decode(ByteBuffer.wrap(data))
                    .toString();
        } catch (CharacterCodingException e) {
            return null;
        }
    }

    static List<String> formatSandboxOutput(List<SandboxService.Line> lines, int maxOutputLines) {
        if (lines == null || lines.isEmpty()) {
            return List.of();
        }
        if (lines.size() <= maxOutputLines) {
            return lines.stream()
                    .map(l -> "[" + l.level() + "] " + l.text())
                    .toList();
        }
        int headCount = Math.min(250, Math.max(15, maxOutputLines / 3));
        int tailCount = Math.max(20, maxOutputLines - headCount);
        int skipped = lines.size() - headCount - tailCount;
        List<String> out = new ArrayList<>(headCount + tailCount + 1);
        for (int i = 0; i < headCount; i++) {
            SandboxService.Line l = lines.get(i);
            out.add("[" + l.level() + "] " + l.text());
        }
        out.add("[WARN] … пропущено " + skipped + " строк вывода (всего " + lines.size()
                + ", при необходимости увеличьте maxOutputLines) …");
        for (int i = lines.size() - tailCount; i < lines.size(); i++) {
            SandboxService.Line l = lines.get(i);
            out.add("[" + l.level() + "] " + l.text());
        }
        return out;
    }

    private Map<String, Object> saveLoadProfileTool(JsonNode args, CallContext ctx) {
        long scriptId = reqLong(args, "scriptId");
        String profileName = optStr(args, "profileName");
        String folder = optStr(args, "folder");
        Long baseFromProfileId = optLong(args, "baseFromProfileId");

        Script s = scripts.get(scriptId);
        LoadForm form;
        if (baseFromProfileId != null) {
            var p = profileStore.find(scriptId, baseFromProfileId)
                    .orElseThrow(() -> new IllegalArgumentException("Профиль #" + baseFromProfileId + " не найден"));
            form = LoadJson.fromJson(p.data());
        } else if (profileName != null) {
            var existing = profileStore.list(scriptId).stream()
                    .filter(p -> p.name().equalsIgnoreCase(profileName))
                    .findFirst();
            form = existing.isPresent() ? LoadJson.fromJson(existing.get().data()) : load.toForm(scriptId);
        } else {
            form = load.toForm(scriptId);
        }
        load.filterAndCompleteForActiveVersion(scriptId, form);

        Integer genCount = optInt(args, "generatorCount");
        if (genCount != null) {
            form.setGeneratorCount(Math.max(1, Math.min(200, genCount)));
        }
        int effGens = Math.max(1, form.getGeneratorCount() != null ? form.getGeneratorCount() : s.getGeneratorCount());

        Double levelPct = optDouble(args, "levelPct");
        if (levelPct != null) {
            if (levelPct <= 0) {
                throw new IllegalArgumentException("Параметр levelPct должен быть больше 0");
            }
            form.setLevelPct(levelPct);
        }
        Double holdMinutes = optDouble(args, "holdMinutes");
        if (holdMinutes != null) {
            if (holdMinutes * 60 < 1) {
                throw new IllegalArgumentException("Параметр holdMinutes должен быть не меньше 1 секунды (0.02 мин)");
            }
            form.setHoldMinutes(holdMinutes);
        }
        String topDuration = optStr(args, "duration");
        if (topDuration != null) {
            double durSec = ConfigDuration.parse(topDuration, -1);
            if (durSec < 1) {
                throw new IllegalArgumentException("Некорректная длительность duration «" + topDuration + "» (например '10m', '600s', '1h')");
            }
            form.setHoldMinutes(durSec / 60.0);
        }
        if (args != null && args.has("warmupDuration")) {
            String w = optStr(args, "warmupDuration");
            form.setBaseWarmupDuration(w != null ? w : "");
        }

        if (args != null && args.hasNonNull("env")) {
            boolean replaceEnv = optBool(args, "replaceEnv", false);
            Map<String, String> mergedEnv = replaceEnv ? new LinkedHashMap<>() : new LinkedHashMap<>(LoadForm.parseKv(form.getEnvText()));
            mergedEnv.putAll(optStrMap(args, "env"));
            form.setEnvText(LoadForm.formatKv(mergedEnv));
        }

        if (args != null && args.hasNonNull("operations") && args.get("operations").isArray()) {
            boolean replaceOperations = optBool(args, "replaceOperations", false);
            Map<String, LoadForm.OpForm> byExec = new LinkedHashMap<>();
            if (form.getOps() != null) {
                for (LoadForm.OpForm op : form.getOps()) {
                    if (replaceOperations) {
                        op.setEnabled(false);
                    }
                    String key = op.getExecFn() != null && !op.getExecFn().isBlank() ? op.getExecFn() : op.getName();
                    if (key != null) byExec.put(key, op);
                }
            }
            for (JsonNode on : args.get("operations")) {
                String execFn = optStr(on, "execFn");
                String opName = optStr(on, "name");
                String lookup = execFn != null ? execFn : opName;
                if (lookup == null) {
                    throw new IllegalArgumentException("Каждая операция в operations должна содержать execFn или name");
                }
                LoadForm.OpForm target = byExec.computeIfAbsent(lookup, k -> {
                    LoadForm.OpForm nf = new LoadForm.OpForm();
                    nf.setExecFn(execFn != null ? execFn : k);
                    nf.setName(opName != null ? opName : k);
                    return nf;
                });
                if (opName != null) target.setName(opName);
                if (execFn != null) target.setExecFn(execFn);
                if (on.has("slaPercentile") && optInt(on, "slaPercentile") != null) target.setSlaPercentile(optInt(on, "slaPercentile"));
                if (on.has("slaThresholdMs")) target.setSlaThresholdMs(optDouble(on, "slaThresholdMs"));
                if (on.has("maxErrorPct")) target.setMaxErrorPct(optDouble(on, "maxErrorPct"));
                if (on.has("expectedDurationSec")) target.setExpectedDurationSec(optDouble(on, "expectedDurationSec"));
                if (on.has("failureSource") && optStr(on, "failureSource") != null) {
                    target.setFailureSource(OperationSpec.FailureSource.valueOf(optStr(on, "failureSource").toUpperCase(Locale.ROOT)));
                }
                normalizeMcpOperationForm(on, target, form, topDuration, effGens);
            }
            form.setOps(new ArrayList<>(byExec.values()));
        }

        if (args != null && args.hasNonNull("dataFiles") && args.get("dataFiles").isArray()) {
            Map<String, LoadForm.DataForm> byPath = new LinkedHashMap<>();
            if (form.getDataFiles() != null) {
                for (LoadForm.DataForm df : form.getDataFiles()) {
                    if (df != null && df.getPath() != null) {
                        byPath.put(df.getPath(), df);
                    }
                }
            }
            for (JsonNode dn : args.get("dataFiles")) {
                String path = ZipUtil.safePath(reqStr(dn, "path"));
                if (path == null) {
                    continue;
                }
                LoadForm.DataForm df = byPath.computeIfAbsent(path, p -> {
                    LoadForm.DataForm n = new LoadForm.DataForm();
                    n.setPath(p);
                    return n;
                });
                String modeStr = optStr(dn, "mode");
                if (modeStr != null) {
                    df.setMode(ScriptDataFile.Mode.valueOf(modeStr.toUpperCase(Locale.ROOT)));
                }
                if (dn.has("hasHeader")) df.setHasHeader(optBool(dn, "hasHeader", df.isHasHeader()));
                if (dn.has("consumed")) df.setConsumed(optBool(dn, "consumed", df.isConsumed()));
            }
            form.setDataFiles(new ArrayList<>(byPath.values()));
        }

        LoadForm.StopForm stop = form.getStop() != null ? form.getStop() : new LoadForm.StopForm();
        if (args != null && args.hasNonNull("autoStop") && args.get("autoStop").isObject()) {
            JsonNode as = args.get("autoStop");
            if (as.has("rateEnabled")) stop.setRateEnabled(optBool(as, "rateEnabled", stop.isRateEnabled()));
            if (as.has("minRatePct") && optDouble(as, "minRatePct") != null) stop.setMinRatePct(optDouble(as, "minRatePct"));
            if (as.has("droppedEnabled")) stop.setDroppedEnabled(optBool(as, "droppedEnabled", stop.isDroppedEnabled()));
            if (as.has("maxDroppedPct") && optDouble(as, "maxDroppedPct") != null) stop.setMaxDroppedPct(optDouble(as, "maxDroppedPct"));
            if (as.has("errorsEnabled")) stop.setErrorsEnabled(optBool(as, "errorsEnabled", stop.isErrorsEnabled()));
            if (as.has("percentileEnabled")) stop.setPercentileEnabled(optBool(as, "percentileEnabled", stop.isPercentileEnabled()));
            if (as.has("slaMultiplier") && optDouble(as, "slaMultiplier") != null) stop.setSlaMultiplier(optDouble(as, "slaMultiplier"));
            if (as.has("consecutive") && optInt(as, "consecutive") != null) stop.setConsecutive(optInt(as, "consecutive"));
            if (as.has("windowSec") && optInt(as, "windowSec") != null) stop.setWindowSec(optInt(as, "windowSec"));
            if (as.has("extraStepOnMaxSearch")) stop.setExtraStepOnMaxSearch(optBool(as, "extraStepOnMaxSearch", stop.isExtraStepOnMaxSearch()));
        }

        if (args != null && args.hasNonNull("customChecks") && args.get("customChecks").isArray()) {
            List<LoadForm.CustomCheckForm> checks = new ArrayList<>();
            for (JsonNode cn : args.get("customChecks")) {
                LoadForm.CustomCheckForm cf = new LoadForm.CustomCheckForm();
                cf.setName(reqStr(cn, "name"));
                cf.setPromql(reqStr(cn, "promql"));
                if (optStr(cn, "cmp") != null) cf.setCmp(optStr(cn, "cmp"));
                if (optDouble(cn, "threshold") != null) cf.setThreshold(optDouble(cn, "threshold"));
                if (cn.has("unit")) cf.setUnit(optStr(cn, "unit") != null ? optStr(cn, "unit") : "");
                if (cn.has("stepSla")) cf.setStepSla(optBool(cn, "stepSla", true));
                if (cn.has("autoStop")) cf.setAutoStop(optBool(cn, "autoStop", false));
                if (cn.has("agg") && optStr(cn, "agg") != null) cf.setAgg(optStr(cn, "agg"));
                if (cn.has("sourceId")) cf.setSourceId(optLong(cn, "sourceId"));
                checks.add(cf);
            }
            stop.setCustomChecks(checks);
        }
        form.setStop(stop);

        if (profileName == null) {
            load.save(scriptId, form);
            audit.record("mcp.load.save_base", "script", scriptId, Map.of());
            RunPlan plan = planner.plan(scriptId, effGens);
            long enabledCount = form.getOps() == null ? 0 : form.getOps().stream().filter(LoadForm.OpForm::isEnabled).count();
            Map<String, Object> res = new LinkedHashMap<>();
            res.put("ok", true);
            res.put("mode", "base");
            res.put("scriptId", scriptId);
            res.put("enabledOperationsCount", enabledCount);
            res.put("planOk", plan.ok());
            res.put("planErrors", plan.errors());
            res.put("planWarnings", plan.warnings());
            return res;
        }

        if (form.getOps() != null) {
            form.getOps().removeIf(LoadForm.OpForm::blank);
            form.getOps().forEach(LoadForm.OpForm::parseScenario);
        }
        if (form.getOps() == null || form.getOps().stream().noneMatch(LoadForm.OpForm::isEnabled)) {
            throw new IllegalArgumentException("В профиле должна быть хотя бы одна включённая операция");
        }
        load.build(scriptId, form);
        LoadForm toStore = load.withPreservedInactiveProfileOps(scriptId, profileName, form);
        var saved = profileStore.save(scriptId, profileName, folder, LoadJson.toJson(toStore), ctx.username());
        audit.record("mcp.load.save_profile", "load_profile", saved.id(), Map.of("scriptId", scriptId, "name", profileName));
        RunPlan plan = planner.plan(scriptId, effGens, load.fromProfile(scriptId, saved.id()));
        long enabledCount = form.getOps().stream().filter(LoadForm.OpForm::isEnabled).count();
        Map<String, Object> res = new LinkedHashMap<>();
        res.put("ok", true);
        res.put("mode", "profile");
        res.put("scriptId", scriptId);
        res.put("profileId", saved.id());
        res.put("profileName", profileName);
        res.put("updated", saved.updated());
        res.put("enabledOperationsCount", enabledCount);
        res.put("planOk", plan.ok());
        res.put("planErrors", plan.errors());
        res.put("planWarnings", plan.warnings());
        return res;
    }

    private static void normalizeMcpOperationForm(JsonNode on, LoadForm.OpForm target, LoadForm form,
                                                  String topDuration, int effGens) {
        boolean hasScenarioObj = on.hasNonNull("scenario") && on.get("scenario").isObject();
        Double reqRate = on.has("ratePerSec") ? optDouble(on, "ratePerSec") : null;
        if (reqRate != null) {
            target.setRatePerSec(reqRate);
        }
        Integer reqVus = optInt(on, "vus");
        Integer reqIterations = optInt(on, "iterations");
        Integer reqPacingMs = optInt(on, "pacingMs");
        String explicitExec = on.has("executor") ? optStr(on, "executor") : null;

        if (on.has("enabled")) {
            target.setEnabled(optBool(on, "enabled", true));
        } else if (reqRate != null && reqRate <= 0 && !hasScenarioObj && reqVus == null && reqIterations == null) {
            target.setEnabled(false);
        } else {
            // Любая операция, явно переданная в operations, включается автоматически
            target.setEnabled(true);
        }

        if (!target.isEnabled()) {
            if (explicitExec != null) {
                target.setExecutor(explicitExec);
            }
            if (hasScenarioObj) {
                target.setScenario(MAPPER.convertValue(on.get("scenario"), new TypeReference<>() {}));
            }
            return;
        }

        int defaultHoldSec = Math.max(1, (int) Math.round(form.getHoldMinutes() * 60));
        String opDurRaw = optStr(on, "duration");
        int opHoldSec = defaultHoldSec;
        if (opDurRaw != null) {
            double sec = ConfigDuration.parse(opDurRaw, -1);
            if (sec < 1) {
                throw new IllegalArgumentException("Операция «" + target.getName() + "»: некорректная длительность duration «" + opDurRaw + "»");
            }
            opHoldSec = (int) Math.round(sec);
        }
        String opDurStr = opDurRaw != null ? opDurRaw : (topDuration != null ? topDuration : (opHoldSec + "s"));
        if (reqPacingMs != null && reqPacingMs > 0 && !on.has("expectedDurationSec")) {
            target.setExpectedDurationSec(Math.max(0.3, reqPacingMs / 1000.0));
        }
        double expDur = target.getExpectedDurationSec() != null && target.getExpectedDurationSec() > 0
                ? target.getExpectedDurationSec()
                : 0.3;

        if (hasScenarioObj) {
            Map<String, Object> scMap = new LinkedHashMap<>(
                    MAPPER.convertValue(on.get("scenario"), new TypeReference<Map<String, Object>>() {}));
            String exec = explicitExec != null ? explicitExec : inferExecutorFromScenario(scMap, target.getExecutor(), reqRate);
            if ("constant-arrival-rate".equals(exec)) {
                if (!scMap.containsKey("rate") && target.getRatePerSec() != null && target.getRatePerSec() > 0) {
                    var conv = ProfileConverter.toConstantArrivalRate(
                            target.getRatePerSec(), form.getLevelPct(), opHoldSec, expDur, effGens, scMap);
                    scMap = new LinkedHashMap<>(conv.scenario());
                    if (opDurRaw != null || topDuration != null) {
                        scMap.put("duration", opDurStr);
                    }
                    target.setRatePerSec(conv.ratePerSec());
                } else {
                    scMap.putIfAbsent("timeUnit", "1s");
                    scMap.putIfAbsent("duration", opDurStr);
                    double rateNum = scMap.get("rate") instanceof Number n ? n.doubleValue() : 1.0;
                    double unitSec = Math.max(1.0, ConfigDuration.seconds(scMap.get("timeUnit"), 1.0));
                    double rps = rateNum / unitSec;
                    long clusterPre = Math.max(effGens, (long) Math.ceil(rps * expDur * 1.5 - 1e-9));
                    long perGenPre = Math.max(1L, (long) Math.ceil((double) clusterPre / effGens));
                    scMap.putIfAbsent("preAllocatedVUs", perGenPre);
                    long preVal = scMap.get("preAllocatedVUs") instanceof Number n ? Math.max(1L, n.longValue()) : perGenPre;
                    scMap.putIfAbsent("maxVUs", preVal * 3);
                }
            } else if ("ramping-arrival-rate".equals(exec) && !scMap.isEmpty()) {
                scMap.putIfAbsent("timeUnit", "1s");
                double unitSec = Math.max(1.0, ConfigDuration.seconds(scMap.get("timeUnit"), 1.0));
                double peakTarget = scMap.get("startRate") instanceof Number n ? n.doubleValue() : 1.0;
                if (scMap.get("stages") instanceof Iterable<?> stages) {
                    for (Object st : stages) {
                        if (st instanceof Map<?, ?> sm && sm.get("target") instanceof Number tn) {
                            peakTarget = Math.max(peakTarget, tn.doubleValue());
                        }
                    }
                }
                double rps = Math.max(0.1, peakTarget / unitSec);
                long clusterPre = Math.max(effGens, (long) Math.ceil(rps * expDur * 1.5 - 1e-9));
                long perGenPre = Math.max(1L, (long) Math.ceil((double) clusterPre / effGens));
                scMap.putIfAbsent("preAllocatedVUs", perGenPre);
                long preVal = scMap.get("preAllocatedVUs") instanceof Number n ? Math.max(1L, n.longValue()) : perGenPre;
                scMap.putIfAbsent("maxVUs", preVal * 3);
            } else if ("constant-vus".equals(exec)) {
                scMap.putIfAbsent("vus", reqVus != null ? Math.max(1, reqVus) : 1);
                scMap.putIfAbsent("duration", opDurStr);
            } else if ("per-vu-iterations".equals(exec) || "shared-iterations".equals(exec)) {
                scMap.putIfAbsent("vus", reqVus != null ? Math.max(1, reqVus) : 1);
                scMap.putIfAbsent("iterations", reqIterations != null ? Math.max(1, reqIterations) : 1);
            }
            mergePacingEnv(scMap, reqPacingMs);
            target.setExecutor(exec);
            target.setScenario(scMap);
            return;
        }

        boolean vuMode = reqVus != null || reqIterations != null
                || "constant-vus".equals(explicitExec)
                || "per-vu-iterations".equals(explicitExec)
                || "shared-iterations".equals(explicitExec)
                || "externally-controlled".equals(explicitExec);
        if (vuMode) {
            Map<String, Object> scMap = new LinkedHashMap<>();
            if (target.getScenario().get("env") instanceof Map<?, ?> oldEnv) {
                scMap.put("env", new LinkedHashMap<>(oldEnv));
            }
            if (target.getScenario().get("tags") instanceof Map<?, ?> oldTags) {
                scMap.put("tags", new LinkedHashMap<>(oldTags));
            }
            if (target.getScenario().containsKey("startTime")) {
                scMap.put("startTime", target.getScenario().get("startTime"));
            }
            if (target.getScenario().containsKey("gracefulStop")) {
                scMap.put("gracefulStop", target.getScenario().get("gracefulStop"));
            }
            int vusVal = reqVus != null ? Math.max(1, reqVus)
                    : (target.getScenario().get("vus") instanceof Number n ? Math.max(1, n.intValue()) : 1);
            if (reqIterations != null || "per-vu-iterations".equals(explicitExec) || "shared-iterations".equals(explicitExec)) {
                String exec = "shared-iterations".equals(explicitExec) ? "shared-iterations" : "per-vu-iterations";
                int iterVal = reqIterations != null ? Math.max(1, reqIterations)
                        : (target.getScenario().get("iterations") instanceof Number n ? Math.max(1, n.intValue()) : 1);
                scMap.put("vus", vusVal);
                scMap.put("iterations", iterVal);
                if (opDurRaw != null) {
                    scMap.put("maxDuration", opDurRaw);
                }
                mergePacingEnv(scMap, reqPacingMs);
                target.setExecutor(exec);
                target.setScenario(scMap);
            } else {
                String exec = "externally-controlled".equals(explicitExec) ? "externally-controlled" : "constant-vus";
                scMap.put("vus", vusVal);
                scMap.put("duration", opDurStr);
                if (target.getScenario().containsKey("warmup") && !"externally-controlled".equals(exec)) {
                    scMap.put("warmup", target.getScenario().get("warmup"));
                }
                mergePacingEnv(scMap, reqPacingMs);
                target.setExecutor(exec);
                target.setScenario(scMap);
            }
            return;
        }

        // Открытая модель по ratePerSec (или пересчёт существующей constant-arrival-rate при новой длительности)
        Double rps = target.getRatePerSec();
        if (rps != null && rps > 0) {
            Map<String, Object> extras = new LinkedHashMap<>();
            Map<String, Object> prev = target.getScenario();
            for (String keepKey : List.of("startTime", "gracefulStop", "env", "tags", "warmup")) {
                if (prev.containsKey(keepKey)) {
                    extras.put(keepKey, prev.get(keepKey));
                }
            }
            mergePacingEnv(extras, reqPacingMs);
            var conv = ProfileConverter.toConstantArrivalRate(rps, form.getLevelPct(), opHoldSec, expDur, effGens, extras);
            Map<String, Object> scMap = new LinkedHashMap<>(conv.scenario());
            if (opDurRaw != null || topDuration != null) {
                scMap.put("duration", opDurStr);
            }
            target.setExecutor("constant-arrival-rate");
            target.setScenario(scMap);
            target.setRatePerSec(conv.ratePerSec());
        } else if (explicitExec != null) {
            target.setExecutor(explicitExec);
        }
    }

    private static String inferExecutorFromScenario(Map<String, Object> scMap, String currentExec, Double reqRate) {
        if (scMap.containsKey("stages")) {
            if (scMap.containsKey("startVUs") || scMap.containsKey("gracefulRampDown")) {
                return "ramping-vus";
            }
            if (scMap.containsKey("startRate") || scMap.containsKey("timeUnit") || scMap.containsKey("preAllocatedVUs") || reqRate != null) {
                return "ramping-arrival-rate";
            }
            return currentExec != null && currentExec.startsWith("ramping-") ? currentExec : "ramping-vus";
        }
        if (scMap.containsKey("iterations")) {
            return "shared-iterations".equals(currentExec) ? "shared-iterations" : "per-vu-iterations";
        }
        if (scMap.containsKey("vus") && !scMap.containsKey("rate")) {
            return "externally-controlled".equals(currentExec) ? "externally-controlled" : "constant-vus";
        }
        if (scMap.containsKey("rate")) {
            return "constant-arrival-rate";
        }
        return currentExec != null && !currentExec.isBlank() ? currentExec : "constant-arrival-rate";
    }

    @SuppressWarnings("unchecked")
    private static void mergePacingEnv(Map<String, Object> scMap, Integer pacingMs) {
        if (pacingMs == null || pacingMs <= 0) {
            return;
        }
        Map<String, Object> envMap = scMap.get("env") instanceof Map<?, ?> existing
                ? new LinkedHashMap<>((Map<String, Object>) existing)
                : new LinkedHashMap<>();
        envMap.put("PACING_MS", String.valueOf(pacingMs));
        scMap.put("env", envMap);
    }

    private static ReportService.RangeRequest extractRangeRequest(JsonNode args, String startOffField, String endOffField) {
        return new ReportService.RangeRequest(
                optStr(args, "rangePreset"),
                optInt(args, "stepNo"),
                optInt(args, "fromStepNo"),
                optInt(args, "toStepNo"),
                optBool(args, "stepHoldOnly", false),
                optStr(args, "startIso"),
                optStr(args, "endIso"),
                optLong(args, startOffField),
                optLong(args, endOffField)
        );
    }

    private static Map<String, Object> toWindowDto(ReportService.ReportWindow win) {
        Map<String, Object> winDto = new LinkedHashMap<>();
        winDto.put("baseStart", win.baseStart());
        winDto.put("baseEnd", win.baseEnd());
        winDto.put("start", win.start());
        winDto.put("end", win.end());
        winDto.put("startOffsetSec", win.startOffsetSec());
        winDto.put("endOffsetSec", win.endOffsetSec());
        winDto.put("shifted", win.shifted());
        winDto.put("durationSec", win.durationSec());
        winDto.put("durationLabel", win.durationLabel());
        winDto.put("shiftLabel", win.shiftLabel());
        return winDto;
    }

    private static Map<String, Object> toStepTimelineDto(RunStep s) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("stepNo", s.getStepNo());
        m.put("label", s.getLabel() != null ? s.getLabel() : ("Ступень " + s.getStepNo()));
        m.put("levelPct", s.getLevelPct());
        m.put("rampStartAt", s.getRampStartAt());
        m.put("holdStartAt", s.getHoldStartAt());
        m.put("holdEndAt", s.getHoldEndAt());
        return m;
    }

    private Object exportRunReportTool(JsonNode args, CallContext ctx) throws Exception {
        long id = reqLong(args, "runId");
        String formatRaw = optStr(args, "format");
        String format = formatRaw == null ? "docx" : formatRaw.toLowerCase(Locale.ROOT);
        if (!Set.of("docx", "pdf", "html", "md", "json").contains(format)) {
            throw new IllegalArgumentException("Неподдерживаемый формат отчёта «" + formatRaw + "». Допустимые: docx, pdf, html, md, json");
        }
        String deliveryRaw = optStr(args, "delivery");
        String delivery = deliveryRaw == null ? "auto" : deliveryRaw.toLowerCase(Locale.ROOT);
        if (!Set.of("auto", "inline", "base64_text", "url_only").contains(delivery)) {
            throw new IllegalArgumentException("Неподдерживаемый режим delivery «" + deliveryRaw + "». Допустимые: auto, inline, base64_text, url_only");
        }
        int maxInlineBytes = optInt(args, "maxInlineBytes", 4 * 1024 * 1024, 64 * 1024, 12 * 1024 * 1024);
        boolean persistSettings = optBool(args, "persistSettings", false);
        if (persistSettings && !ctx.canExecute(Role.USER)) {
            throw new IllegalArgumentException("Для сохранения настроек отчёта в запуск (persistSettings=true) требуется роль USER или ADMIN");
        }

        Run run = runs.get(id);
        RunSnapshot snap = runs.snapshot(run);
        if (snap == null) {
            snap = RunSnapshot.EMPTY;
        }
        List<RunStep> runSteps = runs.stepsOf(id);
        ReportService.RangeRequest rangeReq = extractRangeRequest(args, "fromOffsetSec", "toOffsetSec");
        ReportService.ReportWindow win = reports.resolveRange(run, snap, runSteps, null, rangeReq);

        String customTitle = optStr(args, "customTitle");
        List<String> sections = args.hasNonNull("sections") ? optStrList(args, "sections") : null;
        Boolean includeCharts = optBool(args, "includeCharts");
        List<String> chartCategories = args.hasNonNull("chartCategories") ? optStrList(args, "chartCategories") : null;
        List<String> onlyCharts = args.hasNonNull("onlyCharts") ? optStrList(args, "onlyCharts") : null;
        List<String> excludedCharts = args.hasNonNull("excludedCharts") ? optStrList(args, "excludedCharts") : null;
        String timeAxis = optStr(args, "timeAxis");
        String warmup = optStr(args, "warmup");
        String sortByStr = optStr(args, "sortBy");
        String sortDirStr = optStr(args, "sortDir");

        ReportConfig cfg = ReportService.buildExportConfig(
                run, customTitle, sections, includeCharts, excludedCharts,
                timeAxis, warmup, sortByStr, sortDirStr,
                win.startOffsetSec(), win.endOffsetSec()
        );
        if (persistSettings) {
            runs.setReportDetails(id, run.getConclusion(), run.getConclusionComment(), cfg.toMap());
            audit.record("mcp.report.settings", "run", id, Map.of(
                    "format", format,
                    "startOffsetSec", win.startOffsetSec(),
                    "endOffsetSec", win.endOffsetSec()
            ));
            run = runs.get(id);
        }

        Boolean absVal = timeAxis == null ? null : "abs".equalsIgnoreCase(timeAxis);
        Boolean skipWarmupVal = warmup == null ? null : "skip".equalsIgnoreCase(warmup);
        ChartStyle.SortBy sortVal = sortByStr == null ? null : ChartStyle.SortBy.valueOf(sortByStr.toUpperCase(Locale.ROOT));
        ChartStyle.SortDir dirVal = sortDirStr == null ? null : ChartStyle.SortDir.valueOf(sortDirStr.toUpperCase(Locale.ROOT));
        java.util.function.Predicate<String> onlyPred = ReportService.buildOnlyChartsPredicate(onlyCharts);
        java.util.Set<String> catSet = ReportService.buildChartCategorySet(chartCategories);

        String reportTitle = ReportService.title(run, cfg);
        String safeBaseName = (reportTitle == null || reportTitle.isBlank() ? ("run-" + id) : reportTitle)
                .replaceAll("[\\\\/:*?\"<>|\\r\\n]", "_");
        String fileName = switch (format) {
            case "docx" -> safeBaseName + " (запуск " + id + ").docx";
            case "pdf" -> "run-" + id + "-report.pdf";
            case "html" -> "run-" + id + "-report.html";
            case "md" -> "run-" + id + "-report.md";
            case "json" -> "run-" + id + "-report.json";
            default -> "run-" + id + "-report." + format;
        };
        String mimeType = switch (format) {
            case "docx" -> "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
            case "pdf" -> "application/pdf";
            case "html" -> "text/html;charset=UTF-8";
            case "md" -> "text/markdown;charset=UTF-8";
            case "json" -> "application/json;charset=UTF-8";
            default -> "application/octet-stream";
        };
        List<String> activeSections = ReportConfig.SECTION_KEYS.stream().filter(cfg::show).toList();
        String downloadPath = buildReportDownloadPath(id, format, win, timeAxis, warmup, sortByStr, sortDirStr,
                customTitle, sections, includeCharts, chartCategories, excludedCharts, onlyCharts);
        String mcpUri = "json".equals(format) ? null : ("k6lab://runs/" + id + "/report." + format);

        Map<String, Object> meta = new LinkedHashMap<>();
        meta.put("ok", true);
        meta.put("runId", id);
        meta.put("format", format);
        meta.put("title", reportTitle);
        meta.put("fileName", fileName);
        meta.put("mimeType", mimeType);
        meta.put("reportWindow", toWindowDto(win));
        meta.put("includedSections", activeSections);
        meta.put("persistedSettings", persistSettings);
        meta.put("downloadPath", downloadPath);
        if (mcpUri != null) {
            meta.put("mcpResourceUri", mcpUri);
        }
        meta.put("curlExample", "curl -fsSL -H \"Authorization: Bearer $K6LAB_TOKEN\" \"<K6LAB_BASE_URL>" + downloadPath
                + "\" -o \"" + fileName.replace("\"", "_") + "\"");

        if ("url_only".equals(delivery)) {
            meta.put("delivery", "url_only");
            meta.put("includedInline", false);
            return new McpSchema.RichToolResult(
                    MAPPER.writerWithDefaultPrettyPrinter().writeValueAsString(meta),
                    meta,
                    List.of()
            );
        }

        boolean binary = "docx".equals(format) || "pdf".equals(format);
        byte[] rawBytes;
        String textContent = null;
        if ("docx".equals(format)) {
            rawBytes = reports.renderDocx(id, cfg, onlyPred, catSet, absVal, sortVal, dirVal, skipWarmupVal, win.startOffsetSec(), win.endOffsetSec());
        } else if ("pdf".equals(format)) {
            rawBytes = reports.renderPdf(id, cfg, onlyPred, catSet, absVal, sortVal, dirVal, skipWarmupVal, win.startOffsetSec(), win.endOffsetSec());
        } else if ("html".equals(format)) {
            textContent = reports.renderHtml(id, cfg, onlyPred, catSet, absVal, sortVal, dirVal, skipWarmupVal, win.startOffsetSec(), win.endOffsetSec());
            rawBytes = textContent.getBytes(StandardCharsets.UTF_8);
        } else if ("md".equals(format)) {
            textContent = reports.renderMarkdown(id, cfg, win.startOffsetSec(), win.endOffsetSec());
            rawBytes = textContent.getBytes(StandardCharsets.UTF_8);
        } else {
            ResultData resData = win.shifted() && win.start() != null
                    ? results.getForWindow(id, win.start(), win.end(), false)
                    : (run.getStatus().isTerminal() ? results.getOrCompute(id) : results.preview(id, false));
            Map<String, Object> jsonReport = new LinkedHashMap<>();
            jsonReport.put("runId", id);
            jsonReport.put("title", reportTitle);
            jsonReport.put("status", run.getStatus().name());
            jsonReport.put("conclusion", run.getConclusion());
            jsonReport.put("conclusionComment", run.getConclusionComment());
            jsonReport.put("reportWindow", toWindowDto(win));
            jsonReport.put("reportConfig", cfg.toMap());
            jsonReport.put("stepsTimeline", runSteps.stream().map(McpToolService::toStepTimelineDto).toList());
            jsonReport.put("results", resData);
            textContent = MAPPER.writerWithDefaultPrettyPrinter().writeValueAsString(jsonReport);
            rawBytes = textContent.getBytes(StandardCharsets.UTF_8);
        }

        int sizeBytes = rawBytes.length;
        String sha256 = Hashes.sha256(rawBytes);
        meta.put("sizeBytes", sizeBytes);
        meta.put("sha256", sha256);

        boolean includeInline = !"auto".equals(delivery) || sizeBytes <= maxInlineBytes;
        meta.put("delivery", delivery);
        meta.put("includedInline", includeInline);

        if (!includeInline) {
            meta.put("note", "Размер отчёта (" + sizeBytes + " байт) превышает порог maxInlineBytes (" + maxInlineBytes
                    + "). Скачайте файл по downloadPath с заголовком Authorization: Bearer <токен> или вызовите инструмент с delivery='inline'.");
            return new McpSchema.RichToolResult(
                    MAPPER.writerWithDefaultPrettyPrinter().writeValueAsString(meta),
                    meta,
                    List.of()
            );
        }

        Map<String, Object> structured = new LinkedHashMap<>(meta);
        if (binary || "base64_text".equals(delivery)) {
            String b64 = Base64.getEncoder().encodeToString(rawBytes);
            structured.put("encoding", "base64");
            structured.put("contentBase64", b64);
            Map<String, Object> resourceBlock = Map.of(
                    "type", "resource",
                    "resource", Map.of(
                            "uri", mcpUri != null ? mcpUri : ("k6lab://runs/" + id + "/report." + format),
                            "mimeType", mimeType,
                            "blob", b64
                    )
            );
            String summaryText = "base64_text".equals(delivery)
                    ? MAPPER.writeValueAsString(structured)
                    : MAPPER.writerWithDefaultPrettyPrinter().writeValueAsString(meta);
            return new McpSchema.RichToolResult(summaryText, structured, List.of(resourceBlock));
        }

        structured.put("encoding", "utf-8");
        structured.put("content", textContent);
        if ("md".equals(format) || "json".equals(format)) {
            return new McpSchema.RichToolResult(textContent, structured, List.of());
        }
        // HTML со встроенными PNG-графиками: кладём полный HTML в resource + structured.content, а в content[0].text — компактные метаданные (или весь HTML, если <= 256 КБ)
        Map<String, Object> htmlResource = Map.of(
                "type", "resource",
                "resource", Map.of(
                        "uri", mcpUri != null ? mcpUri : ("k6lab://runs/" + id + "/report.html"),
                        "mimeType", "text/html",
                        "text", textContent
                )
        );
        String htmlSummary = sizeBytes <= 256 * 1024
                ? textContent
                : MAPPER.writerWithDefaultPrettyPrinter().writeValueAsString(meta);
        return new McpSchema.RichToolResult(htmlSummary, structured, List.of(htmlResource));
    }

    private static String buildReportDownloadPath(long runId, String format, ReportService.ReportWindow win,
                                                  String timeAxis, String warmup, String sortBy, String sortDir,
                                                  String customTitle, List<String> sections, Boolean includeCharts,
                                                  List<String> chartCategories,
                                                  List<String> excludedCharts, List<String> onlyCharts) {
        if ("json".equals(format)) {
            StringBuilder q = new StringBuilder("/api/v1/runs/").append(runId).append("/results");
            if (win.shifted()) {
                q.append("?fromOffset=").append(win.startOffsetSec()).append("&toOffset=").append(win.endOffsetSec());
            }
            return q.toString();
        }
        List<String> params = new ArrayList<>();
        if ("html".equals(format)) {
            params.add("download=true");
        }
        if (win.shifted()) {
            params.add("fromOffset=" + win.startOffsetSec());
            params.add("toOffset=" + win.endOffsetSec());
        }
        if (timeAxis != null && !timeAxis.isBlank()) {
            params.add("time=" + urlEnc(timeAxis));
        }
        if (warmup != null && !warmup.isBlank()) {
            params.add("warmup=" + urlEnc(warmup));
        }
        if (sortBy != null && !sortBy.isBlank()) {
            params.add("sort=" + urlEnc(sortBy));
        }
        if (sortDir != null && !sortDir.isBlank()) {
            params.add("dir=" + urlEnc(sortDir));
        }
        if (customTitle != null && !customTitle.isBlank()) {
            params.add("title=" + urlEnc(customTitle));
        }
        if (sections != null && !sections.isEmpty()) {
            params.add("sections=" + urlEnc(String.join(",", sections)));
        }
        if (includeCharts != null) {
            params.add("includeCharts=" + includeCharts);
        }
        if (chartCategories != null) {
            for (String cc : chartCategories) {
                if (cc != null && !cc.isBlank()) {
                    params.add("chartCategory=" + urlEnc(cc));
                }
            }
        }
        if (excludedCharts != null) {
            for (String ex : excludedCharts) {
                if (ex != null && !ex.isBlank()) {
                    params.add("excludeChart=" + urlEnc(ex));
                }
            }
        }
        if (onlyCharts != null) {
            for (String oc : onlyCharts) {
                if (oc != null && !oc.isBlank()) {
                    params.add("onlyChart=" + urlEnc(oc));
                }
            }
        }
        String base = "/runs/" + runId + "/report." + format;
        return params.isEmpty() ? base : (base + "?" + String.join("&", params));
    }

    private static String urlEnc(String s) {
        return URLEncoder.encode(s, StandardCharsets.UTF_8);
    }

    private Map<String, Object> saveReportChartTool(JsonNode args, CallContext ctx) {
        long scriptId = reqLong(args, "scriptId");
        scripts.get(scriptId);

        Map<String, String> scriptVars = ChartTemplateController.cleanChartVars(optStrMap(args, "scriptVariables"));

        Long chartId = optLong(args, "chartId");
        boolean del = optBool(args, "delete", false);
        if (del) {
            if (chartId == null) {
                throw new IllegalArgumentException("Для удаления графика укажите chartId");
            }
            for (var e : scriptVars.entrySet()) {
                chartVariables.save(scriptId, e.getKey(), e.getValue());
            }
            boolean removed = chartTemplates.delete(scriptId, chartId);
            audit.record("mcp.chart.delete", "chart_template", chartId, Map.of("scriptId", scriptId));
            return Map.of("ok", removed, "deletedChartId", chartId, "chartVariables", chartVariables.map(scriptId));
        }

        String rawName = optStr(args, "name");
        JsonNode qArr = args != null ? args.get("queries") : null;
        if (rawName == null && (qArr == null || qArr.isNull()) && !scriptVars.isEmpty()) {
            for (var e : scriptVars.entrySet()) {
                chartVariables.save(scriptId, e.getKey(), e.getValue());
            }
            return Map.of("ok", true, "scriptId", scriptId, "chartVariables", chartVariables.map(scriptId));
        }
        if (rawName == null) {
            throw new IllegalArgumentException("Укажите название графика name");
        }
        if (qArr == null || !qArr.isArray() || qArr.isEmpty()) {
            throw new IllegalArgumentException("Передайте хотя бы один PromQL-запрос в массиве queries");
        }

        List<ChartTemplateStore.Query> queries = new ArrayList<>();
        for (JsonNode qn : qArr) {
            String expr = reqStr(qn, "promql").strip();
            if (!expr.isEmpty()) {
                String legend = optStr(qn, "legend");
                Long srcId = optLong(qn, "sourceId");
                queries.add(new ChartTemplateStore.Query(expr, legend != null ? legend.strip() : "", srcId != null && srcId > 0 ? srcId : null));
            }
        }
        String name = rawName.strip();
        String rawUnit = optStr(args, "unit");
        String unit = rawUnit == null || rawUnit.isBlank() ? null : rawUnit.strip();
        String err = ChartTemplateController.validateChart(name, unit, queries);
        if (err != null) {
            throw new IllegalArgumentException(err);
        }
        boolean enabled = optBool(args, "enabled", true);
        Map<String, String> localVars = (args != null && args.has("chartVariables") && !args.get("chartVariables").isNull())
                ? ChartTemplateController.cleanChartVars(optStrMap(args, "chartVariables"))
                : null;

        for (var e : scriptVars.entrySet()) {
            chartVariables.save(scriptId, e.getKey(), e.getValue());
        }
        ChartTemplateStore.Template saved = chartTemplates.save(
                scriptId, chartId, name, queries, unit, enabled, localVars, ctx.username()
        );
        audit.record("mcp.chart.save", "chart_template", saved.id(), Map.of("scriptId", scriptId, "name", saved.name()));
        return Map.of(
                "ok", true,
                "template", saved,
                "chartVariables", chartVariables.map(scriptId)
        );
    }

    private Map<String, Object> checkSinglePromSource(long id, String name, SettingsService.Prometheus p, boolean doPing) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", id);
        m.put("name", name);
        m.put("queryUrl", p.queryUrl() != null ? p.queryUrl() : "");
        m.put("authType", p.authType() != null ? p.authType().name() : "NONE");
        m.put("queryable", p.queryable());
        if (!p.queryable()) {
            m.put("ok", false);
            m.put("error", "URL чтения не задан");
            return m;
        }
        if (!doPing) {
            m.put("ok", true);
            return m;
        }
        long t0 = System.nanoTime();
        try {
            prom.ping(p);
            m.put("ok", true);
            m.put("elapsedMs", Math.max(1L, (System.nanoTime() - t0) / 1_000_000L));
        } catch (IOException | RuntimeException e) {
            m.put("ok", false);
            m.put("elapsedMs", Math.max(1L, (System.nanoTime() - t0) / 1_000_000L));
            m.put("error", e.getMessage() != null ? e.getMessage() : e.toString());
        }
        return m;
    }

    private static RunStatus parseMcpRunStatus(String raw) {
        if (raw == null || raw.isBlank()) {
            return null;
        }
        String norm = raw.strip().toUpperCase(Locale.ROOT);
        return switch (norm) {
            case "STOPPED", "CANCELLED" -> RunStatus.ABORTED;
            default -> RunStatus.valueOf(norm);
        };
    }

    private static Map<String, byte[]> readSelectedZipEntries(byte[] zipBytes, Set<String> wantedPaths, long maxTotalBytes) throws IOException {
        if (zipBytes == null || wantedPaths == null || wantedPaths.isEmpty()) {
            return Map.of();
        }
        Map<String, byte[]> out = new LinkedHashMap<>();
        long totalRead = 0L;
        byte[] buf = new byte[16 * 1024];
        try (ZipInputStream in = new ZipInputStream(new ByteArrayInputStream(zipBytes))) {
            ZipEntry e;
            while ((e = in.getNextEntry()) != null) {
                if (e.isDirectory()) {
                    continue;
                }
                String sp = ZipUtil.safePath(e.getName());
                if (sp == null || !wantedPaths.contains(sp)) {
                    continue;
                }
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                boolean overflow = false;
                int n;
                while ((n = in.read(buf)) > 0) {
                    if (totalRead + n > maxTotalBytes) {
                        overflow = true;
                        break;
                    }
                    totalRead += n;
                    bos.write(buf, 0, n);
                }
                if (overflow) {
                    break;
                }
                out.put(sp, bos.toByteArray());
                if (out.size() == wantedPaths.size()) {
                    break;
                }
            }
        }
        return out;
    }

    private Map<String, Object> scheduleItemDto(ScheduledRunStore.Item it, Map<Long, String> genNames) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", it.id());
        m.put("scriptId", it.scriptId());
        m.put("scriptName", it.scriptName());
        m.put("profileId", it.profileId());
        m.put("profileName", it.profileName());
        m.put("runAt", it.runAt());
        m.put("status", it.status().name());
        m.put("pending", it.pending());
        m.put("runId", it.runId());
        m.put("error", it.error());
        m.put("durationSec", schedule.durationSecOf(it));
        m.put("generatorCount", it.generatorCount());
        m.put("generatorNames", it.generatorIds().stream().map(gid -> genNames.getOrDefault(gid, "#" + gid)).toList());
        m.put("shiftForward", it.shiftForward());
        m.put("createdBy", it.createdBy());
        return m;
    }

    private GitRepo safeRepo(Long repoId) {
        try {
            return gitRepos.get(repoId);
        } catch (RuntimeException e) {
            return null;
        }
    }
}
