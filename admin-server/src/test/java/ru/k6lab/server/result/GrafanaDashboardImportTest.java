package ru.k6lab.server.result;

import org.junit.jupiter.api.Test;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.Map;
import java.util.zip.GZIPOutputStream;

import static org.assertj.core.api.Assertions.assertThat;

class GrafanaDashboardImportTest {

    private final GrafanaDashboardImport imp = new GrafanaDashboardImport();

    @Test
    void parsesLegacyGrafanaV4RowsFormatWithBracketVarsAndStringDatasources() {
        String legacy = """
                \uFEFF{
                  "title": "Legacy Host Metrics v4",
                  "schemaVersion": 14,
                  "templating": {
                    "list": [
                      {"name": "host", "type": "query", "options": [{"text": "srv-01", "value": "srv-01", "selected": true}]},
                      {"name": "step_win", "type": "interval"}
                    ]
                  },
                  "rows": [
                    {
                      "title": "System",
                      "panels": [
                        {
                          "title": "CPU [[host]]",
                          "type": "graph",
                          "datasource": "Prod-Monitoring",
                          "yaxes": [{"format": "percent"}, {"format": "short"}],
                          "targets": [
                            {"expr": "100 - avg(irate(node_cpu{instance=\\"[[host]]\\"}[[[step_win]]])) * 100", "legendFormat": "[[host]]"}
                          ]
                        },
                        {
                          "title": "Load 1m",
                          "type": "singlestat",
                          "datasource": "Prod-Monitoring",
                          "format": "short",
                          "targets": [
                            {"expr": "node_load1{instance=\\"[[host]]\\"}"}
                          ]
                        }
                      ]
                    }
                  ]
                }
                """;
        var res = imp.parse(legacy);
        assertThat(res.dashboardTitle()).isEqualTo("Legacy Host Metrics v4");
        assertThat(res.format()).contains("schema v14");
        assertThat(res.panels()).hasSize(2);
        assertThat(res.panels().get(0).name()).isEqualTo("CPU ${host}");
        assertThat(res.panels().get(0).unit()).isEqualTo("%");
        assertThat(res.panels().get(0).queries().get(0).promql())
                .isEqualTo("100 - avg(irate(node_cpu{instance=\"${host}\"}[${step_win}])) * 100");
        assertThat(res.panels().get(0).queries().get(0).legend()).isEqualTo("${host}");
        assertThat(res.variables()).containsEntry("host", "srv-01").containsEntry("step_win", "{range}");
    }

