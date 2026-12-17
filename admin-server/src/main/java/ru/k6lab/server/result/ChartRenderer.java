package ru.k6lab.server.result;

import org.knowm.xchart.BitmapEncoder;
import org.knowm.xchart.XYChart;
import org.knowm.xchart.XYSeries;
import org.knowm.xchart.style.Styler;
import org.knowm.xchart.style.markers.SeriesMarkers;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.awt.Color;
import java.awt.Font;
import java.awt.GraphicsEnvironment;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;

/** Графики для отчёта: PNG в data-URI (отчёт самодостаточен). Шрифт DejaVu встроен, поэтому кириллица есть и на headless-Linux. */
public final class ChartRenderer {

    private static final Logger log = LoggerFactory.getLogger(ChartRenderer.class);
    // расширенные 16-цветные палитры в стиле Grafana 11: гармоничные и различимые даже при большом числе серий
    private static final Color[] DARK_COLORS = {
            new Color(0x73BF69), new Color(0x5794F2), new Color(0xFADE2A), new Color(0xFF9830),
            new Color(0xB877D9), new Color(0xF2495C), new Color(0x56D4C8), new Color(0x8AB8FF),
            new Color(0xA3E635), new Color(0xFF780A), new Color(0xE879F9), new Color(0x38BDF8),
            new Color(0xFB7185), new Color(0xFACC15), new Color(0x34D399), new Color(0xC084FC)
    };
    private static final Color[] LIGHT_COLORS = {
            new Color(0x2E7D32), new Color(0x1D5EC4), new Color(0xC28A00), new Color(0xD96518),
            new Color(0x8635B3), new Color(0xC4162A), new Color(0x0D8A82), new Color(0x3B82F6),
            new Color(0x65A30D), new Color(0xC2410C), new Color(0xC026D3), new Color(0x0284C7),
            new Color(0xE11D48), new Color(0xA16207), new Color(0x059669), new Color(0x7C3AED)
    };

    private static final ThreadLocal<ChartStyle> STYLE = ThreadLocal.withInitial(() -> ChartStyle.DEFAULT);

    /** Выполняет построение графиков с заданным оформлением (на время вызова, в текущем потоке). */
    public static <T> T with(ChartStyle style, java.util.function.Supplier<T> body) {
        ChartStyle prev = STYLE.get();
        STYLE.set(style == null ? ChartStyle.DEFAULT : style);
        try {
            return body.get();
        } finally {
            if (prev == ChartStyle.DEFAULT) {
                STYLE.remove();
            } else {
                STYLE.set(prev);
            }
        }
    }

    /** Привязка оси времени к часам: origin - начало теста (0 мин), end - конец окна, windowStart - начало отображаемого окна (в мс). */
    public record TimeBase(long originMs, long endMs, long windowStartMs) {
        public TimeBase(long originMs, long endMs) {
            this(originMs, endMs, originMs);
        }
    }

    private static final ThreadLocal<TimeBase> TIME = new ThreadLocal<>();

    /** Построение графиков по времени с абсолютной осью (часы вместо минут от начала); tb == null - как обычно. */
    public static <T> T withTime(TimeBase tb, java.util.function.Supplier<T> body) {
        TimeBase prev = TIME.get();
        TIME.set(tb);
        try {
            return body.get();
        } finally {
            if (prev == null) {
                TIME.remove();
            } else {
                TIME.set(prev);
            }
        }
    }

    private static boolean absTime() {
        return TIME.get() != null;
    }

    private static String timeTitle() {
        return absTime() ? "Время" : "Минуты от начала теста";
    }

    /** Формат подписей оси времени: до 10 минут - с секундами, если окно перешло за полночь - с датой. */
    static String datePattern(TimeBase tb) {
        var zone = java.time.ZoneId.systemDefault();
        long winStart = tb.windowStartMs() > 0 ? tb.windowStartMs() : tb.originMs();
        long end = Math.max(winStart, tb.endMs());
        var from = java.time.Instant.ofEpochMilli(winStart).atZone(zone).toLocalDate();
        var to = java.time.Instant.ofEpochMilli(end).atZone(zone).toLocalDate();
        String time = (end - winStart) < 10 * 60_000L ? "HH:mm:ss" : "HH:mm";
        return from.equals(to) ? time : "dd.MM " + time;
    }

    private static ChartStyle style() {
        return STYLE.get();
    }

    static ChartStyle currentStyle() {
        return STYLE.get();
    }

    static TimeBase currentTimeBase() {
        return TIME.get();
    }

    private static boolean dark() {
        return style().theme() == ChartStyle.Theme.DARK;
    }

    private static Color[] colors() {
        return dark() ? DARK_COLORS : LIGHT_COLORS;
    }

    private static Color bg() {
        return dark() ? new Color(0x181B1F) : Color.WHITE;
    }

    private static Color plotBg() {
        return dark() ? new Color(0x14171B) : new Color(0xFCFDFF);
    }

    private static Color grid() {
        return dark() ? new Color(0x252B33) : new Color(0xE8ECF2);
    }

    private static Color text() {
        return dark() ? new Color(0xD8DCE6) : new Color(0x1F2937);
    }

    private static Color mutedText() {
        return dark() ? new Color(0x8E96A4) : new Color(0x64748B);
    }

    private static Color red() {
        return dark() ? new Color(0xF2495C) : new Color(0xC4162A);
    }

    private static Color warmupColor() {
        return dark() ? new Color(0xFF9830) : new Color(0xE0752D);
    }

    private static Color accentColor() {
        return dark() ? new Color(0x6EA8FE) : new Color(0x1D5EC4);
    }

    /** Метаданные строки табличной легенды: чистая подпись серии, колонки Last / Mean / Max и числовые значения для сортировки. */
    record LegendRow(XYSeries series, String label, String last, String mean, String max,
                     double lastVal, double meanVal, double maxVal, boolean dashed, int rgb) {
        LegendRow(XYSeries series, String label, String last, String mean, String max,
                  double lastVal, double meanVal, double maxVal, boolean dashed) {
            this(series, label, last, mean, max, lastVal, meanVal, maxVal, dashed, -1);
        }

        LegendRow(XYSeries series, String label, String last, String mean, String max,
                  double lastVal, double meanVal, double maxVal) {
            this(series, label, last, mean, max, lastVal, meanVal, maxVal, false, -1);
        }

        int colorRgb(int fallback) {
            if (series != null && series.getLineColor() != null) {
                return series.getLineColor().getRGB() & 0xFFFFFF;
            }
            return rgb >= 0 ? (rgb & 0xFFFFFF) : fallback;
        }

        boolean hasStats() {
            return last != null;
        }

        boolean hasNumeric() {
            return Double.isFinite(maxVal);
        }

        double sortValue(ChartStyle.SortBy by) {
            return switch (by) {
                case LAST -> lastVal;
                case MEAN -> meanVal;
                case MAX -> maxVal;
                case NONE -> Double.NaN;
            };
        }
    }

    /** Чистая модель серии (не зависит от XChart и java.awt.Font). */
    record SeriesSpec(String label, double[] x, double[] y, int rgb, boolean dashed, boolean markers,
                      double[] rawStats, boolean showStats) {
        double maxY() {
            double m = Double.NEGATIVE_INFINITY;
            for (double v : y) {
                if (Double.isFinite(v)) {
                    m = Math.max(m, v);
                }
            }
            return m;
        }
    }

    /** Чистая спецификация карточки графика для XChart и автономного PureJavaChartRenderer. */
    record PanelSpec(String title, String xTitle, String yTitle, List<SeriesSpec> series,
                     TimeBase timeBase, ChartStyle style, boolean formatLargeY) {
        List<LegendRow> legendRows() {
            List<LegendRow> out = new ArrayList<>(series.size());
            for (SeriesSpec s : series) {
                String safe = s.label() == null ? "" : s.label();
                double[] st = s.rawStats();
                if (st == null) {
                    double m = s.dashed() ? Double.NaN : s.maxY();
                    out.add(new LegendRow(null, safe, null, null, null, Double.NaN, Double.NaN,
                            Double.isFinite(m) ? m : Double.NaN, s.dashed(), s.rgb()));
                } else if (s.showStats()) {
                    out.add(new LegendRow(null, safe, num(st[0]), num(st[1]), num(st[2]),
                            st[0], st[1], st[2], s.dashed(), s.rgb()));
                } else {
                    out.add(new LegendRow(null, safe, null, null, null,
                            st[0], st[1], st[2], s.dashed(), s.rgb()));
                }
            }
            return out;
        }
    }

