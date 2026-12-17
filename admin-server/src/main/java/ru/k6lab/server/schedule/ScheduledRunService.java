package ru.k6lab.server.schedule;

import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import ru.k6lab.core.k6config.LiveControlPlan;
import ru.k6lab.server.audit.AuditService;
import ru.k6lab.server.generator.Generator;
import ru.k6lab.server.generator.GeneratorRepository;
import ru.k6lab.server.load.LoadService;
import ru.k6lab.server.load.RunPlan;
import ru.k6lab.server.load.RunPlanner;
import ru.k6lab.server.run.K6Flag;
import ru.k6lab.server.run.Run;
import ru.k6lab.server.run.RunService;
import ru.k6lab.server.script.ScriptService;
import ru.k6lab.server.secret.SecretService;
import ru.k6lab.server.settings.SettingsService;

import java.io.IOException;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;

/**
 * Запуск по расписанию: в назначенное время сервер создаёт обычный запуск с заданными переменными и интенсивностью по операциям.
 * Если генераторов в этот момент не хватает или запуск не создаётся, запись помечается ошибкой с причиной (в очередь запуск не ставится).
 */
@Service
public class ScheduledRunService {

    private static final Logger log = LoggerFactory.getLogger(ScheduledRunService.class);
    private static final Pattern ENV_NAME = Pattern.compile("[A-Za-z_][A-Za-z0-9_]*");
    /** Позже назначенного времени на столько запуск ещё стартует (сервер мог быть недоступен); дальше - пропуск. */
    static final Duration MAX_LATE = Duration.ofMinutes(2);
    static final Duration MIN_LEAD = Duration.ofSeconds(30);
    public static final double MIN_PCT = 1;
    public static final double MAX_PCT = 10_000;

    private final ScheduledRunStore store;
    private final RunService runs;
    private final RunPlanner planner;
    private final ScriptService scripts;
    private final GeneratorRepository generators;
    private final SecretService secrets;
    private final AuditService audit;
    private final LoadService load;
    private final ScheduleTimelineService timeline;
    private final SettingsService settings;
    private final ScheduleGuardService guards;

    /** Ключ настройки: значение «1» - планировщик на паузе. */
    public static final String PAUSED_KEY = "schedule.paused";
    /** Причина автоматической паузы (например, сработала блокирующая автопроверка). */
    public static final String PAUSE_REASON_KEY = "schedule.pause_reason";

    /** Защита от гонки между фоновым tick() и снятием паузы resume(). */
    private final Object schedulerLock = new Object();

    /** Отдельный пул для выполнения долгих SSH/PromQL автопроверок ScheduleGuard вне однопоточного tick(). */
    private static final String GUARD_IN_FLIGHT_MSG = "Запуск уже проходит предпусковые автопроверки";
    private final Set<Long> guardInFlight = ConcurrentHashMap.newKeySet();
    private final ExecutorService guardDispatchPool = createGuardDispatchPool();

    private static ThreadPoolExecutor createGuardDispatchPool() {
        ThreadPoolExecutor pool = new ThreadPoolExecutor(
                4, 4, 60L, TimeUnit.SECONDS, new LinkedBlockingQueue<>(64),
                r -> {
                    Thread t = new Thread(r, "scheduled-run-guard-dispatch");
                    t.setDaemon(true);
                    return t;
                });
        pool.allowCoreThreadTimeOut(true);
        return pool;
    }

    /** Результат снятия паузы планировщика: немедленно запущенный тест (если генераторы свободны) и число сдвинутых записей очереди. */
    public record ResumeResult(Long startedScheduleId, Long startedRunId, String startedName, int moved) {
    }

    /** Позиция при постановке запуска в очередь расписания: FRONT — в начало очереди (сразу после текущего запуска), BACK — в конец очереди. */
    public enum QueuePosition { FRONT, BACK }

    /** Режим размещения пакета профилей в расписании. */
    public enum BatchMode {
        /** После всех уже запланированных ожидающих записей (по умолчанию). */
        BACK,
        /** Сразу после текущего идущего теста со сдвигом существующей очереди ожидающих записей следом. */
        FRONT,
        /** В ближайшее свободное окно генераторов. */
        AUTO,
        /** Начиная с явно заданного времени {@code firstRunAt}. */
        AT_TIME
    }

    /** Элемент пакета планирования: скрипт, профиль нагрузки (null = базовая нагрузка скрипта), число повторов подряд и масштаб интенсивности (%). */
    public record BatchItemSpec(long scriptId, Long profileId, Integer repeatCount, Double intensityScalePct) {
    }

    /** Созданная запись расписания внутри пакета. */
    public record BatchScheduledItem(long scheduleId, long scriptId, String scriptName,
                                     Long profileId, String profileName,
                                     Instant runAt, int durationSec, List<Long> generatorIds) {
    }

    /** Итог пакетного планирования серии профилей. */
    public record BatchScheduleResult(List<BatchScheduledItem> items, int shiftedCount,
                                      Instant firstRunAt, Instant lastFinishAt) {
    }

    /** Результат постановки в очередь (или перемещения в очереди): id созданной/перемещённой записи, назначенное время и сколько других записей сдвинуто. */
    public record EnqueueResult(long scheduleId, Instant runAt, String title, int shiftedCount) {
    }

    public ScheduledRunService(ScheduledRunStore store, RunService runs, RunPlanner planner, ScriptService scripts,
                               GeneratorRepository generators, SecretService secrets, AuditService audit, LoadService load,
                               ScheduleTimelineService timeline, SettingsService settings, ScheduleGuardService guards) {
        this.settings = settings;
        this.guards = guards;
        this.load = load;
        this.timeline = timeline;
        this.store = store;
        this.runs = runs;
        this.planner = planner;
        this.scripts = scripts;
        this.generators = generators;
        this.secrets = secrets;
        this.audit = audit;
    }

    @PostConstruct
    void init() {
        store.failStarting();
    }

    @PreDestroy
    void destroy() {
        guardDispatchPool.shutdownNow();
    }

    /**
     * Планирует запуск. Всё проверяется сразу, чтобы ошибка была видна при планировании, а не в назначенный час.
     * env == null - переменные как в скрипте на момент запуска; иначе полный набор переменных этого запуска.
     */
    public long schedule(long scriptId, Instant runAt, List<Long> generatorIds, Integer count, Map<String, String> env,
                         Map<String, Double> intensityPct, String user) {
        return schedule(scriptId, runAt, generatorIds, count, env, intensityPct, null, user);
    }

    /** То же с профилем нагрузки: операции, сценарии и переменные берутся из профиля (profileId == null - нагрузка скрипта как сохранена). */
    public long schedule(long scriptId, Instant runAt, List<Long> generatorIds, Integer count, Map<String, String> env,
                         Map<String, Double> intensityPct, Long profileId, String user) {
        return schedule(scriptId, runAt, generatorIds, count, env, intensityPct, profileId, user, false);
    }

    /** Выполняет пакетную операцию планирования под общим замком планировщика (исключает гонку с tick/schedule/import). */
    <T> T withLock(java.util.function.Supplier<T> fn) {
        synchronized (schedulerLock) {
            return fn.get();
        }
    }

    /** shiftForward: если генераторы освободились раньше (ранняя остановка предыдущего запуска), запись переносится на более раннее время. */
    public long schedule(long scriptId, Instant runAt, List<Long> generatorIds, Integer count, Map<String, String> env,
                         Map<String, Double> intensityPct, Long profileId, String user, boolean shiftForward) {
        return schedule(scriptId, runAt, generatorIds, count, env, intensityPct, profileId, user, shiftForward, null, List.of());
    }

    public long schedule(long scriptId, Instant runAt, List<Long> generatorIds, Integer count, Map<String, String> env,
                         Map<String, Double> intensityPct, Long profileId, String user, boolean shiftForward,
                         Map<String, Object> liveControl, List<String> k6Flags) {
        synchronized (schedulerLock) {
            var script = scripts.get(scriptId);
            if (runAt != null && runAt.isBefore(Instant.now().plus(MIN_LEAD))) {
                throw new IllegalArgumentException("Время запуска должно быть в будущем, не раньше чем через " + MIN_LEAD.toSeconds() + " секунд");
            }
            List<Long> ids = generatorIds == null ? List.of() : generatorIds.stream().distinct().sorted().toList();
            int n = !ids.isEmpty() ? ids.size() : count == null ? script.getGeneratorCount() : count;
            if (n < 1) {
                throw new IllegalArgumentException("Число генераторов должно быть не меньше 1");
            }
            for (Long id : ids) {
                if (!generators.existsById(id)) {
                    throw new IllegalArgumentException("Генератор не найден");
                }
            }
            LoadService.BuiltLoad built = profileId == null ? null : load.fromProfile(scriptId, profileId);
            RunPlan plan = planner.plan(scriptId, n, built);
            if (!plan.ok()) {
                throw new IllegalArgumentException("Скрипт нельзя запустить: " + String.join("; ", plan.errors()));
            }
            Set<String> ops = new HashSet<>();
            plan.operations().forEach(o -> ops.add(o.getName()));
            Map<String, Double> pct = new LinkedHashMap<>();
            if (intensityPct != null) {
                intensityPct.forEach((op, v) -> {
                    if (!ops.contains(op)) {
                        throw new IllegalArgumentException("Операции «" + op + "» нет в нагрузке скрипта");
                    }
                    if (v == null || !Double.isFinite(v) || v < MIN_PCT || v > MAX_PCT) {
                        throw new IllegalArgumentException("Интенсивность операции «" + op + "»: от " + (int) MIN_PCT + " до " + (int) MAX_PCT + " %");
                    }
                    if (Math.abs(v - 100) > 1e-9) {
                        pct.put(op, v);
                    }
                });
            }
            Map<String, Object> cleanLive = normalizeLiveControl(liveControl, n, plan, pct);
            List<String> cleanFlags = normalizeK6Flags(k6Flags);
            Map<String, String> cleanEnv = env == null ? null : cleanEnv(env);
            if (cleanEnv != null) {
                secrets.requireExist(SecretService.referencedNames(cleanEnv));
            }
            int dur = plan.totalSec() > 0 ? plan.totalSec() : ScheduleTimelineService.FALLBACK_SEC;
            if (cleanLive != null) {
                dur = Math.max(60, dur);
            }
            ScheduleTimelineService.Snapshot snap = timeline.snapshot();
            applyInFlightGuardsToSnapshot(snap, Instant.now());
            if (runAt == null) {
                // время не выбрано: самое раннее, когда нужные генераторы свободны на весь запуск
                runAt = timeline.earliestSlot(snap, ids, n, dur, Instant.now().plus(MIN_LEAD).plusSeconds(30));
            }
            List<Long> storedGenIds;
            Integer storedGenCount;
            if (!ids.isEmpty()) {
                timeline.requireFree(snap, ids, runAt, dur);
                storedGenIds = ids;
                storedGenCount = null;
            } else {
                // Пуловый режим: бронируем свободные генераторы на таймлайне, сохраняя storedGenCount для динамической замены при старте
                storedGenIds = timeline.pickFree(snap, runAt, dur, n);
                storedGenCount = n;
            }
            long id = store.create(scriptId, script.getName(), runAt, user, storedGenIds, storedGenCount, cleanEnv, pct, profileId,
                    built == null ? null : built.profileName(), shiftForward, cleanLive, cleanFlags);
            audit.record("run.schedule", "script", scriptId, Map.of("scheduleId", id, "runAt", runAt.toString()));
            return id;
        }
    }

    /** Результат пакетного создания записи расписания (без повторного чтения из БД). */
    record BatchCreated(long id, Instant runAt, List<Long> generatorIds, int durationSec) {
    }

