package ru.k6lab.server.result;

import org.junit.jupiter.api.Test;
import ru.k6lab.core.analysis.StepAnalysis;
import ru.k6lab.server.metrics.PrometheusClient;

import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * Проверка анти-всплесковой оценки кастомных метрик на окне ступени:
 * разовые короткие всплески игнорируются, а устойчивое нарушение >= (consecutive - 1) * 15 с валит ступень.
 */
class StepResultSustainedCheckTest {

    private static final StepAnalysis.CustomCheck CPU_RULE =
            new StepAnalysis.CustomCheck("CPU unix", "cpu_usage", "LTE", 80.0, "%", true, true);

    private static PrometheusClient.Series series(String instance, double... tsValPairs) {
        java.util.List<PrometheusClient.Point> pts = new java.util.ArrayList<>();
        for (int i = 0; i < tsValPairs.length; i += 2) {
            pts.add(new PrometheusClient.Point(tsValPairs[i], tsValPairs[i + 1]));
        }
        return new PrometheusClient.Series(Map.of("instance", instance), pts);
    }

    @Test
    void briefSpikeDoesNotFailStepWhenConsecutiveIsThree() {
        // 1 точка 86.1% и 2 точки (10 с < 30 с) не должны валить ступень при consecutive=3
        var sr = series("storage-05",
                0, 70.0,
                10, 72.0,
                20, 86.1,
                30, 74.0,
                40, 83.0,
                50, 85.0,
                60, 73.0,
                70, 71.0);

        StepResultService.RangeEval ev = StepResultService.evaluateSeriesSustained(List.of(sr), CPU_RULE, 3, 10);
        assertThat(ev.violated()).isFalse();
        assertThat(ev.value()).isEqualTo(74.0);
        assertThat(ev.worstSeries()).isEqualTo("storage-05");
    }

    @Test
    void sustainedBreachFailsStepWhenDurationMeetsConsecutiveThreshold() {
        // 4 точки подряд от t=30 до t=60 (span = 30 с >= (3-1)*15 с) -> устойчивое нарушение
        var sr = series("storage-05",
                0, 72.0,
                10, 75.0,
                20, 78.0,
                30, 82.0,
                40, 85.0,
                50, 86.1,
                60, 84.0,
                70, 77.0);

        StepResultService.RangeEval ev = StepResultService.evaluateSeriesSustained(List.of(sr), CPU_RULE, 3, 10);
        assertThat(ev.violated()).isTrue();
        assertThat(ev.value()).isEqualTo(86.1);
        assertThat(ev.worstSeries()).isEqualTo("storage-05");
    }

    @Test
    void gapBetweenSpikesDoesNotMergeIntoSustainedBreach() {
        // Две одиночные точки с разрывом 60 с (> maxGapSec=30) не склеиваются в одну серию
        var sr = series("storage-05",
                0, 70.0,
                10, 86.0,
                70, 87.0,
                80, 72.0);

        StepResultService.RangeEval ev = StepResultService.evaluateSeriesSustained(List.of(sr), CPU_RULE, 3, 10);
        assertThat(ev.violated()).isFalse();
        assertThat(ev.value()).isEqualTo(72.0);
    }

    @Test
    void shortStepWhereAllPointsViolateStillFails() {
        // Короткое окно 20 с (меньше 45 с при consecutive=4), но 100% точек нарушены -> ступень неуспешна
        var sr = series("storage-05",
                0, 90.0,
                10, 92.5,
                20, 91.0);

        StepResultService.RangeEval ev = StepResultService.evaluateSeriesSustained(List.of(sr), CPU_RULE, 4, 10);
        assertThat(ev.violated()).isTrue();
        assertThat(ev.value()).isEqualTo(92.5);
    }

    @Test
    void consecutiveOneFailsOnSinglePoint() {
        var sr = series("storage-05",
                0, 70.0,
                10, 86.1,
                20, 72.0);

        StepResultService.RangeEval ev = StepResultService.evaluateSeriesSustained(List.of(sr), CPU_RULE, 1, 10);
        assertThat(ev.violated()).isTrue();
        assertThat(ev.value()).isEqualTo(86.1);
    }

    @Test
    void multiServerPicksSustainedBreachOverBriefSpike() {
        var spikeOnly = series("node-spike",
                0, 65.0, 10, 95.0, 20, 66.0, 30, 67.0, 40, 65.0);
        var sustained = series("node-hot",
                0, 78.0, 10, 84.0, 20, 86.5, 30, 88.5, 40, 87.0);

        StepResultService.RangeEval ev = StepResultService.evaluateSeriesSustained(
                List.of(spikeOnly, sustained), CPU_RULE, 3, 10);
        assertThat(ev.violated()).isTrue();
        assertThat(ev.value()).isEqualTo(88.5);
        assertThat(ev.worstSeries()).isEqualTo("node-hot");
    }

