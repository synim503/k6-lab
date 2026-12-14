package ru.k6lab.server.result;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import javax.imageio.ImageIO;
import java.awt.image.BufferedImage;
import java.io.ByteArrayInputStream;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

import static org.assertj.core.api.Assertions.assertThat;

class PureJavaChartRendererTest {

    @AfterEach
    void resetFlag() {
        ChartRenderer.forcePureJavaForTest = false;
    }

    private static List<RunSeriesService.Pt> seriesPts(int n, double base, double slope) {
        List<RunSeriesService.Pt> out = new ArrayList<>(n);
        for (int i = 0; i < n; i++) {
            out.add(new RunSeriesService.Pt(i * 0.5, base + slope * i + (i % 4) * 1.5));
        }
        return out;
    }

    @Test
    void rendersCyrillicGlyphsAndMultiSeriesCustomChartWithoutAwtFontManager() throws Exception {
        assertThat(PureJavaChartRenderer.textWidth("Серия ↑ ↓ Прогрев до 2.0 мин — 10 920 мс", true, 12f))
                .isGreaterThan(150);

        ChartRenderer.forcePureJavaForTest = true;
        Map<String, List<RunSeriesService.Pt>> cpuSeries = new LinkedHashMap<>();
        for (int i = 1; i <= 16; i++) {
            cpuSeries.put("tsles-tgr0003" + (55 + i), seriesPts(30, 12.0 + i * 3.2, 0.4));
        }

        ChartStyle[] styles = {
                ChartStyle.of("DARK", 1100, 320, "BOTTOM", true, 10, true, "MAX", "DESC"),
                ChartStyle.of("LIGHT", 1000, 300, "RIGHT", true, 8, true, "MEAN", "ASC"),
                ChartStyle.of("DARK", 900, 280, "LEFT", false, 20, false, "NONE", "DESC"),
                ChartStyle.of("LIGHT", 800, 260, "NONE", false, 20, false, "NONE", "DESC")
        };

        long origin = Instant.parse("2026-12-14T07:00:00Z").toEpochMilli();
        ChartRenderer.TimeBase tb = new ChartRenderer.TimeBase(origin, origin + 15 * 60_000L);

        for (ChartStyle st : styles) {
            ChartRenderer.Img img = ChartRenderer.withTime(tb,
                    () -> ChartRenderer.with(st, () -> ChartRenderer.custom("Загрузка CPU узлов (%)", "%", cpuSeries, 2.0)));
            assertThat(img).isNotNull();
            BufferedImage bi = ImageIO.read(new ByteArrayInputStream(img.png()));
            assertThat(bi).isNotNull();
            if (st.legend() == ChartStyle.Legend.BOTTOM) {
                assertThat(bi.getHeight()).isGreaterThan(st.height());
            } else if (st.legend() == ChartStyle.Legend.NONE) {
                assertThat(bi.getWidth()).isEqualTo(st.width());
                assertThat(bi.getHeight()).isEqualTo(st.height());
            } else {
                assertThat(bi.getWidth()).isGreaterThan(st.width());
            }
            // Убеждаемся, что на холсте реально отрисованы фон, сетка, антиалиасинг текста и цветные серии
            Set<Integer> distinctColors = new HashSet<>();
            for (int y = 0; y < bi.getHeight(); y += 3) {
                for (int x = 0; x < bi.getWidth(); x += 3) {
                    distinctColors.add(bi.getRGB(x, y) & 0xFFFFFF);
                }
            }
            assertThat(distinctColors.size()).isGreaterThan(25);
        }
    }

    @Test
    void rendersStepAndTimeChartsIncludingSinglePointViaPureJavaFallback() throws Exception {
        ChartRenderer.forcePureJavaForTest = true;

        var opSeries = new RunSeriesService.OpSeries(
                "sendLogBatch", 95, 500.0, 1.0,
                seriesPts(25, 19.5, 0.05),
                List.of(new RunSeriesService.Pt(0, 20.0), new RunSeriesService.Pt(12.0, 20.0)),
                seriesPts(25, 140.0, 2.0),
                List.of(new RunSeriesService.Pt(4.0, 0.0)),
                1.5);
        List<ChartRenderer.Img> timeImgs = ChartRenderer.timeCharts(List.of(opSeries), false);
        assertThat(timeImgs).hasSize(3);
        for (ChartRenderer.Img img : timeImgs) {
            BufferedImage bi = ImageIO.read(new ByteArrayInputStream(img.png()));
            assertThat(bi).isNotNull();
        }

        Instant now = Instant.now();
        var op1 = new ResultData.OpRow("sendLogBatch", 95, 500.0, 1.0, 20.0, 19.8, 60.0, 110.0, 140.0, 210.0, 0.0, 0.0, -1.0, true, false);
        var op2 = new ResultData.OpRow("sendLogBatch", 95, 500.0, 1.0, 40.0, 39.2, 85.0, 180.0, 240.0, 390.0, 0.2, 0.0, -2.0, true, false);
        var s1 = new ResultData.StepRow(1, "100%", 100.0, "SUCCESS", now, now, now, now, true, 35.0, false, List.of(), List.of(op1));
        var s2 = new ResultData.StepRow(2, "200%", 200.0, "SUCCESS", now, now, now, now, true, 52.0, false, List.of(), List.of(op2));
        List<ChartRenderer.Img> stepImgs = ChartRenderer.charts(new ResultData(List.of(s1, s2), true, null, now, List.of()));
        assertThat(stepImgs).hasSize(3);
        for (ChartRenderer.Img img : stepImgs) {
            BufferedImage bi = ImageIO.read(new ByteArrayInputStream(img.png()));
            assertThat(bi).isNotNull();
        }
    }
}
