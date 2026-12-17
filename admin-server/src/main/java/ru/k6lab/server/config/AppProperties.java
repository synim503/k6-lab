package ru.k6lab.server.config;

import lombok.Getter;
import lombok.Setter;
import org.springframework.boot.context.properties.ConfigurationProperties;

import java.nio.file.Path;
import java.time.Duration;

@Getter
@Setter
@ConfigurationProperties(prefix = "k6lab")
public class AppProperties {

    /** base64 от 32 байт - ключ AES-GCM для шифрования секретов в БД. */
    private String masterKey = "";
    private Path storageDir = Path.of("data/storage");
    private int agentPort = 47331;
    /** Пароль первого администратора; если пуст - генерируется и пишется в лог один раз. */
    private String adminPassword = "";
    private Duration oneTimeTokenTtl = Duration.ofHours(24);
    /** Явный путь к k6 на сервере админки (для k6 inspect); иначе берётся из дистрибутивов или из PATH. */
    private String k6Path = "";
    /** Значения Prometheus по умолчанию (переопределяются в Настройки -> Prometheus/Grafana). */
    private String prometheusRwUrl = "";
    private String prometheusQueryUrl = "";
    /** Без успешной диагностики Prometheus запуск тестов недоступен (отключать только в dev/тестах). */
    private boolean requireDiagnostics = true;
    /** URL UI админки, доступный с генераторов: цель smoke-теста диагностики (/actuator/health). */
    private String publicUrl = "";
    /** Каталог с дистрибутивами портативной сборки (manifest.json + файлы); импортируются при старте. */
    private Path distDir = Path.of("dist");
    private Deploy deploy = new Deploy();
    private Https https = new Https();
    private Git git = new Git();

    @Getter
    @Setter
    public static class Deploy {
        private int maxParallel = 4;
        private Duration registrationTimeout = Duration.ofSeconds(60);
    }

    @Getter
    @Setter
    public static class Https {
        /** Включить ли встроенный HTTPS-коннектор Tomcat с автогенерацией сертификатов на сервере. */
        private boolean enabled = true;
        /** HTTPS-порт веб-интерфейса, REST API и встроенного MCP-сервера (/mcp). */
        private int port = 8443;
        /** Каталог хранения автосгенерированного Root CA, серверного сертификата и PKCS#12 keystore. */
        private Path dir = Path.of("config/tls");
        /** Дополнительные DNS-имена и IP-адреса для Subject Alternative Name (через запятую). */
        private String extraSans = "";
    }

    @Getter
    @Setter
    public static class Git {
        /** Разрешить ли локальные URL вида file:// для Git-репозиториев (по умолчанию выключено в целях безопасности). */
        private boolean allowFileUrls = false;
    }
}
