package ru.k6lab.server.user;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.security.core.GrantedAuthority;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.core.session.SessionInformation;
import org.springframework.security.core.session.SessionRegistry;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.core.userdetails.UserDetails;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.core.userdetails.UsernameNotFoundException;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import ru.k6lab.server.audit.AuditService;
import ru.k6lab.server.common.Hashes;
import ru.k6lab.server.config.AppProperties;

import java.util.List;

@Service
public class UserService implements UserDetailsService {

    private static final Logger log = LoggerFactory.getLogger(UserService.class);

    private final UserRepository users;
    private final PasswordEncoder encoder;
    private final AppProperties props;
    private final AuditService audit;
    private final SessionRegistry sessions;
    private ru.k6lab.server.mcp.ApiTokenService apiTokens;

    public UserService(UserRepository users, PasswordEncoder encoder, AppProperties props, AuditService audit,
                       SessionRegistry sessions) {
        this.users = users;
        this.encoder = encoder;
        this.props = props;
        this.audit = audit;
        this.sessions = sessions;
    }

    @org.springframework.beans.factory.annotation.Autowired(required = false)
    public void setApiTokens(ru.k6lab.server.mcp.ApiTokenService apiTokens) {
        this.apiTokens = apiTokens;
    }

    @Override
    @Transactional(readOnly = true)
    public UserDetails loadUserByUsername(String username) throws UsernameNotFoundException {
        AppUser u = users.findByUsername(username)
                .orElseThrow(() -> new UsernameNotFoundException("Пользователь не найден"));
        List<GrantedAuthority> authorities = List.of(new SimpleGrantedAuthority("ROLE_" + u.getRole().name()));
        return User.withUsername(u.getUsername()).password(u.getPasswordHash()).authorities(authorities)
                .disabled(!u.isEnabled()).build();
    }

    @Transactional
    public AppUser create(String username, String rawPassword, Role role) {
        String trimmed = username == null ? "" : username.trim();
        if (trimmed.isEmpty()) {
            throw new IllegalArgumentException("Укажите имя пользователя");
        }
        if (users.existsByUsername(trimmed)) {
            throw new IllegalArgumentException("Пользователь «" + trimmed + "» уже существует");
        }
        validatePassword(rawPassword);
        AppUser u = new AppUser();
        u.setUsername(trimmed);
        u.setPasswordHash(encoder.encode(rawPassword));
        u.setRole(role);
        AppUser saved = users.save(u);
        audit.record("user.create", "user", saved.getId(), java.util.Map.of("username", trimmed, "role", role));
        return saved;
    }

    @Transactional
    public void changePassword(Long id, String rawPassword) {
        validatePassword(rawPassword);
        AppUser u = users.findById(id).orElseThrow();
        u.setPasswordHash(encoder.encode(rawPassword));
        audit.record("user.password", "user", id, null);
        expireUserSessions(u.getUsername(), null);
    }

    @Transactional
    public void changeOwnPassword(String username, String currentPassword, String newPassword, String keepSessionId) {
        if (username == null || username.isBlank()) {
            throw new IllegalArgumentException("Требуется вход в систему");
        }
        AppUser u = users.findByUsername(username.trim())
                .orElseThrow(() -> new java.util.NoSuchElementException("Пользователь не найден"));
        if (currentPassword == null || currentPassword.isEmpty() || !encoder.matches(currentPassword, u.getPasswordHash())) {
            throw new IllegalArgumentException("Неверный текущий пароль");
        }
        validatePassword(newPassword);
        u.setPasswordHash(encoder.encode(newPassword));
        audit.record("user.password.self", "user", u.getId(), null);
        expireUserSessions(u.getUsername(), keepSessionId);
    }

    @Transactional
    public void update(Long id, Role role, boolean enabled) {
        AppUser u = users.findById(id).orElseThrow();
        boolean lastAdminLost = u.getRole() == Role.ADMIN && u.isEnabled()
                && (role != Role.ADMIN || !enabled) && users.countByRoleAndEnabledTrue(Role.ADMIN) <= 1;
        if (lastAdminLost) {
            throw new IllegalStateException("Нельзя лишить прав или отключить последнего администратора");
        }
        boolean mustExpire = !enabled || u.getRole() != role;
        u.setRole(role);
        u.setEnabled(enabled);
        audit.record("user.update", "user", id, java.util.Map.of("role", role, "enabled", enabled));
        if (mustExpire) {
            expireUserSessions(u.getUsername(), null);
        }
    }

    @Transactional
    public void delete(Long id, String currentUsername) {
        AppUser u = users.findById(id).orElseThrow();
        if (u.getUsername().equals(currentUsername)) {
            throw new IllegalStateException("Нельзя удалить самого себя");
        }
        if (u.getRole() == Role.ADMIN && u.isEnabled() && users.countByRoleAndEnabledTrue(Role.ADMIN) <= 1) {
            throw new IllegalStateException("Нельзя удалить последнего администратора");
        }
        users.delete(u);
        audit.record("user.delete", "user", id, java.util.Map.of("username", u.getUsername()));
        expireUserSessions(u.getUsername(), null);
    }