    @Test
    void parsesVictoriaMetricsMixedDatasourceInputsLibraryPanelsAndIgnoresMathExprTargets() {
        String vmDash = """
                {
                  "__inputs": [
                    {
                      "name": "DS_VM",
                      "label": "VictoriaMetrics",
                      "type": "datasource",
                      "pluginId": "victoriametrics-metrics-datasource"
                    }
                  ],
                  "dashboard": {
                    "title": "VictoriaMetrics Cluster",
                    "schemaVersion": 39,
                    "templating": {
                      "list": [
                        {"name": "cluster-name", "type": "custom", "current": {"value": ["vm-a", "vm-b"]}},
                        {"name": "ds", "type": "datasource"}
                      ]
                    },
                    "panels": [
                      {
                        "type": "row",
                        "title": "Collapsed Row",
                        "collapsed": true,
                        "panels": [
                          {
                            "title": "Insert Rate ${cluster-name}",
                            "type": "timeseries",
                            "datasource": {"type": "datasource", "uid": "-- Mixed --"},
                            "fieldConfig": {"defaults": {"unit": "reqps"}},
                            "targets": [
                              {
                                "refId": "A",
                                "datasource": {"type": "victoriametrics-metrics-datasource", "uid": "${DS_VM}"},
                                "expr": "sum(rate(vm_rows_inserted_total{cluster=\\"${cluster-name}\\"}[$__rate_interval]))",
                                "legendFormat": "__auto"
                              },
                              {
                                "refId": "B",
                                "datasource": {"type": "__expr__", "uid": "__expr__"},
                                "type": "math",
                                "expression": "$A * 2"
                              }
                            ]
                          }
                        ]
                      },
                      {
                        "title": "Library Memory Panel",
                        "libraryPanel": {
                          "name": "VM Memory",
                          "model": {
                            "type": "timeseries",
                            "fieldConfig": {"defaults": {"unit": "bytes"}},
                            "targets": [
                              {
                                "datasource": {"uid": "${DS_VM}"},
                                "expr": "process_resident_memory_bytes{cluster=\\"${cluster-name}\\"}",
                                "legendFormat": "{{instance}}"
                              }
                            ]
                          }
                        }
                      },
                      {
                        "title": "Logs Panel",
                        "type": "timeseries",
                        "targets": [
                          {
                            "datasource": {"type": "victoriametrics-logs-datasource", "uid": "vlogs"},
                            "expr": "_time:5m error"
                          }
                        ]
                      }
                    ]
                  }
                }
                """;
        var res = imp.parse(vmDash);
        assertThat(res.dashboardTitle()).isEqualTo("VictoriaMetrics Cluster");
        assertThat(res.panels()).hasSize(2);
        assertThat(res.panels().get(0).name()).isEqualTo("Insert Rate ${cluster_name}");
        assertThat(res.panels().get(0).unit()).isEqualTo("оп/с");
        assertThat(res.panels().get(0).queries()).hasSize(1);
        assertThat(res.panels().get(0).queries().get(0).promql())
                .isEqualTo("sum(rate(vm_rows_inserted_total{cluster=\"${cluster_name}\"}[{rate_range}]))");
        assertThat(res.panels().get(0).queries().get(0).legend()).isEmpty();
        assertThat(res.panels().get(1).name()).isEqualTo("Library Memory Panel");
        assertThat(res.panels().get(1).unit()).isEqualTo("Б");
        assertThat(res.variables()).containsEntry("cluster_name", "vm-a|vm-b");
        assertThat(res.skipped()).anyMatch(s -> s.contains("Logs Panel"));

        // При подстановке мультизначения vm-a|vm-b точный оператор "=" автоматически повышается до "=~",
        // а $__rate_interval ({rate_range}) гарантирует окно не меньше 60 с для 15s-30s внешних экспортеров
        String expanded = CustomChartService.expand(
                res.panels().get(0).queries().get(0).promql(), 77L, 30L, res.variables());
        assertThat(expanded).isEqualTo("sum(rate(vm_rows_inserted_total{cluster=~\"vm-a|vm-b\"}[60s]))");
    }

