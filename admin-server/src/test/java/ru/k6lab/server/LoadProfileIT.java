package ru.k6lab.server;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.security.test.context.support.WithMockUser;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import ru.k6lab.server.load.LoadForm;
import ru.k6lab.server.load.LoadProfileStore;
import ru.k6lab.server.load.LoadService;
import ru.k6lab.server.script.Script;
import ru.k6lab.server.script.ScriptService;
import ru.k6lab.server.script.ScriptVersion;

import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.hamcrest.Matchers.containsString;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.redirectedUrl;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/** Профили нагрузки: сохранение текущей формы с переменными, обновление по имени, открытие без изменения нагрузки скрипта, удаление. */
@WithMockUser(roles = "ADMIN")
class LoadProfileIT extends AbstractIT {

    @Autowired
    ScriptService scripts;
    @Autowired
    LoadService load;
    @Autowired
    LoadProfileStore profiles;
    @Autowired
    ru.k6lab.server.load.RunPlanner planner;
    @Autowired
    ru.k6lab.server.run.RunRepository runRepo;
    @Autowired
    ru.k6lab.server.run.RunService runService;
    @Autowired
    ru.k6lab.server.generator.GeneratorRepository generators;
    @Autowired
    ru.k6lab.server.result.StepResultService stepResults;
    @Autowired
    MockMvc mvc;

    private static final String SCRIPT = """
            import http from 'k6/http';
            export function work() { http.get('http://localhost/a'); }
            export function other() { http.get('http://localhost/b'); }
            export default function () {}
            """;

    private Script script() throws Exception {
        String n = UUID.randomUUID().toString().substring(0, 8);
        ScriptVersion v = scripts.createFromUpload("prof-" + n, "", "s.js", new ByteArrayInputStream(SCRIPT.getBytes(StandardCharsets.UTF_8)), "", null);
        LoadForm f = new LoadForm();
        LoadForm.OpForm o = new LoadForm.OpForm();
        o.setName("work");
        o.setExecFn("work");
        o.setRatePerSec(10.0);
        o.setExpectedDurationSec(0.1);
        f.getOps().add(o);
        f.setEnvText("BASE=saved");
        load.save(v.getScriptId(), f);
        return scripts.get(v.getScriptId());
    }

    private MockHttpServletRequestBuilder saveProfile(Script s, String name, int rate, String env) {
        return saveProfileJson(s, name, "{\"rate\":" + rate + ",\"timeUnit\":\"1s\",\"duration\":\"3m\",\"preAllocatedVUs\":2,\"maxVUs\":10}", env);
    }

    private MockHttpServletRequestBuilder saveProfileJson(Script s, String name, String scenarioJson, String env) {
        return post("/scripts/" + s.getId() + "/load/profile").with(csrf()).param("profileName", name)
                .param("ops[0].execFn", "work").param("ops[0].name", "work").param("ops[0].enabled", "true").param("ops[0].executor", "constant-arrival-rate")
                .param("ops[0].scenarioJson", scenarioJson)
                .param("ops[0].slaPercentile", "95").param("ops[0].slaThresholdMs", "800").param("ops[0].maxErrorPct", "1")
                .param("ops[0].expectedDurationSec", "0.3").param("holdMinutes", "1").param("levelPct", "100").param("envText", env);
    }

    @Test
    void profileKeepsTheWholeFormWithVariablesAndIsOpenedWithoutChangingTheScriptsLoad() throws Exception {
        Script s = script();
        mvc.perform(saveProfile(s, "Пик", 40, "BASE=peak\nREGION=eu")).andExpect(status().isOk())
                .andExpect(content().string(containsString("Профиль «Пик» сохранён")));
        var list = profiles.list(s.getId());
        assertThat(list).hasSize(1);
        assertThat(list.get(0).data()).contains("\"rate\" : 40").contains("\"BASE\" : \"peak\"").contains("\"REGION\" : \"eu\"");

        // та же форма с тем же названием обновляет профиль, а не создаёт второй
        mvc.perform(saveProfile(s, "Пик", 60, "BASE=peak2")).andExpect(status().isOk()).andExpect(content().string(containsString("обновлён")));
        assertThat(profiles.list(s.getId())).hasSize(1);
        mvc.perform(saveProfile(s, "Ночь", 5, "BASE=night")).andExpect(status().isOk());
        assertThat(profiles.list(s.getId())).extracting(LoadProfileStore.Profile::name).containsExactlyInAnyOrder("Пик", "Ночь");

        // открытие подставляет профиль в форму (и добавляет функции скрипта, которых в нём нет), но нагрузка скрипта остаётся прежней
        long peak = profiles.list(s.getId()).stream().filter(p -> p.name().equals("Пик")).findFirst().orElseThrow().id();
        mvc.perform(get("/scripts/" + s.getId() + "/load").param("profile", String.valueOf(peak))).andExpect(status().isOk())
                .andExpect(content().string(containsString("Открыт профиль «Пик»"))).andExpect(content().string(containsString("BASE=peak2")))
                .andExpect(content().string(containsString("data-from-profile")));
        assertThat(load.toForm(s.getId()).getEnvText()).contains("BASE=saved");
        assertThat(load.activeOperations(s.getId()).get(0).getRatePerSec()).isEqualTo(10.0);
    }

