package ru.k6lab.server.result;

import org.junit.jupiter.api.Test;

import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;

/** Источник Prometheus у каждого запроса графика хранится в JSON queries и читается обратно. */
class ChartTemplateQuerySourceTest {

    @Test
    void parsesSourceIdPerQueryAndDefaultsToMain() {
        List<ChartTemplateStore.Query> qs = ChartTemplateStore.parse(
                "[{\"promql\":\"up\",\"legend\":\"a\",\"sourceId\":4},{\"promql\":\"k6_vus\",\"legend\":\"\"}]", null);
        assertThat(qs).hasSize(2);
        assertThat(qs.get(0).sourceId()).isEqualTo(4L);
        assertThat(qs.get(1).sourceId()).isNull();
    }

    @Test
    void legacySinglePromqlUsesMainSource() {
        List<ChartTemplateStore.Query> qs = ChartTemplateStore.parse(null, "rate(x[1m])");
        assertThat(qs).singleElement().satisfies(q -> assertThat(q.sourceId()).isNull());
    }
}