    /** Флаг автоматического переключения на PureJavaChartRenderer, если в ОС сломан/отсутствует AWT FontManager. */
    private static volatile boolean awtFontsBroken;
    /** Пакетный хук для тестов принудительного рендера через PureJavaChartRenderer. */
    static volatile boolean forcePureJavaForTest;

    /** XYChart с изменяемым размером и метаданными для панели в стиле Grafana. */
    private static final class SizedChart extends XYChart {
        final List<LegendRow> legendRows = new ArrayList<>();
        final String unitBadge;

        SizedChart(int width, int height, String unitBadge) {
            super(width, height);
            this.unitBadge = unitBadge == null ? "" : unitBadge.strip();
        }

        void resize(int width, int height) {
            setWidth(width);
            setHeight(height);
        }

        void recordLegend(XYSeries s, String label, double[] rawStats, boolean showStats, boolean dashed) {
            String safeLabel = label == null ? "" : label;
            if (rawStats == null) {
                legendRows.add(new LegendRow(s, safeLabel, null, null, null, Double.NaN, Double.NaN, Double.NaN, dashed));
            } else if (showStats) {
                legendRows.add(new LegendRow(s, safeLabel, num(rawStats[0]), num(rawStats[1]), num(rawStats[2]),
                        rawStats[0], rawStats[1], rawStats[2], dashed));
            } else {
                legendRows.add(new LegendRow(s, safeLabel, null, null, null, rawStats[0], rawStats[1], rawStats[2], dashed));
            }
        }
    }

    /** Читает размеры PNG напрямую из 24-байтного заголовка IHDR без декодирования пикселей через ImageIO. */
    public static int[] pngDimensions(byte[] png) {
        if (png == null || png.length < 24) {
            return null;
        }
        if (png[0] != (byte) 0x89 || png[1] != 'P' || png[2] != 'N' || png[3] != 'G'
                || png[12] != 'I' || png[13] != 'H' || png[14] != 'D' || png[15] != 'R') {
            return null;
        }
        int w = ((png[16] & 0xFF) << 24) | ((png[17] & 0xFF) << 16) | ((png[18] & 0xFF) << 8) | (png[19] & 0xFF);
        int h = ((png[20] & 0xFF) << 24) | ((png[21] & 0xFF) << 16) | ((png[22] & 0xFF) << 8) | (png[23] & 0xFF);
        return (w > 0 && h > 0) ? new int[]{w, h} : null;
    }

    private static int[] pngDimensionsFromDataUri(String dataUri) {
        if (dataUri == null) {
            return null;
        }
        int comma = dataUri.indexOf(',');
        if (comma < 0 || comma + 33 > dataUri.length()) {
            return null;
        }
        try {
            byte[] header = Base64.getDecoder().decode(dataUri.substring(comma + 1, Math.min(dataUri.length(), comma + 37)));
            return pngDimensions(header);
        } catch (IllegalArgumentException e) {
            return null;
        }
    }

    public static final class Img {
        private final String title;
        private final byte[] png;
        private final int width;
        private final int height;
        private volatile String cachedDataUri;

        public Img(String title, byte[] png, int width, int height) {
            this.title = title;
            this.png = png != null ? png : new byte[0];
            this.width = width;
            this.height = height;
        }

        public Img(String title, String dataUri, int width, int height) {
            this.title = title;
            this.cachedDataUri = dataUri;
            this.png = decodeDataUri(dataUri);
            this.width = width;
            this.height = height;
        }

        public Img(String title, String dataUri) {
            this(title, dataUri, dimAt(dataUri, 0), dimAt(dataUri, 1));
        }

        private static int dimAt(String dataUri, int idx) {
            int[] d = pngDimensionsFromDataUri(dataUri);
            return d != null ? d[idx] : 0;
        }

        private static byte[] decodeDataUri(String dataUri) {
            if (dataUri == null || dataUri.isEmpty()) {
                return new byte[0];
            }
            int i = dataUri.indexOf(',');
            return Base64.getDecoder().decode(i >= 0 ? dataUri.substring(i + 1) : dataUri);
        }

        public String title() {
            return title;
        }

        public String getTitle() {
            return title;
        }

        public String dataUri() {
            String d = cachedDataUri;
            if (d == null) {
                d = "data:image/png;base64," + Base64.getEncoder().encodeToString(png);
                cachedDataUri = d;
            }
            return d;
        }

        public String getDataUri() {
            return dataUri();
        }

        public int width() {
            return width;
        }

        public int getWidth() {
            return width;
        }

        public int height() {
            return height;
        }

        public int getHeight() {
            return height;
        }

        /** PNG-байты (для docx и прямых бинарных ответов без повторного Base64-декодирования). */
        public byte[] png() {
            return png;
        }

        @Override
        public boolean equals(Object o) {
            if (this == o) return true;
            if (!(o instanceof Img other)) return false;
            return width == other.width && height == other.height
                    && java.util.Objects.equals(title, other.title)
                    && java.util.Arrays.equals(png, other.png);
        }

        @Override
        public int hashCode() {
            int result = java.util.Objects.hash(title, width, height);
            return 31 * result + java.util.Arrays.hashCode(png);
        }
    }

    /** График по произвольному запросу пользователя: ряды по меткам, в легенде Last / Mean / Max, ось X - время от начала теста. */
    public static Img custom(String title, String unit, java.util.Map<String, List<RunSeriesService.Pt>> series) {
        return custom(title, unit, series, 0);
    }

    /** График по произвольному запросу пользователя с опциональной вертикальной отметкой конца прогрева (warmupMin > 0). */
    public static Img custom(String title, String unit, java.util.Map<String, List<RunSeriesService.Pt>> series, double warmupMin) {
        if (series == null || series.isEmpty()) {
            return null;
        }
        Scaled sc = scaleUnits(unit, series);
        series = sc.series();
        double top = 0;
        for (var pts : series.values()) {
            if (pts == null) {
                continue;
            }
            for (var p : pts) {
                if (p != null && Double.isFinite(p.v())) {
                    top = Math.max(top, Math.abs(p.v()));
                }
            }
        }
        List<SeriesSpec> specs = new ArrayList<>();
        Color[] palette = colors();
        ChartStyle cs = style();
        TimeBase tb = TIME.get();
        int i = 0;
        for (var e : series.entrySet()) {
            if (e.getValue() == null || e.getValue().isEmpty()) {
                continue;
            }
            addTimeSpec(specs, e.getKey(), e.getValue(), palette[i++ % palette.length].getRGB() & 0xFFFFFF, false, tb, cs.stats());
        }
        if (specs.isEmpty()) {
            return null;
        }
        if (warmupMin > 0) {
            addWarmupSpec(specs, warmupMin, tb);
        }
        return renderSpec(new PanelSpec(title, timeTitle(), sc.unit(), specs, tb, cs, top >= 1000));
    }

    /** Единицы и значения после перевода: байты - в КБ/МБ/ГБ/ТБ. */
    public record Scaled(String unit, java.util.Map<String, List<RunSeriesService.Pt>> series) {
    }

    private static final String[] BYTE_PREFIX = {"", "К", "М", "Г", "Т"};

    /**
     * Если единицы - байты («Б», «Б/с», «B», «B/s») и значения большие, ряды переводятся в КБ, МБ, ГБ или ТБ (степени 1024),
     * чтобы на оси и в легенде не было «3E8» и девятизначных чисел. Остальные единицы не меняются.
     */
    public static Scaled scaleUnits(String unit, java.util.Map<String, List<RunSeriesService.Pt>> series) {
        String u = unit == null ? "" : unit.strip();
        if (series == null || series.isEmpty()) {
            return new Scaled(u, java.util.Map.of());
        }
        boolean bytes = !u.isEmpty() && (u.charAt(0) == 'Б' || u.charAt(0) == 'B') && (u.length() == 1 || u.charAt(1) == '/');
        if (!bytes) {
            return new Scaled(u, series);
        }
        double max = 0;
        for (var pts : series.values()) {
            if (pts == null) {
                continue;
            }
            for (var p : pts) {
                if (p != null && Double.isFinite(p.v())) {
                    max = Math.max(max, Math.abs(p.v()));
                }
            }
        }
        if (max < 1024) {
            return new Scaled(u, series);
        }
        int pow = (int) Math.min(BYTE_PREFIX.length - 1, Math.floor(Math.log(max) / Math.log(1024)));
        double div = Math.pow(1024, pow);
        java.util.Map<String, List<RunSeriesService.Pt>> out = new java.util.LinkedHashMap<>();
        series.forEach((k, pts) -> out.put(k, pts == null ? List.of()
                : pts.stream().filter(p -> p != null && Double.isFinite(p.min()) && Double.isFinite(p.v()))
                .map(p -> new RunSeriesService.Pt(p.min(), p.v() / div)).toList()));
        return new Scaled(BYTE_PREFIX[pow] + "Б" + u.substring(1), out);
    }

