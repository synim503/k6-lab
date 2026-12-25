package ru.k6lab.server.schedule;

import org.springframework.stereotype.Service;
import ru.k6lab.core.k6config.ConfigDuration;
import ru.k6lab.server.generator.Generator;
import ru.k6lab.server.generator.GeneratorRepository;
import ru.k6lab.server.load.LoadService;
import ru.k6lab.server.load.RunPlan;
import ru.k6lab.server.load.RunPlanner;
import ru.k6lab.server.run.Run;
import ru.k6lab.server.run.RunGenerator;
import ru.k6lab.server.run.RunService;
import ru.k6lab.server.script.ScriptService;

import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeSet;
import java.util.stream.Collectors;

/**
 * Данные для графического таймлайна: занятость генераторов текущими запусками и уже запланированными.
 * Запланированный запуск без выбранных серверов занимает «любые свободные» (count штук) - он показан отдельной полосой.
 * Каждая полоса несёт подробности (скрипт, профиль, кто назначил, интенсивность, генераторы) для подсказки и панели справа.
 */
@Service
public class ScheduleTimelineService {

    /** Пауза после плановой длительности: остановка k6, освобождение генератора и 5 минут между запусками на одних генераторах. */
    static final int TAIL_SEC = 300;
    /** Если длительность запланированного запуска не удалось рассчитать. */
    static final int FALLBACK_SEC = 30 * 60;
    /** TTL кэша плановой длительности (ключ включает версии скрипта и updatedAt профиля/скрипта). */
    static final long DURATION_CACHE_TTL_MS = 15 * 60_000L;
    private static final int MAX_DURATION_CACHE_ENTRIES = 2048;
    private static final int MAX_ACTIVE_SPAN_CACHE_ENTRIES = 256;
    private static final com.fasterxml.jackson.databind.ObjectMapper TIMELINE_MAPPER = new com.fasterxml.jackson.databind.ObjectMapper();

    /** Лёгкий снимок занятости генераторов для быстрого расчёта слотов (в памяти, без повторных запросов к БД и планировщику). */
    static final class Snapshot {
        record GenSlot(long id, String name, boolean online, int slots) {
        }

        record SlotBar(long fromMs, long toMs, Long generatorId, Long scheduleId, int count) {
        }

        final List<GenSlot> generators;
        final List<SlotBar> bars;

        Snapshot(List<GenSlot> generators, List<SlotBar> bars) {
            this.generators = generators;
            this.bars = new ArrayList<>(bars);
        }

        void book(long scheduleId, List<Long> genIds, Instant runAt, int durationSec) {
            book(scheduleId, genIds, 1, runAt, durationSec);
        }

        void book(long scheduleId, List<Long> genIds, int count, Instant runAt, int durationSec) {
            long from = runAt.toEpochMilli();
            long to = from + (long) (Math.max(1, durationSec) + TAIL_SEC) * 1000L;
            if (genIds == null || genIds.isEmpty()) {
                bars.add(new SlotBar(from, to, null, scheduleId, Math.max(1, count)));
            } else {
                for (Long gid : genIds) {
                    bars.add(new SlotBar(from, to, gid, scheduleId, 1));
                }
            }
        }

        void reschedule(long scheduleId, List<Long> genIds, int count, Instant newRunAt, int durationSec) {
            bars.removeIf(b -> b.scheduleId() != null && b.scheduleId() == scheduleId);
            book(scheduleId, genIds, count, newRunAt, durationSec);
        }
    }

    private final RunService runs;
    private final ScheduledRunStore store;
    private final GeneratorRepository generators;
    private final RunPlanner planner;
    private final LoadService load;
    private final ScriptService scripts;
    private final org.springframework.jdbc.core.JdbcTemplate jdbc;

    private record DurationCacheKey(long scriptId, long latestVersionId, String versionSha,
                                    long scriptUpdatedAtMillis, long profileIdOrZero,
                                    long profileUpdatedAtMillis, int generatorCount) {
    }

    private record CachedPlanDuration(long expiresAtMs, int sec) {
    }

    private record ScriptStamp(long updatedAtMillis, long latestVersionId, String versionSha) {
    }

    private record ActiveRunLite(long id, String scriptName, String profileName, String status,
                                 Instant queuedAt, Instant plannedStartAt, Instant startedAt,
                                 String createdBy, boolean scheduled, List<Long> requestGenIds,
                                 long configSpanSec) {
    }

    private record FinishedRunLite(long id, String scriptName, String profileName, String status,
                                   Instant queuedAt, Instant plannedStartAt, Instant startedAt,
                                   Instant finishedAt, String createdBy, boolean scheduled) {
    }

    private record RunGenLite(long runId, Long generatorId, boolean done) {
    }

