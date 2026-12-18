package ru.k6lab.server;

import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.test.context.support.WithMockUser;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import ru.k6lab.core.runstate.RunStatus;
import ru.k6lab.server.generator.Generator;
import ru.k6lab.server.generator.GeneratorRepository;
import ru.k6lab.server.load.LoadForm;
import ru.k6lab.server.load.LoadService;
import ru.k6lab.server.result.ChartTemplateStore;
import ru.k6lab.server.result.StepResultService;
import ru.k6lab.server.run.Run;
import ru.k6lab.server.run.RunService;
import ru.k6lab.server.script.Script;
import ru.k6lab.server.script.ScriptService;
import ru.k6lab.server.script.ScriptVersion;
import ru.k6lab.server.settings.SettingsService;

import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;

/** Отчёт запуска со своими графиками и кастомными метриками SLA: все представления отдаются без 500. */
@WithMockUser(roles = "ADMIN")
class ReportRenderIT extends AbstractIT {

    static final int STEP_SEC = 150;
    static FakePrometheus prom;

    @Autowired
    ScriptService scripts;
    @Autowired
    LoadService load;
    @Autowired
    RunService runService;
    @Autowired
    StepResultService results;
    @Autowired
    GeneratorRepository generators;
    @Autowired
    SettingsService settings;
    @Autowired
    ChartTemplateStore charts;
    @Autowired
    JdbcTemplate jdbc;
    @Autowired
    MockMvc mvc;

    @BeforeAll
    static void startProm() throws Exception {
        prom = new FakePrometheus();
    }

    @AfterAll
    static void stopProm() {
        prom.close();
    }