    @Test
    void parsesGrafanaV2Beta1SchemaInJsonAndYamlPreservingLayoutOrder() {
        String v2Yaml = """
                apiVersion: dashboard.grafana.app/v2beta1
                kind: Dashboard
                metadata:
                  name: k6-sut-v2
                spec:
                  title: SUT Overview v2
                  variables:
                    - kind: QueryVariable
                      spec:
                        name: instance
                        current:
                          value: "$__all"
                    - kind: ConstantVariable
                      spec:
                        name: namespace
                        value: payments
                    - kind: DatasourceVariable
                      spec:
                        name: prom_ds
                  layout:
                    kind: RowsLayout
                    spec:
                      rows:
                        - kind: RowsLayoutRow
                          spec:
                            title: Network & CPU
                            layout:
                              kind: GridLayout
                              spec:
                                items:
                                  - kind: GridLayoutItem
                                    spec:
                                      element:
                                        kind: ElementReference
                                        name: panel-net
                                  - kind: GridLayoutItem
                                    spec:
                                      element:
                                        kind: ElementReference
                                        name: panel-cpu
                  elements:
                    panel-cpu:
                      kind: Panel
                      spec:
                        title: CPU Usage $namespace
                        data:
                          kind: QueryGroup
                          spec:
                            queries:
                              - kind: PanelQuery
                                spec:
                                  refId: A
                                  hidden: false
                                  query:
                                    kind: DataQuery
                                    group: prometheus
                                    spec:
                                      expr: sum by (pod) (rate(container_cpu_usage_seconds_total{namespace="$namespace", instance="$instance"}[$__rate_interval]))
                                      legendFormat: "{{pod}}"
                              - kind: PanelQuery
                                spec:
                                  refId: B
                                  hidden: true
                                  query:
                                    kind: DataQuery
                                    group: prometheus
                                    spec:
                                      expr: up
                        vizConfig:
                          group: timeseries
                          spec:
                            fieldConfig:
                              defaults:
                                unit: percentunit
                    panel-net:
                      kind: Panel
                      spec:
                        title: Network RX
                        data:
                          kind: QueryGroup
                          spec:
                            queries:
                              - refId: A
                                datasource:
                                  type: victoriametrics-metrics-datasource
                                spec:
                                  expr: rate(node_network_receive_bytes_total{instance="$instance"}[1m])
                                  legendFormat: "{{device}}"
                        vizConfig:
                          group: timeseries
                          spec:
                            fieldConfig:
                              defaults:
                                unit: Bps
                    panel-notes:
                      kind: Panel
                      spec:
                        title: Readme
                        vizConfig:
                          group: text
                """;
        var res = imp.parse(v2Yaml);
        assertThat(res.dashboardTitle()).isEqualTo("SUT Overview v2");
        assertThat(res.format()).contains("v2beta1");
        // Порядок из RowsLayout -> GridLayout: сначала panel-net, затем panel-cpu; text-панель пропущена без ошибки
        assertThat(res.panels()).extracting(GrafanaDashboardImport.Panel::name)
                .containsExactly("Network RX", "CPU Usage $namespace");
        assertThat(res.panels().get(0).unit()).isEqualTo("Б/с");
        assertThat(res.panels().get(1).unit()).isEqualTo("%");
        assertThat(res.panels().get(1).queries()).hasSize(1);
        assertThat(res.variables()).containsEntry("instance", ".*").containsEntry("namespace", "payments");

        String expandedCpu = CustomChartService.expand(
                res.panels().get(1).queries().get(0).promql(), 15L, 45L, res.variables());
        // namespace="payments" остаётся точным "=", instance=".*" автоматически становится instance=~".*", а {rate_range} = [60s]
        assertThat(expandedCpu).contains("namespace=\"payments\"").contains("instance=~\".*\"").contains("[60s]");
    }