    @Test
    void openingAProfileWorksFromThePageShownAfterSavingOne() throws Exception {
        Script s = script();
        // после сохранения страница показывается по адресу POST: список профилей должен вести на форму нагрузки, а не на /load/profile
        mvc.perform(saveProfile(s, "Пик", 40, "A=1")).andExpect(status().isOk())
                .andExpect(content().string(containsString("data-open-url=\"/scripts/" + s.getId() + "/load\"")));
        long id = profiles.list(s.getId()).get(0).id();
        // старая ссылка вида /load/profile?profile=N больше не даёт 405
        mvc.perform(get("/scripts/" + s.getId() + "/load/profile").param("profile", String.valueOf(id)))
                .andExpect(status().is3xxRedirection()).andExpect(redirectedUrl("/scripts/" + s.getId() + "/load?profile=" + id));
    }

    @Test
    void invalidProfileIsRejectedAndOneCanBeDeleted() throws Exception {
        Script s = script();
        mvc.perform(saveProfile(s, "  ", 40, "A=1")).andExpect(status().isOk()).andExpect(content().string(containsString("Название профиля")));
        mvc.perform(saveProfileJson(s, "Плохой", "{не json", "A=1")).andExpect(status().isOk())
                .andExpect(content().string(containsString("некорректный JSON")));
        assertThat(profiles.list(s.getId())).isEmpty();

        mvc.perform(saveProfile(s, "Лишний", 40, "A=1")).andExpect(status().isOk());
        long id = profiles.list(s.getId()).get(0).id();
        mvc.perform(post("/scripts/" + s.getId() + "/load/profile/delete").with(csrf()).param("profile", String.valueOf(id)))
                .andExpect(status().is3xxRedirection()).andExpect(redirectedUrl("/scripts/" + s.getId() + "/load"));
        assertThat(profiles.list(s.getId())).isEmpty();
        mvc.perform(get("/scripts/" + s.getId() + "/load").param("profile", String.valueOf(id))).andExpect(status().isOk())
                .andExpect(content().string(containsString("Профиль не найден")));
    }

    @Test
    void profileCanBeDuplicatedAndRenamed() throws Exception {
        Script s = script();
        mvc.perform(saveProfile(s, "Базовый", 30, "ENV=dev")).andExpect(status().isOk());
        long origId = profiles.list(s.getId()).get(0).id();

        mvc.perform(post("/scripts/" + s.getId() + "/load/profile/" + origId + "/duplicate").with(csrf()))
                .andExpect(status().is3xxRedirection());
        assertThat(profiles.list(s.getId())).extracting(LoadProfileStore.Profile::name)
                .containsExactlyInAnyOrder("Базовый", "Базовый (копия)");

        long copyId = profiles.list(s.getId()).stream().filter(p -> p.name().equals("Базовый (копия)")).findFirst().orElseThrow().id();
        mvc.perform(post("/scripts/" + s.getId() + "/load/profile/" + copyId + "/rename").with(csrf()).param("name", "Ночной прогон"))
                .andExpect(status().is3xxRedirection());
        assertThat(profiles.find(s.getId(), copyId)).get().extracting(LoadProfileStore.Profile::name).isEqualTo("Ночной прогон");
    }

    @Test
    void profilesAreIndependentAndManualPushOnlyUpdatesBaseEnvKeysWithoutDeletingExtraVars() throws Exception {
        Script s = script();
        mvc.perform(saveProfile(s, "Стрим-10", 30, "STAND=dev\nBATCH=10\nSTREAMS=5\nEXTRA_ONLY_HERE=keep")).andExpect(status().isOk());
        mvc.perform(saveProfile(s, "Стрим-20", 60, "STAND=dev")).andExpect(status().isOk());
        long pid10 = profiles.list(s.getId()).stream().filter(p -> p.name().equals("Стрим-10")).findFirst().orElseThrow().id();
        long pid20 = profiles.list(s.getId()).stream().filter(p -> p.name().equals("Стрим-20")).findFirst().orElseThrow().id();

        // 1. Сохранение базовой нагрузки НЕ меняет сохранённые профили (привязки к базовому профилю больше нет)
        LoadForm baseForm = load.toForm(s.getId());
        baseForm.setEnvText("STAND=prod\nBASE_ADDED=yes");
        load.save(s.getId(), baseForm);

        var beforePush = load.fromProfile(s.getId(), pid10);
        assertThat(beforePush.env())
                .containsEntry("STAND", "dev")
                .containsEntry("BATCH", "10")
                .containsEntry("STREAMS", "5")
                .containsEntry("EXTRA_ONLY_HERE", "keep")
                .doesNotContainKey("BASE_ADDED");

        // Открытие профиля показывает его собственные переменные и единый переключатель профилей (без дублирующего select#profile-pick) + кастомный попап
        String html = mvc.perform(get("/scripts/" + s.getId() + "/load").param("profile", String.valueOf(pid10)))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        assertThat(html)
                .contains("id=\"ld-primary-save\"")
                .contains("formaction=\"/scripts/" + s.getId() + "/load/profile\"")
                .contains("id=\"ld-prof-switcher-btn\"")
                .contains("id=\"ld-profiles-modal\"")
                .contains("id=\"k6-confirm-modal\"")
                .doesNotContain("id=\"profile-pick\"")
                .contains("STAND=dev")
                .contains("EXTRA_ONLY_HERE=keep");

        // 2. Ручная разовая отправка ТОЛЬКО env из базового профиля:
        //    в более полном профиле «Стрим-10» обновляются только ключи из базы (STAND, BASE_ADDED), а BATCH/STREAMS/EXTRA_ONLY_HERE сохраняются!
        mvc.perform(post("/scripts/" + s.getId() + "/load/apply-base").with(csrf())
                        .param("baseConfigSubmitted", "true")
                        .param("_baseOverrideEnv", "on").param("baseOverrideEnv", "true")
                        .param("_baseOverrideStop", "on")
                        .param("_baseOverrideSla", "on")
                        .param("_baseOverrideWarmup", "on")
                        .param("_baseOverrideData", "on")
                        .param("_baseOverrideGenerators", "on")
                        .param("holdMinutes", "5").param("levelPct", "100")
                        .param("envText", "STAND=prod\nBASE_ADDED=yes"))
                .andExpect(status().is3xxRedirection());

        var afterPush10 = load.fromProfile(s.getId(), pid10);
        assertThat(afterPush10.env())
                .containsEntry("STAND", "prod")
                .containsEntry("BASE_ADDED", "yes")
                .containsEntry("BATCH", "10")
                .containsEntry("STREAMS", "5")
                .containsEntry("EXTRA_ONLY_HERE", "keep");

        var afterPush20 = load.fromProfile(s.getId(), pid20);
        assertThat(afterPush20.env())
                .containsEntry("STAND", "prod")
                .containsEntry("BASE_ADDED", "yes");

        // 3. После отправки профиль остаётся независимым: изменение профиля сохраняется как есть и не перекрывается базой
        mvc.perform(saveProfile(s, "Стрим-10", 35, "STAND=custom\nBATCH=20\nSTREAMS=8\nCUSTOM_FLAG=yes")).andExpect(status().isOk());
        var afterEdit = load.fromProfile(s.getId(), pid10);
        assertThat(afterEdit.env())
                .containsEntry("STAND", "custom")
                .containsEntry("BATCH", "20")
                .containsEntry("STREAMS", "8")
                .containsEntry("CUSTOM_FLAG", "yes");
    }

