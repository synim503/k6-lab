package ru.k6lab.server.metrics;

import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Service;
import ru.k6lab.server.audit.AuditService;
import ru.k6lab.server.common.SecretCipher;
import ru.k6lab.server.settings.SettingsService;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Источники Prometheus для PromQL. Основной (id = null) - из настроек, туда же k6 пишет метрики (remote write);
 * дополнительные хранятся в таблице prometheus_source и используются только на чтение: графики отчёта,
 * кастомные проверки SLA/автостопа, автопроверки расписания, автодополнение и проверка запросов.
 */
@Service
public class PrometheusSources {

    public static final String MAIN_NAME = "Основной";

    /** Источник без секрета (для API и UI). */
    public record Source(long id, String name, String queryUrl, SettingsService.AuthType authType, String user, boolean hasSecret) {
    }

    /** Пункт выпадающего списка: id = null - основной Prometheus. */
    public record Option(Long id, String name, String queryUrl, boolean main, boolean queryable) {
    }

    private record Row(Source source, byte[] secret) {
    }

    private record CachedSource(String name, SettingsService.Prometheus resolved) {
        static CachedSource missing(long id) {
            return new CachedSource(
                    "удалённый источник #" + id,
                    new SettingsService.Prometheus(null, null, SettingsService.AuthType.NONE, null, null)
            );
        }
    }

    private static final int MAX_CACHE_ENTRIES = 1024;

    private static final RowMapper<Row> ROWS = (rs, n) -> {
        SettingsService.AuthType t;
        try {
            t = SettingsService.AuthType.valueOf(rs.getString("auth_type"));
        } catch (IllegalArgumentException | NullPointerException e) {
            t = SettingsService.AuthType.NONE;
        }
        byte[] secret = rs.getBytes("auth_secret");
        return new Row(new Source(rs.getLong("id"), rs.getString("name"), rs.getString("query_url"), t, rs.getString("auth_user"),
                secret != null && secret.length > 0), secret);
    };

    private final JdbcTemplate jdbc;
    private final SecretCipher cipher;
    private final SettingsService settings;
    private final AuditService audit;
    private final ConcurrentHashMap<Long, CachedSource> resolvedCache = new ConcurrentHashMap<>();

    public PrometheusSources(JdbcTemplate jdbc, SecretCipher cipher, SettingsService settings, AuditService audit) {
        this.jdbc = jdbc;
        this.cipher = cipher;
        this.settings = settings;
        this.audit = audit;
    }

    public List<Source> list() {
        return jdbc.query("select * from prometheus_source order by lower(name), id", ROWS).stream().map(Row::source).toList();
    }

    public Optional<Source> find(long id) {
        return row(id).map(Row::source);
    }

    /** Основной + дополнительные источники для выпадающих списков. */
    public List<Option> options() {
        SettingsService.Prometheus main = settings.prometheus();
        List<Option> out = new ArrayList<>();
        out.add(new Option(null, MAIN_NAME, main.queryUrl(), true, main.queryable()));
        for (Source s : list()) {
            out.add(new Option(s.id(), s.name(), s.queryUrl(), false, s.queryUrl() != null && !s.queryUrl().isBlank()));
        }
        return out;
    }

    /**
     * Параметры доступа к источнику: null/0 - основной Prometheus. Если источник удалён, URL запросов пуст -
     * запрос завершится понятной ошибкой, а не уйдёт молча в другой Prometheus.
     */
    public SettingsService.Prometheus resolve(Long sourceId) {
        if (sourceId == null || sourceId <= 0) {
            return settings.prometheus();
        }
        return cached(sourceId).resolved();
    }

    /** Имя источника для подписей; null/0 - «Основной». */
    public String name(Long sourceId) {
        if (sourceId == null || sourceId <= 0) {
            return MAIN_NAME;
        }
        return cached(sourceId).name();
    }

    public void invalidateCache() {
        resolvedCache.clear();
    }

