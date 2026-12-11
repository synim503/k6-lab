package ru.k6lab.server;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.MediaType;
import org.springframework.security.test.context.support.WithMockUser;
import org.springframework.test.web.servlet.MockMvc;
import ru.k6lab.server.metrics.PrometheusSources;
import ru.k6lab.server.schedule.ScheduleGuardService;
import ru.k6lab.server.schedule.ScheduleGuardStore;
import ru.k6lab.server.settings.SettingsService;
import ru.k6lab.server.ssh.SshCredential;
import ru.k6lab.server.ssh.SshCredentialService;

import java.time.Instant;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/** Несколько источников Prometheus: CRUD в настройках, выбор источника в PromQL-проверке и автопроверках расписания. */
@WithMockUser(roles = "ADMIN")
class PrometheusSourcesIT extends AbstractIT {

    @Autowired
    MockMvc mvc;
    @Autowired
    SettingsService settings;
    @Autowired
    PrometheusSources sources;
    @Autowired
    ScheduleGuardService guards;
    @Autowired
    ScheduleGuardStore guardStore;
    @Autowired
    SshCredentialService sshCredentials;

    private final ObjectMapper json = new ObjectMapper();
    private FakePrometheus main;
    private FakePrometheus sut;

    @BeforeEach
    void setUp() throws Exception {
        main = new FakePrometheus();
        sut = new FakePrometheus();
        settings.savePrometheus(main.rwUrl(), main.baseUrl(), SettingsService.AuthType.NONE, "", "", "");
        main.respond((q, t) -> Map.of("main", 10.0));
        sut.respond((q, t) -> Map.of("sut", 95.0));
    }

    @AfterEach
    void tearDown() {
        guardStore.list().forEach(g -> guardStore.delete(g.id()));
        sources.list().forEach(s -> sources.delete(s.id()));
        main.close();
        sut.close();
    }

    @Test
    void sourceIsSelectableEverywhereAndDeletedSourceNeverFallsBackToMain() throws Exception {
        // 1. Добавление источника через API настроек (секрет не возвращается)
        String body = mvc.perform(post("/api/v1/settings/prometheus-sources").with(csrf())
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(json.writeValueAsString(Map.of("name", "SUT", "queryUrl", sut.baseUrl(), "authType", "NONE"))))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        JsonNode saved = json.readTree(body).path("source");
        long sid = saved.path("id").asLong();
        assertThat(sid).isPositive();
        assertThat(saved.has("secret")).isFalse();

        // Дубликат имени и зарезервированное имя «Основной» отклоняются
        assertThatThrownBy(() -> sources.save(null, "sut", sut.baseUrl(), SettingsService.AuthType.NONE, null, null, "t"))
                .hasMessageContaining("уже есть");
        assertThatThrownBy(() -> sources.save(null, "Основной", sut.baseUrl(), SettingsService.AuthType.NONE, null, null, "t"))
                .hasMessageContaining("зарезервировано");

        // 2. Список для выпадающих меню: основной + SUT
        String opts = mvc.perform(get("/api/v1/prometheus/sources")).andExpect(status().isOk()).andReturn().getResponse().getContentAsString();
        JsonNode items = json.readTree(opts).path("items");
        assertThat(items).hasSize(2);
        assertThat(items.get(0).path("main").asBoolean()).isTrue();
        assertThat(items.get(1).path("name").asText()).isEqualTo("SUT");

        // 3. Проверка PromQL идёт в выбранный источник
        String test = mvc.perform(post("/api/v1/prometheus/test-query").with(csrf())
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(json.writeValueAsString(Map.of("promql", "cpu_pct", "sourceId", sid))))
                .andExpect(status().isOk()).andReturn().getResponse().getContentAsString();
        JsonNode tr = json.readTree(test);
        assertThat(tr.path("ok").asBoolean()).isTrue();
        assertThat(tr.path("samples").get(0).path("value").asDouble()).isEqualTo(95.0);
        assertThat(sut.queries).anyMatch(q -> q.contains("cpu_pct"));

        // 4. Автопроверка расписания с источником SUT берёт значение из него, а не из основного
        SshCredential c = sshCredentials.save(new SshCredentialService.Form(null, "src-cred-" + UUID.randomUUID().toString().substring(0, 6),
                "ops", SshCredential.AuthType.PASSWORD, "Pass12345", null, null, null, null, null, false, false));
        long gid = guards.create(new ScheduleGuardStore.GuardInput("CPU SUT", true, "cpu_pct", ScheduleGuardStore.Cmp.GT, 80, "%",
                ScheduleGuardStore.RunWhen.BOTH, "10.0.0.5", 22, c.getId(), false, "echo ok", 60, 0, false, sid), "it");
        var g = guardStore.find(gid).orElseThrow();
        assertThat(g.promSourceId()).isEqualTo(sid);
        var eval = guards.evaluateMetric(g, Instant.now());
        assertThat(eval.error()).isNull();
        assertThat(eval.value()).isEqualTo(95.0);
        assertThat(eval.triggered()).isTrue();

        // 5. Удалённый источник не подменяется основным: правило показывает понятную ошибку
        sources.delete(sid);
        var afterDelete = guards.evaluateMetric(guardStore.find(gid).orElseThrow(), Instant.now());
        assertThat(afterDelete.value()).isNull();
        assertThat(afterDelete.error()).contains("не найден");
        assertThat(main.queries).noneMatch(q -> q.contains("cpu_pct"));
    }
}