    @Test
    void rangePlaceholderRuleEvaluatesOnUnifiedRangeGridWithStopWindow() throws Exception {
        // Правило с {range} (как пресет CPU unix) должно идти через rangeSeries с окном stopWindowSec=60s и шагом 15s,
        // а не усредняться одним instant-запросом за всю длину ступени (150s).
        PrometheusClient prom = org.mockito.Mockito.mock(PrometheusClient.class);
        var promCfg = new ru.k6lab.server.settings.SettingsService.Prometheus(
                "http://prom:9090", null, ru.k6lab.server.settings.SettingsService.AuthType.NONE, null, null);
        java.time.Instant winStart = java.time.Instant.parse("2026-11-26T10:00:00Z");
        java.time.Instant winEnd = winStart.plusSeconds(150);

        var cpuRangeRule = new StepAnalysis.CustomCheck(
                "CPU unix", "100 - avg by (instance) (rate(node_cpu_seconds_total{mode=\"idle\"}[{range}])) * 100",
                "LTE", 80.0, "%", true, true);

        // Начало ступени 70%, в последние 45 с устойчивый рост 84% -> 86% -> 88% -> 89% (4 точки × 15 с = 45 с >= 30 с)
        var lateDegradation = series("storage-05",
                winStart.getEpochSecond(), 70.0,
                winStart.plusSeconds(15).getEpochSecond(), 71.0,
                winStart.plusSeconds(30).getEpochSecond(), 72.0,
                winStart.plusSeconds(45).getEpochSecond(), 73.0,
                winStart.plusSeconds(60).getEpochSecond(), 74.0,
                winStart.plusSeconds(75).getEpochSecond(), 75.0,
                winStart.plusSeconds(90).getEpochSecond(), 78.0,
                winStart.plusSeconds(105).getEpochSecond(), 84.0,
                winStart.plusSeconds(120).getEpochSecond(), 86.0,
                winStart.plusSeconds(135).getEpochSecond(), 88.0,
                winStart.plusSeconds(150).getEpochSecond(), 89.0);

        org.mockito.Mockito.when(prom.rangeSeries(
                        org.mockito.ArgumentMatchers.eq(promCfg),
                        org.mockito.ArgumentMatchers.contains("[60s]"),
                        org.mockito.ArgumentMatchers.eq(winStart),
                        org.mockito.ArgumentMatchers.eq(winEnd),
                        org.mockito.ArgumentMatchers.eq(15)))
                .thenReturn(List.of(lateDegradation));

        StepResultService svc = new StepResultService(null, prom, null, null, null, null, null, null, null);
        List<StepAnalysis.CustomCheckResult> res = svc.evaluateCustomChecks(
                List.of(cpuRangeRule), 1L, winStart, winEnd, 150, Map.of(), promCfg, 3, 60);

        assertThat(res).hasSize(1);
        assertThat(res.get(0).ok()).isFalse();
        assertThat(res.get(0).value()).isEqualTo(89.0);
        assertThat(res.get(0).worstSeries()).isEqualTo("storage-05");
        org.mockito.Mockito.verify(prom, org.mockito.Mockito.never())
                .query(org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.anyString(), org.mockito.ArgumentMatchers.any());
    }

    @Test
    void observationOnlyRuleReportsPeakWithoutViolation() {
        var obsRule = new StepAnalysis.CustomCheck("CPU obs", "cpu_usage", "LTE", 80.0, "%", false, false);
        assertThat(obsRule.observationOnly()).isTrue();
        assertThat(obsRule.roleTitle("SLA ступени")).isEqualTo("Только наблюдение");

        var sr = series("storage-05",
                0, 72.0,
                15, 84.0,
                30, 91.5,
                45, 88.0,
                60, 85.0);

        StepResultService.RangeEval ev = StepResultService.evaluateSeriesSustained(List.of(sr), obsRule, 3, 15);
        assertThat(ev.violated()).isFalse();
        assertThat(ev.value()).isEqualTo(91.5);
        assertThat(ev.worstSeries()).isEqualTo("storage-05");
    }