    /** Форматирование чисел в легенде с пробелом-разделителем тысяч (например 10 922 / 42.5 / 0.25). */
    private static String num(double v) {
        if (!Double.isFinite(v)) {
            return "—";
        }
        double a = Math.abs(v);
        if (a >= 1000) {
            var sym = new java.text.DecimalFormatSymbols(java.util.Locale.ROOT);
            sym.setGroupingSeparator(' ');
            var df = new java.text.DecimalFormat("#,##0", sym);
            return df.format(Math.round(v));
        }
        return String.format(java.util.Locale.ROOT, a >= 100 ? "%.0f" : a >= 10 ? "%.1f" : "%.2f", v);
    }

    /** Числовой расчёт Last / Mean / Max для табличной легенды и сортировки (null, если точек нет). */
    private static double[] rawStatsOf(List<RunSeriesService.Pt> pts) {
        if (pts == null || pts.isEmpty()) {
            return null;
        }
        double sum = 0, max = Double.NEGATIVE_INFINITY, last = Double.NaN;
        int n = 0;
        for (var p : pts) {
            if (Double.isFinite(p.v())) {
                sum += p.v();
                max = Math.max(max, p.v());
                last = p.v();
                n++;
            }
        }
        return n == 0 ? null : new double[]{last, sum / n, max};
    }

    private static volatile Font baseRegular;
    private static volatile Font baseBold;

    static {
        System.setProperty("java.awt.headless", "true");
    }

    private ChartRenderer() {
    }

    private static Font loadFontResource(String path, int fallbackStyle) {
        try (InputStream in = ChartRenderer.class.getResourceAsStream(path)) {
            if (in != null) {
                Font f = Font.createFont(Font.TRUETYPE_FONT, in);
                try {
                    GraphicsEnvironment.getLocalGraphicsEnvironment().registerFont(f);
                } catch (Throwable t) {
                    log.debug("Регистрация шрифта {} в GraphicsEnvironment пропущена: {}", path, t.toString());
                }
                return f;
            }
        } catch (Throwable e) {
            log.warn("Шрифт {} недоступен: {}", path, e.toString());
        }
        return new Font(Font.SANS_SERIF, fallbackStyle, 12);
    }

    private static Font font(int style, float size) {
        if (baseRegular == null) {
            synchronized (ChartRenderer.class) {
                if (baseRegular == null) {
                    // Записываем baseBold ДО volatile baseRegular, чтобы первый параллельный поток не увидел baseBold == null
                    baseBold = loadFontResource("/fonts/DejaVuSans-Bold.ttf", Font.BOLD);
                    baseRegular = loadFontResource("/fonts/DejaVuSans.ttf", Font.PLAIN);
                }
            }
        }
        if ((style & Font.BOLD) != 0 && baseBold != null) {
            return baseBold.deriveFont(Font.PLAIN, size);
        }
        return baseRegular.deriveFont(style, size);
    }

    /** Все графики отчёта: латентность по операциям, выполнение плана по интенсивности, ошибки. */
    public static List<Img> charts(ResultData data) {
        return charts(data, null);
    }

    public static List<Img> charts(ResultData data, java.util.function.Predicate<String> titleFilter) {
        List<Img> out = new ArrayList<>();
        List<ResultData.StepRow> steps = data.steps().stream().filter(s -> !"NOT_RUN".equals(s.status()) && !s.ops().isEmpty()).toList();
        // график «по уровню нагрузки» из одной ступени - одна точка: при одной ступени строятся графики по времени
        if (steps.size() < 2) {
            return out;
        }
        ChartStyle cs = style();
        Color[] palette = colors();
        List<String> ops = steps.get(0).ops().stream().map(ResultData.OpRow::operation).toList();
        for (String op : ops) {
            String chartTitle = "Время ответа: " + op;
            if (titleFilter != null && !titleFilter.test(chartTitle)) {
                continue;
            }
            List<Double> x = new ArrayList<>();
            List<Double> y = new ArrayList<>();
            double sla = 0;
            int pn = 95;
            for (ResultData.StepRow s : steps) {
                ResultData.OpRow r = s.ops().stream().filter(o -> o.operation().equals(op)).findFirst().orElse(null);
                if (r == null) {
                    continue;
                }
                sla = r.slaMs();
                pn = r.slaPercentile();
                if (r.slaValue() != null) {
                    x.add(s.levelPct());
                    y.add(r.slaValue());
                }
            }
            if (x.isEmpty()) {
                continue;
            }
            List<SeriesSpec> specs = new ArrayList<>();
            addLineSpec(specs, "p" + pn, x, y, palette[0].getRGB() & 0xFFFFFF, true);
            addLineSpec(specs, sla > 0 ? "SLA (" + num(sla) + " мс)" : "SLA",
                    List.of(min(x), max(x)), List.of(sla, sla), red().getRGB() & 0xFFFFFF, false);
            if (!specs.isEmpty()) {
                out.add(renderSpec(new PanelSpec(chartTitle, "Уровень нагрузки, %", "мс", specs, null, cs, false)));
            }
        }
        List<SeriesSpec> rateSpecs = new ArrayList<>();
        List<SeriesSpec> errSpecs = new ArrayList<>();
        int i = 0;
        for (String op : ops) {
            List<Double> x1 = new ArrayList<>();
            List<Double> y1 = new ArrayList<>();
            List<Double> x2 = new ArrayList<>();
            List<Double> y2 = new ArrayList<>();
            for (ResultData.StepRow s : steps) {
                ResultData.OpRow r = s.ops().stream().filter(o -> o.operation().equals(op)).findFirst().orElse(null);
                if (r == null) {
                    continue;
                }
                if (r.actualRate() != null && r.targetRate() > 0) {
                    x1.add(s.levelPct());
                    y1.add(r.actualRate() / r.targetRate() * 100.0);
                }
                if (r.errorPct() != null) {
                    x2.add(s.levelPct());
                    y2.add(r.errorPct());
                }
            }
            int col = palette[i++ % palette.length].getRGB() & 0xFFFFFF;
            if (!x1.isEmpty()) {
                addLineSpec(rateSpecs, op, x1, y1, col, true);
            }
            if (!x2.isEmpty()) {
                addLineSpec(errSpecs, op, x2, y2, col, true);
            }
        }
        if (!rateSpecs.isEmpty() && (titleFilter == null || titleFilter.test("Выполнение плана по интенсивности"))) {
            out.add(renderSpec(new PanelSpec("Выполнение плана по интенсивности", "Уровень нагрузки, %", "% от цели", rateSpecs, null, cs, false)));
        }
        if (!errSpecs.isEmpty() && (titleFilter == null || titleFilter.test("Ошибки"))) {
            out.add(renderSpec(new PanelSpec("Ошибки", "Уровень нагрузки, %", "%", errSpecs, null, cs, false)));
        }
        return out;
    }

    /** Графики по времени: от начала теста, минуты по оси X; интенсивность (факт и план), время ответа с порогом SLA, ошибки. */
    public static List<Img> timeCharts(List<RunSeriesService.OpSeries> series) {
        return timeCharts(series, false, null);
    }

    /** Графики по времени: при skipWarmup=true участки до конца прогрева обрезаются и линия «Прогрев до ...» не рисуется. */
    public static List<Img> timeCharts(List<RunSeriesService.OpSeries> series, boolean skipWarmup) {
        return timeCharts(series, skipWarmup, null);
    }