    /**
     * Быстрое планирование одного теста внутри пакета (импорт списка тестов или последовательная серия):
     * переиспользует общий {@link ScheduleTimelineService.Snapshot} и кэш {@link RunPlan}, обновляя занятость в памяти.
     */
    BatchCreated scheduleInBatch(ScheduleTimelineService.Snapshot snap, Map<String, RunPlan> planCache,
                                 Map<String, LoadService.BuiltLoad> builtCache,
                                 ru.k6lab.server.script.Script script, Instant runAt, Instant notBefore,
                                 List<Long> generatorIds, Integer count, Map<String, String> env,
                                 Long profileId, String user, boolean shiftForward) {
        return scheduleInBatch(snap, planCache, builtCache, script, runAt, notBefore,
                generatorIds, generatorIds != null && !generatorIds.isEmpty(), count, env, profileId, user, shiftForward);
    }

    BatchCreated scheduleInBatch(ScheduleTimelineService.Snapshot snap, Map<String, RunPlan> planCache,
                                 Map<String, LoadService.BuiltLoad> builtCache,
                                 ru.k6lab.server.script.Script script, Instant runAt, Instant notBefore,
                                 List<Long> generatorIds, boolean explicitHosts, Integer count, Map<String, String> env,
                                 Long profileId, String user, boolean shiftForward) {
        if (runAt != null && runAt.isBefore(Instant.now().plus(MIN_LEAD))) {
            throw new IllegalArgumentException("Время запуска должно быть в будущем, не раньше чем через " + MIN_LEAD.toSeconds() + " секунд");
        }
        List<Long> ids = generatorIds == null ? List.of() : generatorIds.stream().distinct().sorted().toList();
        int n = !ids.isEmpty() ? ids.size() : count == null ? script.getGeneratorCount() : count;
        if (n < 1) {
            throw new IllegalArgumentException("Число генераторов должно быть не меньше 1");
        }
        String builtKey = script.getId() + ":" + profileId;
        LoadService.BuiltLoad built = profileId == null ? null
                : builtCache.computeIfAbsent(builtKey, k -> load.fromProfile(script.getId(), profileId));
        String planKey = builtKey + ":" + n;
        RunPlan plan = planCache.computeIfAbsent(planKey, k -> planner.plan(script.getId(), n, built));
        if (!plan.ok()) {
            throw new IllegalArgumentException("Скрипт нельзя запустить: " + String.join("; ", plan.errors()));
        }
        Map<String, String> cleanEnv = env == null ? null : cleanEnv(env);
        if (cleanEnv != null) {
            secrets.requireExist(SecretService.referencedNames(cleanEnv));
        }
        int dur = plan.totalSec() > 0 ? plan.totalSec() : ScheduleTimelineService.FALLBACK_SEC;
        Instant slot = runAt != null ? runAt
                : timeline.earliestSlot(snap, ids, n, dur, notBefore != null ? notBefore : Instant.now().plus(MIN_LEAD).plusSeconds(30));
        List<Long> storedIds;
        Integer storedCount;
        if (!ids.isEmpty()) {
            timeline.requireFree(snap, ids, slot, dur);
            storedIds = ids;
            storedCount = explicitHosts ? null : n;
        } else {
            storedIds = timeline.pickFree(snap, slot, dur, n);
            storedCount = n;
        }
        long id = store.create(script.getId(), script.getName(), slot, user, storedIds, storedCount, cleanEnv, Map.of(), profileId,
                built == null ? null : built.profileName(), shiftForward);
        snap.book(id, storedIds, n, slot, dur);
        audit.record("run.schedule", "script", script.getId(), Map.of("scheduleId", id, "runAt", slot.toString()));
        return new BatchCreated(id, slot, storedIds, dur);
    }

    /** Элемент последовательной серии запусков (скрипт + опциональный профиль). */
    public record SequentialSpec(long scriptId, Long profileId) {
    }

    /**
     * Последовательное планирование серии тестов: каждый следующий тест стартует строго после окончания предыдущего
     * плюс пауза (не меньше {@link ScheduleTimelineService#TAIL_SEC}), даже если свободных генераторов больше, чем нужно.
     * Для последующих тестов с тем же или меньшим числом генераторов переиспользуются генераторы предыдущего теста,
     * чтобы сдвиг очереди ({@code shiftForward}) не запускал серию параллельно.
     * Всё или ничего: при ошибке на любом элементе уже созданные в этой серии записи отменяются.
     */
    public List<Long> scheduleSequential(List<SequentialSpec> items, Instant firstRunAt, Integer countOverride,
                                         int gapSec, boolean shiftForward, String user) {
        return scheduleSequential(items, firstRunAt, countOverride, gapSec, shiftForward, 1, user);
    }

    public List<Long> scheduleSequential(List<SequentialSpec> items, Instant firstRunAt, Integer countOverride,
                                         int gapSec, boolean shiftForward, int repeatCount, String user) {
        synchronized (schedulerLock) {
            if (items == null || items.isEmpty()) {
                throw new IllegalArgumentException("Список тестов для планирования пуст");
            }
            if (firstRunAt != null && firstRunAt.isBefore(Instant.now().plus(MIN_LEAD))) {
                throw new IllegalArgumentException("Время запуска должно быть в будущем, не раньше чем через " + MIN_LEAD.toSeconds() + " секунд");
            }
            if (countOverride != null && countOverride < 1) {
                throw new IllegalArgumentException("Число генераторов должно быть не меньше 1");
            }
            int reps = Math.max(1, Math.min(50, repeatCount));
            List<SequentialSpec> expanded;
            if (reps == 1) {
                expanded = items;
            } else {
                expanded = new ArrayList<>(items.size() * reps);
                for (SequentialSpec s : items) {
                    if (s != null) {
                        for (int r = 0; r < reps; r++) {
                            expanded.add(s);
                        }
                    }
                }
            }
            if (expanded.isEmpty()) {
                throw new IllegalArgumentException("Список тестов для планирования пуст");
            }
            int pauseSec = Math.max(ScheduleTimelineService.TAIL_SEC, Math.min(24 * 3600, gapSec));
            Instant now = Instant.now();
            Instant cursor = firstRunAt != null ? firstRunAt : now.plus(MIN_LEAD).plusSeconds(30);
            ScheduleTimelineService.Snapshot snap = timeline.snapshot();
            applyInFlightGuardsToSnapshot(snap, now);
            Map<String, RunPlan> planCache = new java.util.HashMap<>();
            Map<String, LoadService.BuiltLoad> builtCache = new java.util.HashMap<>();
            Map<String, Integer> profGenCache = new java.util.HashMap<>();
            Map<Long, ru.k6lab.server.script.Script> scriptCache = new java.util.HashMap<>();
            List<Long> created = new ArrayList<>();
            List<Long> prevBooked = List.of();
            try {
                for (SequentialSpec spec : expanded) {
                    var script = scriptCache.computeIfAbsent(spec.scriptId(), scripts::get);
                    int n;
                    if (countOverride != null) {
                        n = countOverride;
                    } else {
                        Integer profGens = spec.profileId() == null ? null
                                : profGenCache.computeIfAbsent(script.getId() + ":" + spec.profileId(),
                                k -> load.profileGeneratorCount(script.getId(), spec.profileId()));
                        n = (profGens != null && profGens >= 1) ? profGens : Math.max(1, script.getGeneratorCount());
                    }
                    List<Long> targetIds = !prevBooked.isEmpty() && n <= prevBooked.size() ? prevBooked.subList(0, n) : List.of();
                    boolean itemShift = shiftForward && (created.isEmpty() || !targetIds.isEmpty());
                    BatchCreated res = scheduleInBatch(snap, planCache, builtCache, script, null, cursor, targetIds, false, n,
                            null, spec.profileId(), user, itemShift);
                    created.add(res.id());
                    if (!res.generatorIds().isEmpty()) {
                        prevBooked = res.generatorIds();
                    }
                    cursor = res.runAt().plusSeconds((long) res.durationSec() + pauseSec);
                }
                return created;
            } catch (RuntimeException e) {
                created.forEach(id -> cancel(id, user));
                throw e;
            }
        }
    }

