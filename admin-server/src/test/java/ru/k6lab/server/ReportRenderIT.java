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
}
