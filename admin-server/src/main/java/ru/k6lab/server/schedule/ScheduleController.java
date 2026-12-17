package ru.k6lab.server.schedule;

import org.springframework.stereotype.Controller;
import org.springframework.ui.Model;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.servlet.mvc.support.RedirectAttributes;
import ru.k6lab.server.load.LoadForm;
import ru.k6lab.server.result.ReportFormat;

import java.security.Principal;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Запланированные запуски: список, создание из формы запуска скрипта и отмена. */
@Controller
public class ScheduleController {

    private static final com.fasterxml.jackson.databind.ObjectMapper JSON_MAPPER = new com.fasterxml.jackson.databind.ObjectMapper();

    private final ScheduledRunService service;
    private final ScheduleTimelineService timeline;
    private final ScheduleImportService importer;
    private final ru.k6lab.server.load.ProfileImportService profileImport;
    private final ru.k6lab.server.run.RunService runs;
    private final ru.k6lab.server.script.ScriptService scripts;
    private final ru.k6lab.server.load.LoadProfileStore profileStore;
    private final ru.k6lab.server.load.LoadService load;
    private final ru.k6lab.server.load.RunPlanner planner;
    private final ru.k6lab.server.generator.GeneratorRepository generators;
    private final ScheduleGuardService guardService;
    private final ru.k6lab.server.ssh.SshCredentialService sshCredentials;
    private final ru.k6lab.server.ssh.KnownHostService knownHosts;

    public ScheduleController(ScheduledRunService service, ScheduleTimelineService timeline, ScheduleImportService importer,
                              ru.k6lab.server.load.ProfileImportService profileImport, ru.k6lab.server.run.RunService runs,
                              ru.k6lab.server.script.ScriptService scripts, ru.k6lab.server.load.LoadProfileStore profileStore,
                              ru.k6lab.server.load.LoadService load, ru.k6lab.server.load.RunPlanner planner,
                              ru.k6lab.server.generator.GeneratorRepository generators,
                              ScheduleGuardService guardService,
                              ru.k6lab.server.ssh.SshCredentialService sshCredentials,
                              ru.k6lab.server.ssh.KnownHostService knownHosts) {
        this.runs = runs;
        this.service = service;
        this.timeline = timeline;
        this.importer = importer;
        this.profileImport = profileImport;
        this.scripts = scripts;
        this.profileStore = profileStore;
        this.load = load;
        this.planner = planner;
        this.generators = generators;
        this.guardService = guardService;
        this.sshCredentials = sshCredentials;
        this.knownHosts = knownHosts;
    }

    /** Общий импорт профилей разных скриптов: у каждого профиля в JSON указан script. Опционально сразу планирует последовательный запуск. */
    @PostMapping("/schedule/import-profiles")
    public String importProfiles(@RequestParam(required = false) String json,
                                 @RequestParam(required = false) org.springframework.web.multipart.MultipartFile file,
                                 @RequestParam(defaultValue = "false") boolean scheduleSequential,
                                 @RequestParam(required = false) String runAt,
                                 @RequestParam(required = false) Integer count,
                                 @RequestParam(defaultValue = "5") int gapMinutes,
                                 @RequestParam(defaultValue = "false") boolean shift,
                                 @RequestParam(required = false) Integer repeatCount,
                                 Principal user, RedirectAttributes ra) {
        String by = user == null ? "system" : user.getName();
        Instant firstAt = null;
        if (scheduleSequential && runAt != null && !runAt.isBlank()) {
            try {
                firstAt = Instant.parse(runAt.trim());
            } catch (DateTimeParseException e) {
                ra.addFlashAttribute("error", "Импорт профилей не выполнен, ничего не сохранено. Некорректная дата и время старта");
                ra.addFlashAttribute("importProfilesJson", json);
                return "redirect:/schedule";
            }
        }
        List<ru.k6lab.server.load.ProfileImportService.Imported> done;
        try {
            String body = file != null && !file.isEmpty() ? new String(file.getBytes(), java.nio.charset.StandardCharsets.UTF_8) : json;
            done = profileImport.importProfiles(null, body, by);
        } catch (IllegalArgumentException | IllegalStateException | java.io.IOException e) {
            ra.addFlashAttribute("error", "Импорт профилей не выполнен, ничего не сохранено. " + e.getMessage());
            ra.addFlashAttribute("importProfilesJson", json);
            return "redirect:/schedule";
        }
        String baseMsg = "Импортировано профилей: " + done.size();
        if (!scheduleSequential) {
            ra.addFlashAttribute("info", baseMsg);
            return "redirect:/schedule";
        }
        try {
            var specs = done.stream()
                    .map(x -> new ScheduledRunService.SequentialSpec(x.scriptId(), x.profileId()))
                    .toList();
            int reps = repeatCount == null ? 1 : repeatCount;
            var ids = service.scheduleSequential(specs, firstAt, count, Math.max(5, gapMinutes) * 60, shift, reps, by);
            ra.addFlashAttribute("info", baseMsg + ". Запланировано последовательно: " + ids.size() + " (пауза " + Math.max(5, gapMinutes) + " мин).");
        } catch (IllegalArgumentException | IllegalStateException e) {
            ra.addFlashAttribute("error", baseMsg + ", но последовательный запуск не запланирован: " + e.getMessage());
        }
        return "redirect:/schedule";
    }

