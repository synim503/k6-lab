package ru.k6lab.server.metrics;

import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import ru.k6lab.core.analysis.StopCriteriaEvaluator;
import ru.k6lab.core.runstate.RunStatus;
import ru.k6lab.server.run.Run;
import ru.k6lab.server.run.RunEventBroadcaster;
import ru.k6lab.server.run.RunLogService;
import ru.k6lab.server.run.RunOrchestrator;
import ru.k6lab.server.run.RunService;
import ru.k6lab.server.run.RunStep;
import ru.k6lab.server.settings.SettingsService;

import java.time.Instant;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;

/**
 * Проверка отложенного автостопа в поиске максимума (≥ 2 ступеней):
 * после обнаружения условий автостопа на ступени N тест проходит ещё 1 ступень (N+1) и останавливается.
 */
class RunMonitorMaxSearchAutoStopTest {

    private static RunStep step(int no, Instant start, Instant holdEnd) {
        RunStep s = new RunStep();
        s.setStepNo(no);
        s.setRampStartAt(start);
        s.setHoldStartAt(start);
        s.setHoldEndAt(holdEnd);
        s.setLevelPct(no * 100.0);
        return s;
    }

    private static Run runningRun(long id) {
        Run r = new Run();
        r.setId(id);
        r.setStatus(RunStatus.RUNNING);
        return r;
    }

    private static List<RunMonitor.LiveRow> failingRows() {
        return List.of(new RunMonitor.LiveRow("pay", 100.0, 95.0, 1200.0, 95, 500.0, 5.0, 1.0, 0.0,
                true, List.of("ошибки > порога"), 1200.0));
    }

    private static RunMonitor newMonitor(RunOrchestrator orchestrator, RunLogService logs) {
        return new RunMonitor(
                mock(RunService.class), orchestrator, mock(PrometheusClient.class),
                mock(SettingsService.class), mock(MetricNamesService.class),
                mock(RunEventBroadcaster.class), logs,
                mock(ru.k6lab.server.result.StepResultService.class),
                mock(ru.k6lab.server.result.ChartVariableStore.class));
    }

