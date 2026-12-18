package ru.k6lab.server.result;

import com.openhtmltopdf.pdfboxout.PdfRendererBuilder;
import jakarta.annotation.PreDestroy;
import org.jsoup.Jsoup;
import org.jsoup.helper.W3CDom;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;
import org.thymeleaf.context.Context;
import org.thymeleaf.spring6.SpringTemplateEngine;
import ru.k6lab.core.analysis.StepAnalysis;
import ru.k6lab.server.run.Run;
import ru.k6lab.server.run.RunService;
import ru.k6lab.server.run.RunSnapshot;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Predicate;

/** HTML (самодостаточный) и PDF отчёт из одного Thymeleaf-шаблона reports/report. */
@Service
public class ReportService {

    private static final Logger log = LoggerFactory.getLogger(ReportService.class);
    private static final int CHART_RENDER_THREADS = 6;
    private static final int MAX_TERMINAL_CHART_CACHE = 16;
    private static final java.time.Duration TERMINAL_CACHE_SETTLE = java.time.Duration.ofMinutes(2);

    private record RawChart(String category, ChartRenderer.Img img) {
    }

    private record ChartCacheKey(long runId, long fromOffset, long toOffset, boolean effAbs,
                                 ChartStyle.SortBy effSort, ChartStyle.SortDir effDir, boolean effSkip,
                                 String styleSig, String templatesSig, Instant computedAt, String settingsSig) {
    }