    @Test
    void profilesCanBeBulkDeleted() throws Exception {
        Script s = script();
        mvc.perform(saveProfile(s, "П1", 10, "A=1")).andExpect(status().isOk());
        mvc.perform(saveProfile(s, "П2", 20, "A=2")).andExpect(status().isOk());
        mvc.perform(saveProfile(s, "П3", 30, "A=3")).andExpect(status().isOk());
        var all = profiles.list(s.getId());
        assertThat(all).hasSize(3);

        long id1 = all.stream().filter(p -> p.name().equals("П1")).findFirst().orElseThrow().id();
        long id2 = all.stream().filter(p -> p.name().equals("П2")).findFirst().orElseThrow().id();
        long id3 = all.stream().filter(p -> p.name().equals("П3")).findFirst().orElseThrow().id();

        mvc.perform(post("/scripts/" + s.getId() + "/load/profiles/bulk-delete").with(csrf())
                        .param("ids", String.valueOf(id1), String.valueOf(id2))
                        .param("currentProfile", String.valueOf(id3)))
                .andExpect(status().is3xxRedirection())
                .andExpect(redirectedUrl("/scripts/" + s.getId() + "/load?profile=" + id3));

        assertThat(profiles.list(s.getId()))
                .extracting(LoadProfileStore.Profile::name)
                .containsExactly("П3");
    }

    @Test
    void scriptDetailPaginatesRunsAndFiltersByStatus() throws Exception {
        Script s = script();
        long verId = scripts.latest(s.getId()).orElseThrow().getId();
        java.util.List<Long> createdIds = new java.util.ArrayList<>();
        for (int i = 1; i <= 12; i++) {
            ru.k6lab.server.run.Run r = new ru.k6lab.server.run.Run();
            r.setScriptId(s.getId());
            r.setScriptVersionId(verId);
            r.setScriptName(s.getName());
            r.setStatus(i % 4 == 0 ? ru.k6lab.core.runstate.RunStatus.FAILED : ru.k6lab.core.runstate.RunStatus.FINISHED);
            r.setQueuedAt(java.time.Instant.now().minusSeconds((13 - i) * 60L));
            r.setRequest(java.util.Map.of("loadProfileName", "Профиль #" + i));
            createdIds.add(runRepo.save(r).getId());
        }
        long oldestId = createdIds.get(0);
        long newestId = createdIds.get(createdIds.size() - 1);

        // Страница 0 (size=10): показаны 10 последних, есть пагинация «Страница 1 из 2»
        String page0 = mvc.perform(get("/scripts/" + s.getId()).param("page", "0").param("size", "10"))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        assertThat(page0)
                .contains("показано 1–10 из 12")
                .contains("Страница 1 из 2")
                .contains("#" + newestId)
                .contains("Профиль #12")
                .doesNotContain("/runs/" + oldestId + "\"");

        // Страница 1 (size=10): показаны 2 старых запуска (включая oldestId), но карточка «Последний запуск» всё ещё показывает newestId
        String page1 = mvc.perform(get("/scripts/" + s.getId()).param("page", "1").param("size", "10"))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        assertThat(page1)
                .contains("показано 11–12 из 12")
                .contains("Страница 2 из 2")
                .contains("#" + oldestId)
                .contains("#" + newestId);

        // Фильтр по статусу FAILED: 3 запуска из 12
        String failedOnly = mvc.perform(get("/scripts/" + s.getId()).param("status", "FAILED").param("size", "10"))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        assertThat(failedOnly)
                .contains("показано 1–3 из 3")
                .contains("Профиль #12");
    }