    /**
     * Пакетное планирование выбранных профилей (одного или нескольких скриптов) в едином порядке:
     * - {@link BatchMode#BACK}: ставит серию строго после всех ожидающих записей очереди;
     * - {@link BatchMode#FRONT}: ставит серию сразу после текущего идущего теста и автоматически сдвигает существующие ожидающие записи следом;
     * - {@link BatchMode#AUTO}: ставит серию в ближайшее свободное окно генераторов;
     * - {@link BatchMode#AT_TIME}: ставит серию начиная с {@code firstRunAt} (первый элемент фиксирован на заданном времени, следующие могут подтягиваться).
     * Всё или ничего: при любой ошибке все записи пакета откатываются.
     */
    public BatchScheduleResult scheduleBatch(List<BatchItemSpec> rawSpecs,
                                             BatchMode mode,
                                             Instant firstRunAt,
                                             List<Long> generatorIds,
                                             Integer countOverride,
                                             int gapSec,
                                             Double globalScalePct,
                                             Map<String, String> envOverride,
                                             boolean shiftForward,
                                             String user) {
        synchronized (schedulerLock) {
            if (rawSpecs == null || rawSpecs.isEmpty()) {
                throw new IllegalArgumentException("Выберите хотя бы один профиль для планирования");
            }
            BatchMode effectiveMode = mode == null ? BatchMode.BACK : mode;
            List<BatchItemSpec> expanded = new ArrayList<>();
            for (BatchItemSpec s : rawSpecs) {
                if (s == null) {
                    continue;
                }
                int reps = s.repeatCount() == null ? 1 : s.repeatCount();
                if (reps < 1 || reps > 20) {
                    throw new IllegalArgumentException("Число повторов одного профиля должно быть от 1 до 20");
                }
                for (int r = 0; r < reps; r++) {
                    expanded.add(new BatchItemSpec(s.scriptId(), s.profileId(), 1, s.intensityScalePct()));
                    if (expanded.size() > 200) {
                        throw new IllegalArgumentException("За один раз можно запланировать не более 200 прогонов");
                    }
                }
            }
            if (expanded.isEmpty()) {
                throw new IllegalArgumentException("Выберите хотя бы один профиль для планирования");
            }

            if (effectiveMode == BatchMode.AT_TIME) {
                if (firstRunAt == null) {
                    throw new IllegalArgumentException("Укажите дату и время старта серии");
                }
                if (firstRunAt.isBefore(Instant.now().plus(MIN_LEAD))) {
                    throw new IllegalArgumentException("Время запуска должно быть в будущем, не раньше чем через " + MIN_LEAD.toSeconds() + " секунд");
                }
            }
            if (countOverride != null && countOverride < 1) {
                throw new IllegalArgumentException("Число генераторов должно быть не меньше 1");
            }
            List<Long> explicitGenIds = new ArrayList<>();
            if (generatorIds != null) {
                for (Long gid : generatorIds) {
                    if (gid == null) {
                        continue;
                    }
                    if (!generators.existsById(gid)) {
                        throw new IllegalArgumentException("Генератор #" + gid + " не найден");
                    }
                    if (!explicitGenIds.contains(gid)) {
                        explicitGenIds.add(gid);
                    }
                }
                explicitGenIds.sort(Comparator.naturalOrder());
            }
            Map<String, String> cleanEnv = (envOverride == null || envOverride.isEmpty()) ? null : cleanEnv(envOverride);
            if (cleanEnv != null) {
                secrets.requireExist(SecretService.referencedNames(cleanEnv));
            }

            int pauseSec = Math.max(ScheduleTimelineService.TAIL_SEC, Math.min(24 * 3600, gapSec));
            Instant minStart = Instant.now().plus(MIN_LEAD).plusSeconds(30);
            List<ScheduledRunStore.Item> existingPendingToReflow;
            ScheduleTimelineService.Snapshot snap;
            Instant cursor;

            if (effectiveMode == BatchMode.FRONT) {
                existingPendingToReflow = store.active().stream()
                        .filter(it -> it.pending() && !guardInFlight.contains(it.id()))
                        .toList();
                snap = snapshotRunningWithInFlightGuards();
                cursor = minStart;
            } else {
                existingPendingToReflow = List.of();
                snap = timeline.snapshot();
                applyInFlightGuardsToSnapshot(snap, Instant.now());
                if (effectiveMode == BatchMode.AT_TIME) {
                    cursor = firstRunAt;
                } else if (effectiveMode == BatchMode.BACK) {
                    cursor = minStart;
                    List<ScheduledRunStore.Item> pending = store.active().stream()
                            .filter(ScheduledRunStore.Item::pending)
                            .toList();
                    for (ScheduledRunStore.Item it : pending) {
                        Instant itemEnd = it.runAt().plusSeconds((long) timeline.durationSecFor(it) + pauseSec);
                        if (itemEnd.isAfter(cursor)) {
                            cursor = itemEnd;
                        }
                    }
                } else {
                    cursor = minStart;
                }
            }

            Map<Long, ru.k6lab.server.script.Script> scriptCache = new java.util.HashMap<>();
            Map<String, LoadService.BuiltLoad> builtCache = new java.util.HashMap<>();
            Map<String, Integer> profGenCache = new java.util.HashMap<>();
            Map<String, RunPlan> planCache = new java.util.HashMap<>();
            List<BatchScheduledItem> created = new ArrayList<>(expanded.size());
            List<Long> prevBooked = List.of();

            try {
                for (BatchItemSpec spec : expanded) {
                    var script = scriptCache.computeIfAbsent(spec.scriptId(), scripts::get);
                    String builtKey = script.getId() + ":" + spec.profileId();
                    LoadService.BuiltLoad built = spec.profileId() == null ? null
                            : builtCache.computeIfAbsent(builtKey, k -> load.fromProfile(script.getId(), spec.profileId()));

                    int n;
                    if (!explicitGenIds.isEmpty()) {
                        n = explicitGenIds.size();
                    } else if (countOverride != null) {
                        n = countOverride;
                    } else {
                        Integer profGens = spec.profileId() == null ? null
                                : profGenCache.computeIfAbsent(builtKey, k -> load.profileGeneratorCount(script.getId(), spec.profileId()));
                        n = (profGens != null && profGens >= 1) ? profGens : Math.max(1, script.getGeneratorCount());
                    }

                    String planKey = builtKey + ":" + n;
                    RunPlan plan = planCache.computeIfAbsent(planKey, k -> planner.plan(script.getId(), n, built));
                    if (!plan.ok()) {
                        String label = built != null && built.profileName() != null
                                ? "«" + built.profileName() + "»" : "«" + script.getName() + "»";
                        throw new IllegalArgumentException("Профиль " + label + " нельзя запустить: " + String.join("; ", plan.errors()));
                    }

                    double scale = spec.intensityScalePct() != null ? spec.intensityScalePct()
                            : (globalScalePct != null ? globalScalePct : 100.0);
                    if (!Double.isFinite(scale) || scale < MIN_PCT || scale > MAX_PCT) {
                        throw new IllegalArgumentException("Масштаб интенсивности должен быть от " + (int) MIN_PCT + " до " + (int) MAX_PCT + " %");
                    }
                    Map<String, Double> pct = new LinkedHashMap<>();
                    if (Math.abs(scale - 100.0) > 1e-9) {
                        plan.operations().forEach(op -> pct.put(op.getName(), scale));
                    }

                    List<Long> targetIds;
                    if (!explicitGenIds.isEmpty()) {
                        targetIds = explicitGenIds;
                    } else if (!prevBooked.isEmpty() && n <= prevBooked.size()) {
                        targetIds = prevBooked.subList(0, n);
                    } else {
                        targetIds = List.of();
                    }

                    int dur = plan.totalSec() > 0 ? plan.totalSec() : ScheduleTimelineService.FALLBACK_SEC;
                    Instant slot = timeline.earliestSlot(snap, targetIds, n, dur, cursor);
                    List<Long> bookedIds;
                    Integer bookedCount;
                    if (!targetIds.isEmpty()) {
                        bookedIds = targetIds;
                        bookedCount = explicitGenIds.isEmpty() ? n : null;
                    } else {
                        bookedIds = timeline.pickFree(snap, slot, dur, n);
                        bookedCount = n;
                    }

                    // При AT_TIME первый элемент прибит к выбранному пользователем времени старта (например, 22:00),
                    // а следующие элементы пакета могут подтягиваться раньше при досрочной остановке предыдущего
                    boolean itemShift = shiftForward
                            && (effectiveMode != BatchMode.AT_TIME || !created.isEmpty())
                            && (created.isEmpty() || !targetIds.isEmpty() || !explicitGenIds.isEmpty());

                    String profName = built == null ? null : built.profileName();
                    long id = store.create(script.getId(), script.getName(), slot, user, bookedIds, bookedCount, cleanEnv, pct,
                            spec.profileId(), profName, itemShift);
                    snap.book(id, bookedIds, n, slot, dur);

                    created.add(new BatchScheduledItem(id, script.getId(), script.getName(),
                            spec.profileId(), profName, slot, dur, bookedIds));
                    if (!bookedIds.isEmpty()) {
                        prevBooked = bookedIds;
                    }
                    cursor = slot.plusSeconds((long) dur + pauseSec);
                }

                int shifted = 0;
                if (effectiveMode == BatchMode.FRONT && !existingPendingToReflow.isEmpty()) {
                    Map<Long, Instant> endByGen = new HashMap<>();
                    Instant poolBarrier = minStart;
                    if (!explicitGenIds.isEmpty()) {
                        for (Long gid : explicitGenIds) {
                            endByGen.put(gid, cursor);
                        }
                    } else {
                        poolBarrier = cursor;
                    }
                    shifted = reflowItemsInSnapshot(snap, existingPendingToReflow, minStart, endByGen, poolBarrier, true);
                }

                BatchScheduledItem first = created.get(0);
                BatchScheduledItem last = created.get(created.size() - 1);
                Instant lastFinishAt = last.runAt().plusSeconds(last.durationSec());
                audit.record("run.schedule_batch", "schedule", 0L, Map.of(
                        "count", created.size(),
                        "mode", effectiveMode.name(),
                        "firstRunAt", first.runAt().toString(),
                        "lastFinishAt", lastFinishAt.toString(),
                        "shifted", shifted,
                        "by", String.valueOf(user)
                ));
                return new BatchScheduleResult(created, shifted, first.runAt(), lastFinishAt);
            } catch (RuntimeException e) {
                created.forEach(it -> cancel(it.scheduleId(), user));
                throw e;
            }
        }
    }

    /** Переменные: имена как у переменных окружения, значения - строки. Пустая карта нормализуется в null (чтобы не стирать env скрипта/профиля). */
    static Map<String, String> cleanEnv(Map<String, String> env) {
        if (env == null || env.isEmpty()) {
            return null;
        }
        Map<String, String> out = new LinkedHashMap<>();
        env.forEach((k, v) -> {
            String name = k == null ? "" : k.strip();
            if (!ENV_NAME.matcher(name).matches()) {
                throw new IllegalArgumentException("Недопустимое имя переменной «" + name + "»: буквы, цифры и _, не с цифры");
            }
            out.put(name, v == null ? "" : v);
        });
        return out.isEmpty() ? null : out;
    }

    public boolean cancel(long id, String user) {
        boolean ok = store.cancel(id);
        if (ok) {
            audit.record("run.schedule_cancel", "scheduled_run", id, Map.of("by", String.valueOf(user)));
        }
        return ok;
    }

    public List<ScheduledRunStore.Item> active() {
        return store.active();
    }

    public List<ScheduledRunStore.Item> recentHistory(int limit) {
        return store.recentHistory(limit);
    }

    public List<ScheduledRunStore.Item> recent() {
        return store.recentCombined(100);
    }

    public List<ScheduledRunStore.Item> pendingOf(long scriptId) {
        return store.pendingOfScript(scriptId);
    }

    /**
     * Повторно ставит в очередь запись расписания (завершённую, упавшую, отменённую или ожидающую) с сохранением всех её параметров
     * (скрипт, профиль, генераторы, переменные, масштаб интенсивности):
     * - {@link QueuePosition#FRONT} — в самое начало очереди (сразу после текущего выполняющегося теста или через 1 мин, если сейчас ничего не идёт),
     *   автоматически сдвигая все остальные ожидающие записи следом;
     * - {@link QueuePosition#BACK} — в конец очереди (после всех уже запланированных ожидающих тестов).
     */
    public EnqueueResult requeueScheduleItem(long sourceScheduleId, QueuePosition position, String user) {
        ScheduledRunStore.Item src = store.find(sourceScheduleId)
                .orElseThrow(() -> new IllegalArgumentException("Запись расписания #" + sourceScheduleId + " не найдена"));
        if (src.profileId() == null && src.profileName() != null && !src.profileName().isBlank()) {
            throw new IllegalArgumentException("Профиль нагрузки не найден: «" + src.profileName() + "» (был удалён)");
        }
        List<Long> reqGenIds = src.generatorCount() != null ? List.of() : src.generatorIds();
        return enqueueParams(src.scriptId(), src.profileId(), reqGenIds, src.generatorCount(),
                src.env(), src.intensity(), position, user, src.liveControl(), src.k6Flags());
    }

    /**
     * Повторно ставит в очередь уже проведённый (или идущий) прогон {@link Run} по его id:
     * переносит скрипт, профиль нагрузки, генераторы и переменные/интенсивность/живой режим/флаги k6
     * в начало очереди (сразу после текущего запуска) или в конец очереди.
     */
    public EnqueueResult requeueRun(long runId, QueuePosition position, String user) {
        Run run = runs.get(runId);
        if (run.getScriptId() == null) {
            throw new IllegalArgumentException("У запуска #" + runId + " не указан скрипт");
        }
        Map<String, Object> req = run.getRequest() == null ? Map.of() : run.getRequest();
        Long scheduleId = toLong(req.get("scheduleId"));
        if (scheduleId != null) {
            var fromSched = store.find(scheduleId);
            if (fromSched.isPresent()) {
                ScheduledRunStore.Item s = fromSched.get();
                if (s.profileId() == null && s.profileName() != null && !s.profileName().isBlank()) {
                    throw new IllegalArgumentException("Профиль нагрузки не найден: «" + s.profileName() + "» (был удалён)");
                }
                List<Long> reqGenIds = s.generatorCount() != null ? List.of() : s.generatorIds();
                return enqueueParams(run.getScriptId(), s.profileId(), reqGenIds, s.generatorCount(),
                        s.env(), s.intensity(), position, user, s.liveControl(), s.k6Flags());
            }
        }
        Long profileId = toLong(req.get("loadProfileId"));
        boolean poolMode = Boolean.TRUE.equals(req.get("poolMode"));
        Integer reqGenCount = req.get("generatorCount") instanceof Number gn && gn.intValue() >= 1 ? gn.intValue() : null;
        List<Long> genIds = new ArrayList<>(runs.generatorsOf(runId).stream()
                .map(ru.k6lab.server.run.RunGenerator::getGeneratorId)
                .filter(java.util.Objects::nonNull)
                .distinct().sorted().toList());
        if (genIds.isEmpty() && req.get("generators") instanceof List<?> sel) {
            for (Object item : sel) {
                if (item instanceof Map<?, ?> m && m.get("id") instanceof Number num) {
                    long gid = num.longValue();
                    if (!genIds.contains(gid)) {
                        genIds.add(gid);
                    }
                }
            }
            genIds.sort(Comparator.naturalOrder());
        }
        boolean explicitHosts = !poolMode && !genIds.isEmpty();
        List<Long> reqGenIds = explicitHosts ? genIds : List.of();
        Integer count = explicitHosts
                ? genIds.size()
                : (reqGenCount != null ? reqGenCount : (!genIds.isEmpty() ? genIds.size() : scripts.get(run.getScriptId()).getGeneratorCount()));
        Map<String, String> snapEnv = runs.snapshot(run).env();
        Map<String, String> preservedEnv = (snapEnv == null || snapEnv.isEmpty()) ? null : new LinkedHashMap<>(snapEnv);
        Map<String, Double> preservedIntensity = extractIntensityFromRequest(req);
        Map<String, Object> preservedLive = extractLiveControlFromRequest(req);
        List<String> preservedFlags = extractFlagsFromRequest(req);
        return enqueueParams(run.getScriptId(), profileId, reqGenIds, count, preservedEnv, preservedIntensity, position, user,
                preservedLive, preservedFlags);
    }

