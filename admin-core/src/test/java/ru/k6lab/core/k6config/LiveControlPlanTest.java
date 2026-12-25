package ru.k6lab.core.k6config;

import com.fasterxml.jackson.databind.JsonNode;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.assertj.core.api.Assertions.within;

class LiveControlPlanTest {

    @Test
    void lowRateProfileGetsFineGrainedVuSteps() {
        // PVV: 18 операций по 0.1 оп/с = 1.8 оп/с на весь кластер
        List<LiveControlPlan.Op> ops = new java.util.ArrayList<>();
        for (int i = 0; i < 18; i++) {
            ops.add(new LiveControlPlan.Op("op" + i, "op" + i, 0.1, 0.3));
        }
        LiveControlPlan p = LiveControlPlan.of(ops, 200, 600, 2);
        assertThat(p.totalRatePerSec()).isEqualTo(1.8, org.assertj.core.data.Offset.offset(1e-9));
        // не меньше 20 VU на 100%: шаг регулировки не грубее 5%
        assertThat(p.vusAt100()).isGreaterThanOrEqualTo(20.0 - 1e-6);
        assertThat(p.pacingMs()).isEqualTo(11_112);
        assertThat(p.maxVus()).isEqualTo(41);
        assertThat(p.vusFor(100)).isEqualTo(20);
        assertThat(p.vusFor(50)).isEqualTo(10);
        assertThat(p.vusFor(500)).isEqualTo(40); // упирается в потолок
        assertThat(p.levelFor(p.vusFor(73))).isEqualTo(75.0);
    }

    @Test
    void highRateProfileUsesPacingFromResponseTime() {
        LiveControlPlan p = LiveControlPlan.of(List.of(
                new LiveControlPlan.Op("search", "search", 300, 0.5),
                new LiveControlPlan.Op("get", "get", 200, 0.2)), 150, 300, 4);
        assertThat(p.pacingMs()).isEqualTo(1_500); // 3 x 0.5 с
        assertThat(p.vusAt100()).isEqualTo(750.0, org.assertj.core.data.Offset.offset(1e-9));
        assertThat(p.maxVus()).isEqualTo(1125);

        JsonNode cfg = p.config(80);
        JsonNode sc = cfg.path("scenarios").path(LiveControlPlan.SCENARIO);
        assertThat(sc.path("executor").asText()).isEqualTo("externally-controlled");
        assertThat(sc.path("vus").asInt()).isEqualTo(600);
        assertThat(sc.path("maxVUs").asInt()).isEqualTo(1125);
        assertThat(sc.path("duration").asText()).isEqualTo("300s");
        assertThat(sc.path("exec").asText()).isEqualTo(LiveControlPlan.EXEC_FN);
        assertThat(sc.path("env").path("PACING_MS").asText()).isEqualTo("0");
        assertThat(sc.path("env").path("K6LAB_LIVE_PLAN").asText()).contains("\"name\":\"search\"").contains("\"w\":300.0");

        List<String> noNameTags = ConfigInput.SYSTEM_TAGS.stream().filter(t -> !"name".equals(t)).toList();
        JsonNode customCfg = p.config(80, noNameTags, java.util.Map.of("BASE_URL", "http://sut:8080", "PACING_MS", "999"));
        assertThat(customCfg.path("systemTags").toString()).doesNotContain("\"name\"").contains("\"scenario\"");
        JsonNode customEnv = customCfg.path("scenarios").path(LiveControlPlan.SCENARIO).path("env");
        assertThat(customEnv.path("BASE_URL").asText()).isEqualTo("http://sut:8080");
        assertThat(customEnv.path("PACING_MS").asText()).isEqualTo("0");
    }

    @Test
    void validatesInput() {
        assertThatThrownBy(() -> LiveControlPlan.of(List.of(new LiveControlPlan.Op("a", "a", 0, 0.3)), 200, 60, 1))
                .hasMessageContaining("хотя бы одна операция");
        assertThatThrownBy(() -> LiveControlPlan.of(List.of(new LiveControlPlan.Op("a", "a", 1, 0.3)), 50, 60, 1))
                .hasMessageContaining("Потолок");
    }

