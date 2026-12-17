package ru.k6lab.core.analysis;

import org.junit.jupiter.api.Test;
import ru.k6lab.core.analysis.StepAnalysis.OpMetrics;
import ru.k6lab.core.analysis.StepAnalysis.OpSla;
import ru.k6lab.core.analysis.StepAnalysis.Status;
import ru.k6lab.core.analysis.StepAnalysis.StepVerdict;
import ru.k6lab.core.analysis.StepAnalysis.SuccessCriteria;
import ru.k6lab.core.runstate.RunStatus;

import java.util.List;
import java.util.Map;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class AnalysisTest {

    private static final Map<String, OpSla> SLA = Map.of("pay", new OpSla("pay", 95, 800, 1.0));
    private static final SuccessCriteria C = SuccessCriteria.defaults();

    private static OpMetrics m(double target, double actual, double p95, double err, double dropped) {
        return new OpMetrics("pay", target, actual, p95 / 2, p95 * 0.8, p95, p95 * 1.2, err, dropped);
    }

    private static StepVerdict analyze(int no, OpMetrics metrics) {
        return StepAnalysis.analyze(no, true, false, List.of(metrics), SLA, C);
    }

    // ---------------------------------------------------------------- успешность ступени

    @Test
    void stepIsSuccessfulWhenEverythingIsWithinLimits() {
        var v = analyze(1, m(100, 99, 700, 0.5, 0));
        assertThat(v.status()).isEqualTo(Status.SUCCESS);
        assertThat(v.reasons()).isEmpty();
        assertThat(v.operations().get(0).deviationPct()).isCloseTo(-1.0, org.assertj.core.data.Offset.offset(1e-9));
    }

    @Test
    void boundariesAreInclusive() {
        // ровно на пороге: p95 = SLA, ошибки = 1%, интенсивность = 95%
        assertThat(analyze(1, m(100, 95, 800, 1.0, 0)).status()).isEqualTo(Status.SUCCESS);
    }

    @Test
    void eachViolationFailsTheStepWithReason() {
        assertThat(analyze(1, m(100, 100, 801, 0, 0)).reasons()).anyMatch(r -> r.contains("p95"));
        assertThat(analyze(1, m(100, 100, 100, 1.01, 0)).reasons()).anyMatch(r -> r.contains("ошибки"));
        assertThat(analyze(1, m(100, 94.9, 100, 0, 0)).reasons()).anyMatch(r -> r.contains("интенсивность"));
        assertThat(analyze(1, m(100, 100, 100, 0, 1)).reasons()).anyMatch(r -> r.contains("dropped"));
        assertThat(analyze(1, m(100, 100, 100, 0, 1)).status()).isEqualTo(Status.FAILED);
        // На длительных soak-тестах допустим процентный порог maxDroppedPct (например, 0.5%) с учётом реального winSec
        var soakCriteria = new SuccessCriteria(95.0, 0.0, 85.0, 0.5);
        assertThat(StepAnalysis.analyze(1, true, false, List.of(m(100, 100, 100, 0, 5)), SLA, soakCriteria).status())
                .isEqualTo(Status.SUCCESS);
        // 24-часовой soak-тест (winSec = 86400): 100 оп/с × 86400 с = 8 640 000 план; 1000 дропов = 0.0116% <= 0.5%
        assertThat(StepAnalysis.analyze(1, true, false, List.of(m(100, 100, 100, 0, 1000)), SLA, soakCriteria, List.of(), 86_400L).status())
                .isEqualTo(Status.SUCCESS);
        // При winSec = 60 те же 1000 дропов = 16.67% > 0.5% -> FAILED
        assertThat(StepAnalysis.analyze(1, true, false, List.of(m(100, 100, 100, 0, 1000)), SLA, soakCriteria, List.of(), 60L).status())
                .isEqualTo(Status.FAILED);
    }

    @Test
    void intentionallyDisabledZeroTargetOperationDoesNotFailLiveStep() {
        var multiSla = Map.of(
                "activeOp", new OpSla("activeOp", 95, 800, 1.0),
                "disabledOp", new OpSla("disabledOp", 95, 800, 1.0));
        var active = new OpMetrics("activeOp", 50.0, 49.5, 100.0, 200.0, 250.0, 350.0, 0.0, 0.0);
        var disabled = new OpMetrics("disabledOp", 0.0, null, null, null, null, null, null, 0.0, true);
        var verdict = StepAnalysis.analyze(2, true, false, List.of(active, disabled), multiSla, C, List.of(), 120L);
        assertThat(verdict.status()).isEqualTo(Status.SUCCESS);
        assertThat(verdict.reasons()).isEmpty();
        assertThat(verdict.operations()).allMatch(StepAnalysis.OpVerdict::ok);
    }

    @Test
    void missingDataFailsAndOverloadedGeneratorsFail() {
        var noData = new OpMetrics("pay", 100.0, null, null, null, null, null, null, null);
        var v = StepAnalysis.analyze(1, true, false, List.of(noData), SLA, C);
        assertThat(v.status()).isEqualTo(Status.FAILED);
        assertThat(v.reasons()).anyMatch(r -> r.contains("нет данных"));

        var ok = m(100, 100, 100, 0, 0);
        var overloaded = StepAnalysis.analyze(1, true, true, List.of(ok), SLA, C);
        assertThat(overloaded.status()).isEqualTo(Status.FAILED);
        assertThat(overloaded.reasons()).anyMatch(r -> r.contains("перегружены"));
    }

    @Test
    void unreliableStepIsNeitherSuccessNorFailure() {
        var v = StepAnalysis.analyze(1, false, false, List.of(m(100, 100, 100, 0, 0)), SLA, C);
        assertThat(v.status()).isEqualTo(Status.UNRELIABLE);
        assertThat(v.reasons().get(0)).contains("недостоверна");
    }

    @Test
    void percentileFollowsSlaSetting() {
        var sla99 = Map.of("pay", new OpSla("pay", 99, 900, 1.0));
        var metrics = new OpMetrics("pay", 10.0, 10.0, 100.0, 200.0, 300.0, 950.0, 0.0, 0.0);
        assertThat(StepAnalysis.analyze(1, true, false, List.of(metrics), sla99, C).status()).isEqualTo(Status.FAILED);
        assertThatThrownBy(() -> StepAnalysis.analyze(1, true, false, List.of(metrics), Map.of(), C)).hasMessageContaining("SLA");
    }

    // ---------------------------------------------------------------- максимум

    private static StepVerdict v(int no, Status s) {
        return new StepVerdict(no, s, List.of(), List.of());
    }

    // ---------------------------------------------------------------- критерии остановки

    private static StopCriteriaEvaluator.Sample sample(Double p, Double err, Double rate, Double dropped) {
        return new StopCriteriaEvaluator.Sample("pay", p, 800, err, 1.0, rate, 100, dropped);
    }

    @Test
    void stopsOnlyAfterNConsecutiveViolations() {
        var ev = new StopCriteriaEvaluator(StopCriteriaEvaluator.Config.defaults(true));
        var bad = List.of(sample(1300.0, 0.0, 100.0, 0.0)); // > 800 * 1.5
        assertThat(ev.evaluate(bad)).isEmpty();
        assertThat(ev.evaluate(bad)).isEmpty();
        Optional<String> third = ev.evaluate(bad);
        assertThat(third).isPresent();
        assertThat(third.get()).contains("pay").contains("3 проверки подряд");
    }

    @Test
    void goodSampleResetsTheStreak() {
        var ev = new StopCriteriaEvaluator(StopCriteriaEvaluator.Config.defaults(true));
        var bad = List.of(sample(0.0 + 1300, 0.0, 100.0, 0.0));
        var good = List.of(sample(500.0, 0.0, 100.0, 0.0));
        ev.evaluate(bad);
        ev.evaluate(bad);
        assertThat(ev.evaluate(good)).isEmpty();
        assertThat(ev.evaluate(bad)).isEmpty();
        assertThat(ev.evaluate(bad)).isEmpty();
        assertThat(ev.evaluate(bad)).isPresent();
    }

    @Test
    void eachCriterionWorksIndependentlyAndCanBeSwitchedOff() {
        var cfg = new StopCriteriaEvaluator.Config(false, 1.5, true, true, 90, true, 1.0, 1, 60);
        var ev = new StopCriteriaEvaluator(cfg);
        // перцентиль выключен: даже огромное значение не останавливает
        assertThat(ev.evaluate(List.of(sample(99999.0, 0.0, 100.0, 0.0)))).isEmpty();
        assertThat(ev.evaluate(List.of(sample(1.0, 5.0, 100.0, 0.0)))).get().asString().contains("ошибки");
        assertThat(ev.evaluate(List.of(sample(1.0, 0.0, 80.0, 0.0)))).get().asString().contains("интенсивность");
        // цель 100 оп/с × окно 60 с = 6000 итераций: 30 штук (0,5 %) ниже порога 1 %, 600 (10 %) выше
        assertThat(ev.evaluate(List.of(sample(1.0, 0.0, 100.0, 30.0)))).isEmpty();
        assertThat(ev.evaluate(List.of(sample(1.0, 0.0, 100.0, 600.0)))).get().asString().contains("dropped_iterations").contains("10.0%");
        assertThat(new StopCriteriaEvaluator(StopCriteriaEvaluator.Config.defaults(false))
                .evaluate(List.of(sample(99999.0, 99.0, 1.0, 99.0)))).isEmpty();
        assertThat(StopCriteriaEvaluator.Config.defaults(false).anyEnabled()).isFalse();
    }

    @Test
    void missingDataDoesNotCountAndResetClearsStreaks() {
        var ev = new StopCriteriaEvaluator(new StopCriteriaEvaluator.Config(true, 1.5, true, true, 90, true, 1.0, 2, 60));
        var bad = List.of(sample(2000.0, 0.0, 100.0, 0.0));
        ev.evaluate(bad);
        assertThat(ev.evaluate(List.of(sample(null, null, null, null)))).isEmpty(); // нет данных: счётчик не сбрасывается
        assertThat(ev.evaluate(bad)).isPresent();
        ev.reset();
        assertThat(ev.evaluate(bad)).isEmpty();

        // Два подряд пустых ответа Prometheus (samples = List.of() и customSamples = List.of()) сбрасывают залипшие серии
        var evEmpty = new StopCriteriaEvaluator(new StopCriteriaEvaluator.Config(true, 1.5, true, true, 90, true, 1.0, 2, 60));
        var customBad = List.of(new StopCriteriaEvaluator.CustomSample("1:CPU", true, "CPU: 95% > 80%"));
        assertThat(evEmpty.evaluate(bad, customBad)).isEmpty(); // 1/2
        assertThat(evEmpty.evaluate(List.of(), List.of())).isEmpty(); // 1-й пропуск прощается
        assertThat(evEmpty.evaluate(List.of(), List.of())).isEmpty(); // 2-й пропуск очищает обе серии
        assertThat(evEmpty.evaluate(bad, customBad)).isEmpty(); // счётчик начался заново с 1/2
    }

    // ---------------------------------------------------------------- state machine

    @Test
    void legalTransitionsPass() {
        assertThat(RunStatus.QUEUED.transitionTo(RunStatus.PREPARING)).isEqualTo(RunStatus.PREPARING);
        assertThat(RunStatus.PREPARING.transitionTo(RunStatus.RUNNING)).isEqualTo(RunStatus.RUNNING);
        assertThat(RunStatus.RUNNING.transitionTo(RunStatus.STOPPING)).isEqualTo(RunStatus.STOPPING);
        assertThat(RunStatus.STOPPING.transitionTo(RunStatus.FINISHED)).isEqualTo(RunStatus.FINISHED);
        assertThat(RunStatus.RUNNING.canTransitionTo(RunStatus.FINISHED)).isTrue();
        assertThat(RunStatus.PREPARING.canTransitionTo(RunStatus.FAILED)).isTrue();
        assertThat(RunStatus.QUEUED.canTransitionTo(RunStatus.ABORTED)).isTrue();
    }

    @Test
    void illegalTransitionsThrowAndTerminalStatesAreFinal() {
        assertThatThrownBy(() -> RunStatus.QUEUED.transitionTo(RunStatus.RUNNING))
                .isInstanceOf(RunStatus.IllegalStateTransitionException.class).hasMessageContaining("QUEUED -> RUNNING");
        assertThatThrownBy(() -> RunStatus.FINISHED.transitionTo(RunStatus.RUNNING)).isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> RunStatus.RUNNING.transitionTo(RunStatus.PREPARING)).isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> RunStatus.STOPPING.transitionTo(RunStatus.RUNNING)).isInstanceOf(IllegalStateException.class);
        for (RunStatus terminal : new RunStatus[]{RunStatus.FINISHED, RunStatus.FAILED, RunStatus.ABORTED}) {
            assertThat(terminal.isTerminal()).isTrue();
            for (RunStatus next : RunStatus.values()) {
                assertThat(terminal.canTransitionTo(next)).isFalse();
            }
        }
        assertThat(RunStatus.RUNNING.isActive()).isTrue();
        assertThat(RunStatus.QUEUED.isActive()).isFalse();
    }

    @Test
    void customCheckFormatsSmallThresholdsWithSignificantDigits() {
        var check = new StepAnalysis.CustomCheck("GC pause", "gc_pause_sec", "LTE", 0.05, "s", true, true);
        assertThat(check.formatThreshold()).isEqualTo("≤ 0.05 s");
        assertThat(check.formatViolation(0.084, "jvm-1")).isEqualTo("GC pause (jvm-1): 0.084 s > 0.05 s");
    }
}