    private static Long toLong(Object val) {
        if (val instanceof Number n) {
            return n.longValue();
        }
        if (val instanceof String s && !s.isBlank()) {
            try {
                return Long.parseLong(s.trim());
            } catch (NumberFormatException ignored) {
                return null;
            }
        }
        return null;
    }

    /**
     * Перемещает уже ожидающую запись расписания (PENDING) в начало очереди (после текущего теста) или в самый конец очереди.
     */
    public EnqueueResult movePending(long scheduleId, QueuePosition position, String user) {
        synchronized (schedulerLock) {
            if (guardInFlight.contains(scheduleId)) {
                throw new IllegalStateException(GUARD_IN_FLIGHT_MSG);
            }
            ScheduledRunStore.Item target = store.find(scheduleId)
                    .orElseThrow(() -> new IllegalArgumentException("Запись расписания #" + scheduleId + " не найдена"));
            if (!target.pending()) {
                throw new IllegalArgumentException("Запись #" + scheduleId + " уже не ожидает в очереди");
            }
            List<ScheduledRunStore.Item> pending = new ArrayList<>(store.active().stream()
                    .filter(it -> it.pending() && !guardInFlight.contains(it.id()))
                    .toList());
            pending.removeIf(i -> i.id() == scheduleId);
            if (position == QueuePosition.FRONT) {
                pending.add(0, target);
            } else {
                pending.add(target);
            }
            int shifted = reflowPendingOrder(pending);
            ScheduledRunStore.Item updated = store.find(scheduleId).orElse(target);
            String title = updated.profileName() == null || updated.profileName().isBlank()
                    ? updated.scriptName() : updated.scriptName() + " · " + updated.profileName();
            audit.record("run.schedule_move", "scheduled_run", scheduleId,
                    Map.of("position", position.name(), "runAt", updated.runAt().toString(), "shifted", shifted, "by", String.valueOf(user)));
            return new EnqueueResult(scheduleId, updated.runAt(), title, Math.max(0, shifted - 1));
        }
    }

    /**
     * Ставит тест с указанными параметрами в начало очереди (FRONT — сразу после текущего идущего теста, сдвигая остальные)
     * или в конец очереди (BACK — после всех ожидающих записей).
     */
    public EnqueueResult enqueueParams(long scriptId, Long profileId, List<Long> generatorIds, Integer count,
                                       Map<String, String> env, Map<String, Double> intensityPct,
                                       QueuePosition position, String user) {
        return enqueueParams(scriptId, profileId, generatorIds, count, env, intensityPct, position, user, null, List.of());
    }

    public EnqueueResult enqueueParams(long scriptId, Long profileId, List<Long> generatorIds, Integer count,
                                       Map<String, String> env, Map<String, Double> intensityPct,
                                       QueuePosition position, String user,
                                       Map<String, Object> liveControl, List<String> k6Flags) {
        synchronized (schedulerLock) {
            var script = scripts.get(scriptId);
            Long validProfileId = profileId;
            LoadService.BuiltLoad built = validProfileId == null ? null : load.fromProfile(scriptId, validProfileId);
            List<Long> validGenIds = new ArrayList<>();
            if (generatorIds != null) {
                for (Long gid : generatorIds) {
                    if (gid == null) {
                        continue;
                    }
                    if (!generators.existsById(gid)) {
                        throw new IllegalArgumentException("Генератор #" + gid + " не найден");
                    }
                    if (!validGenIds.contains(gid)) {
                        validGenIds.add(gid);
                    }
                }
                validGenIds.sort(Comparator.naturalOrder());
            }
            int n = !validGenIds.isEmpty() ? validGenIds.size()
                    : (count != null && count >= 1 ? count : Math.max(1, script.getGeneratorCount()));
            RunPlan plan = planner.plan(scriptId, n, built);
            if (!plan.ok()) {
                throw new IllegalArgumentException("Скрипт нельзя запустить: " + String.join("; ", plan.errors()));
            }
            Set<String> ops = new HashSet<>();
            plan.operations().forEach(o -> ops.add(o.getName()));
            Map<String, Double> pct = new LinkedHashMap<>();
            if (intensityPct != null) {
                intensityPct.forEach((op, v) -> {
                    if (!ops.contains(op)) {
                        throw new IllegalArgumentException("Операции «" + op + "» нет в нагрузке скрипта");
                    }
                    if (v == null || !Double.isFinite(v) || v < MIN_PCT || v > MAX_PCT) {
                        throw new IllegalArgumentException("Интенсивность операции «" + op + "»: от " + (int) MIN_PCT + " до " + (int) MAX_PCT + " %");
                    }
                    if (Math.abs(v - 100) > 1e-9) {
                        pct.put(op, v);
                    }
                });
            }
            Map<String, Object> cleanLive = normalizeLiveControl(liveControl, n, plan, pct);
            List<String> cleanFlags = normalizeK6Flags(k6Flags);
            Map<String, String> cleanEnv = env == null ? null : cleanEnv(env);
            if (cleanEnv != null) {
                secrets.requireExist(SecretService.referencedNames(cleanEnv));
            }
            int dur = plan.totalSec() > 0 ? plan.totalSec() : ScheduleTimelineService.FALLBACK_SEC;
            if (cleanLive != null) {
                dur = Math.max(60, dur);
            }
            String title = built == null || built.profileName() == null || built.profileName().isBlank()
                    ? script.getName() : script.getName() + " · " + built.profileName();

            if (position == QueuePosition.BACK) {
                Instant now = Instant.now();
                ScheduleTimelineService.Snapshot snap = timeline.snapshot();
                applyInFlightGuardsToSnapshot(snap, now);
                Instant notBefore = now.plus(MIN_LEAD).plusSeconds(30);
                List<ScheduledRunStore.Item> pending = store.active().stream()
                        .filter(ScheduledRunStore.Item::pending)
                        .toList();
                for (ScheduledRunStore.Item it : pending) {
                    if (!validGenIds.isEmpty() && !it.generatorIds().isEmpty()
                            && java.util.Collections.disjoint(validGenIds, it.generatorIds())) {
                        continue;
                    }
                    Instant effRunAt = guardInFlight.contains(it.id()) && now.isAfter(it.runAt()) ? now : it.runAt();
                    Instant itemEnd = effRunAt.plusSeconds((long) timeline.durationSecFor(it) + ScheduleTimelineService.TAIL_SEC);
                    if (itemEnd.isAfter(notBefore)) {
                        notBefore = itemEnd;
                    }
                }
                Instant slot = timeline.earliestSlot(snap, validGenIds, n, dur, notBefore);
                List<Long> storedIds;
                Integer storedCount;
                if (!validGenIds.isEmpty()) {
                    storedIds = validGenIds;
                    storedCount = null;
                } else {
                    storedIds = timeline.pickFree(snap, slot, dur, n);
                    storedCount = n;
                }
                long id = store.create(scriptId, script.getName(), slot, user, storedIds, storedCount, cleanEnv, pct,
                        validProfileId, built == null ? null : built.profileName(), true, cleanLive, cleanFlags);
                audit.record("run.schedule", "script", scriptId,
                        Map.of("scheduleId", id, "runAt", slot.toString(), "position", "BACK"));
                return new EnqueueResult(id, slot, title, 0);
            }

            // QueuePosition.FRONT: ставим первым сразу после текущего идущего теста и сдвигаем пересекающиеся ожидающие записи следом
            List<ScheduledRunStore.Item> existingPending = store.active().stream()
                    .filter(it -> it.pending() && !guardInFlight.contains(it.id()))
                    .toList();
            ScheduleTimelineService.Snapshot snap = snapshotRunningWithInFlightGuards();
            Instant earliest = Instant.now().plus(MIN_LEAD).plusSeconds(30);
            Instant firstSlot = timeline.earliestSlot(snap, validGenIds, n, dur, earliest);
            List<Long> storedIds;
            Integer storedCount;
            if (!validGenIds.isEmpty()) {
                storedIds = validGenIds;
                storedCount = null;
            } else {
                storedIds = timeline.pickFree(snap, firstSlot, dur, n);
                storedCount = n;
            }
            long newId = store.create(scriptId, script.getName(), firstSlot, user, storedIds, storedCount, cleanEnv, pct,
                    validProfileId, built == null ? null : built.profileName(), true, cleanLive, cleanFlags);
            snap.book(newId, storedIds, n, firstSlot, dur);

            Instant firstEnd = firstSlot.plusSeconds((long) dur + ScheduleTimelineService.TAIL_SEC);
            Map<Long, Instant> endByGen = new HashMap<>();
            Instant poolBarrier = earliest;
            if (!storedIds.isEmpty()) {
                for (Long gid : storedIds) {
                    endByGen.put(gid, firstEnd);
                }
            } else {
                poolBarrier = firstEnd;
            }
            int shifted = reflowItemsInSnapshot(snap, existingPending, earliest, endByGen, poolBarrier, true);
            audit.record("run.schedule", "script", scriptId,
                    Map.of("scheduleId", newId, "runAt", firstSlot.toString(), "position", "FRONT", "shifted", shifted));
            return new EnqueueResult(newId, firstSlot, title, shifted);
        }
    }

    /**
     * Перемещает уже ожидающую запись расписания (PENDING) на один шаг вверх ({@code delta = -1}) или вниз ({@code delta = +1})
     * в очереди ожидающих тестов, пересчитывая время старта всей очереди.
     */
    public EnqueueResult stepPending(long scheduleId, int delta, String user) {
        synchronized (schedulerLock) {
            if (guardInFlight.contains(scheduleId)) {
                throw new IllegalStateException(GUARD_IN_FLIGHT_MSG);
            }
            ScheduledRunStore.Item target = store.find(scheduleId)
                    .orElseThrow(() -> new IllegalArgumentException("Запись расписания #" + scheduleId + " не найдена"));
            if (!target.pending()) {
                throw new IllegalArgumentException("Запись #" + scheduleId + " уже не ожидает в очереди");
            }
            List<ScheduledRunStore.Item> pending = new ArrayList<>(store.active().stream()
                    .filter(it -> it.pending() && !guardInFlight.contains(it.id()))
                    .toList());
            int idx = -1;
            for (int i = 0; i < pending.size(); i++) {
                if (pending.get(i).id() == scheduleId) {
                    idx = i;
                    break;
                }
            }
            String title = target.profileName() == null || target.profileName().isBlank()
                    ? target.scriptName() : target.scriptName() + " · " + target.profileName();
            if (idx < 0) {
                return new EnqueueResult(scheduleId, target.runAt(), title, 0);
            }
            int nextIdx = Math.max(0, Math.min(pending.size() - 1, idx + delta));
            if (nextIdx == idx) {
                return new EnqueueResult(scheduleId, target.runAt(), title, 0);
            }
            ScheduledRunStore.Item removed = pending.remove(idx);
            pending.add(nextIdx, removed);
            int shifted = reflowPendingOrder(pending);
            ScheduledRunStore.Item updated = store.find(scheduleId).orElse(target);
            audit.record("run.schedule_step", "scheduled_run", scheduleId,
                    Map.of("delta", delta, "newIndex", nextIdx + 1, "runAt", updated.runAt().toString(), "by", String.valueOf(user)));
            return new EnqueueResult(scheduleId, updated.runAt(), title, shifted);
        }
    }