    @Test
    void disabledOperationInHtmlFormIsNotSavedInBaseOrProfile() throws Exception {
        Script s = script();
        String sc = "{\"rate\":10,\"timeUnit\":\"1s\",\"duration\":\"3m\",\"preAllocatedVUs\":2,\"maxVUs\":10}";

        // 0. Проверяем реальный HTML формы /load — должны быть hidden-маркеры _ops[i].enabled
        String loadHtml = mvc.perform(get("/scripts/" + s.getId() + "/load"))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        assertThat(loadHtml)
                .contains("name=\"_ops[0].enabled\"")
                .contains("name=\"ops[0].enabled\"")
                .contains("name=\"_ops[1].enabled\"")
                .contains("name=\"ops[1].enabled\"");

        // 1. Выключаем ops[1], оставляем ops[0] (база)
        mvc.perform(post("/scripts/" + s.getId() + "/load").with(csrf())
                        .param("_ops[0].enabled", "on").param("ops[0].enabled", "true")
                        .param("ops[0].execFn", "work").param("ops[0].name", "work")
                        .param("ops[0].executor", "constant-arrival-rate").param("ops[0].scenarioJson", sc)
                        .param("ops[0].slaPercentile", "95").param("ops[0].slaThresholdMs", "800").param("ops[0].maxErrorPct", "1")
                        .param("_ops[1].enabled", "on")
                        .param("ops[1].execFn", "other").param("ops[1].name", "other")
                        .param("ops[1].executor", "constant-arrival-rate").param("ops[1].scenarioJson", sc)
                        .param("ops[1].slaPercentile", "95").param("ops[1].slaThresholdMs", "800").param("ops[1].maxErrorPct", "1"))
                .andExpect(status().is3xxRedirection());

        assertThat(load.activeOperations(s.getId()))
                .extracting(ru.k6lab.server.load.LoadOperation::getName)
                .containsExactly("work");
        var basePlan1 = planner.plan(s.getId(), 1);
        assertThat(basePlan1.config().path("scenarios").has("work")).isTrue();
        assertThat(basePlan1.config().path("scenarios").has("other")).isFalse();

        // 2. Выключаем ops[0], оставляем ops[1] (база)
        mvc.perform(post("/scripts/" + s.getId() + "/load").with(csrf())
                        .param("_ops[0].enabled", "on")
                        .param("ops[0].execFn", "work").param("ops[0].name", "work")
                        .param("ops[0].executor", "constant-arrival-rate").param("ops[0].scenarioJson", sc)
                        .param("ops[0].slaPercentile", "95").param("ops[0].slaThresholdMs", "800").param("ops[0].maxErrorPct", "1")
                        .param("_ops[1].enabled", "on").param("ops[1].enabled", "true")
                        .param("ops[1].execFn", "other").param("ops[1].name", "other")
                        .param("ops[1].executor", "constant-arrival-rate").param("ops[1].scenarioJson", sc)
                        .param("ops[1].slaPercentile", "95").param("ops[1].slaThresholdMs", "800").param("ops[1].maxErrorPct", "1"))
                .andExpect(status().is3xxRedirection());

        assertThat(load.activeOperations(s.getId()))
                .extracting(ru.k6lab.server.load.LoadOperation::getName)
                .containsExactly("other");
        var basePlan2 = planner.plan(s.getId(), 1);
        assertThat(basePlan2.config().path("scenarios").has("other")).isTrue();
        assertThat(basePlan2.config().path("scenarios").has("work")).isFalse();

        // 3. Сохраняем профиль с выключенным ops[0] (work) и включённым ops[1] (other)
        mvc.perform(post("/scripts/" + s.getId() + "/load/profile").with(csrf())
                        .param("profileName", "ТолькоOther")
                        .param("_ops[0].enabled", "on")
                        .param("ops[0].execFn", "work").param("ops[0].name", "work")
                        .param("ops[0].executor", "constant-arrival-rate").param("ops[0].scenarioJson", sc)
                        .param("ops[0].slaPercentile", "95").param("ops[0].slaThresholdMs", "800").param("ops[0].maxErrorPct", "1")
                        .param("_ops[1].enabled", "on").param("ops[1].enabled", "true")
                        .param("ops[1].execFn", "other").param("ops[1].name", "other")
                        .param("ops[1].executor", "constant-arrival-rate").param("ops[1].scenarioJson", sc)
                        .param("ops[1].slaPercentile", "95").param("ops[1].slaThresholdMs", "800").param("ops[1].maxErrorPct", "1"))
                .andExpect(status().isOk());

        long pid = profiles.list(s.getId()).get(0).id();
        var built = load.fromProfile(s.getId(), pid);
        assertThat(built.ops())
                .extracting(ru.k6lab.server.load.LoadOperation::getName)
                .containsExactly("other");
        var profPlan = planner.plan(s.getId(), 1, built);
        assertThat(profPlan.config().path("scenarios").has("other")).isTrue();
        assertThat(profPlan.config().path("scenarios").has("work")).isFalse();

        // 4. После syncBaseToAllProfiles (применение базы ко всем профилям) выключенный work НЕ должен включиться!
        load.syncBaseToAllProfiles(s.getId(), "admin");
        var builtAfterSync = load.fromProfile(s.getId(), pid);
        assertThat(builtAfterSync.ops())
                .extracting(ru.k6lab.server.load.LoadOperation::getName)
                .containsExactly("other");

        // 5. На странице открытого профиля кнопка «Запустить профиль» в шапке ведёт именно на этот профиль (?profile=pid),
        // чтобы пользователь не запустил случайно базовую нагрузку с ещё включёнными операциями
        String profLoadHtml = mvc.perform(get("/scripts/" + s.getId() + "/load").param("profile", String.valueOf(pid)))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        assertThat(profLoadHtml)
                .contains("/scripts/" + s.getId() + "/run?profile=" + pid)
                .contains("Запустить профиль");

        // 6. Снятие галочки stepSla у кастомной метрики Prometheus сохраняет false (благодаря скрытому маркеру _stop.customChecks[0].stepSla)
        mvc.perform(post("/scripts/" + s.getId() + "/load").with(csrf())
                        .param("_ops[0].enabled", "on").param("ops[0].enabled", "true")
                        .param("ops[0].execFn", "work").param("ops[0].name", "work")
                        .param("ops[0].executor", "constant-arrival-rate").param("ops[0].scenarioJson", sc)
                        .param("ops[0].slaPercentile", "95").param("ops[0].slaThresholdMs", "800").param("ops[0].maxErrorPct", "1")
                        .param("stop.customChecks[0].name", "CPU")
                        .param("stop.customChecks[0].promql", "up")
                        .param("stop.customChecks[0].cmp", "LTE")
                        .param("stop.customChecks[0].threshold", "80")
                        .param("stop.customChecks[0].unit", "%")
                        .param("_stop.customChecks[0].stepSla", "on")
                        .param("stop.customChecks[0].autoStop", "true"))
                .andExpect(status().is3xxRedirection());

        var checks = ru.k6lab.server.load.LoadCriteria.customChecks(scripts.get(s.getId()).getStopCriteria());
        assertThat(checks).hasSize(1);
        assertThat(checks.get(0).stepSla()).isFalse();
        assertThat(checks.get(0).autoStop()).isTrue();
    }