    @Test
    void maxSearchRunsOneMoreStepAfterAutostopTriggersThenStops() throws Exception {
        RunOrchestrator orchestrator = mock(RunOrchestrator.class);
        RunLogService logs = mock(RunLogService.class);
        RunMonitor monitor = newMonitor(orchestrator, logs);

        Instant t0 = Instant.parse("2026-11-26T00:00:00Z");
        RunStep s1 = step(1, t0, t0.plusSeconds(300));
        RunStep s2 = step(2, t0.plusSeconds(300), t0.plusSeconds(600));
        RunStep s3 = step(3, t0.plusSeconds(600), t0.plusSeconds(900));
        RunStep s4 = step(4, t0.plusSeconds(900), t0.plusSeconds(1200));
        List<RunStep> steps = List.of(s1, s2, s3, s4);

        Run run = runningRun(42L);
        RunMonitor.State st = new RunMonitor.State();
        st.evaluator = new StopCriteriaEvaluator(new StopCriteriaEvaluator.Config(
                false, 1.5, true, false, 90, false, 1, 1, 60, true));

        // 1. На ступени 2 (середина удержания) срабатывает условие автостопа — немедленной остановки быть НЕ должно
        Instant wallOnStep2 = t0.plusSeconds(420);
        monitor.evaluateStop(run, null, st, steps, s2, true, 120, 15, 60, failingRows(), List.of(),
                wallOnStep2.minusSeconds(15), wallOnStep2, null, 2);

        verify(orchestrator, never()).stop(anyLong(), anyString());
        assertThat(st.pendingStopTriggerStep).isEqualTo(2);
        assertThat(st.pendingStopAfterStep).isEqualTo(3);
        assertThat(st.pendingStopAt).isEqualTo(s3.getHoldEndAt());
        assertThat(st.stopDispatched).isFalse();

        // 2. Во время контрольной ступени 3 (ещё не конец ступени 3) тест продолжает идти
        Instant wallMidStep3 = t0.plusSeconds(750);
        monitor.evaluateStop(run, null, st, steps, s3, true, 150, 15, 60, failingRows(), List.of(),
                wallMidStep3.minusSeconds(15), wallMidStep3, null, 3);
        verify(orchestrator, never()).stop(anyLong(), anyString());

        // 3. Пока время данных (now) с учётом lag=15 с ещё не достигло s3.holdEndAt — преждевременной остановки нет
        Instant wallAtHoldEnd = s3.getHoldEndAt();
        monitor.evaluateStop(run, null, st, steps, s3, true, 285, 15, 60, failingRows(), List.of(),
                wallAtHoldEnd.minusSeconds(15), wallAtHoldEnd, null, 3);
        verify(orchestrator, never()).stop(anyLong(), anyString());

        // Как только данные ступени 3 дошли до конца (now >= s3.holdEndAt) — тест останавливается
        Instant wallAfterLag = s3.getHoldEndAt().plusSeconds(15);
        monitor.evaluateStop(run, null, st, steps, s4, false, 0, 15, 60, failingRows(), List.of(),
                s3.getHoldEndAt(), wallAfterLag, null, 4);

        ArgumentCaptor<String> reasonCap = ArgumentCaptor.forClass(String.class);
        verify(orchestrator, times(1)).stop(eq(42L), reasonCap.capture());
        assertThat(reasonCap.getValue())
                .contains("ступень 2")
                .contains("завершена контрольная ступень 3");
        assertThat(st.stopDispatched).isTrue();

        // 4. Повторный тик не вызывает stop() второй раз
        monitor.evaluateStop(run, null, st, steps, s4, false, 0, 15, 60, failingRows(), List.of(),
                s3.getHoldEndAt().plusSeconds(5), wallAfterLag.plusSeconds(5), null, 4);
        verify(orchestrator, times(1)).stop(anyLong(), anyString());
    }

    @Test
    void maxSearchOnFinalStepAndLiveControlStopImmediately() throws Exception {
        Instant t0 = Instant.parse("2026-11-26T00:00:00Z");
        RunStep s1 = step(1, t0, t0.plusSeconds(300));
        RunStep s2 = step(2, t0.plusSeconds(300), t0.plusSeconds(600));
        List<RunStep> steps = List.of(s1, s2);

        // 1. На последней ступени (nextStep == null) автостоп останавливает прогон сразу, не ожидая holdEndAt
        RunOrchestrator orchestrator = mock(RunOrchestrator.class);
        RunMonitor monitor = newMonitor(orchestrator, mock(RunLogService.class));
        Run run = runningRun(43L);
        RunMonitor.State st = new RunMonitor.State();
        st.evaluator = new StopCriteriaEvaluator(new StopCriteriaEvaluator.Config(
                false, 1.5, true, false, 90, false, 1, 1, 60, true));

        Instant wallOnLast = t0.plusSeconds(420);
        monitor.evaluateStop(run, null, st, steps, s2, true, 120, 15, 60, failingRows(), List.of(),
                wallOnLast.minusSeconds(15), wallOnLast, null, 2);

        verify(orchestrator, times(1)).stop(eq(43L), anyString());
        assertThat(st.pendingStopAt).isNull();

        // 2. В режиме liveControl (даже при steps.size() >= 2 и на 1-й ступени) отложенного ожидания следующей ступени нет
        RunOrchestrator liveOrch = mock(RunOrchestrator.class);
        RunMonitor liveMon = newMonitor(liveOrch, mock(RunLogService.class));
        Run liveRun = runningRun(44L);
        liveRun.setRequest(java.util.Map.of("liveControl", true));
        RunMonitor.State liveSt = new RunMonitor.State();
        liveSt.evaluator = new StopCriteriaEvaluator(new StopCriteriaEvaluator.Config(
                false, 1.5, true, false, 90, false, 1, 1, 60, true));

        liveMon.evaluateStop(liveRun, null, liveSt, steps, s1, true, 120, 15, 60, failingRows(), List.of(),
                t0.plusSeconds(105), t0.plusSeconds(120), null, 1);
        verify(liveOrch, times(1)).stop(eq(44L), anyString());
        assertThat(liveSt.pendingStopAt).isNull();

        // 3. Для externally-controlled (orchestrator.supportsControl == true) автостоп также останавливает сразу
        RunOrchestrator extOrch = mock(RunOrchestrator.class);
        org.mockito.Mockito.when(extOrch.supportsControl(45L)).thenReturn(true);
        RunMonitor extMon = newMonitor(extOrch, mock(RunLogService.class));
        Run extRun = runningRun(45L);
        RunMonitor.State extSt = new RunMonitor.State();
        extSt.evaluator = new StopCriteriaEvaluator(new StopCriteriaEvaluator.Config(
                false, 1.5, true, false, 90, false, 1, 1, 60, true));

        extMon.evaluateStop(extRun, null, extSt, steps, s1, true, 120, 15, 60, failingRows(), List.of(),
                t0.plusSeconds(105), t0.plusSeconds(120), null, 1);
        verify(extOrch, times(1)).stop(eq(45L), anyString());
        assertThat(extSt.pendingStopAt).isNull();
    }