    private final SpringTemplateEngine engine;
    private final RunService runService;
    private final StepResultService results;
    private final RunSeriesService seriesService;
    private final CustomChartService customCharts;
    private final ChartStyleService chartStyle;
    private final ExecutorService chartPool;
    private final java.util.concurrent.Semaphore pdfSemaphore = new java.util.concurrent.Semaphore(2);
    private ru.k6lab.server.settings.SettingsService settingsService;
    private ru.k6lab.server.metrics.MetricNamesService metricNamesService;
    private final Map<ChartCacheKey, List<RawChart>> terminalChartCache = Collections.synchronizedMap(
            new LinkedHashMap<>(24, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<ChartCacheKey, List<RawChart>> eldest) {
                    return size() > MAX_TERMINAL_CHART_CACHE;
                }
            });

    public ReportService(SpringTemplateEngine engine, RunService runService, StepResultService results, RunSeriesService seriesService,
                         CustomChartService customCharts, ChartStyleService chartStyle) {
        this.chartStyle = chartStyle;
        this.engine = engine;
        this.runService = runService;
        this.results = results;
        this.seriesService = seriesService;
        this.customCharts = customCharts;
        AtomicInteger threadNo = new AtomicInteger(1);
        this.chartPool = Executors.newFixedThreadPool(CHART_RENDER_THREADS, r -> {
            Thread t = new Thread(r, "report-charts-" + threadNo.getAndIncrement());
            t.setDaemon(true);
            return t;
        });
    }

    @org.springframework.beans.factory.annotation.Autowired(required = false)
    void setReportSettingsDeps(ru.k6lab.server.settings.SettingsService settingsService,
                               ru.k6lab.server.metrics.MetricNamesService metricNamesService) {
        this.settingsService = settingsService;
        this.metricNamesService = metricNamesService;
    }

    /** Сбрасывает закэшированные графики отчёта для указанного прогона (вызывается при пересчёте run_result). */
    public void invalidateRun(long runId) {
        synchronized (terminalChartCache) {
            terminalChartCache.keySet().removeIf(k -> k.runId() == runId);
        }
    }

    @PreDestroy
    void shutdown() {
        chartPool.shutdownNow();
    }

    public record LabeledChart(String category, ChartRenderer.Img img, boolean included) {
        public String title() {
            return img.title();
        }

        public String dataUri() {
            return img.dataUri();
        }
    }

    /** Базовое название отчёта: «сценарий - профиль» (без профиля - только сценарий). */
    public static String defaultTitle(Run run) {
        if (run == null) {
            return "Запуск";
        }
        String base = (run.getScriptName() == null || run.getScriptName().isBlank())
                ? ("Запуск #" + run.getId())
                : run.getScriptName();
        Object profile = run.getRequest() == null ? null : run.getRequest().get("loadProfileName");
        return profile == null || profile.toString().isBlank() ? base : base + " - " + profile.toString().strip();
    }

    /** Название отчёта с учётом пользовательского заголовка из reportConfig. */
    public static String title(Run run) {
        return title(run, ReportConfig.fromRun(run));
    }

    public static String title(Run run, ReportConfig cfg) {
        ReportConfig eff = cfg != null ? cfg : ReportConfig.fromRun(run);
        if (eff.customTitle() != null && !eff.customTitle().isBlank()) {
            return eff.customTitle().strip();
        }
        return defaultTitle(run);
    }

    /** Абсолютное время на графиках: abs == null - сначала из reportConfig запуска, иначе из глобальных настроек. */
    private boolean absolute(Run run, Boolean abs) {
        return absolute(run, null, abs);
    }

    private boolean absolute(Run run, ReportConfig explicitCfg, Boolean abs) {
        if (abs != null) {
            return abs;
        }
        ReportConfig cfg = explicitCfg != null ? explicitCfg : ReportConfig.fromRun(run);
        Boolean runDef = cfg.defaultAbsTime();
        return runDef != null ? runDef : chartStyle.absoluteTime();
    }

    /** Обрезка прогрева на графиках: skip == null - сначала из reportConfig запуска, иначе из глобальных настроек. */
    private boolean skipWarmup(Run run, Boolean skip) {
        return skipWarmup(run, null, skip);
    }

    private boolean skipWarmup(Run run, ReportConfig explicitCfg, Boolean skip) {
        if (skip != null) {
            return skip;
        }
        ReportConfig cfg = explicitCfg != null ? explicitCfg : ReportConfig.fromRun(run);
        Boolean runDef = cfg.defaultSkipWarmup();
        return runDef != null ? runDef : chartStyle.skipWarmup();
    }

    public static long warmupSec(RunSnapshot snap) {
        return snap != null && snap.warmup() != null && snap.warmup().sec() > 0 ? snap.warmup().sec() : 0;
    }

    private ChartStyle effectiveStyle(Run run, ChartStyle.SortBy sortBy, ChartStyle.SortDir sortDir) {
        return effectiveStyle(run, null, sortBy, sortDir);
    }

    private ChartStyle effectiveStyle(Run run, ReportConfig explicitCfg, ChartStyle.SortBy sortBy, ChartStyle.SortDir sortDir) {
        ChartStyle s = chartStyle.get();
        ReportConfig cfg = explicitCfg != null ? explicitCfg : ReportConfig.fromRun(run);
        ChartStyle.SortBy effBy = sortBy != null ? sortBy : (cfg.defaultSortBy() != null ? cfg.defaultSortBy() : s.sortBy());
        ChartStyle.SortDir effDir = sortDir != null ? sortDir : (cfg.defaultSortDir() != null ? cfg.defaultSortDir() : s.sortDir());
        if (effBy == s.sortBy() && effDir == s.sortDir()) {
            return s;
        }
        return new ChartStyle(s.theme(), s.width(), s.height(), s.legend(), s.stats(), s.maxLegend(), s.autoWidth(), effBy, effDir);
    }

    public record ReportWindow(Instant baseStart, Instant baseEnd, Instant start, Instant end,
                               long startOffsetSec, long endOffsetSec) {
        public boolean shifted() {
            return startOffsetSec != 0 || endOffsetSec != 0;
        }

        public long durationSec() {
            if (start == null || end == null || !end.isAfter(start)) {
                return 0L;
            }
            return java.time.Duration.between(start, end).getSeconds();
        }

        public String durationLabel() {
            long sec = durationSec();
            if (sec <= 0) return "—";
            if (sec >= 3600) {
                long h = sec / 3600;
                long m = (sec % 3600) / 60;
                long s = sec % 60;
                return h + " ч" + (m > 0 ? " " + m + " мин" : "") + (s > 0 ? " " + s + " с" : "");
            }
            return sec >= 60 ? (sec / 60) + " мин" + (sec % 60 > 0 ? " " + (sec % 60) + " с" : "") : sec + " с";
        }

        public String shiftLabel() {
            List<String> parts = new java.util.ArrayList<>(2);
            if (startOffsetSec != 0) {
                parts.add("начало " + fmtSignedSec(startOffsetSec));
            }
            if (endOffsetSec != 0) {
                parts.add("конец " + fmtSignedSec(endOffsetSec));
            }
            return String.join(", ", parts);
        }

        private static String fmtSignedSec(long sec) {
            String sign = sec > 0 ? "+" : "−";
            long a = Math.abs(sec);
            if (a % 3600 == 0) return sign + (a / 3600) + " ч";
            if (a % 60 == 0) return sign + (a / 60) + " мин";
            if (a > 60) return sign + (a / 60) + " мин " + (a % 60) + " с";
            return sign + a + " с";
        }
    }

    public static final List<String> RANGE_PRESETS = List.of(
            "saved", "full", "skip_warmup", "padding_5m", "padding_15m",
            "last_5m", "last_10m", "last_15m", "last_30m", "last_1h", "last_2h", "last_3h", "last_6h", "last_12h", "last_24h"
    );

    public static final List<String> CHART_CATEGORIES = List.of(
            "k6", "steps", "custom", "sla"
    );

    /**
     * Универсальная спецификация выбора временного окна отчёта (пресет, номер/диапазон ступеней, ISO-8601 границы или сдвиги в секундах).
     */
    public record RangeRequest(
            String rangePreset,
            Integer stepNo,
            Integer fromStepNo,
            Integer toStepNo,
            boolean stepHoldOnly,
            String startIso,
            String endIso,
            Long fromOffsetSec,
            Long toOffsetSec
    ) {
        public boolean hasAnyOverride() {
            return (rangePreset != null && !rangePreset.isBlank())
                    || stepNo != null || fromStepNo != null || toStepNo != null
                    || (startIso != null && !startIso.isBlank())
                    || (endIso != null && !endIso.isBlank())
                    || fromOffsetSec != null || toOffsetSec != null;
        }
    }

    public ReportWindow resolveRange(Run run, RangeRequest req) {
        RunSnapshot snap = run != null ? runService.snapshot(run) : RunSnapshot.EMPTY;
        List<ru.k6lab.server.run.RunStep> steps = run != null && run.getId() != null ? runService.stepsOf(run.getId()) : List.of();
        return resolveRange(run, snap, steps, null, req);
    }

    public ReportWindow resolveRange(Run run, RunSnapshot snap, List<ru.k6lab.server.run.RunStep> steps,
                                     ReportConfig explicitCfg, RangeRequest req) {
        ReportConfig cfg = explicitCfg != null ? explicitCfg : ReportConfig.fromRun(run);
        if (req == null || !req.hasAnyOverride()) {
            return resolveWindow(run, cfg.startOffsetSec(), cfg.endOffsetSec());
        }
        Instant baseStart = run != null ? (run.getPlannedStartAt() != null ? run.getPlannedStartAt() : run.getStartedAt()) : null;
        Instant baseEnd = run != null && run.getFinishedAt() != null ? run.getFinishedAt() : Instant.now();
        if (baseStart == null) {
            return new ReportWindow(null, baseEnd, null, baseEnd, 0L, 0L);
        }
        if (!baseEnd.isAfter(baseStart)) {
            baseEnd = baseStart.plusSeconds(15);
        }
        long totalSpan = Math.max(15L, java.time.Duration.between(baseStart, baseEnd).getSeconds());
        long sOff = cfg.startOffsetSec();
        long eOff = cfg.endOffsetSec();

        if (req.rangePreset() != null && !req.rangePreset().isBlank()) {
            String p = req.rangePreset().trim().toLowerCase(Locale.ROOT);
            switch (p) {
                case "saved" -> {
                    sOff = cfg.startOffsetSec();
                    eOff = cfg.endOffsetSec();
                }
                case "full", "all" -> {
                    sOff = 0L;
                    eOff = 0L;
                }
                case "skip_warmup", "no_warmup" -> {
                    long w = warmupSec(snap);
                    sOff = Math.min(w, Math.max(0L, totalSpan - 15L));
                    eOff = 0L;
                }
                case "padding_5m", "baseline_5m" -> {
                    sOff = -300L;
                    eOff = 300L;
                }
                case "padding_15m", "baseline_15m" -> {
                    sOff = -900L;
                    eOff = 900L;
                }
                case "last_5m" -> {
                    sOff = Math.max(0L, totalSpan - 300L);
                    eOff = 0L;
                }
                case "last_10m" -> {
                    sOff = Math.max(0L, totalSpan - 600L);
                    eOff = 0L;
                }
                case "last_15m" -> {
                    sOff = Math.max(0L, totalSpan - 900L);
                    eOff = 0L;
                }
                case "last_30m" -> {
                    sOff = Math.max(0L, totalSpan - 1800L);
                    eOff = 0L;
                }
                case "last_1h" -> {
                    sOff = Math.max(0L, totalSpan - 3600L);
                    eOff = 0L;
                }
                case "last_2h" -> {
                    sOff = Math.max(0L, totalSpan - 7200L);
                    eOff = 0L;
                }
                case "last_3h" -> {
                    sOff = Math.max(0L, totalSpan - 10800L);
                    eOff = 0L;
                }
                case "last_6h" -> {
                    sOff = Math.max(0L, totalSpan - 21600L);
                    eOff = 0L;
                }
                case "last_12h" -> {
                    sOff = Math.max(0L, totalSpan - 43200L);
                    eOff = 0L;
                }
                case "last_24h" -> {
                    sOff = Math.max(0L, totalSpan - 86400L);
                    eOff = 0L;
                }
                default -> throw new IllegalArgumentException(
                        "Неизвестный пресет диапазона «" + req.rangePreset() + "». Допустимые: " + String.join(", ", RANGE_PRESETS));
            }
        }

        if (req.stepNo() != null || req.fromStepNo() != null || req.toStepNo() != null) {
            int lo = req.stepNo() != null ? req.stepNo() : (req.fromStepNo() != null ? req.fromStepNo() : 1);
            int hi = req.stepNo() != null ? req.stepNo() : (req.toStepNo() != null ? req.toStepNo() : Integer.MAX_VALUE);
            if (lo > hi) {
                throw new IllegalArgumentException("Начальная ступень fromStepNo (" + lo + ") не может быть больше конечной toStepNo (" + hi + ")");
            }
            List<ru.k6lab.server.run.RunStep> safeSteps = steps != null ? steps : List.of();
            List<ru.k6lab.server.run.RunStep> matched = safeSteps.stream()
                    .filter(s -> s.getStepNo() >= lo && s.getStepNo() <= hi)
                    .sorted(java.util.Comparator.comparingInt(ru.k6lab.server.run.RunStep::getStepNo))
                    .toList();
            if (matched.isEmpty()) {
                String label = req.stepNo() != null ? ("#" + req.stepNo()) : ("#" + lo + "..#" + hi);
                throw new IllegalArgumentException("Ступени " + label + " не найдены у запуска (доступно ступеней: " + safeSteps.size() + ")");
            }
            ru.k6lab.server.run.RunStep first = matched.get(0);
            ru.k6lab.server.run.RunStep last = matched.get(matched.size() - 1);
            Instant stStart = (req.stepHoldOnly() && first.getHoldStartAt() != null)
                    ? first.getHoldStartAt()
                    : (first.getRampStartAt() != null ? first.getRampStartAt() : first.getHoldStartAt());
            Instant stEnd = last.getHoldEndAt() != null ? last.getHoldEndAt() : baseEnd;
            if (stStart != null && stEnd.isAfter(baseEnd) && baseEnd.isAfter(stStart)) {
                stEnd = baseEnd;
            }
            if (stStart != null) {
                sOff = java.time.Duration.between(baseStart, stStart).getSeconds();
            }
            if (stEnd != null) {
                eOff = java.time.Duration.between(baseEnd, stEnd).getSeconds();
            }
        }

        Instant explicitStart = req.startIso() != null && !req.startIso().isBlank()
                ? parseFlexibleInstant(req.startIso(), "startIso") : null;
        Instant explicitEnd = req.endIso() != null && !req.endIso().isBlank()
                ? parseFlexibleInstant(req.endIso(), "endIso") : null;
        if (explicitStart != null && explicitEnd != null && !explicitEnd.isAfter(explicitStart)) {
            throw new IllegalArgumentException("Конец диапазона endIso (" + req.endIso() + ") должен быть позже начала startIso (" + req.startIso() + ")");
        }
        if (explicitStart != null) {
            sOff = java.time.Duration.between(baseStart, explicitStart).getSeconds();
        }
        if (explicitEnd != null) {
            eOff = java.time.Duration.between(baseEnd, explicitEnd).getSeconds();
        }

        if (req.fromOffsetSec() != null) {
            sOff = req.fromOffsetSec();
        }
        if (req.toOffsetSec() != null) {
            eOff = req.toOffsetSec();
        }

        return resolveWindow(run, ReportConfig.clampOffset(sOff), ReportConfig.clampOffset(eOff));
    }

    public static Instant parseFlexibleInstant(String raw, String paramName) {
        String s = raw == null ? "" : raw.strip();
        if (s.isEmpty()) {
            throw new IllegalArgumentException("Пустое время в параметре " + paramName);
        }
        try {
            return Instant.parse(s);
        } catch (java.time.format.DateTimeParseException ignored) {
        }
        try {
            return java.time.OffsetDateTime.parse(s).toInstant();
        } catch (java.time.format.DateTimeParseException ignored) {
        }
        try {
            String normalizedLocal = s.indexOf(' ') > 0 && s.indexOf('T') < 0 ? s.replace(' ', 'T') : s;
            return java.time.LocalDateTime.parse(normalizedLocal).atZone(java.time.ZoneId.systemDefault()).toInstant();
        } catch (java.time.format.DateTimeParseException ignored) {
        }
        try {
            long num = Long.parseLong(s);
            return num > 100_000_000_000L ? Instant.ofEpochMilli(num) : Instant.ofEpochSecond(num);
        } catch (NumberFormatException ignored) {
        }
        throw new IllegalArgumentException("Некорректный формат времени " + paramName + ": «" + raw
                + "» (ожидается ISO-8601, например 2026-12-18T06:10:00Z, локальное YYYY-MM-DDTHH:mm:ss или Unix timestamp)");
    }

    /**
     * Собирает эффективный {@link ReportConfig} поверх настроек прогона с учётом переопределений конкретного экспорта.
     */
    public static ReportConfig buildExportConfig(
            Run run,
            String customTitle,
            List<String> sections,
            Boolean includeCharts,
            List<String> excludedCharts,
            String timeAxis,
            String warmup,
            String sortBy,
            String sortDir,
            Long startOffsetSec,
            Long endOffsetSec
    ) {
        ReportConfig base = ReportConfig.fromRun(run);
        Map<String, Object> raw = new LinkedHashMap<>(base.toMap());
        if (customTitle != null) {
            raw.put("customTitle", customTitle);
        }
        if (sections != null && !sections.isEmpty()) {
            Map<String, Boolean> secMap = new LinkedHashMap<>();
            for (String k : ReportConfig.SECTION_KEYS) {
                secMap.put(k, Boolean.FALSE);
            }
            for (String s : sections) {
                if (s == null || s.isBlank()) continue;
                String norm = s.strip().toLowerCase(Locale.ROOT);
                if (!ReportConfig.SECTION_KEYS.contains(norm)) {
                    throw new IllegalArgumentException("Неизвестный раздел отчёта «" + s + "». Допустимые: "
                            + String.join(", ", ReportConfig.SECTION_KEYS));
                }
                secMap.put(norm, Boolean.TRUE);
            }
            if (includeCharts != null) {
                secMap.put("charts", includeCharts);
            }
            raw.put("sections", secMap);
        } else if (includeCharts != null) {
            Map<String, Boolean> secMap = new LinkedHashMap<>();
            for (String k : ReportConfig.SECTION_KEYS) {
                secMap.put(k, base.show(k));
            }
            secMap.put("charts", includeCharts);
            raw.put("sections", secMap);
        }
        if (excludedCharts != null) {
            raw.put("excludedCharts", excludedCharts);
        }
        if (timeAxis != null && !timeAxis.isBlank()) {
            raw.put("timeAxis", timeAxis);
        }
        if (warmup != null && !warmup.isBlank()) {
            raw.put("warmup", warmup);
        }
        if (sortBy != null && !sortBy.isBlank()) {
            raw.put("sortBy", sortBy);
        }
        if (sortDir != null && !sortDir.isBlank()) {
            raw.put("sortDir", sortDir);
        }
        if (startOffsetSec != null) {
            raw.put("startOffsetSec", startOffsetSec);
        }
        if (endOffsetSec != null) {
            raw.put("endOffsetSec", endOffsetSec);
        }
        return ReportConfig.fromMap(raw);
    }

    public static Predicate<String> buildOnlyChartsPredicate(List<String> onlyCharts) {
        if (onlyCharts == null || onlyCharts.isEmpty()) {
            return null;
        }
        List<String> needles = onlyCharts.stream()
                .filter(s -> s != null && !s.isBlank())
                .map(s -> s.strip().toLowerCase(Locale.ROOT))
                .toList();
        if (needles.isEmpty()) {
            return null;
        }
        return title -> {
            if (title == null) return false;
            String low = title.toLowerCase(Locale.ROOT);
            for (String n : needles) {
                if (low.contains(n)) return true;
            }
            return false;
        };
    }

    public static java.util.Set<String> buildChartCategorySet(List<String> chartCategories) {
        if (chartCategories == null || chartCategories.isEmpty()) {
            return null;
        }
        java.util.Set<String> out = new java.util.LinkedHashSet<>();
        for (String raw : chartCategories) {
            if (raw == null || raw.isBlank()) continue;
            String norm = raw.strip().toLowerCase(Locale.ROOT);
            if ("script".equals(norm)) norm = "custom";
            if (!CHART_CATEGORIES.contains(norm)) {
                throw new IllegalArgumentException("Неизвестная категория графиков «" + raw
                        + "». Допустимые: " + String.join(", ", CHART_CATEGORIES));
            }
            out.add(norm);
        }
        return out.isEmpty() ? null : java.util.Set.copyOf(out);
    }

    public ReportWindow resolveWindow(Run run, Long fromOffsetSec, Long toOffsetSec) {
        ReportConfig cfg = ReportConfig.fromRun(run);
        long sOff = ReportConfig.clampOffset(fromOffsetSec != null ? fromOffsetSec : cfg.startOffsetSec());
        long eOff = ReportConfig.clampOffset(toOffsetSec != null ? toOffsetSec : cfg.endOffsetSec());
        Instant baseStart = run != null ? (run.getPlannedStartAt() != null ? run.getPlannedStartAt() : run.getStartedAt()) : null;
        Instant baseEnd = run != null && run.getFinishedAt() != null ? run.getFinishedAt() : Instant.now();
        if (baseStart == null) {
            return new ReportWindow(null, baseEnd, null, baseEnd, 0L, 0L);
        }
        if (!baseEnd.isAfter(baseStart)) {
            baseEnd = baseStart.plusSeconds(15);
        }
        Instant effStart = baseStart.plusSeconds(sOff);
        Instant effEnd = baseEnd.plusSeconds(eOff);
        if (java.time.Duration.between(effStart, effEnd).getSeconds() < 15L) {
            effEnd = effStart.plusSeconds(15L);
            eOff = java.time.Duration.between(baseEnd, effEnd).getSeconds();
        }
        return new ReportWindow(baseStart, baseEnd, effStart, effEnd, sOff, eOff);
    }

    private ResultData dataForWindow(Run run, ReportWindow win) {
        long runId = run.getId();
        boolean terminal = run.getStatus() != null && run.getStatus().isTerminal();
        ResultData data;
        if (win.shifted() && win.start() != null) {
            data = results.getForWindow(runId, win.start(), win.end());
        } else if (!terminal) {
            data = results.preview(runId, false);
        } else {
            data = results.getOrCompute(runId);
        }
        return data != null ? data : new ResultData(List.of(), false, null, Instant.now(), List.of());
    }

    /** Полный список графиков с категорией и признаком включения в отчёт (для редактора отчёта в SPA). */
    public List<LabeledChart> allChartsForEditor(Run run, RunSnapshot snap, ResultData data, Boolean abs,
                                                 ChartStyle.SortBy sortBy, ChartStyle.SortDir sortDir, Boolean skipWarmup) {
        return allChartsForEditor(run, snap, data, abs, sortBy, sortDir, skipWarmup, null, null);
    }

    public List<LabeledChart> allChartsForEditor(Run run, RunSnapshot snap, ResultData data, Boolean abs,
                                                 ChartStyle.SortBy sortBy, ChartStyle.SortDir sortDir, Boolean skipWarmup,
                                                 Long fromOffsetSec, Long toOffsetSec) {
        if (data == null || !data.prometheusOk()) {
            return List.of();
        }
        ReportWindow win = resolveWindow(run, fromOffsetSec, toOffsetSec);
        boolean effAbs = absolute(run, abs);
        ChartRenderer.TimeBase tb = effAbs && win.baseStart() != null
                ? new ChartRenderer.TimeBase(win.baseStart().toEpochMilli(), win.end().toEpochMilli(), win.start().toEpochMilli())
                : null;
        ChartStyle style = effectiveStyle(run, sortBy, sortDir);
        boolean effSkip = skipWarmup(run, skipWarmup);
        ReportConfig cfg = ReportConfig.fromRun(run);
        List<StepAnalysis.CustomCheck> effectiveChecks = results.getEffectiveCustomChecks(run, snap);
        Map<String, String> runVars = results.varsForRun(run, snap);
        ChartCacheKey key = buildCacheKey(run, data, win, effAbs, style, effSkip, effectiveChecks, runVars);
        if (key != null) {
            List<RawChart> cached = terminalChartCache.get(key);
            if (cached != null) {
                return cached.stream()
                        .map(c -> new LabeledChart(c.category(), c.img(), cfg.isChartIncluded(c.img().title())))
                        .toList();
            }
        }
        List<RawChart> built = buildRawChartsParallel(run, snap, data, effSkip, win, tb, style, effectiveChecks, runVars, null);
        if (key != null && !built.isEmpty()) {
            terminalChartCache.put(key, built);
        }
        return built.stream()
                .map(c -> new LabeledChart(c.category(), c.img(), cfg.isChartIncluded(c.img().title())))
                .toList();
    }

    private List<ChartRenderer.Img> charts(Run run, RunSnapshot snap, ResultData data, Boolean abs,
                                           ChartStyle.SortBy sortBy, ChartStyle.SortDir sortDir, Boolean skipWarmup,
                                           Long fromOffsetSec, Long toOffsetSec) {
        return charts(run, snap, data, null, null, null, abs, sortBy, sortDir, skipWarmup, fromOffsetSec, toOffsetSec);
    }

    private List<ChartRenderer.Img> charts(Run run, RunSnapshot snap, ResultData data, ReportConfig explicitCfg,
                                           Predicate<String> extraTitleFilter, java.util.Set<String> allowedCategories,
                                           Boolean abs, ChartStyle.SortBy sortBy, ChartStyle.SortDir sortDir, Boolean skipWarmup,
                                           Long fromOffsetSec, Long toOffsetSec) {
        ReportConfig cfg = explicitCfg != null ? explicitCfg : ReportConfig.fromRun(run);
        if (!cfg.show("charts") || data == null || !data.prometheusOk()) {
            return List.of();
        }
        Predicate<String> includePred = title -> cfg.isChartIncluded(title)
                && (extraTitleFilter == null || extraTitleFilter.test(title));
        Predicate<RawChart> rawPred = c -> (allowedCategories == null || allowedCategories.contains(c.category()))
                && includePred.test(c.img().title());
        Long effFrom = fromOffsetSec != null ? fromOffsetSec : cfg.startOffsetSec();
        Long effTo = toOffsetSec != null ? toOffsetSec : cfg.endOffsetSec();
        ReportWindow win = resolveWindow(run, effFrom, effTo);
        boolean effAbs = absolute(run, cfg, abs);
        ChartRenderer.TimeBase tb = effAbs && win.baseStart() != null
                ? new ChartRenderer.TimeBase(win.baseStart().toEpochMilli(), win.end().toEpochMilli(), win.start().toEpochMilli())
                : null;
        ChartStyle style = effectiveStyle(run, cfg, sortBy, sortDir);
        boolean effSkip = skipWarmup(run, cfg, skipWarmup);
        List<StepAnalysis.CustomCheck> effectiveChecks = results.getEffectiveCustomChecks(run, snap);
        Map<String, String> runVars = results.varsForRun(run, snap);
        ChartCacheKey key = buildCacheKey(run, data, win, effAbs, style, effSkip, effectiveChecks, runVars);
        if (key != null) {
            List<RawChart> cached = terminalChartCache.get(key);
            if (cached != null) {
                return cached.stream()
                        .filter(rawPred)
                        .map(RawChart::img)
                        .toList();
            }
        }
        boolean hasFilter = (cfg.excludedCharts() != null && !cfg.excludedCharts().isEmpty())
                || extraTitleFilter != null || allowedCategories != null;
        // Проверяем includePred(title) ДО выполнения PromQL и рендера PNG
        Predicate<String> titleFilter = ((cfg.excludedCharts() != null && !cfg.excludedCharts().isEmpty()) || extraTitleFilter != null)
                ? includePred : null;
        List<RawChart> built = buildRawChartsParallel(run, snap, data, effSkip, win, tb, style, effectiveChecks, runVars, titleFilter, allowedCategories);
        if (!hasFilter && key != null && !built.isEmpty()) {
            terminalChartCache.put(key, built);
        }
        return built.stream()
                .filter(rawPred)
                .map(RawChart::img)
                .toList();
    }

    private ChartCacheKey buildCacheKey(Run run, ResultData data, ReportWindow win, boolean effAbs, ChartStyle style,
                                        boolean effSkip, List<StepAnalysis.CustomCheck> effectiveChecks,
                                        Map<String, String> runVars) {
        if (run == null || run.getId() == null || run.getStatus() == null || !run.getStatus().isTerminal()) {
            return null;
        }
        if (run.getFinishedAt() == null
                || java.time.Duration.between(run.getFinishedAt(), Instant.now()).compareTo(TERMINAL_CACHE_SETTLE) < 0) {
            return null;
        }
        String styleSig = style.theme() + "|" + style.width() + "|" + style.height() + "|" + style.legend()
                + "|" + style.stats() + "|" + style.maxLegend() + "|" + style.autoWidth();
        String templatesSig = customCharts.templatesSignature(run, effectiveChecks, runVars)
                + "#steps=" + (data.steps() == null ? 0 : data.steps().size());
        String settingsSig = (settingsService != null
                ? (settingsService.classicHistograms() + "|" + settingsService.pushIntervalSec() + "|"
                        + String.valueOf(settingsService.prometheus().queryUrl()))
                : "")
                + "|" + (metricNamesService != null ? metricNamesService.json() : "");
        return new ChartCacheKey(run.getId(), win.startOffsetSec(), win.endOffsetSec(), effAbs,
                style.sortBy(), style.sortDir(), effSkip, styleSig, templatesSig, data.computedAt(), settingsSig);
    }

    private List<RawChart> buildRawChartsParallel(Run run, RunSnapshot snap, ResultData data, boolean skipWarmup,
                                                  ReportWindow win, ChartRenderer.TimeBase tb, ChartStyle style,
                                                  List<StepAnalysis.CustomCheck> effectiveChecks,
                                                  Map<String, String> runVars,
                                                  Predicate<String> titleFilter) {
        return buildRawChartsParallel(run, snap, data, skipWarmup, win, tb, style, effectiveChecks, runVars, titleFilter, null);
    }

    private List<RawChart> buildRawChartsParallel(Run run, RunSnapshot snap, ResultData data, boolean skipWarmup,
                                                  ReportWindow win, ChartRenderer.TimeBase tb, ChartStyle style,
                                                  List<StepAnalysis.CustomCheck> effectiveChecks,
                                                  Map<String, String> runVars,
                                                  Predicate<String> titleFilter,
                                                  java.util.Set<String> allowedCategories) {
        Instant wStart = win.shifted() ? win.start() : null;
        Instant wEnd = win.shifted() ? win.end() : null;
        boolean trimWarmupOnK6 = skipWarmup && win.startOffsetSec() == 0;
        long wSec = warmupSec(snap);
        boolean wantK6 = allowedCategories == null || allowedCategories.contains("k6");
        boolean wantSteps = allowedCategories == null || allowedCategories.contains("steps");
        boolean wantCustom = allowedCategories == null || allowedCategories.contains("custom");
        boolean wantSla = allowedCategories == null || allowedCategories.contains("sla");

        CompletableFuture<List<ChartRenderer.Img>> k6Fut = wantK6
                ? CompletableFuture.supplyAsync(() -> {
                    try {
                        return ChartRenderer.withTime(tb, () -> ChartRenderer.with(style,
                                () -> ChartRenderer.timeCharts(seriesService.series(run, snap, wStart, wEnd, titleFilter), trimWarmupOnK6, titleFilter)));
                    } catch (RuntimeException | LinkageError | InternalError | java.awt.AWTError e) {
                        log.warn("Run {}: ошибка построения временных графиков: {}", run.getId(), e.toString());
                        return List.of();
                    }
                }, chartPool)
                : CompletableFuture.completedFuture(List.of());

        CompletableFuture<List<ChartRenderer.Img>> stepsFut = (wantSteps && data.isStepTest())
                ? CompletableFuture.supplyAsync(() -> {
                    try {
                        return ChartRenderer.withTime(tb, () -> ChartRenderer.with(style,
                                () -> ChartRenderer.charts(data, titleFilter)));
                    } catch (RuntimeException | LinkageError | InternalError | java.awt.AWTError e) {
                        log.warn("Run {}: ошибка построения ступенчатых графиков: {}", run.getId(), e.toString());
                        return List.of();
                    }
                }, chartPool)
                : null;

        List<CompletableFuture<ChartRenderer.Img>> customFuts = new ArrayList<>();
        if (wantCustom) {
            try {
                for (Callable<ChartRenderer.Img> task : customCharts.chartTasks(run, wSec, skipWarmup, wStart, wEnd, tb, style, titleFilter)) {
                    customFuts.add(CompletableFuture.supplyAsync(() -> {
                        try {
                            return task.call();
                        } catch (Exception e) {
                            log.warn("Run {}: ошибка построения пользовательского графика: {}", run.getId(), e.toString());
                            return null;
                        }
                    }, chartPool));
                }
            } catch (RuntimeException e) {
                log.warn("Run {}: ошибка подготовки пользовательских графиков: {}", run.getId(), e.toString());
            }
        }

        List<CompletableFuture<ChartRenderer.Img>> slaFuts = new ArrayList<>();
        if (wantSla) {
            try {
                for (Callable<ChartRenderer.Img> task : customCharts.customCheckChartTasks(
                        run, effectiveChecks, runVars, wSec, skipWarmup, wStart, wEnd, tb, style, titleFilter)) {
                    slaFuts.add(CompletableFuture.supplyAsync(() -> {
                        try {
                            return task.call();
                        } catch (Exception e) {
                            log.warn("Run {}: ошибка построения графика кастомной проверки: {}", run.getId(), e.toString());
                            return null;
                        }
                    }, chartPool));
                }
            } catch (RuntimeException e) {
                log.warn("Run {}: ошибка подготовки графиков кастомных проверок: {}", run.getId(), e.toString());
            }
        }

        List<RawChart> out = new ArrayList<>();
        List<ChartRenderer.Img> k6Imgs = k6Fut.join();
        for (ChartRenderer.Img c : k6Imgs) {
            out.add(new RawChart("k6", c));
        }
        if (stepsFut != null) {
            for (ChartRenderer.Img c : stepsFut.join()) {
                out.add(new RawChart("steps", c));
            }
        } else if (wantSteps && k6Imgs.isEmpty() && titleFilter == null && allowedCategories == null) {
            try {
                List<ChartRenderer.Img> fallbackSteps = ChartRenderer.withTime(tb,
                        () -> ChartRenderer.with(style, () -> ChartRenderer.charts(data, null)));
                for (ChartRenderer.Img c : fallbackSteps) {
                    out.add(new RawChart("steps", c));
                }
            } catch (RuntimeException | LinkageError | InternalError | java.awt.AWTError e) {
                log.warn("Run {}: ошибка построения ступенчатых графиков: {}", run.getId(), e.toString());
            }
        }
        for (CompletableFuture<ChartRenderer.Img> fut : customFuts) {
            ChartRenderer.Img c = fut.join();
            if (c != null) {
                out.add(new RawChart("custom", c));
            }
        }
        for (CompletableFuture<ChartRenderer.Img> fut : slaFuts) {
            ChartRenderer.Img c = fut.join();
            if (c != null) {
                out.add(new RawChart("sla", c));
            }
        }
        return out;
    }

    public byte[] renderDocx(long runId) {
        return renderDocx(runId, null, null, null, null, null, null);
    }

    public byte[] renderDocx(long runId, Boolean abs) {
        return renderDocx(runId, abs, null, null, null, null, null);
    }

    public byte[] renderDocx(long runId, Boolean abs, ChartStyle.SortBy sortBy, ChartStyle.SortDir sortDir) {
        return renderDocx(runId, abs, sortBy, sortDir, null, null, null);
    }

    public byte[] renderDocx(long runId, Boolean abs, ChartStyle.SortBy sortBy, ChartStyle.SortDir sortDir, Boolean skipWarmup) {
        return renderDocx(runId, abs, sortBy, sortDir, skipWarmup, null, null);
    }

    private static List<String> cells(String... vals) {
        List<String> row = new java.util.ArrayList<>(vals.length);
        for (String v : vals) {
            row.add(v != null ? v : "");
        }
        return row;
    }

    public byte[] renderDocx(long runId, Boolean abs, ChartStyle.SortBy sortBy, ChartStyle.SortDir sortDir,
                             Boolean skipWarmup, Long fromOffsetSec, Long toOffsetSec) {
        return renderDocx(runId, null, null, null, abs, sortBy, sortDir, skipWarmup, fromOffsetSec, toOffsetSec);
    }

    public byte[] renderDocx(long runId, ReportConfig explicitCfg, Predicate<String> extraChartFilter,
                             java.util.Set<String> allowedCategories,
                             Boolean abs, ChartStyle.SortBy sortBy, ChartStyle.SortDir sortDir,
                             Boolean skipWarmup, Long fromOffsetSec, Long toOffsetSec) {
        Run run = runService.get(runId);
        RunSnapshot snap = runService.snapshot(run);
        if (snap == null) {
            snap = RunSnapshot.EMPTY;
        }
        ReportConfig cfg = explicitCfg != null ? explicitCfg : ReportConfig.fromRun(run);
        Long effFrom = fromOffsetSec != null ? fromOffsetSec : cfg.startOffsetSec();
        Long effTo = toOffsetSec != null ? toOffsetSec : cfg.endOffsetSec();
        ReportWindow win = resolveWindow(run, effFrom, effTo);
        ResultData data = dataForWindow(run, win);
        boolean inProgress = run.getStatus() == null || !run.getStatus().isTerminal();
        var customChecksConfig = results.getEffectiveCustomChecks(run, snap);
        ReportFormat f = new ReportFormat();
        try {
            DocxBuilder d = new DocxBuilder().title("Отчёт о нагрузочном тесте: " + title(run, cfg));
            String statusName = run.getStatus() != null ? run.getStatus().name() : "";
            String endLabel = run.getFinishedAt() != null
                    ? f.dt(run.getFinishedAt())
                    : ("выполняется (срез на " + f.dt(win.baseEnd()) + ")");
            String winNote = win.shifted() && win.start() != null
                    ? " · окно отчёта: " + f.dt(win.start()) + " – " + f.dt(win.end()) + " (" + win.durationLabel() + ", " + win.shiftLabel() + ")"
                    : "";
            d.muted("Запуск #" + run.getId() + " · статус: " + f.runStatus(statusName) + " · начало " + f.dt(run.getStartedAt())
                    + " · окончание " + endLabel + winNote + " · отчёт сформирован " + f.dt(Instant.now()));
            if (cfg.show("summary")) {
                d.h1("Итог");
                if (inProgress) {
                    d.text("Предварительный отчёт: тест ещё выполняется, метрики и оценка ступеней рассчитаны на момент формирования среза.");
                }
                if (run.getConclusion() != null) {
                    d.bold("Вывод инженера: " + run.getConclusion());
                }
                if (run.getConclusionComment() != null && !run.getConclusionComment().isBlank()) {
                    for (String block : run.getConclusionComment().replace("\r\n", "\n").split("\n{2,}")) {
                        if (!block.isBlank()) {
                            d.text(block.strip());
                        }
                    }
                }
                if (run.getStopReason() != null) {
                    d.text("Тест остановлен: " + run.getStopReason());
                }
                if (run.isDegraded()) {
                    d.text("Во время теста терялись генераторы: ступени, на которые это повлияло, помечены как недостоверные.");
                }
                if (!data.prometheusOk() && data.error() != null) {
                    d.bold(data.error());
                }
                if (run.getError() != null) {
                    d.text("Ошибка: " + run.getError());
                }
            }
            if (cfg.show("config")) {
                d.h1("Конфигурация");
                if (snap.script() != null) {
                    d.text("Скрипт: " + (snap.script().name() != null ? snap.script().name() : "—") + " v" + snap.script().versionNumber());
                } else {
                    d.text("Скрипт: " + (run.getScriptName() != null ? run.getScriptName() : "—"));
                }
                String gensLine = snap.generators().isEmpty()
                        ? "—"
                        : String.join(", ", snap.generators().stream().map(g -> (g.name() != null ? g.name() : "gen") + " (вес " + g.weight() + ")").toList());
                d.text("Генераторы: " + gensLine);
                List<List<String>> ops = new java.util.ArrayList<>();
                for (var o : snap.operations()) {
                    if (o != null && o.enabled()) {
                        ops.add(cells(o.name(), f.opTargetLabel(o, run.getK6Config()),
                                "p" + o.slaPercentile() + " ≤ " + Math.round(o.slaThresholdMs()) + " мс", String.format(Locale.ROOT, "%.2f", o.maxErrorPct()) + " %"));
                    }
                }
                d.table(List.of("Операция", "Целевая нагрузка", "SLA", "Допустимые ошибки"), ops, null);
                if (!customChecksConfig.isEmpty()) {
                    d.h2("Кастомные метрики Prometheus (SLA серверов и Автостоп)");
                    List<List<String>> ccCfg = new java.util.ArrayList<>();
                    for (var cc : customChecksConfig) {
                        String role = cc.roleTitle("SLA отчёта");
                        String thr = cc.observationOnly() ? "—" : cc.formatThreshold();
                        ccCfg.add(cells(cc.name(), cc.promql(), thr, cc.aggTitle(), role));
                    }
                    d.table(List.of("Кастомная метрика Prometheus", "PromQL-запрос", "Порог SLA", "За ступень", "Контроль"), ccCfg, null);
                }
            }
            if (cfg.show("env")) {
                var envRows = ReportFormat.envRows(snap.env(), run.getK6Config());
                if (!envRows.isEmpty()) {
                    d.h2("Переменные запуска");
                    List<List<String>> envTable = envRows.stream()
                            .map(e -> cells(e.scope(), e.name(), e.value()))
                            .toList();
                    d.table(List.of("Где задана", "Переменная", "Значение"), envTable, null);
                }
            }
            if (cfg.show("steps")) {
                d.h1("Результаты по ступеням");
                ResultData.MaxSummary max = data.maxCapacity();
                if (max != null) {
                    d.bold("Поиск максимума: " + max.headline());
                    if (max.detail() != null && !max.detail().isBlank()) {
                        d.text(max.detail());
                    }
                    List<List<String>> summaryRows = new java.util.ArrayList<>();
                    java.util.Set<Integer> badSteps = new java.util.HashSet<>();
                    for (ResultData.StepRow s : data.steps()) {
                        if (!"SUCCESS".equals(s.status())) {
                            badSteps.add(summaryRows.size());
                        }
                        summaryRows.add(cells(
                                "Ступень " + s.stepNo(),
                                f.n(s.levelPct(), 1) + " %",
                                "NOT_RUN".equals(s.status()) ? "—" : f.time(s.windowStart()) + "–" + f.time(s.windowEnd()),
                                f.n(s.totalTargetRate(), 1),
                                f.n(s.totalActualRate(), 1),
                                s.worstSlaText(),
                                f.n(s.maxErrorPct(), 2) + " %",
                                f.status(s.status())));
                    }
                    d.table(List.of("Ступень", "Уровень", "Окно", "План, оп/с", "Факт, оп/с", "Худший SLA", "Ошибки макс.", "Статус"), summaryRows, badSteps);
                }
                for (ResultData.StepRow s : data.steps()) {
                    d.h2("Ступень " + s.stepNo() + " — " + f.n(s.levelPct(), 1) + " % от модели: " + f.status(s.status()));
                    if (!s.reasons().isEmpty()) {
                        d.text(String.join("; ", s.reasons().stream().filter(java.util.Objects::nonNull).toList()));
                    }
                    if (!s.ops().isEmpty()) {
                        List<List<String>> rows = new java.util.ArrayList<>();
                        java.util.Set<Integer> bad = new java.util.HashSet<>();
                        for (ResultData.OpRow o : s.ops()) {
                            if (!o.ok()) {
                                bad.add(rows.size());
                            }
                            rows.add(cells(o.operation(), f.n(o.targetRate(), 2), f.n(o.actualRate(), 2), f.n(o.p50(), 0), f.n(o.p90(), 0),
                                    f.n(o.p95(), 0), f.n(o.p99(), 0), "p" + o.slaPercentile() + " ≤ " + Math.round(o.slaMs()),
                                    f.n(o.errorPct(), 2) + " / " + String.format(Locale.ROOT, "%.2f", o.maxErrorPct()), f.n(o.dropped(), 0)));
                        }
                        d.table(List.of("Операция", "План, оп/с", "Факт, оп/с", "p50, мс", "p90, мс", "p95, мс", "p99, мс", "SLA", "Ошибки, %", "Dropped"), rows, bad);
                    }
                    if (!s.customChecks().isEmpty()) {
                        List<List<String>> customRows = new java.util.ArrayList<>();
                        java.util.Set<Integer> badCustom = new java.util.HashSet<>();
                        for (ResultData.CustomMetricRow cm : s.customChecks()) {
                            if (!cm.observationOnly() && !cm.ok()) {
                                badCustom.add(customRows.size());
                            }
                            String u = cm.unit() == null || cm.unit().isBlank() ? "" : " " + cm.unit();
                            String fact = cm.value() == null ? "нет данных"
                                    : f.n(cm.value(), 1) + u + " [" + cm.aggShortTitle() + "]"
                                    + (cm.worstSeries() == null || cm.worstSeries().isBlank() ? "" : " (" + cm.worstSeries() + ")");
                            String role = cm.observationOnly()
                                    ? "Только наблюдение"
                                    : (cm.stepSla() ? "SLA ступени" : "") + (cm.stepSla() && cm.autoStop() ? " + " : "") + (cm.autoStop() ? "Автостоп" : "");
                            String statusTxt = cm.dataMissing()
                                    ? "нет данных"
                                    : (cm.observationOnly() ? "наблюдение" : (cm.ok() ? "в норме" : "нарушение"));
                            customRows.add(cells(cm.name(), fact, cm.thresholdText(), role, statusTxt));
                        }
                        d.table(List.of("Кастомная метрика Prometheus", "Факт за ступень", "Порог", "Контроль", "Статус"), customRows, badCustom);
                    }
                }
            }
            if (cfg.show("charts")) {
                List<ChartRenderer.Img> charts = charts(run, snap, data, cfg, extraChartFilter, allowedCategories, abs, sortBy, sortDir, skipWarmup, effFrom, effTo);
                if (!charts.isEmpty()) {
                    d.h1("Графики");
                    for (ChartRenderer.Img c : charts) {
                        d.image(c.png(), c.width(), c.height(), c.title());
                    }
                }
            }
            if (cfg.show("generators") && data.generators() != null && !data.generators().isEmpty()) {
                d.h1("Генераторы (справочно)");
                d.muted("Сводка k6 по каждому генератору содержит накопленные за весь тест значения; для оценки SLA не используется.");
                List<List<String>> genRows = data.generators().stream()
                        .map(g -> cells(
                                g.generator(),
                                g.status(),
                                g.exitCode() != null ? String.valueOf(g.exitCode()) : "—",
                                f.n(g.cpuMax(), 0),
                                f.n(g.iterations(), 0),
                                f.n(g.dropped(), 0),
                                f.n(g.httpReqs(), 0),
                                f.n(g.httpFailedRate(), 4)
                        ))
                        .toList();
                d.table(List.of("Генератор", "Статус", "Код выхода k6", "CPU макс., %", "Итераций", "Dropped", "HTTP-запросов", "Доля ошибок HTTP"), genRows, null);
            }
            return d.build();
        } catch (IOException e) {
            throw new IllegalStateException("Не удалось сформировать docx: " + e.getMessage(), e);
        }
    }

    public String renderHtml(long runId) {
        return renderHtml(runId, null, null, null, null, null, null);
    }

    public String renderHtml(long runId, Boolean abs) {
        return renderHtml(runId, abs, null, null, null, null, null);
    }

    public String renderHtml(long runId, Boolean abs, ChartStyle.SortBy sortBy, ChartStyle.SortDir sortDir) {
        return renderHtml(runId, abs, sortBy, sortDir, null, null, null);
    }

    public String renderHtml(long runId, Boolean abs, ChartStyle.SortBy sortBy, ChartStyle.SortDir sortDir, Boolean skipWarmup) {
        return renderHtml(runId, abs, sortBy, sortDir, skipWarmup, null, null);
    }

    public String renderHtml(long runId, Boolean abs, ChartStyle.SortBy sortBy, ChartStyle.SortDir sortDir,
                             Boolean skipWarmup, Long fromOffsetSec, Long toOffsetSec) {
        return renderHtml(runId, null, null, null, abs, sortBy, sortDir, skipWarmup, fromOffsetSec, toOffsetSec);
    }

    public String renderHtml(long runId, ReportConfig explicitCfg, Predicate<String> extraChartFilter,
                             java.util.Set<String> allowedCategories,
                             Boolean abs, ChartStyle.SortBy sortBy, ChartStyle.SortDir sortDir,
                             Boolean skipWarmup, Long fromOffsetSec, Long toOffsetSec) {
        Run run = runService.get(runId);
        RunSnapshot snap = runService.snapshot(run);
        if (snap == null) {
            snap = RunSnapshot.EMPTY;
        }
        ReportConfig cfg = explicitCfg != null ? explicitCfg : ReportConfig.fromRun(run);
        Long effFrom = fromOffsetSec != null ? fromOffsetSec : cfg.startOffsetSec();
        Long effTo = toOffsetSec != null ? toOffsetSec : cfg.endOffsetSec();
        ReportWindow win = resolveWindow(run, effFrom, effTo);
        ResultData data = dataForWindow(run, win);
        boolean inProgress = run.getStatus() == null || !run.getStatus().isTerminal();
        ChartStyle style = effectiveStyle(run, cfg, sortBy, sortDir);
        boolean skip = skipWarmup(run, cfg, skipWarmup);
        long wSec = warmupSec(snap);
        List<ChartRenderer.Img> charts = charts(run, snap, data, cfg, extraChartFilter, allowedCategories, abs, sortBy, sortDir, skipWarmup, effFrom, effTo);
        Context ctx = new Context(new Locale("ru"));
        ctx.setVariable("inProgress", inProgress);
        ctx.setVariable("timeAbs", absolute(run, cfg, abs));
        ctx.setVariable("skipWarmup", skip);
        ctx.setVariable("hasWarmup", wSec > 0);
        ctx.setVariable("warmupMinLabel", wSec > 0 ? String.format(Locale.ROOT, "%.1f мин", wSec / 60.0) : "");
        ctx.setVariable("sortBy", style.sortBy().name());
        ctx.setVariable("sortDir", style.sortDir().name());
        ctx.setVariable("reportWin", win);
        ctx.setVariable("reportWindowShifted", win.shifted() && win.start() != null);
        ctx.setVariable("offsetQuery", win.shifted()
                ? ("&fromOffset=" + win.startOffsetSec() + "&toOffset=" + win.endOffsetSec()) : "");
        ctx.setVariable("title", cleanXmlChars(title(run, cfg)));
        ctx.setVariable("run", run);
        ctx.setVariable("snap", snap);
        ctx.setVariable("data", data);
        ctx.setVariable("customChecksConfig", results.getEffectiveCustomChecks(run, snap));
        ctx.setVariable("charts", charts);
        ctx.setVariable("envRows", ReportFormat.envRows(snap.env(), run.getK6Config()));
        ctx.setVariable("secSummary", cfg.show("summary"));
        ctx.setVariable("secConfig", cfg.show("config"));
        ctx.setVariable("secEnv", cfg.show("env"));
        ctx.setVariable("secSteps", cfg.show("steps"));
        ctx.setVariable("secCharts", cfg.show("charts"));
        ctx.setVariable("secGenerators", cfg.show("generators"));
        ctx.setVariable("fmt", new ReportFormat());
        ctx.setVariable("generatedAt", Instant.now());
        return cleanXmlChars(engine.process("reports/report", ctx));
    }

    private static final java.util.regex.Pattern ANSI_CSI =
            java.util.regex.Pattern.compile("\u001B\\[[0-9;?]*[ -/]*[@-~]");

    private static final String PNG_B64_PREFIX = "data:image/png;base64,";

    /**
     * Удаляет управляющие ANSI-последовательности (из stderr k6) и недопустимые в XML 1.0 кодовые точки,
     * которые иначе вызывают INVALID_CHARACTER_ERR в W3CDom / PdfRendererBuilder при генерации PDF.
     * Пропускает многомегабайтные блоки {@code data:image/png;base64,...} без посимвольного обхода и избегает копирования чистых строк.
     */
    static String cleanXmlChars(String s) {
        if (s == null || s.isEmpty()) {
            return "";
        }
        if (!needsXmlCleaning(s)) {
            return s;
        }
        StringBuilder sb = new StringBuilder(s.length());
        int pos = 0;
        while (pos < s.length()) {
            int b64Idx = s.indexOf(PNG_B64_PREFIX, pos);
            if (b64Idx < 0) {
                appendCleanedSegment(sb, s.substring(pos));
                break;
            }
            if (b64Idx > pos) {
                appendCleanedSegment(sb, s.substring(pos, b64Idx));
            }
            int dataStart = b64Idx + PNG_B64_PREFIX.length();
            int b64End = findBase64End(s, b64Idx, dataStart);
            sb.append(s, b64Idx, b64End);
            pos = b64End;
        }
        return sb.toString();
    }

    private static int findBase64End(String s, int prefixIdx, int dataStart) {
        if (prefixIdx > 0) {
            char quote = s.charAt(prefixIdx - 1);
            if (quote == '"' || quote == '\'') {
                int qEnd = s.indexOf(quote, dataStart);
                if (qEnd >= dataStart) {
                    return qEnd;
                }
            }
        }
        int i = dataStart;
        while (i < s.length()) {
            char ch = s.charAt(i);
            if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')
                    || ch == '+' || ch == '/' || ch == '=') {
                i++;
            } else {
                break;
            }
        }
        return i;
    }

    private static boolean needsXmlCleaning(String s) {
        int pos = 0;
        while (pos < s.length()) {
            int b64Idx = s.indexOf(PNG_B64_PREFIX, pos);
            int limit = b64Idx >= 0 ? b64Idx : s.length();
            for (int i = pos; i < limit; ) {
                int cp = s.codePointAt(i);
                if (cp == 0x1B || !isValidXmlCodePoint(cp)) {
                    return true;
                }
                i += Character.charCount(cp);
            }
            if (b64Idx < 0) {
                break;
            }
            pos = findBase64End(s, b64Idx, b64Idx + PNG_B64_PREFIX.length());
        }
        return false;
    }

    private static void appendCleanedSegment(StringBuilder sb, String seg) {
        String noAnsi = seg.indexOf('\u001B') >= 0 ? ANSI_CSI.matcher(seg).replaceAll("") : seg;
        for (int i = 0; i < noAnsi.length(); ) {
            int cp = noAnsi.codePointAt(i);
            i += Character.charCount(cp);
            if (isValidXmlCodePoint(cp)) {
                sb.appendCodePoint(cp);
            }
        }
    }

    private static boolean isValidXmlCodePoint(int cp) {
        return cp == 0x9 || cp == 0xA || cp == 0xD
                || (cp >= 0x20 && cp <= 0xD7FF)
                || (cp >= 0xE000 && cp <= 0xFFFD)
                || (cp >= 0x10000 && cp <= 0x10FFFF);
    }

    public byte[] renderPdf(long runId) {
        return renderPdf(runId, null, null, null, null, null, null);
    }

    public byte[] renderPdf(long runId, Boolean abs) {
        return renderPdf(runId, abs, null, null, null, null, null);
    }

    public byte[] renderPdf(long runId, Boolean abs, ChartStyle.SortBy sortBy, ChartStyle.SortDir sortDir) {
        return renderPdf(runId, abs, sortBy, sortDir, null, null, null);
    }

    public byte[] renderPdf(long runId, Boolean abs, ChartStyle.SortBy sortBy, ChartStyle.SortDir sortDir, Boolean skipWarmup) {
        return renderPdf(runId, abs, sortBy, sortDir, skipWarmup, null, null);
    }

    public byte[] renderPdf(long runId, Boolean abs, ChartStyle.SortBy sortBy, ChartStyle.SortDir sortDir,
                            Boolean skipWarmup, Long fromOffsetSec, Long toOffsetSec) {
        return renderPdf(runId, null, null, null, abs, sortBy, sortDir, skipWarmup, fromOffsetSec, toOffsetSec);
    }

    public byte[] renderPdf(long runId, ReportConfig explicitCfg, Predicate<String> extraChartFilter,
                            java.util.Set<String> allowedCategories,
                            Boolean abs, ChartStyle.SortBy sortBy, ChartStyle.SortDir sortDir,
                            Boolean skipWarmup, Long fromOffsetSec, Long toOffsetSec) {
        String html = renderHtml(runId, explicitCfg, extraChartFilter, allowedCategories, abs, sortBy, sortDir, skipWarmup, fromOffsetSec, toOffsetSec);
        boolean acquired = false;
        try {
            acquired = pdfSemaphore.tryAcquire(60, java.util.concurrent.TimeUnit.SECONDS);
            if (!acquired) {
                throw new IllegalStateException("Сервер занят формированием других PDF-отчётов, повторите попытку через несколько секунд");
            }
            var jsoup = Jsoup.parse(html);
            org.w3c.dom.Document doc = new W3CDom().fromJsoup(jsoup);
            try (ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                PdfRendererBuilder b = new PdfRendererBuilder();
                b.useFastMode();
                b.useFont(() -> font("DejaVuSans.ttf"), "DejaVu Sans", 400, PdfRendererBuilder.FontStyle.NORMAL, true);
                b.useFont(() -> font("DejaVuSans-Bold.ttf"), "DejaVu Sans", 700, PdfRendererBuilder.FontStyle.NORMAL, true);
                b.useFont(() -> font("DejaVuSans-Oblique.ttf"), "DejaVu Sans", 400, PdfRendererBuilder.FontStyle.ITALIC, true);
                b.withW3cDocument(doc, "http://localhost/");
                b.toStream(out);
                b.run();
                return out.toByteArray();
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Формирование PDF прервано", e);
        } catch (IllegalStateException e) {
            throw e;
        } catch (Exception e) {
            throw new IllegalStateException("Не удалось сформировать PDF: " + e.getMessage(), e);
        } finally {
            if (acquired) {
                pdfSemaphore.release();
            }
        }
    }

    private static InputStream font(String name) {
        return ReportService.class.getResourceAsStream("/fonts/" + name);
    }

    public String renderMarkdown(long runId) {
        return renderMarkdown(runId, null, null, null);
    }

    public String renderMarkdown(long runId, ReportConfig explicitCfg) {
        return renderMarkdown(runId, explicitCfg, null, null);
    }

    /**
     * Формирует текстовый отчёт в формате GitHub / Confluence / Jira Markdown:
     * сводная таблица параметров, вердикт и подтверждённый максимум, SLA операций, матрица ступеней,
     * кастомные проверки серверов и заключение инженера НТ.
     */
    public String renderMarkdown(long runId, ReportConfig explicitCfg, Long fromOffsetSec, Long toOffsetSec) {
        Run run = runService.get(runId);
        RunSnapshot snap = runService.snapshot(run);
        if (snap == null) {
            snap = RunSnapshot.EMPTY;
        }
        ReportConfig cfg = explicitCfg != null ? explicitCfg : ReportConfig.fromRun(run);
        Long effFrom = fromOffsetSec != null ? fromOffsetSec : (explicitCfg != null ? explicitCfg.startOffsetSec() : null);
        Long effTo = toOffsetSec != null ? toOffsetSec : (explicitCfg != null ? explicitCfg.endOffsetSec() : null);
        ReportWindow win = resolveWindow(run, effFrom, effTo);
        ResultData data = dataForWindow(run, win);
        boolean inProgress = run.getStatus() == null || !run.getStatus().isTerminal();
        var customChecksConfig = results.getEffectiveCustomChecks(run, snap);
        ReportFormat f = new ReportFormat();
        StringBuilder md = new StringBuilder(4096);

        String reportTitle = (explicitCfg != null && explicitCfg.customTitle() != null && !explicitCfg.customTitle().isBlank())
                ? explicitCfg.customTitle().strip()
                : title(run);
        md.append("# Отчёт о нагрузочном тесте: ").append(reportTitle).append("\n\n");

        Object profileObj = run.getRequest() == null ? null : run.getRequest().get("loadProfileName");
        String profileLabel = profileObj == null || profileObj.toString().isBlank() ? "Базовая нагрузка" : profileObj.toString().strip();
        String durationLabel = "—";
        Instant effEndForDur = run.getFinishedAt() != null ? run.getFinishedAt() : win.baseEnd();
        if (run.getStartedAt() != null && effEndForDur != null && !effEndForDur.isBefore(run.getStartedAt())) {
            long sec = java.time.Duration.between(run.getStartedAt(), effEndForDur).getSeconds();
            durationLabel = (sec >= 60 ? (sec / 60) + " мин " + (sec % 60) + " с" : sec + " с")
                    + (inProgress ? " (выполняется)" : "");
        }
        String endLabel = run.getFinishedAt() != null
                ? f.dt(run.getFinishedAt())
                : ("Выполняется (срез на " + f.dt(win.baseEnd()) + ")");
        String gensLabel = snap.generators() == null || snap.generators().isEmpty()
                ? "—"
                : String.join(", ", snap.generators().stream().map(g -> g.name() + " (вес " + g.weight() + ")").toList());

        md.append("| Параметр | Значение |\n");
        md.append("| --- | --- |\n");
        md.append("| Прогон | `#").append(run.getId()).append("`")
                .append(run.isBaseline() ? " **[Эталон / Baseline]**" : "").append(" |\n");
        md.append("| Статус | **").append(mdCell(f.runStatus(run.getStatus().name()))).append("** |\n");
        if (snap.script() != null) {
            String ver = snap.script().name() + " v" + snap.script().versionNumber()
                    + (snap.script().commit() != null && snap.script().commit().length() >= 8
                    ? " (`" + snap.script().commit().substring(0, 8) + "`)" : "");
            md.append("| Скрипт | ").append(mdCell(ver)).append(" |\n");
        }
        md.append("| Профиль нагрузки | ").append(mdCell(profileLabel)).append(" |\n");
        md.append("| Начало | ").append(mdCell(f.dt(run.getStartedAt()))).append(" |\n");
        md.append("| Окончание | ").append(mdCell(endLabel)).append(" |\n");
        md.append("| Длительность | ").append(mdCell(durationLabel)).append(" |\n");
        if (win.shifted() && win.start() != null) {
            md.append("| Окно отчёта | **").append(mdCell(f.dt(win.start()) + " – " + f.dt(win.end())))
                    .append("** (").append(mdCell(win.durationLabel() + " · " + win.shiftLabel())).append(") |\n");
        }
        md.append("| Генераторы | ").append(mdCell(gensLabel)).append(" |\n");
        md.append("| Отчёт сформирован | ").append(mdCell(f.dt(Instant.now()))).append(" |\n\n");

        if (inProgress) {
            md.append("> **Предварительный отчёт:** тест ещё выполняется, показатели рассчитаны на момент формирования среза.\n\n");
        }

        if (cfg.show("summary")) {
            md.append("## Итог и заключение\n\n");
            ResultData.MaxSummary max = data.maxCapacity();
            if (max != null) {
                md.append("> **").append(max.headline()).append("**\n");
                if (!max.detail().isBlank()) {
                    md.append("> ").append(max.detail()).append("\n");
                }
                md.append("\n");
            } else if (data.steps() != null && !data.steps().isEmpty()) {
                ResultData.StepRow s0 = data.steps().get(0);
                md.append("> **Статус теста:** ").append(f.status(s0.status()))
                        .append(" · средняя интенсивность: ").append(f.n(s0.totalActualRate(), 2)).append(" оп/с")
                        .append(" (план ").append(f.n(s0.totalTargetRate(), 2)).append(" оп/с)\n\n");
            }
            if (run.getConclusion() != null && !run.getConclusion().isBlank()) {
                md.append("**Вывод инженера НТ:** ").append(run.getConclusion().strip()).append("\n\n");
            }
            if (run.getConclusionComment() != null && !run.getConclusionComment().isBlank()) {
                md.append(run.getConclusionComment().strip()).append("\n\n");
            }
            if (run.getStopReason() != null && !run.getStopReason().isBlank()) {
                md.append("- **Причина остановки:** ").append(run.getStopReason()).append("\n");
            }
            if (run.isDegraded()) {
                md.append("- **Внимание:** во время теста терялась связь с генераторами; затронутые ступени помечены как недостоверные.\n");
            }
            if (!data.prometheusOk() && data.error() != null) {
                md.append("- **Ошибка метрик:** ").append(data.error()).append("\n");
            }
            if (run.getError() != null && !run.getError().isBlank()) {
                md.append("- **Ошибка прогона:** ").append(run.getError()).append("\n");
            }
            md.append("\n");
        }

        if (cfg.show("config") && snap.operations() != null) {
            md.append("## Операции и конфигурация SLA\n\n");
            md.append("| Операция | Функция | Целевая нагрузка | SLA | Допустимые ошибки |\n");
            md.append("| --- | --- | ---: | --- | ---: |\n");
            for (var o : snap.operations()) {
                if (o.enabled()) {
                    md.append("| ").append(mdCell(o.name()))
                            .append(" | `").append(mdCell(o.execFn())).append("`")
                            .append(" | ").append(mdCell(f.opTargetLabel(o, run.getK6Config())))
                            .append(" | p").append(o.slaPercentile()).append(" <= ").append(Math.round(o.slaThresholdMs())).append(" мс")
                            .append(" | ").append(String.format(Locale.ROOT, "%.2f%%", o.maxErrorPct()))
                            .append(" |\n");
                }
            }
            md.append("\n");

            if (!customChecksConfig.isEmpty()) {
                md.append("### Кастомные метрики Prometheus (SLA серверов и Автостоп)\n\n");
                md.append("| Метрика | PromQL | Порог | За ступень | Контроль |\n");
                md.append("| --- | --- | ---: | --- | --- |\n");
                for (var cc : customChecksConfig) {
                    String role = cc.roleTitle("SLA отчёта");
                    String thr = cc.observationOnly() ? "—" : cc.formatThreshold();
                    md.append("| ").append(mdCell(cc.name()))
                            .append(" | `").append(mdCell(cc.promql())).append("`")
                            .append(" | ").append(mdCell(thr))
                            .append(" | ").append(mdCell(cc.aggTitle()))
                            .append(" | ").append(mdCell(role))
                            .append(" |\n");
                }
                md.append("\n");
            }
        }

        if (cfg.show("env")) {
            var envRows = ReportFormat.envRows(snap.env(), run.getK6Config());
            if (!envRows.isEmpty()) {
                md.append("### Переменные запуска\n\n");
                md.append("| Где задана | Переменная | Значение |\n");
                md.append("| --- | --- | --- |\n");
                for (var e : envRows) {
                    md.append("| ").append(mdCell(e.scope()))
                            .append(" | `").append(mdCell(e.name())).append("`")
                            .append(" | ").append(mdCell(e.value()))
                            .append(" |\n");
                }
                md.append("\n");
            }
        }

        if (cfg.show("steps") && data.steps() != null && !data.steps().isEmpty()) {
            md.append("## Результаты по ступеням\n\n");
            md.append("| Ступень | Уровень | Окно | План, оп/с | Факт, оп/с | Худший SLA | Ошибки макс. | Статус |\n");
            md.append("| --- | ---: | --- | ---: | ---: | --- | ---: | --- |\n");
            for (ResultData.StepRow s : data.steps()) {
                md.append("| Ступень ").append(s.stepNo())
                        .append(" | ").append(f.n(s.levelPct(), 1)).append("%")
                        .append(" | ").append("NOT_RUN".equals(s.status()) ? "—" : f.time(s.windowStart()) + "–" + f.time(s.windowEnd()))
                        .append(" | ").append(f.n(s.totalTargetRate(), 2))
                        .append(" | ").append(f.n(s.totalActualRate(), 2))
                        .append(" | ").append(mdCell(s.worstSlaText()))
                        .append(" | ").append(f.n(s.maxErrorPct(), 2)).append("%")
                        .append(" | ").append("SUCCESS".equals(s.status()) ? "OK" : "**" + mdCell(f.status(s.status())) + "**")
                        .append(" |\n");
            }
            md.append("\n");

            for (ResultData.StepRow s : data.steps()) {
                md.append("### Ступень ").append(s.stepNo()).append(" — ")
                        .append(f.n(s.levelPct(), 1)).append("%: ").append(f.status(s.status())).append("\n\n");
                if (s.reasons() != null && !s.reasons().isEmpty()) {
                    for (String r : s.reasons()) {
                        md.append("- ").append(r).append("\n");
                    }
                    md.append("\n");
                }
                if (s.ops() != null && !s.ops().isEmpty()) {
                    md.append("| Операция | План, оп/с | Факт, оп/с | p50, мс | p90, мс | p95, мс | p99, мс | SLA | Ошибки, % | Dropped | Статус |\n");
                    md.append("| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | --- |\n");
                    for (ResultData.OpRow o : s.ops()) {
                        md.append("| ").append(mdCell(o.operation()))
                                .append(" | ").append(f.n(o.targetRate(), 2))
                                .append(" | ").append(f.n(o.actualRate(), 2))
                                .append(" | ").append(f.n(o.p50(), 0))
                                .append(" | ").append(f.n(o.p90(), 0))
                                .append(" | ").append(f.n(o.p95(), 0))
                                .append(" | ").append(f.n(o.p99(), 0))
                                .append(" | p").append(o.slaPercentile()).append(" <= ").append(Math.round(o.slaMs()))
                                .append(" | ").append(f.n(o.errorPct(), 2)).append(" / ").append(String.format(Locale.ROOT, "%.2f", o.maxErrorPct()))
                                .append(" | ").append(f.n(o.dropped(), 0))
                                .append(" | ").append(o.ok() ? "OK" : "**Нарушение**")
                                .append(" |\n");
                    }
                    md.append("\n");
                }
                if (s.customChecks() != null && !s.customChecks().isEmpty()) {
                    md.append("| Кастомная метрика | Факт за ступень | Порог | Контроль | Статус |\n");
                    md.append("| --- | ---: | ---: | --- | --- |\n");
                    for (ResultData.CustomMetricRow cm : s.customChecks()) {
                        String u = cm.unit() == null || cm.unit().isBlank() ? "" : " " + cm.unit();
                        String fact = cm.value() == null ? "нет данных"
                                : f.n(cm.value(), 1) + u + " [" + cm.aggShortTitle() + "]"
                                + (cm.worstSeries() == null || cm.worstSeries().isBlank() ? "" : " (" + cm.worstSeries() + ")");
                        String role = cm.observationOnly()
                                ? "Только наблюдение"
                                : (cm.stepSla() ? "SLA ступени" : "") + (cm.stepSla() && cm.autoStop() ? " + " : "") + (cm.autoStop() ? "Автостоп" : "");
                        String statusTxt = cm.dataMissing()
                                ? (cm.stepSla() ? "**нет данных (SLA)**" : "нет данных")
                                : (cm.observationOnly() ? "наблюдение" : (cm.ok() ? "OK" : "**нарушение**"));
                        md.append("| ").append(mdCell(cm.name()))
                                .append(" | ").append(mdCell(fact))
                                .append(" | ").append(mdCell(cm.thresholdText()))
                                .append(" | ").append(mdCell(role))
                                .append(" | ").append(statusTxt)
                                .append(" |\n");
                    }
                    md.append("\n");
                }
            }
        }

        if (cfg.show("generators") && data.generators() != null && !data.generators().isEmpty()) {
            md.append("## Генераторы (справочно)\n\n");
            md.append("| Генератор | Статус | Код выхода k6 | CPU макс., % | Итераций | Dropped | HTTP-запросов | Доля ошибок HTTP |\n");
            md.append("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |\n");
            for (var g : data.generators()) {
                md.append("| ").append(mdCell(g.generator()))
                        .append(" | ").append(mdCell(g.status()))
                        .append(" | ").append(g.exitCode() != null ? g.exitCode() : "—")
                        .append(" | ").append(f.n(g.cpuMax(), 0))
                        .append(" | ").append(f.n(g.iterations(), 0))
                        .append(" | ").append(f.n(g.dropped(), 0))
                        .append(" | ").append(f.n(g.httpReqs(), 0))
                        .append(" | ").append(f.n(g.httpFailedRate(), 4))
                        .append(" |\n");
            }
            md.append("\n");
        }

        return md.toString();
    }

    private static String mdCell(String s) {
        if (s == null || s.isEmpty()) {
            return "—";
        }
        return s.replace("\r", "").replace("\n", " ").replace("|", "\\|").trim();
    }
}