    /**
     * Устанавливает произвольный порядок ожидающих записей расписания (например, после Drag & Drop в таблице очереди)
     * и пересчитывает времена их старта без наложений с паузой 5 минут.
     */
    public int reorderPending(List<Long> orderedIds, String user) {
        synchronized (schedulerLock) {
            if (orderedIds != null) {
                for (Long id : orderedIds) {
                    if (id != null && guardInFlight.contains(id)) {
                        throw new IllegalStateException(GUARD_IN_FLIGHT_MSG);
                    }
                }
            }
            List<ScheduledRunStore.Item> current = store.active().stream()
                    .filter(it -> it.pending() && !guardInFlight.contains(it.id()))
                    .toList();
            if (current.size() <= 1 || orderedIds == null || orderedIds.isEmpty()) {
                return 0;
            }
            Map<Long, ScheduledRunStore.Item> byId = new LinkedHashMap<>();
            current.forEach(i -> byId.put(i.id(), i));
            List<ScheduledRunStore.Item> ordered = new ArrayList<>(current.size());
            Set<Long> seen = new HashSet<>();
            for (Long id : orderedIds) {
                if (id != null && byId.containsKey(id) && seen.add(id)) {
                    ordered.add(byId.get(id));
                }
            }
            for (ScheduledRunStore.Item item : current) {
                if (seen.add(item.id())) {
                    ordered.add(item);
                }
            }
            int shifted = reflowPendingOrder(ordered);
            audit.record("run.schedule_reorder", "schedule", 0L,
                    Map.of("count", ordered.size(), "shifted", shifted, "by", String.valueOf(user)));
            return shifted;
        }
    }

    /**
     * Немедленно запускает выбранную ожидающую запись расписания (если её генераторы свободны прямо сейчас)
     * и сдвигает остальные ожидающие записи следом.
     */
    public ResumeResult startNow(long scheduleId, String user) {
        synchronized (schedulerLock) {
            if (guardInFlight.contains(scheduleId)) {
                throw new IllegalStateException(GUARD_IN_FLIGHT_MSG);
            }
            ScheduledRunStore.Item target = store.find(scheduleId)
                    .orElseThrow(() -> new IllegalArgumentException("Запись расписания #" + scheduleId + " не найдена"));
            if (!target.pending()) {
                throw new IllegalArgumentException("Запись #" + scheduleId + " уже не ожидает в очереди");
            }
            if (!canStartNow(target)) {
                throw new IllegalStateException("Нужные генераторы сейчас заняты активным запуском или недоступны — дождитесь окончания текущего теста или поставьте запись в начало очереди");
            }
            runs.blockReason().ifPresent(reason -> {
                throw new IllegalStateException(reason);
            });
            if (!guardInFlight.add(scheduleId)) {
                throw new IllegalStateException(GUARD_IN_FLIGHT_MSG);
            }
        }
        try {
            ScheduleGuardService.BeforeStartResult guardRes = guards.runBeforeStartGuards(scheduleId);
            if (guardRes.blocked()) {
                throw new IllegalStateException("Запуск остановлен автопроверкой: " + guardRes.reason());
            }
            synchronized (schedulerLock) {
                ScheduledRunStore.Item fresh = store.find(scheduleId)
                        .orElseThrow(() -> new IllegalArgumentException("Запись расписания #" + scheduleId + " не найдена"));
                if (!fresh.pending()) {
                    throw new IllegalArgumentException("Запись #" + scheduleId + " уже не ожидает в очереди");
                }
                if (!canStartNow(fresh)) {
                    throw new IllegalStateException("Нужные генераторы сейчас заняты активным запуском или недоступны — дождитесь окончания текущего теста или поставьте запись в начало очереди");
                }
                runs.blockReason().ifPresent(reason -> {
                    throw new IllegalStateException(reason);
                });
                Instant now = Instant.now();
                store.reschedule(fresh.id(), now);
                if (!store.claim(fresh.id())) {
                    throw new IllegalStateException("Запись #" + scheduleId + " уже захвачена другим потоком");
                }
                guardInFlight.remove(scheduleId);
                ScheduledRunStore.Item claimed = store.find(fresh.id()).orElse(fresh);
                startOne(claimed, true, null);
                ScheduledRunStore.Item after = store.find(fresh.id()).orElse(claimed);
                if (after.status() != ScheduledRunStore.Status.STARTED || after.runId() == null) {
                    throw new IllegalStateException(after.error() != null ? after.error() : "Не удалось запустить тест");
                }
                int targetDur = timeline.durationSecFor(fresh);
                Instant afterTarget = now.plusSeconds((long) targetDur + ScheduleTimelineService.TAIL_SEC);
                List<ScheduledRunStore.Item> remaining = store.active().stream()
                        .filter(it -> it.pending() && !guardInFlight.contains(it.id()))
                        .toList();
                ScheduleTimelineService.Snapshot snap = snapshotRunningWithInFlightGuards();
                Instant floor = Instant.now().plus(MIN_LEAD).plusSeconds(30);
                Map<Long, Instant> endByGen = new HashMap<>();
                Instant poolBarrier = floor;
                if (!fresh.generatorIds().isEmpty()) {
                    for (Long gid : fresh.generatorIds()) {
                        endByGen.put(gid, afterTarget);
                    }
                } else {
                    poolBarrier = afterTarget;
                }
                int moved = reflowItemsInSnapshot(snap, remaining, floor, endByGen, poolBarrier, false);
                String title = fresh.profileName() == null || fresh.profileName().isBlank()
                        ? fresh.scriptName() : fresh.scriptName() + " · " + fresh.profileName();
                audit.record("run.schedule_start_now", "scheduled_run", scheduleId,
                        Map.of("runId", after.runId(), "moved", moved, "by", String.valueOf(user)));
                return new ResumeResult(scheduleId, after.runId(), title, moved);
            }
        } finally {
            guardInFlight.remove(scheduleId);
        }
    }

    /** Отменяет все ожидающие записи расписания (без ограничения в 100 записей). */
    public int cancelAllPending(String user) {
        synchronized (schedulerLock) {
            int n = 0;
            for (ScheduledRunStore.Item item : store.active()) {
                if (item.pending() && cancel(item.id(), user)) {
                    n++;
                }
            }
            return n;
        }
    }

    /** Массовая отмена выбранных ожидающих записей расписания. */
    public int cancelMany(List<Long> ids, String user) {
        if (ids == null || ids.isEmpty()) {
            return 0;
        }
        synchronized (schedulerLock) {
            int n = 0;
            for (Long id : ids) {
                if (id != null && cancel(id, user)) {
                    n++;
                }
            }
            return n;
        }
    }

    private record PreparedRequeue(ru.k6lab.server.script.Script script, Long profileId, LoadService.BuiltLoad built,
                                   List<Long> validGenIds, int n, int dur,
                                   Map<String, String> cleanEnv, Map<String, Double> pct,
                                   Map<String, Object> cleanLive, List<String> cleanFlags) {
    }