    @Test
    void allReportViewsRenderWithCustomChartsAndChecks() throws Exception {
        settings.savePrometheus(prom.rwUrl(), prom.baseUrl(), SettingsService.AuthType.NONE, null, null, "");
        Instant t0 = Instant.now().minusSeconds(3600);
        prom.respond((q, t) -> {
            if (q.contains("histogram_quantile")) {
                return Map.of("work", 120.0);
            }
            if (q.contains("k6_iterations_total")) {
                return Map.of("work", 10.0);
            }
            if (q.contains("cpu")) {
                return Map.of("host-a", 55.0);
            }
            return Map.of();
        });
        String n = UUID.randomUUID().toString().substring(0, 8);
        ScriptVersion v = scripts.createFromUpload("rep-" + n, "", "s.js", new ByteArrayInputStream("""
                import http from 'k6/http';
                export function work() { http.get('http://localhost/a'); }
                export default function () {}
                """.getBytes(StandardCharsets.UTF_8)), "", null);
        LoadForm f = new LoadForm();
        LoadForm.OpForm o = new LoadForm.OpForm();
        o.setName("work");
        o.setExecFn("work");
        o.setRatePerSec(10.0);
        o.setExpectedDurationSec(0.1);
        o.setSlaThresholdMs(500.0);
        o.setSlaPercentile(95);
        o.setMaxErrorPct(1.0);
        f.getOps().add(o);
        LoadForm.CustomCheckForm cc = new LoadForm.CustomCheckForm();
        cc.setName("CPU $host");
        cc.setPromql("avg(cpu_usage)");
        cc.setThreshold(80.0);
        cc.setUnit("%");
        cc.setAutoStop(true);
        f.getStop().setCustomChecks(new ArrayList<>(List.of(cc)));
        load.save(v.getScriptId(), f);
        Script s = scripts.get(v.getScriptId());
        charts.save(s.getId(), null, "CPU серверов", List.of(new ChartTemplateStore.Query("avg by (instance) (cpu_usage)", "{{instance}}")),
                "%", true, Map.of(), "it");

        Generator g = new Generator();
        g.setName("rep-" + n);
        g.setHost("127.0.0.1");
        g.setInstallDir("/opt/k6-agent");
        g.setServerUrl("ws://127.0.0.1:1/agent/ws");
        g.setStatus(Generator.Status.INSTALLING);
        g = generators.save(g);
        Run run = runService.create(new RunService.CreateRequest(s.getId(), List.of(new RunService.GeneratorSel(g.getId(), 1)),
                Run.FailurePolicy.CONTINUE, 90));
        runService.update(run.getId(), r -> {
            r.setStatus(RunStatus.FINISHED);
            r.setStartedAt(t0);
            r.setPlannedStartAt(t0);
            r.setFinishedAt(t0.plusSeconds(3L * STEP_SEC));
        });
        for (int i = 1; i <= 3; i++) {
            Instant ramp = t0.plusSeconds((long) (i - 1) * STEP_SEC);
            jdbc.update("insert into run_step (run_id, step_no, label, level_pct, ramp_start_at, hold_start_at, hold_end_at) values (?,?,?,?,?,?,?)",
                    run.getId(), i, "ступень " + i, 100.0 + 10 * (i - 1), java.sql.Timestamp.from(ramp),
                    java.sql.Timestamp.from(ramp.plusSeconds(30)), java.sql.Timestamp.from(ramp.plusSeconds(STEP_SEC)));
        }
        long id = run.getId();

        // до расчёта итогов (страница открыта сразу после завершения) и после
        for (int pass = 0; pass < 2; pass++) {
            if (pass == 1) {
                results.compute(id);
            }
            for (String url : List.of("/api/v1/runs/" + id, "/api/v1/runs/" + id + "/results", "/api/v1/runs/" + id + "/report.md",
                    "/runs/" + id + "/report.html", "/runs/" + id + "/report.html?time=abs&warmup=skip&sort=max&dir=asc",
                    "/runs/" + id + "/report.pdf", "/runs/" + id + "/report.docx", "/runs/" + id + "/report.md")) {
                MvcResult r = mvc.perform(get(url)).andReturn();
                Exception ex = r.getResolvedException();
                assertThat(r.getResponse().getStatus())
                        .as("pass %d %s -> %s", pass, url, ex == null ? r.getResponse().getContentAsString() : ex.toString())
                        .isLessThan(500);
            }
        }
        // отчёт несуществующего запуска - понятная страница 404, а не 500
        MvcResult missing = mvc.perform(get("/runs/987654321/report.html")).andReturn();
        assertThat(missing.getResponse().getStatus()).isEqualTo(404);
        assertThat(missing.getResponse().getContentAsString(StandardCharsets.UTF_8)).contains("Запуск не найден");
    }

    @Test
    void rendersReportsWithAnsiErrorsShortCommitLegacyResultJsonAndImportedV2Dashboard() throws Exception {
        settings.savePrometheus(prom.rwUrl(), prom.baseUrl(), SettingsService.AuthType.NONE, null, null, "");
        Instant t0 = Instant.now().minusSeconds(1800);
        prom.respond((q, t) -> Map.of("work", 25.0, "vm-1", 44.0));

        String n = UUID.randomUUID().toString().substring(0, 8);
        ScriptVersion v = scripts.createFromUpload("rep-edge-" + n, "", "s.js", new ByteArrayInputStream("""
                import http from 'k6/http';
                export function work() { http.get('http://localhost/b'); }
                export default function () {}
                """.getBytes(StandardCharsets.UTF_8)), "", null);
        LoadForm f = new LoadForm();
        LoadForm.OpForm o = new LoadForm.OpForm();
        o.setName("work");
        o.setExecFn("work");
        o.setRatePerSec(25.0);
        o.setExpectedDurationSec(0.05);
        f.getOps().add(o);
        load.save(v.getScriptId(), f);
        Script s = scripts.get(v.getScriptId());

        // Импорт дашборда Grafana v2beta1 с плагином VictoriaMetrics через REST API конструктора отчёта
        String v2Dashboard = """
                {
                  "apiVersion": "dashboard.grafana.app/v2beta1",
                  "kind": "Dashboard",
                  "spec": {
                    "title": "VM Edge Dashboard",
                    "variables": [
                      {"kind": "QueryVariable", "spec": {"name": "instance", "current": {"value": "$__all"}}}
                    ],
                    "elements": {
                      "vm-cpu": {
                        "kind": "Panel",
                        "spec": {
                          "title": "VM CPU",
                          "data": {
                            "kind": "QueryGroup",
                            "spec": {
                              "queries": [
                                {
                                  "kind": "PanelQuery",
                                  "spec": {
                                    "refId": "A",
                                    "query": {
                                      "kind": "DataQuery",
                                      "group": "victoriametrics-metrics-datasource",
                                      "spec": {
                                        "expr": "avg(cpu_usage{instance=\\"$instance\\"})",
                                        "legendFormat": "{{instance}}"
                                      }
                                    }
                                  }
                                }
                              ]
                            }
                          },
                          "vizConfig": {
                            "group": "timeseries",
                            "spec": {"fieldConfig": {"defaults": {"unit": "percent"}}}
                          }
                        }
                      }
                    }
                  }
                }
                """;
        MvcResult impRes = mvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders
                        .multipart("/api/v1/scripts/" + s.getId() + "/charts/import-grafana")
                        .param("json", v2Dashboard)
                        .param("overwrite", "false")
                        .with(org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf()))
                .andReturn();
        assertThat(impRes.getResponse().getStatus()).isEqualTo(200);
        assertThat(impRes.getResponse().getContentAsString(StandardCharsets.UTF_8)).contains("v2beta1");