    @Test
    void singleStepOrDisabledExtraStepStopsImmediately() throws Exception {
        Instant t0 = Instant.parse("2026-11-26T00:00:00Z");
        RunStep s1 = step(1, t0, t0.plusSeconds(300));
        RunStep s2 = step(2, t0.plusSeconds(300), t0.plusSeconds(600));

        // 1. Одноступенчатый тест (не поиск максимума) — немедленная остановка
        RunOrchestrator orch1 = mock(RunOrchestrator.class);
        RunMonitor m1 = newMonitor(orch1, mock(RunLogService.class));
        RunMonitor.State st1 = new RunMonitor.State();
        st1.evaluator = new StopCriteriaEvaluator(new StopCriteriaEvaluator.Config(
                false, 1.5, true, false, 90, false, 1, 1, 60, true));
        m1.evaluateStop(runningRun(10L), null, st1, List.of(s1), s1, true, 120, 15, 60, failingRows(), List.of(),
                t0.plusSeconds(105), t0.plusSeconds(120), null, 1);
        verify(orch1, times(1)).stop(eq(10L), anyString());

        // 2. Многоступенчатый тест с extraStepOnMaxSearch=false — немедленная остановка
        RunOrchestrator orch2 = mock(RunOrchestrator.class);
        RunMonitor m2 = newMonitor(orch2, mock(RunLogService.class));
        RunMonitor.State st2 = new RunMonitor.State();
        st2.evaluator = new StopCriteriaEvaluator(new StopCriteriaEvaluator.Config(
                false, 1.5, true, false, 90, false, 1, 1, 60, false));
        m2.evaluateStop(runningRun(11L), null, st2, List.of(s1, s2), s1, true, 120, 15, 60, failingRows(), List.of(),
                t0.plusSeconds(105), t0.plusSeconds(120), null, 1);
        verify(orch2, times(1)).stop(eq(11L), anyString());
    }