    /** Массовая повторная постановка списка записей расписания в начало (после текущего) или в конец очереди с сохранением их взаимного порядка. */
    public int requeueMany(List<Long> ids, QueuePosition position, String user) {
        if (ids == null || ids.isEmpty()) {
            return 0;
        }
        synchronized (schedulerLock) {
            List<ScheduledRunStore.Item> sources = new ArrayList<>(ids.size());
            for (Long id : ids) {
                if (id != null) {
                    store.find(id).ifPresent(sources::add);
                }
            }
            if (sources.isEmpty()) {
                return 0;
            }

            Set<Long> existingGenIds = new HashSet<>();
            for (Generator g : generators.findAll()) {
                if (g.getId() != null) {
                    existingGenIds.add(g.getId());
                }
            }
            Map<Long, ru.k6lab.server.script.Script> scriptCache = new HashMap<>();
            Map<String, LoadService.BuiltLoad> builtCache = new HashMap<>();
            Map<String, RunPlan> planCache = new HashMap<>();
            List<PreparedRequeue> prepared = new ArrayList<>(sources.size());

            for (ScheduledRunStore.Item src : sources) {
                if (src.profileId() == null && src.profileName() != null && !src.profileName().isBlank()) {
                    throw new IllegalArgumentException("Профиль нагрузки не найден: «" + src.profileName() + "» (был удалён)");
                }
                List<Long> reqGenIds = src.generatorCount() != null ? List.of() : src.generatorIds();
                List<Long> validGenIds = new ArrayList<>();
                if (reqGenIds != null) {
                    for (Long gid : reqGenIds) {
                        if (gid == null) {
                            continue;
                        }
                        if (!existingGenIds.contains(gid)) {
                            throw new IllegalArgumentException("Генератор #" + gid + " не найден");
                        }
                        if (!validGenIds.contains(gid)) {
                            validGenIds.add(gid);
                        }
                    }
                    validGenIds.sort(Comparator.naturalOrder());
                }
                var script = scriptCache.computeIfAbsent(src.scriptId(), scripts::get);
                String builtKey = src.scriptId() + ":" + src.profileId();
                LoadService.BuiltLoad built = src.profileId() == null ? null
                        : builtCache.computeIfAbsent(builtKey, k -> load.fromProfile(src.scriptId(), src.profileId()));
                int n = !validGenIds.isEmpty() ? validGenIds.size()
                        : (src.generatorCount() != null && src.generatorCount() >= 1 ? src.generatorCount() : Math.max(1, script.getGeneratorCount()));
                String planKey = builtKey + ":" + n;
                RunPlan plan = planCache.computeIfAbsent(planKey, k -> planner.plan(src.scriptId(), n, built));
                if (!plan.ok()) {
                    throw new IllegalArgumentException("Скрипт нельзя запустить: " + String.join("; ", plan.errors()));
                }
                Set<String> ops = new HashSet<>();
                plan.operations().forEach(o -> ops.add(o.getName()));
                Map<String, Double> pct = new LinkedHashMap<>();
                if (src.intensity() != null) {
                    src.intensity().forEach((op, v) -> {
                        if (!ops.contains(op)) {
                            throw new IllegalArgumentException("Операции «" + op + "» нет в нагрузке скрипта");
                        }
                        if (v == null || !Double.isFinite(v) || v < MIN_PCT || v > MAX_PCT) {
                            throw new IllegalArgumentException("Интенсивность операции «" + op + "»: от " + (int) MIN_PCT + " до " + (int) MAX_PCT + " %");
                        }
                        if (Math.abs(v - 100) > 1e-9) {
                            pct.put(op, v);
                        }
                    });
                }
                Map<String, Object> cleanLive = normalizeLiveControl(src.liveControl(), n, plan, pct);
                List<String> cleanFlags = normalizeK6Flags(src.k6Flags());
                Map<String, String> cleanEnv = src.env() == null ? null : cleanEnv(src.env());
                if (cleanEnv != null) {
                    secrets.requireExist(SecretService.referencedNames(cleanEnv));
                }
                int dur = plan.totalSec() > 0 ? plan.totalSec() : ScheduleTimelineService.FALLBACK_SEC;
                if (cleanLive != null) {
                    dur = Math.max(60, dur);
                }
                prepared.add(new PreparedRequeue(script, src.profileId(), built, validGenIds, n, dur, cleanEnv, pct, cleanLive, cleanFlags));
            }

            QueuePosition pos = position == null ? QueuePosition.BACK : position;
            Instant now = Instant.now();
            Instant earliest = now.plus(MIN_LEAD).plusSeconds(30);

            if (pos == QueuePosition.BACK) {
                ScheduleTimelineService.Snapshot snap = timeline.snapshot();
                applyInFlightGuardsToSnapshot(snap, now);
                Instant maxAllEnd = earliest;
                Instant maxPoolEnd = earliest;
                Map<Long, Instant> maxEndByGen = new HashMap<>();
                for (ScheduledRunStore.Item it : store.active()) {
                    if (!it.pending()) {
                        continue;
                    }
                    Instant effRunAt = guardInFlight.contains(it.id()) && now.isAfter(it.runAt()) ? now : it.runAt();
                    Instant itemEnd = effRunAt.plusSeconds((long) timeline.durationSecFor(it) + ScheduleTimelineService.TAIL_SEC);
                    if (itemEnd.isAfter(maxAllEnd)) {
                        maxAllEnd = itemEnd;
                    }
                    if (it.generatorIds().isEmpty()) {
                        if (itemEnd.isAfter(maxPoolEnd)) {
                            maxPoolEnd = itemEnd;
                        }
                    } else {
                        for (Long gid : it.generatorIds()) {
                            maxEndByGen.merge(gid, itemEnd, (a, b) -> b.isAfter(a) ? b : a);
                        }
                    }
                }
                for (PreparedRequeue p : prepared) {
                    Instant notBefore;
                    if (p.validGenIds().isEmpty()) {
                        notBefore = maxAllEnd;
                    } else {
                        notBefore = maxPoolEnd;
                        for (Long gid : p.validGenIds()) {
                            Instant gEnd = maxEndByGen.get(gid);
                            if (gEnd != null && gEnd.isAfter(notBefore)) {
                                notBefore = gEnd;
                            }
                        }
                    }
                    Instant slot = timeline.earliestSlot(snap, p.validGenIds(), p.n(), p.dur(), notBefore);
                    List<Long> storedIds;
                    Integer storedCount;
                    if (!p.validGenIds().isEmpty()) {
                        storedIds = p.validGenIds();
                        storedCount = null;
                    } else {
                        storedIds = timeline.pickFree(snap, slot, p.dur(), p.n());
                        storedCount = p.n();
                    }
                    long id = store.create(p.script().getId(), p.script().getName(), slot, user, storedIds, storedCount,
                            p.cleanEnv(), p.pct(), p.profileId(), p.built() == null ? null : p.built().profileName(),
                            true, p.cleanLive(), p.cleanFlags());
                    snap.book(id, storedIds, p.n(), slot, p.dur());
                    Instant itemEnd = slot.plusSeconds((long) p.dur() + ScheduleTimelineService.TAIL_SEC);
                    if (itemEnd.isAfter(maxAllEnd)) {
                        maxAllEnd = itemEnd;
                    }
                    if (storedIds.isEmpty()) {
                        if (itemEnd.isAfter(maxPoolEnd)) {
                            maxPoolEnd = itemEnd;
                        }
                    } else {
                        for (Long gid : storedIds) {
                            maxEndByGen.merge(gid, itemEnd, (a, b) -> b.isAfter(a) ? b : a);
                        }
                    }
                    audit.record("run.schedule", "script", p.script().getId(),
                            Map.of("scheduleId", id, "runAt", slot.toString(), "position", "BACK"));
                }
                return prepared.size();
            }

            List<ScheduledRunStore.Item> existingPending = store.active().stream()
                    .filter(it -> it.pending() && !guardInFlight.contains(it.id()))
                    .toList();
            ScheduleTimelineService.Snapshot snap = snapshotRunningWithInFlightGuards();
            Map<Long, Instant> endByGen = new HashMap<>();
            Instant poolBarrier = earliest;
            Instant lastAssignedSlot = null;
            List<long[]> createdIdsAndScripts = new ArrayList<>(prepared.size());
            List<Instant> createdSlots = new ArrayList<>(prepared.size());

            for (PreparedRequeue p : prepared) {
                Instant notBefore = poolBarrier;
                if (!p.validGenIds().isEmpty()) {
                    for (Long gid : p.validGenIds()) {
                        Instant gEnd = endByGen.get(gid);
                        if (gEnd != null && gEnd.isAfter(notBefore)) {
                            notBefore = gEnd;
                        }
                    }
                }
                if (lastAssignedSlot != null && !notBefore.isAfter(lastAssignedSlot)) {
                    notBefore = lastAssignedSlot.plusMillis(1);
                }
                Instant slot = timeline.earliestSlot(snap, p.validGenIds(), p.n(), p.dur(), notBefore);
                List<Long> storedIds;
                Integer storedCount;
                if (!p.validGenIds().isEmpty()) {
                    storedIds = p.validGenIds();
                    storedCount = null;
                } else {
                    storedIds = timeline.pickFree(snap, slot, p.dur(), p.n());
                    storedCount = p.n();
                }
                long newId = store.create(p.script().getId(), p.script().getName(), slot, user, storedIds, storedCount,
                        p.cleanEnv(), p.pct(), p.profileId(), p.built() == null ? null : p.built().profileName(),
                        true, p.cleanLive(), p.cleanFlags());
                snap.book(newId, storedIds, p.n(), slot, p.dur());
                Instant itemEnd = slot.plusSeconds((long) p.dur() + ScheduleTimelineService.TAIL_SEC);
                if (!storedIds.isEmpty()) {
                    for (Long gid : storedIds) {
                        endByGen.merge(gid, itemEnd, (a, b) -> b.isAfter(a) ? b : a);
                    }
                } else if (itemEnd.isAfter(poolBarrier)) {
                    poolBarrier = itemEnd;
                }
                lastAssignedSlot = slot;
                createdIdsAndScripts.add(new long[]{newId, p.script().getId()});
                createdSlots.add(slot);
            }

            int shifted = reflowItemsInSnapshot(snap, existingPending, earliest, endByGen, poolBarrier, true);
            for (int i = 0; i < createdIdsAndScripts.size(); i++) {
                long[] pair = createdIdsAndScripts.get(i);
                audit.record("run.schedule", "script", pair[1],
                        Map.of("scheduleId", pair[0], "runAt", createdSlots.get(i).toString(), "position", "FRONT", "shifted", shifted));
            }
            return prepared.size();
        }
    }

    /** Очищает историю завершённых, отменённых и упавших записей расписания (ожидающие записи не затрагиваются). */
    public int clearHistory(String user) {
        synchronized (schedulerLock) {
            int n = store.clearHistory();
            if (n > 0) {
                audit.record("schedule.clear_history", "schedule", 0L, Map.of("deleted", n, "by", String.valueOf(user)));
            }
            return n;
        }
    }

    /** Переключает флаг автосдвига (shift_forward) у ожидающей записи. */
    public boolean setShiftForward(long scheduleId, boolean shiftForward, String user) {
        synchronized (schedulerLock) {
            boolean ok = store.setShiftForward(scheduleId, shiftForward);
            if (ok) {
                audit.record("run.schedule_shift_flag", "scheduled_run", scheduleId,
                        Map.of("shiftForward", shiftForward, "by", String.valueOf(user)));
            }
            return ok;
        }
    }

    /** Плановая длительность записи расписания в секундах (для отображения в таблице очереди). */
    public int durationSecOf(ScheduledRunStore.Item item) {
        return timeline.durationSecFor(item);
    }

    /**
     * Перекладывает список ожидающих записей в переданном порядке после текущего выполняющегося теста,
     * НЕ сериализуя друг за другом записи, назначенные на непересекающиеся конкретные генераторы.
     */
    private int reflowPendingOrder(List<ScheduledRunStore.Item> orderedPending) {
        return reflowPendingOrder(orderedPending, Instant.now().plus(MIN_LEAD).plusSeconds(30));
    }

    private int reflowPendingOrder(List<ScheduledRunStore.Item> orderedPending, Instant minPrevEnd) {
        ScheduleTimelineService.Snapshot snap = snapshotRunningWithInFlightGuards();
        Instant floor = Instant.now().plus(MIN_LEAD).plusSeconds(30);
        Instant baseFloor = minPrevEnd != null && minPrevEnd.isAfter(floor) ? minPrevEnd : floor;
        return reflowItemsInSnapshot(snap, orderedPending, baseFloor, new HashMap<>(), baseFloor, false);
    }

    private int reflowItemsInSnapshot(ScheduleTimelineService.Snapshot snap,
                                      List<ScheduledRunStore.Item> orderedPending,
                                      Instant floor,
                                      Map<Long, Instant> endByGen,
                                      Instant initialPoolBarrier,
                                      boolean keepLaterRunAt) {
        Instant lastPoolEnd = initialPoolBarrier != null && initialPoolBarrier.isAfter(floor) ? initialPoolBarrier : floor;
        Instant maxAllEnd = lastPoolEnd;
        Instant lastAssignedSlot = null;
        int shifted = 0;
        for (ScheduledRunStore.Item item : orderedPending) {
            boolean pool = item.isPool();
            int n = pool
                    ? (item.generatorCount() != null ? Math.max(1, item.generatorCount()) : Math.max(1, item.generatorIds().size()))
                    : item.generatorIds().size();
            int dur = timeline.durationSecFor(item);
            Instant notBefore;
            if (!pool) {
                notBefore = lastPoolEnd;
                for (Long gid : item.generatorIds()) {
                    Instant gEnd = endByGen.get(gid);
                    if (gEnd != null && gEnd.isAfter(notBefore)) {
                        notBefore = gEnd;
                    }
                }
            } else {
                notBefore = lastPoolEnd;
            }
            if (keepLaterRunAt && item.runAt().isAfter(notBefore)) {
                notBefore = item.runAt();
            }
            if (!keepLaterRunAt && lastAssignedSlot != null && !notBefore.isAfter(lastAssignedSlot)) {
                // Сохраняем монотонный порядок run_at (+1 мс) для непересекающихся генераторов, не задерживая их параллельный старт
                notBefore = lastAssignedSlot.plusMillis(1);
            }
            Instant slot = findSlotOrFallback(snap, pool ? List.of() : item.generatorIds(), n, dur, notBefore);
            if (!keepLaterRunAt && lastAssignedSlot != null && !slot.isAfter(lastAssignedSlot)) {
                slot = lastAssignedSlot.plusMillis(1);
            }
            List<Long> bookedIds = pool
                    ? timeline.tryPickFree(snap, item.id(), slot, dur, n, item.generatorIds())
                    : item.generatorIds();
            if (!slot.equals(item.runAt()) || !bookedIds.equals(item.generatorIds())) {
                boolean updated = pool
                        ? store.reschedule(item.id(), slot, bookedIds)
                        : store.reschedule(item.id(), slot);
                if (updated && !slot.equals(item.runAt())) {
                    shifted++;
                }
            }
            snap.book(item.id(), bookedIds, n, slot, dur);
            Instant itemEnd = slot.plusSeconds((long) dur + ScheduleTimelineService.TAIL_SEC);
            if (!bookedIds.isEmpty()) {
                for (Long gid : bookedIds) {
                    endByGen.merge(gid, itemEnd, (a, b) -> b.isAfter(a) ? b : a);
                }
            } else if (itemEnd.isAfter(lastPoolEnd)) {
                lastPoolEnd = itemEnd;
            }
            if (itemEnd.isAfter(maxAllEnd)) {
                maxAllEnd = itemEnd;
            }
            lastAssignedSlot = slot;
        }
        return shifted;
    }

    /** Планировщик на паузе: новые запуски по расписанию не стартуют (идущие тесты доходят до конца), записи ждут. */
    public boolean paused() {
        return "1".equals(settings.get(PAUSED_KEY, ""));
    }

    public String pauseReason() {
        String r = settings.get(PAUSE_REASON_KEY, "");
        return r == null || r.isBlank() ? null : r;
    }

    public void pause(String user) {
        pause(user, null);
    }

    public void pause(String user, String reason) {
        synchronized (schedulerLock) {
            boolean wasPaused = paused();
            if (!wasPaused) {
                settings.set(PAUSED_KEY, "1");
            }
            if (reason != null && !reason.isBlank()) {
                settings.set(PAUSE_REASON_KEY, reason);
            } else if (!wasPaused) {
                settings.delete(PAUSE_REASON_KEY);
            }
            if (!wasPaused) {
                Map<String, Object> d = new LinkedHashMap<>();
                d.put("by", String.valueOf(user));
                if (reason != null && !reason.isBlank()) {
                    d.put("reason", reason);
                }
                audit.record("schedule.pause", "schedule", 0L, d);
            }
        }
    }

