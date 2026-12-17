package ru.k6lab.server.run;

import org.springframework.stereotype.Service;
import ru.k6lab.core.runstate.RunStatus;
import ru.k6lab.server.generator.GeneratorMetricsService;

import java.time.Duration;
import java.time.Instant;
import java.util.List;

/** Представление run для UI: прогресс, текущая ступень, генераторы (БД + живые счётчики + ресурсы). */
@Service
public class RunViewService {

    public record GenView(RunGenerator rg, RunOrchestrator.LiveGen live, Double cpu, Double memPct, boolean cpuHot,
                          boolean offline) {
    }

    public record RunView(Run run, RunSnapshot snapshot, List<GenView> generators, List<RunStep> steps, Integer currentStep,
                          String currentPhase, long elapsedSec, long totalSec, int progressPct, boolean canStop,
                          boolean canControl, boolean live, boolean initializing, long initElapsedSec) {

        /** Максимальная загрузка CPU среди генераторов run (null - данных нет). */
        public Double maxCpu() {
            return generators.stream().map(GenView::cpu).filter(java.util.Objects::nonNull).max(Double::compare).orElse(null);
        }

        /** Сколько генераторов run сейчас без связи. */
        public long offlineCount() {
            return generators.stream().filter(GenView::offline).count();
        }

        /** Сколько генераторов run перегружено по CPU (больше 80%). */
        public long hotCount() {
            return generators.stream().filter(GenView::cpuHot).count();
        }
    }

    private final RunService runService;
    private final RunOrchestrator orchestrator;
    private final GeneratorMetricsService metrics;
    private final ru.k6lab.server.settings.SettingsService settings;

    public RunViewService(RunService runService, RunOrchestrator orchestrator, GeneratorMetricsService metrics,
                          ru.k6lab.server.settings.SettingsService settings) {
        this.runService = runService;
        this.orchestrator = orchestrator;
        this.metrics = metrics;
        this.settings = settings;
    }

    public RunView view(Long runId) {
        Run run = runService.get(runId);
        return buildView(run, runService.stepsOf(runId), runService.generatorsOf(runId), settings.prometheus().configured());
    }

    /** Пакетное построение представлений запусков без N+1 запросов к run, run_step и run_generator. */
    public List<RunView> views(List<Run> runs) {
        if (runs == null || runs.isEmpty()) {
            return List.of();
        }
        List<Long> ids = runs.stream().map(Run::getId).toList();
        java.util.Map<Long, List<RunStep>> stepsByRun = runService.stepsByRunIds(ids);
        java.util.Map<Long, List<RunGenerator>> gensByRun = runService.generatorsByRunIds(ids);
        boolean promConfigured = settings.prometheus().configured();
        List<RunView> out = new java.util.ArrayList<>(runs.size());
        for (Run run : runs) {
            out.add(buildView(
                    run,
                    stepsByRun.getOrDefault(run.getId(), List.of()),
                    gensByRun.getOrDefault(run.getId(), List.of()),
                    promConfigured
            ));
        }
        return out;
    }

    private RunView buildView(Run run, List<RunStep> steps, List<RunGenerator> assignedGens, boolean promConfigured) {
        Long runId = run.getId();
        RunSnapshot snap = runService.snapshot(run);
        var live = orchestrator.liveGenerators(runId);
        Instant viewNow = Instant.now();
        boolean showLiveTelemetry = !run.getStatus().isTerminal() && run.getStatus() != RunStatus.QUEUED;
        double cpuHotThreshold = 80.0;
        Object rawMaxCpu = snap.stopCriteria() == null ? null : snap.stopCriteria().get("maxCpuPct");
        if (rawMaxCpu instanceof Number n && n.doubleValue() > 0) {
            cpuHotThreshold = n.doubleValue();
        }
        final double hotThreshold = cpuHotThreshold;
        List<GenView> gens = assignedGens.stream().map(rg -> {
            var lg = live.stream().filter(l -> l.generatorId() == (rg.getGeneratorId() == null ? -1 : rg.getGeneratorId())).findFirst().orElse(null);
            boolean genOffline = lg != null && lg.offline();
            var m = (showLiveTelemetry && !genOffline && rg.getGeneratorId() != null) ? metrics.latest(rg.getGeneratorId()) : null;
            boolean fresh = m != null && m.ts() != null && Math.abs(Duration.between(m.ts(), viewNow).getSeconds()) <= 45;
            Double cpu = fresh ? m.hb().cpuPct() : null;
            Double mem = (!fresh || m.hb().ramTotalBytes() == 0) ? null : 100.0 * m.hb().ramUsedBytes() / m.hb().ramTotalBytes();
            return new GenView(rg, lg, cpu, mem, cpu != null && cpu > hotThreshold, genOffline);
        }).toList();

        // длительность - по самому долгому сценарию конфига: у сценариев не по профилю она своя
        long total = Math.max(snap.steps().stream().mapToLong(s -> s.rampSec() + s.holdSec()).sum(),
                ru.k6lab.core.k6config.ConfigDuration.of(run.getK6Config()).totalSec());
        long elapsed = 0;
        Integer current = null;
        String phase = null;
        boolean initializing = false;
        long initElapsed = 0;
        if (run.getPlannedStartAt() != null && !run.getStatus().isTerminal() && run.getStatus() != RunStatus.QUEUED) {
            Instant now = Instant.now();
            elapsed = Math.max(0, Duration.between(run.getPlannedStartAt(), now).getSeconds());
            // k6 ещё инициализирует скрипт: нагрузки нет, шкалу запуска показывать рано
            // «нагрузки нет» - только если реальный старт определяется по Prometheus (он настроен) и ни один генератор не показывает работающих VU или итераций
            boolean loadSeen = live.stream().anyMatch(l -> l.vus() > 0 || l.iterations() > 0);
            if (run.getStatus() == RunStatus.RUNNING && run.getInitSec() == null && elapsed >= 15 && promConfigured && !loadSeen) {
                initializing = true;
                initElapsed = elapsed;
                elapsed = 0;
            }
            for (RunStep s : steps) {
                if (!now.isBefore(s.getRampStartAt()) && now.isBefore(s.getHoldEndAt())) {
                    current = s.getStepNo();
                    phase = initializing ? "инициализация скрипта" : now.isBefore(s.getHoldStartAt()) ? (snap.warmup() != null && s.getStepNo() == 1 ? "прогрев" : "разгон") : "удержание";
                }
            }
        } else if (run.getStartedAt() != null && run.getFinishedAt() != null) {
            elapsed = Duration.between(run.getPlannedStartAt() != null ? run.getPlannedStartAt() : run.getStartedAt(), run.getFinishedAt()).getSeconds();
        }
        int pct = total <= 0 ? 0 : (int) Math.min(100, Math.round(100.0 * elapsed / total));
        if (run.getStatus() == RunStatus.FINISHED) {
            pct = 100;
        }
        boolean active = run.getStatus().isActive() || run.getStatus() == RunStatus.QUEUED;
        return new RunView(run, snap, gens, steps, current, phase, elapsed, total, pct, active,
                run.getStatus() == RunStatus.RUNNING && orchestrator.supportsControl(runId), orchestrator.isActive(runId), initializing, initElapsed);
    }
}
