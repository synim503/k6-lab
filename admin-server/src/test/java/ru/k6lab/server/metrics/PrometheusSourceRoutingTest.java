package ru.k6lab.server.metrics;

import org.junit.jupiter.api.Test;
import ru.k6lab.core.analysis.StepAnalysis;
import ru.k6lab.core.analysis.StopCriteriaEvaluator;
import ru.k6lab.server.load.LoadCriteria;
import ru.k6lab.server.load.LoadForm;
import ru.k6lab.server.settings.SettingsService;

import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;

/** Источник Prometheus сохраняется в правилах SLA/автостопа и не теряется при сохранении формы. */
class PrometheusSourceRoutingTest {

    @Test
    void customCheckSourceIdSurvivesStopCriteriaRoundTrip() {
        var withSource = new StepAnalysis.CustomCheck("CPU SUT", "avg(cpu)", "LTE", 80, "%", true, false, 7L);
        var main = new StepAnalysis.CustomCheck("RAM", "avg(ram)", "LTE", 85, "%", true, true);

        Map<String, Object> m = LoadCriteria.stopToMap(StopCriteriaEvaluator.Config.defaults(false), List.of(withSource, main));
        List<StepAnalysis.CustomCheck> back = LoadCriteria.customChecks(m);

        assertThat(back).hasSize(2);
        assertThat(back.get(0).sourceId()).isEqualTo(7L);
        assertThat(back.get(1).sourceId()).isNull();
    }

    @Test
    void sourceIdParsingTreatsEmptyAndZeroAsMain() {
        assertThat(LoadCriteria.sourceId(null)).isNull();
        assertThat(LoadCriteria.sourceId("")).isNull();
        assertThat(LoadCriteria.sourceId(0)).isNull();
        assertThat(LoadCriteria.sourceId("abc")).isNull();
        assertThat(LoadCriteria.sourceId("12")).isEqualTo(12L);
        assertThat(LoadCriteria.sourceId(3)).isEqualTo(3L);
    }

    @Test
    void loadFormKeepsSourceIdOfCustomCheck() {
        var cf = new LoadForm.CustomCheckForm();
        cf.setName("DB pool");
        cf.setPromql("hikaricp_connections_active");
        cf.setSourceId(5L);
        assertThat(cf.toSpec().sourceId()).isEqualTo(5L);
        assertThat(LoadForm.CustomCheckForm.of(cf.toSpec()).getSourceId()).isEqualTo(5L);

        cf.setSourceId(0L);
        assertThat(cf.toSpec().sourceId()).isNull();
    }

    @Test
    void extraSourceIsQueryableWithoutRemoteWrite() {
        var readOnly = new SettingsService.Prometheus(null, "http://vm:8428", SettingsService.AuthType.NONE, null, null);
        assertThat(readOnly.queryable()).isTrue();
        assertThat(readOnly.configured()).isFalse();

        var deleted = new SettingsService.Prometheus(null, null, SettingsService.AuthType.NONE, null, null);
        assertThat(deleted.queryable()).isFalse();
    }
}