    @Test
    void customMetricChecksImmediatelyAfterSettleAndCarriesStreakAcrossSteps() throws Exception {
        RunOrchestrator orchestrator = mock(RunOrchestrator.class);
        RunLogService logs = mock(RunLogService.class);
        RunMonitor monitor = newMonitor(orchestrator, logs);

        Instant t0 = Instant.parse("2026-11-26T00:00:00Z");
        RunStep s1 = step(1, t0, t0.plusSeconds(180));
        RunStep s2 = step(2, t0.plusSeconds(180), t0.plusSeconds(360));
        RunStep s3 = step(3, t0.plusSeconds(360), t0.plusSeconds(540));
        RunStep s4 = step(4, t0.plusSeconds(540), t0.plusSeconds(720));
        RunStep s5 = step(5, t0.plusSeconds(720), t0.plusSeconds(900));
        List<RunStep> steps = List.of(s1, s2, s3, s4, s5);

        var cpuRule = new ru.k6lab.core.analysis.StepAnalysis.CustomCheck(
                "CPU unix", "cpu_usage", "LTE", 80.0, "%", true, true);
        var breach = List.of(new ru.k6lab.core.analysis.StepAnalysis.CustomCheckResult(
                cpuRule, 86.1, "storage-05", false, false));

        Run run = runningRun(77L);
        RunMonitor.State st = new RunMonitor.State();
        // consecutive = 3, k6-критерии выключены, только кастомный автостоп
        st.evaluator = new StopCriteriaEvaluator(new StopCriteriaEvaluator.Config(
                false, 1.5, false, false, 90, false, 1, 3, 60, true));

        // 2 нарушения в конце ступени 3 (1/3 и 2/3, шаг ровно 15 с по реальному времени) — автостоп ещё не сработал
        monitor.evaluateStop(run, null, st, steps, s3, true, 150, 30, 60, List.of(), breach,
                t0.plusSeconds(495), t0.plusSeconds(510), null, 3);
        // Повторный тик через 5 с (< 15 с) игнорируется и не должен засчитываться в серию
        monitor.evaluateStop(run, null, st, steps, s3, true, 155, 30, 60, List.of(), breach,
                t0.plusSeconds(500), t0.plusSeconds(515), null, 3);
        monitor.evaluateStop(run, null, st, steps, s3, true, 165, 30, 60, List.of(), breach,
                t0.plusSeconds(510), t0.plusSeconds(525), null, 3);
        assertThat(st.pendingStopAt).isNull();

        // Переходим на ступень 4: до накопления SETTLE_SEC + minWindow (20 + 30 = 50 с) кастомный автостоп ждёт свежего окна ступени
        monitor.evaluateStop(run, null, st, steps, s4, true, 25, 30, 60, List.of(), breach,
                t0.plusSeconds(550), t0.plusSeconds(565), null, 4);
        assertThat(st.pendingStopAt).isNull();

        // После накопления intoHold = 50 с (>= SETTLE_SEC + minWindow) перенесённая серия (3/3) фиксирует деградацию на ступени 4 и планирует стоп после ступени 5
        monitor.evaluateStop(run, null, st, steps, s4, true, 50, 30, 60, List.of(), breach,
                t0.plusSeconds(575), t0.plusSeconds(590), null, 4);
        assertThat(st.pendingStopTriggerStep).isEqualTo(4);
        assertThat(st.pendingStopAfterStep).isEqualTo(5);
        assertThat(st.pendingStopAt).isEqualTo(s5.getHoldEndAt());
        verify(orchestrator, never()).stop(anyLong(), anyString());
    }

