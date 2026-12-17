package ru.k6lab.server.metrics;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;
import ru.k6lab.core.prom.PromQueries;
import ru.k6lab.server.settings.SettingsService;

import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Клиент HTTP API Prometheus (PromQL). Админка только читает; запись метрик делает k6 через remote write. */
@Component
public class PrometheusClient {

    public record Sample(Map<String, String> labels, double value) {
    }

    private static final Logger log = LoggerFactory.getLogger(PrometheusClient.class);
    private static final ObjectMapper MAPPER = new ObjectMapper();
    static final int SCENARIO_CHUNK_SIZE = 8;
    private static final Pattern PROMQL_RANGE_VECTOR = Pattern.compile("\\[(\\d+)([smhd])]");

    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
    private final Set<Long> highCardHttpHistRuns = Collections.synchronizedSet(new LinkedHashSet<>());
    private final Set<String> highCardHttpHistScenarios = Collections.synchronizedSet(new LinkedHashSet<>());
    private final Set<Long> highCardHttpCountRuns = Collections.synchronizedSet(new LinkedHashSet<>());
    private final Set<String> highCardHttpCountScenarios = Collections.synchronizedSet(new LinkedHashSet<>());

    /** Instant query на момент at. NaN и пустые значения отбрасываются. */
    public List<Sample> query(SettingsService.Prometheus p, String promql, Instant at) throws IOException {
        JsonNode data = call(p, "/api/v1/query", "query=" + enc(promql) + "&time=" + at.getEpochSecond() + "." + String.format("%03d", at.getNano() / 1_000_000),
                maxRangeVectorSec(promql));
        List<Sample> out = new ArrayList<>();
        JsonNode result = data.path("result");
        if (!"vector".equals(data.path("resultType").asText())) {
            if ("scalar".equals(data.path("resultType").asText()) && result.isArray() && result.size() == 2) {
                double v = parse(result.get(1).asText());
                if (Double.isFinite(v)) {
                    out.add(new Sample(Map.of(), v));
                }
            }
            return out;
        }
        for (JsonNode r : result) {
            double v = parse(r.path("value").path(1).asText());
            if (!Double.isFinite(v)) {
                continue;
            }
            Map<String, String> labels = new LinkedHashMap<>();
            r.path("metric").fields().forEachRemaining(e -> labels.put(e.getKey(), e.getValue().asText()));
            out.add(new Sample(labels, v));
        }
        return out;
    }

    /** Значение единственного ряда (или первого) либо empty, если данных нет. */
    public Optional<Double> single(SettingsService.Prometheus p, String promql, Instant at) throws IOException {
        List<Sample> s = query(p, promql, at);
        return s.isEmpty() ? Optional.empty() : Optional.of(s.get(0).value());
    }

    /** Range query: значения первого ряда по шагам (для агрегации SUT-метрик avg/max/last за ступень). */
    public List<Double> queryRange(SettingsService.Prometheus p, String promql, Instant start, Instant end, int stepSec) throws IOException {
        long spanSec = Math.max(maxRangeVectorSec(promql), end.getEpochSecond() - start.getEpochSecond());
        JsonNode data = call(p, "/api/v1/query_range", "query=" + enc(promql) + "&start=" + start.getEpochSecond() + "&end="
                + end.getEpochSecond() + "&step=" + Math.max(1, stepSec), spanSec);
        List<Double> out = new ArrayList<>();
        JsonNode result = data.path("result");
        if (result.isArray() && result.size() > 0) {
            for (JsonNode v : result.get(0).path("values")) {
                double d = parse(v.path(1).asText());
                if (Double.isFinite(d)) {
                    out.add(d);
                }
            }
        }
        return out;
    }

    /** Точка временного ряда: unix-секунды и значение. */
    public record Point(double ts, double value) {
    }