        Generator g = new Generator();
        g.setName("rep-edge-gen-" + n);
        g.setHost("127.0.0.1");
        g.setInstallDir("/opt/k6-agent");
        g.setServerUrl("ws://127.0.0.1:1/agent/ws");
        g.setStatus(Generator.Status.INSTALLING);
        g = generators.save(g);

        Run run = runService.create(new RunService.CreateRequest(s.getId(), List.of(new RunService.GeneratorSel(g.getId(), 1)),
                Run.FailurePolicy.CONTINUE, 60));

        // Имитируем проблемные данные из прод-среды:
        // 1) короткий/пустой commit ("") и null sha256 в snapshot.script
        // 2) ANSI-коды и управляющие символы (\u001B, \u0007) из stderr k6 в error и stopReason
        // 3) старый формат run_result с null списком generators/reasons/customChecks и нестандартным slaPercentile=98
        runService.update(run.getId(), r -> {
            r.setStatus(RunStatus.FAILED);
            r.setStartedAt(t0);
            r.setPlannedStartAt(t0);
            r.setFinishedAt(t0.plusSeconds(STEP_SEC));
            r.setError("\u001B[31mERRO[0002]\u001B[0m GoError: connection reset\u0007");
            r.setStopReason("Автостоп:\u001B[33m превышен порог ошибок\u001B[0m\u0008");
            @SuppressWarnings("unchecked")
            Map<String, Object> snapCopy = new java.util.LinkedHashMap<>(r.getSnapshot());
            @SuppressWarnings("unchecked")
            Map<String, Object> scCopy = snapCopy.get("script") instanceof Map<?, ?> m
                    ? new java.util.LinkedHashMap<>((Map<String, Object>) m)
                    : new java.util.LinkedHashMap<>();
            scCopy.put("commit", "");
            scCopy.put("sha256", null);
            snapCopy.put("script", scCopy);
            r.setSnapshot(snapCopy);
        });
        String legacyResultJson = """
                {
                  "steps": [
                    {
                      "stepNo": 1,
                      "label": "100%",
                      "levelPct": 100.0,
                      "status": "FAILED",
                      "reliable": true,
                      "genOverloaded": false,
                      "reasons": null,
                      "customChecks": null,
                      "ops": [
                        {
                          "operation": "work",
                          "slaPercentile": 98,
                          "slaMs": 300.0,
                          "maxErrorPct": 1.0,
                          "targetRate": 25.0,
                          "actualRate": 24.5,
                          "p50": 40.0,
                          "p90": 90.0,
                          "p95": 120.0,
                          "p99": 210.0,
                          "errorPct": 2.5,
                          "dropped": 0.0,
                          "deviationPct": -2.0,
                          "ok": false,
                          "dataMissing": false
                        }
                      ]
                    }
                  ],
                  "prometheusOk": true,
                  "error": null,
                  "generators": null
                }
                """;
        jdbc.update("insert into run_result (run_id, data, computed_at) values (?, ?::jsonb, now()) "
                + "on conflict (run_id) do update set data = excluded.data", run.getId(), legacyResultJson);