    @Test
    void parsesAppPlatformV1Beta1ConfigMapGrafanaOperatorGzipPersesAndSinglePanel() throws Exception {
        // 1. Grafana App Platform v1beta1 YAML
        String appV1 = """
                apiVersion: dashboard.grafana.app/v1beta1
                kind: Dashboard
                metadata:
                  name: jvm-metrics
                spec:
                  title: JVM Heap
                  panels:
                    - title: Heap Used
                      type: timeseries
                      fieldConfig:
                        defaults:
                          unit: bytes
                      targets:
                        - expr: jvm_memory_used_bytes{area="heap"}
                          legendFormat: "{{id}}"
                """;
        var rApp = imp.parse(appV1);
        assertThat(rApp.dashboardTitle()).isEqualTo("JVM Heap");
        assertThat(rApp.panels()).hasSize(1);
        assertThat(rApp.panels().get(0).unit()).isEqualTo("Б");

        // 2. GrafanaDashboard Operator CRD с gzipJson
        String innerJson = """
                {"title":"Gzipped Operator Dash","panels":[{"title":"RPS","type":"timeseries","fieldConfig":{"defaults":{"unit":"ops"}},"targets":[{"expr":"rate(http_reqs[1m])"}]}]}
                """;
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        try (GZIPOutputStream gos = new GZIPOutputStream(bos)) {
            gos.write(innerJson.getBytes(StandardCharsets.UTF_8));
        }
        String b64 = Base64.getEncoder().encodeToString(bos.toByteArray());
        String crd = """
                apiVersion: grafana.integreatly.org/v1beta1
                kind: GrafanaDashboard
                metadata:
                  name: gzip-dash
                spec:
                  gzipJson: "%s"
                """.formatted(b64);
        var rCrd = imp.parse(crd);
        assertThat(rCrd.dashboardTitle()).isEqualTo("Gzipped Operator Dash");
        assertThat(rCrd.panels()).hasSize(1);
        assertThat(rCrd.panels().get(0).unit()).isEqualTo("оп/с");

        // 3. Kubernetes ConfigMap
        String cm = """
                {
                  "apiVersion": "v1",
                  "kind": "ConfigMap",
                  "metadata": {"name": "dash-cm"},
                  "data": {
                    "README.txt": "not a dashboard",
                    "service.json": "{\\"title\\":\\"From ConfigMap\\",\\"panels\\":[{\\"title\\":\\"Latency\\",\\"fieldConfig\\":{\\"defaults\\":{\\"unit\\":\\"ms\\"}},\\"targets\\":[{\\"expr\\":\\"http_duration_ms\\"}]}]}"
                  }
                }
                """;
        var rCm = imp.parse(cm);
        assertThat(rCm.dashboardTitle()).isEqualTo("From ConfigMap");
        assertThat(rCm.panels()).hasSize(1);
        assertThat(rCm.panels().get(0).unit()).isEqualTo("мс");

        // 4. Perses Dashboard
        String perses = """
                apiVersion: perses.dev/v1alpha1
                kind: Dashboard
                metadata:
                  name: perses-demo
                spec:
                  display:
                    name: Perses K8s
                  variables:
                    - kind: TextVariable
                      spec:
                        name: job
                        value: api
                  panels:
                    reqRate:
                      kind: Panel
                      spec:
                        display:
                          name: API Requests ($job)
                        plugin:
                          kind: TimeSeriesChart
                          spec:
                            yAxis:
                              format:
                                unit: reqps
                        queries:
                          - kind: TimeSeriesQuery
                            spec:
                              plugin:
                                kind: PrometheusTimeSeriesQuery
                                spec:
                                  query: sum(rate(http_requests_total{job="$job"}[1m]))
                                  seriesNameFormat: "{{handler}}"
                """;
        var rPerses = imp.parse(perses);
        assertThat(rPerses.dashboardTitle()).isEqualTo("Perses K8s");
        assertThat(rPerses.panels()).hasSize(1);
        assertThat(rPerses.panels().get(0).name()).isEqualTo("API Requests ($job)");
        assertThat(rPerses.panels().get(0).unit()).isEqualTo("оп/с");
        assertThat(rPerses.variables()).containsEntry("job", "api");

        // 5. Одиночная панель («Inspect -> Panel JSON»)
        String singlePanel = """
                {
                  "id": 42,
                  "type": "timeseries",
                  "title": "Single Copied Panel",
                  "fieldConfig": {"defaults": {"unit": "ms"}},
                  "targets": [
                    {"refId": "A", "datasource": {"type": "prometheus"}, "expr": "histogram_quantile(0.99, sum(rate(lat_bucket[1m])) by (le))", "legendFormat": "p99"}
                  ]
                }
                """;
        var rSingle = imp.parse(singlePanel);
        assertThat(rSingle.panels()).hasSize(1);
        assertThat(rSingle.panels().get(0).name()).isEqualTo("Single Copied Panel");
        assertThat(rSingle.panels().get(0).unit()).isEqualTo("мс");
        assertThat(rSingle.panels().get(0).queries().get(0).legend()).isEqualTo("p99");
    }