    private CachedSource cached(long id) {
        CachedSource hit = resolvedCache.get(id);
        if (hit != null) {
            return hit;
        }
        if (resolvedCache.size() >= MAX_CACHE_ENTRIES) {
            resolvedCache.clear();
        }
        return resolvedCache.computeIfAbsent(id, this::loadCached);
    }

    private CachedSource loadCached(long id) {
        return row(id)
                .map(r -> new CachedSource(
                        r.source().name(),
                        new SettingsService.Prometheus(
                                null,
                                r.source().queryUrl(),
                                r.source().authType(),
                                r.source().user(),
                                r.secret() == null || r.secret().length == 0 ? null : cipher.decrypt(r.secret())
                        )))
                .orElseGet(() -> CachedSource.missing(id));
    }

    /** Создаёт (id = null) или обновляет источник; пустой секрет при обновлении = не менять. */
    public Source save(Long id, String name, String queryUrl, SettingsService.AuthType type, String user, String secret, String actor) {
        String n = name == null ? "" : name.strip();
        String url = queryUrl == null ? "" : queryUrl.strip();
        SettingsService.AuthType t = type == null ? SettingsService.AuthType.NONE : type;
        if (n.isEmpty() || n.length() > 80) {
            throw new IllegalArgumentException("Название источника: от 1 до 80 символов");
        }
        if (MAIN_NAME.equalsIgnoreCase(n)) {
            throw new IllegalArgumentException("Название «" + MAIN_NAME + "» зарезервировано за Prometheus из настроек");
        }
        if (!url.matches("(?i)^https?://\\S+$")) {
            throw new IllegalArgumentException("URL запросов: http(s)://host:port (например, http://prometheus:9090)");
        }
        String u = user == null || user.isBlank() ? null : user.strip();
        if (t == SettingsService.AuthType.BASIC && u == null) {
            throw new IllegalArgumentException("Для Basic-аутентификации укажите пользователя");
        }
        byte[] enc = secret == null || secret.isEmpty() ? null : cipher.encrypt(secret);
        try {
            long savedId;
            if (id == null) {
                if (t != SettingsService.AuthType.NONE && enc == null) {
                    throw new IllegalArgumentException(t == SettingsService.AuthType.BASIC ? "Укажите пароль" : "Укажите токен");
                }
                savedId = jdbc.queryForObject("insert into prometheus_source (name, query_url, auth_type, auth_user, auth_secret, created_by) "
                        + "values (?, ?, ?, ?, ?, ?) returning id", Long.class, n, url, t.name(), u, enc, actor);
            } else {
                Row cur = row(id).orElseThrow(() -> new IllegalArgumentException("Источник #" + id + " не найден"));
                boolean canReuseStoredSecret = enc == null
                        && sameOriginAndAuth(cur.source().queryUrl(), cur.source().authType(), url, t);
                byte[] keep = t == SettingsService.AuthType.NONE ? null
                        : enc != null ? enc
                        : (canReuseStoredSecret ? cur.secret() : null);
                if (t != SettingsService.AuthType.NONE && (keep == null || keep.length == 0)) {
                    throw new IllegalArgumentException(t == SettingsService.AuthType.BASIC ? "Укажите пароль" : "Укажите токен");
                }
                jdbc.update("update prometheus_source set name = ?, query_url = ?, auth_type = ?, auth_user = ?, auth_secret = ?, updated_at = now() "
                        + "where id = ?", n, url, t.name(), t == SettingsService.AuthType.NONE ? null : u, keep, id);
                savedId = id;
            }
            resolvedCache.clear();
            audit.record(id == null ? "prometheus.source.create" : "prometheus.source.update", "prometheus_source", String.valueOf(savedId),
                    Map.of("name", n, "url", url));
            return find(savedId).orElseThrow();
        } catch (DuplicateKeyException e) {
            throw new IllegalArgumentException("Источник с названием «" + n + "» уже есть");
        }
    }