    /** Точки первого ряда запроса с временем (для агрегатов sum(...) без разбивки); NaN отбрасываются. */
    public List<Point> rangePoints(SettingsService.Prometheus p, String promql, Instant start, Instant end, int stepSec) throws IOException {
        long spanSec = Math.max(maxRangeVectorSec(promql), end.getEpochSecond() - start.getEpochSecond());
        JsonNode data = call(p, "/api/v1/query_range", "query=" + enc(promql) + "&start=" + start.getEpochSecond() + "&end="
                + end.getEpochSecond() + "&step=" + Math.max(1, stepSec), spanSec);
        List<Point> out = new ArrayList<>();
        JsonNode result = data.path("result");
        if (result.isArray() && result.size() > 0) {
            for (JsonNode v : result.get(0).path("values")) {
                double d = parse(v.path(1).asText());
                if (Double.isFinite(d)) {
                    out.add(new Point(v.path(0).asDouble(), d));
                }
            }
        }
        return out;
    }

    /** Range query с разбивкой по метке scenario: все точки каждого ряда (NaN отбрасываются). */
    public Map<String, List<Point>> rangeByScenario(SettingsService.Prometheus p, String promql, Instant start, Instant end,
                                                    int stepSec) throws IOException {
        long spanSec = Math.max(maxRangeVectorSec(promql), end.getEpochSecond() - start.getEpochSecond());
        JsonNode data = call(p, "/api/v1/query_range", "query=" + enc(promql) + "&start=" + start.getEpochSecond() + "&end="
                + end.getEpochSecond() + "&step=" + Math.max(1, stepSec), spanSec);
        Map<String, List<Point>> out = new LinkedHashMap<>();
        for (JsonNode r : data.path("result")) {
            String sc = r.path("metric").path("scenario").asText(null);
            if (sc == null) {
                continue;
            }
            List<Point> pts = new ArrayList<>();
            for (JsonNode v : r.path("values")) {
                double d = parse(v.path(1).asText());
                if (Double.isFinite(d)) {
                    pts.add(new Point(v.path(0).asDouble(), d));
                }
            }
            out.put(sc, pts);
        }
        return out;
    }

    /** Ряд произвольного запроса: метки (без __name__) и точки. */
    public record Series(Map<String, String> labels, List<Point> points) {

        /** Метки одной строкой «k=v, k2=v2»; у ряда без меток - «значение». */
        public String labelText() {
            if (labels.isEmpty()) {
                return "значение";
            }
            List<String> parts = new ArrayList<>();
            labels.forEach((k, v) -> parts.add(k + "=" + v));
            return String.join(", ", parts);
        }
    }

    /** Все ряды произвольного запроса с метками. Для своих графиков отчёта, где PromQL вводит пользователь. */
    public List<Series> rangeSeries(SettingsService.Prometheus p, String promql, Instant start, Instant end, int stepSec) throws IOException {
        long spanSec = Math.max(maxRangeVectorSec(promql), end.getEpochSecond() - start.getEpochSecond());
        JsonNode data = call(p, "/api/v1/query_range", "query=" + enc(promql) + "&start=" + start.getEpochSecond() + "&end="
                + end.getEpochSecond() + "&step=" + Math.max(1, stepSec), spanSec);
        List<Series> out = new ArrayList<>();
        for (JsonNode r : data.path("result")) {
            Map<String, String> labels = new LinkedHashMap<>();
            r.path("metric").fields().forEachRemaining(e -> {
                if (!"__name__".equals(e.getKey())) {
                    labels.put(e.getKey(), e.getValue().asText());
                }
            });
            List<Point> pts = new ArrayList<>();
            for (JsonNode v : r.path("values")) {
                double d = parse(v.path(1).asText());
                if (Double.isFinite(d)) {
                    pts.add(new Point(v.path(0).asDouble(), d));
                }
            }
            if (!pts.isEmpty()) {
                out.add(new Series(labels, pts));
            }
        }
        return out;
    }

