package ru.k6lab.server.result;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.stereotype.Component;
import org.yaml.snakeyaml.LoaderOptions;
import org.yaml.snakeyaml.Yaml;
import org.yaml.snakeyaml.constructor.SafeConstructor;

import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.GZIPInputStream;

/**
 * Универсальный импорт дашбордов разных версий и форматов (JSON и YAML) в графики отчёта k6-lab:
 * <ul>
 *   <li>Grafana Classic v1 (schemaVersion 1..42+, Grafana 3.x – 12.x): {@code panels[]}, старый формат {@code rows[].panels[]},
 *       свёрнутые {@code row.panels[]}, библиотечные панели {@code libraryPanel.model}, экспорт с {@code __inputs} / {@code ${DS_...}},
 *       ответы HTTP API {@code {"dashboard": ..., "meta": ...}} и снапшоты {@code {"model": ...}};</li>
 *   <li>Grafana App Platform / Kubernetes CRD / Grizzly ({@code dashboard.grafana.app/v0alpha1}, {@code v1alpha1}, {@code v1beta1},
 *       {@code grizzly.grafana.com/v1alpha1}) в JSON и YAML;</li>
 *   <li>Grafana 12 Dashboard Schema v2 ({@code dashboard.grafana.app/v2alpha1}, {@code v2beta1}, {@code v2}):
 *       {@code spec.elements}, {@code spec.layout} (Grid/Rows/Tabs/AutoGrid), {@code QueryGroup}/{@code PanelQuery}/{@code DataQuery},
 *       {@code spec.variables};</li>
 *   <li>VictoriaMetrics ({@code victoriametrics-metrics-datasource}), Prometheus, Thanos, Mimir, Cortex, Mixed-панели ({@code -- Mixed --});</li>
 *   <li>Kubernetes {@code ConfigMap} и Grafana Operator {@code GrafanaDashboard} ({@code spec.json}, {@code spec.gzipJson});</li>
 *   <li>Perses Dashboard ({@code perses.dev/v1alpha1}, {@code PrometheusTimeSeriesQuery});</li>
 *   <li>Одиночная панель Grafana («Inspect → Panel JSON») или массив панелей {@code [...]}.</li>
 * </ul>
 */
@Component
public class GrafanaDashboardImport {

    public static final int MAX_DASHBOARD_BYTES = 20 * 1024 * 1024;
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final Pattern VALID_VAR_NAME = Pattern.compile("^[A-Za-z_][A-Za-z0-9_]*$");
    private static final Set<String> RUN_VARS = Set.of(
            "testid", "test_id", "testrun", "test_run", "test_run_id", "run_id", "runid", "run");
    private static final Set<String> SKIP_TYPES = Set.of(
            "row", "text", "news", "dashlist", "alertlist", "annolist", "logs", "nodegraph", "traces", "welcome", "flamegraph");
    private static final Set<String> INTERNAL_DS = Set.of(
            "__expr__", "expr", "-- grafana --", "grafana");
    private static final List<String> NON_PROM_KEYWORDS = List.of(
            "loki", "victorialogs", "logs-datasource", "influx", "elastic", "opensearch",
            "postgres", "psql", "mysql", "mariadb", "mssql", "clickhouse", "vertica",
            "tempo", "jaeger", "zipkin", "pyroscope", "parca", "graphite",
            "cloudwatch", "stackdriver", "azure-monitor", "testdata", "zabbix", "datadog", "splunk");

    static final Pattern VAR = Pattern.compile(
            "\\$\\{([A-Za-z_][A-Za-z0-9_-]*)(?::[^}]*)?}|\\$([A-Za-z_][A-Za-z0-9_]*)|\\[\\[([A-Za-z_][A-Za-z0-9_-]*)(?::[^\\]]*)?]]");

    private static final Pattern LABEL_EQ_VAR = Pattern.compile(
            "([a-zA-Z_][a-zA-Z0-9_]*\\s*)(!?)=(?!~)(\\s*)([\"'])"
                    + "(\\$\\{([A-Za-z_][A-Za-z0-9_-]*)(?::[^}]*)?}|\\$([A-Za-z_][A-Za-z0-9_]*)|\\[\\[([A-Za-z_][A-Za-z0-9_-]*)(?::[^\\]]*)?]])\\4");

    /** Панель, пересобранная в свой график. */
    public record Panel(String name, String unit, List<ChartTemplateStore.Query> queries) {
    }

    public record Result(String dashboardTitle, List<Panel> panels, List<String> skipped,
                         Map<String, String> variables, String format) {
        public Result(String dashboardTitle, List<Panel> panels, List<String> skipped, Map<String, String> variables) {
            this(dashboardTitle, panels, skipped, variables, "");
        }
    }

    public Result parse(String rawInput) {
        JsonNode root = readRootNode(rawInput);
        return parseNode(root, 0);
    }

    private Result parseNode(JsonNode root, int depth) {
        if (root == null || root.isNull() || root.isMissingNode()) {
            throw new IllegalArgumentException("Ожидается JSON или YAML дашборда (Grafana v1/v2, CRD, ConfigMap, Perses или Panel JSON)");
        }
        if (depth > 6) {
            throw new IllegalArgumentException("Слишком глубокая вложенность обёрток дашборда");
        }

        // 1. Массив панелей [...]
        if (root.isArray()) {
            List<Panel> out = new ArrayList<>();
            List<String> skipped = new ArrayList<>();
            Set<String> names = new HashSet<>();
            Map<String, String> aliases = new HashMap<>();
            collectV1Panels(root, out, skipped, names, Map.of(), aliases);
            return new Result("", out, skipped, Map.of(), "Набор панелей Grafana");
        }

        if (!root.isObject()) {
            throw new IllegalArgumentException("Ожидается JSON или YAML объект дашборда");
        }

        String apiVersion = root.path("apiVersion").asText("").strip();
        String kind = root.path("kind").asText("").strip();

        // 2. Kubernetes ConfigMap (data / binaryData с вложенными .json / .yaml дашбордами)
        if ("ConfigMap".equalsIgnoreCase(kind) && (root.has("data") || root.has("binaryData"))) {
            return parseConfigMap(root, depth);
        }

        // 3. Grafana Operator CRD: kind: GrafanaDashboard (spec.json / spec.gzipJson / spec.dashboard)
        if ("GrafanaDashboard".equalsIgnoreCase(kind) && root.path("spec").isObject()) {
            JsonNode spec = root.get("spec");
            JsonNode jsonField = spec.has("json") ? spec.get("json") : spec.get("Json");
            if (jsonField != null && jsonField.isTextual() && !jsonField.asText().isBlank()) {
                Result inner = parseNode(readRootNode(jsonField.asText()), depth + 1);
                return withFallbackMeta(inner, root, "GrafanaDashboard CRD");
            }
            if (spec.path("gzipJson").isTextual() && !spec.path("gzipJson").asText().isBlank()) {
                String gunzipped = decodeGzipBase64(spec.path("gzipJson").asText());
                Result inner = parseNode(readRootNode(gunzipped), depth + 1);
                return withFallbackMeta(inner, root, "GrafanaDashboard CRD (gzip)");
            }
            if (spec.path("dashboard").isObject()) {
                Result inner = parseNode(spec.get("dashboard"), depth + 1);
                return withFallbackMeta(inner, root, "GrafanaDashboard CRD");
            }
        }

        // 4. Одиночная панель Grafana v2 или Perses: kind: Panel
        if ("Panel".equalsIgnoreCase(kind) && root.path("spec").isObject()) {
            JsonNode spec = root.get("spec");
            if (spec.has("queries") && spec.path("display").isObject()) {
                return parsePersesSinglePanel(spec);
            }
            return parseGrafanaV2SinglePanel(root);
        }

        // 5. Ресурсы с блоком spec (Grafana v2alpha1/v2beta1, App Platform v1beta1, Grizzly, Perses)
        if (root.path("spec").isObject()) {
            JsonNode spec = root.get("spec");
            boolean isPerses = apiVersion.toLowerCase(Locale.ROOT).startsWith("perses.")
                    || (spec.path("panels").isObject() && (spec.has("layouts") || spec.path("display").isObject()));
            if (isPerses) {
                return parsePerses(spec, root, apiVersion);
            }
            boolean isGrafanaV2 = spec.path("elements").isObject() || spec.path("elements").isArray()
                    || apiVersion.toLowerCase(Locale.ROOT).contains("/v2");
            if (isGrafanaV2 && (spec.has("elements") || spec.has("layout"))) {
                String fmt = apiVersion.isEmpty() ? "Grafana Schema v2" : "Grafana v2 (" + apiVersion + ")";
                return parseGrafanaV2(spec, root, fmt);
            }
            if (spec.has("panels") || spec.has("rows")) {
                String fmt = apiVersion.isEmpty() ? "Grafana CRD" : "Grafana CRD (" + apiVersion + ")";
                return parseClassicGrafana(spec, root, fmt);
            }
        }

        // 6. Прямой объект spec от Grafana Schema v2 (elements + layout без внешней обёртки kind: Dashboard)
        if (root.path("elements").isObject() && (root.has("layout") || root.has("variables") || root.has("title"))) {
            return parseGrafanaV2(root, root, "Grafana Schema v2");
        }

        // 7. Прямой объект spec от Perses (panels как словарь + layouts)
        if (root.path("panels").isObject() && (root.has("layouts") || root.path("display").isObject())) {
            return parsePerses(root, root, "");
        }

        // 8. Стандартные обёртки HTTP API / снапшотов / бэкапов: {"dashboard": {...}}, {"data": {"dashboard": {...}}}, {"model": {...}}
        JsonNode dash = unwrapClassicEnvelope(root);
        if (dash != root) {
            return parseNode(dash, depth + 1);
        }

        // 9. Классический дашборд Grafana v1 (schemaVersion 1..42+: panels[] и/или rows[])
        if (root.path("panels").isArray() || root.path("rows").isArray()) {
            int sv = root.path("schemaVersion").asInt(0);
            String fmt;
            if (sv > 0) {
                fmt = "Grafana JSON (schema v" + sv + ")";
            } else if (root.path("rows").isArray() && !root.path("panels").isArray()) {
                fmt = "Grafana Legacy (rows)";
            } else {
                fmt = "Grafana JSON";
            }
            return parseClassicGrafana(root, root, fmt);
        }

        // 10. Одиночная панель Grafana Classic («Inspect -> Panel JSON»): есть targets[] или libraryPanel
        if (root.path("targets").isArray() || root.path("libraryPanel").isObject()) {
            List<Panel> out = new ArrayList<>();
            List<String> skipped = new ArrayList<>();
            Set<String> names = new HashSet<>();
            Map<String, String> inputPlugins = parseInputPlugins(root, root);
            collectSingleV1Panel(root, out, skipped, names, inputPlugins, Map.of());
            return new Result(root.path("title").asText("").strip(), out, skipped, Map.of(), "Панель Grafana");
        }

        throw new IllegalArgumentException(
                "В файле нет панелей — это не дашборд (поддерживаются Grafana v1/v2, VictoriaMetrics, CRD/ConfigMap, Perses и Panel JSON)");
    }