    @Test
    void avgAggregationEvaluatesStepMeanInsteadOfPeak() {
        var avgRule = new StepAnalysis.CustomCheck(
                "Входящий поток данных", "sum(rate(vl_bytes_ingested_total))", "LTE", 1900.0, "mb/sec", true, false, null, "AVG");
        var worstRule = new StepAnalysis.CustomCheck(
                "Входящий поток данных", "sum(rate(vl_bytes_ingested_total))", "LTE", 1900.0, "mb/sec", true, false, null, "WORST");

        // Пик 2100 держится 45 с (>= 30 с при consecutive=3), но среднее по ступени = (1500+1600+2100+2050+2050+1500)/6 = 1800 <= 1900
        var sr = series("vlinsert-pri",
                0, 1500.0,
                15, 1600.0,
                30, 2100.0,
                45, 2050.0,
                60, 2050.0,
                75, 1500.0);

        StepResultService.RangeEval worstEv = StepResultService.evaluateSeriesByAgg(List.of(sr), worstRule, 3, 15);
        assertThat(worstEv.violated()).isTrue();
        assertThat(worstEv.value()).isEqualTo(2100.0);

        StepResultService.RangeEval avgEv = StepResultService.evaluateSeriesByAgg(List.of(sr), avgRule, 3, 15);
        assertThat(avgEv.violated()).isFalse();
        assertThat(avgEv.value()).isEqualTo(1800.0);
        assertThat(avgEv.worstSeries()).isEqualTo("vlinsert-pri");
    }

    @Test
    void avgAggregationPicksHottestHostAndFailsWhenHostMeanExceedsThreshold() {
        var avgRule = new StepAnalysis.CustomCheck(
                "CPU серверов", "cpu_usage", "LTE", 80.0, "%", true, false, null, "AVG");

        var coolHost = series("node-01", 0, 50.0, 15, 60.0, 30, 55.0);
        var hotHost = series("node-02", 0, 78.0, 15, 84.0, 30, 87.0); // mean = 83.0 > 80.0

        StepResultService.RangeEval ev = StepResultService.evaluateSeriesByAgg(List.of(coolHost, hotHost), avgRule, 4, 15);
        assertThat(ev.violated()).isTrue();
        assertThat(ev.value()).isEqualTo(83.0);
        assertThat(ev.worstSeries()).isEqualTo("node-02");
    }

    @Test
    void p95AndLastAggregationAndStepRangeMacroWorkEndToEnd() throws Exception {
        var p95Rule = new StepAnalysis.CustomCheck(
                "Ratio compression", "sum(delta(uncompressed)) / sum(delta(compressed))", "LT", 15.0, "x", true, false, null, "P95");
        var lastRule = new StepAnalysis.CustomCheck(
                "Ratio total", "sum(increase(uncompressed[{step_range}])) / sum(increase(compressed[{step_range}]))",
                "GTE", 4.0, "x", true, false, null, "LAST");

        // 21 точка: 20 точек по 10.0 и одна пиковая точка 20.0 -> p95 = 10.0 (в норме < 15.0)
        double[] pairs = new double[42];
        for (int i = 0; i < 20; i++) {
            pairs[2 * i] = i * 15;
            pairs[2 * i + 1] = 10.0;
        }
        pairs[40] = 300;
        pairs[41] = 20.0;
        var p95Ev = StepResultService.evaluateSeriesByAgg(List.of(series("vlstorage", pairs)), p95Rule, 3, 15);
        assertThat(p95Ev.violated()).isFalse();
        assertThat(p95Ev.value()).isEqualTo(10.0);

        // Проверка макроса {step_range} (без {range}): вычисляется одним instant-запросом prom.query(..., winEnd) за окно ступени 300s,
        // чтобы query_range в точке winStart не захватывал данные до начала ступени (H-10)
        PrometheusClient prom = org.mockito.Mockito.mock(PrometheusClient.class);
        var promCfg = new ru.k6lab.server.settings.SettingsService.Prometheus(
                "http://prom:9090", null, ru.k6lab.server.settings.SettingsService.AuthType.NONE, null, null);
        java.time.Instant winStart = java.time.Instant.parse("2026-11-26T10:00:00Z");
        java.time.Instant winEnd = winStart.plusSeconds(300);

        org.mockito.Mockito.when(prom.query(
                        org.mockito.ArgumentMatchers.eq(promCfg),
                        org.mockito.ArgumentMatchers.contains("[300s]"),
                        org.mockito.ArgumentMatchers.eq(winEnd)))
                .thenReturn(List.of(new PrometheusClient.Sample(Map.of("instance", "vlstorage"), 4.5)));

        StepResultService svc = new StepResultService(null, prom, null, null, null, null, null, null, null);
        List<StepAnalysis.CustomCheckResult> res = svc.evaluateCustomChecks(
                List.of(lastRule), 1L, winStart, winEnd, 300, Map.of(), promCfg, 4, 60);

        assertThat(res).hasSize(1);
        assertThat(res.get(0).ok()).isTrue();
        assertThat(res.get(0).value()).isEqualTo(4.5);
        assertThat(res.get(0).worstSeries()).isEqualTo("vlstorage");
        org.mockito.Mockito.verify(prom, org.mockito.Mockito.never())
                .rangeSeries(org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.anyString(),
                        org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.anyInt());

        // Проверка сохранения agg через LoadCriteria и LoadForm
        var stopMap = ru.k6lab.server.load.LoadCriteria.stopToMap(
                ru.k6lab.core.analysis.StopCriteriaEvaluator.Config.defaults(false), List.of(p95Rule, lastRule));
        var parsed = ru.k6lab.server.load.LoadCriteria.customChecks(stopMap);
        assertThat(parsed).extracting(StepAnalysis.CustomCheck::normalizedAgg).containsExactly("P95", "LAST");
        assertThat(ru.k6lab.server.load.LoadForm.CustomCheckForm.of(parsed.get(0)).getAgg()).isEqualTo("P95");
    }

