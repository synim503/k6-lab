package ru.k6lab.core.k6config;

import org.junit.jupiter.api.Test;

import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.within;

class ProfileConverterTest {

    @Test
    void wholeRatePerSecondStaysPerSecond() {
        var c = ProfileConverter.toConstantArrivalRate(800, 100, 2100, 0.3, null);
        assertThat(c.scenario()).containsEntry("rate", 800L).containsEntry("timeUnit", "1s").containsEntry("duration", "2100s");
        assertThat(c.scenario().get("preAllocatedVUs")).isEqualTo(360L); // 800 * 0,3 * 1,5
        assertThat(c.scenario().get("maxVUs")).isEqualTo(1080L);
        assertThat(c.ratePerSec()).isEqualTo(800.0);
    }

    @Test
    void levelScalesTheRate() {
        var c = ProfileConverter.toConstantArrivalRate(10, 50, 60, 0.1, null);
        assertThat(c.scenario()).containsEntry("rate", 5L).containsEntry("timeUnit", "1s");
        assertThat(c.ratePerSec()).isEqualTo(5.0);
    }

    @Test
    void fractionalRateGetsALongerIntervalInsteadOfRounding() {
        var c = ProfileConverter.toConstantArrivalRate(0.5, 100, 600, 1, null);
        assertThat(c.scenario()).containsEntry("rate", 1L).containsEntry("timeUnit", "2s");
        assertThat(c.ratePerSec()).isCloseTo(0.5, within(1e-9));
        var slow = ProfileConverter.toConstantArrivalRate(0.0014, 100, 600, 1, null); // ~5 в час
        assertThat(slow.scenario().get("timeUnit")).isEqualTo("3600s");
        assertThat(slow.ratePerSec()).isCloseTo(0.0014, within(0.0004));
    }

    @Test
    void ownValuesOverrideCalculatedOnes() {
        var c = ProfileConverter.toConstantArrivalRate(5, 100, 60, 0.2, Map.of("maxVUs", 40, "startTime", "10s"));
        assertThat(c.scenario()).containsEntry("maxVUs", 40).containsEntry("startTime", "10s").containsEntry("rate", 5L);
    }

    @Test
    void multiGeneratorConversionSizesPerGeneratorVuPoolWithoutInflation() throws Exception {
        // 800 оп/с * 0.3 с * 1.5 = 360 VU всего на кластер; на 4 генератора -> по 90 preAllocatedVUs на генератор
        var c = ProfileConverter.toConstantArrivalRate(800, 100, 600, 0.3, 4, null);
        assertThat(c.scenario().get("preAllocatedVUs")).isEqualTo(90L);
        assertThat(c.scenario().get("maxVUs")).isEqualTo(270L);

        // Проверка StageStepExtractor с номинальной интенсивностью 100% (40% -> 80% -> 120%) и однополочным soak с разгоном
        var mapper = new com.fasterxml.jackson.databind.ObjectMapper();
        var multiCfg = mapper.readTree("""
                {"scenarios":{"pay":{"executor":"ramping-arrival-rate","startRate":0,"timeUnit":"1s","stages":[
                  {"duration":"30s","target":40},{"duration":"60s","target":40},
                  {"duration":"30s","target":80},{"duration":"60s","target":80},
                  {"duration":"30s","target":120},{"duration":"60s","target":120}
                ]}}}
                """);
        var steps = StageStepExtractor.extract(multiCfg, 0, Map.of("pay", 100.0));
        assertThat(steps).hasSize(3);
        assertThat(steps.get(0).levelPct()).isEqualTo(40.0);
        assertThat(steps.get(0).label()).isEqualTo("40%");
        assertThat(steps.get(1).levelPct()).isEqualTo(80.0);
        assertThat(steps.get(2).levelPct()).isEqualTo(120.0);

        var soakCfg = mapper.readTree("""
                {"scenarios":{"soak":{"executor":"ramping-arrival-rate","startRate":0,"timeUnit":"1s","stages":[
                  {"duration":"180s","target":500},{"duration":"3600s","target":500}
                ]}}}
                """);
        var single = StageStepExtractor.extractSingleStepWithRamp(soakCfg, 0, Map.of("soak", 500.0));
        assertThat(single).hasSize(1);
        assertThat(single.get(0).rampSec()).isEqualTo(180);
        assertThat(single.get(0).holdSec()).isEqualTo(3600);
    }
}