    private static JsonNode unwrapClassicEnvelope(JsonNode root) {
        if (root.path("dashboard").isObject()) {
            return root.get("dashboard");
        }
        if (root.path("dashboard").isTextual() && !root.path("dashboard").asText().isBlank()) {
            return readRootNode(root.path("dashboard").asText());
        }
        if (root.path("data").path("dashboard").isObject()) {
            return root.path("data").get("dashboard");
        }
        if (root.path("model").isObject()) {
            JsonNode m = root.get("model");
            if (m.has("panels") || m.has("rows") || m.has("elements") || m.has("targets")) {
                return m;
            }
        }
        return root;
    }

    private Result parseConfigMap(JsonNode cm, int depth) {
        List<Panel> allPanels = new ArrayList<>();
        List<String> allSkipped = new ArrayList<>();
        Map<String, String> allVars = new LinkedHashMap<>();
        Set<String> usedNames = new HashSet<>();
        String firstTitle = "";
        int parsedDocs = 0;

        List<String> payloads = new ArrayList<>();
        if (cm.path("data").isObject()) {
            cm.get("data").fields().forEachRemaining(e -> {
                if (e.getValue() != null && e.getValue().isTextual() && !e.getValue().asText().isBlank()) {
                    payloads.add(e.getValue().asText());
                }
            });
        }
        if (cm.path("binaryData").isObject()) {
            cm.get("binaryData").fields().forEachRemaining(e -> {
                if (e.getValue() != null && e.getValue().isTextual() && !e.getValue().asText().isBlank()) {
                    String rawB64 = e.getValue().asText().strip();
                    if (rawB64.length() > MAX_DASHBOARD_BYTES * 2) {
                        throw new IllegalArgumentException("binaryData в ConfigMap превышает лимит 20 МБ");
                    }
                    try {
                        byte[] bytes = Base64.getDecoder().decode(rawB64);
                        if (bytes.length > MAX_DASHBOARD_BYTES) {
                            throw new IllegalArgumentException("binaryData в ConfigMap превышает лимит 20 МБ");
                        }
                        payloads.add(new String(bytes, StandardCharsets.UTF_8));
                    } catch (IllegalArgumentException ex) {
                        if (ex.getMessage() != null && ex.getMessage().contains("20 МБ")) {
                            throw ex;
                        }
                    }
                }
            });
        }

        for (String text : payloads) {
            try {
                Result sub = parseNode(readRootNode(text), depth + 1);
                parsedDocs++;
                if (firstTitle.isEmpty() && !sub.dashboardTitle().isBlank()) {
                    firstTitle = sub.dashboardTitle();
                }
                for (Panel p : sub.panels()) {
                    String unique = deduplicatePanelName(p.name(), usedNames);
                    allPanels.add(new Panel(unique, p.unit(), p.queries()));
                }
                allSkipped.addAll(sub.skipped());
                sub.variables().forEach(allVars::putIfAbsent);
            } catch (IllegalArgumentException ignored) {
                // В ConfigMap могут лежать соседние не-дашбордные файлы конфигурации
            }
        }
        if (parsedDocs == 0) {
            throw new IllegalArgumentException("В ConfigMap не найдено ни одного JSON/YAML дашборда в поле data");
        }
        if (firstTitle.isEmpty()) {
            firstTitle = cm.path("metadata").path("name").asText("");
        }
        return new Result(firstTitle, allPanels, allSkipped, allVars, "Kubernetes ConfigMap");
    }

    private static Result withFallbackMeta(Result res, JsonNode wrapper, String fallbackFormat) {
        String title = !res.dashboardTitle().isBlank()
                ? res.dashboardTitle()
                : wrapper.path("metadata").path("title").asText(wrapper.path("metadata").path("name").asText(""));
        String fmt = res.format() == null || res.format().isBlank() ? fallbackFormat : res.format();
        return new Result(title, res.panels(), res.skipped(), res.variables(), fmt);
    }

    // ------------------------------------------------------------------ Classic Grafana v1 (Grafana 3..12)

    private Result parseClassicGrafana(JsonNode dash, JsonNode outerRoot, String format) {
        Map<String, String> inputPlugins = parseInputPlugins(dash, outerRoot);
        Map<String, String> aliases = new HashMap<>();
        Map<String, String> vars = extractClassicVariables(dash.path("templating").path("list"), aliases);
        if (vars.isEmpty() && dash.path("variables").isArray()) {
            vars = extractV2Variables(dash.path("variables"), aliases);
        }

        List<Panel> out = new ArrayList<>();
        List<String> skipped = new ArrayList<>();
        Set<String> names = new HashSet<>();
        if (dash.path("panels").isArray()) {
            collectV1Panels(dash.path("panels"), out, skipped, names, inputPlugins, aliases);
        }
        if (dash.path("rows").isArray()) { // старый формат Grafana 3/4/5: rows[].panels[]
            for (JsonNode row : dash.path("rows")) {
                collectV1Panels(row.path("panels"), out, skipped, names, inputPlugins, aliases);
            }
        }

        Map<String, String> used = filterUsedVariables(out, vars);
        String title = dash.path("title").asText("").strip();
        if (title.isEmpty()) {
            title = outerRoot.path("metadata").path("title").asText(outerRoot.path("metadata").path("name").asText("")).strip();
        }
        return new Result(title, out, skipped, used, format);
    }

    private void collectV1Panels(JsonNode panels, List<Panel> out, List<String> skipped, Set<String> names,
                                 Map<String, String> inputPlugins, Map<String, String> aliases) {
        if (panels == null || !panels.isArray()) {
            return;
        }
        for (JsonNode p : panels) {
            if (p == null || !p.isObject()) {
                continue;
            }
            String type = effectivePanelType(p);
            if ("row".equalsIgnoreCase(type)) {
                collectV1Panels(p.path("panels"), out, skipped, names, inputPlugins, aliases);
                continue;
            }
            // Группы панелей с вложенным массивом panels[] без собственных targets
            if (p.path("panels").isArray() && !p.path("panels").isEmpty() && !p.path("targets").isArray()) {
                collectV1Panels(p.path("panels"), out, skipped, names, inputPlugins, aliases);
                continue;
            }
            collectSingleV1Panel(p, out, skipped, names, inputPlugins, aliases);
        }
    }