    @Test
    void savingProfileOverRealTomcatWithManyFormFieldsNeverReturns413() throws Exception {
        Script s = script();
        var cookies = new java.net.CookieManager();
        var client = java.net.http.HttpClient.newBuilder()
                .cookieHandler(cookies)
                .followRedirects(java.net.http.HttpClient.Redirect.NEVER)
                .build();
        String base = "http://127.0.0.1:" + httpPort;

        // 1. Логинимся через classic-форму, чтобы получить реальную сессию и CSRF
        var loginPage = client.send(java.net.http.HttpRequest.newBuilder(java.net.URI.create(base + "/login?classic")).GET().build(),
                java.net.http.HttpResponse.BodyHandlers.ofString());
        String csrf = extractCsrf(loginPage.body());
        String loginBody = "username=admin&password=" + java.net.URLEncoder.encode(ADMIN_PASSWORD, StandardCharsets.UTF_8)
                + "&_csrf=" + java.net.URLEncoder.encode(csrf, StandardCharsets.UTF_8);
        var loginRes = client.send(java.net.http.HttpRequest.newBuilder(java.net.URI.create(base + "/login"))
                .header("Content-Type", "application/x-www-form-urlencoded")
                .POST(java.net.http.HttpRequest.BodyPublishers.ofString(loginBody)).build(),
                java.net.http.HttpResponse.BodyHandlers.ofString());
        assertThat(loginRes.statusCode()).isEqualTo(302);

        var loadPage = client.send(java.net.http.HttpRequest.newBuilder(java.net.URI.create(base + "/scripts/" + s.getId() + "/load")).GET().build(),
                java.net.http.HttpResponse.BodyHandlers.ofString());
        assertThat(loadPage.statusCode()).isEqualTo(200);
        String pageCsrf = extractMetaCsrf(loadPage.body());

        // 25+ полей формы (выше дефолтного лимита Tomcat maxPartCount=10)
        java.util.List<java.util.Map.Entry<String, String>> fields = new java.util.ArrayList<>();
        fields.add(java.util.Map.entry("_csrf", pageCsrf));
        fields.add(java.util.Map.entry("profileName", "TomcatUrlEncoded"));
        fields.add(java.util.Map.entry("generatorCount", "2"));
        fields.add(java.util.Map.entry("envText", "A=1\nB=2"));
        fields.add(java.util.Map.entry("stop.consecutive", "4"));
        fields.add(java.util.Map.entry("stop.windowSec", "60"));
        fields.add(java.util.Map.entry("stop.minRatePct", "90"));
        fields.add(java.util.Map.entry("stop.maxDroppedPct", "1"));
        fields.add(java.util.Map.entry("stop.slaMultiplier", "1.5"));
        String sc = "{\"rate\":25,\"timeUnit\":\"1s\",\"duration\":\"3m\",\"preAllocatedVUs\":2,\"maxVUs\":10}";
        for (int i = 0; i < 2; i++) {
            String fn = i == 0 ? "work" : "other";
            fields.add(java.util.Map.entry("_ops[" + i + "].enabled", "on"));
            fields.add(java.util.Map.entry("ops[" + i + "].enabled", "true"));
            fields.add(java.util.Map.entry("ops[" + i + "].execFn", fn));
            fields.add(java.util.Map.entry("ops[" + i + "].name", fn));
            fields.add(java.util.Map.entry("ops[" + i + "].executor", "constant-arrival-rate"));
            fields.add(java.util.Map.entry("ops[" + i + "].scenarioJson", sc));
            fields.add(java.util.Map.entry("ops[" + i + "].slaPercentile", "95"));
            fields.add(java.util.Map.entry("ops[" + i + "].slaThresholdMs", "800"));
            fields.add(java.util.Map.entry("ops[" + i + "].maxErrorPct", "1"));
        }

        // 2. Отправка как application/x-www-form-urlencoded (как теперь делает app.js)
        StringBuilder urlEncoded = new StringBuilder();
        for (var e : fields) {
            if (!urlEncoded.isEmpty()) urlEncoded.append('&');
            urlEncoded.append(java.net.URLEncoder.encode(e.getKey(), StandardCharsets.UTF_8))
                    .append('=').append(java.net.URLEncoder.encode(e.getValue(), StandardCharsets.UTF_8));
        }
        var res1 = client.send(java.net.http.HttpRequest.newBuilder(java.net.URI.create(base + "/scripts/" + s.getId() + "/load/profile"))
                .header("Content-Type", "application/x-www-form-urlencoded;charset=UTF-8")
                .header("X-Requested-With", "XMLHttpRequest")
                .POST(java.net.http.HttpRequest.BodyPublishers.ofString(urlEncoded.toString())).build(),
                java.net.http.HttpResponse.BodyHandlers.ofString());
        assertThat(res1.statusCode()).isEqualTo(200);
        assertThat(res1.body()).contains("Профиль «TomcatUrlEncoded» сохранён");

        // 3. Отправка тех же 27 полей как multipart/form-data (проверка, что лимит maxPartCount Tomcat поднят и 413 не возникает)
        String boundary = "----K6LabTestBoundary12345";
        StringBuilder mp = new StringBuilder();
        for (var e : fields) {
            String val = "profileName".equals(e.getKey()) ? "TomcatMultipart" : e.getValue();
            mp.append("--").append(boundary).append("\r\n")
                    .append("Content-Disposition: form-data; name=\"").append(e.getKey()).append("\"\r\n\r\n")
                    .append(val).append("\r\n");
        }
        mp.append("--").append(boundary).append("--\r\n");
        var res2 = client.send(java.net.http.HttpRequest.newBuilder(java.net.URI.create(base + "/scripts/" + s.getId() + "/load/profile"))
                .header("Content-Type", "multipart/form-data; boundary=" + boundary)
                .header("X-Requested-With", "XMLHttpRequest")
                .POST(java.net.http.HttpRequest.BodyPublishers.ofString(mp.toString())).build(),
                java.net.http.HttpResponse.BodyHandlers.ofString());
        assertThat(res2.statusCode()).isEqualTo(200);
        assertThat(res2.body()).contains("Профиль «TomcatMultipart» сохранён");
        assertThat(profiles.list(s.getId())).extracting(LoadProfileStore.Profile::name)
                .contains("TomcatUrlEncoded", "TomcatMultipart");
    }

