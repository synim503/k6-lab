package ru.k6lab.server.api;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import ru.k6lab.server.metrics.PrometheusClient;
import ru.k6lab.server.metrics.PrometheusSources;
import ru.k6lab.server.result.ChartVariableStore;
import ru.k6lab.server.result.CustomChartService;
import ru.k6lab.server.run.Run;
import ru.k6lab.server.run.RunService;

import java.io.IOException;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Глобальный REST API автодополнения и живой проверки PromQL для всех разделов интерфейса.
 * Параметр sourceId выбирает источник Prometheus (пусто - основной).
 */
@RestController
@RequestMapping("/api/v1/prometheus")
public class PrometheusApiController {

    private final PrometheusClient prom;
    private final PrometheusSources sources;
    private final ChartVariableStore variables;
    private final RunService runs;

    public PrometheusApiController(PrometheusClient prom, PrometheusSources sources,
                                   ChartVariableStore variables, RunService runs) {
        this.prom = prom;
        this.sources = sources;
        this.variables = variables;
        this.runs = runs;
    }

    public record TestQueryPayload(String promql, Long scriptId, Long rangeSec, Map<String, String> vars, Long sourceId) {
    }

    /** Источники для выпадающих списков: основной + добавленные в настройках. */
    @GetMapping("/sources")
    public Map<String, Object> sources() {
        return Map.of("items", sources.options());
    }

    @GetMapping("/metrics")
    public Map<String, Object> metrics(@RequestParam(required = false) Long sourceId) {
        var p = sources.resolve(sourceId);
        if (!p.queryable()) {
            return Map.of("ok", false, "configured", false, "metrics", List.of(), "error", notConfigured(sourceId));
        }
        try {
            List<String> names = prom.metricNames(p).stream().sorted().limit(5000).toList();
            return Map.of("ok", true, "configured", true, "metrics", names);
        } catch (IOException e) {
            return Map.of("ok", false, "configured", true, "metrics", List.of(), "error", String.valueOf(e.getMessage()));
        }
    }

    @GetMapping("/labels")
    public Map<String, Object> labels(@RequestParam(required = false) String metric, @RequestParam(required = false) Long sourceId) {
        var p = sources.resolve(sourceId);
        if (!p.queryable()) {
            return Map.of("ok", false, "configured", false, "labels", List.of());
        }
        try {
            List<String> names = prom.labelNames(p, metric).stream().sorted().limit(1000).toList();
            return Map.of("ok", true, "configured", true, "labels", names);
        } catch (IOException e) {
            return Map.of("ok", false, "configured", true, "labels", List.of(), "error", String.valueOf(e.getMessage()));
        }
    }

    @PostMapping("/test-query")
    public Map<String, Object> testQuery(@RequestBody TestQueryPayload req) {
        String raw = req != null && req.promql() != null ? req.promql().strip() : "";
        if (raw.isEmpty()) {
            return Map.of("ok", false, "error", "Введите выражение PromQL");
        }
        var p = sources.resolve(req.sourceId());
        if (!p.queryable()) {
            return Map.of("ok", false, "error", notConfigured(req.sourceId()));
        }
        Map<String, String> mergedVars = new LinkedHashMap<>();
        long runId = 0L;
        if (req.scriptId() != null) {
            mergedVars.putAll(variables.map(req.scriptId()));
            List<Run> recent = runs.search(req.scriptId(), null, 1);
            if (!recent.isEmpty()) {
                runId = recent.get(0).getId();
            }
        }
        if (req.vars() != null) {
            req.vars().forEach((k, v) -> {
                if (k != null && v != null) {
                    mergedVars.put(k, v);
                }
            });
        }
        long rangeSec = req.rangeSec() != null && req.rangeSec() > 0 ? req.rangeSec() : 60L;
        String expanded = CustomChartService.expandQuery(raw, runId, rangeSec, mergedVars);
        try {
            List<PrometheusClient.Sample> samples = prom.query(p, expanded, Instant.now());
            List<Map<String, Object>> outSamples = new ArrayList<>(Math.min(samples.size(), 25));
            for (int i = 0; i < Math.min(samples.size(), 25); i++) {
                PrometheusClient.Sample s = samples.get(i);
                Map<String, Object> sm = new LinkedHashMap<>();
                sm.put("labels", s.labels());
                sm.put("value", Double.isFinite(s.value()) ? s.value() : null);
                outSamples.add(sm);
            }
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("ok", true);
            out.put("query", expanded);
            out.put("count", samples.size());
            out.put("samples", outSamples);
            out.put("source", sources.name(req.sourceId()));
            return out;
        } catch (IOException e) {
            return Map.of("ok", false, "query", expanded, "error", e.getMessage() != null ? e.getMessage() : "Ошибка запроса Prometheus");
        }
    }

    private String notConfigured(Long sourceId) {
        return sourceId == null || sourceId <= 0
                ? "URL запросов основного Prometheus не настроен в Администрирование → Настройки"
                : "Источник Prometheus «" + sources.name(sourceId) + "» не найден или без URL — выберите другой";
    }
}
