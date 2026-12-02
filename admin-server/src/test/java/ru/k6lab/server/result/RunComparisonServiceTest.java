package ru.k6lab.server.result;

import org.junit.jupiter.api.Test;

import java.time.Instant;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;

class RunComparisonServiceTest {

    @Test
    void maxCapacitySelectsHighestConfirmedStepOnStepDownProfile() {
        Instant t0 = Instant.parse("2026-12-01T10:00:00Z");
        ResultData.OpRow op100 = new ResultData.OpRow("checkout", 95, 500, 1.0, 100, 100.0, 40.0, 90.0, 120.0, 200.0, 0.0, 0.0, 0.0, true, false);
        ResultData.OpRow op300 = new ResultData.OpRow("checkout", 95, 500, 1.0, 300, 298.5, 65.0, 150.0, 210.0, 340.0, 0.1, 0.0, -0.5, true, false);
        ResultData.OpRow opCooldown = new ResultData.OpRow("checkout", 95, 500, 1.0, 50, 50.0, 30.0, 60.0, 80.0, 110.0, 0.0, 0.0, 0.0, true, false);

        ResultData.StepRow s1 = new ResultData.StepRow(1, "Step 1", 100.0, "SUCCESS",
                t0, t0.plusSeconds(120), t0.plusSeconds(20), t0.plusSeconds(120), true, 30.0, false, List.of(), List.of(op100));
        ResultData.StepRow s2 = new ResultData.StepRow(2, "Step 2", 300.0, "SUCCESS",
                t0.plusSeconds(120), t0.plusSeconds(240), t0.plusSeconds(140), t0.plusSeconds(240), true, 65.0, false, List.of(), List.of(op300));
        ResultData.StepRow s3Cooldown = new ResultData.StepRow(3, "Cooldown", 50.0, "SUCCESS",
                t0.plusSeconds(240), t0.plusSeconds(360), t0.plusSeconds(260), t0.plusSeconds(360), true, 20.0, false, List.of(), List.of(opCooldown));

        ResultData data = new ResultData(List.of(s1, s2, s3Cooldown), true, null, t0.plusSeconds(365), List.of());
        ResultData.MaxSummary max = data.maxCapacity();

        assertThat(max).isNotNull();
        assertThat(max.allPassed()).isTrue();
        assertThat(max.confirmedStep()).isNotNull();
        assertThat(max.confirmedStep().stepNo()).isEqualTo(2);
        assertThat(max.confirmedActualRps()).isEqualTo(298.5);

        var summary = RunComparisonService.summarize(data);
        assertThat(summary.maxOkRps()).isEqualTo(298.5);
        assertThat(summary.peakRps()).isEqualTo(298.5);
        // Перцентили берутся с подтверждённой пиковой ступени #2 без усреднения со ступенью остывания
        assertThat(summary.p95Ms()).isEqualTo(210.0);
        assertThat(summary.p99Ms()).isEqualTo(340.0);
        assertThat(summary.errorPct()).isEqualTo(0.1);
    }

    @Test
    void hasAnyActualRateDetectsExpiredRetention() {
        Instant t0 = Instant.parse("2026-12-01T10:00:00Z");
        ResultData.OpRow emptyOp = new ResultData.OpRow("checkout", 95, 500, 1.0, 100, null, null, null, null, null, null, null, null, false, true);
        ResultData.StepRow emptyStep = new ResultData.StepRow(1, "Step 1", 100.0, "UNRELIABLE",
                t0, t0.plusSeconds(120), t0.plusSeconds(20), t0.plusSeconds(120), false, null, false, List.of("нет данных"), List.of(emptyOp));
        ResultData expired = new ResultData(List.of(emptyStep), true, null, t0.plusSeconds(130), List.of());

        assertThat(StepResultService.hasAnyActualRate(expired)).isFalse();
    }
}