    @Test
    void briefSingleTickCustomMetricSpikeDoesNotTriggerAutostop() throws Exception {
        RunOrchestrator orchestrator = mock(RunOrchestrator.class);
        RunMonitor monitor = newMonitor(orchestrator, mock(RunLogService.class));

        Instant t0 = Instant.parse("2026-11-26T00:00:00Z");
        RunStep s1 = step(1, t0, t0.plusSeconds(180));
        RunStep s2 = step(2, t0.plusSeconds(180), t0.plusSeconds(360));
        List<RunStep> steps = List.of(s1, s2);

        var cpuRule = new ru.k6lab.core.analysis.StepAnalysis.CustomCheck(
                "CPU unix", "cpu_usage", "LTE", 80.0, "%", true, true);
        var spike = List.of(new ru.k6lab.core.analysis.StepAnalysis.CustomCheckResult(
                cpuRule, 86.1, "storage-05", false, false));
        var normal = List.of(new ru.k6lab.core.analysis.StepAnalysis.CustomCheckResult(
                cpuRule, 72.0, "storage-05", true, false));

        Run run = runningRun(78L);
        RunMonitor.State st = new RunMonitor.State();
        st.evaluator = new StopCriteriaEvaluator(new StopCriteriaEvaluator.Config(
                false, 1.5, false, false, 90, false, 1, 3, 60, true));

        // 1 всплеск -> возврат в норму через 15 с -> ещё 1 всплеск через 15 с: серия каждый раз сбрасывается
        monitor.evaluateStop(run, null, st, steps, s1, true, 60, 30, 60, List.of(), spike,
                t0.plusSeconds(45), t0.plusSeconds(60), null, 1);
        monitor.evaluateStop(run, null, st, steps, s1, true, 75, 30, 60, List.of(), normal,
                t0.plusSeconds(60), t0.plusSeconds(75), null, 1);
        monitor.evaluateStop(run, null, st, steps, s1, true, 90, 30, 60, List.of(), spike,
                t0.plusSeconds(75), t0.plusSeconds(90), null, 1);

        assertThat(st.pendingStopAt).isNull();
        verify(orchestrator, never()).stop(anyLong(), anyString());
    }

    @Test
    void stopCheckUsesWallClockIntervalWithoutTickJitter() throws Exception {
        RunOrchestrator orchestrator = mock(RunOrchestrator.class);
        RunMonitor monitor = newMonitor(orchestrator, mock(RunLogService.class));

        Instant t0 = Instant.parse("2026-11-26T00:00:00Z");
        RunStep s1 = step(1, t0, t0.plusSeconds(300));
        var cpuRule = new ru.k6lab.core.analysis.StepAnalysis.CustomCheck(
                "CPU unix", "cpu_usage", "LTE", 80.0, "%", true, true);
        var breach = List.of(new ru.k6lab.core.analysis.StepAnalysis.CustomCheckResult(
                cpuRule, 88.0, "storage-05", false, false));

        Run run = runningRun(79L);
        RunMonitor.State st = new RunMonitor.State();
        st.evaluator = new StopCriteriaEvaluator(new StopCriteriaEvaluator.Config(
                false, 1.5, false, false, 90, false, 1, 2, 60, false));

        // Первая проверка после SETTLE_SEC + minWindow (intoHold=50) срабатывает без задержки (1/2)
        monitor.evaluateStop(run, null, st, List.of(s1), s1, true, 50, 30, 60, List.of(), breach,
                t0.plusSeconds(50), t0.plusSeconds(65), null, 1);
        assertThat(st.lastStopCheckAt).isEqualTo(t0.plusSeconds(65));
        verify(orchestrator, never()).stop(anyLong(), anyString());

        // Тики через 5 с и 14 с (< 15 с) пропускаются — автостоп (2/2) НЕ срабатывает преждевременно
        monitor.evaluateStop(run, null, st, List.of(s1), s1, true, 55, 30, 60, List.of(), breach,
                t0.plusSeconds(55), t0.plusSeconds(70), null, 1);
        monitor.evaluateStop(run, null, st, List.of(s1), s1, true, 64, 30, 60, List.of(), breach,
                t0.plusSeconds(64), t0.plusSeconds(79), null, 1);
        verify(orchestrator, never()).stop(anyLong(), anyString());

        // Ровно через 15 с (t0+80) выполняется 2-я проверка -> автостоп срабатывает
        monitor.evaluateStop(run, null, st, List.of(s1), s1, true, 65, 30, 60, List.of(), breach,
                t0.plusSeconds(65), t0.plusSeconds(80), null, 1);
        verify(orchestrator, times(1)).stop(eq(79L), anyString());
    }