    private final Map<DurationCacheKey, CachedPlanDuration> durationCache = java.util.Collections.synchronizedMap(
            new LinkedHashMap<>(256, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<DurationCacheKey, CachedPlanDuration> eldest) {
                    return size() > MAX_DURATION_CACHE_ENTRIES;
                }
            });

    private final Map<Long, Long> activeRunSpanCache = java.util.Collections.synchronizedMap(
            new LinkedHashMap<>(64, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<Long, Long> eldest) {
                    return size() > MAX_ACTIVE_SPAN_CACHE_ENTRIES;
                }
            });

    public ScheduleTimelineService(RunService runs, ScheduledRunStore store, GeneratorRepository generators, RunPlanner planner,
                                   LoadService load, ScriptService scripts) {
        this(runs, store, generators, planner, load, scripts, null);
    }

    @org.springframework.beans.factory.annotation.Autowired
    public ScheduleTimelineService(RunService runs, ScheduledRunStore store, GeneratorRepository generators, RunPlanner planner,
                                   LoadService load, ScriptService scripts,
                                   org.springframework.jdbc.core.JdbcTemplate jdbc) {
        this.runs = runs;
        this.store = store;
        this.generators = generators;
        this.planner = planner;
        this.load = load;
        this.scripts = scripts;
        this.jdbc = jdbc;
    }

    /**
     * Для формы планирования скрипта: занятость плюс плановая длительность нового запуска.
     *
     * @param profileId профиль нагрузки (null - нагрузка скрипта)
     * @param count     число генераторов нового запуска (для расчёта его длительности)
     */
    public Map<String, Object> build(long scriptId, Long profileId, Integer count) {
        Map<String, Object> out = overview();
        int mine = durationSec(scriptId, profileId, count == null ? scripts.get(scriptId).getGeneratorCount() : Math.max(1, count));
        out.put("durationSec", mine);
        return out;
    }

    /** Таймлайн занятости генераторов плюс плановая длительность конкретного скрипта/профиля (для REST API /api/v1/schedule/scripts/{id}/timeline). */
    public Map<String, Object> forScript(long scriptId, Long profileId, Integer count) {
        return build(scriptId, profileId, count);
    }

    /** Для страницы расписания: только занятость, без нового запуска. */
    public Map<String, Object> overview() {
        return overview(null, null);
    }

    /** Таймлайн занятости генераторов с поддержкой прокрутки в прошлое и будущее ([fromMs..toMs]). */
    public Map<String, Object> overview(Long fromMs, Long toMs) {
        long now = Instant.now().toEpochMilli();
        long historyCutoff = fromMs != null ? Math.min(fromMs, now) : (now - 24L * 3600_000L);
        long maxFutureMs = toMs != null ? Math.max(toMs, now + 3600_000L) : Long.MAX_VALUE;
        List<Generator> all = generators.findAll().stream().sorted(Comparator.comparing(Generator::getName)).toList();
        Map<Long, String> names = all.stream().collect(Collectors.toMap(Generator::getId, Generator::getName, (a, b) -> a));
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("nowMs", now);
        out.put("tailSec", TAIL_SEC);

        List<Map<String, Object>> gens = new ArrayList<>();
        for (Generator g : all) {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("id", g.getId());
            m.put("name", g.getName());
            m.put("online", g.getStatus() == Generator.Status.ONLINE && !g.isMaintenance());
            m.put("slots", Math.max(1, g.getMaxConcurrentRuns()));
            gens.add(m);
        }
        out.put("generators", gens);

        List<Map<String, Object>> bars = new ArrayList<>();
        java.util.Set<Long> seenRuns = new java.util.HashSet<>();
        if (jdbc != null) {
            List<ActiveRunLite> activeList = queryActiveRunsLite();
            List<FinishedRunLite> finishedList = queryFinishedRunsLite(Instant.ofEpochMilli(historyCutoff), 300);

            List<Long> allRunIds = new ArrayList<>(activeList.size() + finishedList.size());
            activeList.forEach(r -> allRunIds.add(r.id()));
            finishedList.forEach(r -> allRunIds.add(r.id()));
            Map<Long, List<RunGenLite>> gensByRun = queryRunGeneratorsLite(allRunIds);

            for (ActiveRunLite r : activeList) {
                seenRuns.add(r.id());
                Instant startAnchor = r.plannedStartAt() != null ? r.plannedStartAt()
                        : (r.startedAt() != null ? r.startedAt() : r.queuedAt());
                if (startAnchor == null) {
                    continue;
                }
                long from = startAnchor.toEpochMilli();
                long effectiveStart = (r.plannedStartAt() == null && r.startedAt() == null) ? Math.max(now, from) : from;
                long span = r.configSpanSec();
                long runEnd = Math.max(now + 15_000, effectiveStart + Math.max(15L, span) * 1000L);
                long busyTo = Math.max(now + 30_000, effectiveStart + (span + TAIL_SEC) * 1000L);
                List<Long> genIds = activeGeneratorIdsOfLite(r, gensByRun.getOrDefault(r.id(), List.of()));
                String genNames = genIds.stream().map(gid -> names.getOrDefault(gid, "#" + gid)).collect(Collectors.joining(", "));
                for (Long gid : genIds) {
                    Map<String, Object> b = bar("run", gid, 1, r.scriptName(), r.profileName(), from, runEnd, r.id(), null);
                    b.put("busyTo", busyTo);
                    b.put("by", r.createdBy());
                    b.put("status", r.status());
                    b.put("genCount", genIds.size());
                    b.put("genNames", genNames);
                    b.put("scheduled", r.scheduled());
                    bars.add(b);
                }
            }

            for (FinishedRunLite r : finishedList) {
                if (seenRuns.contains(r.id()) || r.finishedAt() == null) {
                    continue;
                }
                long finMs = r.finishedAt().toEpochMilli();
                if (finMs < historyCutoff) {
                    continue;
                }
                Instant startAnchor = r.startedAt() != null ? r.startedAt()
                        : (r.plannedStartAt() != null ? r.plannedStartAt() : r.queuedAt());
                if (startAnchor == null) {
                    continue;
                }
                long startMs = startAnchor.toEpochMilli();
                if (startMs > maxFutureMs) {
                    continue;
                }
                long endMs = Math.max(startMs + 15_000L, finMs);
                List<Long> genIds = gensByRun.getOrDefault(r.id(), List.of()).stream()
                        .map(RunGenLite::generatorId)
                        .filter(java.util.Objects::nonNull)
                        .distinct()
                        .toList();
                String genNames = genIds.stream().map(gid -> names.getOrDefault(gid, "#" + gid)).collect(Collectors.joining(", "));
                List<Long> targets = genIds.isEmpty() ? java.util.Collections.singletonList(null) : genIds;
                for (Long gid : targets) {
                    Map<String, Object> b = bar("run", gid, 1, r.scriptName(), r.profileName(), startMs, endMs, r.id(), null);
                    b.put("busyTo", endMs);
                    b.put("by", r.createdBy());
                    b.put("status", r.status());
                    b.put("genCount", Math.max(1, genIds.size()));
                    b.put("genNames", genNames);
                    b.put("scheduled", r.scheduled());
                    b.put("historical", true);
                    bars.add(b);
                }
            }
        } else {
            List<Run> activeList = runs.activeAndQueuedRuns();
            List<Run> finishedList = runs.finishedSince(Instant.ofEpochMilli(historyCutoff), 300);

            List<Long> allRunIds = new ArrayList<>(activeList.size() + finishedList.size());
            activeList.forEach(r -> allRunIds.add(r.getId()));
            finishedList.forEach(r -> allRunIds.add(r.getId()));
            Map<Long, List<RunGenerator>> gensByRun = runs.generatorsByRunIds(allRunIds);

            for (Run r : activeList) {
                seenRuns.add(r.getId());
                long from = (r.getPlannedStartAt() != null ? r.getPlannedStartAt() : r.getStartedAt() != null ? r.getStartedAt() : r.getQueuedAt())
                        .toEpochMilli();
                long effectiveStart = (r.getPlannedStartAt() == null && r.getStartedAt() == null) ? Math.max(now, from) : from;
                long span = ConfigDuration.of(r.getK6Config()).totalSec();
                long runEnd = Math.max(now + 15_000, effectiveStart + Math.max(15L, span) * 1000L);
                long busyTo = Math.max(now + 30_000, effectiveStart + (span + TAIL_SEC) * 1000L);
                Object pn = r.getRequest() == null ? null : r.getRequest().get("loadProfileName");
                String profile = pn == null ? null : String.valueOf(pn);
                List<Long> genIds = activeGeneratorIdsOf(r, gensByRun.getOrDefault(r.getId(), List.of()));
                String genNames = genIds.stream().map(gid -> names.getOrDefault(gid, "#" + gid)).collect(Collectors.joining(", "));
                for (Long gid : genIds) {
                    Map<String, Object> b = bar("run", gid, 1, r.getScriptName(), profile, from, runEnd, r.getId(), null);
                    b.put("busyTo", busyTo);
                    b.put("by", r.getCreatedBy());
                    b.put("status", r.getStatus().name());
                    b.put("genCount", genIds.size());
                    b.put("genNames", genNames);
                    b.put("scheduled", r.getRequest() != null && r.getRequest().get("scheduleId") != null);
                    bars.add(b);
                }
            }

            // Недавние и исторические завершённые запуски (одним пакетным чтением без N+1 запросов)
            for (Run r : finishedList) {
                if (seenRuns.contains(r.getId()) || r.getFinishedAt() == null) {
                    continue;
                }
                long finMs = r.getFinishedAt().toEpochMilli();
                if (finMs < historyCutoff) {
                    continue;
                }
                long startMs = (r.getStartedAt() != null ? r.getStartedAt() : r.getPlannedStartAt() != null ? r.getPlannedStartAt() : r.getQueuedAt())
                        .toEpochMilli();
                if (startMs > maxFutureMs) {
                    continue;
                }
                long endMs = Math.max(startMs + 15_000L, finMs);
                Object pn = r.getRequest() == null ? null : r.getRequest().get("loadProfileName");
                String profile = pn == null ? null : String.valueOf(pn);
                List<Long> genIds = gensByRun.getOrDefault(r.getId(), List.of()).stream()
                        .map(RunGenerator::getGeneratorId)
                        .filter(java.util.Objects::nonNull)
                        .distinct()
                        .toList();
                String genNames = genIds.stream().map(gid -> names.getOrDefault(gid, "#" + gid)).collect(Collectors.joining(", "));
                List<Long> targets = genIds.isEmpty() ? java.util.Collections.singletonList(null) : genIds;
                for (Long gid : targets) {
                    Map<String, Object> b = bar("run", gid, 1, r.getScriptName(), profile, startMs, endMs, r.getId(), null);
                    b.put("busyTo", endMs);
                    b.put("by", r.getCreatedBy());
                    b.put("status", r.getStatus().name());
                    b.put("genCount", Math.max(1, genIds.size()));
                    b.put("genNames", genNames);
                    b.put("scheduled", r.getRequest() != null && r.getRequest().get("scheduleId") != null);
                    b.put("historical", true);
                    bars.add(b);
                }
            }
        }

        List<ScheduledRunStore.Item> activeScheduled = store.active();
        Map<Long, Integer> scheduledDurations = durationsForItems(activeScheduled);
        for (ScheduledRunStore.Item it : activeScheduled) {
            int n = !it.generatorIds().isEmpty() ? it.generatorIds().size() : it.generatorCount() == null ? 1 : it.generatorCount();
            int sec = scheduledDurations.getOrDefault(it.id(), durationSecFor(it));
            long from = it.runAt().toEpochMilli();
            long runEnd = from + Math.max(15L, sec) * 1000L;
            long busyTo = from + (sec + TAIL_SEC) * 1000L;
            String intensity = it.intensity().entrySet().stream()
                    .map(e -> e.getKey() + " " + java.math.BigDecimal.valueOf(e.getValue()).stripTrailingZeros().toPlainString() + "%")
                    .collect(Collectors.joining(", "));
            String genNames = it.generatorIds().isEmpty() ? "" : it.generatorIds().stream().map(id -> names.getOrDefault(id, "#" + id))
                    .collect(Collectors.joining(", "));
            List<Long> targets = it.generatorIds().isEmpty() ? java.util.Collections.singletonList(null) : it.generatorIds();
            for (Long id : targets) {
                Map<String, Object> b = bar("scheduled", id, id == null ? n : 1, it.scriptName(), it.profileName(), from, runEnd, null, it.id());
                b.put("busyTo", busyTo);
                b.put("by", it.createdBy());
                b.put("status", it.status().name());
                b.put("genCount", n);
                b.put("genNames", genNames);
                b.put("intensity", intensity.isEmpty() ? "как в скрипте" : intensity);
                b.put("env", it.env() == null ? "как в скрипте" : it.env().isEmpty() ? "без переменных" : String.join(", ", it.env().keySet()));
                b.put("durationSec", sec);
                bars.add(b);
            }
        }
        out.put("bars", bars);
        return out;
    }

    /**
     * Снимок занятости генераторов для расчёта слотов и сдвига очереди: активные запуски, недавно завершившиеся запуски
     * (держат 5-минутную паузу охлаждения после окончания, чтобы сдвиг очереди не запускал следующий тест вплотную)
     * и все ожидающие/стартующие записи расписания.
     */
    Snapshot snapshot() {
        long now = Instant.now().toEpochMilli();
        List<Generator> all = generators.findAll().stream().sorted(Comparator.comparing(Generator::getName)).toList();
        List<Snapshot.GenSlot> gens = new ArrayList<>(all.size());
        for (Generator g : all) {
            gens.add(new Snapshot.GenSlot(g.getId(), g.getName(),
                    g.getStatus() == Generator.Status.ONLINE && !g.isMaintenance(),
                    Math.max(1, g.getMaxConcurrentRuns())));
        }
        List<Snapshot.SlotBar> bars = new ArrayList<>();
        java.util.Set<Long> activeRunIds = new java.util.HashSet<>();
        long cooldownCutoff = now - TAIL_SEC * 1000L;
        if (jdbc != null) {
            List<ActiveRunLite> activeList = queryActiveRunsLite();
            List<FinishedRunLite> cooldownRuns = queryFinishedRunsLite(Instant.ofEpochMilli(cooldownCutoff), 30);

            List<Long> batchIds = new ArrayList<>(activeList.size() + cooldownRuns.size());
            activeList.forEach(r -> batchIds.add(r.id()));
            cooldownRuns.forEach(r -> batchIds.add(r.id()));
            Map<Long, List<RunGenLite>> gensByRun = queryRunGeneratorsLite(batchIds);

            for (ActiveRunLite r : activeList) {
                activeRunIds.add(r.id());
                Instant startAnchor = r.plannedStartAt() != null ? r.plannedStartAt()
                        : (r.startedAt() != null ? r.startedAt() : r.queuedAt());
                if (startAnchor == null) {
                    continue;
                }
                long from = startAnchor.toEpochMilli();
                long effectiveStart = (r.plannedStartAt() == null && r.startedAt() == null) ? Math.max(now, from) : from;
                long span = r.configSpanSec();
                long to = Math.max(now + 30_000, effectiveStart + (span + TAIL_SEC) * 1000L);
                for (Long gid : activeGeneratorIdsOfLite(r, gensByRun.getOrDefault(r.id(), List.of()))) {
                    bars.add(new Snapshot.SlotBar(from, to, gid, null, 1));
                }
            }
            for (FinishedRunLite r : cooldownRuns) {
                if (activeRunIds.contains(r.id()) || r.finishedAt() == null) {
                    continue;
                }
                long fin = r.finishedAt().toEpochMilli();
                if (fin <= cooldownCutoff) {
                    continue;
                }
                long to = fin + TAIL_SEC * 1000L;
                for (RunGenLite rg : gensByRun.getOrDefault(r.id(), List.of())) {
                    if (rg.generatorId() != null) {
                        bars.add(new Snapshot.SlotBar(fin, to, rg.generatorId(), null, 1));
                    }
                }
            }
        } else {
            List<Run> activeList = runs.activeAndQueuedRuns();
            List<Run> cooldownRuns = runs.finishedSince(Instant.ofEpochMilli(cooldownCutoff), 30);

            List<Long> batchIds = new ArrayList<>(activeList.size() + cooldownRuns.size());
            activeList.forEach(r -> batchIds.add(r.getId()));
            cooldownRuns.forEach(r -> batchIds.add(r.getId()));
            Map<Long, List<RunGenerator>> gensByRun = runs.generatorsByRunIds(batchIds);

            for (Run r : activeList) {
                activeRunIds.add(r.getId());
                long from = (r.getPlannedStartAt() != null ? r.getPlannedStartAt() : r.getStartedAt() != null ? r.getStartedAt() : r.getQueuedAt())
                        .toEpochMilli();
                long effectiveStart = (r.getPlannedStartAt() == null && r.getStartedAt() == null) ? Math.max(now, from) : from;
                long span = ConfigDuration.of(r.getK6Config()).totalSec();
                long to = Math.max(now + 30_000, effectiveStart + (span + TAIL_SEC) * 1000L);
                for (Long gid : activeGeneratorIdsOf(r, gensByRun.getOrDefault(r.getId(), List.of()))) {
                    bars.add(new Snapshot.SlotBar(from, to, gid, null, 1));
                }
            }
            for (Run r : cooldownRuns) {
                if (activeRunIds.contains(r.getId()) || r.getFinishedAt() == null) {
                    continue;
                }
                long fin = r.getFinishedAt().toEpochMilli();
                if (fin <= cooldownCutoff) {
                    continue;
                }
                long to = fin + TAIL_SEC * 1000L;
                for (RunGenerator rg : gensByRun.getOrDefault(r.getId(), List.of())) {
                    if (rg.getGeneratorId() != null) {
                        bars.add(new Snapshot.SlotBar(fin, to, rg.getGeneratorId(), null, 1));
                    }
                }
            }
        }
        List<ScheduledRunStore.Item> activeScheduled = store.active();
        Map<Long, Integer> scheduledDurations = durationsForItems(activeScheduled);
        for (ScheduledRunStore.Item it : activeScheduled) {
            int n = !it.generatorIds().isEmpty() ? it.generatorIds().size() : it.generatorCount() == null ? 1 : it.generatorCount();
            int sec = scheduledDurations.getOrDefault(it.id(), durationSecFor(it));
            long from = it.runAt().toEpochMilli();
            long to = from + (sec + TAIL_SEC) * 1000L;
            if (it.generatorIds().isEmpty()) {
                bars.add(new Snapshot.SlotBar(from, to, null, it.id(), n));
            } else {
                for (Long gid : it.generatorIds()) {
                    bars.add(new Snapshot.SlotBar(from, to, gid, it.id(), 1));
                }
            }
        }
        return new Snapshot(gens, bars);
    }

    /**
     * Снимок только активных (текущих) запусков — без ожидающих записей расписания и без остывания завершившихся тестов.
     * Используется при снятии паузы для перекладки всей очереди в исходном порядке.
     */
    Snapshot snapshotRunningOnly() {
        long now = Instant.now().toEpochMilli();
        List<Generator> all = generators.findAll().stream().sorted(Comparator.comparing(Generator::getName)).toList();
        List<Snapshot.GenSlot> gens = new ArrayList<>(all.size());
        for (Generator g : all) {
            gens.add(new Snapshot.GenSlot(g.getId(), g.getName(),
                    g.getStatus() == Generator.Status.ONLINE && !g.isMaintenance(),
                    Math.max(1, g.getMaxConcurrentRuns())));
        }
        List<Snapshot.SlotBar> bars = new ArrayList<>();
        if (jdbc != null) {
            List<ActiveRunLite> activeList = queryActiveRunsLite();
            Map<Long, List<RunGenLite>> gensByRun = queryRunGeneratorsLite(activeList.stream().map(ActiveRunLite::id).toList());
            for (ActiveRunLite r : activeList) {
                Instant startAnchor = r.plannedStartAt() != null ? r.plannedStartAt()
                        : (r.startedAt() != null ? r.startedAt() : r.queuedAt());
                if (startAnchor == null) {
                    continue;
                }
                long from = startAnchor.toEpochMilli();
                long effectiveStart = (r.plannedStartAt() == null && r.startedAt() == null) ? Math.max(now, from) : from;
                long span = r.configSpanSec();
                long to = Math.max(now + 30_000, effectiveStart + (span + TAIL_SEC) * 1000L);
                for (Long gid : activeGeneratorIdsOfLite(r, gensByRun.getOrDefault(r.id(), List.of()))) {
                    bars.add(new Snapshot.SlotBar(from, to, gid, null, 1));
                }
            }
        } else {
            List<Run> activeList = runs.activeAndQueuedRuns();
            Map<Long, List<RunGenerator>> gensByRun = runs.generatorsByRunIds(activeList.stream().map(Run::getId).toList());
            for (Run r : activeList) {
                long from = (r.getPlannedStartAt() != null ? r.getPlannedStartAt() : r.getStartedAt() != null ? r.getStartedAt() : r.getQueuedAt())
                        .toEpochMilli();
                long effectiveStart = (r.getPlannedStartAt() == null && r.getStartedAt() == null) ? Math.max(now, from) : from;
                long span = ConfigDuration.of(r.getK6Config()).totalSec();
                long to = Math.max(now + 30_000, effectiveStart + (span + TAIL_SEC) * 1000L);
                for (Long gid : activeGeneratorIdsOf(r, gensByRun.getOrDefault(r.getId(), List.of()))) {
                    bars.add(new Snapshot.SlotBar(from, to, gid, null, 1));
                }
            }
        }
        return new Snapshot(gens, bars);
    }

    /** Идентификаторы генераторов активного запуска: из run_generator, а если они ещё не созданы — из request["generators"]. */
    List<Long> activeGeneratorIdsOf(Run r) {
        return activeGeneratorIdsOf(r, runs.generatorsOf(r.getId()));
    }

    List<Long> activeGeneratorIdsOf(Run r, List<RunGenerator> assigned) {
        List<Long> out = new ArrayList<>();
        for (RunGenerator rg : assigned) {
            if (rg.getGeneratorId() != null && !rg.getStatus().isDone()) {
                out.add(rg.getGeneratorId());
            }
        }
        if (out.isEmpty() && r.getRequest() != null && r.getRequest().get("generators") instanceof List<?> sel) {
            for (Object item : sel) {
                if (item instanceof Map<?, ?> m && m.get("id") instanceof Number num) {
                    out.add(num.longValue());
                }
            }
        }
        return out;
    }

    /**
     * Снимок активных (идущих сейчас) запусков и недавно завершившихся запусков (5-минутная пауза остывания),
     * но БЕЗ ожидающих записей расписания — для вставки нового теста в начало очереди (после текущего теста) и сдвига остальных.
     */
    Snapshot snapshotRunningWithCooldown() {
        Snapshot snap = snapshotRunningOnly();
        long now = Instant.now().toEpochMilli();
        java.util.Set<Long> activeRunIds = new java.util.HashSet<>();
        long cooldownCutoff = now - TAIL_SEC * 1000L;
        if (jdbc != null) {
            jdbc.query("select id from run where status in ('QUEUED', 'PREPARING', 'RUNNING', 'STOPPING')", rs -> {
                activeRunIds.add(rs.getLong(1));
            });
            List<FinishedRunLite> cooldownRuns = queryFinishedRunsLite(Instant.ofEpochMilli(cooldownCutoff), 30);
            Map<Long, List<RunGenLite>> gensByRun = queryRunGeneratorsLite(cooldownRuns.stream().map(FinishedRunLite::id).toList());
            for (FinishedRunLite r : cooldownRuns) {
                if (activeRunIds.contains(r.id()) || r.finishedAt() == null) {
                    continue;
                }
                long fin = r.finishedAt().toEpochMilli();
                if (fin <= cooldownCutoff) {
                    continue;
                }
                long to = fin + TAIL_SEC * 1000L;
                for (RunGenLite rg : gensByRun.getOrDefault(r.id(), List.of())) {
                    if (rg.generatorId() != null) {
                        snap.bars.add(new Snapshot.SlotBar(fin, to, rg.generatorId(), null, 1));
                    }
                }
            }
            return snap;
        }
        runs.activeAndQueuedRuns().forEach(r -> activeRunIds.add(r.getId()));
        List<Run> cooldownRuns = runs.finishedSince(Instant.ofEpochMilli(cooldownCutoff), 30);
        Map<Long, List<RunGenerator>> gensByRun = runs.generatorsByRunIds(cooldownRuns.stream().map(Run::getId).toList());
        for (Run r : cooldownRuns) {
            if (activeRunIds.contains(r.getId()) || r.getFinishedAt() == null) {
                continue;
            }
            long fin = r.getFinishedAt().toEpochMilli();
            if (fin <= cooldownCutoff) {
                continue;
            }
            long to = fin + TAIL_SEC * 1000L;
            for (RunGenerator rg : gensByRun.getOrDefault(r.getId(), List.of())) {
                if (rg.getGeneratorId() != null) {
                    snap.bars.add(new Snapshot.SlotBar(fin, to, rg.getGeneratorId(), null, 1));
                }
            }
        }
        return snap;
    }

    private static boolean hasLiveControl(ScheduledRunStore.Item it) {
        return it != null && it.liveControl() != null && !it.liveControl().isEmpty()
                && !Boolean.FALSE.equals(it.liveControl().get("enabled"));
    }

    int durationSecFor(ScheduledRunStore.Item it) {
        int n = !it.generatorIds().isEmpty() ? it.generatorIds().size() : it.generatorCount() == null ? 1 : it.generatorCount();
        int sec = durationSec(it.scriptId(), it.profileId(), Math.max(1, n));
        return hasLiveControl(it) ? Math.max(60, sec) : sec;
    }

    /**
     * Самое раннее время не раньше notBefore, когда свободны выбранные генераторы (ids) или любые n штук (ids пусты) на весь запуск с паузой.
     * Кандидаты: сам notBefore и уникальные моменты окончания существующих полос (с учётом паузы).
     */
    public Instant earliestSlot(List<Long> ids, int n, int durationSec, Instant notBefore) {
        return earliestSlot(snapshot(), ids, n, durationSec, notBefore);
    }

    Instant earliestSlot(Snapshot snap, List<Long> ids, int n, int durationSec, Instant notBefore) {
        long minMs = notBefore.toEpochMilli();
        TreeSet<Long> cand = new TreeSet<>();
        cand.add(minMs);
        for (Snapshot.SlotBar b : snap.bars) {
            if (b.toMs() > minMs) {
                cand.add(b.toMs());
            }
        }
        for (long t : cand) {
            Instant at = Instant.ofEpochMilli(t);
            if (ids.isEmpty()) {
                if (findFree(snap, t, durationSec, n) != null) {
                    return at;
                }
            } else if (busyNames(snap, ids, t, durationSec).isEmpty()) {
                return at;
            }
        }
        throw new IllegalArgumentException("Не удалось найти время, когда свободно нужное число генераторов (нужно " + (ids.isEmpty() ? n : ids.size())
                + "): проверьте, что генераторы в сети");
    }

    public void requireFree(List<Long> ids, Instant runAt, int durationSec) {
        requireFree(snapshot(), ids, runAt, durationSec);
    }

    void requireFree(Snapshot snap, List<Long> ids, Instant runAt, int durationSec) {
        List<String> busy = busyNames(snap, ids, runAt.toEpochMilli(), durationSec);
        if (!busy.isEmpty()) {
            throw new IllegalArgumentException("Генераторы заняты на это время (с паузой " + TAIL_SEC / 60 + " мин между запусками): " + String.join(", ", busy)
                    + ". Выберите другое время или нажмите «Ближайшее свободное» на таймлайне");
        }
    }

    /** Пиковое одновременное число занятых слотов на генераторе gid в полуинтервале [start, end). */
    private static int peakOverlap(List<Snapshot.SlotBar> bars, long gid, long start, long end) {
        List<Snapshot.SlotBar> relevant = new ArrayList<>();
        for (Snapshot.SlotBar b : bars) {
            if (b.generatorId() != null && b.generatorId() == gid && b.fromMs() < end && b.toMs() > start) {
                relevant.add(b);
            }
        }
        if (relevant.size() <= 1) {
            return relevant.size();
        }
        int peak = 0;
        // проверяем в точке start и в начале каждого пересекающегося бара внутри (start, end)
        for (int i = -1; i < relevant.size(); i++) {
            long t = i < 0 ? start : Math.max(start, relevant.get(i).fromMs());
            if (t >= end) {
                continue;
            }
            int active = 0;
            for (Snapshot.SlotBar b : relevant) {
                if (b.fromMs() <= t && b.toMs() > t) {
                    active++;
                }
            }
            if (active > peak) {
                peak = active;
            }
        }
        return peak;
    }

    private static int remSlots(Snapshot.GenSlot g, List<Snapshot.SlotBar> bars, long start, long end) {
        if (!g.online()) {
            return 0;
        }
        return Math.max(0, g.slots() - peakOverlap(bars, g.id(), start, end));
    }

    private static List<String> busyNames(Snapshot snap, List<Long> ids, long start, int durationSec) {
        long end = start + (long) (Math.max(1, durationSec) + TAIL_SEC) * 1000L;
        List<String> busy = new ArrayList<>();
        int freeOnlineSlotsOutsideIds = 0;
        int extraFreeSlotsInsideIds = 0;
        Map<Long, Snapshot.GenSlot> byId = new HashMap<>();
        for (Snapshot.GenSlot g : snap.generators) {
            byId.put(g.id(), g);
            int rem = remSlots(g, snap.bars, start, end);
            if (!ids.contains(g.id())) {
                freeOnlineSlotsOutsideIds += rem;
                continue;
            }
            if (!g.online()) {
                busy.add(g.name() + " (недоступен)");
            } else if (rem <= 0) {
                busy.add(g.name());
            } else {
                extraFreeSlotsInsideIds += (rem - 1);
            }
        }
        for (Long reqId : ids) {
            if (!byId.containsKey(reqId)) {
                busy.add("#" + reqId + " (не найден)");
            }
        }
        if (busy.isEmpty()) {
            int reservedByPool = peakPoolDemand(snap.bars, start, end);
            if (reservedByPool > freeOnlineSlotsOutsideIds + extraFreeSlotsInsideIds) {
                for (Long reqId : ids) {
                    Snapshot.GenSlot g = byId.get(reqId);
                    if (g != null) {
                        busy.add(g.name());
                    }
                }
            }
        }
        return busy;
    }

    public List<Long> pickFree(Instant runAt, int durationSec, int n) {
        return pickFree(snapshot(), runAt, durationSec, n);
    }

    List<Long> pickFree(Snapshot snap, Instant runAt, int durationSec, int n) {
        long start = runAt.toEpochMilli();
        List<Long> picked = findFree(snap, start, durationSec, n);
        if (picked == null) {
            int avail = countFree(snap, start, durationSec);
            throw new IllegalArgumentException("На это время свободно генераторов: " + Math.max(0, avail) + ", а нужно " + n
                    + ". Выберите другое время или нажмите «Ближайшее свободное» на таймлайне");
        }
        return picked;
    }

    /**
     * Подбирает {@code n} свободных генераторов пула на указанное время (исключая собственные полосы {@code excludeScheduleId}),
     * сохраняя {@code preferredIds}, если все они в сети и свободны.
     */
    List<Long> tryPickFree(Snapshot snap, Long excludeScheduleId, Instant runAt, int durationSec, int n, List<Long> preferredIds) {
        Snapshot view = excludeScheduleId == null ? snap : new Snapshot(
                snap.generators,
                snap.bars.stream().filter(b -> !(b.scheduleId() != null && b.scheduleId().equals(excludeScheduleId))).toList()
        );
        long start = runAt.toEpochMilli();
        if (preferredIds != null && preferredIds.size() == n && busyNames(view, preferredIds, start, durationSec).isEmpty()) {
            return preferredIds;
        }
        List<Long> picked = findFree(view, start, durationSec, n);
        return picked != null ? picked : (preferredIds == null ? List.of() : preferredIds);
    }

    private static List<Long> findFree(Snapshot snap, long start, int durationSec, int n) {
        long end = start + (long) (Math.max(1, durationSec) + TAIL_SEC) * 1000L;
        int reservedByPool = peakPoolDemand(snap.bars, start, end);
        record HostRem(long id, int rem, int order) {
        }
        List<HostRem> free = new ArrayList<>();
        int totalRemSlots = 0;
        int idx = 0;
        for (Snapshot.GenSlot g : snap.generators) {
            int rem = remSlots(g, snap.bars, start, end);
            if (rem > 0) {
                free.add(new HostRem(g.id(), rem, idx));
                totalRemSlots += rem;
            }
            idx++;
        }
        if (free.size() < n || totalRemSlots - reservedByPool < n) {
            return null;
        }
        free.sort((a, b) -> a.rem() != b.rem() ? Integer.compare(b.rem(), a.rem()) : Integer.compare(a.order(), b.order()));
        List<Long> out = new ArrayList<>(n);
        for (int i = 0; i < n; i++) {
            out.add(free.get(i).id());
        }
        return out;
    }

    private static int countFree(Snapshot snap, long start, int durationSec) {
        long end = start + (long) (Math.max(1, durationSec) + TAIL_SEC) * 1000L;
        int reservedByPool = peakPoolDemand(snap.bars, start, end);
        int freeHosts = 0;
        int totalRemSlots = 0;
        for (Snapshot.GenSlot g : snap.generators) {
            int rem = remSlots(g, snap.bars, start, end);
            if (rem > 0) {
                freeHosts++;
                totalRemSlots += rem;
            }
        }
        return Math.max(0, Math.min(freeHosts, totalRemSlots - reservedByPool));
    }

    /** Пиковая одновременная потребность пуловых записей на отрезке [start, end) методом сканирующей прямой. */
    private static int peakPoolDemand(List<Snapshot.SlotBar> bars, long start, long end) {
        List<long[]> events = new ArrayList<>();
        java.util.Set<Long> seen = new java.util.HashSet<>();
        for (Snapshot.SlotBar b : bars) {
            if (b.generatorId() != null || b.scheduleId() == null || b.fromMs() >= end || b.toMs() <= start) {
                continue;
            }
            if (!seen.add(b.scheduleId())) {
                continue;
            }
            long lo = Math.max(start, b.fromMs());
            long hi = Math.min(end, b.toMs());
            if (hi > lo) {
                events.add(new long[]{lo, b.count()});
                events.add(new long[]{hi, -b.count()});
            }
        }
        events.sort((a, b) -> a[0] != b[0] ? Long.compare(a[0], b[0]) : Long.compare(a[1], b[1]));
        int cur = 0, peak = 0;
        for (long[] ev : events) {
            cur += (int) ev[1];
            if (cur > peak) {
                peak = cur;
            }
        }
        return peak;
    }

    /**
     * Самое раннее время не раньше notBefore, когда все генераторы записи свободны на весь её интервал (с паузой).
     * Свои полосы записи не учитываются. null - раньше назначенного времени освободиться нечему.
     */
    public Instant earliestStart(ScheduledRunStore.Item it, Instant notBefore) {
        return earliestStart(snapshot(), it, notBefore, true);
    }

    Instant earliestStart(Snapshot snap, ScheduledRunStore.Item it, Instant notBefore) {
        return earliestStart(snap, it, notBefore, true);
    }

    /**
     * Самое раннее время не раньше notBefore, когда генераторы записи свободны на весь её интервал, без ограничения назначенным временем
     * (для просроченных записей после снятия паузы). Если генераторы не назначены - notBefore.
     */
    public Instant earliestFreeStart(ScheduledRunStore.Item it, Instant notBefore) {
        Instant t = earliestStart(snapshot(), it, notBefore, false);
        return t == null ? notBefore : t;
    }

    private Instant earliestStart(Snapshot snap, ScheduledRunStore.Item it, Instant notBefore, boolean onlyBeforeRunAt) {
        long minMs = notBefore.toEpochMilli();
        if (it.isPool()) {
            int dur = durationSecFor(it);
            int n = it.generatorCount() != null ? Math.max(1, it.generatorCount()) : Math.max(1, it.generatorIds().size());
            List<Snapshot.SlotBar> otherBars = snap.bars.stream()
                    .filter(b -> !(b.scheduleId() != null && b.scheduleId() == it.id()))
                    .toList();
            Snapshot filtered = new Snapshot(snap.generators, otherBars);
            TreeSet<Long> candidates = new TreeSet<>();
            candidates.add(minMs);
            for (Snapshot.SlotBar b : otherBars) {
                if (b.toMs() > minMs) {
                    candidates.add(b.toMs());
                }
            }
            for (long t : candidates) {
                if (onlyBeforeRunAt && t >= it.runAt().toEpochMilli()) {
                    return null;
                }
                if (findFree(filtered, t, dur, n) != null) {
                    return Instant.ofEpochMilli(t);
                }
            }
            return null;
        }
        int dur = durationSecFor(it);
        Map<Long, Snapshot.GenSlot> genById = new HashMap<>();
        for (Snapshot.GenSlot g : snap.generators) {
            genById.put(g.id(), g);
        }
        // Если хотя бы один целевой генератор сейчас OFFLINE или в maintenance — автосдвиг очереди не должен переносить тест на текущий момент
        for (Long gid : it.generatorIds()) {
            Snapshot.GenSlot gs = genById.get(gid);
            if (gs == null || !gs.online()) {
                return null;
            }
        }
        List<Snapshot.SlotBar> otherBars = snap.bars.stream()
                .filter(b -> !(b.scheduleId() != null && b.scheduleId() == it.id()))
                .toList();
        Snapshot filtered = new Snapshot(snap.generators, otherBars);
        TreeSet<Long> candidates = new TreeSet<>();
        candidates.add(minMs);
        for (Snapshot.SlotBar b : otherBars) {
            if ((b.generatorId() == null || it.generatorIds().contains(b.generatorId())) && b.toMs() > minMs) {
                candidates.add(b.toMs());
            }
        }
        for (long t : candidates) {
            if (onlyBeforeRunAt && t >= it.runAt().toEpochMilli()) {
                return null;
            }
            if (busyNames(filtered, it.generatorIds(), t, dur).isEmpty()) {
                return Instant.ofEpochMilli(t);
            }
        }
        return null;
    }

    /**
     * Пакетный расчёт плановых длительностей для списка записей расписания без N+1 запросов к PostgreSQL:
     * метаданные версий скриптов и updatedAt профилей загружаются двумя лёгкими проекционными запросами без TOAST JSONB,
     * а результаты кэшируются на 15 минут по ключу (scriptId, latestVersionId, versionSha, scriptUpdatedAt, profileId, profileUpdatedAt, generatorCount).
     */
    public Map<Long, Integer> durationsForItems(java.util.Collection<ScheduledRunStore.Item> items) {
        if (items == null || items.isEmpty()) {
            return Map.of();
        }
        long now = System.currentTimeMillis();
        java.util.Set<Long> scriptIds = new java.util.LinkedHashSet<>();
        java.util.Set<Long> profileIds = new java.util.LinkedHashSet<>();
        for (ScheduledRunStore.Item it : items) {
            if (it != null) {
                scriptIds.add(it.scriptId());
                if (it.profileId() != null) {
                    profileIds.add(it.profileId());
                }
            }
        }
        Map<Long, ScriptStamp> scriptStamps = fetchScriptStamps(scriptIds);
        Map<Long, Long> profileStamps = fetchProfileUpdatedMillis(profileIds);

        Map<Long, ru.k6lab.server.script.Script> missScriptCache = new HashMap<>();
        Map<Long, ru.k6lab.server.script.ScriptVersion> missVerCache = new HashMap<>();
        Map<Long, List<ru.k6lab.server.load.LoadOperation>> missOpsCache = new HashMap<>();

        Map<Long, Integer> out = new LinkedHashMap<>(items.size());
        for (ScheduledRunStore.Item it : items) {
            if (it == null) {
                continue;
            }
            int n = !it.generatorIds().isEmpty()
                    ? it.generatorIds().size()
                    : (it.generatorCount() == null ? 1 : Math.max(1, it.generatorCount()));
            ScriptStamp ss = scriptStamps.getOrDefault(it.scriptId(), new ScriptStamp(0L, 0L, ""));
            long profId = it.profileId() != null ? it.profileId() : 0L;
            long profUpd = it.profileId() == null ? 0L : profileStamps.getOrDefault(it.profileId(), -1L);
            DurationCacheKey key = new DurationCacheKey(
                    it.scriptId(), ss.latestVersionId(), ss.versionSha(),
                    ss.updatedAtMillis(), profId, profUpd, n);
            CachedPlanDuration hit = durationCache.get(key);
            int baseSec;
            if (hit != null && hit.expiresAtMs() > now) {
                baseSec = hit.sec();
            } else {
                baseSec = computeDurationWithMissCaches(it.scriptId(), it.profileId(), n,
                        missScriptCache, missVerCache, missOpsCache);
                durationCache.put(key, new CachedPlanDuration(now + DURATION_CACHE_TTL_MS, baseSec));
            }
            int effSec = hasLiveControl(it) ? Math.max(60, baseSec) : baseSec;
            out.put(it.id(), effSec);
        }
        return out;
    }

    private int durationSec(long scriptId, Long profileId, int n) {
        int gens = Math.max(1, n);
        DurationCacheKey key = resolveSingleDurationKey(scriptId, profileId, gens);
        long now = System.currentTimeMillis();
        CachedPlanDuration hit = durationCache.get(key);
        if (hit != null && hit.expiresAtMs() > now) {
            return hit.sec();
        }
        int computed;
        try {
            LoadService.BuiltLoad built = profileId == null ? null : load.fromProfile(scriptId, profileId);
            RunPlan plan = planner.plan(scriptId, gens, built);
            int sec = plan.totalSec();
            computed = sec > 0 ? sec : FALLBACK_SEC;
        } catch (RuntimeException e) {
            computed = FALLBACK_SEC;
        }
        durationCache.put(key, new CachedPlanDuration(now + DURATION_CACHE_TTL_MS, computed));
        return computed;
    }

    private int computeDurationWithMissCaches(long scriptId, Long profileId, int gens,
                                              Map<Long, ru.k6lab.server.script.Script> scriptCache,
                                              Map<Long, ru.k6lab.server.script.ScriptVersion> verCache,
                                              Map<Long, List<ru.k6lab.server.load.LoadOperation>> opsCache) {
        try {
            ru.k6lab.server.script.Script s = scriptCache.computeIfAbsent(scriptId, scripts::get);
            if (!verCache.containsKey(scriptId)) {
                verCache.put(scriptId, scripts.latest(scriptId).orElse(null));
            }
            ru.k6lab.server.script.ScriptVersion latest = verCache.get(scriptId);
            List<ru.k6lab.server.load.LoadOperation> baseOps = opsCache.computeIfAbsent(scriptId, sid ->
                    load.activeOf(latest, load.operations(sid)).stream()
                            .filter(ru.k6lab.server.load.LoadOperation::isEnabled)
                            .toList());
            LoadService.BuiltLoad built = profileId == null ? null : load.fromProfile(scriptId, profileId);
            RunPlan plan = planner.plan(s, latest, baseOps, gens, built);
            if (plan == null) {
                plan = planner.plan(scriptId, gens, built);
            }
            int sec = plan != null ? plan.totalSec() : 0;
            return sec > 0 ? sec : FALLBACK_SEC;
        } catch (RuntimeException e) {
            return FALLBACK_SEC;
        }
    }

    private DurationCacheKey resolveSingleDurationKey(long scriptId, Long profileId, int gens) {
        if (jdbc != null) {
            if (profileId == null) {
                List<DurationCacheKey> rows = jdbc.query("""
                        select s.updated_at, v.id as vid, v.sha256 as vsha
                        from script s
                        left join lateral (
                            select id, sha256 from script_version sv
                            where sv.script_id = s.id
                            order by sv.number desc
                            limit 1
                        ) v on true
                        where s.id = ?
                        """, (rs, rn) -> {
                    java.sql.Timestamp su = rs.getTimestamp("updated_at");
                    long suMs = su != null ? su.getTime() : 0L;
                    long vid = rs.getLong("vid");
                    if (rs.wasNull()) vid = 0L;
                    String vsha = rs.getString("vsha");
                    return new DurationCacheKey(scriptId, vid, vsha != null ? vsha : "", suMs, 0L, 0L, gens);
                }, scriptId);
                if (!rows.isEmpty()) {
                    return rows.get(0);
                }
            } else {
                List<DurationCacheKey> rows = jdbc.query("""
                        select s.updated_at, v.id as vid, v.sha256 as vsha, p.updated_at as pupd
                        from script s
                        left join lateral (
                            select id, sha256 from script_version sv
                            where sv.script_id = s.id
                            order by sv.number desc
                            limit 1
                        ) v on true
                        left join load_profile p on p.script_id = s.id and p.id = ?
                        where s.id = ?
                        """, (rs, rn) -> {
                    java.sql.Timestamp su = rs.getTimestamp("updated_at");
                    long suMs = su != null ? su.getTime() : 0L;
                    long vid = rs.getLong("vid");
                    if (rs.wasNull()) vid = 0L;
                    String vsha = rs.getString("vsha");
                    java.sql.Timestamp pu = rs.getTimestamp("pupd");
                    long puMs = pu != null ? pu.getTime() : -1L;
                    return new DurationCacheKey(scriptId, vid, vsha != null ? vsha : "", suMs, profileId, puMs, gens);
                }, profileId, scriptId);
                if (!rows.isEmpty()) {
                    return rows.get(0);
                }
            }
            return new DurationCacheKey(scriptId, 0L, "", -1L, profileId != null ? profileId : 0L, -1L, gens);
        }
        long suMs = 0L;
        long vid = 0L;
        String vsha = "";
        try {
            var s = scripts.get(scriptId);
            if (s != null && s.getUpdatedAt() != null) {
                suMs = s.getUpdatedAt().toEpochMilli();
            }
            var vOpt = scripts.latest(scriptId);
            if (vOpt != null && vOpt.isPresent()) {
                var v = vOpt.get();
                vid = v.getId() != null ? v.getId() : 0L;
                vsha = v.getSha256() != null ? v.getSha256() : "";
            }
        } catch (RuntimeException ignored) {
        }
        return new DurationCacheKey(scriptId, vid, vsha, suMs, profileId != null ? profileId : 0L, 0L, gens);
    }

    private Map<Long, ScriptStamp> fetchScriptStamps(java.util.Collection<Long> scriptIds) {
        if (scriptIds == null || scriptIds.isEmpty()) {
            return Map.of();
        }
        if (jdbc != null) {
            String marks = String.join(",", java.util.Collections.nCopies(scriptIds.size(), "?"));
            Map<Long, ScriptStamp> out = new HashMap<>(scriptIds.size());
            jdbc.query("""
                    select s.id, s.updated_at, v.id as vid, v.sha256 as vsha
                    from script s
                    left join lateral (
                        select id, sha256 from script_version sv
                        where sv.script_id = s.id
                        order by sv.number desc
                        limit 1
                    ) v on true
                    where s.id in (""" + marks + ")", rs -> {
                long sid = rs.getLong("id");
                java.sql.Timestamp su = rs.getTimestamp("updated_at");
                long suMs = su != null ? su.getTime() : 0L;
                long vid = rs.getLong("vid");
                if (rs.wasNull()) vid = 0L;
                String vsha = rs.getString("vsha");
                out.put(sid, new ScriptStamp(suMs, vid, vsha != null ? vsha : ""));
            }, scriptIds.toArray());
            return out;
        }
        Map<Long, ScriptStamp> out = new HashMap<>(scriptIds.size());
        for (Long sid : scriptIds) {
            DurationCacheKey k = resolveSingleDurationKey(sid, null, 1);
            out.put(sid, new ScriptStamp(k.scriptUpdatedAtMillis(), k.latestVersionId(), k.versionSha()));
        }
        return out;
    }

    private Map<Long, Long> fetchProfileUpdatedMillis(java.util.Collection<Long> profileIds) {
        if (profileIds == null || profileIds.isEmpty() || jdbc == null) {
            return Map.of();
        }
        String marks = String.join(",", java.util.Collections.nCopies(profileIds.size(), "?"));
        Map<Long, Long> out = new HashMap<>(profileIds.size());
        jdbc.query("select id, updated_at from load_profile where id in (" + marks + ")", rs -> {
            java.sql.Timestamp ts = rs.getTimestamp("updated_at");
            out.put(rs.getLong("id"), ts != null ? ts.getTime() : 0L);
        }, profileIds.toArray());
        return out;
    }

    private List<ActiveRunLite> queryActiveRunsLite() {
        record RawActive(long id, String scriptName, String profileName, String status,
                         Instant queuedAt, Instant plannedStartAt, Instant startedAt,
                         String createdBy, boolean scheduled, List<Long> reqGenIds) {
        }
        List<RawActive> rawRows = jdbc.query("""
                select id, script_name, status, queued_at, planned_start_at, started_at, created_by,
                       request ->> 'loadProfileName' as profile_name,
                       (request ->> 'scheduleId') is not null as is_scheduled,
                       (request -> 'generators')::text as req_gens
                from run
                where status in ('QUEUED', 'PREPARING', 'RUNNING', 'STOPPING')
                """, (rs, rn) -> {
            java.sql.Timestamp qa = rs.getTimestamp("queued_at");
            java.sql.Timestamp pa = rs.getTimestamp("planned_start_at");
            java.sql.Timestamp sa = rs.getTimestamp("started_at");
            return new RawActive(
                    rs.getLong("id"),
                    rs.getString("script_name"),
                    rs.getString("profile_name"),
                    rs.getString("status"),
                    qa != null ? qa.toInstant() : null,
                    pa != null ? pa.toInstant() : null,
                    sa != null ? sa.toInstant() : null,
                    rs.getString("created_by"),
                    rs.getBoolean("is_scheduled"),
                    parseRequestGenIds(rs.getString("req_gens"))
            );
        });
        if (rawRows.isEmpty()) {
            return List.of();
        }
        List<Long> missingSpanIds = new ArrayList<>();
        for (RawActive r : rawRows) {
            if (!activeRunSpanCache.containsKey(r.id())) {
                missingSpanIds.add(r.id());
            }
        }
        if (!missingSpanIds.isEmpty()) {
            String marks = String.join(",", java.util.Collections.nCopies(missingSpanIds.size(), "?"));
            jdbc.query("select id, k6_config::text from run where id in (" + marks + ")", rs -> {
                long rid = rs.getLong(1);
                String cfgJson = rs.getString(2);
                long span = 0L;
                if (cfgJson != null && !cfgJson.isBlank()) {
                    try {
                        span = ConfigDuration.of(TIMELINE_MAPPER.readTree(cfgJson)).totalSec();
                    } catch (Exception ignored) {
                    }
                }
                activeRunSpanCache.put(rid, span);
            }, missingSpanIds.toArray());
        }
        List<ActiveRunLite> out = new ArrayList<>(rawRows.size());
        for (RawActive r : rawRows) {
            out.add(new ActiveRunLite(
                    r.id(), r.scriptName(), r.profileName(), r.status(),
                    r.queuedAt(), r.plannedStartAt(), r.startedAt(),
                    r.createdBy(), r.scheduled(), r.reqGenIds(),
                    activeRunSpanCache.getOrDefault(r.id(), 0L)
            ));
        }
        return out;
    }

    private static List<Long> parseRequestGenIds(String rawJson) {
        if (rawJson == null || rawJson.isBlank()) {
            return List.of();
        }
        try {
            com.fasterxml.jackson.databind.JsonNode arr = TIMELINE_MAPPER.readTree(rawJson);
            if (arr == null || !arr.isArray()) {
                return List.of();
            }
            List<Long> out = new ArrayList<>(arr.size());
            for (com.fasterxml.jackson.databind.JsonNode item : arr) {
                if (item != null && item.isObject() && item.hasNonNull("id") && item.get("id").isNumber()) {
                    out.add(item.get("id").longValue());
                }
            }
            return out;
        } catch (Exception e) {
            return List.of();
        }
    }

    private List<FinishedRunLite> queryFinishedRunsLite(Instant cutoff, int limit) {
        return jdbc.query("""
                select id, script_name, status, queued_at, planned_start_at, started_at, finished_at, created_by,
                       request ->> 'loadProfileName' as profile_name,
                       (request ->> 'scheduleId') is not null as is_scheduled
                from run
                where finished_at is not null and finished_at >= ?
                order by finished_at desc
                limit ?
                """, (rs, rn) -> {
            java.sql.Timestamp qa = rs.getTimestamp("queued_at");
            java.sql.Timestamp pa = rs.getTimestamp("planned_start_at");
            java.sql.Timestamp sa = rs.getTimestamp("started_at");
            java.sql.Timestamp fa = rs.getTimestamp("finished_at");
            return new FinishedRunLite(
                    rs.getLong("id"),
                    rs.getString("script_name"),
                    rs.getString("profile_name"),
                    rs.getString("status"),
                    qa != null ? qa.toInstant() : null,
                    pa != null ? pa.toInstant() : null,
                    sa != null ? sa.toInstant() : null,
                    fa != null ? fa.toInstant() : null,
                    rs.getString("created_by"),
                    rs.getBoolean("is_scheduled")
            );
        }, java.sql.Timestamp.from(cutoff), Math.max(1, Math.min(500, limit)));
    }

    private Map<Long, List<RunGenLite>> queryRunGeneratorsLite(java.util.Collection<Long> runIds) {
        if (runIds == null || runIds.isEmpty()) {
            return Map.of();
        }
        String marks = String.join(",", java.util.Collections.nCopies(runIds.size(), "?"));
        Map<Long, List<RunGenLite>> out = new HashMap<>();
        jdbc.query("select run_id, generator_id, status from run_generator where run_id in (" + marks
                + ") order by run_id asc, seq_index asc", rs -> {
            long runId = rs.getLong("run_id");
            long gidRaw = rs.getLong("generator_id");
            Long gid = rs.wasNull() ? null : gidRaw;
            String st = rs.getString("status");
            boolean done = "EXITED".equals(st) || "FAILED".equals(st) || "LOST".equals(st);
            out.computeIfAbsent(runId, k -> new ArrayList<>()).add(new RunGenLite(runId, gid, done));
        }, runIds.toArray());
        return out;
    }

    private static List<Long> activeGeneratorIdsOfLite(ActiveRunLite r, List<RunGenLite> assigned) {
        List<Long> out = new ArrayList<>();
        if (assigned != null) {
            for (RunGenLite rg : assigned) {
                if (rg.generatorId() != null && !rg.done()) {
                    out.add(rg.generatorId());
                }
            }
        }
        if (out.isEmpty() && r.requestGenIds() != null) {
            out.addAll(r.requestGenIds());
        }
        return out;
    }

    private static Map<String, Object> bar(String kind, Long generatorId, int count, String script, String profile, long from, long to,
                                           Long runId, Long scheduleId) {
        Map<String, Object> b = new LinkedHashMap<>();
        b.put("kind", kind);
        b.put("generatorId", generatorId);
        b.put("count", count);
        b.put("script", script);
        b.put("profile", profile);
        b.put("label", profile == null || profile.isBlank() ? script : script + " · " + profile);
        b.put("from", from);
        b.put("to", to);
        b.put("runId", runId);
        b.put("scheduleId", scheduleId);
        return b;
    }
}