    /** Импорт списка тестов (скрипт + профиль) из JSON: текстом или файлом; все тесты планируются сразу. */
    @PostMapping("/schedule/import")
    public String importTests(@RequestParam(required = false) String json,
                              @RequestParam(required = false) org.springframework.web.multipart.MultipartFile file,
                              @RequestParam(required = false) Integer gapMinutes,
                              Principal user, RedirectAttributes ra) {
        try {
            String body = file != null && !file.isEmpty() ? new String(file.getBytes(), java.nio.charset.StandardCharsets.UTF_8) : json;
            var created = importer.importTests(body, gapMinutes, user == null ? "system" : user.getName());
            ra.addFlashAttribute("info", "Запланировано тестов: " + created.size());
        } catch (IllegalArgumentException | IllegalStateException | java.io.IOException e) {
            ra.addFlashAttribute("error", "Импорт не выполнен, ничего не запланировано. " + e.getMessage());
            ra.addFlashAttribute("importJson", json);
        }
        return "redirect:/schedule";
    }

    /** Занятость генераторов для таймлайна выбора времени: текущие и уже запланированные запуски. */
    @GetMapping("/scripts/{id}/schedule/timeline")
    @org.springframework.web.bind.annotation.ResponseBody
    public Map<String, Object> timeline(@PathVariable Long id, @RequestParam(required = false) Long profile,
                                        @RequestParam(required = false) Integer count) {
        return timeline.build(id, profile, count);
    }

    /** Занятость генераторов для таймлайна страницы расписания. */
    @GetMapping("/schedule/timeline")
    @org.springframework.web.bind.annotation.ResponseBody
    public Map<String, Object> overview() {
        return timeline.overview();
    }

    /** Пауза планировщика: идущий тест доходит до конца, новые запуски по расписанию не стартуют до снятия паузы. */
    @PostMapping("/schedule/pause")
    public String pause(Principal user, RedirectAttributes ra) {
        service.pause(user == null ? "system" : user.getName());
        ra.addFlashAttribute("info", "Планировщик на паузе: идущий тест закончится, новые запуски по расписанию не стартуют");
        return "redirect:/schedule";
    }

    @PostMapping("/schedule/resume")
    public String resume(Principal user, RedirectAttributes ra) {
        try {
            var res = service.resume(user == null ? "system" : user.getName());
            String msg;
            if (res.startedRunId() != null) {
                msg = "Пауза снята: сразу запущен тест «" + res.startedName() + "» (запуск #" + res.startedRunId() + ")"
                        + (res.moved() > 0 ? ", сдвинуто в очереди: " + res.moved() : "");
            } else if (res.moved() > 0) {
                msg = "Пауза снята: генераторы заняты, записей в очереди перенесено на ближайшее свободное время: " + res.moved();
            } else {
                msg = "Пауза снята";
            }
            ra.addFlashAttribute("info", msg);
        } catch (IllegalStateException | IllegalArgumentException e) {
            ra.addFlashAttribute("error", e.getMessage());
        }
        return "redirect:/schedule";
    }