    @Test
    void liveRowsRespectsPerOperationOpRatesDroppedPctAndAvoidsDuplicateQueries() throws Exception {
        PrometheusClient prom = mock(PrometheusClient.class);
        SettingsService settings = mock(SettingsService.class);
        org.mockito.Mockito.when(settings.pushIntervalSec()).thenReturn(5);
        MetricNamesService names = mock(MetricNamesService.class);
        org.mockito.Mockito.when(names.names()).thenReturn(ru.k6lab.core.prom.PromQueries.Names.defaults());
        RunOrchestrator orchestrator = mock(RunOrchestrator.class);
        RunLogService logs = mock(RunLogService.class);

        RunMonitor monitor = new RunMonitor(
                mock(RunService.class), orchestrator, prom, settings, names,
                mock(RunEventBroadcaster.class), logs,
                mock(ru.k6lab.server.result.StepResultService.class),
                mock(ru.k6lab.server.result.ChartVariableStore.class));

        var promCfg = new SettingsService.Prometheus("http://prom:9090", "http://prom:9090",
                SettingsService.AuthType.NONE, null, null);
        Instant t0 = Instant.parse("2026-11-26T00:00:00Z");
        Instant at = t0.plusSeconds(120);

        RunStep liveStep = step(2, t0.plusSeconds(60), t0.plusSeconds(300));
        liveStep.setOpRates(java.util.Map.of("activeOp", 40.0, "disabledOp", 0.0));

        var opActive = new ru.k6lab.server.run.RunSnapshot.OpInfo(
                "activeOp", "activeFn", 10.0, 0.1, 95, 500.0, 1.0, "HTTP", true, 0.0);
        var opDisabled = new ru.k6lab.server.run.RunSnapshot.OpInfo(
                "disabledOp", "disabledFn", 25.0, 0.1, 95, 500.0, 1.0, "HTTP", true, 0.0);
        var snap = new ru.k6lab.server.run.RunSnapshot(
                null,
                java.util.Map.of(),
                List.of(opActive, opDisabled),
                List.of(),
                0, 0, List.of(),
                java.util.Map.of(),
                java.util.Map.of("minRatePct", 90.0, "maxDropped", 0.0, "maxDroppedPct", 2.0),
                false, List.of(), null, List.of(), null);

        // Дроп = 6 шт за dropWin = 15 с -> 0.4 оп/с = 1.0% от target=40 оп/с (<= maxDroppedPct=2.0% -> НЕ нарушение!)
        org.mockito.Mockito.when(prom.query(eq(promCfg), org.mockito.ArgumentMatchers.contains("k6_iteration_duration_seconds"), eq(at)))
                .thenReturn(List.of(new PrometheusClient.Sample(java.util.Map.of("scenario", "activeOp"), 120.0)));
        org.mockito.Mockito.when(prom.queryPercentilesByScenario(
                        eq(promCfg), org.mockito.ArgumentMatchers.any(), eq(false), eq(95), eq(55L), eq(60L),
                        org.mockito.ArgumentMatchers.anyCollection(), eq(at), org.mockito.ArgumentMatchers.anyMap()))
                .thenReturn(java.util.Map.of("activeOp", 90.0));
        org.mockito.Mockito.when(prom.query(eq(promCfg), org.mockito.ArgumentMatchers.contains("k6_iterations_total"), eq(at)))
                .thenReturn(List.of(
                        new PrometheusClient.Sample(java.util.Map.of("scenario", "activeOp"), 39.5),
                        new PrometheusClient.Sample(java.util.Map.of("scenario", "disabledOp"), 0.0)));
        org.mockito.Mockito.when(prom.query(eq(promCfg), org.mockito.ArgumentMatchers.contains("k6_dropped_iterations_total"), eq(at)))
                .thenReturn(List.of(new PrometheusClient.Sample(java.util.Map.of("scenario", "activeOp"), 6.0)));
        org.mockito.Mockito.when(prom.queryHttpErrorPctByScenario(
                        eq(promCfg), org.mockito.ArgumentMatchers.any(), eq(55L), eq(60L),
                        org.mockito.ArgumentMatchers.anyCollection(), eq(at)))
                .thenReturn(java.util.Map.of("activeOp", 0.0));

        List<RunMonitor.LiveRow> rows = monitor.liveRows(snap, liveStep, 100.0, 55L, 60L, at, promCfg, null, t0, false);
        assertThat(rows).hasSize(2);
        RunMonitor.LiveRow activeRow = rows.get(0);
        RunMonitor.LiveRow disabledRow = rows.get(1);

        assertThat(activeRow.targetRatePerSec()).isEqualTo(40.0);
        assertThat(activeRow.droppedPerSec()).isCloseTo(0.4, org.assertj.core.api.Assertions.within(1e-6));
        assertThat(activeRow.violation()).isFalse();

        assertThat(disabledRow.targetRatePerSec()).isEqualTo(0.0);
        assertThat(disabledRow.violation()).isFalse();

        // Убеждаемся, что второй запрос rate(k6_dropped_iterations_total...) НЕ вызывался (считается в Java)
        verify(prom, never()).query(eq(promCfg), org.mockito.ArgumentMatchers.contains("rate(k6_dropped_iterations_total"), eq(at));

        // И выключенная операция с target=0 и actual=0 НЕ вызывает автостоп по недобору RPS
        Run run = runningRun(55L);
        RunMonitor.State st = new RunMonitor.State();
        st.evaluator = new StopCriteriaEvaluator(new StopCriteriaEvaluator.Config(
                false, 1.5, false, true, 90.0, false, 1.0, 1, 60, false));
        monitor.evaluateStop(run, snap, st, List.of(liveStep), liveStep, true, 60, 15, 60, rows, List.of(),
                at, at.plusSeconds(15), promCfg, 2);
        verify(orchestrator, never()).stop(anyLong(), anyString());
    }