    /**
     * Снимает паузу планировщика:
     * - если в очереди есть ожидающий тест и его генераторы свободны прямо сейчас — он запускается немедленно;
     * - все остальные тесты очереди сдвигаются следом в исходном порядке с соблюдением паузы между запусками;
     * - если генераторы сейчас заняты активным тестом (или недоступны), первый тест не падает в ошибку, а вся очередь
     *   выстраивается от ближайшего свободного слота после окончания текущего запуска.
     */
    public ResumeResult resume(String user) {
        Long guardCandidateId = null;
        synchronized (schedulerLock) {
            if (!paused()) {
                return new ResumeResult(null, null, null, 0);
            }
            List<ScheduledRunStore.Item> pending = store.active().stream()
                    .filter(ScheduledRunStore.Item::pending)
                    .toList();
            if (pending.isEmpty()) {
                settings.delete(PAUSED_KEY);
                settings.delete(PAUSE_REASON_KEY);
                audit.record("schedule.resume", "schedule", 0L, Map.of("by", String.valueOf(user), "moved", 0));
                return new ResumeResult(null, null, null, 0);
            }

            ScheduledRunStore.Item first = pending.get(0);
            if (guardInFlight.contains(first.id())) {
                throw new IllegalStateException(GUARD_IN_FLIGHT_MSG);
            }
            if (canStartNow(first) && runs.blockReason().isEmpty()) {
                if (!guardInFlight.add(first.id())) {
                    throw new IllegalStateException(GUARD_IN_FLIGHT_MSG);
                }
                guardCandidateId = first.id();
            } else {
                Instant now = Instant.now();
                ScheduleTimelineService.Snapshot snap = snapshotRunningWithInFlightGuards();
                Instant floor = now.plus(MIN_LEAD).plusSeconds(30);
                List<ScheduledRunStore.Item> remaining = pending.stream()
                        .filter(it -> !guardInFlight.contains(it.id()))
                        .toList();
                int moved = reflowItemsInSnapshot(snap, remaining, floor, new HashMap<>(), floor, false);
                settings.delete(PAUSED_KEY);
                settings.delete(PAUSE_REASON_KEY);
                audit.record("schedule.resume", "schedule", 0L, Map.of("by", String.valueOf(user), "moved", moved));
                return new ResumeResult(null, null, null, moved);
            }
        }

        try {
            ScheduleGuardService.BeforeStartResult guardRes = guards.runBeforeStartGuards(guardCandidateId);
            synchronized (schedulerLock) {
                if (!paused()) {
                    return new ResumeResult(null, null, null, 0);
                }
                if (guardRes.blocked()) {
                    settings.set(PAUSE_REASON_KEY, guardRes.reason());
                    throw new IllegalStateException("Не удалось снять с паузы — автопроверка заблокировала старт: " + guardRes.reason());
                }
                guardInFlight.remove(guardCandidateId);

                Long startedScheduleId = null;
                Long startedRunId = null;
                String startedName = null;
                boolean startedFirst = false;
                boolean claimedFirst = false;
                Instant now = Instant.now();

                ScheduledRunStore.Item freshFirst = store.find(guardCandidateId).orElse(null);
                if (freshFirst != null && freshFirst.pending() && canStartNow(freshFirst) && runs.blockReason().isEmpty()) {
                    store.reschedule(freshFirst.id(), now);
                    if (store.claim(freshFirst.id())) {
                        claimedFirst = true;
                        ScheduledRunStore.Item claimed = store.find(freshFirst.id()).orElse(freshFirst);
                        startOne(claimed, true, null);
                        ScheduledRunStore.Item after = store.find(freshFirst.id()).orElse(claimed);
                        if (after.status() == ScheduledRunStore.Status.STARTED) {
                            startedFirst = true;
                            startedScheduleId = freshFirst.id();
                            startedRunId = after.runId();
                            startedName = freshFirst.profileName() == null || freshFirst.profileName().isBlank()
                                    ? freshFirst.scriptName() : freshFirst.scriptName() + " · " + freshFirst.profileName();
                        }
                    }
                }

                long candId = guardCandidateId;
                boolean excludeCandidate = claimedFirst;
                List<ScheduledRunStore.Item> remaining = store.active().stream()
                        .filter(it -> it.pending() && !guardInFlight.contains(it.id()))
                        .filter(it -> !excludeCandidate || it.id() != candId)
                        .toList();
                ScheduleTimelineService.Snapshot snap = snapshotRunningWithInFlightGuards();
                Instant floor = now.plus(MIN_LEAD).plusSeconds(30);
                Map<Long, Instant> endByGen = new HashMap<>();
                Instant poolBarrier = floor;
                if (startedFirst && freshFirst != null) {
                    int firstDur = timeline.durationSecFor(freshFirst);
                    Instant afterFirst = now.plusSeconds((long) firstDur + ScheduleTimelineService.TAIL_SEC);
                    if (!freshFirst.generatorIds().isEmpty()) {
                        for (Long gid : freshFirst.generatorIds()) {
                            endByGen.put(gid, afterFirst);
                        }
                    } else {
                        poolBarrier = afterFirst;
                    }
                }
                int moved = reflowItemsInSnapshot(snap, remaining, floor, endByGen, poolBarrier, false);

                // снимаем паузу после перекладки очереди, чтобы фоновый tick() не успел пометить просроченные записи как FAILED
                settings.delete(PAUSED_KEY);
                settings.delete(PAUSE_REASON_KEY);
                Map<String, Object> details = new LinkedHashMap<>();
                details.put("by", String.valueOf(user));
                details.put("moved", moved);
                if (startedRunId != null) {
                    details.put("startedRunId", startedRunId);
                    details.put("startedScheduleId", startedScheduleId);
                }
                audit.record("schedule.resume", "schedule", 0L, details);
                return new ResumeResult(startedScheduleId, startedRunId, startedName, moved);
            }
        } finally {
            guardInFlight.remove(guardCandidateId);
        }
    }

    private ScheduleTimelineService.Snapshot snapshotRunningWithInFlightGuards() {
        ScheduleTimelineService.Snapshot snap = timeline.snapshotRunningWithCooldown();
        applyInFlightGuardsToSnapshot(snap, Instant.now());
        return snap;
    }

    private void applyInFlightGuardsToSnapshot(ScheduleTimelineService.Snapshot snap, Instant now) {
        if (guardInFlight.isEmpty()) {
            return;
        }
        for (Long id : guardInFlight) {
            if (id == null) {
                continue;
            }
            ScheduledRunStore.Item it = store.find(id).orElse(null);
            if (it == null || (!it.pending() && it.status() != ScheduledRunStore.Status.STARTING)) {
                continue;
            }
            Instant effectiveStart = it.runAt().isAfter(now) ? it.runAt() : now;
            int n = !it.generatorIds().isEmpty() ? it.generatorIds().size()
                    : (it.generatorCount() == null ? 1 : Math.max(1, it.generatorCount()));
            int dur = timeline.durationSecFor(it);
            snap.reschedule(it.id(), it.generatorIds(), n, effectiveStart, dur);
        }
    }

    /** Проверяет, свободны ли нужные генераторы прямо сейчас (с учётом живого WS агента, активных и QUEUED запусков, но без остывания завершившихся). */
    private boolean canStartNow(ScheduledRunStore.Item item) {
        List<Generator> all = generators.findAll();
        Map<Long, Integer> extraReserved = new HashMap<>();
        int extraPoolReserved = 0;
        if (!guardInFlight.isEmpty()) {
            for (Long inFlightId : guardInFlight) {
                if (inFlightId == null || inFlightId == item.id()) {
                    continue;
                }
                ScheduledRunStore.Item other = store.find(inFlightId).orElse(null);
                if (other == null || !other.pending()) {
                    continue;
                }
                if (!other.isPool()) {
                    for (Long gid : other.generatorIds()) {
                        extraReserved.merge(gid, 1, Integer::sum);
                    }
                } else {
                    int cnt = other.generatorCount() == null
                            ? Math.max(1, other.generatorIds().size())
                            : Math.max(1, other.generatorCount());
                    extraPoolReserved += cnt;
                }
            }
        }
        Map<Long, Integer> activeByGen = activeSlotsByGenerator(extraReserved);
        java.util.function.ToIntFunction<Generator> remSlots = g -> {
            if (!runs.isGeneratorFreeNow(g, activeByGen)) {
                return 0;
            }
            int used = activeByGen.getOrDefault(g.getId(), 0);
            return Math.max(0, Math.max(1, g.getMaxConcurrentRuns()) - used);
        };
        if (!item.isPool()) {
            int extraInside = 0;
            for (Long id : item.generatorIds()) {
                Generator g = all.stream().filter(x -> x.getId().equals(id)).findFirst().orElse(null);
                int rem = g == null ? 0 : remSlots.applyAsInt(g);
                if (rem <= 0) {
                    return false;
                }
                extraInside += (rem - 1);
            }
            if (extraPoolReserved > 0) {
                int freeSlotsOutside = all.stream()
                        .filter(g -> !item.generatorIds().contains(g.getId()))
                        .mapToInt(remSlots)
                        .sum();
                if (freeSlotsOutside + extraInside < extraPoolReserved) {
                    return false;
                }
            }
            return true;
        }
        int n = item.generatorCount() == null ? Math.max(1, item.generatorIds().size()) : Math.max(1, item.generatorCount());
        int freeHosts = 0;
        int totalFreeSlots = 0;
        for (Generator g : all) {
            int rem = remSlots.applyAsInt(g);
            if (rem > 0) {
                freeHosts++;
                totalFreeSlots += rem;
            }
        }
        return freeHosts >= n && totalFreeSlots - extraPoolReserved >= n;
    }

    private Map<Long, Integer> activeSlotsByGenerator(Map<Long, Integer> extraReserved) {
        Map<Long, Integer> activeByGen = new HashMap<>(runs.activeAndQueuedSlotsByGenerator());
        if (extraReserved != null && !extraReserved.isEmpty()) {
            extraReserved.forEach((gid, cnt) -> activeByGen.merge(gid, cnt, Integer::sum));
        }
        return activeByGen;
    }

    private Instant findSlotOrFallback(ScheduleTimelineService.Snapshot snap, List<Long> genIds, int n, int dur, Instant notBefore) {
        try {
            return timeline.earliestSlot(snap, genIds, n, dur, notBefore);
        } catch (IllegalArgumentException e) {
            return notBefore;
        }
    }

    @Scheduled(fixedDelay = 10_000, initialDelay = 20_000)
    public void tick() {
        boolean hasGuards = guards.hasEnabledBeforeStartGuards();
        List<ScheduledRunStore.Item> asyncGuardCandidates = new ArrayList<>();
        synchronized (schedulerLock) {
            if (paused()) {
                return; // на паузе: ничего не стартуем и не помечаем просроченным
            }
            shiftQueue();
            Instant tickNow = Instant.now();
            for (ScheduledRunStore.Item item : store.due(tickNow)) {
                if (guardInFlight.contains(item.id())) {
                    // Автопроверка по этой записи уже выполняется в фоновом пуле — не проваливаем её по MAX_LATE и не дублируем
                    continue;
                }
                Duration late = Duration.between(item.runAt(), tickNow);
                if (late.compareTo(MAX_LATE) > 0) {
                    if (store.claim(item.id())) {
                        store.failed(item.id(), "Пропущено: назначенное время прошло " + Math.max(1, late.toMinutes()) + " мин назад (сервер был недоступен)");
                    }
                    continue;
                }
                if (!hasGuards) {
                    if (store.claim(item.id())) {
                        startOne(item, true, null);
                    }
                } else if (!canStartNow(item) || runs.blockReason().isPresent()) {
                    // Генераторы заняты/недоступны или запуск глобально заблокирован: не запускаем SSH-скрипты впустую и сразу фиксируем точную причину
                    if (store.claim(item.id())) {
                        startOne(item, true, null);
                    }
                } else if (guardInFlight.add(item.id())) {
                    asyncGuardCandidates.add(item);
                }
            }
        }
        for (ScheduledRunStore.Item item : asyncGuardCandidates) {
            try {
                guardDispatchPool.execute(() -> runGuardedScheduleStart(item));
            } catch (RejectedExecutionException e) {
                guardInFlight.remove(item.id());
                log.warn("Расписание #{}: пул автопроверок перегружен, старт будет повторён на следующем тике", item.id());
            }
        }
    }