    @GetMapping("/schedule")
    public String list(Model model, org.springframework.security.core.Authentication auth) {
        boolean isAdmin = auth != null && auth.getAuthorities().stream()
                .anyMatch(a -> "ROLE_ADMIN".equals(a.getAuthority()));
        var activeItems = service.active();
        var historyItems = service.recentHistory(100);
        List<ScheduledRunStore.Item> items = new ArrayList<>(activeItems.size() + historyItems.size());
        items.addAll(activeItems);
        items.addAll(historyItems);
        var active = runs.activeRuns();
        var gens = generators.findAll().stream()
                .sorted(java.util.Comparator.comparing(ru.k6lab.server.generator.Generator::getName)).toList();
        Map<Long, String> genNamesById = new LinkedHashMap<>();
        gens.forEach(g -> genNamesById.put(g.getId(), g.getName()));
        var pending = items.stream().filter(ScheduledRunStore.Item::pending)
                .sorted(java.util.Comparator.comparing(ScheduledRunStore.Item::runAt))
                .toList();
        var nextPending = pending.isEmpty() ? null : pending.get(0).runAt();

        Map<Long, Integer> queueOrderById = new LinkedHashMap<>();
        for (int i = 0; i < pending.size(); i++) {
            queueOrderById.put(pending.get(i).id(), i + 1);
        }
        Map<Long, Integer> durationMinById = new LinkedHashMap<>();
        Map<Long, String> genSummaryById = new LinkedHashMap<>();
        Map<Long, String> envTextById = new LinkedHashMap<>();
        Map<Long, String> pctJsonById = new LinkedHashMap<>();
        Map<String, Integer> durCache = new java.util.HashMap<>();
        for (var it : items) {
            String dKey = it.scriptId() + ":" + it.profileId() + ":" + it.generatorIds().size() + ":" + it.generatorCount();
            int durSec = durCache.computeIfAbsent(dKey, k -> service.durationSecOf(it));
            durationMinById.put(it.id(), Math.max(1, (int) Math.round(durSec / 60.0)));
            if (it.generatorIds().isEmpty()) {
                int cnt = it.generatorCount() == null ? 1 : it.generatorCount();
                genSummaryById.put(it.id(), cnt + " (свободные)");
            } else {
                List<String> names = it.generatorIds().stream()
                        .map(gid -> genNamesById.getOrDefault(gid, "#" + gid))
                        .toList();
                genSummaryById.put(it.id(), String.join(", ", names));
            }
            if (it.env() != null && !it.env().isEmpty()) {
                StringBuilder sb = new StringBuilder();
                it.env().forEach((k, v) -> sb.append(k).append('=').append(v).append('\n'));
                envTextById.put(it.id(), sb.toString().trim());
            } else {
                envTextById.put(it.id(), "");
            }
            try {
                pctJsonById.put(it.id(), it.intensity().isEmpty() ? "" : JSON_MAPPER.writeValueAsString(it.intensity()));
            } catch (com.fasterxml.jackson.core.JsonProcessingException e) {
                pctJsonById.put(it.id(), "");
            }
        }

        int totalQueueMin = pending.stream()
                .mapToInt(it -> durationMinById.getOrDefault(it.id(), 5))
                .sum() + Math.max(0, pending.size() - 1) * 5;
        Instant queueFinishAt = pending.stream()
                .map(it -> it.runAt().plusSeconds((long) durationMinById.getOrDefault(it.id(), 5) * 60L))
                .max(Instant::compareTo)
                .orElse(null);

        long startedCount = items.stream().filter(i -> i.status() == ScheduledRunStore.Status.STARTED || i.status() == ScheduledRunStore.Status.STARTING).count();
        long failedCount = items.stream().filter(i -> i.status() == ScheduledRunStore.Status.FAILED).count();
        long cancelledCount = items.stream().filter(i -> i.status() == ScheduledRunStore.Status.CANCELLED).count();

        model.addAttribute("paused", service.paused());
        model.addAttribute("pauseReason", service.pauseReason());
        model.addAttribute("activeRuns", active);
        var rawGuards = guardService.list();
        List<ScheduleGuardStore.Guard> guards = isAdmin ? rawGuards : rawGuards.stream().map(g -> new ScheduleGuardStore.Guard(
                g.id(), g.name(), g.enabled(), g.promql(), g.cmp(), g.threshold(), g.unit(), g.runWhen(),
                "", g.sshPort(), g.sshCredentialId(), g.useSudo(), "", g.timeoutSec(), g.cooldownSec(),
                g.blockOnFail(), g.lastCheckedAt(), g.lastValue(), g.lastSeries(), g.lastTriggeredAt(),
                g.lastStatus(), null, g.createdBy(), g.createdAt(), g.updatedAt(), g.promSourceId()
        )).toList();
        var creds = isAdmin ? sshCredentials.list() : List.<ru.k6lab.server.ssh.SshCredential>of();
        Map<Long, String> credNames = new LinkedHashMap<>();
        creds.forEach(c -> credNames.put(c.getId(), c.getName() + " (" + c.getUsername() + ")"));
        model.addAttribute("guards", guards);
        model.addAttribute("enabledGuardsCount", guards.stream().filter(ScheduleGuardStore.Guard::enabled).count());
        model.addAttribute("sshCredentials", creds);
        model.addAttribute("sshCredNames", credNames);
        model.addAttribute("guardCmps", ScheduleGuardStore.Cmp.values());
        model.addAttribute("guardWhens", ScheduleGuardStore.RunWhen.values());
        try {
            List<Map<String, Object>> gJson = new ArrayList<>();
            if (isAdmin) {
                for (var g : guards) {
                    Map<String, Object> m = new LinkedHashMap<>();
                    m.put("id", g.id());
                    m.put("name", g.name());
                    m.put("enabled", g.enabled());
                    m.put("promql", g.promql());
                    m.put("cmp", g.cmp().name());
                    m.put("threshold", g.threshold());
                    m.put("unit", g.unit());
                    m.put("runWhen", g.runWhen().name());
                    m.put("sshHost", g.sshHost());
                    m.put("sshPort", g.sshPort());
                    m.put("sshCredentialId", g.sshCredentialId());
                    m.put("useSudo", g.useSudo());
                    m.put("script", g.script());
                    m.put("timeoutSec", g.timeoutSec());
                    m.put("cooldownSec", g.cooldownSec());
                    m.put("blockOnFail", g.blockOnFail());
                    gJson.add(m);
                }
            }
            model.addAttribute("guardsJson", JSON_MAPPER.writeValueAsString(gJson));
        } catch (com.fasterxml.jackson.core.JsonProcessingException e) {
            model.addAttribute("guardsJson", "[]");
        }
        model.addAttribute("items", items);
        model.addAttribute("scripts", scripts.list());
        model.addAttribute("generators", gens);
        model.addAttribute("queueOrderById", queueOrderById);
        model.addAttribute("durationMinById", durationMinById);
        model.addAttribute("genSummaryById", genSummaryById);
        model.addAttribute("envTextById", envTextById);
        model.addAttribute("pctJsonById", pctJsonById);
        model.addAttribute("totalQueueMin", totalQueueMin);
        model.addAttribute("queueFinishAt", queueFinishAt);
        model.addAttribute("freeGenCount", gens.stream().filter(ru.k6lab.server.generator.Generator::isAvailableForRuns).count());
        model.addAttribute("onlineGenCount", gens.stream().filter(g -> g.getStatus() == ru.k6lab.server.generator.Generator.Status.ONLINE).count());
        model.addAttribute("pendingCount", pending.size());
        model.addAttribute("startedCount", startedCount);
        model.addAttribute("failedCount", failedCount);
        model.addAttribute("otherCount", failedCount + cancelledCount);
        model.addAttribute("historyCount", startedCount + failedCount + cancelledCount);
        model.addAttribute("nextRunAt", nextPending);
        model.addAttribute("fmt", new ReportFormat());
        return "schedule/index";
    }

