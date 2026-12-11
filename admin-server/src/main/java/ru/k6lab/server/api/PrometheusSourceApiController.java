package ru.k6lab.server.api;

import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import ru.k6lab.server.metrics.PrometheusClient;
import ru.k6lab.server.metrics.PrometheusSources;
import ru.k6lab.server.settings.SettingsService;

import java.io.IOException;
import java.security.Principal;
import java.util.LinkedHashMap;
import java.util.Map;

/** Администрирование дополнительных источников Prometheus (только чтение PromQL). */
@RestController
@RequestMapping("/api/v1/settings/prometheus-sources")
@PreAuthorize("hasRole('ADMIN')")
public class PrometheusSourceApiController {

    private final PrometheusSources sources;
    private final PrometheusClient prom;

    public PrometheusSourceApiController(PrometheusSources sources, PrometheusClient prom) {
        this.sources = sources;
        this.prom = prom;
    }

    public record SourcePayload(Long id, String name, String queryUrl, String authType, String user, String secret) {
    }

    @GetMapping
    public Map<String, Object> list() {
        return Map.of("items", sources.list().stream().map(PrometheusSources::dto).toList());
    }

    @PostMapping
    public Map<String, Object> save(@RequestBody SourcePayload req, Principal user) {
        PrometheusSources.Source s = sources.save(req.id(), req.name(), req.queryUrl(), authType(req.authType()), req.user(), req.secret(),
                user == null ? "system" : user.getName());
        return Map.of("ok", true, "source", PrometheusSources.dto(s), "items", sources.list().stream().map(PrometheusSources::dto).toList());
    }

    @PostMapping("/{id}/delete")
    public Map<String, Object> delete(@PathVariable long id) {
        boolean removed = sources.delete(id);
        return Map.of("ok", removed, "items", sources.list().stream().map(PrometheusSources::dto).toList());
    }

    /**
     * Проверка подключения: по введённым в форме параметрам (до сохранения). Пустой секрет у существующего источника -
     * берётся сохранённый. id = 0 без URL - проверка основного Prometheus.
     */
    @PostMapping("/test")
    public Map<String, Object> test(@RequestBody SourcePayload req) {
        SettingsService.Prometheus p;
        String url = req.queryUrl() == null ? "" : req.queryUrl().strip();
        if (url.isEmpty()) {
            p = sources.resolve(req.id());
        } else {
            SettingsService.AuthType t = authType(req.authType());
            String secret = req.secret();
            if ((secret == null || secret.isEmpty()) && req.id() != null && req.id() > 0 && t != SettingsService.AuthType.NONE) {
                secret = sources.resolve(req.id()).secret();
            }
            p = new SettingsService.Prometheus(null, url, t, req.user() == null ? null : req.user().strip(), secret);
        }
        long t0 = System.nanoTime();
        Map<String, Object> out = new LinkedHashMap<>();
        try {
            prom.ping(p);
            int metrics = prom.metricNames(p).size();
            out.put("ok", true);
            out.put("metrics", metrics);
            out.put("elapsedMs", Math.max(1, (System.nanoTime() - t0) / 1_000_000L));
            out.put("message", "Подключение успешно: метрик " + metrics);
        } catch (IOException | RuntimeException e) {
            out.put("ok", false);
            out.put("error", e.getMessage() == null ? e.toString() : e.getMessage());
        }
        return out;
    }

    static SettingsService.AuthType authType(String s) {
        if ("BASIC".equalsIgnoreCase(s)) {
            return SettingsService.AuthType.BASIC;
        }
        if ("BEARER".equalsIgnoreCase(s)) {
            return SettingsService.AuthType.BEARER;
        }
        return SettingsService.AuthType.NONE;
    }
}