    /** Время первой точки запроса на отрезке (по шагам); empty, если данных ещё нет. Шаг растёт с длиной отрезка, чтобы не превысить лимит точек. */
    public Optional<Instant> firstTimestamp(SettingsService.Prometheus p, String promql, Instant start, Instant end) throws IOException {
        long range = Math.max(1, end.getEpochSecond() - start.getEpochSecond());
        // шаг в секунду, пока отрезок короткий: по этой точке привязывается шкала запуска, грубый шаг сдвигал бы её позже реального начала
        int step = (int) Math.max(1, range / 2000);
        JsonNode data = call(p, "/api/v1/query_range", "query=" + enc(promql) + "&start=" + start.getEpochSecond() + "&end="
                + end.getEpochSecond() + "&step=" + step, range);
        double best = Double.MAX_VALUE;
        for (JsonNode r : data.path("result")) {
            for (JsonNode v : r.path("values")) {
                if (Double.isFinite(parse(v.path(1).asText()))) {
                    best = Math.min(best, v.path(0).asDouble());
                    break;
                }
            }
        }
        return best == Double.MAX_VALUE ? Optional.empty() : Optional.of(Instant.ofEpochSecond((long) best));
    }

    /** Список имён доступных метрик Prometheus (для подсказок в конструкторе графиков). */
    public List<String> metricNames(SettingsService.Prometheus p) throws IOException {
        JsonNode data = call(p, "/api/v1/label/__name__/values", "");
        List<String> out = new ArrayList<>();
        if (data.isArray()) {
            for (JsonNode n : data) {
                String s = n.asText("");
                if (!s.isEmpty()) {
                    out.add(s);
                }
            }
        }
        return out;
    }

    /** Список имён меток Prometheus (опционально для конкретной метрики). */
    public List<String> labelNames(SettingsService.Prometheus p, String metric) throws IOException {
        String q = (metric != null && !metric.isBlank() && metric.matches("^[a-zA-Z_:][a-zA-Z0-9_:]*$"))
                ? "match[]=" + enc("{" + "__name__=\"" + metric.trim() + "\"}")
                : "";
        JsonNode data = call(p, "/api/v1/labels", q);
        List<String> out = new ArrayList<>();
        if (data.isArray()) {
            for (JsonNode n : data) {
                String s = n.asText("");
                if (!s.isEmpty() && !"__name__".equals(s)) {
                    out.add(s);
                }
            }
        }
        return out;
    }

    /** Доступность и права: тривиальный запрос. */
    public void ping(SettingsService.Prometheus p) throws IOException {
        call(p, "/api/v1/query", "query=1");
    }

    /** Instant query с разбивкой по метке scenario. */
    public Map<String, Double> queryByScenario(SettingsService.Prometheus p, String promql, Instant at) throws IOException {
        Map<String, Double> out = new LinkedHashMap<>();
        for (Sample s : query(p, promql, at)) {
            String sc = s.labels().get("scenario");
            if (sc != null) {
                out.put(sc, s.value());
            }
        }
        return out;
    }

    /**
     * Определяет ошибку превышения лимита числа временных рядов / сэмплов в VictoriaMetrics и Prometheus
     * (например HTTP 422 «the number of matching timeseries exceeds 300000; ... -search.max* at vmselect»).
     */
    public static boolean isSeriesLimitError(Throwable e) {
        Throwable cur = e;
        int depth = 0;
        while (cur != null && depth++ < 10) {
            String m = cur.getMessage();
            if (m != null && !m.isEmpty()) {
                String low = m.toLowerCase(Locale.ROOT);
                if (low.contains("exceeds")
                        || low.contains("maxuniquetimeseries")
                        || low.contains("maxtimeseries")
                        || low.contains("search.max")
                        || low.contains("series limit")
                        || low.contains("samples limit")
                        || low.contains("too many timeseries")
                        || low.contains("too many series")
                        || low.contains("load too many samples")
                        || ((low.contains("422 ") || low.contains("http 422"))
                        && (low.contains("search") || low.contains("timeseries") || low.contains("metricids")))) {
                    return true;
                }
            }
            cur = cur.getCause() == cur ? null : cur.getCause();
        }
        return false;
    }