    public static List<Img> timeCharts(List<RunSeriesService.OpSeries> series, boolean skipWarmup,
                                       java.util.function.Predicate<String> titleFilter) {
        List<Img> out = new ArrayList<>();
        if (series == null || series.isEmpty()) {
            return out;
        }
        List<RunSeriesService.OpSeries> rawOps = series.stream().filter(s -> s != null && s.hasData()).toList();
        if (rawOps.isEmpty()) {
            return out;
        }
        List<RunSeriesService.OpSeries> ops = skipWarmup ? trimWarmup(rawOps) : rawOps;
        ChartStyle cs = style();
        TimeBase tb = TIME.get();
        String xTitle = timeTitle();
        Color[] palette = colors();

        double warm = ops.get(0).warmupMin();
        if (titleFilter == null || titleFilter.test("Интенсивность: факт и план")) {
            List<SeriesSpec> rateSpecs = new ArrayList<>();
            int i = 0;
            for (RunSeriesService.OpSeries s : ops) {
                int col = palette[i++ % palette.length].getRGB() & 0xFFFFFF;
                if (!s.actual().isEmpty()) {
                    addTimeSpec(rateSpecs, s.op() + " факт", s.actual(), col, false, tb, cs.stats());
                }
                if (!s.plan().isEmpty()) {
                    addTimeSpec(rateSpecs, s.op() + " план", s.plan(), col, true, tb, cs.stats());
                }
            }
            if (!rateSpecs.isEmpty()) {
                addWarmupSpec(rateSpecs, warm, tb);
                out.add(renderSpec(new PanelSpec("Интенсивность: факт и план", xTitle, "оп/с", rateSpecs, tb, cs, false)));
            }
        }
        for (RunSeriesService.OpSeries s : ops) {
            if (s.pct().isEmpty()) {
                continue;
            }
            String chartTitle = "Время ответа: " + s.op();
            if (titleFilter != null && !titleFilter.test(chartTitle)) {
                continue;
            }
            List<SeriesSpec> pctSpecs = new ArrayList<>();
            addTimeSpec(pctSpecs, "p" + s.pctN(), s.pct(), palette[0].getRGB() & 0xFFFFFF, false, tb, cs.stats());
            if (pctSpecs.isEmpty()) {
                continue;
            }
            double first = s.pct().get(0).min();
            double last = s.pct().get(s.pct().size() - 1).min();
            if (Math.abs(last - first) < 1e-6) {
                last = first + 1.0 / 60.0;
            }
            if (Double.isFinite(s.slaMs())) {
                addTimeSpec(pctSpecs, s.slaMs() > 0 ? "SLA (" + num(s.slaMs()) + " мс)" : "SLA",
                        List.of(new RunSeriesService.Pt(first, s.slaMs()), new RunSeriesService.Pt(last, s.slaMs())),
                        red().getRGB() & 0xFFFFFF, true, tb, cs.stats());
            }
            addWarmupSpec(pctSpecs, warm, tb);
            out.add(renderSpec(new PanelSpec(chartTitle, xTitle, "мс", pctSpecs, tb, cs, false)));
        }
        if (titleFilter == null || titleFilter.test("Ошибки")) {
            List<SeriesSpec> errSpecs = new ArrayList<>();
            int i = 0;
            for (RunSeriesService.OpSeries s : ops) {
                int col = palette[i++ % palette.length].getRGB() & 0xFFFFFF;
                if (s.err().isEmpty()) {
                    continue;
                }
                int before = errSpecs.size();
                addTimeSpec(errSpecs, s.op(), s.err(), col, false, tb, cs.stats());
                if (errSpecs.size() == before) {
                    continue;
                }
                double first = s.err().get(0).min();
                double last = s.err().get(s.err().size() - 1).min();
                if (Math.abs(last - first) < 1e-6) {
                    last = first + 1.0 / 60.0;
                }
                if (Double.isFinite(s.maxErrPct())) {
                    addTimeSpec(errSpecs, s.op() + " порог (" + num(s.maxErrPct()) + "%)",
                            List.of(new RunSeriesService.Pt(first, s.maxErrPct()), new RunSeriesService.Pt(last, s.maxErrPct())),
                            col, true, tb, cs.stats());
                }
            }
            if (!errSpecs.isEmpty()) {
                addWarmupSpec(errSpecs, warm, tb);
                out.add(renderSpec(new PanelSpec("Ошибки", xTitle, "%", errSpecs, tb, cs, false)));
            }
        }
        return out;
    }

    /** Обрезает период прогрева (min < warmupMin) у временных рядов; если после прогрева точек нет, оставляет исходные ряды. */
    static List<RunSeriesService.OpSeries> trimWarmup(List<RunSeriesService.OpSeries> ops) {
        List<RunSeriesService.OpSeries> out = new ArrayList<>(ops.size());
        for (RunSeriesService.OpSeries s : ops) {
            double w = s.warmupMin();
            if (w <= 0) {
                out.add(s);
                continue;
            }
            List<RunSeriesService.Pt> actual = trimPoints(s.actual(), w, false);
            List<RunSeriesService.Pt> pct = trimPoints(s.pct(), w, false);
            List<RunSeriesService.Pt> err = trimPoints(s.err(), w, false);
            boolean anyAfter = !actual.isEmpty() || !pct.isEmpty() || !err.isEmpty();
            if (!anyAfter) {
                // тест завершился до конца прогрева — не прячем график целиком
                out.add(s);
                continue;
            }
            List<RunSeriesService.Pt> plan = trimPoints(s.plan(), w, true);
            out.add(new RunSeriesService.OpSeries(s.op(), s.pctN(), s.slaMs(), s.maxErrPct(),
                    actual.isEmpty() ? s.actual() : actual,
                    plan.isEmpty() ? s.plan() : plan,
                    pct.isEmpty() ? s.pct() : pct,
                    err.isEmpty() ? s.err() : err,
                    0));
        }
        return out;
    }

    static List<RunSeriesService.Pt> trimPoints(List<RunSeriesService.Pt> pts, double warmupMin, boolean interpolate) {
        if (pts == null || pts.isEmpty() || warmupMin <= 0) {
            return pts == null ? List.of() : pts;
        }
        double eps = 1e-6;
        List<RunSeriesService.Pt> out = new ArrayList<>();
        if (interpolate) {
            for (int i = 0; i < pts.size(); i++) {
                RunSeriesService.Pt cur = pts.get(i);
                if (cur.min() >= warmupMin - eps) {
                    if (out.isEmpty() && cur.min() > warmupMin + eps && i > 0) {
                        RunSeriesService.Pt prev = pts.get(i - 1);
                        double span = cur.min() - prev.min();
                        if (span > eps) {
                            double frac = (warmupMin - prev.min()) / span;
                            out.add(new RunSeriesService.Pt(warmupMin, prev.v() + frac * (cur.v() - prev.v())));
                        }
                    }
                    out.add(cur);
                }
            }
            return out;
        }
        for (RunSeriesService.Pt p : pts) {
            if (p.min() >= warmupMin - eps) {
                out.add(p);
            }
        }
        return out;
    }

    private static void addTimeSpec(List<SeriesSpec> out, String name, List<RunSeriesService.Pt> pts,
                                    int rgb, boolean dashed, TimeBase tb, boolean showStats) {
        if (pts == null || pts.isEmpty()) {
            return;
        }
        List<RunSeriesService.Pt> clean = pts.stream()
                .filter(p -> p != null && Double.isFinite(p.min()) && Double.isFinite(p.v()))
                .toList();
        if (clean.isEmpty()) {
            return;
        }
        double[] xs = new double[clean.size()];
        double[] ys = new double[clean.size()];
        for (int i = 0; i < clean.size(); i++) {
            RunSeriesService.Pt p = clean.get(i);
            xs[i] = tb != null ? (tb.originMs() + Math.round(p.min() * 60_000)) : p.min();
            ys[i] = p.v();
        }
        String safeName = name == null || name.isBlank() ? "серия" : name;
        double[] st = dashed ? null : rawStatsOf(clean);
        out.add(new SeriesSpec(safeName, xs, ys, rgb, dashed, clean.size() == 1, st, showStats));
    }

    /** Граница прогрева: вертикальная пунктирная линия от минимума до максимума графика; всё левее - прогрев, он не оценивается. */
    private static void addWarmupSpec(List<SeriesSpec> specs, double warmupMin, TimeBase tb) {
        if (warmupMin <= 0 || specs.isEmpty()) {
            return;
        }
        double min = 0;
        double max = 0;
        for (SeriesSpec s : specs) {
            for (double v : s.y()) {
                if (Double.isFinite(v)) {
                    min = Math.min(min, v);
                    max = Math.max(max, v);
                }
            }
        }
        double yLow = min < 0 ? min * 1.05 : 0;
        double yHigh = max > 0 ? max * 1.05 : (min < 0 ? 0 : 1);
        if (Math.abs(yHigh - yLow) < 1e-9) {
            yHigh = yLow + 1;
        }
        addTimeSpec(specs, String.format(java.util.Locale.ROOT, "Прогрев до %.1f мин", warmupMin),
                List.of(new RunSeriesService.Pt(warmupMin, yLow), new RunSeriesService.Pt(warmupMin, yHigh)),
                warmupColor().getRGB() & 0xFFFFFF, true, tb, false);
    }