        long id = run.getId();
        for (String url : List.of(
                "/api/v1/runs/" + id,
                "/api/v1/runs/" + id + "/results",
                "/api/v1/runs/" + id + "/report.md",
                "/runs/" + id + "/report.html",
                "/runs/" + id + "/report.pdf",
                "/runs/" + id + "/report.docx",
                "/runs/" + id + "/report.md")) {
            MvcResult r = mvc.perform(get(url)).andReturn();
            Exception ex = r.getResolvedException();
            assertThat(r.getResponse().getStatus())
                    .as("%s -> %s", url, ex == null ? "" : ex.toString())
                    .isEqualTo(200);
            assertThat(r.getResponse().getContentAsByteArray()).isNotEmpty();
        }
    }

    @Test
    void rendersStepResultsAndChartsWhenVictoriaMetricsReturns422SeriesLimitOnHttpReqDuration() throws Exception {
        settings.savePrometheus(prom.rwUrl(), prom.baseUrl(), SettingsService.AuthType.NONE, null, null, "");
        Instant t0 = Instant.now().minusSeconds(1200);
        java.util.concurrent.atomic.AtomicInteger vm422Count = new java.util.concurrent.atomic.AtomicInteger();
        prom.respond((q, t) -> {
            if (q.contains("k6_http_req_duration_seconds")) {
                vm422Count.incrementAndGet();
                throw new IllegalStateException("error occured during search: cannot fetch query results from vmstorage nodes: "
                        + "error when searching for metricIDs in the current indexdb: the number of matching timeseries exceeds 300000; "
                        + "either narrow down the search or increase -search.max* command-line flag values at vmselect");
            }
            if (q.contains("k6_iteration_duration_seconds")) {
                return Map.of("tenantOp", 145.0);
            }
            if (q.contains("k6_iterations_total")) {
                return Map.of("tenantOp", 20.0);
            }
            if (q.contains("k6_http_req_failed_rate")) {
                return Map.of("tenantOp", 0.005);
            }
            return Map.of();
        });

        String n = UUID.randomUUID().toString().substring(0, 8);
        ScriptVersion v = scripts.createFromUpload("rep-vm422-" + n, "", "s.js", new ByteArrayInputStream("""
                import http from 'k6/http';
                export function tenantOp() { http.get('http://localhost/t'); }
                export default function () {}
                """.getBytes(StandardCharsets.UTF_8)), "", null);
        LoadForm f = new LoadForm();
        LoadForm.OpForm o = new LoadForm.OpForm();
        o.setName("tenantOp");
        o.setExecFn("tenantOp");
        o.setRatePerSec(20.0);
        o.setExpectedDurationSec(0.1);
        o.setSlaThresholdMs(500.0);
        o.setSlaPercentile(95);
        o.setMaxErrorPct(1.0);
        f.getOps().add(o);
        load.save(v.getScriptId(), f);
        Script s = scripts.get(v.getScriptId());

        Generator g = new Generator();
        g.setName("rep-vm422-gen-" + n);
        g.setHost("127.0.0.1");
        g.setInstallDir("/opt/k6-agent");
        g.setServerUrl("ws://127.0.0.1:1/agent/ws");
        g.setStatus(Generator.Status.INSTALLING);
        g = generators.save(g);

        Run run = runService.create(new RunService.CreateRequest(s.getId(), List.of(new RunService.GeneratorSel(g.getId(), 1)),
                Run.FailurePolicy.CONTINUE, 60));
        runService.update(run.getId(), r -> {
            r.setStatus(RunStatus.ABORTED);
            r.setStopReason("прервано пользователем (Abort)");
            r.setStartedAt(t0);
            r.setPlannedStartAt(t0);
            r.setFinishedAt(t0.plusSeconds(2L * STEP_SEC));
        });
        for (int i = 1; i <= 2; i++) {
            Instant ramp = t0.plusSeconds((long) (i - 1) * STEP_SEC);
            jdbc.update("insert into run_step (run_id, step_no, label, level_pct, ramp_start_at, hold_start_at, hold_end_at) values (?,?,?,?,?,?,?)",
                    run.getId(), i, "ступень " + i, 100.0 * i, java.sql.Timestamp.from(ramp),
                    java.sql.Timestamp.from(ramp.plusSeconds(20)), java.sql.Timestamp.from(ramp.plusSeconds(STEP_SEC)));
        }

        long id = run.getId();
        var computed = results.compute(id);
        assertThat(computed.prometheusOk()).as("error=%s", computed.error()).isTrue();
        assertThat(computed.steps()).hasSize(2);
        assertThat(computed.steps().get(0).ops()).hasSize(1);
        assertThat(computed.steps().get(0).ops().get(0).p95()).isEqualTo(145.0);

        MvcResult htmlRes = mvc.perform(get("/runs/" + id + "/report.html")).andReturn();
        assertThat(htmlRes.getResponse().getStatus()).isEqualTo(200);
        assertThat(htmlRes.getResponse().getContentAsString(StandardCharsets.UTF_8))
                .contains("data:image/png;base64,")
                .doesNotContain("exceeds 300000");

        // Кеш high-cardinality run в PrometheusClient не должен спамить VictoriaMetrics десятками 422-запросов:
        // максимум 1 сбой на гистограмме + 1 сбой на _count за весь расчёт 2 ступеней и графиков отчёта!
        assertThat(vm422Count.get()).isLessThanOrEqualTo(2);
    }

    @Test
    void reportTimeWindowShiftClipsStepsChartsAndExportsWithoutMutatingSavedRunResult() throws Exception {
        settings.savePrometheus(prom.rwUrl(), prom.baseUrl(), SettingsService.AuthType.NONE, null, null, "");
        Instant t0 = Instant.now().truncatedTo(java.time.temporal.ChronoUnit.SECONDS).minusSeconds(3600);
        Instant step3Start = t0.plusSeconds(2L * STEP_SEC);
        prom.respond((q, t) -> {
            boolean inTailStep3 = t != null && t > step3Start.getEpochSecond();
            if (q.contains("histogram_quantile")) {
                return Map.of("work", inTailStep3 ? 950.0 : 110.0);
            }
            if (q.startsWith("100 *") || q.startsWith("(100 *") || q.contains("expected_response")) {
                return Map.of("work", 0.0);
            }
            if (q.contains("k6_iterations_total")) {
                return Map.of("work", 15.0);
            }
            if (q.contains("cpu_usage")) {
                return Map.of("host-a", inTailStep3 ? 95.0 : 58.0);
            }
            return Map.of();
        });

        String n = UUID.randomUUID().toString().substring(0, 8);
        ScriptVersion v = scripts.createFromUpload("rep-win-" + n, "", "s.js", new ByteArrayInputStream("""
                import http from 'k6/http';
                export function work() { http.get('http://localhost/w'); }
                export default function () {}
                """.getBytes(StandardCharsets.UTF_8)), "", null);
        LoadForm f = new LoadForm();
        LoadForm.OpForm o = new LoadForm.OpForm();
        o.setName("work");
        o.setExecFn("work");
        o.setRatePerSec(15.0);
        o.setExpectedDurationSec(0.1);
        o.setSlaThresholdMs(500.0);
        o.setSlaPercentile(95);
        o.setMaxErrorPct(1.0);
        f.getOps().add(o);
        LoadForm.CustomCheckForm cc = new LoadForm.CustomCheckForm();
        cc.setName("CPU SUT");
        cc.setPromql("avg(cpu_usage)");
        cc.setThreshold(80.0);
        cc.setUnit("%");
        cc.setAgg("AVG");
        f.getStop().setCustomChecks(new ArrayList<>(List.of(cc)));
        load.save(v.getScriptId(), f);
        Script s = scripts.get(v.getScriptId());
        charts.save(s.getId(), null, "CPU график", List.of(new ChartTemplateStore.Query("avg(cpu_usage)", "CPU")),
                "%", true, Map.of(), "it");

        Generator g = new Generator();
        g.setName("rep-win-gen-" + n);
        g.setHost("127.0.0.1");
        g.setInstallDir("/opt/k6-agent");
        g.setServerUrl("ws://127.0.0.1:1/agent/ws");
        g.setStatus(Generator.Status.INSTALLING);
        g = generators.save(g);

        Run run = runService.create(new RunService.CreateRequest(s.getId(), List.of(new RunService.GeneratorSel(g.getId(), 1)),
                Run.FailurePolicy.CONTINUE, 60));
        runService.update(run.getId(), r -> {
            r.setStatus(RunStatus.FINISHED);
            r.setStartedAt(t0);
            r.setPlannedStartAt(t0);
            r.setFinishedAt(t0.plusSeconds(3L * STEP_SEC));
        });
        for (int i = 1; i <= 3; i++) {
            Instant ramp = t0.plusSeconds((long) (i - 1) * STEP_SEC);
            jdbc.update("insert into run_step (run_id, step_no, label, level_pct, ramp_start_at, hold_start_at, hold_end_at) values (?,?,?,?,?,?,?)",
                    run.getId(), i, "ступень " + i, 100.0 * i, java.sql.Timestamp.from(ramp),
                    java.sql.Timestamp.from(ramp.plusSeconds(20)), java.sql.Timestamp.from(ramp.plusSeconds(STEP_SEC)));
        }

        long id = run.getId();
        var fullData = results.compute(id);
        assertThat(fullData.steps()).hasSize(3);
        assertThat(fullData.steps().get(2).status()).isEqualTo("FAILED");

        // 1) Обрезаем хвост на 1 ступень (toOffset = -150s): в окне остаются только ступени 1 и 2 (обе SUCCESS)
        String offQs = "?fromOffset=0&toOffset=" + (-STEP_SEC);
        MvcResult apiRes = mvc.perform(get("/api/v1/runs/" + id + "/results" + offQs)).andReturn();
        assertThat(apiRes.getResponse().getStatus()).isEqualTo(200);
        String apiJson = apiRes.getResponse().getContentAsString(StandardCharsets.UTF_8);
        assertThat(apiJson).contains("\"shifted\":true").contains("\"allPassed\":true");

        for (String url : List.of(
                "/runs/" + id + "/report.html" + offQs,
                "/runs/" + id + "/report.pdf" + offQs,
                "/runs/" + id + "/report.docx" + offQs,
                "/runs/" + id + "/report.md" + offQs,
                "/api/v1/runs/" + id + "/report.md" + offQs)) {
            MvcResult r = mvc.perform(get(url)).andReturn();
            assertThat(r.getResponse().getStatus()).as(url).isEqualTo(200);
            assertThat(r.getResponse().getContentAsByteArray()).as(url).isNotEmpty();
        }

        String trimmedHtml = mvc.perform(get("/runs/" + id + "/report.html" + offQs))
                .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
        assertThat(trimmedHtml)
                .contains("Окно отчёта:")
                .contains("Ступень 1")
                .contains("Ступень 2")
                .doesNotContain("Ступень 3");

        String trimmedMd = mvc.perform(get("/api/v1/runs/" + id + "/report.md" + offQs))
                .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
        assertThat(trimmedMd)
                .contains("| Окно отчёта |")
                .contains("Ступень 2")
                .doesNotContain("Ступень 3");

        // 2) Расширение окна наружу (-120с до старта и +120с после финиша для фона/остывания на графиках)
        MvcResult expandedHtml = mvc.perform(get("/runs/" + id + "/report.html?time=abs&fromOffset=-120&toOffset=120")).andReturn();
        assertThat(expandedHtml.getResponse().getStatus()).isEqualTo(200);
        assertThat(expandedHtml.getResponse().getContentAsString(StandardCharsets.UTF_8))
                .contains("Окно отчёта:")
                .contains("Ступень 3");

        // 3) Сохранение сдвига в reportConfig прогона и проверка, что канонический run_result в БД остался нетронутым (3 ступени)
        mvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post("/api/v1/runs/" + id + "/report-config")
                        .with(org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf())
                        .contentType(org.springframework.http.MediaType.APPLICATION_JSON)
                        .content("{\"startOffsetSec\": 150, \"endOffsetSec\": -150}"))
                .andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers.status().isOk());

        // Без query-параметров отчёт берёт сохранённый в reportConfig сдвиг (только Ступень 2)
        String savedWinMd = mvc.perform(get("/runs/" + id + "/report.md"))
                .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
        assertThat(savedWinMd)
                .contains("| Окно отчёта |")
                .contains("Ступень 2")
                .doesNotContain("Ступень 1")
                .doesNotContain("Ступень 3");

        // Явный ?fromOffset=0&toOffset=0 временно перекрывает сохранённый сдвиг и показывает весь прогон
        String fullOverrideMd = mvc.perform(get("/runs/" + id + "/report.md?fromOffset=0&toOffset=0"))
                .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
        assertThat(fullOverrideMd)
                .contains("Ступень 1")
                .contains("Ступень 2")
                .contains("Ступень 3");

        // Канонический run_result в PostgreSQL по-прежнему хранит все 3 ступени
        assertThat(results.getOrCompute(id).steps()).hasSize(3);
    }

    @Test
    void runningTestExportsAllReportFormatsWithFixedWindowWithoutPollutingRunResultTable() throws Exception {
        settings.savePrometheus(prom.rwUrl(), prom.baseUrl(), SettingsService.AuthType.NONE, null, null, "");
        Instant t0 = Instant.now().minusSeconds(600);
        prom.respond((q, t) -> {
            if (q.contains("histogram_quantile")) {
                return Map.of("work", 95.0);
            }
            if (q.contains("k6_iterations_total")) {
                return Map.of("work", 15.0);
            }
            return Map.of();
        });

        String n = UUID.randomUUID().toString().substring(0, 8);
        ScriptVersion v = scripts.createFromUpload("live-rep-" + n, "", "s.js", new ByteArrayInputStream("""
                import http from 'k6/http';
                export function work() { http.get('http://localhost/live'); }
                export default function () {}
                """.getBytes(StandardCharsets.UTF_8)), "", null);
        LoadForm f = new LoadForm();
        LoadForm.OpForm o = new LoadForm.OpForm();
        o.setName("work");
        o.setExecFn("work");
        o.setRatePerSec(15.0);
        o.setExpectedDurationSec(0.1);
        o.setSlaThresholdMs(300.0);
        o.setSlaPercentile(95);
        o.setMaxErrorPct(1.0);
        f.getOps().add(o);
        load.save(v.getScriptId(), f);

        Generator g = new Generator();
        g.setName("live-gen-" + n);
        g.setHost("127.0.0.1");
        g.setInstallDir("/opt/k6-agent");
        g.setServerUrl("ws://127.0.0.1:1/agent/ws");
        g.setStatus(Generator.Status.INSTALLING);
        g = generators.save(g);

        Run run = runService.create(new RunService.CreateRequest(
                v.getScriptId(), List.of(new RunService.GeneratorSel(g.getId(), 1)), Run.FailurePolicy.CONTINUE, 60));
        runService.update(run.getId(), r -> {
            r.setStatus(RunStatus.RUNNING);
            r.setStartedAt(t0);
            r.setPlannedStartAt(t0);
            r.setFinishedAt(null);
        });
        // Ступень 1 уже пройдена, Ступень 2 ещё выполняется
        jdbc.update("insert into run_step (run_id, step_no, label, level_pct, ramp_start_at, hold_start_at, hold_end_at) values (?,?,?,?,?,?,?)",
                run.getId(), 1, "Ступень 1", 100.0,
                java.sql.Timestamp.from(t0),
                java.sql.Timestamp.from(t0.plusSeconds(30)),
                java.sql.Timestamp.from(t0.plusSeconds(240)));
        jdbc.update("insert into run_step (run_id, step_no, label, level_pct, ramp_start_at, hold_start_at, hold_end_at) values (?,?,?,?,?,?,?)",
                run.getId(), 2, "Ступень 2", 125.0,
                java.sql.Timestamp.from(t0.plusSeconds(240)),
                java.sql.Timestamp.from(t0.plusSeconds(270)),
                java.sql.Timestamp.from(t0.plusSeconds(900)));

        long id = run.getId();

        // 1. Все форматы отчёта (HTML, PDF, DOCX, Markdown) выгружаются прямо во время RUNNING без ожидания финиша
        String liveHtml = mvc.perform(get("/runs/" + id + "/report.html"))
                .andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers.status().isOk())
                .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
        assertThat(liveHtml).contains("Предварительный отчёт").contains("выполняется (срез на").contains("Ступень 1");

        byte[] livePdf = mvc.perform(get("/runs/" + id + "/report.pdf"))
                .andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers.status().isOk())
                .andReturn().getResponse().getContentAsByteArray();
        assertThat(new String(livePdf, 0, 5, StandardCharsets.US_ASCII)).isEqualTo("%PDF-");

        byte[] liveDocx = mvc.perform(get("/runs/" + id + "/report.docx"))
                .andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers.status().isOk())
                .andReturn().getResponse().getContentAsByteArray();
        assertThat(liveDocx[0]).isEqualTo((byte) 'P');
        assertThat(liveDocx[1]).isEqualTo((byte) 'K');

        // 2. Выгрузка конкретного исторического окна (startIso..endIso) на идущем тесте изолирует Ступень 1 без дрейфа конца
        String winStartIso = t0.plusSeconds(20).toString();
        String winEndIso = t0.plusSeconds(240).toString();
        String liveWindowMd = mvc.perform(get("/api/v1/runs/" + id + "/report.md")
                        .param("inline", "true")
                        .param("startIso", winStartIso)
                        .param("endIso", winEndIso))
                .andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers.status().isOk())
                .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
        assertThat(liveWindowMd)
                .contains("Предварительный отчёт")
                .contains("Выполняется (срез на")
                .contains("Ступень 1")
                .doesNotContain("Ступень 2");

        // 3. Экспорт на идущем тесте НЕ записывает преждевременную замороженную строку в run_result
        assertThat(results.load(id)).isEmpty();

        // 4. Параметр Мастера выгрузки ?overrideExcluded=true временно перекрывает сохранённый список скрытых графиков
        //    без перезаписи БД, а новые пресеты (last_3h / last_12h / last_24h) и title/sections отрабатывают штатно
        mvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post("/api/v1/runs/" + id + "/report-config")
                        .with(org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf())
                        .contentType(org.springframework.http.MediaType.APPLICATION_JSON)
                        .content("{\"excludedCharts\": [\"Интенсивность: факт и план\"]}"))
                .andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers.status().isOk());
        String htmlWithSavedExclusion = mvc.perform(get("/runs/" + id + "/report.html"))
                .andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers.status().isOk())
                .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
        assertThat(htmlWithSavedExclusion).doesNotContain("Интенсивность: факт и план");

        String htmlOverriddenInStudio = mvc.perform(get("/runs/" + id + "/report.html")
                        .param("overrideExcluded", "true")
                        .param("preset", "last_3h")
                        .param("title", "Срез из Мастера выгрузки"))
                .andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers.status().isOk())
                .andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
        assertThat(htmlOverriddenInStudio)
                .contains("Срез из Мастера выгрузки")
                .contains("Интенсивность: факт и план");
    }
}