    static <T> void markBounded(Set<T> set, T key, int cap) {
        synchronized (set) {
            if (set.contains(key)) {
                return;
            }
            while (set.size() >= cap) {
                var it = set.iterator();
                if (!it.hasNext()) {
                    break;
                }
                it.next();
                it.remove();
            }
            set.add(key);
        }
    }

    private static List<String> cleanScenarios(Collection<String> scenarios) {
        if (scenarios == null || scenarios.isEmpty()) {
            return List.of();
        }
        return scenarios.stream().filter(s -> s != null && !s.isBlank()).distinct().toList();
    }

    private static List<List<String>> chunkScenarios(List<String> ops, int chunkSize) {
        List<List<String>> chunks = new ArrayList<>();
        for (int i = 0; i < ops.size(); i += chunkSize) {
            chunks.add(ops.subList(i, Math.min(ops.size(), i + chunkSize)));
        }
        return chunks;
    }

    /**
     * Перцентили времени отклика по операциям (instant query) с автоматическим обходом лимита 300 000 серий VictoriaMetrics:
     * при ошибке 422 на {@code http_req_duration_bucket} бьёт операции на пачки по 8 ({@code scenario=~"op1|op2|..."}), а для операций,
     * которые сами по себе превышают лимит, использует уже полученную низкокардинальную {@code iteration_duration}.
     */
    public Map<String, Double> queryPercentilesByScenario(SettingsService.Prometheus p, PromQueries.Names n, boolean helper,
                                                          int percentile, long runId, long rangeSec,
                                                          Collection<String> scenarios, Instant at) throws IOException {
        return queryPercentilesByScenario(p, n, helper, percentile, runId, rangeSec, scenarios, at, null);
    }

    public Map<String, Double> queryPercentilesByScenario(SettingsService.Prometheus p, PromQueries.Names n, boolean helper,
                                                          int percentile, long runId, long rangeSec,
                                                          Collection<String> scenarios, Instant at,
                                                          Map<String, Double> iterFallback) throws IOException {
        if (helper) {
            return queryByScenario(p, PromQueries.percentileMs(n, true, percentile, runId, rangeSec), at);
        }
        if (!highCardHttpHistRuns.contains(runId)) {
            try {
                if (iterFallback != null) {
                    Map<String, Double> httpOnly = queryByScenario(p, PromQueries.httpPercentileMs(n, percentile, runId, null, rangeSec), at);
                    Map<String, Double> merged = new LinkedHashMap<>(iterFallback);
                    merged.putAll(httpOnly);
                    return merged;
                }
                return queryByScenario(p, PromQueries.percentileMs(n, false, percentile, runId, rangeSec), at);
            } catch (IOException e) {
                if (!isSeriesLimitError(e)) {
                    throw e;
                }
                markBounded(highCardHttpHistRuns, runId, 512);
                List<String> ops = cleanScenarios(scenarios);
                if (ops.size() <= 1) {
                    ops.forEach(sc -> markBounded(highCardHttpHistScenarios, runId + ":" + sc, 2048));
                }
                log.warn("Run {}: гистограмма {} превысила лимит числа серий Prometheus/VictoriaMetrics ({}) — переключение на пакетный запрос / iteration_duration",
                        runId, n.httpReqDuration(), e.getMessage());
            }
        }
        Map<String, Double> out = new LinkedHashMap<>(iterFallback != null
                ? iterFallback
                : queryByScenario(p, PromQueries.iterationPercentileMs(n, percentile, runId, rangeSec), at));
        List<String> ops = cleanScenarios(scenarios).stream()
                .filter(sc -> !highCardHttpHistScenarios.contains(runId + ":" + sc))
                .toList();
        for (List<String> chunk : chunkScenarios(ops, SCENARIO_CHUNK_SIZE)) {
            try {
                out.putAll(queryByScenario(p, PromQueries.httpPercentileMsForScenarios(n, percentile, runId, chunk, rangeSec), at));
            } catch (IOException chunkEx) {
                if (!isSeriesLimitError(chunkEx)) {
                    throw chunkEx;
                }
                if (chunk.size() == 1) {
                    markBounded(highCardHttpHistScenarios, runId + ":" + chunk.get(0), 2048);
                } else {
                    for (String sc : chunk) {
                        String scKey = runId + ":" + sc;
                        if (highCardHttpHistScenarios.contains(scKey)) {
                            continue;
                        }
                        try {
                            out.putAll(queryByScenario(p, PromQueries.httpPercentileMs(n, percentile, runId, sc, rangeSec), at));
                        } catch (IOException scEx) {
                            if (!isSeriesLimitError(scEx)) {
                                throw scEx;
                            }
                            markBounded(highCardHttpHistScenarios, scKey, 2048);
                        }
                    }
                }
            }
        }
        return out;
    }