    private void collectSingleV1Panel(JsonNode rawPanel, List<Panel> out, List<String> skipped, Set<String> names,
                                      Map<String, String> inputPlugins, Map<String, String> aliases) {
        JsonNode libModel = rawPanel.path("libraryPanel").path("model");
        JsonNode p = libModel.isObject() ? libModel : rawPanel;
        String type = effectivePanelType(rawPanel);
        if (!type.isEmpty() && SKIP_TYPES.contains(type.toLowerCase(Locale.ROOT))) {
            return;
        }
        String title = firstNonBlank(
                rawPanel.path("title").asText(""),
                p.path("title").asText(""),
                rawPanel.path("libraryPanel").path("name").asText(""));
        if (title.isEmpty()) {
            title = "Панель " + (out.size() + skipped.size() + 1);
        }
        title = normalizeVarTokens(title, aliases);

        JsonNode targets = rawPanel.path("targets").isArray() ? rawPanel.path("targets") : p.path("targets");
        // Панель внутри classic-дашборда может уже использовать v2 data.spec.queries
        if (!targets.isArray() && (p.path("data").isObject() || rawPanel.path("data").isObject())) {
            JsonNode dataNode = rawPanel.path("data").isObject() ? rawPanel.path("data") : p.path("data");
            List<ChartTemplateStore.Query> v2Qs = new ArrayList<>();
            boolean[] foreignRef = {false};
            extractV2Queries(dataNode, rawPanel.get("datasource"), inputPlugins, aliases, v2Qs, foreignRef);
            finishPanel(title, extractUnit(rawPanel, p), v2Qs, foreignRef[0], out, skipped, names);
            return;
        }

        List<ChartTemplateStore.Query> queries = new ArrayList<>();
        boolean foreign = false;
        JsonNode panelDs = rawPanel.has("datasource") ? rawPanel.get("datasource") : p.get("datasource");
        if (targets.isArray()) {
            for (JsonNode t : targets) {
                if (t == null || !t.isObject()) {
                    continue;
                }
                if (t.path("hide").asBoolean(false) || t.path("disabled").asBoolean(false)) {
                    continue;
                }
                DsVerdict dv = classifyDatasource(t.get("datasource"), panelDs, inputPlugins);
                if (dv == DsVerdict.INTERNAL) {
                    continue; // __expr__ (Math / Reduce / Threshold поверх основных запросов)
                }
                if (dv == DsVerdict.FOREIGN) {
                    foreign = true;
                    continue;
                }
                String expr = extractTargetExpr(t, dv == DsVerdict.PROM_EXPLICIT);
                if (expr.isEmpty()) {
                    continue;
                }
                String leg = firstNonBlank(
                        t.path("legendFormat").asText(""),
                        t.path("legend").isTextual() ? t.path("legend").asText("") : "",
                        t.path("seriesNameFormat").asText(""));
                queries.add(new ChartTemplateStore.Query(normalizeQueryExpr(expr, aliases), normalizeVarTokens(legend(leg), aliases)));
            }
        }
        finishPanel(title, extractUnit(rawPanel, p), queries, foreign, out, skipped, names);
    }

    private static String effectivePanelType(JsonNode rawPanel) {
        String t = rawPanel.path("type").asText("").strip();
        if (!t.isEmpty()) {
            return t;
        }
        return rawPanel.path("libraryPanel").path("model").path("type").asText("").strip();
    }

    // ------------------------------------------------------------------ Grafana 12 Dashboard Schema v2 (v2alpha1 / v2beta1)

    private Result parseGrafanaV2(JsonNode spec, JsonNode outerRoot, String format) {
        Map<String, String> inputPlugins = parseInputPlugins(spec, outerRoot);
        Map<String, String> aliases = new HashMap<>();
        Map<String, String> vars = extractV2Variables(spec.path("variables"), aliases);
        if (vars.isEmpty() && spec.path("templating").path("list").isArray()) {
            vars = extractClassicVariables(spec.path("templating").path("list"), aliases);
        }

        Map<String, JsonNode> elementsMap = new LinkedHashMap<>();
        JsonNode elementsNode = spec.path("elements");
        if (elementsNode.isObject()) {
            elementsNode.fields().forEachRemaining(e -> elementsMap.put(e.getKey(), e.getValue()));
        } else if (elementsNode.isArray()) {
            int idx = 0;
            for (JsonNode el : elementsNode) {
                String key = firstNonBlank(el.path("name").asText(""), el.path("spec").path("id").asText(""), "el-" + (++idx));
                elementsMap.put(key, el);
            }
        }

        // Упорядочиваем элементы в визуальном порядке из spec.layout (GridLayout / RowsLayout / TabsLayout / AutoGridLayout)
        LinkedHashSet<String> orderedKeys = new LinkedHashSet<>();
        walkV2Layout(spec.path("layout"), orderedKeys);
        orderedKeys.addAll(elementsMap.keySet());

        List<Panel> out = new ArrayList<>();
        List<String> skipped = new ArrayList<>();
        Set<String> names = new HashSet<>();
        for (String key : orderedKeys) {
            JsonNode el = elementsMap.get(key);
            if (el == null || !el.isObject()) {
                continue;
            }
            collectV2Element(key, el, out, skipped, names, inputPlugins, aliases);
        }

        // На случай гибридного дашборда с panels[]
        if (out.isEmpty() && spec.path("panels").isArray()) {
            collectV1Panels(spec.path("panels"), out, skipped, names, inputPlugins, aliases);
        }

        Map<String, String> used = filterUsedVariables(out, vars);
        String title = firstNonBlank(
                spec.path("title").asText(""),
                outerRoot.path("metadata").path("annotations").path("grafana.app/title").asText(""),
                outerRoot.path("metadata").path("title").asText(""),
                outerRoot.path("metadata").path("name").asText(""));
        return new Result(title, out, skipped, used, format);
    }

    private Result parseGrafanaV2SinglePanel(JsonNode panelRoot) {
        List<Panel> out = new ArrayList<>();
        List<String> skipped = new ArrayList<>();
        Set<String> names = new HashSet<>();
        collectV2Element("panel-1", panelRoot, out, skipped, names, Map.of(), Map.of());
        String title = panelRoot.path("spec").path("title").asText("").strip();
        return new Result(title, out, skipped, Map.of(), "Панель Grafana v2");
    }

    private static void walkV2Layout(JsonNode node, Set<String> orderedKeys) {
        if (node == null || node.isNull() || node.isMissingNode()) {
            return;
        }
        if (node.isObject()) {
            String kind = node.path("kind").asText("");
            if ("ElementReference".equalsIgnoreCase(kind)) {
                String refName = firstNonBlank(node.path("name").asText(""), node.path("spec").path("name").asText(""));
                if (!refName.isEmpty()) {
                    orderedKeys.add(refName);
                }
            }
            node.fields().forEachRemaining(e -> walkV2Layout(e.getValue(), orderedKeys));
        } else if (node.isArray()) {
            for (JsonNode child : node) {
                walkV2Layout(child, orderedKeys);
            }
        }
    }

    private void collectV2Element(String elementKey, JsonNode el, List<Panel> out, List<String> skipped,
                                  Set<String> names, Map<String, String> inputPlugins, Map<String, String> aliases) {
        String kind = el.path("kind").asText("").strip();
        JsonNode spec = el.path("spec").isObject() ? el.get("spec") : el;
        // LibraryPanel в v2 может хранить model/panel внутри spec
        if (spec.path("model").isObject()) {
            spec = spec.get("model");
        }
        if (!kind.isEmpty() && !kind.toLowerCase(Locale.ROOT).contains("panel")) {
            return;
        }
        JsonNode viz = spec.path("vizConfig");
        String vizGroup = firstNonBlank(viz.path("group").asText(""), viz.path("pluginId").asText(""),
                viz.path("kind").asText(""), spec.path("type").asText(""));
        String cleanViz = vizGroup.toLowerCase(Locale.ROOT).replace("panelcfg", "").replace("panel", "").strip();
        if (!cleanViz.isEmpty() && SKIP_TYPES.contains(cleanViz)) {
            return;
        }

        String title = firstNonBlank(
                spec.path("title").asText(""),
                el.path("title").asText(""),
                spec.path("libraryPanel").path("title").asText(""),
                elementKey);
        if (title.isEmpty()) {
            title = "Панель " + (out.size() + skipped.size() + 1);
        }
        title = normalizeVarTokens(title, aliases);

        List<ChartTemplateStore.Query> queries = new ArrayList<>();
        boolean[] foreignRef = {false};
        if (spec.path("data").isObject()) {
            extractV2Queries(spec.get("data"), spec.get("datasource"), inputPlugins, aliases, queries, foreignRef);
        } else if (spec.path("queries").isArray()) {
            extractV2QueriesArray(spec.get("queries"), spec.get("datasource"), inputPlugins, aliases, queries, foreignRef);
        } else if (spec.path("targets").isArray()) {
            // Запасной путь для смешанных моделей
            collectSingleV1Panel(spec, out, skipped, names, inputPlugins, aliases);
            return;
        }

        String rawUnit = firstNonBlank(
                viz.path("spec").path("fieldConfig").path("defaults").path("unit").asText(""),
                viz.path("fieldConfig").path("defaults").path("unit").asText(""),
                extractUnit(spec, spec));
        finishPanel(title, unit(rawUnit), queries, foreignRef[0], out, skipped, names);
    }