    private void runGuardedScheduleStart(ScheduledRunStore.Item candidate) {
        try {
            if (paused()) {
                return;
            }
            var curOpt = store.find(candidate.id());
            if (curOpt.isEmpty() || !curOpt.get().pending()) {
                return;
            }
            ScheduleGuardService.BeforeStartResult guardRes = guards.runBeforeStartGuards(candidate.id());
            synchronized (schedulerLock) {
                if (paused()) {
                    return;
                }
                if (guardRes.blocked()) {
                    log.warn("Расписание #{}: старт заблокирован автопроверкой ({}); планировщик поставлен на паузу",
                            candidate.id(), guardRes.reason());
                    pause("schedule-guard", guardRes.reason());
                    return;
                }
                ScheduledRunStore.Item fresh = store.find(candidate.id()).orElse(null);
                if (fresh != null && fresh.pending() && !fresh.runAt().isAfter(Instant.now()) && store.claim(fresh.id())) {
                    guardInFlight.remove(fresh.id());
                    startOne(fresh, true, null);
                }
            }
        } catch (RuntimeException e) {
            log.error("Расписание #{}: неожиданная ошибка при выполнении автопроверки перед стартом", candidate.id(), e);
        } finally {
            guardInFlight.remove(candidate.id());
        }
    }

    /** Минимальный выигрыш, ради которого запись переносится (чтобы время не прыгало из-за секунд). */
    static final Duration MIN_SHIFT = Duration.ofMinutes(1);

    /**
     * Сдвиг очереди: запись с флагом переносится на самое раннее время, когда её генераторы свободны
     * (с паузой между запусками), если это раньше назначенного не меньше чем на минуту.
     */
    void shiftQueue() {
        try {
            List<ScheduledRunStore.Item> candidates = store.pendingShifting();
            if (candidates.isEmpty()) {
                return;
            }
            Instant now = Instant.now();
            Instant from = now.plus(MIN_LEAD).plusSeconds(30);
            Instant minEligibleRunAt = from.plus(MIN_SHIFT);
            boolean anyEligible = false;
            for (ScheduledRunStore.Item item : candidates) {
                if (!guardInFlight.contains(item.id()) && item.runAt().isAfter(minEligibleRunAt)) {
                    anyEligible = true;
                    break;
                }
            }
            if (!anyEligible) {
                return;
            }
            ScheduleTimelineService.Snapshot snap = timeline.snapshot();
            applyInFlightGuardsToSnapshot(snap, now);
            for (ScheduledRunStore.Item item : candidates) {
                if (guardInFlight.contains(item.id())) {
                    continue;
                }
                if (!item.runAt().isAfter(minEligibleRunAt)) {
                    continue;
                }
                Instant t = timeline.earliestStart(snap, item, from);
                if (t != null && Duration.between(t, item.runAt()).compareTo(MIN_SHIFT) >= 0) {
                    int n = item.isPool()
                            ? (item.generatorCount() == null ? Math.max(1, item.generatorIds().size()) : Math.max(1, item.generatorCount()))
                            : item.generatorIds().size();
                    int dur = timeline.durationSecFor(item);
                    List<Long> bookedIds = item.isPool()
                            ? timeline.tryPickFree(snap, item.id(), t, dur, n, item.generatorIds())
                            : item.generatorIds();
                    boolean updated = item.isPool()
                            ? store.reschedule(item.id(), t, bookedIds)
                            : store.reschedule(item.id(), t);
                    if (updated) {
                        snap.reschedule(item.id(), bookedIds, n, t, dur);
                        log.info("Расписание #{}: сдвиг с {} на {} (генераторы освободились раньше)", item.id(), item.runAt(), t);
                        audit.record("run.schedule_shift", "scheduled_run", item.id(), Map.of("from", item.runAt().toString(), "to", t.toString()));
                    }
                }
            }
        } catch (RuntimeException e) {
            log.warn("Сдвиг очереди расписания не выполнен: {}", e.toString());
        }
    }

    void startOne(ScheduledRunStore.Item item) {
        startOne(item, false, null);
    }

    void startOne(ScheduledRunStore.Item item, boolean skipLateCheck, Map<Long, Integer> reservedInTick) {
        try {
            if (!skipLateCheck) {
                Duration late = Duration.between(item.runAt(), Instant.now());
                if (late.compareTo(MAX_LATE) > 0) {
                    store.failed(item.id(), "Пропущено: назначенное время прошло " + Math.max(1, late.toMinutes()) + " мин назад (сервер был недоступен)");
                    return;
                }
            }
            if (item.profileId() == null && item.profileName() != null && !item.profileName().isBlank()) {
                store.failed(item.id(), "Профиль нагрузки не найден: «" + item.profileName() + "» (был удалён)");
                return;
            }
            List<Generator> all = generators.findAll();
            Map<Long, Integer> usedSlots = activeSlotsByGenerator(reservedInTick);
            java.util.function.Predicate<Generator> freeNow = g -> runs.isGeneratorFreeNow(g, usedSlots);
            List<Long> chosen;
            boolean poolMode = item.generatorCount() != null || item.generatorIds().isEmpty();
            if (!poolMode) {
                List<String> busy = new ArrayList<>();
                for (Long id : item.generatorIds()) {
                    Generator g = all.stream().filter(x -> x.getId().equals(id)).findFirst().orElse(null);
                    if (g == null) {
                        busy.add("#" + id + " (удалён)");
                    } else if (!freeNow.test(g)) {
                        busy.add(g.getName());
                    }
                }
                if (!busy.isEmpty()) {
                    store.failed(item.id(), "Пропущено: выбранные генераторы недоступны или заняты: " + String.join(", ", busy));
                    return;
                }
                chosen = item.generatorIds();
            } else {
                int n = item.generatorCount() == null ? Math.max(1, item.generatorIds().size()) : Math.max(1, item.generatorCount());
                List<Long> preferred = new ArrayList<>(n);
                for (Long id : item.generatorIds()) {
                    if (preferred.size() >= n) {
                        break;
                    }
                    Generator g = all.stream().filter(x -> x.getId().equals(id)).findFirst().orElse(null);
                    if (g != null && freeNow.test(g) && !preferred.contains(id)) {
                        preferred.add(id);
                    }
                }
                if (preferred.size() < n) {
                    List<Long> otherFree = all.stream()
                            .filter(freeNow)
                            .sorted(Comparator.comparing(Generator::getName))
                            .map(Generator::getId)
                            .filter(id -> !preferred.contains(id))
                            .toList();
                    for (Long id : otherFree) {
                        if (preferred.size() >= n) {
                            break;
                        }
                        preferred.add(id);
                    }
                }
                if (preferred.size() < n) {
                    store.failed(item.id(), "Пропущено: свободных генераторов " + preferred.size() + ", а нужно " + n);
                    return;
                }
                chosen = List.copyOf(preferred);
            }
            List<RunService.GeneratorSel> sel = chosen.stream().map(g -> new RunService.GeneratorSel(g, 1)).toList();
            List<K6Flag> flags = K6Flag.parse(item.k6Flags() == null ? List.of() : item.k6Flags());
            RunService.LiveControl live = toLiveControl(item.liveControl());
            Run run = runs.create(new RunService.CreateRequest(item.scriptId(), sel, Run.FailurePolicy.CONTINUE, 120, flags,
                    new RunService.Overrides(item.env(), item.intensity(), item.id(), item.createdBy(), item.profileId(), item.profileName()),
                    live, poolMode));
            if (reservedInTick != null) {
                for (Long gid : chosen) {
                    reservedInTick.merge(gid, 1, Integer::sum);
                }
            }
            store.started(item.id(), run.getId());
            log.info("Запуск по расписанию #{}: создан run {}", item.id(), run.getId());
        } catch (IOException | RuntimeException e) {
            log.warn("Запуск по расписанию #{} не создан: {}", item.id(), e.toString());
            store.failed(item.id(), "Запуск не создан: " + (e.getMessage() == null ? e.toString() : e.getMessage()));
        }
    }

    private static Map<String, Object> normalizeLiveControl(Map<String, Object> raw, int generatorCount,
                                                            RunPlan plan, Map<String, Double> intensityPct) {
        if (raw == null || raw.isEmpty()) {
            return null;
        }
        Object enabledVal = raw.get("enabled");
        if (Boolean.FALSE.equals(enabledVal)) {
            return null;
        }
        double maxPct = toDouble(raw.get("maxPct"), 200.0);
        double startPct = toDouble(raw.get("startPct"), 100.0);
        if (!Double.isFinite(maxPct) || maxPct < MIN_PCT || maxPct > MAX_PCT) {
            throw new IllegalArgumentException("Потолок живого управления: от " + (int) MIN_PCT + " до " + (int) MAX_PCT + " %");
        }
        if (!Double.isFinite(startPct) || startPct < MIN_PCT || startPct > maxPct) {
            throw new IllegalArgumentException("Стартовый уровень живого прогона: от " + (int) MIN_PCT + " до " + (int) maxPct + " %");
        }
        if (plan != null && plan.config() != null) {
            RunService.buildLiveControlPlan(plan, intensityPct, generatorCount, startPct, maxPct);
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("startPct", startPct);
        out.put("maxPct", maxPct);
        return out;
    }

    private static List<String> normalizeK6Flags(List<String> rawFlags) {
        if (rawFlags == null || rawFlags.isEmpty()) {
            return List.of();
        }
        return K6Flag.parse(rawFlags).stream().map(Enum::name).toList();
    }

    private static RunService.LiveControl toLiveControl(Map<String, Object> raw) {
        if (raw == null || raw.isEmpty() || Boolean.FALSE.equals(raw.get("enabled"))) {
            return null;
        }
        double maxPct = toDouble(raw.get("maxPct"), 200.0);
        double startPct = toDouble(raw.get("startPct"), 100.0);
        return new RunService.LiveControl(startPct, Math.max(startPct, maxPct));
    }

    private static Map<String, Double> extractIntensityFromRequest(Map<String, Object> req) {
        if (req == null || !(req.get("intensityPct") instanceof Map<?, ?> raw) || raw.isEmpty()) {
            return Map.of();
        }
        Map<String, Double> out = new LinkedHashMap<>();
        raw.forEach((k, v) -> {
            if (k != null && v != null) {
                double pct = toDouble(v, 100.0);
                if (Double.isFinite(pct) && pct >= MIN_PCT && pct <= MAX_PCT && Math.abs(pct - 100.0) > 1e-9) {
                    out.put(String.valueOf(k), pct);
                }
            }
        });
        return out;
    }

    private static Map<String, Object> extractLiveControlFromRequest(Map<String, Object> req) {
        if (req == null || !(req.get(RunService.LIVE_KEY) instanceof Map<?, ?> lm) || lm.isEmpty()) {
            return null;
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("startPct", toDouble(lm.get("startPct"), 100.0));
        out.put("maxPct", toDouble(lm.get("maxPct"), 200.0));
        return out;
    }

    private static List<String> extractFlagsFromRequest(Map<String, Object> req) {
        if (req == null || !(req.get("k6Flags") instanceof List<?> raw) || raw.isEmpty()) {
            return List.of();
        }
        List<String> names = new ArrayList<>(raw.size());
        for (Object o : raw) {
            if (o != null) {
                names.add(String.valueOf(o));
            }
        }
        return normalizeK6Flags(names);
    }

    private static double toDouble(Object val, double fallback) {
        if (val instanceof Number n) {
            return n.doubleValue();
        }
        if (val instanceof String s && !s.isBlank()) {
            try {
                return Double.parseDouble(s.trim().replace(',', '.'));
            } catch (NumberFormatException ignored) {
                return fallback;
            }
        }
        return fallback;
    }
}