    private static void addLineSpec(List<SeriesSpec> out, String name, List<Double> x, List<Double> y, int rgb, boolean markers) {
        if (x == null || y == null || x.isEmpty() || y.isEmpty()) {
            return;
        }
        int len = Math.min(x.size(), y.size());
        List<Double> cx = new ArrayList<>(len);
        List<Double> cy = new ArrayList<>(len);
        for (int i = 0; i < len; i++) {
            Double xv = x.get(i);
            Double yv = y.get(i);
            if (xv != null && yv != null && Double.isFinite(xv) && Double.isFinite(yv)) {
                cx.add(xv);
                cy.add(yv);
            }
        }
        if (cx.isEmpty()) {
            return;
        }
        double[] xs = cx.stream().mapToDouble(Double::doubleValue).toArray();
        double[] ys = cy.stream().mapToDouble(Double::doubleValue).toArray();
        String safeName = name == null || name.isBlank() ? "серия" : name;
        boolean dashed = !markers && safeName.startsWith("SLA");
        out.add(new SeriesSpec(safeName, xs, ys, rgb, dashed, markers || xs.length == 1, null, false));
    }

    private static Img renderSpec(PanelSpec spec) {
        String title = spec.title();
        if (!awtFontsBroken && !forcePureJavaForTest) {
            try {
                byte[] png = renderSpecWithXChart(spec);
                int[] dims = pngDimensions(png);
                return new Img(title, png, dims != null ? dims[0] : 0, dims != null ? dims[1] : 0);
            } catch (Throwable t) {
                if (!awtFontsBroken) {
                    awtFontsBroken = true;
                    log.warn("AWT/Fontconfig недоступен ({}), графики рисуются встроенным PureJavaChartRenderer",
                            ru.k6lab.server.api.ErrorRef.rootCause(t));
                }
            }
        }
        try {
            byte[] png = PureJavaChartRenderer.render(spec);
            int[] dims = pngDimensions(png);
            return new Img(title, png, dims != null ? dims[0] : 0, dims != null ? dims[1] : 0);
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
    }

    private static byte[] renderSpecWithXChart(PanelSpec spec) throws IOException {
        XYChart c = chart(spec.title(), spec.yTitle(), spec.xTitle());
        if (spec.formatLargeY()) {
            c.getStyler().setYAxisDecimalPattern("#,###");
        }
        TimeBase tb = spec.timeBase();
        if (tb != null) {
            c.getStyler().setDatePattern(datePattern(tb));
        }
        for (SeriesSpec s : spec.series()) {
            String key = uniqueSeriesKey(c, s.label());
            List<Double> yList = new ArrayList<>(s.y().length);
            for (double v : s.y()) {
                yList.add(v);
            }
            XYSeries xs;
            if (tb != null) {
                List<java.util.Date> dList = new ArrayList<>(s.x().length);
                for (double v : s.x()) {
                    dList.add(new java.util.Date(Math.round(v)));
                }
                xs = c.addSeries(key, dList, yList);
            } else {
                List<Double> xList = new ArrayList<>(s.x().length);
                for (double v : s.x()) {
                    xList.add(v);
                }
                xs = c.addSeries(key, xList, yList);
            }
            Color col = new Color(s.rgb());
            xs.setLineColor(col);
            xs.setMarkerColor(col);
            xs.setMarker(s.markers() || s.x().length == 1 ? SeriesMarkers.CIRCLE : SeriesMarkers.NONE);
            xs.setLineStyle(s.dashed() ? DASH_STROKE : DATA_STROKE);
            if (c instanceof SizedChart sc) {
                sc.recordLegend(xs, s.label(), s.rawStats(), s.showStats(), s.dashed());
            }
        }
        ChartStyle cs = spec.style();
        c.getStyler().setLegendVisible(false);
        applyPlotPolish(c);
        List<LegendRow> allRows = collectLegendRows(c);
        int totalSeries = allRows.size();
        List<LegendRow> rows = cs.legend() == ChartStyle.Legend.NONE ? List.of() : sortAndCapLegendRows(allRows, cs);
        return renderPanel(spec.title(), c, rows, totalSeries, cs);
    }

    private static String uniqueSeriesKey(XYChart c, String name) {
        String key = name;
        int n = 2;
        while (c.getSeriesMap().containsKey(key)) {
            key = name + " #" + n++;
        }
        return key;
    }

    private static final java.awt.BasicStroke DATA_STROKE = new java.awt.BasicStroke(
            2.2f, java.awt.BasicStroke.CAP_ROUND, java.awt.BasicStroke.JOIN_ROUND);
    private static final java.awt.BasicStroke DASH_STROKE = new java.awt.BasicStroke(
            1.5f, java.awt.BasicStroke.CAP_BUTT, java.awt.BasicStroke.JOIN_MITER, 10f, new float[]{5f, 4f}, 0f);

    private static XYChart chart(String title, String yTitle, String xTitle) {
        ChartStyle cs = style();
        XYChart c = new SizedChart(cs.width(), cs.height(), yTitle);
        c.setTitle(title == null ? "" : title);
        c.setXAxisTitle(xTitle == null ? "" : xTitle);
        c.setYAxisTitle(yTitle == null ? "" : yTitle);
        var st = c.getStyler();
        // заголовок панели и табличную легенду рисуем сами в Graphics2D (как в Grafana)
        st.setLegendVisible(false);
        st.setChartTitleVisible(false);
        st.setChartTitleFont(font(Font.BOLD, 12f));
        st.setLegendFont(font(Font.PLAIN, 10f));
        st.setAnnotationTextFont(font(Font.PLAIN, 10f));
        st.setAxisTitleFont(font(Font.PLAIN, 10.5f));
        st.setAxisTickLabelsFont(font(Font.PLAIN, 10f));
        st.setXAxisTickMarkSpacingHint(155);
        st.setYAxisTickMarkSpacingHint(48);
        st.setYAxisMin(0.0);
        st.setPlotGridLinesVisible(true);
        st.setPlotGridVerticalLinesVisible(true);
        st.setPlotGridLinesColor(grid());
        st.setPlotGridLinesStroke(new java.awt.BasicStroke(1f));
        st.setChartBackgroundColor(bg());
        st.setPlotBackgroundColor(plotBg());
        st.setPlotBorderVisible(true);
        st.setPlotBorderColor(grid());
        st.setChartTitleBoxVisible(false);
        st.setChartFontColor(mutedText());
        st.setAxisTickLabelsColor(mutedText());
        st.setAxisTickMarksColor(grid());
        st.setAxisTickMarksStroke(new java.awt.BasicStroke(1f));
        st.setLegendBackgroundColor(bg());
        st.setLegendBorderColor(bg());
        st.setChartPadding(10);
        st.setPlotContentSize(0.98);
        return c;
    }

    /** Параметры панели в стиле Grafana и предел авто-ширины графика. */
    private static final int OUTER_PAD = 4, HEADER_H = 36, TABLE_HEAD_H = 25, TABLE_ROW_H = 23, TABLE_FOOT_H = 21;
    private static final int TABLE_PAD = 12, MAX_AUTO_WIDTH = 3200;
    private static final int SIDE_LEGEND_MAX = 540, SIDE_LEGEND_AUTO_MAX = 1600;

    /**
     * Финальная полировка плота перед рендером:
     * - лёгкий верхний запас по оси Y (+8%), чтобы пики и SLA не прилипали к верхней границе;
     * - мягкая полупрозрачная заливка под линией (Grafana area tint), когда серий данных 1–2.
     */
    private static void applyPlotPolish(XYChart c) {
        double maxY = 0;
        double minY = 0;
        int dataSeriesCount = 0;
        if (c instanceof SizedChart sc) {
            for (LegendRow r : sc.legendRows) {
                if (!r.dashed()) {
                    dataSeriesCount++;
                }
            }
        }
        for (XYSeries s : c.getSeriesMap().values()) {
            for (double v : s.getYData()) {
                if (Double.isFinite(v)) {
                    maxY = Math.max(maxY, v);
                    minY = Math.min(minY, v);
                }
            }
        }
        if (minY < 0) {
            c.getStyler().setYAxisMin(null);
        }
        if (maxY > 0) {
            c.getStyler().setYAxisMax(maxY * 1.08);
        } else if (minY >= 0) {
            c.getStyler().setYAxisMax(1.0);
        }
        if (maxY >= 1000) {
            c.getStyler().setYAxisDecimalPattern("#,###");
        }
        // мягкая заливка под кривой (как в Grafana) для одиночных/парных рядов при неотрицательных значениях
        if (c instanceof SizedChart sc && dataSeriesCount >= 1 && dataSeriesCount <= 2 && minY >= 0) {
            int alpha = dark() ? 30 : 24;
            for (LegendRow r : sc.legendRows) {
                if (!r.dashed() && r.series().getYData().length >= 2) {
                    Color col = r.series().getLineColor();
                    if (col != null) {
                        r.series().setXYSeriesRenderStyle(XYSeries.XYSeriesRenderStyle.Area);
                        r.series().setFillColor(new Color(col.getRed(), col.getGreen(), col.getBlue(), alpha));
                    }
                }
            }
        }
    }

    private static List<LegendRow> collectLegendRows(XYChart c) {
        List<LegendRow> out = new ArrayList<>();
        if (c instanceof SizedChart sc && !sc.legendRows.isEmpty()) {
            for (LegendRow r : sc.legendRows) {
                if (r.series().isShowInLegend()) {
                    out.add(r);
                }
            }
            return out;
        }
        for (XYSeries s : c.getSeriesMap().values()) {
            if (s.isShowInLegend()) {
                double m = maxOf(s);
                out.add(new LegendRow(s, s.getName(), null, null, null, Double.NaN, Double.NaN, Double.isFinite(m) ? m : Double.NaN, false));
            }
        }
        return out;
    }

    /**
     * Сортировка и ограничение числа строк табличной легенды по настройке ChartStyle.
     * Опорные линии без статистики (SLA, прогрев, план) всегда остаются внизу в исходном порядке.
     */
    static List<LegendRow> sortAndCapLegendRows(List<LegendRow> rows, ChartStyle cs) {
        if (rows.isEmpty()) {
            return List.of();
        }
        List<LegendRow> ordered = new ArrayList<>(rows);
        if (cs.sortBy() != ChartStyle.SortBy.NONE) {
            boolean asc = cs.sortDir() == ChartStyle.SortDir.ASC;
            ordered.sort((a, b) -> {
                if (a.hasNumeric() != b.hasNumeric()) {
                    return a.hasNumeric() ? -1 : 1; // опорные линии всегда внизу
                }
                if (!a.hasNumeric()) {
                    return 0;
                }
                double va = a.sortValue(cs.sortBy());
                double vb = b.sortValue(cs.sortBy());
                return asc ? Double.compare(va, vb) : Double.compare(vb, va);
            });
            if (ordered.size() > cs.maxLegend()) {
                return new ArrayList<>(ordered.subList(0, cs.maxLegend()));
            }
            return ordered;
        }
        // без сортировки: если рядов больше лимита, в легенде остаются ряды с наибольшим максимумом (в исходном порядке)
        if (ordered.size() > cs.maxLegend()) {
            List<LegendRow> byMax = new ArrayList<>(ordered);
            byMax.sort((x, y) -> Double.compare(
                    y.hasNumeric() ? y.maxVal() : maxOf(y.series()),
                    x.hasNumeric() ? x.maxVal() : maxOf(x.series())));
            var keep = java.util.Collections.newSetFromMap(new java.util.IdentityHashMap<LegendRow, Boolean>());
            for (int i = 0; i < cs.maxLegend(); i++) {
                keep.add(byMax.get(i));
            }
            ordered.removeIf(r -> !keep.contains(r));
        }
        return ordered;
    }

    /** Вспомогательный метод для тестов: порядок имён серий в табличной легенде для заданного стиля. */
    static List<String> legendOrder(java.util.Map<String, List<RunSeriesService.Pt>> series, ChartStyle cs) {
        return with(cs, () -> {
            List<SeriesSpec> specs = new ArrayList<>();
            Color[] palette = colors();
            int i = 0;
            for (var e : series.entrySet()) {
                if (e.getValue() != null && !e.getValue().isEmpty()) {
                    addTimeSpec(specs, e.getKey(), e.getValue(), palette[i++ % palette.length].getRGB() & 0xFFFFFF, false, TIME.get(), cs.stats());
                }
            }
            PanelSpec panel = new PanelSpec("test", timeTitle(), "", specs, TIME.get(), cs, false);
            return sortAndCapLegendRows(panel.legendRows(), cs).stream().map(LegendRow::label).toList();
        });
    }

    private static String colHeader(String name, ChartStyle.SortBy col, ChartStyle cs) {
        if (cs.sortBy() == col) {
            return name + (cs.sortDir() == ChartStyle.SortDir.ASC ? " ↑" : " ↓");
        }
        return name;
    }

    /** Полная карточка графика в стиле Grafana: единая шапка с бейджами + область графика + табличная легенда. */
    private static byte[] renderPanel(String title, XYChart c, List<LegendRow> rows, int totalSeries, ChartStyle cs) throws IOException {
        boolean showLegend = cs.legend() != ChartStyle.Legend.NONE && !rows.isEmpty();
        boolean hasStats = showLegend && cs.stats() && rows.stream().anyMatch(LegendRow::hasStats);
        boolean truncated = showLegend && rows.size() < totalSeries;
        String hLast = colHeader("Last", ChartStyle.SortBy.LAST, cs);
        String hMean = colHeader("Mean", ChartStyle.SortBy.MEAN, cs);
        String hMax = colHeader("Max", ChartStyle.SortBy.MAX, cs);
        Font fTitle = font(Font.BOLD, 13.5f);
        Font fBadge = font(Font.PLAIN, 10f);
        Font fHead = font(Font.BOLD, 10.5f);
        Font fRow = font(Font.PLAIN, 11f);
        Font fFoot = font(Font.PLAIN, 10f);

        java.awt.image.BufferedImage probe = new java.awt.image.BufferedImage(1, 1, java.awt.image.BufferedImage.TYPE_INT_RGB);
        java.awt.Graphics2D gp = probe.createGraphics();
        gp.setRenderingHint(java.awt.RenderingHints.KEY_ANTIALIASING, java.awt.RenderingHints.VALUE_ANTIALIAS_ON);
        gp.setRenderingHint(java.awt.RenderingHints.KEY_TEXT_ANTIALIASING, java.awt.RenderingHints.VALUE_TEXT_ANTIALIAS_ON);
        gp.setRenderingHint(java.awt.RenderingHints.KEY_FRACTIONALMETRICS, java.awt.RenderingHints.VALUE_FRACTIONALMETRICS_ON);
        java.awt.FontMetrics fmTitle, fmBadge, fmHead, fmRow, fmFoot;
        int swatchW = 16, swatchGap = 9, cellPadX = 10, colGap = 18;
        int wLabelNat = 0, wLast = 0, wMean = 0, wMax = 0;
        try {
            fmTitle = gp.getFontMetrics(fTitle);
            fmBadge = gp.getFontMetrics(fBadge);
            fmHead = gp.getFontMetrics(fHead);
            fmRow = gp.getFontMetrics(fRow);
            fmFoot = gp.getFontMetrics(fFoot);
            wLabelNat = fmHead.stringWidth("Серия");
            if (hasStats) {
                wLast = Math.max(46, fmHead.stringWidth(hLast));
                wMean = Math.max(46, fmHead.stringWidth(hMean));
                wMax = Math.max(46, fmHead.stringWidth(hMax));
            }
            for (LegendRow r : rows) {
                wLabelNat = Math.max(wLabelNat, fmRow.stringWidth(r.label()));
                if (hasStats && r.hasStats()) {
                    wLast = Math.max(wLast, fmRow.stringWidth(r.last()));
                    wMean = Math.max(wMean, fmRow.stringWidth(r.mean()));
                    wMax = Math.max(wMax, fmRow.stringWidth(r.max()));
                }
            }
        } finally {
            gp.dispose();
        }

        int statsBlockW = hasStats ? (colGap + wLast + colGap + wMean + colGap + wMax) : 0;
        int naturalTableW = cellPadX + swatchW + swatchGap + wLabelNat + statsBlockW + cellPadX + 10;
        int tableH = showLegend ? ((hasStats ? TABLE_HEAD_H : 0) + rows.size() * TABLE_ROW_H + (truncated ? TABLE_FOOT_H : 0) + 2) : 0;

        int plotW = cs.width();
        int plotH = cs.height();
        int outW, outH, plotX, plotY, tblX = 0, tblY = 0, tblW = 0;
        int cardX = OUTER_PAD, cardY = OUTER_PAD;

        if (!showLegend) {
            // без легенды сохраняем точные габариты cs.width() x cs.height(), умещая шапку панели внутри
            outW = cs.width();
            outH = cs.height();
            plotW = Math.max(120, outW - 2 * OUTER_PAD - 2);
            plotH = Math.max(120, outH - 2 * OUTER_PAD - HEADER_H - 2);
            plotX = cardX + 1;
            plotY = cardY + HEADER_H + 1;
        } else if (cs.legend() == ChartStyle.Legend.BOTTOM) {
            int desiredOutW = cs.width();
            if (cs.autoWidth()) {
                int needW = naturalTableW + 2 * (TABLE_PAD + OUTER_PAD);
                if (needW > desiredOutW) {
                    desiredOutW = Math.min(MAX_AUTO_WIDTH, needW);
                }
            }
            outW = desiredOutW;
            plotW = outW - 2 * OUTER_PAD - 2;
            plotH = cs.height();
            outH = 2 * OUTER_PAD + HEADER_H + plotH + tableH + TABLE_PAD + 2;
            plotX = cardX + 1;
            plotY = cardY + HEADER_H + 1;
            tblX = cardX + TABLE_PAD;
            tblY = plotY + plotH + 2;
            tblW = outW - 2 * (OUTER_PAD + TABLE_PAD);
        } else {
            // LEFT или RIGHT: единая шапка на всю ширину карточки, ниже — график и таблица бок о бок
            int sideCap = cs.autoWidth()
                    ? Math.min(SIDE_LEGEND_AUTO_MAX, Math.max(SIDE_LEGEND_MAX, MAX_AUTO_WIDTH - cs.width() - 2 * OUTER_PAD))
                    : SIDE_LEGEND_MAX;
            tblW = Math.min(sideCap, Math.max(220, naturalTableW));
            int panelW = tblW + 2 * TABLE_PAD;
            outW = Math.min(MAX_AUTO_WIDTH, cs.width() + panelW + 2 * OUTER_PAD);
            int innerW = outW - 2 * OUTER_PAD - 2;
            plotW = Math.min(cs.width(), innerW - 180);
            panelW = innerW - plotW;
            tblW = Math.max(160, panelW - 2 * TABLE_PAD);
            int bodyH = Math.max(plotH, tableH + 2 * TABLE_PAD);
            outH = 2 * OUTER_PAD + HEADER_H + bodyH + 2;
            boolean left = cs.legend() == ChartStyle.Legend.LEFT;
            plotX = left ? (cardX + 1 + panelW) : (cardX + 1);
            plotY = cardY + HEADER_H + 1;
            tblX = left ? (cardX + TABLE_PAD) : (plotX + plotW + TABLE_PAD);
            tblY = cardY + HEADER_H + TABLE_PAD;
        }

        if (c instanceof SizedChart sc) {
            sc.resize(plotW, plotH);
        }

        java.awt.image.BufferedImage plot = BitmapEncoder.getBufferedImage(c);
        java.awt.image.BufferedImage out = new java.awt.image.BufferedImage(outW, outH, java.awt.image.BufferedImage.TYPE_INT_RGB);
        java.awt.Graphics2D g = out.createGraphics();
        try {
            g.setRenderingHint(java.awt.RenderingHints.KEY_ANTIALIASING, java.awt.RenderingHints.VALUE_ANTIALIAS_ON);
            g.setRenderingHint(java.awt.RenderingHints.KEY_TEXT_ANTIALIASING, java.awt.RenderingHints.VALUE_TEXT_ANTIALIAS_ON);
            g.setRenderingHint(java.awt.RenderingHints.KEY_FRACTIONALMETRICS, java.awt.RenderingHints.VALUE_FRACTIONALMETRICS_ON);

            // внешний фон темы (в т.ч. углы (1,1) и (2,2))
            g.setColor(bg());
            g.fillRect(0, 0, outW, outH);

            int cardW = outW - 2 * OUTER_PAD;
            int cardH = outH - 2 * OUTER_PAD;
            Color cardBorder = dark() ? new Color(0x2D333D) : new Color(0xD8DFE9);

            // тело карточки и график
            g.drawImage(plot, plotX, plotY, null);

            // единая шапка панели Grafana
            String unitBadge = (c instanceof SizedChart sc) ? sc.unitBadge : "";
            drawPanelHeader(g, title == null ? "" : title, unitBadge, rows.size(), totalSeries, cs,
                    cardX, cardY, cardW, HEADER_H, fTitle, fBadge, fmTitle, fmBadge, cardBorder);

            // табличная легенда
            if (showLegend) {
                drawLegendTable(g, rows, totalSeries, cs, hasStats, hLast, hMean, hMax, tblX, tblY, tblW, tableH,
                        fHead, fRow, fFoot, fmHead, fmRow, fmFoot, swatchW, swatchGap, cellPadX, colGap, wLast, wMean, wMax);
            }

            // внешняя рамка всей карточки графика
            g.setColor(cardBorder);
            g.setStroke(new java.awt.BasicStroke(1f));
            g.drawRoundRect(cardX, cardY, cardW - 1, cardH - 1, 8, 8);
        } finally {
            g.dispose();
        }
        java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
        javax.imageio.ImageIO.write(out, "png", bos);
        return bos.toByteArray();
    }

    private static void drawPanelHeader(java.awt.Graphics2D g, String title, String unitBadge, int shown, int total, ChartStyle cs,
                                        int x, int y, int w, int h,
                                        Font fTitle, Font fBadge, java.awt.FontMetrics fmTitle, java.awt.FontMetrics fmBadge,
                                        Color borderCol) {
        Color headBg = dark() ? new Color(0x1E232A) : new Color(0xF5F7FB);
        Color badgeBg = dark() ? new Color(0x282F3A) : new Color(0xE8EEF7);
        Color badgeTxt = dark() ? new Color(0xB8C2D4) : new Color(0x3B4960);

        // фон шапки со скруглением сверху
        g.setColor(headBg);
        g.fillRoundRect(x + 1, y + 1, w - 2, h + 4, 8, 8);
        g.fillRect(x + 1, y + h - 4, w - 2, 5);

        // правые компактные бейджи (единицы, число серий / лимит, активная сортировка)
        List<String> badges = new ArrayList<>();
        if (unitBadge != null && !unitBadge.isBlank()) {
            badges.add(unitBadge);
        }
        if (cs.legend() != ChartStyle.Legend.NONE && total > 0) {
            if (shown < total) {
                badges.add("Топ " + shown + " из " + total);
            } else if (total > 1) {
                badges.add(pluralSeries(total));
            }
        }
        if (cs.sortBy() != ChartStyle.SortBy.NONE) {
            String sortLbl = switch (cs.sortBy()) {
                case MAX -> "Max";
                case MEAN -> "Mean";
                case LAST -> "Last";
                case NONE -> "";
            };
            badges.add(sortLbl + (cs.sortDir() == ChartStyle.SortDir.ASC ? " ↑" : " ↓"));
        }

        int rightCursor = x + w - 12;
        int badgeH = 20;
        int badgeY = y + (h - badgeH) / 2;
        int badgeBaseY = badgeY + (badgeH + fmBadge.getAscent() - fmBadge.getDescent()) / 2;
        g.setFont(fBadge);
        for (int i = badges.size() - 1; i >= 0; i--) {
            String b = badges.get(i);
            int bw = fmBadge.stringWidth(b) + 14;
            int bx = rightCursor - bw;
            if (bx < x + 140) {
                break;
            }
            boolean isSort = (i == badges.size() - 1) && cs.sortBy() != ChartStyle.SortBy.NONE;
            g.setColor(isSort ? (dark() ? new Color(0x1E3352) : new Color(0xDBEAFE)) : badgeBg);
            g.fillRoundRect(bx, badgeY, bw, badgeH, 10, 10);
            g.setColor(isSort ? accentColor() : badgeTxt);
            g.drawString(b, bx + 7, badgeBaseY);
            rightCursor = bx - 6;
        }

        // заголовок слева
        g.setFont(fTitle);
        g.setColor(dark() ? new Color(0xEEF2F7) : new Color(0x0F172A));
        int titleX = x + 14;
        int titleMaxW = Math.max(60, rightCursor - titleX - 8);
        int titleBaseY = y + (h + fmTitle.getAscent() - fmTitle.getDescent()) / 2;
        g.drawString(fitText(title, fmTitle, titleMaxW), titleX, titleBaseY);

        // разделитель под шапкой
        g.setColor(borderCol);
        g.drawLine(x + 1, y + h, x + w - 2, y + h);
    }

    private static void drawLegendTable(java.awt.Graphics2D g, List<LegendRow> rows, int totalSeries, ChartStyle cs, boolean hasStats,
                                        String hLast, String hMean, String hMax,
                                        int x, int y, int w, int h,
                                        Font fHead, Font fRow, Font fFoot,
                                        java.awt.FontMetrics fmHead, java.awt.FontMetrics fmRow, java.awt.FontMetrics fmFoot,
                                        int swatchW, int swatchGap, int cellPadX, int colGap,
                                        int wLast, int wMean, int wMax) {
        Color borderCol = dark() ? new Color(0x2D333D) : new Color(0xDCE2EC);
        Color headBg = dark() ? new Color(0x20252E) : new Color(0xF1F5F9);
        Color zebraBg = dark() ? new Color(0x1B1F26) : new Color(0xF8FAFC);
        Color rowLine = dark() ? new Color(0x252B34) : new Color(0xE9EEF5);
        Color headTxt = dark() ? new Color(0x94A0B5) : new Color(0x475569);
        Color numTxt = dark() ? new Color(0xE8ECF4) : new Color(0x0F172A);
        Color dashTxt = dark() ? new Color(0x5B6474) : new Color(0x94A3B8);

        // фон таблицы
        g.setColor(plotBg());
        g.fillRoundRect(x, y, w, h, 6, 6);

        int rightMax = x + w - cellPadX;
        int rightMean = rightMax - wMax - colGap;
        int rightLast = rightMean - wMean - colGap;
        int labelX = x + cellPadX + swatchW + swatchGap;
        int labelMaxW = hasStats ? Math.max(40, (rightLast - wLast - colGap) - labelX)
                : Math.max(40, (x + w - cellPadX) - labelX);

        int curY = y + 1;
        if (hasStats) {
            g.setColor(headBg);
            g.fillRect(x + 1, curY, w - 2, TABLE_HEAD_H);
            g.setFont(fHead);
            int baseY = curY + (TABLE_HEAD_H + fmHead.getAscent() - fmHead.getDescent()) / 2;
            g.setColor(headTxt);
            g.drawString("Серия", labelX, baseY);
            g.setColor(cs.sortBy() == ChartStyle.SortBy.LAST ? accentColor() : headTxt);
            drawRight(g, fmHead, hLast, rightLast, baseY);
            g.setColor(cs.sortBy() == ChartStyle.SortBy.MEAN ? accentColor() : headTxt);
            drawRight(g, fmHead, hMean, rightMean, baseY);
            g.setColor(cs.sortBy() == ChartStyle.SortBy.MAX ? accentColor() : headTxt);
            drawRight(g, fmHead, hMax, rightMax, baseY);
            curY += TABLE_HEAD_H;
            g.setColor(borderCol);
            g.drawLine(x + 1, curY, x + w - 2, curY);
        }

        for (int i = 0; i < rows.size(); i++) {
            LegendRow r = rows.get(i);
            if (i % 2 == 1) {
                g.setColor(zebraBg);
                g.fillRect(x + 1, curY + 1, w - 2, TABLE_ROW_H - 1);
            }
            int midY = curY + TABLE_ROW_H / 2;
            int baseY = curY + (TABLE_ROW_H + fmRow.getAscent() - fmRow.getDescent()) / 2;

            // образец серии: аккуратная скруглённая капсула для данных, чёткий пунктир для опорных линий
            Color sCol = r.series().getLineColor() == null ? text() : r.series().getLineColor();
            g.setColor(sCol);
            if (r.dashed()) {
                java.awt.Stroke prevStroke = g.getStroke();
                g.setStroke(new java.awt.BasicStroke(2f, java.awt.BasicStroke.CAP_BUTT, java.awt.BasicStroke.JOIN_MITER, 10f, new float[]{4f, 3f}, 0f));
                g.drawLine(x + cellPadX, midY, x + cellPadX + swatchW, midY);
                g.setStroke(prevStroke);
            } else {
                g.fillRoundRect(x + cellPadX, midY - 2, swatchW, 4, 4, 4);
            }

            // имя серии (опорные линии чуть мягче по контрасту)
            g.setFont(fRow);
            g.setColor(r.dashed() ? mutedText() : text());
            g.drawString(fitText(r.label(), fmRow, labelMaxW), labelX, baseY);

            // числовые колонки Last / Mean / Max
            if (hasStats) {
                if (r.hasStats()) {
                    g.setColor(cs.sortBy() == ChartStyle.SortBy.LAST ? numTxt : text());
                    drawRight(g, fmRow, r.last(), rightLast, baseY);
                    g.setColor(cs.sortBy() == ChartStyle.SortBy.MEAN ? numTxt : text());
                    drawRight(g, fmRow, r.mean(), rightMean, baseY);
                    g.setColor(cs.sortBy() == ChartStyle.SortBy.MAX ? numTxt : text());
                    drawRight(g, fmRow, r.max(), rightMax, baseY);
                } else {
                    g.setColor(dashTxt);
                    drawRight(g, fmRow, "—", rightLast, baseY);
                    drawRight(g, fmRow, "—", rightMean, baseY);
                    drawRight(g, fmRow, "—", rightMax, baseY);
                }
            }

            curY += TABLE_ROW_H;
            if (i < rows.size() - 1 || rows.size() < totalSeries) {
                g.setColor(rowLine);
                g.drawLine(x + 1, curY, x + w - 2, curY);
            }
        }

        // подвал, если часть серий скрыта лимитом maxLegend
        if (rows.size() < totalSeries) {
            g.setColor(headBg);
            g.fillRect(x + 1, curY + 1, w - 2, TABLE_FOOT_H - 1);
            g.setFont(fFoot);
            g.setColor(mutedText());
            int footBaseY = curY + (TABLE_FOOT_H + fmFoot.getAscent() - fmFoot.getDescent()) / 2;
            String note = "Показано " + rows.size() + " из " + totalSeries + " серий (лимит легенды)";
            g.drawString(fitText(note, fmFoot, Math.max(60, w - 2 * cellPadX)), x + cellPadX, footBaseY);
        }

        g.setColor(borderCol);
        g.setStroke(new java.awt.BasicStroke(1f));
        g.drawRoundRect(x, y, w - 1, h - 1, 6, 6);
    }

    private static String pluralSeries(int n) {
        int m100 = Math.abs(n) % 100;
        int m10 = m100 % 10;
        if (m100 >= 11 && m100 <= 14) {
            return n + " серий";
        }
        return switch (m10) {
            case 1 -> n + " серия";
            case 2, 3, 4 -> n + " серии";
            default -> n + " серий";
        };
    }

    private static void drawRight(java.awt.Graphics2D g, java.awt.FontMetrics fm, String s, int rightX, int baseY) {
        g.drawString(s, rightX - fm.stringWidth(s), baseY);
    }

    private static String fitText(String s, java.awt.FontMetrics fm, int maxW) {
        if (s == null || s.isEmpty()) {
            return "";
        }
        if (fm.stringWidth(s) <= maxW) {
            return s;
        }
        int cpCount = s.codePointCount(0, s.length());
        if (cpCount <= 1) {
            return s + "…";
        }
        int[] endOffsets = new int[cpCount];
        int idx = 0;
        for (int k = 0; k < cpCount; k++) {
            idx = s.offsetByCodePoints(idx, 1);
            endOffsets[k] = idx;
        }
        int lo = 1;
        int hi = cpCount - 1;
        int best = 1;
        while (lo <= hi) {
            int mid = (lo + hi) >>> 1;
            String cand = s.substring(0, endOffsets[mid - 1]) + "…";
            if (fm.stringWidth(cand) <= maxW) {
                best = mid;
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        return s.substring(0, endOffsets[best - 1]) + "…";
    }

    private static double maxOf(XYSeries s) {
        if (s == null) {
            return Double.NEGATIVE_INFINITY;
        }
        double m = Double.NEGATIVE_INFINITY;
        for (double v : s.getYData()) {
            if (Double.isFinite(v)) {
                m = Math.max(m, v);
            }
        }
        return m;
    }

    private static double min(List<Double> v) {
        return v.stream().mapToDouble(Double::doubleValue).min().orElse(0);
    }

    private static double max(List<Double> v) {
        return v.stream().mapToDouble(Double::doubleValue).max().orElse(0);
    }
}