    @Test
    void zeroRateOperationsArePreservedForOnTheFlyActivation() {
        LiveControlPlan p = LiveControlPlan.of(List.of(
                new LiveControlPlan.Op("search", "search", 1.5, 0.3),
                new LiveControlPlan.Op("sendLogBatch", "sendLogBatch", 0.0, 0.5)
        ), 200, 120, 2);
        assertThat(p.ops()).hasSize(2);
        assertThat(p.totalRatePerSec()).isEqualTo(1.5, org.assertj.core.data.Offset.offset(1e-9));
        // В стартовом плане нулевая операция выключена, но может быть включена на лету через opRates
        assertThat(p.planJson()).contains("\"name\":\"search\"").doesNotContain("sendLogBatch");
        assertThat(p.planJson(java.util.Map.of("search", 1.5, "sendLogBatch", 1.0)))
                .contains("\"name\":\"sendLogBatch\",\"fn\":\"sendLogBatch\",\"w\":1.0");
    }

    @Test
    void wrapperReexportsUserScriptAndDispatchesOperations() {
        String src = LiveControlPlan.entrypointSource("main.js");
        assertThat(src)
                .contains("import * as __m from '../main.js';")
                .contains("export * from '../main.js';")
                .contains("export function k6labLive(data)")
                .contains("exec.vu.metrics.tags.scenario = op.name;")
                .contains("let t0 = Date.now();\n  syncPlan(false);")
                .contains("cur = PLAN.map(() => 0);")
                .contains("d.v !== ctrlVer")
                .contains("while (PLAN.length === 0)")
                .contains("k6lab_internal: 'true'")
                .contains("pollIntervalMs()")
                .contains("500 + (vu % 500)")
                .doesNotContain("return undefined;");
        assertThat(LiveControlPlan.entrypointSource("tests/pvv.js")).contains("from '../tests/pvv.js'");
    }

    @Test
    void validatesFromK6ConfigJsonAndClampsShortDurationToSixtySeconds() throws Exception {
        var mapper = new com.fasterxml.jackson.databind.ObjectMapper();
        JsonNode okCfg = mapper.readTree("""
                {"scenarios": {
                  "pay": {"executor": "constant-arrival-rate", "exec": "payFn", "rate": 20, "timeUnit": "1s", "duration": "15s"},
                  "ramp": {"executor": "ramping-arrival-rate", "startRate": 0, "timeUnit": "1s",
                           "stages": [{"duration": "10s", "target": 30}]}
                }}""");
        LiveControlPlan plan = LiveControlPlan.of(okCfg, 2, 50, 200);
        assertThat(plan.totalRatePerSec()).isEqualTo(50.0);
        assertThat(plan.durationSec()).isEqualTo(60);

        assertThatThrownBy(() -> LiveControlPlan.of(okCfg, 2, 250, 200))
                .hasMessageContaining("Стартовый уровень");
        assertThatThrownBy(() -> LiveControlPlan.of(okCfg, 2, 100, 1500))
                .hasMessageContaining("Потолок");

        JsonNode vuOnlyCfg = mapper.readTree("""
                {"scenarios": {
                  "soak": {"executor": "constant-vus", "vus": 10, "duration": "2m"}
                }}""");
        assertThatThrownBy(() -> LiveControlPlan.of(vuOnlyCfg, 1, 100, 200))
                .hasMessageContaining("хотя бы одна операция");
    }

    @Test
    void zeroRateOperationWithHighCapacityHeadroomCanBeActivatedOnTheFly() {
        List<LiveControlPlan.Op> ops = List.of(
                new LiveControlPlan.Op("searchThreadName", "searchThreadName", 0.3, 1.0),
                new LiveControlPlan.Op("searchLike", "searchLike", 0.3, 1.0),
                new LiveControlPlan.Op("sendLogErrors", "sendLogErrors", 0.3, 1.0),
                new LiveControlPlan.Op("sendLogBatch", "sendLogBatch", 0.0, 1.0));
        LiveControlPlan plan = LiveControlPlan.of(ops, 200.0, 600, 4, 35.0);
        assertThat(plan.ops()).hasSize(4);
        assertThat(plan.totalRatePerSec()).isCloseTo(0.9, within(1e-6));
        assertThat(plan.maxRatePerSec()).isEqualTo(35.0);
        int batchVus = plan.vusForRate(26.9);
        assertThat(batchVus).isGreaterThan(plan.vusFor(100.0)).isLessThanOrEqualTo(plan.maxVus());
        assertThat(plan.planJson(Map.of("sendLogBatch", 26.0)))
                .contains("\"name\":\"sendLogBatch\",\"exec\":\"sendLogBatch\",\"rate\":26.0");
    }
}