    private void extractV2Queries(JsonNode dataNode, JsonNode fallbackDs, Map<String, String> inputPlugins,
                                  Map<String, String> aliases, List<ChartTemplateStore.Query> out, boolean[] foreignRef) {
        JsonNode qArr = dataNode.path("spec").path("queries").isArray()
                ? dataNode.path("spec").get("queries")
                : dataNode.path("queries");
        if (qArr.isArray()) {
            extractV2QueriesArray(qArr, fallbackDs, inputPlugins, aliases, out, foreignRef);
        }
    }

    private void extractV2QueriesArray(JsonNode qArr, JsonNode fallbackDs, Map<String, String> inputPlugins,
                                       Map<String, String> aliases, List<ChartTemplateStore.Query> out, boolean[] foreignRef) {
        for (JsonNode qItem : qArr) {
            if (qItem == null || !qItem.isObject()) {
                continue;
            }
            JsonNode outerSpec = qItem.path("spec").isObject() ? qItem.get("spec") : qItem;
            if (qItem.path("hide").asBoolean(false) || qItem.path("hidden").asBoolean(false)
                    || outerSpec.path("hide").asBoolean(false) || outerSpec.path("hidden").asBoolean(false)
                    || outerSpec.path("disabled").asBoolean(false)) {
                continue;
            }
            // Встречаются 2 варианта схемы v2:
            // A) PanelQuery -> spec.query (DataQuery: group="prometheus", datasource={...}, spec={expr, legendFormat})
            // B) Прямой элемент queries[]: {refId, datasource={type:"prometheus"}, spec={expr, legendFormat}}
            JsonNode dataQuery = outerSpec.path("query").isObject() ? outerSpec.get("query") : qItem;
            JsonNode innerSpec = dataQuery.path("spec").isObject() ? dataQuery.get("spec") : outerSpec;

            String group = firstNonBlank(
                    dataQuery.path("group").asText(""),
                    dataQuery.path("pluginId").asText(""),
                    stripQueryKindSuffix(dataQuery.path("kind").asText("")));
            JsonNode dsNode = dataQuery.has("datasource") ? dataQuery.get("datasource")
                    : (outerSpec.has("datasource") ? outerSpec.get("datasource") : qItem.get("datasource"));

            DsVerdict dv = !group.isEmpty()
                    ? classifyPluginType(group)
                    : classifyDatasource(dsNode, fallbackDs, inputPlugins);
            if (dv == DsVerdict.INTERNAL) {
                continue;
            }
            if (dv == DsVerdict.FOREIGN) {
                foreignRef[0] = true;
                continue;
            }

            String expr = firstNonBlank(
                    innerSpec.path("expr").asText(""),
                    outerSpec.path("expr").asText(""),
                    dataQuery.path("expr").asText(""),
                    qItem.path("expr").asText(""),
                    (dv == DsVerdict.PROM_EXPLICIT && innerSpec.path("query").isTextual()) ? innerSpec.path("query").asText("") : "");
            if (expr.isEmpty()) {
                continue;
            }
            String leg = firstNonBlank(
                    innerSpec.path("legendFormat").asText(""),
                    innerSpec.path("legend").isTextual() ? innerSpec.path("legend").asText("") : "",
                    outerSpec.path("legendFormat").asText(""),
                    dataQuery.path("legendFormat").asText(""));
            out.add(new ChartTemplateStore.Query(normalizeQueryExpr(expr, aliases), normalizeVarTokens(legend(leg), aliases)));
        }
    }

    private static String stripQueryKindSuffix(String kind) {
        if (kind == null || kind.isBlank()) {
            return "";
        }
        String k = kind.strip();
        if ("PanelQuery".equalsIgnoreCase(k) || "DataQuery".equalsIgnoreCase(k) || "QueryGroup".equalsIgnoreCase(k)) {
            return "";
        }
        return k.replaceAll("(?i)(DataQuery|TimeSeriesQuery|Query)$", "").strip();
    }

    // ------------------------------------------------------------------ Perses Dashboard (perses.dev/v1alpha1)

    private Result parsePerses(JsonNode spec, JsonNode outerRoot, String apiVersion) {
        Map<String, String> aliases = new HashMap<>();
        Map<String, String> vars = extractPersesVariables(spec.path("variables"), aliases);

        Map<String, JsonNode> panelsMap = new LinkedHashMap<>();
        if (spec.path("panels").isObject()) {
            spec.get("panels").fields().forEachRemaining(e -> panelsMap.put(e.getKey(), e.getValue()));
        }
        LinkedHashSet<String> orderedKeys = new LinkedHashSet<>();
        walkPersesLayouts(spec.path("layouts"), orderedKeys);
        orderedKeys.addAll(panelsMap.keySet());

        List<Panel> out = new ArrayList<>();
        List<String> skipped = new ArrayList<>();
        Set<String> names = new HashSet<>();
        for (String key : orderedKeys) {
            JsonNode p = panelsMap.get(key);
            if (p == null || !p.isObject()) {
                continue;
            }
            JsonNode pSpec = p.path("spec").isObject() ? p.get("spec") : p;
            collectPersesPanel(key, pSpec, out, skipped, names, aliases);
        }

        Map<String, String> used = filterUsedVariables(out, vars);
        String title = firstNonBlank(
                spec.path("display").path("name").asText(""),
                spec.path("title").asText(""),
                outerRoot.path("metadata").path("name").asText(""));
        String fmt = apiVersion == null || apiVersion.isBlank() ? "Perses Dashboard" : "Perses (" + apiVersion + ")";
        return new Result(title, out, skipped, used, fmt);
    }

    private Result parsePersesSinglePanel(JsonNode pSpec) {
        List<Panel> out = new ArrayList<>();
        List<String> skipped = new ArrayList<>();
        Set<String> names = new HashSet<>();
        collectPersesPanel("panel-1", pSpec, out, skipped, names, Map.of());
        return new Result(pSpec.path("display").path("name").asText(""), out, skipped, Map.of(), "Панель Perses");
    }

    private static void walkPersesLayouts(JsonNode node, Set<String> orderedKeys) {
        if (node == null || node.isNull() || node.isMissingNode()) {
            return;
        }
        if (node.isObject()) {
            String ref = node.path("$ref").asText("");
            int slash = ref.lastIndexOf('/');
            if (ref.contains("/panels/") && slash >= 0 && slash + 1 < ref.length()) {
                orderedKeys.add(ref.substring(slash + 1));
            }
            node.fields().forEachRemaining(e -> walkPersesLayouts(e.getValue(), orderedKeys));
        } else if (node.isArray()) {
            for (JsonNode c : node) {
                walkPersesLayouts(c, orderedKeys);
            }
        }
    }