    private void expireUserSessions(String username, String keepSessionId) {
        if (username != null && apiTokens != null) {
            apiTokens.invalidateByUsername(username);
        }
        if (sessions == null || username == null) {
            return;
        }
        for (Object principal : sessions.getAllPrincipals()) {
            if (principal instanceof UserDetails ud && username.equals(ud.getUsername())) {
                for (SessionInformation info : sessions.getAllSessions(principal, false)) {
                    if (keepSessionId != null && keepSessionId.equals(info.getSessionId())) {
                        continue;
                    }
                    info.expireNow();
                }
            }
        }
    }

    private static void validatePassword(String p) {
        if (p == null || p.length() < 8) {
            throw new IllegalArgumentException("Пароль должен быть не короче 8 символов");
        }
    }

    /** Первый запуск: создаёт администратора admin. Пароль - из конфигурации либо случайный (в лог один раз). */
    @EventListener(ApplicationReadyEvent.class)
    @Transactional
    public void bootstrapAdmin() {
        java.nio.file.Path configFile = java.nio.file.Path.of(ru.k6lab.server.bootstrap.SetupWizard.CONFIG_FILE).toAbsolutePath();
        if (users.count() > 0) {
            scrubAdminPasswordAfterCommit(configFile);
            return;
        }
        String password = props.getAdminPassword();
        boolean generated = password == null || password.isBlank();
        if (generated) {
            password = Hashes.randomToken().substring(0, 16);
        }
        create("admin", password, Role.ADMIN);
        if (generated) {
            log.warn("Создан администратор admin с паролем: {}  (сохраните и смените пароль; сообщение показывается один раз)",
                    password);
        } else {
            log.info("Создан администратор admin (пароль из K6LAB_ADMIN_PASSWORD)");
        }
        scrubAdminPasswordAfterCommit(configFile);
    }

    private void scrubAdminPasswordAfterCommit(java.nio.file.Path configFile) {
        if (org.springframework.transaction.support.TransactionSynchronizationManager.isSynchronizationActive()) {
            org.springframework.transaction.support.TransactionSynchronizationManager.registerSynchronization(
                    new org.springframework.transaction.support.TransactionSynchronization() {
                        @Override
                        public void afterCommit() {
                            scrubAdminPasswordFromConfig(configFile);
                        }
                    });
        } else {
            scrubAdminPasswordFromConfig(configFile);
        }
    }

    public void scrubAdminPasswordFromConfig(java.nio.file.Path configFile) {
        props.setAdminPassword("");
        if (configFile == null || !java.nio.file.Files.isRegularFile(configFile)) {
            return;
        }
        try {
            java.util.Properties p = new java.util.Properties();
            try (var in = java.nio.file.Files.newBufferedReader(configFile, java.nio.charset.StandardCharsets.UTF_8)) {
                p.load(in);
            }
            if (p.remove("k6lab.admin-password") == null) {
                return;
            }
            java.nio.file.Path tmp = configFile.resolveSibling(configFile.getFileName() + ".tmp");
            java.nio.file.Files.deleteIfExists(tmp);
            try {
                var perms = java.nio.file.attribute.PosixFilePermissions.fromString("rw-------");
                java.nio.file.Files.createFile(tmp, java.nio.file.attribute.PosixFilePermissions.asFileAttribute(perms));
            } catch (UnsupportedOperationException e) {
                java.nio.file.Files.createFile(tmp);
                tmp.toFile().setReadable(false, false);
                tmp.toFile().setWritable(false, false);
                tmp.toFile().setReadable(true, true);
                tmp.toFile().setWritable(true, true);
            }
            try (var out = java.nio.file.Files.newBufferedWriter(tmp, java.nio.charset.StandardCharsets.UTF_8)) {
                p.store(out, "k6-lab. Файл содержит секреты (ключ шифрования!): храните его и не публикуйте.");
            }
            try {
                java.nio.file.Files.move(tmp, configFile,
                        java.nio.file.StandardCopyOption.REPLACE_EXISTING,
                        java.nio.file.StandardCopyOption.ATOMIC_MOVE);
            } catch (java.nio.file.AtomicMoveNotSupportedException e) {
                java.nio.file.Files.move(tmp, configFile, java.nio.file.StandardCopyOption.REPLACE_EXISTING);
            }
            log.info("Открытый k6lab.admin-password удалён из {}", configFile);
        } catch (java.io.IOException e) {
            log.warn("Не удалось очистить k6lab.admin-password из {}: {}", configFile, e.getMessage());
        }
    }
}