    @Test
    void handlesGrafanaRangeMacrosMultiSelectEscapingStandalonePanelHyphenVarsAndNestedExpansion() {
        // 1. Мультивыбор экранирует regex-метасимволы литералов, а $__range / $__range_s / $__range_ms маппятся на {step_range*}
        String dash = """
                {
                  "title": "Range & Escaping",
                  "templating": {
                    "list": [
                      {"name": "host-ip", "type": "custom", "current": {"value": ["10.0.0.1:9100", "node(1)+a"]}}
                    ]
                  },
                  "panels": [
                    {
                      "title": "Total Increase ${host-ip}",
                      "type": "timeseries",
                      "targets": [
                        {"expr": "sum(increase(http_requests_total{instance=\\"${host-ip}\\"}[$__range])) / ($__range_s + $__range_ms / 1000)"}
                      ]
                    }
                  ]
                }
                """;
        var res = imp.parse(dash);
        assertThat(res.variables()).containsEntry("host_ip", "10\\.0\\.0\\.1:9100|node\\(1\\)\\+a");
        String rawProm = res.panels().get(0).queries().get(0).promql();
        assertThat(rawProm).isEqualTo(
                "sum(increase(http_requests_total{instance=\"${host_ip}\"}[{step_range}])) / ({step_range_s} + {step_range_ms} / 1000)");

        String expanded = CustomChartService.expand(rawProm, 108L, 45L, 300L, res.variables());
        assertThat(expanded).isEqualTo(
                "sum(increase(http_requests_total{instance=~\"10\\\\.0\\\\.0\\\\.1:9100|node\\\\(1\\\\)\\\\+a\"}[300s])) / (300 + 300000 / 1000)");

        // IPv4, FQDN, версии и URI с '.' и '?' НЕ должны превращать '=' в '=~', а кавычки внутри значений безопасно экранируются
        Map<String, String> literalVars = Map.of(
                "ip", "10.20.30.40:9100",
                "fqdn", "db-01.prod.internal",
                "ver", "1.24.3",
                "uri", "/api/v1/orders?page=1&fast=true",
                "evil", "val\" , injected=\"1"
        );
        String litExpanded = CustomChartService.expand(
                "http_reqs{instance=\"$ip\",host=\"$fqdn\",version=\"$ver\",path=\"$uri\",tag=\"$evil\"}[{range}]",
                9L, 30L, 120L, literalVars);
        assertThat(litExpanded)
                .contains("instance=\"10.20.30.40:9100\"")
                .contains("host=\"db-01.prod.internal\"")
                .contains("version=\"1.24.3\"")
                .contains("path=\"/api/v1/orders?page=1&fast=true\"")
                .contains("tag=\"val\\\" , injected=\\\"1\"")
                .contains("[30s]")
                .doesNotContain("=~");

        // 2. Одиночная панель («Inspect -> Panel JSON») без секции templating санитизирует дефисы в ${my-var} и [[legacy-var]]
        String standalone = """
                {
                  "id": 7,
                  "type": "timeseries",
                  "title": "Disk ${my-var}",
                  "targets": [
                    {"expr": "node_filesystem_avail_bytes{mount=\\"${my-var}\\",host=\\"[[legacy-var]]\\"}", "legendFormat": "${my-var}"}
                  ]
                }
                """;
        var singleRes = imp.parse(standalone);
        assertThat(singleRes.panels()).hasSize(1);
        assertThat(singleRes.panels().get(0).name()).isEqualTo("Disk ${my_var}");
        assertThat(singleRes.panels().get(0).queries().get(0).promql())
                .isEqualTo("node_filesystem_avail_bytes{mount=\"${my_var}\",host=\"${legacy_var}\"}");
        assertThat(singleRes.panels().get(0).queries().get(0).legend()).isEqualTo("${my_var}");

        // 3. Вложенные переменные (2 прохода), повышение = -> =~ и != -> !~, а также $RUN_ID / $run_id / {{run_id}} / {{range}}
        Map<String, String> nestedVars = Map.of(
                "target_pod", "${env_prefix}",
                "env_prefix", "payments-[0-9]+",
                "exclude_ns", "kube-(system|public)"
        );
        String multiSyntax = "sum(rate(req_total{run=\"$RUN_ID\",r2=\"$run_id\",r3=\"{{run_id}}\",pod=\"$target_pod\",ns!=\"$exclude_ns\"}[{{range}}]))";
        String multiExpanded = CustomChartService.expand(multiSyntax, 501L, 60L, 600L, nestedVars);
        assertThat(multiExpanded).isEqualTo(
                "sum(rate(req_total{run=\"501\",r2=\"501\",r3=\"501\",pod=~\"payments-[0-9]+\",ns!~\"kube-(system|public)\"}[60s]))");
    }
}