    private void collectPersesPanel(String key, JsonNode pSpec, List<Panel> out, List<String> skipped,
                                    Set<String> names, Map<String, String> aliases) {
        String pluginKind = pSpec.path("plugin").path("kind").asText("");
        if ("Markdown".equalsIgnoreCase(pluginKind) || "Text".equalsIgnoreCase(pluginKind)) {
            return;
        }
        String title = firstNonBlank(pSpec.path("display").path("name").asText(""), pSpec.path("title").asText(""), key);
        title = normalizeVarTokens(title, aliases);

        List<ChartTemplateStore.Query> queries = new ArrayList<>();
        boolean foreign = false;
        for (JsonNode q : pSpec.path("queries")) {
            JsonNode qSpec = q.path("spec").isObject() ? q.get("spec") : q;
            JsonNode plug = qSpec.path("plugin").isObject() ? qSpec.get("plugin") : qSpec;
            String qKind = plug.path("kind").asText("");
            if (!qKind.isEmpty() && !qKind.toLowerCase(Locale.ROOT).contains("prometheus")
                    && !qKind.toLowerCase(Locale.ROOT).contains("victoriametrics")) {
                foreign = true;
                continue;
            }
            JsonNode plugSpec = plug.path("spec").isObject() ? plug.get("spec") : plug;
            String expr = firstNonBlank(plugSpec.path("query").asText(""), plugSpec.path("expr").asText(""));
            if (expr.isEmpty()) {
                continue;
            }
            String leg = firstNonBlank(plugSpec.path("seriesNameFormat").asText(""), plugSpec.path("legendFormat").asText(""));
            queries.add(new ChartTemplateStore.Query(normalizeQueryExpr(expr, aliases), normalizeVarTokens(legend(leg), aliases)));
        }
        String rawUnit = firstNonBlank(
                pSpec.path("plugin").path("spec").path("yAxis").path("format").path("unit").asText(""),
                pSpec.path("plugin").path("spec").path("format").path("unit").asText(""));
        finishPanel(title, unit(rawUnit), queries, foreign, out, skipped, names);
    }

    // ------------------------------------------------------------------ Helpers: Datasources, Units, Variables

    private enum DsVerdict {
        PROM_EXPLICIT,
        UNSPECIFIED,
        INTERNAL,
        FOREIGN
    }

    private static Map<String, String> parseInputPlugins(JsonNode dash, JsonNode outerRoot) {
        Map<String, String> map = new HashMap<>();
        collectInputsFrom(outerRoot == null ? null : outerRoot.path("__inputs"), map);
        collectInputsFrom(dash == null ? null : dash.path("__inputs"), map);
        return map;
    }

    private static void collectInputsFrom(JsonNode arr, Map<String, String> out) {
        if (arr == null || !arr.isArray()) {
            return;
        }
        for (JsonNode in : arr) {
            if ("datasource".equalsIgnoreCase(in.path("type").asText(""))) {
                String name = in.path("name").asText("").strip();
                String pluginId = in.path("pluginId").asText("").strip();
                if (!name.isEmpty() && !pluginId.isEmpty()) {
                    out.put(name, pluginId);
                    out.put("$" + name, pluginId);
                    out.put("${" + name + "}", pluginId);
                }
            }
        }
    }

    private static DsVerdict classifyDatasource(JsonNode targetDs, JsonNode panelDs, Map<String, String> inputPlugins) {
        DsVerdict tv = classifySingleDsNode(targetDs, inputPlugins);
        if (tv != null) {
            return tv;
        }
        DsVerdict pv = classifySingleDsNode(panelDs, inputPlugins);
        return pv != null ? pv : DsVerdict.UNSPECIFIED;
    }

    private static DsVerdict classifySingleDsNode(JsonNode dsNode, Map<String, String> inputPlugins) {
        if (dsNode == null || dsNode.isMissingNode() || dsNode.isNull()) {
            return null;
        }
        if (dsNode.isTextual()) {
            String raw = dsNode.asText("").strip();
            if (raw.isEmpty() || "default".equalsIgnoreCase(raw) || "-- Mixed --".equalsIgnoreCase(raw)) {
                return null;
            }
            if (INTERNAL_DS.contains(raw.toLowerCase(Locale.ROOT))) {
                return DsVerdict.INTERNAL;
            }
            String mapped = lookupInputPlugin(raw, inputPlugins);
            if (mapped != null) {
                return classifyPluginType(mapped);
            }
            if (raw.startsWith("$") || raw.startsWith("[[")) {
                return DsVerdict.UNSPECIFIED;
            }
            // В старых версиях Grafana (v4..v8) строковый datasource — произвольное имя инстанса (например, «Prod-Monitoring»):
            // отклоняем только явно не-PromQL имена, а остальные с полем expr пропускаем.
            String low = raw.toLowerCase(Locale.ROOT);
            for (String bad : NON_PROM_KEYWORDS) {
                if (low.contains(bad)) {
                    return DsVerdict.FOREIGN;
                }
            }
            if (isPromCompatibleName(low)) {
                return DsVerdict.PROM_EXPLICIT;
            }
            return DsVerdict.UNSPECIFIED;
        }
        if (dsNode.isObject()) {
            String type = dsNode.path("type").asText("").strip();
            String uid = firstNonBlank(dsNode.path("uid").asText(""), dsNode.path("name").asText(""));
            if ("-- Mixed --".equalsIgnoreCase(uid) || "datasource".equalsIgnoreCase(type)) {
                return null; // Mixed или переменная типа datasource
            }
            if (INTERNAL_DS.contains(type.toLowerCase(Locale.ROOT)) || INTERNAL_DS.contains(uid.toLowerCase(Locale.ROOT))) {
                return DsVerdict.INTERNAL;
            }
            String mapped = lookupInputPlugin(uid, inputPlugins);
            if (mapped == null) {
                mapped = lookupInputPlugin(type, inputPlugins);
            }
            if (mapped != null) {
                return classifyPluginType(mapped);
            }
            if (!type.isEmpty()) {
                if (type.startsWith("$")) {
                    return DsVerdict.UNSPECIFIED;
                }
                return classifyPluginType(type);
            }
            if (uid.isEmpty() || uid.startsWith("$")) {
                return DsVerdict.UNSPECIFIED;
            }
            String lowUid = uid.toLowerCase(Locale.ROOT);
            for (String bad : NON_PROM_KEYWORDS) {
                if (lowUid.contains(bad)) {
                    return DsVerdict.FOREIGN;
                }
            }
            return isPromCompatibleName(lowUid) ? DsVerdict.PROM_EXPLICIT : DsVerdict.UNSPECIFIED;
        }
        return null;
    }

    private static String lookupInputPlugin(String token, Map<String, String> inputPlugins) {
        if (token == null || token.isEmpty() || inputPlugins == null || inputPlugins.isEmpty()) {
            return null;
        }
        String direct = inputPlugins.get(token);
        if (direct != null) {
            return direct;
        }
        String stripped = token;
        if (stripped.startsWith("${") && stripped.endsWith("}")) {
            stripped = stripped.substring(2, stripped.length() - 1);
            int colon = stripped.indexOf(':');
            if (colon > 0) {
                stripped = stripped.substring(0, colon);
            }
        } else if (stripped.startsWith("$")) {
            stripped = stripped.substring(1);
        }
        return inputPlugins.get(stripped);
    }

    private static DsVerdict classifyPluginType(String pluginId) {
        if (pluginId == null || pluginId.isBlank()) {
            return DsVerdict.UNSPECIFIED;
        }
        String low = pluginId.strip().toLowerCase(Locale.ROOT);
        if (INTERNAL_DS.contains(low)) {
            return DsVerdict.INTERNAL;
        }
        if ("datasource".equals(low) || "-- mixed --".equals(low)) {
            return DsVerdict.UNSPECIFIED;
        }
        if (isPromCompatibleName(low)) {
            return DsVerdict.PROM_EXPLICIT;
        }
        return DsVerdict.FOREIGN;
    }

    private static boolean isPromCompatibleName(String low) {
        if (low == null || low.isEmpty()) {
            return false;
        }
        if (low.contains("logs") || low.contains("loki")) {
            return false;
        }
        return low.contains("prometheus")
                || low.contains("victoriametrics")
                || low.equals("vm")
                || low.startsWith("vm-")
                || low.contains("thanos")
                || low.contains("mimir")
                || low.contains("cortex")
                || low.contains("promscale");
    }

    private static String extractTargetExpr(JsonNode t, boolean explicitProm) {
        String expr = t.path("expr").asText("").strip();
        if (!expr.isEmpty()) {
            return expr;
        }
        String promQ = t.path("prometheusQuery").asText("").strip();
        if (!promQ.isEmpty()) {
            return promQ;
        }
        if (explicitProm && t.path("query").isTextual()) {
            return t.path("query").asText("").strip();
        }
        return "";
    }

    private static void finishPanel(String title, String resolvedUnit, List<ChartTemplateStore.Query> queries,
                                    boolean foreign, List<Panel> out, List<String> skipped, Set<String> names) {
        if (queries.isEmpty()) {
            skipped.add("«" + title + "»: " + (foreign ? "запросы не к Prometheus/VictoriaMetrics" : "нет запросов PromQL"));
            return;
        }
        String unique = deduplicatePanelName(title, names);
        out.add(new Panel(unique, resolvedUnit == null ? "" : resolvedUnit, queries));
    }