    @Test
    @org.springframework.security.test.context.support.WithMockUser(roles = "ADMIN")
    void applyBaseSupportsTargetedProfilesAndMergeVsReplaceModes() throws Exception {
        Script s = script();
        String sc = "{\"rate\":10,\"timeUnit\":\"1s\",\"duration\":\"2m\",\"preAllocatedVUs\":2,\"maxVUs\":10}";

        // Создаём 2 профиля с уникальными env и собственными правилами PromQL
        LoadForm pf1 = new LoadForm();
        LoadForm.OpForm o1 = new LoadForm.OpForm();
        o1.setName("work");
        o1.setExecFn("work");
        o1.setEnabled(true);
        o1.setExecutor("constant-arrival-rate");
        o1.setScenarioJson(sc);
        o1.setSlaPercentile(95);
        o1.setSlaThresholdMs(900.0);
        o1.setMaxErrorPct(2.0);
        pf1.getOps().add(o1);
        pf1.setEnvText("SHARED_KEY=old1\nONLY_P1=keep_me");
        LoadForm.CustomCheckForm c1 = new LoadForm.CustomCheckForm();
        c1.setName("CPU");
        c1.setPromql("cpu_old");
        c1.setThreshold(95.0);
        LoadForm.CustomCheckForm c1Extra = new LoadForm.CustomCheckForm();
        c1Extra.setName("KafkaLag");
        c1Extra.setPromql("kafka_lag");
        c1Extra.setThreshold(500.0);
        pf1.getStop().getCustomChecks().add(c1);
        pf1.getStop().getCustomChecks().add(c1Extra);
        long p1 = profiles.save(s.getId(), "Prof-1", "Regress", ru.k6lab.server.load.LoadJson.toJson(pf1), "admin").id();

        LoadForm pf2 = ru.k6lab.server.load.LoadJson.fromJson(ru.k6lab.server.load.LoadJson.toJson(pf1));
        pf2.setEnvText("SHARED_KEY=old2\nONLY_P2=untouched");
        long p2 = profiles.save(s.getId(), "Prof-2", "Regress", ru.k6lab.server.load.LoadJson.toJson(pf2), "admin").id();

        // 1. Отправляем ТОЛЬКО в p1 в режиме MERGE («добавить с перезаписью существующих»)
        String mergePayload = """
                {
                  "form": {
                    "generatorCount": 2,
                    "ops": [{
                      "name": "work",
                      "execFn": "work",
                      "enabled": true,
                      "executor": "constant-arrival-rate",
                      "scenario": {"rate": 10, "timeUnit": "1s", "duration": "2m", "preAllocatedVUs": 2, "maxVUs": 10},
                      "slaPercentile": 99,
                      "slaThresholdMs": 350,
                      "maxErrorPct": 0.5,
                      "failureSource": "HTTP"
                    }],
                    "stop": {
                      "consecutive": 4,
                      "windowSec": 60,
                      "minRatePct": 90,
                      "maxDroppedPct": 1,
                      "slaMultiplier": 1.5,
                      "customChecks": [
                        {"name": "CPU", "promql": "cpu_new", "cmp": "LTE", "threshold": 80, "unit": "%%", "stepSla": true, "autoStop": true},
                        {"name": "RAM", "promql": "ram_new", "cmp": "LTE", "threshold": 85, "unit": "%%", "stepSla": true, "autoStop": false}
                      ]
                    }
                  },
                  "env": {"SHARED_KEY": "from_base", "NEW_BASE": "yes"},
                  "baseOverrideEnv": true,
                  "baseOverrideSla": true,
                  "baseOverrideStop": true,
                  "mode": "MERGE",
                  "targetProfileIds": [%d]
                }
                """.formatted(p1);

        mvc.perform(post("/api/v1/scripts/" + s.getId() + "/load/apply-base").with(csrf())
                        .contentType(org.springframework.http.MediaType.APPLICATION_JSON)
                        .content(mergePayload))
                .andExpect(status().isOk());

        LoadForm afterMergeP1 = ru.k6lab.server.load.LoadJson.fromJson(profiles.find(s.getId(), p1).orElseThrow().data());
        java.util.Map<String, String> envP1 = LoadForm.parseKv(afterMergeP1.getEnvText());
        // В p1: SHARED_KEY перезаписан, NEW_BASE добавлен, ONLY_P1 сохранён!
        assertThat(envP1).containsEntry("SHARED_KEY", "from_base")
                .containsEntry("NEW_BASE", "yes")
                .containsEntry("ONLY_P1", "keep_me");
        assertThat(afterMergeP1.getOps().get(0).getSlaPercentile()).isEqualTo(99);
        assertThat(afterMergeP1.getOps().get(0).getSlaThresholdMs()).isEqualTo(350.0);
        // В p1 PromQL: CPU обновлён до 80, KafkaLag сохранён, RAM добавлен!
        assertThat(afterMergeP1.getStop().getCustomChecks()).extracting(LoadForm.CustomCheckForm::getName)
                .containsExactly("CPU", "KafkaLag", "RAM");
        assertThat(afterMergeP1.getStop().getCustomChecks().get(0).getThreshold()).isEqualTo(80.0);

        // А p2 вообще не тронут, т.к. targetProfileIds содержал только p1!
        LoadForm afterMergeP2 = ru.k6lab.server.load.LoadJson.fromJson(profiles.find(s.getId(), p2).orElseThrow().data());
        assertThat(LoadForm.parseKv(afterMergeP2.getEnvText()))
                .containsEntry("SHARED_KEY", "old2")
                .containsEntry("ONLY_P2", "untouched")
                .doesNotContainKey("NEW_BASE");

        // 2. Теперь отправляем ВО ВСЕ профили (targetProfileIds = null) в режиме REPLACE («заменить полностью»)
        String replacePayload = mergePayload
                .replace("\"mode\": \"MERGE\"", "\"mode\": \"REPLACE\"")
                .replace("\"targetProfileIds\": [" + p1 + "]", "\"targetProfileIds\": null");

        mvc.perform(post("/api/v1/scripts/" + s.getId() + "/load/apply-base").with(csrf())
                        .contentType(org.springframework.http.MediaType.APPLICATION_JSON)
                        .content(replacePayload))
                .andExpect(status().isOk());

        for (long pid : java.util.List.of(p1, p2)) {
            LoadForm replaced = ru.k6lab.server.load.LoadJson.fromJson(profiles.find(s.getId(), pid).orElseThrow().data());
            // Лишние ключи ONLY_P1 / ONLY_P2 удалены, остались ровно переменные базы
            assertThat(LoadForm.parseKv(replaced.getEnvText()))
                    .containsOnlyKeys("SHARED_KEY", "NEW_BASE");
            // Лишнее правило KafkaLag удалено, остались ровно CPU и RAM
            assertThat(replaced.getStop().getCustomChecks()).extracting(LoadForm.CustomCheckForm::getName)
                    .containsExactly("CPU", "RAM");
        }

        // 3. Проверяем:
        //    а) SLA операции other, которая в базе ВЫКЛЮЧЕНА (enabled=false), но включена в профиле p1, передаётся в режиме MERGE;
        //    б) очистка всех customChecks ([]) и отправка REPLACE только в p1 обнуляет метрики p1 (включая прошлый прогон p1!),
        //       но НЕ затрагивает p2 и не подтягивает чужие customChecks из базы в профиль без метрик.
        LoadForm p1WithOther = ru.k6lab.server.load.LoadJson.fromJson(profiles.find(s.getId(), p1).orElseThrow().data());
        LoadForm.OpForm oOther = new LoadForm.OpForm();
        oOther.setName("other");
        oOther.setExecFn("other");
        oOther.setEnabled(true);
        oOther.setExecutor("constant-arrival-rate");
        oOther.setScenarioJson(sc);
        oOther.setSlaPercentile(90);
        oOther.setSlaThresholdMs(1200.0);
        oOther.setMaxErrorPct(3.0);
        p1WithOther.getOps().add(oOther);
        profiles.save(s.getId(), "Prof-1", "Regress", ru.k6lab.server.load.LoadJson.toJson(p1WithOther), "admin");

        ru.k6lab.server.generator.Generator g = new ru.k6lab.server.generator.Generator();
        g.setName("gen-lp-" + UUID.randomUUID().toString().substring(0, 8));
        g.setHost("127.0.0.1");
        g.setInstallDir("/opt/k6-agent");
        g.setServerUrl("ws://127.0.0.1:1/agent/ws");
        g.setStatus(ru.k6lab.server.generator.Generator.Status.INSTALLING);
        g = generators.save(g);

        var runP1 = runService.create(new ru.k6lab.server.run.RunService.CreateRequest(
                s.getId(),
                java.util.List.of(new ru.k6lab.server.run.RunService.GeneratorSel(g.getId(), 1)),
                ru.k6lab.server.run.Run.FailurePolicy.CONTINUE,
                60,
                java.util.List.of(),
                new ru.k6lab.server.run.RunService.Overrides(null, null, null, null, p1, "Prof-1")));
        assertThat(stepResults.getEffectiveCustomChecks(runP1, runService.snapshot(runP1)))
                .extracting(ru.k6lab.core.analysis.StepAnalysis.CustomCheck::name)
                .containsExactly("CPU", "RAM");

        // Передаём SLA для выключенной в базе операции other в p1 (MERGE)
        String disabledOpSlaPayload = """
                {
                  "form": {
                    "generatorCount": 2,
                    "ops": [
                      {
                        "name": "work", "execFn": "work", "enabled": true, "executor": "constant-arrival-rate",
                        "scenario": {"rate": 10, "timeUnit": "1s", "duration": "2m", "preAllocatedVUs": 2, "maxVUs": 10},
                        "slaPercentile": 99, "slaThresholdMs": 350, "maxErrorPct": 0.5, "failureSource": "HTTP"
                      },
                      {
                        "name": "other", "execFn": "other", "enabled": false, "executor": "constant-arrival-rate",
                        "scenario": {"rate": 5, "timeUnit": "1s", "duration": "2m", "preAllocatedVUs": 2, "maxVUs": 10},
                        "slaPercentile": 95, "slaThresholdMs": 180, "maxErrorPct": 0.2, "failureSource": "CHECKS"
                      }
                    ],
                    "stop": {"consecutive": 4, "windowSec": 60, "minRatePct": 90, "maxDroppedPct": 1, "slaMultiplier": 1.5, "customChecks": []}
                  },
                  "env": {"SHARED_KEY": "from_base"},
                  "baseOverrideSla": true,
                  "baseOverrideStop": true,
                  "mode": "REPLACE",
                  "targetProfileIds": [%d]
                }
                """.formatted(p1);

        mvc.perform(post("/api/v1/scripts/" + s.getId() + "/load/apply-base").with(csrf())
                        .contentType(org.springframework.http.MediaType.APPLICATION_JSON)
                        .content(disabledOpSlaPayload))
                .andExpect(status().isOk());

        LoadForm afterClearP1 = ru.k6lab.server.load.LoadJson.fromJson(profiles.find(s.getId(), p1).orElseThrow().data());
        assertThat(afterClearP1.getStop().getCustomChecks()).isEmpty();
        var otherInP1 = afterClearP1.getOps().stream().filter(op -> "other".equals(op.getName())).findFirst().orElseThrow();
        assertThat(otherInP1.getSlaThresholdMs()).isEqualTo(180.0);
        assertThat(otherInP1.getMaxErrorPct()).isEqualTo(0.2);

        // В уже прошедшем прогоне runP1 теперь тоже 0 кастомных метрик (без накопительного хвоста из snapshot!), а p2 сохранил свои CPU и RAM!
        assertThat(stepResults.getEffectiveCustomChecks(runP1, runService.snapshot(runP1))).isEmpty();
        LoadForm untouchedP2 = ru.k6lab.server.load.LoadJson.fromJson(profiles.find(s.getId(), p2).orElseThrow().data());
        assertThat(untouchedP2.getStop().getCustomChecks()).extracting(LoadForm.CustomCheckForm::getName)
                .containsExactly("CPU", "RAM");

        // И в режиме MERGE выключенная в базе операция other тоже передаёт обновлённый SLA (220 мс) в p1!
        String mergeDisabledSla = disabledOpSlaPayload
                .replace("\"slaThresholdMs\": 180", "\"slaThresholdMs\": 220")
                .replace("\"baseOverrideStop\": true", "\"baseOverrideStop\": false")
                .replace("\"mode\": \"REPLACE\"", "\"mode\": \"MERGE\"");
        mvc.perform(post("/api/v1/scripts/" + s.getId() + "/load/apply-base").with(csrf())
                        .contentType(org.springframework.http.MediaType.APPLICATION_JSON)
                        .content(mergeDisabledSla))
                .andExpect(status().isOk());
        LoadForm afterMergeDisabled = ru.k6lab.server.load.LoadJson.fromJson(profiles.find(s.getId(), p1).orElseThrow().data());
        assertThat(afterMergeDisabled.getOps().stream().filter(op -> "other".equals(op.getName())).findFirst().orElseThrow().getSlaThresholdMs())
                .isEqualTo(220.0);
    }

    private static String extractCsrf(String html) {
        var m = java.util.regex.Pattern.compile("name=\"_csrf\"[^>]*value=\"([^\"]+)\"").matcher(html);
        assertThat(m.find()).as("CSRF input in login page").isTrue();
        return m.group(1);
    }

    private static String extractMetaCsrf(String html) {
        var m = java.util.regex.Pattern.compile("<meta\\s+name=\"_csrf\"\\s+content=\"([^\"]+)\"").matcher(html);
        assertThat(m.find()).as("CSRF meta in load page").isTrue();
        return m.group(1);
    }
}