    /** Перцентили времени отклика по операциям (range query) с пакетным обходом лимита серий VictoriaMetrics. */
    public Map<String, List<Point>> rangePercentilesByScenario(SettingsService.Prometheus p, PromQueries.Names n, boolean helper,
                                                               int percentile, long runId, long windowSec,
                                                               Collection<String> scenarios,
                                                               Instant start, Instant end, int stepSec) throws IOException {
        return rangePercentilesByScenario(p, n, helper, percentile, runId, windowSec, scenarios, start, end, stepSec, null);
    }

    public Map<String, List<Point>> rangePercentilesByScenario(SettingsService.Prometheus p, PromQueries.Names n, boolean helper,
                                                               int percentile, long runId, long windowSec,
                                                               Collection<String> scenarios,
                                                               Instant start, Instant end, int stepSec,
                                                               Map<String, List<Point>> iterFallback) throws IOException {
        if (helper) {
            return rangeByScenario(p, PromQueries.percentileMs(n, true, percentile, runId, windowSec), start, end, stepSec);
        }
        if (!highCardHttpHistRuns.contains(runId)) {
            try {
                if (iterFallback != null) {
                    Map<String, List<Point>> httpOnly = rangeByScenario(
                            p, PromQueries.httpPercentileMs(n, percentile, runId, null, windowSec), start, end, stepSec);
                    return mergeRangeSeriesWithFallback(iterFallback, httpOnly);
                }
                return rangeByScenario(p, PromQueries.percentileMs(n, false, percentile, runId, windowSec), start, end, stepSec);
            } catch (IOException e) {
                if (!isSeriesLimitError(e)) {
                    throw e;
                }
                markBounded(highCardHttpHistRuns, runId, 512);
                List<String> ops = cleanScenarios(scenarios);
                if (ops.size() <= 1) {
                    ops.forEach(sc -> markBounded(highCardHttpHistScenarios, runId + ":" + sc, 2048));
                }
                log.warn("Run {}: range-запрос {} превысил лимит серий Prometheus/VictoriaMetrics ({}) — переключение на пакетный запрос / iteration_duration",
                        runId, n.httpReqDuration(), e.getMessage());
            }
        }
        Map<String, List<Point>> baseIter = iterFallback != null
                ? iterFallback
                : rangeByScenario(p, PromQueries.iterationPercentileMs(n, percentile, runId, windowSec), start, end, stepSec);
        Map<String, List<Point>> httpChunks = new LinkedHashMap<>();
        List<String> ops = cleanScenarios(scenarios).stream()
                .filter(sc -> !highCardHttpHistScenarios.contains(runId + ":" + sc))
                .toList();
        for (List<String> chunk : chunkScenarios(ops, SCENARIO_CHUNK_SIZE)) {
            try {
                httpChunks.putAll(rangeByScenario(p, PromQueries.httpPercentileMsForScenarios(n, percentile, runId, chunk, windowSec), start, end, stepSec));
            } catch (IOException chunkEx) {
                if (!isSeriesLimitError(chunkEx)) {
                    throw chunkEx;
                }
                if (chunk.size() == 1) {
                    markBounded(highCardHttpHistScenarios, runId + ":" + chunk.get(0), 2048);
                } else {
                    for (String sc : chunk) {
                        String scKey = runId + ":" + sc;
                        if (highCardHttpHistScenarios.contains(scKey)) {
                            continue;
                        }
                        try {
                            httpChunks.putAll(rangeByScenario(p, PromQueries.httpPercentileMs(n, percentile, runId, sc, windowSec), start, end, stepSec));
                        } catch (IOException scEx) {
                            if (!isSeriesLimitError(scEx)) {
                                throw scEx;
                            }
                            markBounded(highCardHttpHistScenarios, scKey, 2048);
                        }
                    }
                }
            }
        }
        return mergeRangeSeriesWithFallback(baseIter, httpChunks);
    }