    private static String deduplicatePanelName(String title, Set<String> names) {
        String base = title.length() > 120 ? title.substring(0, 120) : title;
        String candidate = base;
        for (int i = 2; !names.add(candidate); i++) {
            String prefix = title.length() > 110 ? title.substring(0, 110) : title;
            candidate = prefix + " (" + i + ")";
        }
        return candidate;
    }

    private static String extractUnit(JsonNode rawPanel, JsonNode modelPanel) {
        String raw = firstNonBlank(
                rawPanel.path("fieldConfig").path("defaults").path("unit").asText(""),
                modelPanel.path("fieldConfig").path("defaults").path("unit").asText(""),
                extractUnitFromOverrides(rawPanel.path("fieldConfig").path("overrides")),
                extractUnitFromOverrides(modelPanel.path("fieldConfig").path("overrides")),
                rawPanel.path("options").path("fieldOptions").path("defaults").path("unit").asText(""),
                modelPanel.path("options").path("fieldOptions").path("defaults").path("unit").asText(""),
                rawPanel.path("yaxes").path(0).path("format").asText(""),
                modelPanel.path("yaxes").path(0).path("format").asText(""),
                rawPanel.path("y_formats").path(0).asText(""),
                modelPanel.path("y_formats").path(0).asText(""),
                extractLegacySinglestatFormat(rawPanel),
                extractLegacySinglestatFormat(modelPanel));
        return unit(raw);
    }

    private static String extractUnitFromOverrides(JsonNode overrides) {
        if (overrides == null || !overrides.isArray()) {
            return "";
        }
        for (JsonNode ov : overrides) {
            for (JsonNode prop : ov.path("properties")) {
                if ("unit".equals(prop.path("id").asText("")) && prop.path("value").isTextual()) {
                    return prop.path("value").asText("");
                }
            }
        }
        return "";
    }

    private static String extractLegacySinglestatFormat(JsonNode p) {
        if (p == null || !p.path("format").isTextual()) {
            return "";
        }
        String f = p.path("format").asText("").strip();
        if ("time_series".equalsIgnoreCase(f) || "table".equalsIgnoreCase(f) || "heatmap".equalsIgnoreCase(f)) {
            return "";
        }
        return f;
    }

    /** legendFormat: «__auto» - подпись по меткам (пусто). {{метка}} оставляем: так же обрабатывает отчёт. */
    private static String legend(String f) {
        String s = f == null ? "" : f.strip();
        return "__auto".equalsIgnoreCase(s) ? "" : s;
    }

    /** Единицы Grafana / Perses -> подпись оси. */
    static String unit(String u) {
        String clean = u == null ? "" : u.strip();
        return switch (clean) {
            case "percent", "percentunit", "%" -> "%";
            case "ms", "dtdurationms", "milliseconds" -> "мс";
            case "s", "sec", "seconds", "dtdurations", "dthms" -> "с";
            case "ns", "nanoseconds" -> "нс";
            case "µs", "us", "microseconds" -> "мкс";
            case "m", "mins", "minutes" -> "мин";
            case "h", "hours" -> "ч";
            case "reqps", "ops", "iops", "cps", "wps", "rps", "pps" -> "оп/с";
            case "cpm", "opm", "rpm", "wpm" -> "оп/мин";
            case "bytes", "decbytes" -> "Б";
            case "kbytes", "deckbytes" -> "КБ";
            case "mbytes", "decmbytes" -> "МБ";
            case "gbytes", "decgbytes" -> "ГБ";
            case "bits", "decbits" -> "бит";
            case "Bps", "binBps", "decBps" -> "Б/с";
            case "bps", "binbps", "decbps" -> "бит/с";
            case "KiBs", "KBs" -> "КБ/с";
            case "MiBs", "MBs" -> "МБ/с";
            case "GiBs", "GBs" -> "ГБ/с";
            case "short", "none", "string", "bool", "locale", "scalar", "decimal", "" -> "";
            default -> clean;
        };
    }

    private static Map<String, String> extractClassicVariables(JsonNode list, Map<String, String> aliases) {
        Map<String, String> vars = new LinkedHashMap<>();
        if (list == null || !list.isArray()) {
            return vars;
        }
        for (JsonNode v : list) {
            String rawName = v.path("name").asText("").strip();
            if (rawName.isEmpty()) {
                continue;
            }
            String vt = v.path("type").asText("").strip().toLowerCase(Locale.ROOT);
            if ("datasource".equals(vt) || "adhoc".equals(vt) || "system".equals(vt)) {
                continue;
            }
            String safeName = sanitizeVarName(rawName, aliases);
            if (safeName.isEmpty()) {
                continue;
            }
            if ("interval".equals(vt)) {
                vars.put(safeName, "{range}");
                continue;
            }
            if (RUN_VARS.contains(safeName.toLowerCase(Locale.ROOT))) {
                vars.put(safeName, "{run_id}");
                continue;
            }
            String val = resolveVariableValue(v.path("current").path("value"), v.path("options"), vt, v);
            vars.put(safeName, val);
        }
        return vars;
    }

    private static Map<String, String> extractV2Variables(JsonNode list, Map<String, String> aliases) {
        Map<String, String> vars = new LinkedHashMap<>();
        if (list == null || !list.isArray()) {
            return vars;
        }
        for (JsonNode rawItem : list) {
            if (rawItem == null || !rawItem.isObject()) {
                continue;
            }
            JsonNode item = rawItem;
            String kind = item.path("kind").asText("").strip();
            if ("Variable".equalsIgnoreCase(kind) && item.path("spec").isObject() && item.path("spec").has("kind")) {
                item = item.get("spec");
                kind = item.path("kind").asText("").strip();
            }
            JsonNode vSpec = item.path("spec").isObject() ? item.get("spec") : item;
            String rawName = firstNonBlank(vSpec.path("name").asText(""), item.path("name").asText(""));
            if (rawName.isEmpty()) {
                continue;
            }
            String lowKind = kind.toLowerCase(Locale.ROOT);
            if (lowKind.contains("datasource") || lowKind.contains("adhoc") || lowKind.contains("groupby") || lowKind.contains("system")) {
                continue;
            }
            String safeName = sanitizeVarName(rawName, aliases);
            if (safeName.isEmpty()) {
                continue;
            }
            if (lowKind.contains("interval")) {
                vars.put(safeName, "{range}");
                continue;
            }
            if (RUN_VARS.contains(safeName.toLowerCase(Locale.ROOT))) {
                vars.put(safeName, "{run_id}");
                continue;
            }
            String pseudoType = lowKind.contains("constant") ? "constant"
                    : (lowKind.contains("textbox") ? "textbox" : (lowKind.contains("custom") ? "custom" : "query"));
            String val = resolveVariableValue(vSpec.path("current").path("value"), vSpec.path("options"), pseudoType, vSpec);
            vars.put(safeName, val);
        }
        return vars;
    }

    private static Map<String, String> extractPersesVariables(JsonNode list, Map<String, String> aliases) {
        Map<String, String> vars = new LinkedHashMap<>();
        if (list == null || !list.isArray()) {
            return vars;
        }
        for (JsonNode item : list) {
            String kind = item.path("kind").asText("").toLowerCase(Locale.ROOT);
            JsonNode spec = item.path("spec").isObject() ? item.get("spec") : item;
            String rawName = firstNonBlank(spec.path("name").asText(""), item.path("name").asText(""));
            String safeName = sanitizeVarName(rawName, aliases);
            if (safeName.isEmpty()) {
                continue;
            }
            if (RUN_VARS.contains(safeName.toLowerCase(Locale.ROOT))) {
                vars.put(safeName, "{run_id}");
                continue;
            }
            String val = firstNonBlank(
                    spec.path("value").isTextual() ? spec.path("value").asText("") : "",
                    spec.path("defaultValue").isTextual() ? spec.path("defaultValue").asText("") : "");
            if (val.isEmpty() && spec.path("defaultValue").isArray()) {
                List<String> parts = new ArrayList<>();
                spec.path("defaultValue").forEach(x -> {
                    String t = x.asText("");
                    if (!t.isEmpty()) {
                        parts.add(t);
                    }
                });
                val = parts.isEmpty() || parts.contains("$__all") ? ".*" : joinMultiSelectLiterals(parts);
            }
            if (val.isEmpty() || "$__all".equals(val) || "All".equalsIgnoreCase(val)) {
                val = kind.contains("text") && !val.isEmpty() ? val : ".*";
            }
            vars.put(safeName, val);
        }
        return vars;
    }

