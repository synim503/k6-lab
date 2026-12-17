package ru.k6lab.server.mcp;

import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.context.annotation.Lazy;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.support.GeneratedKeyHolder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import ru.k6lab.server.audit.AuditService;
import ru.k6lab.server.user.AppUser;
import ru.k6lab.server.user.Role;
import ru.k6lab.server.user.UserRepository;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.sql.PreparedStatement;
import java.sql.Timestamp;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.Base64;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Управление персональными API-токенами для встроенного MCP-сервера (/mcp) и REST API (/api/v1/**).
 * В БД хранится только SHA-256 хеш токена; эффективные права токена ограничены min(роль пользователя, maxRole токена).
 */
@Service
public class ApiTokenService {

    public static final String TOKEN_PREFIX = "k6lab_";
    private static final long TOUCH_DEBOUNCE_MS = 60_000L;
    private static final long AUTH_CACHE_TTL_MS = 5_000L;
    private static final int MAX_AUTH_CACHE_SIZE = 1024;

    private record CachedAuth(AuthenticatedToken token, Instant expiresAt, long cachedAtMs) {
    }

    private final JdbcTemplate jdbc;
    private final UserRepository users;
    private final AuditService audit;
    private final SecureRandom random = new SecureRandom();
    private final ConcurrentHashMap<Long, Long> lastTouchedMs = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, CachedAuth> authCache = new ConcurrentHashMap<>();
    private McpProtocolService mcpProtocolService;

    public ApiTokenService(JdbcTemplate jdbc, UserRepository users, AuditService audit) {
        this.jdbc = jdbc;
        this.users = users;
        this.audit = audit;
    }

    @Autowired(required = false)
    public void setMcpProtocolService(@Lazy McpProtocolService mcpProtocolService) {
        this.mcpProtocolService = mcpProtocolService;
    }

    public record TokenInfo(
            long id,
            long userId,
            String username,
            Role userRole,
            String name,
            String tokenPrefix,
            Role maxRole,
            Role effectiveRole,
            Instant expiresAt,
            Instant lastUsedAt,
            String lastUsedIp,
            Instant revokedAt,
            Instant createdAt,
            boolean active
    ) {
    }

    public record CreatedToken(TokenInfo token, String rawToken) {
    }

    public record AuthenticatedToken(long tokenId, long userId, String username, Role effectiveRole, String tokenName) {
    }

    @Transactional
    public CreatedToken create(String username, String rawName, Role requestedMaxRole, Integer expiresInDays) {
        return create(username, rawName, requestedMaxRole, expiresInDays, null);
    }

    @Transactional
    public CreatedToken create(String username, String rawName, Role requestedMaxRole, Integer expiresInDays, Role callerEffectiveRole) {
        AppUser user = users.findByUsername(username)
                .orElseThrow(() -> new IllegalArgumentException("Пользователь не найден: " + username));
        if (!user.isEnabled()) {
            throw new IllegalArgumentException("Учётная запись отключена");
        }
        String name = rawName == null ? "" : rawName.strip();
        if (name.isEmpty() || name.length() > 120) {
            throw new IllegalArgumentException("Название токена должно быть от 1 до 120 символов");
        }
        Role effectiveCap = callerEffectiveRole != null ? minRole(user.getRole(), callerEffectiveRole) : user.getRole();
        Role maxRole = requestedMaxRole != null ? requestedMaxRole : effectiveCap;
        if (roleRank(maxRole) > roleRank(effectiveCap)) {
            throw new IllegalArgumentException("Нельзя выпустить токен с правами выше вашей роли (" + effectiveCap + ")");
        }
        Instant expiresAt = null;
        if (expiresInDays != null && expiresInDays > 0) {
            int clampedDays = Math.min(3650, expiresInDays);
            expiresAt = Instant.now().plus(clampedDays, ChronoUnit.DAYS);
        }

        byte[] secretBytes = new byte[32];
        random.nextBytes(secretBytes);
        String rawToken = TOKEN_PREFIX + Base64.getUrlEncoder().withoutPadding().encodeToString(secretBytes);
        String prefix = rawToken.substring(0, Math.min(14, rawToken.length()));
        String hash = sha256Hex(rawToken);
        Instant now = Instant.now();

        GeneratedKeyHolder kh = new GeneratedKeyHolder();
        Instant finalExpiresAt = expiresAt;
        jdbc.update(con -> {
            PreparedStatement ps = con.prepareStatement(
                    "insert into api_token (user_id, name, token_prefix, token_hash, max_role, expires_at, created_at) " +
                            "values (?, ?, ?, ?, ?, ?, ?) returning id",
                    PreparedStatement.RETURN_GENERATED_KEYS
            );
            ps.setLong(1, user.getId());
            ps.setString(2, name);
            ps.setString(3, prefix);
            ps.setString(4, hash);
            ps.setString(5, maxRole.name());
            ps.setTimestamp(6, finalExpiresAt != null ? Timestamp.from(finalExpiresAt) : null);
            ps.setTimestamp(7, Timestamp.from(now));
            return ps;
        }, kh);

        Number key = kh.getKey();
        long id = key != null ? key.longValue() : 0L;
        Role eff = minRole(user.getRole(), maxRole);

        Map<String, Object> details = new LinkedHashMap<>();
        details.put("name", name);
        details.put("prefix", prefix);
        details.put("maxRole", maxRole.name());
        if (expiresAt != null) {
            details.put("expiresAt", expiresAt.toString());
        }
        audit.record("API_TOKEN_CREATE", "api_token", id, details);

        TokenInfo info = new TokenInfo(
                id,
                user.getId(),
                user.getUsername(),
                user.getRole(),
                name,
                prefix,
                maxRole,
                eff,
                expiresAt,
                null,
                null,
                null,
                now,
                true
        );
        return new CreatedToken(info, rawToken);
    }

    public List<TokenInfo> list(String username, boolean allUsers, boolean callerIsAdmin) {
        String sql = """
                select t.id, t.user_id, u.username, u.role as user_role, u.enabled as user_enabled,
                       t.name, t.token_prefix, t.max_role, t.expires_at, t.last_used_at,
                       t.last_used_ip, t.revoked_at, t.created_at
                from api_token t
                join app_user u on u.id = t.user_id
                """ + (allUsers && callerIsAdmin ? "" : "where u.username = ? ") + """
                order by (t.revoked_at is not null) asc, t.created_at desc, t.id desc
                """;
        Object[] args = (allUsers && callerIsAdmin) ? new Object[0] : new Object[]{username};
        Instant now = Instant.now();
        return jdbc.query(sql, (rs, i) -> {
            Role uRole = parseRole(rs.getString("user_role"), Role.VIEWER);
            Role mRole = parseRole(rs.getString("max_role"), Role.VIEWER);
            boolean uEnabled = rs.getBoolean("user_enabled");
            Timestamp expTs = rs.getTimestamp("expires_at");
            Timestamp usedTs = rs.getTimestamp("last_used_at");
            Timestamp revTs = rs.getTimestamp("revoked_at");
            Timestamp crTs = rs.getTimestamp("created_at");
            Instant exp = expTs != null ? expTs.toInstant() : null;
            Instant rev = revTs != null ? revTs.toInstant() : null;
            boolean active = uEnabled && rev == null && (exp == null || exp.isAfter(now));
            return new TokenInfo(
                    rs.getLong("id"),
                    rs.getLong("user_id"),
                    rs.getString("username"),
                    uRole,
                    rs.getString("name"),
                    rs.getString("token_prefix"),
                    mRole,
                    minRole(uRole, mRole),
                    exp,
                    usedTs != null ? usedTs.toInstant() : null,
                    rs.getString("last_used_ip"),
                    rev,
                    crTs != null ? crTs.toInstant() : now,
                    active
            );
        }, args);
    }

    @Transactional
    public boolean revoke(long tokenId, String callerUsername, boolean callerIsAdmin) {
        List<String> revokedOwners;
        if (callerIsAdmin) {
            revokedOwners = jdbc.queryForList(
                    "update api_token t set revoked_at = now() from app_user u " +
                            "where t.id = ? and t.user_id = u.id and t.revoked_at is null returning u.username",
                    String.class,
                    tokenId
            );
        } else {
            revokedOwners = jdbc.queryForList(
                    "update api_token t set revoked_at = now() from app_user u " +
                            "where t.id = ? and t.user_id = u.id and u.username = ? and t.revoked_at is null returning u.username",
                    String.class,
                    tokenId, callerUsername
            );
        }
        if (!revokedOwners.isEmpty()) {
            lastTouchedMs.remove(tokenId);
            invalidateByTokenId(tokenId);
            for (String owner : revokedOwners) {
                if (owner != null && mcpProtocolService != null) {
                    mcpProtocolService.dropSessionsForUser(owner);
                }
            }
            audit.record("API_TOKEN_REVOKE", "api_token", tokenId, Map.of("by", callerUsername));
            return true;
        }
        return false;
    }

    public void invalidateByTokenId(long tokenId) {
        authCache.values().removeIf(c -> c.token().tokenId() == tokenId);
    }

    public void invalidateByUsername(String username) {
        if (username == null || username.isBlank()) {
            return;
        }
        authCache.values().removeIf(c -> username.equals(c.token().username()));
        if (mcpProtocolService != null) {
            mcpProtocolService.dropSessionsForUser(username);
        }
    }

    public Optional<AuthenticatedToken> authenticate(String rawToken, String remoteIp) {
        if (rawToken == null) {
            return Optional.empty();
        }
        String trimmed = rawToken.strip();
        if (!trimmed.startsWith(TOKEN_PREFIX) || trimmed.length() < 20 || trimmed.length() > 160) {
            return Optional.empty();
        }
        String hash = sha256Hex(trimmed);
        long nowMs = System.currentTimeMillis();
        Instant now = Instant.ofEpochMilli(nowMs);

        CachedAuth cached = authCache.get(hash);
        if (cached != null) {
            if (nowMs - cached.cachedAtMs() < AUTH_CACHE_TTL_MS
                    && (cached.expiresAt() == null || cached.expiresAt().isAfter(now))) {
                touchUsageDebounced(cached.token().tokenId(), remoteIp);
                return Optional.of(cached.token());
            }
            authCache.remove(hash, cached);
        }

        List<CachedAuth> found = jdbc.query("""
                select t.id, t.user_id, t.name, t.max_role, t.expires_at, t.revoked_at,
                       u.username, u.role as user_role, u.enabled
                from api_token t
                join app_user u on u.id = t.user_id
                where t.token_hash = ?
                """, (rs, i) -> {
            if (!rs.getBoolean("enabled") || rs.getTimestamp("revoked_at") != null) {
                return null;
            }
            Timestamp expTs = rs.getTimestamp("expires_at");
            Instant exp = expTs != null ? expTs.toInstant() : null;
            if (exp != null && !exp.isAfter(now)) {
                return null;
            }
            Role uRole = parseRole(rs.getString("user_role"), Role.VIEWER);
            Role mRole = parseRole(rs.getString("max_role"), Role.VIEWER);
            AuthenticatedToken tok = new AuthenticatedToken(
                    rs.getLong("id"),
                    rs.getLong("user_id"),
                    rs.getString("username"),
                    minRole(uRole, mRole),
                    rs.getString("name")
            );
            return new CachedAuth(tok, exp, nowMs);
        }, hash);

        if (found.isEmpty() || found.get(0) == null) {
            return Optional.empty();
        }
        CachedAuth fresh = found.get(0);
        if (authCache.size() >= MAX_AUTH_CACHE_SIZE) {
            authCache.values().removeIf(c -> nowMs - c.cachedAtMs() >= AUTH_CACHE_TTL_MS);
            if (authCache.size() >= MAX_AUTH_CACHE_SIZE) {
                authCache.clear();
            }
        }
        authCache.put(hash, fresh);
        touchUsageDebounced(fresh.token().tokenId(), remoteIp);
        return Optional.of(fresh.token());
    }

    private void touchUsageDebounced(long tokenId, String remoteIp) {
        long nowMs = System.currentTimeMillis();
        Long prev = lastTouchedMs.get(tokenId);
        if (prev != null && nowMs - prev < TOUCH_DEBOUNCE_MS) {
            return;
        }
        lastTouchedMs.put(tokenId, nowMs);
        try {
            String ip = remoteIp != null && remoteIp.length() > 64 ? remoteIp.substring(0, 64) : remoteIp;
            jdbc.update("update api_token set last_used_at = now(), last_used_ip = ? where id = ?", ip, tokenId);
        } catch (RuntimeException ignored) {
            // обновление статистики использования не должно ронять запрос
        }
    }

    public static int roleRank(Role role) {
        if (role == null) return 0;
        return switch (role) {
            case VIEWER -> 0;
            case USER -> 1;
            case ADMIN -> 2;
        };
    }

    public static Role minRole(Role a, Role b) {
        return roleRank(a) <= roleRank(b) ? a : b;
    }

    private static Role parseRole(String raw, Role fallback) {
        if (raw == null || raw.isBlank()) return fallback;
        try {
            return Role.valueOf(raw.trim().toUpperCase());
        } catch (IllegalArgumentException e) {
            return fallback;
        }
    }

    public static String sha256Hex(String value) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(value.getBytes(StandardCharsets.UTF_8));
            return HexFormat.of().formatHex(digest);
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 unavailable", e);
        }
    }
}