    public boolean delete(long id) {
        Optional<Source> s = find(id);
        int n = jdbc.update("delete from prometheus_source where id = ?", id);
        resolvedCache.clear();
        if (n > 0) {
            audit.record("prometheus.source.delete", "prometheus_source", String.valueOf(id), Map.of("name", s.map(Source::name).orElse("")));
        }
        return n > 0;
    }

    /** DTO для API: без секрета. */
    public static Map<String, Object> dto(Source s) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", s.id());
        m.put("name", s.name());
        m.put("queryUrl", s.queryUrl());
        m.put("authType", s.authType().name());
        m.put("user", s.user() == null ? "" : s.user());
        m.put("hasSecret", s.hasSecret());
        return m;
    }

    private Optional<Row> row(long id) {
        return jdbc.query("select * from prometheus_source where id = ?", ROWS, id).stream().findFirst();
    }

    /**
     * Проверяет, что сохранённый секрет аутентификации безопасно переиспользовать для нового URL и типа auth:
     * совпадают authType (не NONE) и нормализованный origin (scheme + host + port, без userinfo).
     */
    public static boolean sameOriginAndAuth(String storedUrl, SettingsService.AuthType storedAuth,
                                            String candidateUrl, SettingsService.AuthType candidateAuth) {
        if (storedAuth == null || candidateAuth == null
                || storedAuth == SettingsService.AuthType.NONE
                || storedAuth != candidateAuth) {
            return false;
        }
        String a = normalizedOriginKey(storedUrl);
        String b = normalizedOriginKey(candidateUrl);
        return a != null && a.equals(b);
    }

    static String normalizedOriginKey(String rawUrl) {
        if (rawUrl == null || rawUrl.isBlank()) {
            return null;
        }
        String u = rawUrl.strip();
        int schemeSep = u.indexOf("://");
        if (schemeSep <= 0) {
            return null;
        }
        String scheme = u.substring(0, schemeSep).toLowerCase(java.util.Locale.ROOT);
        if (!"http".equals(scheme) && !"https".equals(scheme)) {
            return null;
        }
        String rest = u.substring(schemeSep + 3);
        int endAuth = rest.length();
        for (int i = 0; i < rest.length(); i++) {
            char c = rest.charAt(i);
            if (c == '/' || c == '?' || c == '#') {
                endAuth = i;
                break;
            }
        }
        String authority = rest.substring(0, endAuth).strip();
        if (authority.isEmpty() || authority.indexOf('@') >= 0) {
            return null;
        }
        String host;
        int port = -1;
        if (authority.startsWith("[")) {
            int close = authority.indexOf(']');
            if (close <= 1) {
                return null;
            }
            host = authority.substring(0, close + 1).toLowerCase(java.util.Locale.ROOT);
            if (close + 1 < authority.length()) {
                if (authority.charAt(close + 1) != ':') {
                    return null;
                }
                port = parsePort(authority.substring(close + 2));
                if (port <= 0) {
                    return null;
                }
            }
        } else {
            int colon = authority.lastIndexOf(':');
            if (colon > 0 && authority.indexOf(':') == colon) {
                host = authority.substring(0, colon).toLowerCase(java.util.Locale.ROOT);
                port = parsePort(authority.substring(colon + 1));
                if (port <= 0) {
                    return null;
                }
            } else if (colon >= 0) {
                return null;
            } else {
                host = authority.toLowerCase(java.util.Locale.ROOT);
            }
        }
        if (host.isBlank()) {
            return null;
        }
        int effectivePort = port > 0 ? port : ("https".equals(scheme) ? 443 : 80);
        return scheme + "://" + host + ":" + effectivePort;
    }

    private static int parsePort(String s) {
        try {
            int p = Integer.parseInt(s);
            return (p >= 1 && p <= 65535) ? p : -1;
        } catch (NumberFormatException e) {
            return -1;
        }
    }
}