    @Test
    void dollarRangeUsesInstantQueryAtStepEndAnd24hStepScalesRangeEvalWindowWithoutBlindSpots() throws Exception {
        PrometheusClient prom = org.mockito.Mockito.mock(PrometheusClient.class);
        var promCfg = new ru.k6lab.server.settings.SettingsService.Prometheus(
                "http://prom:9090", null, ru.k6lab.server.settings.SettingsService.AuthType.NONE, null, null);
        java.time.Instant winStart = java.time.Instant.parse("2026-11-26T00:00:00Z");

        // 1. Правило с Grafana макросом $__range без {range} также идёт одним instant-запросом в точке winEnd
        var dollarRangeRule = new StepAnalysis.CustomCheck(
                "Всего ошибок за ступень", "sum(increase(app_errors_total[$__range]))",
                "LTE", 5.0, "шт", true, false, null, "LAST");
        java.time.Instant end10m = winStart.plusSeconds(600);
        org.mockito.Mockito.when(prom.query(
                        org.mockito.ArgumentMatchers.eq(promCfg),
                        org.mockito.ArgumentMatchers.contains("[600s]"),
                        org.mockito.ArgumentMatchers.eq(end10m)))
                .thenReturn(List.of(new PrometheusClient.Sample(Map.of("app", "payments"), 2.0)));

        StepResultService svc = new StepResultService(null, prom, null, null, null, null, null, null, null);
        List<StepAnalysis.CustomCheckResult> instantRes = svc.evaluateCustomChecks(
                List.of(dollarRangeRule), 9L, winStart, end10m, 600, Map.of(), promCfg, 3, 60);
        assertThat(instantRes).singleElement().satisfies(r -> {
            assertThat(r.ok()).isTrue();
            assertThat(r.value()).isEqualTo(2.0);
        });
        org.mockito.Mockito.verify(prom, org.mockito.Mockito.never())
                .rangeSeries(org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.anyString(),
                        org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.anyInt());

        // 2. На 24-часовой ступени (86400 с -> step = 86400 / 240 = 360 с > stopWindowSec = 60 с)
        // evalWindow расширяется до step = 360s, чтобы соседние точки покрывали 100% времени ступени без слепых зон
        var cpu24hRule = new StepAnalysis.CustomCheck(
                "CPU 24h", "avg by (instance) (rate(node_cpu_seconds_total[{range}]))",
                "LTE", 80.0, "%", true, true);
        java.time.Instant end24h = winStart.plusSeconds(86_400);
        org.mockito.Mockito.when(prom.rangeSeries(
                        org.mockito.ArgumentMatchers.eq(promCfg),
                        org.mockito.ArgumentMatchers.contains("[360s]"),
                        org.mockito.ArgumentMatchers.eq(winStart),
                        org.mockito.ArgumentMatchers.eq(end24h),
                        org.mockito.ArgumentMatchers.eq(360)))
                .thenReturn(List.of(series("node-01", winStart.getEpochSecond(), 45.0, end24h.getEpochSecond(), 48.0)));

        List<StepAnalysis.CustomCheckResult> res24h = svc.evaluateCustomChecks(
                List.of(cpu24hRule), 9L, winStart, end24h, 86_400, Map.of(), promCfg, 3, 60);
        assertThat(res24h).singleElement().satisfies(r -> {
            assertThat(r.ok()).isTrue();
            assertThat(r.value()).isEqualTo(48.0);
        });
    }
}