    @Test
    void wholeIntervalScalesAndHistoryTailAfterRunsFromEndWithoutLiveCustomRecalc() {
        assertThat(RunMonitor.wholeRecalcIntervalSec(60)).isEqualTo(15L);
        assertThat(RunMonitor.wholeRecalcIntervalSec(1800)).isEqualTo(75L);
        assertThat(RunMonitor.wholeRecalcIntervalSec(86_400)).isEqualTo(180L);

        List<String> pts = List.of(
                "{\"ts\":1000,\"rows\":[]}",
                "{\"ts\":2000,\"rows\":[]}",
                "{\"ts\":3000,\"rows\":[]}",
                "{\"ts\":4000,\"rows\":[]}");
        assertThat(RunHistoryService.tsOf(pts.get(2))).isEqualTo(3000L);
        assertThat(RunHistoryService.tailAfter(pts, 2000L)).containsExactly(pts.get(2), pts.get(3));
        assertThat(RunHistoryService.tailAfter(pts, 4000L)).isEmpty();

        // Для активного RUNNING прогона completeAfter не вызывает синхронный пересчёт customChecks в Prometheus
        PrometheusClient prom = mock(PrometheusClient.class);
        SettingsService settings = mock(SettingsService.class);
        RunService runService = mock(RunService.class);
        var stepResults = mock(ru.k6lab.server.result.StepResultService.class);
        RunMonitor monitor = new RunMonitor(
                runService, mock(RunOrchestrator.class), prom, settings, mock(MetricNamesService.class),
                mock(RunEventBroadcaster.class), mock(RunLogService.class), stepResults,
                mock(ru.k6lab.server.result.ChartVariableStore.class));
        RunHistoryService history = new RunHistoryService(prom, settings, monitor, runService);

        Run active = runningRun(99L);
        List<String> delta = history.completeAfter(active, pts, 3000L);
        assertThat(delta).containsExactly(pts.get(3));
        verify(stepResults, never()).getEffectiveCustomChecks(org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.any());
    }
}