    private static Map<String, List<Point>> mergeRangeSeriesWithFallback(Map<String, List<Point>> fallback,
                                                                         Map<String, List<Point>> primary) {
        Map<String, List<Point>> out = new LinkedHashMap<>(fallback);
        for (Map.Entry<String, List<Point>> e : primary.entrySet()) {
            String sc = e.getKey();
            List<Point> primPts = e.getValue();
            List<Point> fbPts = fallback.get(sc);
            if (fbPts == null || fbPts.isEmpty()) {
                out.put(sc, primPts);
                continue;
            }
            if (primPts == null || primPts.isEmpty()) {
                continue;
            }
            Map<Long, Point> byTs = new java.util.TreeMap<>();
            for (Point pt : fbPts) {
                byTs.put((long) pt.ts(), pt);
            }
            for (Point pt : primPts) {
                byTs.put((long) pt.ts(), pt);
            }
            out.put(sc, List.copyOf(byTs.values()));
        }
        return out;
    }

    /** Процент ошибок HTTP по операциям (instant query) с пакетным обходом лимита серий на http_req_duration_count (без ложного http_req_failed_rate). */
    public Map<String, Double> queryHttpErrorPctByScenario(SettingsService.Prometheus p, PromQueries.Names n, long runId,
                                                           long rangeSec, Collection<String> scenarios, Instant at) throws IOException {
        if (!highCardHttpCountRuns.contains(runId)) {
            try {
                return queryByScenario(p, PromQueries.errorPct(n, PromQueries.FailureSource.HTTP, runId, rangeSec), at);
            } catch (IOException e) {
                if (!isSeriesLimitError(e)) {
                    throw e;
                }
                markBounded(highCardHttpCountRuns, runId, 512);
                List<String> ops = cleanScenarios(scenarios);
                if (ops.size() <= 1) {
                    ops.forEach(sc -> markBounded(highCardHttpCountScenarios, runId + ":" + sc, 2048));
                }
                log.warn("Run {}: счётчик ошибок {} превысил лимит серий Prometheus/VictoriaMetrics ({}) — переключение на пакетный запрос",
                        runId, n.httpReqDuration(), e.getMessage());
            }
        }
        Map<String, Double> out = new LinkedHashMap<>();
        List<String> ops = cleanScenarios(scenarios).stream()
                .filter(sc -> !highCardHttpCountScenarios.contains(runId + ":" + sc))
                .toList();
        for (List<String> chunk : chunkScenarios(ops, SCENARIO_CHUNK_SIZE)) {
            try {
                out.putAll(queryByScenario(p, PromQueries.httpErrorPctForScenarios(n, runId, chunk, rangeSec), at));
            } catch (IOException chunkEx) {
                if (!isSeriesLimitError(chunkEx)) {
                    throw chunkEx;
                }
                if (chunk.size() == 1) {
                    markBounded(highCardHttpCountScenarios, runId + ":" + chunk.get(0), 2048);
                } else {
                    for (String sc : chunk) {
                        String scKey = runId + ":" + sc;
                        if (highCardHttpCountScenarios.contains(scKey)) {
                            continue;
                        }
                        try {
                            out.putAll(queryByScenario(p, PromQueries.httpErrorPctForScenario(n, runId, sc, rangeSec), at));
                        } catch (IOException scEx) {
                            if (!isSeriesLimitError(scEx)) {
                                throw scEx;
                            }
                            markBounded(highCardHttpCountScenarios, scKey, 2048);
                        }
                    }
                }
            }
        }
        return out;
    }