    private static String resolveVariableValue(JsonNode curVal, JsonNode options, String vt, JsonNode container) {
        if (curVal != null && curVal.isArray()) {
            List<String> parts = new ArrayList<>();
            curVal.forEach(x -> {
                String t = x.asText("");
                if (!t.isEmpty()) {
                    parts.add(t);
                }
            });
            return parts.isEmpty() || parts.contains("$__all") || parts.contains("All") ? ".*" : joinMultiSelectLiterals(parts);
        }
        String val = curVal == null || curVal.isNull() ? "" : curVal.asText("").strip();
        if (val.isEmpty() && options != null && options.isArray()) {
            List<String> selected = new ArrayList<>();
            for (JsonNode opt : options) {
                if (opt.path("selected").asBoolean(false)) {
                    String ov = opt.path("value").asText("").strip();
                    if (!ov.isEmpty()) {
                        selected.add(ov);
                    }
                }
            }
            if (!selected.isEmpty()) {
                val = selected.contains("$__all") || selected.contains("All") ? ".*" : joinMultiSelectLiterals(selected);
            }
        }
        if (val.isEmpty() && "constant".equals(vt)) {
            val = firstNonBlank(
                    container.path("value").isTextual() ? container.path("value").asText("") : "",
                    container.path("query").isTextual() ? container.path("query").asText("") : "");
        }
        if (val.isEmpty() || "$__all".equals(val) || "All".equalsIgnoreCase(val)) {
            return ".*";
        }
        return val;
    }

    /**
     * Склеивает значения multi-select переменной через {@code |}, экранируя regex-метасимволы литеральных элементов.
     * Для единственного выбранного элемента возвращает литерал без изменений, чтобы не ломать точное сравнение {@code =}.
     */
    static String joinMultiSelectLiterals(List<String> parts) {
        if (parts == null || parts.isEmpty()) {
            return ".*";
        }
        if (parts.size() == 1) {
            return parts.get(0);
        }
        List<String> escaped = new ArrayList<>(parts.size());
        for (String p : parts) {
            escaped.add(escapeRegexLiteral(p));
        }
        return String.join("|", escaped);
    }