    /** Метаданные скрипта для быстрого планирования прямо со страницы /schedule: профили, операции, переменные, длительность. */
    @GetMapping("/schedule/script-meta/{scriptId}")
    @org.springframework.web.bind.annotation.ResponseBody
    public Map<String, Object> scriptMeta(@PathVariable Long scriptId) {
        var s = scripts.get(scriptId);
        var latest = scripts.latest(scriptId).orElse(null);
        List<ru.k6lab.server.load.LoadOperation> baseActiveOps = load.activeOf(latest, load.operations(scriptId)).stream()
                .filter(ru.k6lab.server.load.LoadOperation::isEnabled).toList();
        var plan = planner.plan(s, latest, baseActiveOps, s.getGeneratorCount(), null);
        int baseDur = plan.config() != null ? (int) ru.k6lab.core.k6config.ConfigDuration.of(plan.config()).totalSec()
                : (plan.steps() == null ? 0 : plan.steps().stream().mapToInt(ru.k6lab.core.profile.StepPlan::totalSec).sum());
        StringBuilder env = new StringBuilder();
        s.getEnv().forEach((k, v) -> env.append(k).append('=').append(v).append('\n'));
        List<Map<String, Object>> profs = new ArrayList<>();
        for (var p : profileStore.list(scriptId)) {
            Map<String, Object> pm = new LinkedHashMap<>();
            pm.put("id", p.id());
            pm.put("name", p.name());
            try {
                Integer profGens = ru.k6lab.server.load.LoadService.profileGeneratorCount(p);
                int effGen = profGens != null ? profGens : s.getGeneratorCount();
                var built = load.fromProfile(s, latest, p);
                var pp = planner.plan(s, latest, baseActiveOps, effGen, built);
                int pdur = pp.config() != null ? (int) ru.k6lab.core.k6config.ConfigDuration.of(pp.config()).totalSec()
                        : (pp.steps() == null ? 0 : pp.steps().stream().mapToInt(ru.k6lab.core.profile.StepPlan::totalSec).sum());
                pm.put("ops", pp.operations().stream().map(ru.k6lab.server.load.LoadOperation::getName).toList());
                pm.put("durationSec", pdur);
                pm.put("generatorCount", effGen);
                pm.put("errors", pp.errors());
                StringBuilder penv = new StringBuilder();
                built.env().forEach((k, v) -> penv.append(k).append('=').append(v).append('\n'));
                pm.put("envText", penv.toString());
            } catch (IllegalArgumentException | IllegalStateException e) {
                pm.put("ops", List.of());
                pm.put("durationSec", 0);
                pm.put("errors", List.of(e.getMessage() == null ? "Профиль повреждён" : e.getMessage()));
                pm.put("envText", "");
            }
            profs.add(pm);
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("scriptId", s.getId());
        out.put("scriptName", s.getName());
        out.put("defaultCount", s.getGeneratorCount());
        out.put("durationSec", baseDur);
        out.put("errors", plan.errors());
        out.put("ops", plan.operations().stream().map(ru.k6lab.server.load.LoadOperation::getName).toList());
        out.put("envText", env.toString());
        out.put("profiles", profs);
        return out;
    }

    /** Отменяет все ожидающие записи расписания. */
    @PostMapping("/schedule/cancel-all-pending")
    public String cancelAllPending(Principal user, RedirectAttributes ra) {
        String by = user == null ? "system" : user.getName();
        int n = service.cancelAllPending(by);
        ra.addFlashAttribute(n > 0 ? "info" : "error", n > 0 ? "Отменено ожидающих запусков: " + n : "Нет ожидающих запусков для отмены");
        return "redirect:/schedule";
    }

    /**
     * Форма «Запланировать» на странице запуска скрипта (и из быстрого диалога на /schedule). Время приходит в ISO (браузер переводит локальное время в UTC),
     * либо выбирается queuePosition=front (в начало очереди после текущего запуска) / queuePosition=back (в конец очереди);
     * процент интенсивности - полями pct_ИМЯОПЕРАЦИИ, переменные - текстом KEY=VALUE, если выбран режим «свои».
     */
    @PostMapping("/scripts/{id}/schedule")
    public String create(@PathVariable Long id, @RequestParam(required = false) String runAt,
                         @RequestParam(required = false) String queuePosition,
                         @RequestParam(required = false) Integer count,
                         @RequestParam(name = "generatorId", required = false) List<Long> generatorIds,
                         @RequestParam(required = false) Long profile,
                         @RequestParam(defaultValue = "false") boolean shift,
                         @RequestParam(defaultValue = "script") String envMode, @RequestParam(required = false) String envText,
                         @RequestParam(required = false) String returnTo,
                         @RequestHeader(value = "X-Requested-With", required = false) String xhr,
                         @RequestParam Map<String, String> all, Principal user, RedirectAttributes ra) {
        boolean stayOnRunPage = "XMLHttpRequest".equals(xhr) && !"schedule".equals(returnTo);
        String successRedirect = stayOnRunPage ? "redirect:/scripts/" + id + "/run#schedule" : "redirect:/schedule";
        try {
            Map<String, String> env = "custom".equals(envMode) ? LoadForm.parseKv(envText) : null;
            Map<String, Double> pct = new LinkedHashMap<>();
            List<String> bad = new ArrayList<>();
            all.forEach((k, v) -> {
                if (k.startsWith("pct_") && v != null && !v.isBlank()) {
                    try {
                        pct.put(k.substring(4), Double.parseDouble(v.trim().replace(',', '.')));
                    } catch (NumberFormatException e) {
                        bad.add(k.substring(4));
                    }
                }
            });
            if (!bad.isEmpty()) {
                throw new IllegalArgumentException("Интенсивность должна быть числом (операции: " + String.join(", ", bad) + ")");
            }
            String by = user == null ? "system" : user.getName();
            if ("front".equalsIgnoreCase(queuePosition) || "back".equalsIgnoreCase(queuePosition)) {
                var pos = "front".equalsIgnoreCase(queuePosition)
                        ? ScheduledRunService.QueuePosition.FRONT : ScheduledRunService.QueuePosition.BACK;
                var res = service.enqueueParams(id, profile, generatorIds, count, env, pct, pos, by);
                ra.addFlashAttribute("info", formatEnqueueMessage("Тест «" + res.title() + "» добавлен", res, pos));
                return successRedirect;
            }
            Instant at = null; // время не выбрано - ближайшее доступное
            if (runAt != null && !runAt.isBlank()) {
                try {
                    at = Instant.parse(runAt.trim());
                } catch (DateTimeParseException e) {
                    throw new IllegalArgumentException("Укажите дату и время запуска");
                }
            }
            long sid = service.schedule(id, at, generatorIds, count, env, pct, profile, by, shift);
            ra.addFlashAttribute("info", "Запуск запланирован (#" + sid + ")");
            return successRedirect;
        } catch (IllegalArgumentException | IllegalStateException e) {
            ra.addFlashAttribute("error", e.getMessage());
            return "schedule".equals(returnTo) ? "redirect:/schedule" : "redirect:/scripts/" + id + "/run#schedule";
        }
    }

    /** Повторная постановка записи расписания в очередь: в начало (сразу после текущего запуска) или в конец очереди. */
    @PostMapping("/schedule/{id}/requeue")
    public String requeueSchedule(@PathVariable Long id,
                                  @RequestParam(defaultValue = "back") String position,
                                  Principal user, RedirectAttributes ra) {
        try {
            var pos = "front".equalsIgnoreCase(position)
                    ? ScheduledRunService.QueuePosition.FRONT : ScheduledRunService.QueuePosition.BACK;
            var res = service.requeueScheduleItem(id, pos, user == null ? "system" : user.getName());
            ra.addFlashAttribute("info", formatEnqueueMessage("Прогон «" + res.title() + "» снова добавлен", res, pos));
        } catch (IllegalArgumentException | IllegalStateException e) {
            ra.addFlashAttribute("error", e.getMessage());
        }
        return "redirect:/schedule";
    }

    /** Перемещение уже ожидающей записи расписания (PENDING): в начало (front), в конец (back), на 1 шаг выше (up) или на 1 шаг ниже (down). */
    @PostMapping("/schedule/{id}/move")
    public String movePending(@PathVariable Long id,
                              @RequestParam(defaultValue = "front") String position,
                              Principal user, RedirectAttributes ra) {
        try {
            String by = user == null ? "system" : user.getName();
            if ("up".equalsIgnoreCase(position) || "down".equalsIgnoreCase(position)) {
                int delta = "up".equalsIgnoreCase(position) ? -1 : 1;
                var res = service.stepPending(id, delta, by);
                ra.addFlashAttribute("info", "Запись #" + id + " («" + res.title() + "») сдвинута "
                        + (delta < 0 ? "выше" : "ниже") + " в очереди (старт " + new ReportFormat().dt(res.runAt()) + ")");
            } else {
                var pos = "front".equalsIgnoreCase(position)
                        ? ScheduledRunService.QueuePosition.FRONT : ScheduledRunService.QueuePosition.BACK;
                var res = service.movePending(id, pos, by);
                ra.addFlashAttribute("info", formatEnqueueMessage("Запись #" + id + " («" + res.title() + "») перемещена", res, pos));
            }
        } catch (IllegalArgumentException | IllegalStateException e) {
            ra.addFlashAttribute("error", e.getMessage());
        }
        return "redirect:/schedule";
    }

    /** Немедленный запуск ожидающей записи расписания (если генераторы свободны прямо сейчас) со сдвигом остальной очереди. */
    @PostMapping("/schedule/{id}/start-now")
    public String startNow(@PathVariable Long id, Principal user, RedirectAttributes ra) {
        try {
            var res = service.startNow(id, user == null ? "system" : user.getName());
            ra.addFlashAttribute("info", "Тест «" + res.startedName() + "» запущен вне очереди (запуск #" + res.startedRunId() + ")"
                    + (res.moved() > 0 ? ", сдвинуто ожидающих записей: " + res.moved() : ""));
        } catch (IllegalArgumentException | IllegalStateException e) {
            ra.addFlashAttribute("error", e.getMessage());
        }
        return "redirect:/schedule";
    }

    /** Переключение флага автосдвига вперёд (shift_forward) у ожидающей записи прямо из таблицы расписания. */
    @PostMapping("/schedule/{id}/shift")
    public String toggleShift(@PathVariable Long id, @RequestParam boolean shift, Principal user, RedirectAttributes ra) {
        service.setShiftForward(id, shift, user == null ? "system" : user.getName());
        return "redirect:/schedule";
    }

    /** Drag & Drop перестановка порядка ожидающих записей очереди расписания. */
    @PostMapping("/schedule/reorder")
    @org.springframework.web.bind.annotation.ResponseBody
    public Map<String, Object> reorderPending(@org.springframework.web.bind.annotation.RequestBody Map<String, List<Long>> body,
                                              Principal user) {
        List<Long> ids = body == null ? List.of() : body.getOrDefault("ids", List.of());
        int shifted = service.reorderPending(ids, user == null ? "system" : user.getName());
        return Map.of("ok", true, "shifted", shifted);
    }

    /** Массовая повторная постановка выбранных галочками записей в начало (после текущего) или в конец очереди. */
    @PostMapping("/schedule/bulk-requeue")
    public String bulkRequeue(@RequestParam(name = "ids", required = false) List<Long> ids,
                              @RequestParam(defaultValue = "back") String position,
                              Principal user, RedirectAttributes ra) {
        try {
            var pos = "front".equalsIgnoreCase(position)
                    ? ScheduledRunService.QueuePosition.FRONT : ScheduledRunService.QueuePosition.BACK;
            int n = service.requeueMany(ids, pos, user == null ? "system" : user.getName());
            String where = pos == ScheduledRunService.QueuePosition.FRONT
                    ? "в начало очереди (после текущего запуска)" : "в конец очереди";
            ra.addFlashAttribute(n > 0 ? "info" : "error",
                    n > 0 ? "Добавлено в очередь (" + where + "): " + n : "Не выбрано ни одной записи");
        } catch (IllegalArgumentException | IllegalStateException e) {
            ra.addFlashAttribute("error", e.getMessage());
        }
        return "redirect:/schedule";
    }

    /** Массовая отмена выбранных галочками ожидающих записей. */
    @PostMapping("/schedule/bulk-cancel")
    public String bulkCancel(@RequestParam(name = "ids", required = false) List<Long> ids,
                             Principal user, RedirectAttributes ra) {
        int n = service.cancelMany(ids, user == null ? "system" : user.getName());
        ra.addFlashAttribute(n > 0 ? "info" : "error",
                n > 0 ? "Отменено ожидающих запусков: " + n : "Среди выбранных записей нет ожидающих запусков");
        return "redirect:/schedule";
    }

    /** Очистка истории завершённых, отменённых и упавших записей расписания (ожидающие записи не затрагиваются). */
    @PostMapping("/schedule/clear-history")
    public String clearHistory(Principal user, RedirectAttributes ra) {
        int n = service.clearHistory(user == null ? "system" : user.getName());
        ra.addFlashAttribute("info", "Очищено записей истории расписания: " + n);
        return "redirect:/schedule";
    }

    /** Повторная постановка уже проведённого (или идущего) прогона Run в очередь: в начало (после текущего) или в конец. */
    @PostMapping("/runs/{runId}/requeue")
    public String requeueRun(@PathVariable Long runId,
                             @RequestParam(defaultValue = "back") String position,
                             Principal user, RedirectAttributes ra) {
        try {
            var pos = "front".equalsIgnoreCase(position)
                    ? ScheduledRunService.QueuePosition.FRONT : ScheduledRunService.QueuePosition.BACK;
            var res = service.requeueRun(runId, pos, user == null ? "system" : user.getName());
            ra.addFlashAttribute("info", formatEnqueueMessage("Прогон #" + runId + " («" + res.title() + "») добавлен", res, pos));
            return "redirect:/schedule";
        } catch (IllegalArgumentException | IllegalStateException e) {
            ra.addFlashAttribute("error", e.getMessage());
            return "redirect:/runs/" + runId;
        }
    }

    private static String formatEnqueueMessage(String prefix, ScheduledRunService.EnqueueResult res,
                                               ScheduledRunService.QueuePosition pos) {
        String where = pos == ScheduledRunService.QueuePosition.FRONT
                ? "в начало очереди (после текущего запуска)"
                : "в конец очереди";
        String shifted = res.shiftedCount() > 0 ? ", сдвинуто ожидающих записей: " + res.shiftedCount() : "";
        return prefix + " " + where + " (#" + res.scheduleId() + " · старт " + new ReportFormat().dt(res.runAt()) + shifted + ")";
    }

    @PostMapping("/schedule/{id}/cancel")
    public String cancel(@PathVariable Long id, Principal user, RedirectAttributes ra) {
        if (service.cancel(id, user == null ? "system" : user.getName())) {
            ra.addFlashAttribute("info", "Запуск отменён");
        } else {
            ra.addFlashAttribute("error", "Запуск уже начат или завершён: отменить нельзя");
        }
        return "redirect:/schedule";
    }

    // ------------------------------------------------------------------ автопроверки (Prometheus -> SSH)

    @org.springframework.security.access.prepost.PreAuthorize("hasRole('ADMIN')")
    @PostMapping("/schedule/guards")
    public String saveGuard(@RequestParam(required = false) Long id,
                            @RequestParam String name,
                            @RequestParam(defaultValue = "false") boolean enabled,
                            @RequestParam String promql,
                            @RequestParam(defaultValue = "GT") String cmp,
                            @RequestParam String threshold,
                            @RequestParam(required = false) String unit,
                            @RequestParam(defaultValue = "BOTH") String runWhen,
                            @RequestParam String sshHost,
                            @RequestParam(defaultValue = "22") int sshPort,
                            @RequestParam Long sshCredentialId,
                            @RequestParam(defaultValue = "false") boolean useSudo,
                            @RequestParam String script,
                            @RequestParam(defaultValue = "120") int timeoutSec,
                            @RequestParam(defaultValue = "60") int cooldownSec,
                            @RequestParam(defaultValue = "false") boolean blockOnFail,
                            @RequestParam(required = false) Long promSourceId,
                            Principal user, RedirectAttributes ra) {
        String by = user == null ? "system" : user.getName();
        try {
            double thr;
            try {
                thr = Double.parseDouble(threshold.trim().replace(',', '.'));
            } catch (NumberFormatException e) {
                throw new IllegalArgumentException("Порог срабатывания должен быть числом");
            }
            var in = new ScheduleGuardStore.GuardInput(
                    name, enabled, promql, ScheduleGuardStore.Cmp.parse(cmp), thr,
                    unit == null ? "" : unit, ScheduleGuardStore.RunWhen.parse(runWhen),
                    sshHost, sshPort, sshCredentialId, useSudo, script, timeoutSec, cooldownSec, blockOnFail,
                    // старая форма не знает об источниках: при редактировании сохраняем выбранный ранее источник
                    promSourceId != null ? promSourceId : id == null ? null : guardService.get(id).promSourceId());
            if (id == null) {
                guardService.create(in, by);
                ra.addFlashAttribute("info", "Автопроверка «" + name.strip() + "» добавлена");
            } else {
                guardService.update(id, in, by);
                ra.addFlashAttribute("info", "Автопроверка «" + name.strip() + "» обновлена");
            }
        } catch (IllegalArgumentException | IllegalStateException e) {
            ra.addFlashAttribute("error", e.getMessage());
        }
        return "redirect:/schedule#guards";
    }

    @org.springframework.security.access.prepost.PreAuthorize("hasRole('ADMIN')")
    @PostMapping("/schedule/guards/{id}/toggle")
    public String toggleGuard(@PathVariable Long id, @RequestParam boolean enabled, Principal user, RedirectAttributes ra) {
        try {
            guardService.setEnabled(id, enabled, user == null ? "system" : user.getName());
            ra.addFlashAttribute("info", enabled ? "Автопроверка включена" : "Автопроверка выключена");
        } catch (IllegalArgumentException e) {
            ra.addFlashAttribute("error", e.getMessage());
        }
        return "redirect:/schedule#guards";
    }

    @org.springframework.security.access.prepost.PreAuthorize("hasRole('ADMIN')")
    @PostMapping("/schedule/guards/{id}/delete")
    public String deleteGuard(@PathVariable Long id, Principal user, RedirectAttributes ra) {
        try {
            guardService.delete(id, user == null ? "system" : user.getName());
            ra.addFlashAttribute("info", "Автопроверка удалена");
        } catch (IllegalArgumentException e) {
            ra.addFlashAttribute("error", e.getMessage());
        }
        return "redirect:/schedule#guards";
    }

    @org.springframework.security.access.prepost.PreAuthorize("hasRole('ADMIN')")
    @PostMapping("/schedule/guards/{id}/check")
    public String checkGuard(@PathVariable Long id, @RequestParam(defaultValue = "false") boolean runSsh,
                             Principal user, RedirectAttributes ra) {
        try {
            String by = user == null ? "system" : user.getName();
            var out = guardService.checkAndRun(id, runSsh, false, true, "manual:" + by);
            if (out.unconfirmedHostKey() != null) {
                putHostKeyPrompt(ra, out.unconfirmedHostKey());
                ra.addFlashAttribute("error", out.message());
            } else if (out.failed()) {
                ra.addFlashAttribute("error", "«" + out.guard().name() + "»: " + out.message());
            } else {
                ra.addFlashAttribute("info", "«" + out.guard().name() + "»: " + out.message());
            }
        } catch (IllegalArgumentException | IllegalStateException e) {
            ra.addFlashAttribute("error", e.getMessage());
        }
        return "redirect:/schedule#guards";
    }

    @org.springframework.security.access.prepost.PreAuthorize("hasRole('ADMIN')")
    @PostMapping("/schedule/guards/{id}/run-ssh")
    public String runGuardSsh(@PathVariable Long id, Principal user, RedirectAttributes ra) {
        try {
            String by = user == null ? "system" : user.getName();
            var out = guardService.checkAndRun(id, true, true, true, "manual_ssh:" + by);
            if (out.unconfirmedHostKey() != null) {
                putHostKeyPrompt(ra, out.unconfirmedHostKey());
                ra.addFlashAttribute("error", out.message());
            } else if (out.failed()) {
                ra.addFlashAttribute("error", "«" + out.guard().name() + "»: " + out.message());
            } else {
                ra.addFlashAttribute("info", "«" + out.guard().name() + "»: " + out.message());
            }
        } catch (IllegalArgumentException | IllegalStateException e) {
            ra.addFlashAttribute("error", e.getMessage());
        }
        return "redirect:/schedule#guards";
    }

    @org.springframework.security.access.prepost.PreAuthorize("hasRole('ADMIN')")
    @PostMapping("/schedule/guards/confirm-host-key")
    public String confirmGuardHostKey(@RequestParam String host, @RequestParam int port, @RequestParam String keyType,
                                      @RequestParam String fingerprint, @RequestParam String publicKey,
                                      Principal user, RedirectAttributes ra) {
        try {
            knownHosts.confirm(host, port, keyType, fingerprint, publicKey, user == null ? "system" : user.getName());
            ra.addFlashAttribute("info", "Ключ SSH хоста " + host + ":" + port + " подтверждён (" + fingerprint + "). Теперь можно запустить проверку повторно.");
        } catch (IllegalArgumentException | IllegalStateException e) {
            ra.addFlashAttribute("error", e.getMessage());
        }
        return "redirect:/schedule#guards";
    }

    @org.springframework.security.access.prepost.PreAuthorize("hasRole('ADMIN')")
    @PostMapping("/schedule/guards/test-promql")
    @org.springframework.web.bind.annotation.ResponseBody
    public Map<String, Object> testGuardPromql(@org.springframework.web.bind.annotation.RequestBody(required = false) Map<String, Object> body,
                                               @RequestParam(required = false) String promql,
                                               @RequestParam(required = false) String cmp,
                                               @RequestParam(required = false) String threshold,
                                               @RequestParam(required = false) String unit,
                                               @RequestParam(required = false) Long sourceId) {
        String effPromql = body != null && body.get("promql") != null ? String.valueOf(body.get("promql")) : (promql != null ? promql : "");
        String effCmp = body != null && body.get("cmp") != null ? String.valueOf(body.get("cmp")) : (cmp != null ? cmp : "GT");
        String effThreshold = body != null && body.get("threshold") != null ? String.valueOf(body.get("threshold")) : (threshold != null ? threshold : "0");
        String effUnit = body != null && body.get("unit") != null ? String.valueOf(body.get("unit")) : unit;
        Long effSourceId = sourceId;
        if (body != null) {
            Object rawSid = body.get("sourceId") != null ? body.get("sourceId") : body.get("promSourceId");
            if (rawSid instanceof Number n) {
                effSourceId = n.longValue();
            } else if (rawSid instanceof String s && !s.isBlank()) {
                try {
                    effSourceId = Long.parseLong(s.trim());
                } catch (NumberFormatException ignored) {
                }
            }
        }
        Map<String, Object> out = new LinkedHashMap<>();
        double thr;
        try {
            thr = Double.parseDouble(effThreshold.trim().replace(',', '.'));
        } catch (NumberFormatException e) {
            out.put("ok", false);
            out.put("error", "Порог срабатывания должен быть числом");
            return out;
        }
        ScheduleGuardStore.Cmp c;
        try {
            c = ScheduleGuardStore.Cmp.parse(effCmp);
        } catch (IllegalArgumentException e) {
            out.put("ok", false);
            out.put("error", e.getMessage());
            return out;
        }
        var res = guardService.testPromql(effPromql, c, thr, effUnit, effSourceId);
        out.put("ok", res.ok());
        out.put("triggered", res.triggered());
        out.put("worstValue", res.worstValue());
        out.put("formattedValue", res.formattedValue());
        out.put("worstSeries", res.worstSeries());
        out.put("thresholdText", res.thresholdText());
        out.put("message", res.message());
        out.put("error", res.error());
        List<Map<String, Object>> rows = new ArrayList<>();
        for (var sp : res.samples()) {
            Map<String, Object> r = new LinkedHashMap<>();
            r.put("series", sp.series());
            r.put("value", sp.value());
            r.put("formattedValue", sp.formattedValue());
            r.put("triggered", sp.triggered());
            rows.add(r);
        }
        out.put("samples", rows);
        return out;
    }

    @org.springframework.security.access.prepost.PreAuthorize("hasRole('ADMIN')")
    @PostMapping("/schedule/guards/test-ssh")
    @org.springframework.web.bind.annotation.ResponseBody
    public Map<String, Object> testGuardSsh(@org.springframework.web.bind.annotation.RequestBody(required = false) Map<String, Object> body,
                                            @RequestParam(required = false) String sshHost,
                                            @RequestParam(required = false) Integer sshPort,
                                            @RequestParam(required = false) Long sshCredentialId,
                                            @RequestParam(required = false) Boolean useSudo,
                                            @RequestParam(required = false) String script,
                                            @RequestParam(required = false) Integer timeoutSec,
                                            Principal user) {
        String effHost = body != null && body.get("sshHost") != null ? String.valueOf(body.get("sshHost")) : (sshHost != null ? sshHost : "");
        int effPort = sshPort != null ? sshPort : 22;
        if (body != null && body.get("sshPort") instanceof Number n) {
            effPort = n.intValue();
        } else if (body != null && body.get("sshPort") instanceof String s && !s.isBlank()) {
            try {
                effPort = Integer.parseInt(s.trim());
            } catch (NumberFormatException ignored) {
            }
        }
        Long effCredId = sshCredentialId;
        if (body != null && body.get("sshCredentialId") instanceof Number n) {
            effCredId = n.longValue();
        } else if (body != null && body.get("sshCredentialId") instanceof String s && !s.isBlank()) {
            try {
                effCredId = Long.parseLong(s.trim());
            } catch (NumberFormatException ignored) {
            }
        }
        boolean effSudo = body != null && body.get("useSudo") != null
                ? Boolean.parseBoolean(String.valueOf(body.get("useSudo")))
                : Boolean.TRUE.equals(useSudo);
        String effScript = body != null && body.get("script") != null ? String.valueOf(body.get("script")) : (script != null ? script : "");
        int effTimeout = timeoutSec != null ? timeoutSec : 120;
        if (body != null && body.get("timeoutSec") instanceof Number n) {
            effTimeout = n.intValue();
        } else if (body != null && body.get("timeoutSec") instanceof String s && !s.isBlank()) {
            try {
                effTimeout = Integer.parseInt(s.trim());
            } catch (NumberFormatException ignored) {
            }
        }
        String by = user == null ? "system" : user.getName();
        var res = guardService.testSsh(effHost, effPort, effCredId, effSudo, effScript, effTimeout, by);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", res.ok());
        out.put("exitCode", res.exitCode());
        out.put("durationMs", res.durationMs());
        out.put("stdout", res.stdout());
        out.put("stderr", res.stderr());
        out.put("message", res.message());
        out.put("error", res.error());
        List<Map<String, Object>> hostRows = new ArrayList<>();
        List<Map<String, Object>> unconfirmedKeys = new ArrayList<>();
        for (var hr : res.hosts()) {
            Map<String, Object> hm = new LinkedHashMap<>();
            hm.put("host", hr.host());
            hm.put("port", hr.port());
            hm.put("label", hr.label());
            hm.put("ok", hr.ok());
            hm.put("exitCode", hr.exitCode());
            hm.put("durationMs", hr.durationMs());
            hm.put("stdout", hr.stdout());
            hm.put("stderr", hr.stderr());
            hm.put("error", hr.error());
            if (hr.unconfirmedHostKey() != null) {
                var hk = hr.unconfirmedHostKey();
                Map<String, Object> hkm = new LinkedHashMap<>();
                hkm.put("host", hk.host());
                hkm.put("port", hk.port());
                hkm.put("keyType", hk.keyType());
                hkm.put("fingerprint", hk.fingerprint());
                hkm.put("publicKey", hk.publicKey());
                hm.put("hostKey", hkm);
                unconfirmedKeys.add(hkm);
            }
            hostRows.add(hm);
        }
        out.put("hosts", hostRows);
        out.put("hostKeys", unconfirmedKeys);
        if (!unconfirmedKeys.isEmpty()) {
            out.put("hostKey", unconfirmedKeys.get(0));
        }
        return out;
    }

    @org.springframework.security.access.prepost.PreAuthorize("hasRole('ADMIN')")
    @PostMapping("/schedule/guards/confirm-host-key-json")
    @org.springframework.web.bind.annotation.ResponseBody
    public Map<String, Object> confirmGuardHostKeyJson(@RequestParam String host, @RequestParam int port,
                                                       @RequestParam String keyType, @RequestParam String fingerprint,
                                                       @RequestParam String publicKey, Principal user) {
        Map<String, Object> out = new LinkedHashMap<>();
        try {
            knownHosts.confirm(host, port, keyType, fingerprint, publicKey, user == null ? "system" : user.getName());
            out.put("ok", true);
            out.put("message", "Ключ SSH хоста " + host + ":" + port + " подтверждён (" + fingerprint + ")");
        } catch (IllegalArgumentException | IllegalStateException e) {
            out.put("ok", false);
            out.put("error", e.getMessage());
        }
        return out;
    }

    private static void putHostKeyPrompt(RedirectAttributes ra, ru.k6lab.server.ssh.SshExceptions.HostKeyUnconfirmed hk) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("host", hk.host());
        m.put("port", hk.port());
        m.put("keyType", hk.keyType());
        m.put("fingerprint", hk.fingerprint());
        m.put("publicKey", hk.publicKey());
        ra.addFlashAttribute("guardHostKey", m);
    }
}