    /** Процент ошибок HTTP по операциям (range query) с пакетным обходом лимита серий на http_req_duration_count (без ложного http_req_failed_rate). */
    public Map<String, List<Point>> rangeHttpErrorPctByScenario(SettingsService.Prometheus p, PromQueries.Names n, long runId,
                                                                long windowSec, Collection<String> scenarios,
                                                                Instant start, Instant end, int stepSec) throws IOException {
        if (!highCardHttpCountRuns.contains(runId)) {
            try {
                return rangeByScenario(p, PromQueries.errorPct(n, PromQueries.FailureSource.HTTP, runId, windowSec), start, end, stepSec);
            } catch (IOException e) {
                if (!isSeriesLimitError(e)) {
                    throw e;
                }
                markBounded(highCardHttpCountRuns, runId, 512);
                List<String> ops = cleanScenarios(scenarios);
                if (ops.size() <= 1) {
                    ops.forEach(sc -> markBounded(highCardHttpCountScenarios, runId + ":" + sc, 2048));
                }
                log.warn("Run {}: range-счётчик ошибок {} превысил лимит серий Prometheus/VictoriaMetrics ({}) — переключение на пакетный запрос",
                        runId, n.httpReqDuration(), e.getMessage());
            }
        }
        Map<String, List<Point>> out = new LinkedHashMap<>();
        List<String> ops = cleanScenarios(scenarios).stream()
                .filter(sc -> !highCardHttpCountScenarios.contains(runId + ":" + sc))
                .toList();
        for (List<String> chunk : chunkScenarios(ops, SCENARIO_CHUNK_SIZE)) {
            try {
                out.putAll(rangeByScenario(p, PromQueries.httpErrorPctForScenarios(n, runId, chunk, windowSec), start, end, stepSec));
            } catch (IOException chunkEx) {
                if (!isSeriesLimitError(chunkEx)) {
                    throw chunkEx;
                }
                if (chunk.size() == 1) {
                    markBounded(highCardHttpCountScenarios, runId + ":" + chunk.get(0), 2048);
                } else {
                    for (String sc : chunk) {
                        String scKey = runId + ":" + sc;
                        if (highCardHttpCountScenarios.contains(scKey)) {
                            continue;
                        }
                        try {
                            out.putAll(rangeByScenario(p, PromQueries.httpErrorPctForScenario(n, runId, sc, windowSec), start, end, stepSec));
                        } catch (IOException scEx) {
                            if (!isSeriesLimitError(scEx)) {
                                throw scEx;
                            }
                            markBounded(highCardHttpCountScenarios, scKey, 2048);
                        }
                    }
                }
            }
        }
        return out;
    }

    /** Вычисляет наибольшее окно range-вектора [Ns|Nm|Nh|Nd] в PromQL для масштабирования HTTP timeout. */
    static long maxRangeVectorSec(String promql) {
        if (promql == null || promql.indexOf('[') < 0) {
            return 0L;
        }
        long max = 0L;
        Matcher m = PROMQL_RANGE_VECTOR.matcher(promql);
        while (m.find()) {
            try {
                long num = Long.parseLong(m.group(1));
                long mult = switch (m.group(2)) {
                    case "m" -> 60L;
                    case "h" -> 3600L;
                    case "d" -> 86400L;
                    default -> 1L;
                };
                max = Math.max(max, num * mult);
            } catch (NumberFormatException ignored) {
            }
        }
        return max;
    }