    static String escapeRegexLiteral(String s) {
        if (s == null || s.isEmpty()) {
            return "";
        }
        StringBuilder sb = new StringBuilder(s.length() + 8);
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if ("\\.*+?[]()^${}|".indexOf(c) >= 0) {
                sb.append('\\');
            }
            sb.append(c);
        }
        return sb.toString();
    }

    private static String sanitizeVarName(String rawName, Map<String, String> aliases) {
        if (rawName == null) {
            return "";
        }
        String trimmed = rawName.strip().replaceFirst("^\\$", "");
        if (trimmed.isEmpty()) {
            return "";
        }
        String normalized = trimmed.replaceAll("[^A-Za-z0-9_]", "_");
        if (Character.isDigit(normalized.charAt(0))) {
            normalized = "v_" + normalized;
        }
        if (!VALID_VAR_NAME.matcher(normalized).matches()) {
            return "";
        }
        if (!normalized.equals(trimmed) && aliases != null) {
            aliases.put(trimmed, normalized);
        }
        return normalized;
    }

    private static Map<String, String> filterUsedVariables(List<Panel> panels, Map<String, String> vars) {
        Map<String, String> used = new LinkedHashMap<>();
        if (vars == null || vars.isEmpty()) {
            return used;
        }
        for (Panel p : panels) {
            collectUsedVars(p.name(), vars, used);
            for (ChartTemplateStore.Query q : p.queries()) {
                collectUsedVars(q.promql(), vars, used);
                collectUsedVars(q.legend(), vars, used);
            }
        }
        return used;
    }

    private static void collectUsedVars(String text, Map<String, String> vars, Map<String, String> used) {
        if (text == null || text.isEmpty()) {
            return;
        }
        Matcher m = VAR.matcher(text);
        while (m.find()) {
            String name = m.group(1) != null ? m.group(1) : m.group(2) != null ? m.group(2) : m.group(3);
            if (vars.containsKey(name)) {
                used.put(name, vars.get(name));
            }
        }
    }

    private static String normalizeQueryExpr(String expr, Map<String, String> aliases) {
        String normalized = expr.replace("\r\n", "\n").replace('\r', '\n').strip();
        return substitute(normalizeVarTokens(normalized, aliases), Map.of());
    }

    /**
     * Приводит устаревший синтаксис Grafana {@code [[var]]} и имена с дефисами {@code ${my-var}} к стандартному {@code ${my_var}},
     * чтобы и редактор графиков, и шаблонизатор PromQL единообразно находили переменные.
     */
    private static String normalizeVarTokens(String text, Map<String, String> aliases) {
        if (text == null || text.isEmpty()) {
            return "";
        }
        Matcher m = VAR.matcher(text);
        StringBuilder sb = new StringBuilder();
        while (m.find()) {
            String rawName = m.group(1) != null ? m.group(1) : m.group(2) != null ? m.group(2) : m.group(3);
            String mapped;
            if (aliases != null && aliases.containsKey(rawName)) {
                mapped = aliases.get(rawName);
            } else if (rawName.indexOf('-') >= 0 && !rawName.startsWith("__")) {
                String sanitized = sanitizeVarName(rawName, null);
                mapped = sanitized.isEmpty() ? rawName : sanitized;
            } else {
                mapped = rawName;
            }
            String token = m.group();
            String rep;
            if (token.startsWith("[[")) {
                rep = "${" + mapped + "}";
            } else if (!mapped.equals(rawName)) {
                rep = "${" + mapped + "}";
            } else {
                rep = token;
            }
            m.appendReplacement(sb, Matcher.quoteReplacement(rep));
        }
        m.appendTail(sb);
        return sb.toString();
    }

    private static final Pattern REGEX_CHAR_CLASS = Pattern.compile(
            "\\[(?:\\^?[0-9A-Za-z]-[0-9A-Za-z][^\\]]*|[^\\]]+\\][*+?{])");

    /**
     * Подстановка переменных и встроенных интервалов Grafana в PromQL (до 2 проходов для вложенных переменных).
     * Автоматически повышает {@code label="$var"} до {@code label=~"$var"} (и {@code !=} до {@code !~})
     * только для multi-select / {@code $__all} / явных regex-шаблонов ({@code |}, {@code .*}, {@code .+}, {@code ^...$}, {@code [0-9]+}),
     * не ломая IPv4, FQDN, версии и URL с точками/знаками вопроса, а также экранирует {@code \} и {@code "} внутри двойных кавычек PromQL.
     */
    static String substitute(String s, Map<String, String> vars) {
        return substituteInternal(s, vars, true);
    }

    /** Подстановка переменных в человекочитаемом тексте (заголовок графика/легенды) без PromQL-экранирования кавычек. */
    static String substituteText(String s, Map<String, String> vars) {
        return substituteInternal(s, vars, false);
    }

    private static String substituteInternal(String s, Map<String, String> vars, boolean promqlMode) {
        if (s == null || s.isEmpty()) {
            return "";
        }
        Map<String, String> safeVars = vars == null ? Map.of() : vars;
        Map<String, String> resolvedVars = resolveOneHopVars(safeVars);
        String pass1 = substituteOnce(s, safeVars, resolvedVars, promqlMode);
        if (!safeVars.isEmpty() && !pass1.equals(s) && (pass1.indexOf('$') >= 0 || pass1.contains("[["))) {
            return substituteOnce(pass1, safeVars, resolvedVars, promqlMode);
        }
        return pass1;
    }

    private static Map<String, String> resolveOneHopVars(Map<String, String> vars) {
        if (vars.isEmpty()) {
            return Map.of();
        }
        Map<String, String> out = new LinkedHashMap<>(vars.size());
        for (Map.Entry<String, String> e : vars.entrySet()) {
            String v = e.getValue();
            if (v != null && !"$__all".equals(v) && (v.indexOf('$') >= 0 || v.contains("[["))) {
                Matcher m = VAR.matcher(v);
                StringBuilder sb = new StringBuilder();
                while (m.find()) {
                    String ref = m.group(1) != null ? m.group(1) : m.group(2) != null ? m.group(2) : m.group(3);
                    if (ref != null && !ref.equals(e.getKey()) && vars.containsKey(ref)) {
                        String rv = vars.get(ref);
                        m.appendReplacement(sb, Matcher.quoteReplacement(rv == null ? "" : ("$__all".equals(rv) ? ".*" : rv)));
                    } else if ("__all".equals(ref)) {
                        m.appendReplacement(sb, Matcher.quoteReplacement(".*"));
                    } else {
                        m.appendReplacement(sb, Matcher.quoteReplacement(m.group()));
                    }
                }
                m.appendTail(sb);
                out.put(e.getKey(), sb.toString());
            } else {
                out.put(e.getKey(), v);
            }
        }
        return out;
    }

    private static String substituteOnce(String s, Map<String, String> rawVars, Map<String, String> resolvedVars, boolean promqlMode) {
        String upgraded = (!promqlMode || resolvedVars.isEmpty()) ? s : upgradeRegexMatchers(s, resolvedVars);
        Matcher m = VAR.matcher(upgraded);
        StringBuilder sb = new StringBuilder();
        while (m.find()) {
            String name = m.group(1) != null ? m.group(1) : m.group(2) != null ? m.group(2) : m.group(3);
            String rep;
            boolean escapeForDoubleQuotes = false;
            if (name.equals("__rate_interval")) {
                rep = "{rate_range}";
            } else if (name.equals("__interval")) {
                rep = "{range}";
            } else if (name.equals("__interval_ms")) {
                rep = "{range_ms}";
            } else if (name.equals("__range")) {
                rep = "{step_range}";
            } else if (name.equals("__range_s")) {
                rep = "{step_range_s}";
            } else if (name.equals("__range_ms")) {
                rep = "{step_range_ms}";
            } else if (name.equals("__all")) {
                rep = ".*";
            } else if (rawVars.containsKey(name)) {
                String v = rawVars.get(name);
                rep = v == null ? "" : ("$__all".equals(v) ? ".*" : v);
                // Если переменная раскрывается ещё в другую переменную ($inner), не экранируем до второго прохода
                escapeForDoubleQuotes = promqlMode && !containsVariableToken(rep) && isInsideDoubleQuotedLiteral(upgraded, m.start());
            } else {
                rep = m.group(); // неизвестная переменная остаётся как есть
            }
            if (escapeForDoubleQuotes && !rep.isEmpty()) {
                rep = escapePromqlDoubleQuotedValue(rep);
            }
            m.appendReplacement(sb, Matcher.quoteReplacement(rep));
        }
        m.appendTail(sb);
        return sb.toString();
    }

    private static boolean containsVariableToken(String val) {
        return val != null && (val.indexOf('$') >= 0 || val.contains("[[")) && VAR.matcher(val).find();
    }

    /** Проверяет, находится ли позиция {@code pos} внутри открытого строкового литерала PromQL в двойных кавычках {@code "..."}. */
    static boolean isInsideDoubleQuotedLiteral(String promql, int pos) {
        char openQuote = 0;
        int limit = Math.min(pos, promql.length());
        for (int i = 0; i < limit; i++) {
            char c = promql.charAt(i);
            if (openQuote == 0) {
                if (c == '#') {
                    int nl = promql.indexOf('\n', i + 1);
                    if (nl < 0 || nl >= limit) {
                        return false;
                    }
                    i = nl;
                } else if (c == '"' || c == '\'' || c == '`') {
                    openQuote = c;
                }
            } else if (openQuote == '`') {
                if (c == '`') {
                    openQuote = 0;
                }
            } else {
                if (c == '\\') {
                    i++; // пропускаем экранированный символ внутри "..." или '...'
                } else if (c == openQuote) {
                    openQuote = 0;
                }
            }
        }
        return openQuote == '"';
    }

    static String escapePromqlDoubleQuotedValue(String val) {
        StringBuilder sb = new StringBuilder(val.length() + 8);
        for (int i = 0; i < val.length(); i++) {
            char c = val.charAt(i);
            switch (c) {
                case '\\' -> sb.append("\\\\");
                case '"' -> sb.append("\\\"");
                case '\n' -> sb.append("\\n");
                case '\r' -> sb.append("\\r");
                default -> sb.append(c);
            }
        }
        return sb.toString();
    }

    static boolean shouldUpgradeToRegex(String rawVal, String resolvedVal) {
        if ("$__all".equals(rawVal)) {
            return true;
        }
        if (resolvedVal == null || resolvedVal.isEmpty()) {
            return false;
        }
        if (".*".equals(resolvedVal) || ".+".equals(resolvedVal)) {
            return true;
        }
        if (resolvedVal.indexOf('|') >= 0) {
            return true;
        }
        if (resolvedVal.contains(".*") || resolvedVal.contains(".+")) {
            return true;
        }
        if (resolvedVal.startsWith("^") || resolvedVal.endsWith("$")) {
            return true;
        }
        return REGEX_CHAR_CLASS.matcher(resolvedVal).find();
    }

    private static String upgradeRegexMatchers(String promql, Map<String, String> vars) {
        Matcher m = LABEL_EQ_VAR.matcher(promql);
        StringBuilder sb = new StringBuilder();
        while (m.find()) {
            String lhs = m.group(1);
            String bang = m.group(2);
            String sp = m.group(3);
            String quote = m.group(4);
            String varExpr = m.group(5);
            String name = m.group(6) != null ? m.group(6) : m.group(7) != null ? m.group(7) : m.group(8);
            if (name != null && vars.containsKey(name)) {
                String rawVal = vars.get(name);
                String val = "$__all".equals(rawVal) ? ".*" : (rawVal == null ? "" : rawVal);
                if (shouldUpgradeToRegex(rawVal, val)) {
                    String op = "!".equals(bang) ? "!~" : "=~";
                    m.appendReplacement(sb, Matcher.quoteReplacement(lhs + op + sp + quote + varExpr + quote));
                    continue;
                }
            }
            m.appendReplacement(sb, Matcher.quoteReplacement(m.group()));
        }
        m.appendTail(sb);
        return sb.toString();
    }

    private static JsonNode readRootNode(String raw) {
        if (raw != null && raw.length() > MAX_DASHBOARD_BYTES) {
            throw new IllegalArgumentException("Файл дашборда слишком большой (максимум 20 МБ)");
        }
        String text = raw == null ? "" : raw;
        if (!text.isEmpty() && text.charAt(0) == '\uFEFF') {
            text = text.substring(1);
        }
        text = text.strip();
        if (text.isEmpty()) {
            throw new IllegalArgumentException("Пустой файл или текст дашборда");
        }
        JsonProcessingException jsonErr = null;
        if (text.startsWith("{") || text.startsWith("[")) {
            try {
                return MAPPER.readTree(text);
            } catch (JsonProcessingException e) {
                jsonErr = e;
            }
        }
        // Пробуем разобрать как YAML (Grafana v2 CRD / App Platform / Kubernetes ConfigMap / Perses / Grizzly)
        try {
            LoaderOptions opts = new LoaderOptions();
            opts.setCodePointLimit(20 * 1024 * 1024); // до 20 МБ крупных дашбордов
            Yaml yaml = new Yaml(new SafeConstructor(opts));
            Object loaded = yaml.load(text);
            if (loaded instanceof Map<?, ?> || loaded instanceof List<?>) {
                return MAPPER.valueToTree(loaded);
            }
        } catch (RuntimeException yamlErr) {
            if (jsonErr != null) {
                throw new IllegalArgumentException("Некорректный JSON: " + jsonErr.getOriginalMessage());
            }
            throw new IllegalArgumentException("Некорректный JSON или YAML дашборда: " + yamlErr.getMessage());
        }
        if (jsonErr != null) {
            throw new IllegalArgumentException("Некорректный JSON: " + jsonErr.getOriginalMessage());
        }
        throw new IllegalArgumentException("Ожидается JSON или YAML дашборда Grafana");
    }

    private static String decodeGzipBase64(String b64) {
        if (b64 == null || b64.length() > MAX_DASHBOARD_BYTES * 2) {
            throw new IllegalArgumentException("Сжатый gzipJson превышает допустимый лимит 20 МБ");
        }
        try {
            byte[] compressed = Base64.getDecoder().decode(b64.strip());
            try (GZIPInputStream gis = new GZIPInputStream(new ByteArrayInputStream(compressed))) {
                byte[] unzipped = gis.readNBytes(MAX_DASHBOARD_BYTES + 1);
                if (unzipped.length > MAX_DASHBOARD_BYTES) {
                    throw new IllegalArgumentException("Распакованный дашборд превышает лимит 20 МБ");
                }
                return new String(unzipped, StandardCharsets.UTF_8);
            }
        } catch (IllegalArgumentException e) {
            if (e.getMessage() != null && e.getMessage().contains("20 МБ")) {
                throw e;
            }
            throw new IllegalArgumentException("Не удалось распаковать gzipJson из GrafanaDashboard CRD: " + e.getMessage());
        } catch (Exception e) {
            throw new IllegalArgumentException("Не удалось распаковать gzipJson из GrafanaDashboard CRD: " + e.getMessage());
        }
    }

    private static String firstNonBlank(String... vals) {
        for (String v : vals) {
            if (v != null && !v.isBlank()) {
                return v.strip();
            }
        }
        return "";
    }
}