    /** Масштабирует HTTP timeout от ширины запрашиваемого окна: 15 с для live (<= 120 с), до 45 с для окон >= 3600 с. */
    static Duration timeoutForWindowSec(long windowSec) {
        if (windowSec <= 120L) {
            return Duration.ofSeconds(15);
        }
        if (windowSec >= 3600L) {
            return Duration.ofSeconds(45);
        }
        long scaled = 15L + Math.round(30.0 * (windowSec - 120L) / (3600.0 - 120.0));
        return Duration.ofSeconds(Math.max(15L, Math.min(45L, scaled)));
    }

    private JsonNode call(SettingsService.Prometheus p, String path, String query) throws IOException {
        return call(p, path, query, 0L);
    }

    private JsonNode call(SettingsService.Prometheus p, String path, String query, long windowSec) throws IOException {
        if (p.queryUrl() == null || p.queryUrl().isBlank()) {
            throw new IOException("URL запросов Prometheus не задан (или выбранный источник Prometheus удалён)");
        }
        String base = normalize(p.queryUrl());
        Duration reqTimeout = timeoutForWindowSec(windowSec);
        boolean usePost = query != null && !query.isEmpty() && (path.endsWith("/query") || path.endsWith("/query_range"));
        HttpRequest.Builder b;
        if (usePost) {
            // POST form-urlencoded не упирается в лимит длины URL (414 URI Too Long) на сложных Grafana/кастомных запросах
            b = HttpRequest.newBuilder(URI.create(base + path))
                    .timeout(reqTimeout)
                    .header("Content-Type", "application/x-www-form-urlencoded")
                    .POST(HttpRequest.BodyPublishers.ofString(query, StandardCharsets.UTF_8));
        } else {
            String uri = query == null || query.isEmpty() ? base + path : base + path + "?" + query;
            b = HttpRequest.newBuilder(URI.create(uri)).timeout(reqTimeout).GET();
        }
        p.authHeaders().forEach(b::header);
        try {
            HttpResponse<String> r = http.send(b.build(), HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
            if (r.statusCode() == 401 || r.statusCode() == 403) {
                throw new IOException("Prometheus отклонил запрос (HTTP " + r.statusCode() + "): проверьте аутентификацию");
            }
            String body = r.body() == null ? "" : r.body();
            JsonNode root;
            try {
                root = MAPPER.readTree(body);
            } catch (IOException parseEx) {
                String snippet = body.replaceAll("\\s+", " ").trim();
                if (snippet.length() > 160) {
                    snippet = snippet.substring(0, 160) + "…";
                }
                throw new IOException("Prometheus вернул не-JSON (HTTP " + r.statusCode() + "): " + snippet, parseEx);
            }
            if (!"success".equals(root.path("status").asText())) {
                throw new IOException("Prometheus: " + root.path("errorType").asText() + " " + root.path("error").asText("HTTP " + r.statusCode()));
            }
            return root.path("data");
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IOException("Запрос к Prometheus прерван", e);
        }
    }

    /** Базовый URL: без хвостового / и без /api/v1/... */
    static String normalize(String url) {
        String u = url.trim();
        int i = u.indexOf("/api/v1");
        if (i >= 0) {
            u = u.substring(0, i);
        }
        while (u.endsWith("/")) {
            u = u.substring(0, u.length() - 1);
        }
        return u;
    }

    private static String enc(String s) {
        return URLEncoder.encode(s, StandardCharsets.UTF_8);
    }

    private static double parse(String s) {
        try {
            return Double.parseDouble(s);
        } catch (NumberFormatException e) {
            return Double.NaN;
        }
    }
}
