package ru.k6lab.server.tls;

import org.apache.catalina.LifecycleState;
import org.apache.catalina.connector.Connector;
import org.apache.coyote.ProtocolHandler;
import org.apache.coyote.http11.AbstractHttp11Protocol;
import org.bouncycastle.asn1.DEROctetString;
import org.bouncycastle.asn1.pkcs.PrivateKeyInfo;
import org.bouncycastle.asn1.x500.X500Name;
import org.bouncycastle.asn1.x500.X500NameBuilder;
import org.bouncycastle.asn1.x500.style.BCStyle;
import org.bouncycastle.asn1.x509.BasicConstraints;
import org.bouncycastle.asn1.x509.ExtendedKeyUsage;
import org.bouncycastle.asn1.x509.Extension;
import org.bouncycastle.asn1.x509.GeneralName;
import org.bouncycastle.asn1.x509.GeneralNames;
import org.bouncycastle.asn1.x509.KeyPurposeId;
import org.bouncycastle.asn1.x509.KeyUsage;
import org.bouncycastle.cert.X509CertificateHolder;
import org.bouncycastle.cert.jcajce.JcaX509CertificateConverter;
import org.bouncycastle.cert.jcajce.JcaX509ExtensionUtils;
import org.bouncycastle.cert.jcajce.JcaX509v3CertificateBuilder;
import org.bouncycastle.jce.provider.BouncyCastleProvider;
import org.bouncycastle.openssl.PEMEncryptedKeyPair;
import org.bouncycastle.openssl.PEMKeyPair;
import org.bouncycastle.openssl.PEMParser;
import org.bouncycastle.openssl.jcajce.JcaPEMKeyConverter;
import org.bouncycastle.openssl.jcajce.JceOpenSSLPKCS8DecryptorProviderBuilder;
import org.bouncycastle.openssl.jcajce.JcePEMDecryptorProviderBuilder;
import org.bouncycastle.operator.ContentSigner;
import org.bouncycastle.operator.InputDecryptorProvider;
import org.bouncycastle.operator.jcajce.JcaContentSignerBuilder;
import org.bouncycastle.pkcs.PKCS8EncryptedPrivateKeyInfo;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.web.context.WebServerInitializedEvent;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Service;
import ru.k6lab.server.audit.AuditService;
import ru.k6lab.server.config.AppProperties;

import javax.net.ssl.KeyManagerFactory;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLEngine;
import javax.net.ssl.SSLEngineResult;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509ExtendedTrustManager;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.io.StringReader;
import java.math.BigInteger;
import java.net.Inet4Address;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.Socket;
import java.net.URI;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.PosixFileAttributeView;
import java.nio.file.attribute.PosixFilePermissions;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.security.spec.PKCS8EncodedKeySpec;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collection;
import java.util.Date;
import java.util.Enumeration;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Управление TLS-сертификатами встроенного HTTPS-сервера k6-lab без внешних утилит (openssl / keytool не требуются).
 *
 * Поддерживает 3 режима (сохраняются в config/tls/ и переносятся при ./install.sh):
 *  1) AUTO_CA (по умолчанию) — сервер сам генерирует локальный Root CA (10 лет) и серверный SAN-сертификат (397 дней);
 *  2) CUSTOM_CA — пользователь загружает свой корневой/промежуточный CA (сертификат + ключ CA в PEM или PKCS#12, RSA или ECDSA),
 *     а сервер сам выпускает и обновляет от этого CA серверные SAN-сертификаты для всех DNS/IP стенда;
 *  3) CUSTOM_SERVER_CERT — пользователь загружает готовый сертификат сервера, выпущенный корпоративным CA
 *     (PEM server.crt + server.key + опциональная цепочка CA, либо PKCS#12 .p12/.pfx).
 *
 * Все переключения и перевыпуски применяются горячо (reloadSslHostConfigs) без перезапуска Tomcat.
 */
@Service
public class TlsCertificateService {

    private static final Logger log = LoggerFactory.getLogger(TlsCertificateService.class);
    private static final BouncyCastleProvider BC = new BouncyCastleProvider();

    public enum TlsMode {
        AUTO_CA,
        CUSTOM_CA,
        CUSTOM_SERVER_CERT
    }

    public static final String KEY_ALIAS = "k6lab";
    public static final String ROOT_CA_CERT_FILE = "k6-lab-root-ca.crt";
    private static final String ROOT_CA_KEY_FILE = "k6-lab-root-ca.key";
    public static final String SERVER_CERT_FILE = "k6-lab-server.crt";
    private static final String SERVER_KEY_FILE = "k6-lab-server.key";
    private static final String KEYSTORE_FILE = "keystore.p12";
    private static final String KEYSTORE_PWD_FILE = "keystore.pwd";
    private static final String EXTRA_SANS_FILE = "extra-sans.txt";
    private static final String MODE_FILE = "tls-mode.txt";

    private static final int CA_VALIDITY_DAYS = 3650;
    private static final int LEAF_VALIDITY_DAYS = 365;
    private static final long AUTO_RENEW_BEFORE_DAYS = 30L;

    private static final Pattern IPV4_LITERAL = Pattern.compile("^\\d{1,3}(\\.\\d{1,3}){3}$");
    private static final Pattern DNS_NAME = Pattern.compile("^(\\*\\.)?[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$");

    private final AppProperties props;
    private final AuditService audit;
    private final SecureRandom random = new SecureRandom();

    private static final long SNAPSHOT_TTL_MS = 300_000L;

    private record CachedTlsSnapshot(
            TlsMaterial material,
            Instant signingCaNotAfter,
            String rootCaPem,
            String serverChainPem,
            List<String> certDns,
            List<String> certIps,
            List<String> savedExtra,
            SanBundle autoSans,
            String serverSha256Fp,
            String caSha256Fp,
            long loadedAtMs
    ) {
    }

    private volatile Connector httpsConnector;
    private volatile boolean connectorStarted;
    private volatile int listeningHttpsPort;
    private volatile String connectorError;
    private volatile CachedTlsSnapshot cachedSnapshot;

    public TlsCertificateService(AppProperties props, AuditService audit) {
        this.props = props;
        this.audit = audit;
    }

    public record TlsMaterial(
            TlsMode mode,
            Path tlsDir,
            Path keystorePath,
            String keystorePassword,
            Path rootCaCertPath,
            Path serverCertPath,
            X509Certificate rootCaCert,
            X509Certificate serverCert,
            int chainLength
    ) {
    }

    public record SanBundle(String primaryHost, List<String> dnsNames, List<String> ipAddresses, List<String> extraSans, List<String> autoDetected) {
    }

    private record KeyAndChain(PrivateKey privateKey, X509Certificate primaryCert, List<X509Certificate> extraChain) {
    }

    public void registerHttpsConnector(Connector connector) {
        this.httpsConnector = connector;
    }

    public void recordStartupError(String message) {
        this.connectorStarted = false;
        this.connectorError = message;
    }

    @EventListener(WebServerInitializedEvent.class)
    public void onWebServerReady(WebServerInitializedEvent event) {
        Connector c = this.httpsConnector;
        if (c == null) {
            return;
        }
        LifecycleState state = c.getState();
        if (state == LifecycleState.STARTED) {
            int actualPort = c.getLocalPort() > 0 ? c.getLocalPort() : c.getPort();
            this.connectorStarted = true;
            this.listeningHttpsPort = actualPort;
            this.connectorError = null;
            Path caFile = tlsDir().resolve(ROOT_CA_CERT_FILE);
            log.info("HTTPS веб-интерфейс и MCP активны: https://<host>:{} (режим TLS: {}, CA: {})",
                    actualPort, readMode(tlsDir()), caFile);
        } else {
            this.connectorStarted = false;
            this.connectorError = "HTTPS-коннектор на порту " + c.getPort() + " не запустился (состояние: " + state + ", возможно порт занят другим процессом)";
            log.warn("{}", this.connectorError);
        }
    }

    public boolean isHttpsEnabled() {
        return props.getHttps() != null && props.getHttps().isEnabled() && props.getHttps().getPort() > 0;
    }

    public boolean isHttpsActive() {
        Connector c = this.httpsConnector;
        if (c != null && c.getState() == LifecycleState.STARTED) {
            return true;
        }
        return connectorStarted;
    }

    public int effectiveHttpsPort() {
        Connector c = this.httpsConnector;
        if (c != null && c.getLocalPort() > 0) {
            return c.getLocalPort();
        }
        if (listeningHttpsPort > 0) {
            return listeningHttpsPort;
        }
        return props.getHttps() != null ? props.getHttps().getPort() : 8443;
    }

    public Path tlsDir() {
        Path configured = props.getHttps() != null && props.getHttps().getDir() != null
                ? props.getHttps().getDir()
                : Path.of("config/tls");
        return configured.toAbsolutePath().normalize();
    }

    /**
     * Гарантирует наличие валидного TLS-материала и PKCS#12 keystore на диске согласно выбранному режиму (AUTO_CA / CUSTOM_CA / CUSTOM_SERVER_CERT).
     */
    public synchronized TlsMaterial ensureMaterial() {
        try {
            cachedSnapshot = null;
            Path dir = tlsDir();
            Files.createDirectories(dir);

            String pwd = loadOrCreateKeystorePassword(dir.resolve(KEYSTORE_PWD_FILE));
            Path caCertPath = dir.resolve(ROOT_CA_CERT_FILE);
            Path caKeyPath = dir.resolve(ROOT_CA_KEY_FILE);
            Path srvCertPath = dir.resolve(SERVER_CERT_FILE);
            Path srvKeyPath = dir.resolve(SERVER_KEY_FILE);
            Path ksPath = dir.resolve(KEYSTORE_FILE);

            TlsMode mode = readMode(dir);

            // Режим 3: Готовый загруженный пользователем сертификат сервера (самовосстановление на AUTO_CA, если файл повреждён или не является серверным TLS-сертификатом)
            if (mode == TlsMode.CUSTOM_SERVER_CERT && Files.isRegularFile(srvCertPath) && Files.isRegularFile(srvKeyPath)) {
                try {
                    List<X509Certificate> rawSrvChain = readPemCertificateChain(srvCertPath);
                    PrivateKey srvKey = parsePemPrivateKey(Files.readString(srvKeyPath, StandardCharsets.UTF_8), null);
                    if (!rawSrvChain.isEmpty()) {
                        X509Certificate leaf = rawSrvChain.get(0);
                        checkNotExpired(leaf, "Сертификат сервера");
                        verifyKeyMatchesCert(srvKey, leaf);
                        validateServerLeafCertificate(leaf);
                        List<X509Certificate> srvChain = orderCertificateChain(leaf, rawSrvChain.subList(1, rawSrvChain.size()));
                        verifyJsseServerHandshake(srvKey, srvChain, pwd);
                        List<X509Certificate> caChain = Files.isRegularFile(caCertPath)
                                ? readPemCertificateChain(caCertPath)
                                : (srvChain.size() > 1 ? srvChain.subList(1, srvChain.size()) : List.of(leaf));
                        X509Certificate topCa = caChain.isEmpty() ? leaf : caChain.get(caChain.size() - 1);
                        if (!Files.isRegularFile(ksPath)) {
                            writePkcs12ChainAtomically(ksPath, pwd, srvKey, srvChain);
                        }
                        return new TlsMaterial(TlsMode.CUSTOM_SERVER_CERT, dir, ksPath, pwd, caCertPath, srvCertPath, topCa, leaf, srvChain.size());
                    }
                } catch (Exception e) {
                    log.warn("Пользовательский сертификат сервера не прошёл проверку TLS ({}), автоматически переключаемся на AUTO_CA", e.getMessage());
                    Files.deleteIfExists(ksPath);
                    mode = TlsMode.AUTO_CA;
                    saveMode(dir, TlsMode.AUTO_CA);
                }
            }

            SanBundle sans = collectSans(readSavedExtraSans(dir), null);

            List<X509Certificate> caChain = null;
            PrivateKey caKey = null;
            if (Files.isRegularFile(caCertPath) && Files.isRegularFile(caKeyPath)) {
                try {
                    List<X509Certificate> loadedChain = readPemCertificateChain(caCertPath);
                    PrivateKey loadedKey = parsePemPrivateKey(Files.readString(caKeyPath, StandardCharsets.UTF_8), null);
                    if (!loadedChain.isEmpty()) {
                        X509Certificate signingCa = loadedChain.get(0);
                        verifyKeyMatchesCert(loadedKey, signingCa);
                        Instant now = Instant.now();
                        if (mode == TlsMode.CUSTOM_CA && signingCa.getNotAfter().toInstant().isBefore(now)) {
                            log.warn("Пользовательский CA ({}) истёк {}, автоматически переключаемся на AUTO_CA",
                                    signingCa.getSubjectX500Principal().getName(), signingCa.getNotAfter().toInstant());
                            mode = TlsMode.AUTO_CA;
                            saveMode(dir, TlsMode.AUTO_CA);
                        } else {
                            // Пользовательский CA (CUSTOM_CA) не перевыпускаем автоматически, пока он действителен и пользователь сам не заменит его
                            boolean expiredAutoCa = mode == TlsMode.AUTO_CA
                                    && signingCa.getNotAfter().toInstant().isBefore(now.plus(AUTO_RENEW_BEFORE_DAYS, ChronoUnit.DAYS));
                            if (expiredAutoCa) {
                                log.info("Локальный авто-CA истекает {}, перевыпускаем Root CA", signingCa.getNotAfter());
                            } else {
                                caChain = loadedChain;
                                caKey = loadedKey;
                            }
                        }
                    }
                } catch (Exception e) {
                    log.warn("Не удалось прочитать существующий CA ({}), переходим на автогенерацию AUTO_CA", e.getMessage());
                    mode = TlsMode.AUTO_CA;
                    saveMode(dir, TlsMode.AUTO_CA);
                }
            } else if (mode == TlsMode.CUSTOM_CA) {
                mode = TlsMode.AUTO_CA;
                saveMode(dir, TlsMode.AUTO_CA);
            }

            boolean caRegenerated = false;
            if (caChain == null || caKey == null) {
                CaPair generatedCa = generateRootCa(sans.primaryHost());
                caChain = List.of(generatedCa.cert());
                caKey = generatedCa.key();
                writePemAtomically(caCertPath, toPemCertificates(caChain), false);
                writePemAtomically(caKeyPath, toPemPrivateKey(caKey), true);
                saveMode(dir, TlsMode.AUTO_CA);
                mode = TlsMode.AUTO_CA;
                caRegenerated = true;
                log.info("Сгенерирован локальный Root CA сервера: {} ({})", generatedCa.cert().getSubjectX500Principal().getName(), caCertPath);
            }

            X509Certificate signingCa = caChain.get(0);
            X509Certificate topRootCa = caChain.get(caChain.size() - 1);

            X509Certificate srvCert = null;
            PrivateKey srvKey = null;
            if (!caRegenerated && Files.isRegularFile(srvCertPath) && Files.isRegularFile(srvKeyPath) && Files.isRegularFile(ksPath)) {
                try {
                    List<X509Certificate> existingSrvChain = readPemCertificateChain(srvCertPath);
                    if (!existingSrvChain.isEmpty()) {
                        srvCert = existingSrvChain.get(0);
                        srvKey = parsePemPrivateKey(Files.readString(srvKeyPath, StandardCharsets.UTF_8), null);
                        Instant now = Instant.now();
                        Instant srvNotAfter = srvCert.getNotAfter().toInstant();
                        Instant renewThreshold = now.plus(AUTO_RENEW_BEFORE_DAYS, ChronoUnit.DAYS);
                        boolean caCanExtendLeaf = mode == TlsMode.AUTO_CA
                                || signingCa.getNotAfter().toInstant().isAfter(srvNotAfter.plus(1, ChronoUnit.HOURS));
                        if (srvNotAfter.isBefore(now) || (srvNotAfter.isBefore(renewThreshold) && caCanExtendLeaf)) {
                            log.info("Серверный TLS-сертификат истекает {}, автоматически продлеваем от активного CA ({})",
                                    srvCert.getNotAfter(), mode);
                            srvCert = null;
                            srvKey = null;
                        } else {
                            verifyKeyMatchesCert(srvKey, srvCert);
                            srvCert.verify(signingCa.getPublicKey());
                        }
                    }
                } catch (Exception e) {
                    log.warn("Серверный TLS-сертификат требует перевыпуска ({})", e.getMessage());
                    srvCert = null;
                    srvKey = null;
                }
            }

            List<X509Certificate> fullServerChain = new ArrayList<>(1 + caChain.size());
            if (srvCert == null || srvKey == null) {
                LeafPair leaf = generateServerLeaf(signingCa, caKey, sans);
                srvCert = leaf.cert();
                srvKey = leaf.key();
                fullServerChain.add(srvCert);
                fullServerChain.addAll(caChain);
                writePemAtomically(srvCertPath, toPemCertificates(fullServerChain), false);
                writePemAtomically(srvKeyPath, toPemPrivateKey(srvKey), true);
                writePkcs12ChainAtomically(ksPath, pwd, srvKey, fullServerChain);
                log.info("Выпущен серверный TLS-сертификат в режиме {} (DNS SAN: {}, IP SAN: {})", mode, sans.dnsNames(), sans.ipAddresses());
                reloadTomcatSsl();
            } else {
                fullServerChain.add(srvCert);
                fullServerChain.addAll(caChain);
                if (!Files.isRegularFile(ksPath)) {
                    writePkcs12ChainAtomically(ksPath, pwd, srvKey, fullServerChain);
                }
            }

            return new TlsMaterial(mode, dir, ksPath, pwd, caCertPath, srvCertPath, topRootCa, srvCert, fullServerChain.size());
        } catch (Exception e) {
            throw new IllegalStateException("Не удалось подготовить TLS-сертификаты сервера: " + e.getMessage(), e);
        }
    }

    /**
     * Загружает пользовательский корневой или промежуточный CA (сертификат + закрытый ключ CA в PEM или PKCS#12),
     * сохраняет его на сервере и автоматически выпускает от этого CA серверный SAN-сертификат с горячей перезагрузкой Tomcat.
     */
    public synchronized Map<String, Object> importCustomCa(String caCertPem,
                                                           String caKeyPem,
                                                           String keyPassword,
                                                           String p12Base64,
                                                           String p12Password,
                                                           List<String> requestedExtraSans,
                                                           String currentRequestHost,
                                                           String actor) {
        try {
            cachedSnapshot = null;
            KeyAndChain parsed = extractKeyAndChain(caCertPem, caKeyPem, null, keyPassword, p12Base64, p12Password, true);
            X509Certificate signingCa = parsed.primaryCert();
            if (signingCa.getBasicConstraints() < 0) {
                throw new IllegalArgumentException(
                        "Загруженный сертификат не является центром сертификации (BasicConstraints CA:FALSE). " +
                        "Если это готовый сертификат сервера, выпущенный вашим корпоративным CA (без ключа самого CA), " +
                        "используйте режим «Готовый сертификат сервера»."
                );
            }
            checkNotExpired(signingCa, "Сертификат CA");

            Path dir = tlsDir();
            Files.createDirectories(dir);

            List<String> effectiveExtra = requestedExtraSans != null
                    ? normalizeExtraSans(requestedExtraSans, currentRequestHost)
                    : normalizeExtraSans(readSavedExtraSans(dir), currentRequestHost);
            saveExtraSans(dir, effectiveExtra);

            List<X509Certificate> caChain = orderCertificateChain(signingCa, parsed.extraChain());

            String pwd = loadOrCreateKeystorePassword(dir.resolve(KEYSTORE_PWD_FILE));
            Path caCertPath = dir.resolve(ROOT_CA_CERT_FILE);
            Path caKeyPath = dir.resolve(ROOT_CA_KEY_FILE);
            Path srvCertPath = dir.resolve(SERVER_CERT_FILE);
            Path srvKeyPath = dir.resolve(SERVER_KEY_FILE);
            Path ksPath = dir.resolve(KEYSTORE_FILE);

            SanBundle sans = collectSans(effectiveExtra, currentRequestHost);
            LeafPair leaf = generateServerLeaf(signingCa, parsed.privateKey(), sans);

            List<X509Certificate> fullChain = new ArrayList<>(1 + caChain.size());
            fullChain.add(leaf.cert());
            fullChain.addAll(caChain);

            // Проверяем реальное JSSE TLS-рукопожатие в памяти ДО перезаписи файлов на диске
            verifyJsseServerHandshake(leaf.key(), fullChain, pwd);

            writePemAtomically(caCertPath, toPemCertificates(caChain), false);
            writePemAtomically(caKeyPath, toPemPrivateKey(parsed.privateKey()), true);
            saveMode(dir, TlsMode.CUSTOM_CA);

            writePemAtomically(srvCertPath, toPemCertificates(fullChain), false);
            writePemAtomically(srvKeyPath, toPemPrivateKey(leaf.key()), true);
            writePkcs12ChainAtomically(ksPath, pwd, leaf.key(), fullChain);

            boolean hotReloaded = reloadTomcatSsl();

            audit.record("tls.import_custom_ca", "tls", null, Map.of(
                    "actor", actor != null ? actor : "admin",
                    "caSubject", signingCa.getSubjectX500Principal().getName(),
                    "caChainSize", caChain.size(),
                    "dnsSans", sans.dnsNames(),
                    "ipSans", sans.ipAddresses(),
                    "hotReloaded", hotReloaded
            ));

            Map<String, Object> status = statusDto(currentRequestHost);
            status.put("hotReloaded", hotReloaded);
            return status;
        } catch (IllegalArgumentException e) {
            throw e;
        } catch (Exception e) {
            throw new IllegalArgumentException("Не удалось импортировать CA-сертификат: " + e.getMessage(), e);
        }
    }

    /**
     * Загружает готовый серверный TLS-сертификат и закрытый ключ (плюс опциональный сертификат/цепочку корпоративного CA),
     * когда закрытый ключ самого CA недоступен. Поддерживает PEM и PKCS#12 (.p12 / .pfx).
     */
    public synchronized Map<String, Object> importCustomServerCert(String certPem,
                                                                   String keyPem,
                                                                   String caChainPem,
                                                                   String keyPassword,
                                                                   String p12Base64,
                                                                   String p12Password,
                                                                   String currentRequestHost,
                                                                   String actor) {
        try {
            cachedSnapshot = null;
            KeyAndChain parsed = extractKeyAndChain(certPem, keyPem, caChainPem, keyPassword, p12Base64, p12Password, false);
            X509Certificate serverCert = parsed.primaryCert();
            checkNotExpired(serverCert, "Сертификат сервера");
            validateServerLeafCertificate(serverCert);

            Path dir = tlsDir();
            Files.createDirectories(dir);

            String pwd = loadOrCreateKeystorePassword(dir.resolve(KEYSTORE_PWD_FILE));
            Path caCertPath = dir.resolve(ROOT_CA_CERT_FILE);
            Path caKeyPath = dir.resolve(ROOT_CA_KEY_FILE);
            Path srvCertPath = dir.resolve(SERVER_CERT_FILE);
            Path srvKeyPath = dir.resolve(SERVER_KEY_FILE);
            Path ksPath = dir.resolve(KEYSTORE_FILE);

            List<X509Certificate> fullChain = orderCertificateChain(serverCert, parsed.extraChain());
            List<X509Certificate> caToPublish = fullChain.size() > 1 ? fullChain.subList(1, fullChain.size()) : List.of(serverCert);

            // Проверяем реальное JSSE TLS-рукопожатие в памяти ДО перезаписи keystore.p12
            verifyJsseServerHandshake(parsed.privateKey(), fullChain, pwd);

            Files.deleteIfExists(caKeyPath);
            writePemAtomically(caCertPath, toPemCertificates(caToPublish), false);
            writePemAtomically(srvCertPath, toPemCertificates(fullChain), false);
            writePemAtomically(srvKeyPath, toPemPrivateKey(parsed.privateKey()), true);
            writePkcs12ChainAtomically(ksPath, pwd, parsed.privateKey(), fullChain);
            saveMode(dir, TlsMode.CUSTOM_SERVER_CERT);

            boolean hotReloaded = reloadTomcatSsl();

            audit.record("tls.import_server_cert", "tls", null, Map.of(
                    "actor", actor != null ? actor : "admin",
                    "subject", serverCert.getSubjectX500Principal().getName(),
                    "issuer", serverCert.getIssuerX500Principal().getName(),
                    "chainSize", fullChain.size(),
                    "hotReloaded", hotReloaded
            ));

            Map<String, Object> status = statusDto(currentRequestHost);
            status.put("hotReloaded", hotReloaded);
            return status;
        } catch (IllegalArgumentException e) {
            throw e;
        } catch (Exception e) {
            throw new IllegalArgumentException("Не удалось импортировать сертификат сервера: " + e.getMessage(), e);
        }
    }

    /**
     * Возвращает режим встроенного автогенерируемого локального Root CA k6-lab (AUTO_CA) с горячей перезагрузкой SSL.
     */
    public synchronized Map<String, Object> resetToAutoCa(String currentRequestHost, String actor) {
        cachedSnapshot = null;
        Path dir = tlsDir();
        try {
            Files.createDirectories(dir);
            saveMode(dir, TlsMode.AUTO_CA);
        } catch (IOException e) {
            throw new IllegalStateException("Не удалось обновить режим TLS: " + e.getMessage(), e);
        }
        return regenerate(readSavedExtraSans(dir), true, currentRequestHost, actor);
    }

    /**
     * Перевыпускает серверный TLS-сертификат от активного CA (встроенного AUTO_CA или загруженного пользователем CUSTOM_CA)
     * с новыми SAN и горячо перезагружает SSL в Tomcat без перезапуска процесса.
     */
    public synchronized Map<String, Object> regenerate(List<String> requestedExtraSans,
                                                       boolean rotateRootCa,
                                                       String currentRequestHost,
                                                       String actor) {
        try {
            cachedSnapshot = null;
            Path dir = tlsDir();
            Files.createDirectories(dir);

            TlsMode mode = readMode(dir);
            if (mode == TlsMode.CUSTOM_SERVER_CERT && !rotateRootCa) {
                throw new IllegalArgumentException(
                        "Сейчас активен готовый серверный сертификат (без ключа CA). " +
                        "Для автоматического выпуска сертификатов с новыми SAN загрузите свой CA с ключом или сбросьте режим на автогенерируемый CA k6-lab."
                );
            }

            List<String> normalizedExtra = normalizeExtraSans(requestedExtraSans, currentRequestHost);
            saveExtraSans(dir, normalizedExtra);

            String pwd = loadOrCreateKeystorePassword(dir.resolve(KEYSTORE_PWD_FILE));
            Path caCertPath = dir.resolve(ROOT_CA_CERT_FILE);
            Path caKeyPath = dir.resolve(ROOT_CA_KEY_FILE);
            Path srvCertPath = dir.resolve(SERVER_CERT_FILE);
            Path srvKeyPath = dir.resolve(SERVER_KEY_FILE);
            Path ksPath = dir.resolve(KEYSTORE_FILE);

            SanBundle sans = collectSans(normalizedExtra, currentRequestHost);

            List<X509Certificate> caChain = null;
            PrivateKey caKey = null;
            if (!rotateRootCa && Files.isRegularFile(caCertPath) && Files.isRegularFile(caKeyPath)) {
                try {
                    List<X509Certificate> existingChain = readPemCertificateChain(caCertPath);
                    PrivateKey existingKey = parsePemPrivateKey(Files.readString(caKeyPath, StandardCharsets.UTF_8), null);
                    if (!existingChain.isEmpty()) {
                        verifyKeyMatchesCert(existingKey, existingChain.get(0));
                        caChain = existingChain;
                        caKey = existingKey;
                    }
                } catch (Exception ignored) {
                    caChain = null;
                    caKey = null;
                }
            }
            if (caChain == null || caKey == null) {
                CaPair generatedCa = generateRootCa(sans.primaryHost());
                caChain = List.of(generatedCa.cert());
                caKey = generatedCa.key();
                writePemAtomically(caCertPath, toPemCertificates(caChain), false);
                writePemAtomically(caKeyPath, toPemPrivateKey(caKey), true);
                mode = TlsMode.AUTO_CA;
                saveMode(dir, TlsMode.AUTO_CA);
            }

            LeafPair leaf = generateServerLeaf(caChain.get(0), caKey, sans);
            List<X509Certificate> fullChain = new ArrayList<>(1 + caChain.size());
            fullChain.add(leaf.cert());
            fullChain.addAll(caChain);

            writePemAtomically(srvCertPath, toPemCertificates(fullChain), false);
            writePemAtomically(srvKeyPath, toPemPrivateKey(leaf.key()), true);
            writePkcs12ChainAtomically(ksPath, pwd, leaf.key(), fullChain);

            boolean hotReloaded = reloadTomcatSsl();

            audit.record("tls.regenerate", "tls", null, Map.of(
                    "actor", actor != null ? actor : "system",
                    "mode", mode.name(),
                    "rotateRootCa", rotateRootCa,
                    "dnsSans", sans.dnsNames(),
                    "ipSans", sans.ipAddresses(),
                    "hotReloaded", hotReloaded
            ));

            Map<String, Object> status = statusDto(currentRequestHost);
            status.put("hotReloaded", hotReloaded);
            status.put("rotatedRootCa", rotateRootCa);
            return status;
        } catch (IllegalArgumentException e) {
            throw e;
        } catch (Exception e) {
            throw new IllegalStateException("Ошибка перевыпуска TLS-сертификата: " + e.getMessage(), e);
        }
    }

    public boolean reloadTomcatSsl() {
        cachedSnapshot = null;
        Connector c = this.httpsConnector;
        if (c == null || c.getState() != LifecycleState.STARTED) {
            return false;
        }
        ProtocolHandler ph = c.getProtocolHandler();
        if (ph instanceof AbstractHttp11Protocol<?> http11) {
            http11.reloadSslHostConfigs();
            log.info("TLS-сертификат горячо перезагружен на HTTPS-порту {} без остановки сервера", effectiveHttpsPort());
            return true;
        }
        return false;
    }

    private CachedTlsSnapshot getOrLoadSnapshot() {
        CachedTlsSnapshot snap = this.cachedSnapshot;
        long nowMs = System.currentTimeMillis();
        if (isSnapshotValid(snap, nowMs)) {
            return snap;
        }
        synchronized (this) {
            snap = this.cachedSnapshot;
            nowMs = System.currentTimeMillis();
            if (isSnapshotValid(snap, nowMs)) {
                return snap;
            }
            TlsMaterial mat = ensureMaterial();
            String caPem;
            try {
                caPem = Files.readString(mat.rootCaCertPath(), StandardCharsets.UTF_8);
            } catch (IOException e) {
                caPem = toPemEncoded("CERTIFICATE", getEncodedSafe(mat.rootCaCert()));
            }
            Instant signingCaNotAfter = mat.rootCaCert().getNotAfter().toInstant();
            if (mat.mode() == TlsMode.CUSTOM_CA) {
                try {
                    List<X509Certificate> parsedCa = parsePemCertificatesFromString(caPem);
                    if (!parsedCa.isEmpty()) {
                        Instant firstCaNotAfter = parsedCa.get(0).getNotAfter().toInstant();
                        if (firstCaNotAfter.isBefore(signingCaNotAfter)) {
                            signingCaNotAfter = firstCaNotAfter;
                        }
                    }
                } catch (Exception ignored) {
                }
            }
            String srvPem;
            try {
                srvPem = Files.readString(mat.serverCertPath(), StandardCharsets.UTF_8);
            } catch (IOException e) {
                srvPem = toPemEncoded("CERTIFICATE", getEncodedSafe(mat.serverCert()))
                        + toPemEncoded("CERTIFICATE", getEncodedSafe(mat.rootCaCert()));
            }
            Path dir = mat.tlsDir();
            List<String> savedExtra = List.copyOf(readSavedExtraSans(dir));
            SanBundle currentAuto = collectSans(savedExtra, null);
            List<String> dns = new ArrayList<>();
            List<String> ips = new ArrayList<>();
            extractCertSans(mat.serverCert(), dns, ips);
            CachedTlsSnapshot loaded = new CachedTlsSnapshot(
                    mat,
                    signingCaNotAfter,
                    caPem,
                    srvPem,
                    List.copyOf(dns),
                    List.copyOf(ips),
                    savedExtra,
                    currentAuto,
                    sha256Fingerprint(mat.serverCert()),
                    sha256Fingerprint(mat.rootCaCert()),
                    System.currentTimeMillis()
            );
            this.cachedSnapshot = loaded;
            return loaded;
        }
    }

    private boolean isSnapshotValid(CachedTlsSnapshot snap, long nowMs) {
        if (snap == null || nowMs - snap.loadedAtMs() >= SNAPSHOT_TTL_MS) {
            return false;
        }
        TlsMaterial mat = snap.material();
        if (!mat.tlsDir().equals(tlsDir())) {
            return false;
        }
        Instant now = Instant.ofEpochMilli(nowMs);
        Instant srvNotAfter = mat.serverCert().getNotAfter().toInstant();
        if (srvNotAfter.isBefore(now)) {
            return false;
        }
        if (mat.mode() == TlsMode.CUSTOM_SERVER_CERT) {
            return true;
        }
        Instant renewThreshold = now.plus(AUTO_RENEW_BEFORE_DAYS, ChronoUnit.DAYS);
        if (!srvNotAfter.isBefore(renewThreshold)) {
            return true;
        }
        if (mat.mode() == TlsMode.AUTO_CA) {
            return false;
        }
        Instant caNotAfter = snap.signingCaNotAfter() != null
                ? snap.signingCaNotAfter()
                : mat.rootCaCert().getNotAfter().toInstant();
        return !caNotAfter.isAfter(srvNotAfter.plus(1, ChronoUnit.HOURS));
    }

    public String rootCaPem() {
        return getOrLoadSnapshot().rootCaPem();
    }

    public String serverChainPem() {
        return getOrLoadSnapshot().serverChainPem();
    }

    public Map<String, Object> statusDto(String requestHostHeader) {
        return statusDto(requestHostHeader, true);
    }

    public Map<String, Object> statusDto(String requestHostHeader, boolean includeAdminDetails) {
        CachedTlsSnapshot snap = getOrLoadSnapshot();
        TlsMaterial mat = snap.material();
        Path dir = mat.tlsDir();
        List<String> savedExtra = snap.savedExtra();
        SanBundle currentAuto = snap.autoSans();
        List<String> certDns = snap.certDns();
        List<String> certIps = snap.certIps();

        int port = effectiveHttpsPort();
        String hostForUrl = chooseDisplayHost(requestHostHeader, certDns, certIps, currentAuto.primaryHost());
        String formattedHost = hostForUrl.contains(":") && !hostForUrl.startsWith("[") ? "[" + hostForUrl + "]" : hostForUrl;
        String portSuffix = port == 443 ? "" : ":" + port;
        String httpsOrigin = "https://" + formattedHost + portSuffix;

        Instant now = Instant.now();
        Instant srvNotBefore = mat.serverCert().getNotBefore().toInstant();
        Instant srvNotAfter = mat.serverCert().getNotAfter().toInstant();
        long daysRemaining = Math.max(0L, Duration.between(now, srvNotAfter).toDays());

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("enabled", isHttpsEnabled());
        out.put("active", isHttpsActive());
        out.put("mode", mat.mode().name());
        out.put("chainLength", mat.chainLength());
        out.put("httpsPort", port);
        out.put("bindError", connectorError);
        out.put("httpsOrigin", httpsOrigin);
        out.put("httpsAppUrl", httpsOrigin + "/app/");
        out.put("httpsMcpUrl", httpsOrigin + "/mcp");
        out.put("httpsMcpSseUrl", httpsOrigin + "/mcp/sse");
        out.put("rootCaDownloadUrl", "/api/v1/tls/root-ca.crt");
        out.put("serverCertDownloadUrl", "/api/v1/tls/server.crt");
        out.put("tlsDir", includeAdminDetails ? dir.toString() : null);
        out.put("rootCaFile", includeAdminDetails ? mat.rootCaCertPath().toString() : null);
        out.put("serverCertFile", includeAdminDetails ? mat.serverCertPath().toString() : null);

        out.put("subject", mat.serverCert().getSubjectX500Principal().getName());
        out.put("issuer", mat.serverCert().getIssuerX500Principal().getName());
        out.put("keyAlgorithm", mat.serverCert().getPublicKey().getAlgorithm());
        out.put("serialHex", mat.serverCert().getSerialNumber().toString(16).toUpperCase(Locale.ROOT));
        out.put("notBefore", srvNotBefore);
        out.put("notAfter", srvNotAfter);
        out.put("daysRemaining", daysRemaining);
        out.put("sha256Fingerprint", snap.serverSha256Fp());

        out.put("caSubject", mat.rootCaCert().getSubjectX500Principal().getName());
        out.put("caKeyAlgorithm", mat.rootCaCert().getPublicKey().getAlgorithm());
        out.put("caNotAfter", mat.rootCaCert().getNotAfter().toInstant());
        out.put("caSha256Fingerprint", snap.caSha256Fp());

        out.put("dnsSans", certDns);
        out.put("ipSans", certIps);
        out.put("extraSans", savedExtra);
        out.put("autoDetectedSans", includeAdminDetails ? currentAuto.autoDetected() : List.of());

        String reqHostClean = stripPortFromHostHeader(requestHostHeader);
        boolean sanMatchesHost = reqHostClean == null || reqHostClean.isBlank() || doesSanMatchHost(reqHostClean, certDns, certIps);
        List<String> warnings = new ArrayList<>();
        if (certDns.isEmpty() && certIps.isEmpty()) {
            warnings.add("В активном сертификате сервера отсутствуют расширения Subject Alternative Name (SAN). Современные браузеры (Chrome, Edge) отклоняют сертификаты без SAN даже при доверенном корневом CA.");
        } else if (!sanMatchesHost) {
            warnings.add("Текущий адрес «" + reqHostClean + "» не входит в список SAN активного сертификата сервера — браузер покажет предупреждение несоответствия имени хоста на HTTPS-порту.");
        }
        out.put("sanMatchesCurrentHost", sanMatchesHost);
        out.put("warnings", warnings);
        return out;
    }

    public static String stripPortFromHostHeader(String hostHeader) {
        if (hostHeader == null || hostHeader.isBlank()) {
            return null;
        }
        String h = hostHeader.strip();
        int comma = h.indexOf(',');
        if (comma > 0) {
            h = h.substring(0, comma).strip();
        }
        if (h.startsWith("[")) {
            int close = h.indexOf(']');
            return close > 1 ? h.substring(1, close) : null;
        }
        int firstColon = h.indexOf(':');
        int lastColon = h.lastIndexOf(':');
        if (firstColon > 0 && firstColon == lastColon) {
            return h.substring(0, firstColon).strip();
        }
        return h;
    }

    // ==================== Разбор и проверка пользовательских PEM / PKCS#12 ====================

    private KeyAndChain extractKeyAndChain(String certPem,
                                           String keyPem,
                                           String extraCaPem,
                                           String keyPassword,
                                           String p12Base64,
                                           String p12Password,
                                           boolean forCa) throws Exception {
        if (p12Base64 != null && !p12Base64.isBlank()) {
            byte[] p12Bytes;
            try {
                p12Bytes = Base64.getDecoder().decode(p12Base64.replaceAll("\\s+", ""));
            } catch (IllegalArgumentException e) {
                throw new IllegalArgumentException("Некорректное содержимое файла PKCS#12 (.p12/.pfx)");
            }
            return parsePkcs12Bundle(p12Bytes, p12Password);
        }

        if (certPem == null || certPem.isBlank()) {
            throw new IllegalArgumentException(forCa
                    ? "Передайте PEM-сертификат вашего CA (-----BEGIN CERTIFICATE-----) или файл PKCS#12 (.p12/.pfx)"
                    : "Передайте PEM-сертификат сервера (-----BEGIN CERTIFICATE-----) или файл PKCS#12 (.p12/.pfx)");
        }
        String effectiveKeyPem = (keyPem != null && !keyPem.isBlank()) ? keyPem : certPem;
        PrivateKey privateKey = parsePemPrivateKey(effectiveKeyPem, keyPassword);

        List<X509Certificate> allCerts = new ArrayList<>(parsePemCertificatesFromString(certPem));
        if (extraCaPem != null && !extraCaPem.isBlank()) {
            allCerts.addAll(parsePemCertificatesFromString(extraCaPem));
        }
        if (allCerts.isEmpty()) {
            throw new IllegalArgumentException("В переданном PEM не найдено ни одного X.509 сертификата");
        }

        // Находим в наборе сертификат, соответствующий переданному закрытому ключу (даже если в bundle порядок обратный)
        X509Certificate matched = null;
        List<X509Certificate> rest = new ArrayList<>();
        for (X509Certificate candidate : allCerts) {
            if (matched == null && doesKeyMatchCert(privateKey, candidate)) {
                matched = candidate;
            } else {
                rest.add(candidate);
            }
        }
        if (matched == null) {
            throw new IllegalArgumentException("Закрытый ключ не подходит ни к одному из загруженных сертификатов");
        }

        // Убираем дубликаты по отпечатку в цепочке вышестоящих сертификатов
        Set<String> seenFp = new LinkedHashSet<>();
        seenFp.add(sha256Fingerprint(matched));
        List<X509Certificate> dedupedRest = new ArrayList<>();
        for (X509Certificate c : rest) {
            if (seenFp.add(sha256Fingerprint(c))) {
                dedupedRest.add(c);
            }
        }
        return new KeyAndChain(privateKey, matched, dedupedRest);
    }

    private KeyAndChain parsePkcs12Bundle(byte[] p12Bytes, String password) throws Exception {
        char[] pwdChars = password != null ? password.toCharArray() : new char[0];
        KeyStore ks = loadPkcs12KeystoreWithFallback(p12Bytes, password, pwdChars);

        List<X509Certificate> allExtraCertEntries = new ArrayList<>();
        Enumeration<String> certAliases = ks.aliases();
        while (certAliases.hasMoreElements()) {
            String a = certAliases.nextElement();
            if (ks.isCertificateEntry(a)) {
                Certificate c = ks.getCertificate(a);
                if (c instanceof X509Certificate x) {
                    allExtraCertEntries.add(x);
                }
            }
        }

        Enumeration<String> aliases = ks.aliases();
        while (aliases.hasMoreElements()) {
            String alias = aliases.nextElement();
            if (!ks.isKeyEntry(alias)) {
                continue;
            }
            PrivateKey pk;
            try {
                pk = (PrivateKey) ks.getKey(alias, pwdChars);
            } catch (Exception e) {
                throw new IllegalArgumentException("Не удалось прочитать закрытый ключ из PKCS#12 (проверьте пароль ключа)");
            }
            pk = normalizeJcaPrivateKey(pk);
            Certificate[] rawChain = ks.getCertificateChain(alias);
            if (rawChain == null || rawChain.length == 0) {
                Certificate single = ks.getCertificate(alias);
                if (single != null) {
                    rawChain = new Certificate[]{single};
                }
            }
            if (pk != null && rawChain != null && rawChain.length > 0) {
                List<X509Certificate> x509List = new ArrayList<>();
                for (Certificate c : rawChain) {
                    if (c instanceof X509Certificate x) {
                        x509List.add(x);
                    }
                }
                if (!x509List.isEmpty()) {
                    X509Certificate primary = x509List.get(0);
                    verifyKeyMatchesCert(pk, primary);
                    List<X509Certificate> rest = new ArrayList<>(x509List.subList(1, x509List.size()));
                    rest.addAll(allExtraCertEntries);
                    List<X509Certificate> ordered = orderCertificateChain(primary, rest);
                    return new KeyAndChain(pk, primary, ordered.subList(1, ordered.size()));
                }
            }
        }
        throw new IllegalArgumentException("В файле PKCS#12 (.p12/.pfx) не найдено пары «закрытый ключ + X.509 сертификат»");
    }

    private static KeyStore loadPkcs12KeystoreWithFallback(byte[] p12Bytes, String password, char[] pwdChars) throws Exception {
        KeyStore ks = KeyStore.getInstance("PKCS12");
        try {
            ks.load(new ByteArrayInputStream(p12Bytes), pwdChars);
            return ks;
        } catch (IOException e) {
            if (password == null || password.isEmpty()) {
                try {
                    ks.load(new ByteArrayInputStream(p12Bytes), null);
                    return ks;
                } catch (IOException ignored) {
                }
            }
            try {
                KeyStore bcKs = KeyStore.getInstance("PKCS12", BC);
                bcKs.load(new ByteArrayInputStream(p12Bytes), pwdChars);
                return bcKs;
            } catch (Exception ignored) {
                throw new IllegalArgumentException("Не удалось открыть PKCS#12 (.p12/.pfx): проверьте пароль хранилища (" + e.getMessage() + ")");
            }
        }
    }

    private PrivateKey parsePemPrivateKey(String pemText, String password) throws Exception {
        if (pemText == null || !pemText.contains("PRIVATE KEY")) {
            throw new IllegalArgumentException("Не найден PEM-блок закрытого ключа (-----BEGIN ... PRIVATE KEY-----)");
        }
        JcaPEMKeyConverter converter = new JcaPEMKeyConverter().setProvider(BC);
        char[] passChars = password != null ? password.toCharArray() : new char[0];

        try (PEMParser parser = new PEMParser(new StringReader(pemText))) {
            Object obj;
            while ((obj = parser.readObject()) != null) {
                if (obj instanceof PrivateKeyInfo pki) {
                    return normalizeJcaPrivateKey(converter.getPrivateKey(pki));
                }
                if (obj instanceof PEMKeyPair kp) {
                    return normalizeJcaPrivateKey(converter.getKeyPair(kp).getPrivate());
                }
                if (obj instanceof PEMEncryptedKeyPair ekp) {
                    if (passChars.length == 0) {
                        throw new IllegalArgumentException("Закрытый ключ зашифрован — укажите пароль закрытого ключа");
                    }
                    try {
                        var dec = new JcePEMDecryptorProviderBuilder().setProvider(BC).build(passChars);
                        return normalizeJcaPrivateKey(converter.getKeyPair(ekp.decryptKeyPair(dec)).getPrivate());
                    } catch (Exception e) {
                        throw new IllegalArgumentException("Не удалось расшифровать закрытый ключ (неверный пароль)");
                    }
                }
                if (obj instanceof PKCS8EncryptedPrivateKeyInfo epki) {
                    if (passChars.length == 0) {
                        throw new IllegalArgumentException("Закрытый ключ PKCS#8 зашифрован — укажите пароль закрытого ключа");
                    }
                    try {
                        InputDecryptorProvider dec = new JceOpenSSLPKCS8DecryptorProviderBuilder().setProvider(BC).build(passChars);
                        return normalizeJcaPrivateKey(converter.getPrivateKey(epki.decryptPrivateKeyInfo(dec)));
                    } catch (Exception e) {
                        throw new IllegalArgumentException("Не удалось расшифровать закрытый ключ PKCS#8 (неверный пароль)");
                    }
                }
            }
        }
        throw new IllegalArgumentException("Не удалось распознать закрытый ключ (поддерживаются RSA и ECDSA в PKCS#8, PKCS#1 и SEC1)");
    }

    private static PrivateKey normalizeJcaPrivateKey(PrivateKey key) {
        if (key == null || key.getEncoded() == null) {
            return key;
        }
        String alg = key.getAlgorithm();
        if (alg == null) {
            return key;
        }
        String upper = alg.toUpperCase(Locale.ROOT);
        String stdAlg = upper.contains("EC") && !upper.contains("GOST") ? "EC" : alg;
        try {
            KeyFactory kf = KeyFactory.getInstance(stdAlg);
            return kf.generatePrivate(new PKCS8EncodedKeySpec(key.getEncoded()));
        } catch (Exception e) {
            return key;
        }
    }

    /**
     * Выстраивает цепочку сертификатов строго в порядке RFC 8446 [leaf/signingCa -> intermediate -> ... -> root],
     * даже если пользователь передал PEM-блоки в обратном порядке [root -> intermediate -> leaf].
     */
    private static List<X509Certificate> orderCertificateChain(X509Certificate primary, List<X509Certificate> extra) {
        List<X509Certificate> ordered = new ArrayList<>();
        ordered.add(primary);
        if (extra == null || extra.isEmpty()) {
            return ordered;
        }
        Set<String> usedFp = new LinkedHashSet<>();
        usedFp.add(sha256Fingerprint(primary));
        List<X509Certificate> pool = new ArrayList<>();
        for (X509Certificate c : extra) {
            if (c != null && usedFp.add(sha256Fingerprint(c))) {
                pool.add(c);
            }
        }
        X509Certificate current = primary;
        while (!pool.isEmpty() && !isSelfSigned(current)) {
            X509Certificate nextIssuer = null;
            for (X509Certificate candidate : pool) {
                if (doesCertSign(candidate, current)) {
                    nextIssuer = candidate;
                    break;
                }
            }
            if (nextIssuer == null) {
                for (X509Certificate candidate : pool) {
                    if (current.getIssuerX500Principal().equals(candidate.getSubjectX500Principal())) {
                        nextIssuer = candidate;
                        break;
                    }
                }
            }
            if (nextIssuer == null) {
                break;
            }
            ordered.add(nextIssuer);
            pool.remove(nextIssuer);
            current = nextIssuer;
        }
        ordered.addAll(pool);
        return ordered;
    }

    private static boolean isSelfSigned(X509Certificate cert) {
        return cert.getSubjectX500Principal().equals(cert.getIssuerX500Principal()) && doesCertSign(cert, cert);
    }

    private static boolean doesCertSign(X509Certificate issuerCandidate, X509Certificate child) {
        try {
            child.verify(issuerCandidate.getPublicKey());
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    private static void validateServerLeafCertificate(X509Certificate leaf) throws Exception {
        List<String> eku = leaf.getExtendedKeyUsage();
        boolean hasServerAuthEku = eku != null && (eku.contains(KeyPurposeId.id_kp_serverAuth.getId()) || eku.contains("2.5.29.37.0"));
        if (leaf.getBasicConstraints() >= 0 && !hasServerAuthEku) {
            throw new IllegalArgumentException(
                    "Загруженный сертификат является центром сертификации (BasicConstraints CA:TRUE), а не конечным сертификатом сервера. " +
                    "Выберите режим «Свой CA (сертификат + ключ CA)» — и k6-lab автоматически выпустит от вашего CA серверный SAN-сертификат."
            );
        }
        if (eku != null && !eku.isEmpty() && !hasServerAuthEku) {
            throw new IllegalArgumentException(
                    "Сертификат не предназначен для HTTPS-сервера (в ExtendedKeyUsage отсутствует serverAuth — вероятно, загружен клиентский сертификат mTLS). " +
                    "Загрузите серверный TLS-сертификат или сертификат вашего CA."
            );
        }
        boolean[] ku = leaf.getKeyUsage();
        if (ku != null) {
            boolean digitalSig = ku.length > 0 && ku[0];
            boolean keyEnciph = ku.length > 2 && ku[2];
            if (!digitalSig && !keyEnciph) {
                throw new IllegalArgumentException(
                        "В сертификате сервера отсутствуют обязательные для TLS флаги KeyUsage (digitalSignature / keyEncipherment)"
                );
            }
            if (!digitalSig) {
                throw new IllegalArgumentException(
                        "В сертификате сервера отсутствует флаг KeyUsage: digitalSignature, необходимый для современных браузеров и TLS 1.3"
                );
            }
        }
    }

    private void verifyJsseServerHandshake(PrivateKey serverKey, List<X509Certificate> fullChain, String password) {
        try {
            KeyStore ks = KeyStore.getInstance("PKCS12");
            ks.load(null, null);
            ks.setKeyEntry(KEY_ALIAS, serverKey, password.toCharArray(), fullChain.toArray(new Certificate[0]));

            KeyManagerFactory kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
            kmf.init(ks, password.toCharArray());

            SSLContext serverCtx = SSLContext.getInstance("TLS");
            serverCtx.init(kmf.getKeyManagers(), null, random);

            TrustManager[] trustAny = new TrustManager[]{
                    new X509ExtendedTrustManager() {
                        @Override public void checkClientTrusted(X509Certificate[] c, String a, Socket s) {}
                        @Override public void checkServerTrusted(X509Certificate[] c, String a, Socket s) {}
                        @Override public void checkClientTrusted(X509Certificate[] c, String a, SSLEngine e) {}
                        @Override public void checkServerTrusted(X509Certificate[] c, String a, SSLEngine e) {}
                        @Override public void checkClientTrusted(X509Certificate[] c, String a) {}
                        @Override public void checkServerTrusted(X509Certificate[] c, String a) {}
                        @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
                    }
            };
            SSLContext clientCtx = SSLContext.getInstance("TLS");
            clientCtx.init(null, trustAny, random);

            SSLEngine server = serverCtx.createSSLEngine("localhost", 8443);
            server.setUseClientMode(false);
            SSLEngine client = clientCtx.createSSLEngine("localhost", 8443);
            client.setUseClientMode(true);

            int pktSize = Math.max(32768, server.getSession().getPacketBufferSize() * 2);
            int appSize = Math.max(32768, server.getSession().getApplicationBufferSize() * 2);
            ByteBuffer cOut = ByteBuffer.allocate(pktSize);
            ByteBuffer sOut = ByteBuffer.allocate(pktSize);
            ByteBuffer empty = ByteBuffer.allocate(0);
            ByteBuffer sink = ByteBuffer.allocate(appSize);

            client.beginHandshake();
            server.beginHandshake();

            int guard = 0;
            while (!isHandshakeDone(client) || !isHandshakeDone(server)) {
                if (++guard > 80) {
                    throw new IllegalStateException("Превышено число шагов самопроверки TLS-рукопожатия");
                }
                stepSslEngine(client, empty, cOut, sOut, sink);
                stepSslEngine(server, empty, sOut, cOut, sink);
            }
        } catch (IllegalArgumentException e) {
            throw e;
        } catch (Exception e) {
            throw new IllegalArgumentException(
                    "Сертификат или закрытый ключ несовместим с TLS-движком сервера (поддерживаются RSA и стандартные кривые ECDSA P-256/P-384/P-521): "
                            + e.getMessage(), e);
        }
    }

    private static boolean isHandshakeDone(SSLEngine engine) {
        SSLEngineResult.HandshakeStatus hs = engine.getHandshakeStatus();
        return hs == SSLEngineResult.HandshakeStatus.FINISHED || hs == SSLEngineResult.HandshakeStatus.NOT_HANDSHAKING;
    }

    private static void stepSslEngine(SSLEngine engine,
                                      ByteBuffer emptyOut,
                                      ByteBuffer netOut,
                                      ByteBuffer netIn,
                                      ByteBuffer appSink) throws Exception {
        while (true) {
            SSLEngineResult.HandshakeStatus hs = engine.getHandshakeStatus();
            if (hs == SSLEngineResult.HandshakeStatus.NEED_WRAP) {
                SSLEngineResult res = engine.wrap(emptyOut, netOut);
                if (res.getStatus() != SSLEngineResult.Status.OK) {
                    throw new IllegalStateException("TLS wrap: " + res.getStatus());
                }
            } else if (hs == SSLEngineResult.HandshakeStatus.NEED_UNWRAP) {
                netIn.flip();
                if (!netIn.hasRemaining()) {
                    netIn.compact();
                    return;
                }
                SSLEngineResult res = engine.unwrap(netIn, appSink);
                netIn.compact();
                appSink.clear();
                if (res.getStatus() == SSLEngineResult.Status.BUFFER_UNDERFLOW) {
                    return;
                }
                if (res.getStatus() != SSLEngineResult.Status.OK) {
                    throw new IllegalStateException("TLS unwrap: " + res.getStatus());
                }
            } else if (hs == SSLEngineResult.HandshakeStatus.NEED_TASK) {
                Runnable task;
                while ((task = engine.getDelegatedTask()) != null) {
                    task.run();
                }
            } else {
                return;
            }
        }
    }

    private static boolean doesSanMatchHost(String rawHost, List<String> certDns, List<String> certIps) {
        String host = stripBrackets(stripScopeId(rawHost.strip()));
        if (host.isEmpty()) {
            return true;
        }
        if (isValidIpLiteral(host)) {
            try {
                String canonical = stripScopeId(InetAddress.getByName(host).getHostAddress());
                for (String ip : certIps) {
                    String cand = stripScopeId(InetAddress.getByName(ip).getHostAddress());
                    if (canonical.equalsIgnoreCase(cand)) {
                        return true;
                    }
                }
            } catch (Exception ignored) {
            }
            return certIps.contains(host);
        }
        String lower = host.toLowerCase(Locale.ROOT);
        for (String dns : certDns) {
            String d = dns.toLowerCase(Locale.ROOT);
            if (d.equals(lower)) {
                return true;
            }
            if (d.startsWith("*.") && d.length() > 2) {
                String suffix = d.substring(1); // ".domain.corp"
                int firstDot = lower.indexOf('.');
                if (firstDot > 0 && lower.substring(firstDot).equals(suffix)) {
                    return true;
                }
            }
        }
        return false;
    }

    private void verifyKeyMatchesCert(PrivateKey key, X509Certificate cert) {
        if (!doesKeyMatchCert(key, cert)) {
            throw new IllegalArgumentException("Закрытый ключ не соответствует публичному ключу сертификата (" + cert.getSubjectX500Principal().getName() + ")");
        }
    }

    private boolean doesKeyMatchCert(PrivateKey key, X509Certificate cert) {
        try {
            String sigAlg = signerAlgorithmFor(key);
            byte[] challenge = new byte[32];
            random.nextBytes(challenge);
            Signature sig = Signature.getInstance(sigAlg);
            sig.initSign(key, random);
            sig.update(challenge);
            byte[] signed = sig.sign();

            Signature ver = Signature.getInstance(sigAlg);
            ver.initVerify(cert.getPublicKey());
            ver.update(challenge);
            return ver.verify(signed);
        } catch (Exception e) {
            return false;
        }
    }

    private static String signerAlgorithmFor(PrivateKey key) {
        String alg = key.getAlgorithm() != null ? key.getAlgorithm().toUpperCase(Locale.ROOT) : "RSA";
        if (alg.contains("EC")) {
            return "SHA256withECDSA";
        }
        if (alg.contains("ED25519")) {
            return "Ed25519";
        }
        if (alg.contains("ED448")) {
            return "Ed448";
        }
        return "SHA256withRSA";
    }

    private static void checkNotExpired(X509Certificate cert, String label) {
        Instant now = Instant.now();
        if (cert.getNotAfter().toInstant().isBefore(now)) {
            throw new IllegalArgumentException(label + " истёк " + cert.getNotAfter().toInstant());
        }
    }

    // ==================== Генерация X.509v3 сертификатов ====================

    private record CaPair(X509Certificate cert, PrivateKey key) {
    }

    private record LeafPair(X509Certificate cert, PrivateKey key) {
    }

    private CaPair generateRootCa(String primaryHost) throws Exception {
        KeyPairGenerator kpg = KeyPairGenerator.getInstance("RSA");
        kpg.initialize(2048, random);
        KeyPair kp = kpg.generateKeyPair();

        X500Name subject = new X500NameBuilder(BCStyle.INSTANCE)
                .addRDN(BCStyle.O, "k6-lab")
                .addRDN(BCStyle.OU, "Load Testing Platform")
                .addRDN(BCStyle.CN, "k6-lab Local Root CA (" + primaryHost + ")")
                .build();

        Instant now = Instant.now();
        Date notBefore = Date.from(now.minus(1, ChronoUnit.HOURS));
        Date notAfter = Date.from(now.plus(CA_VALIDITY_DAYS, ChronoUnit.DAYS));
        BigInteger serial = new BigInteger(128, random).max(BigInteger.ONE);

        JcaX509v3CertificateBuilder builder = new JcaX509v3CertificateBuilder(
                subject, serial, notBefore, notAfter, subject, kp.getPublic()
        );
        JcaX509ExtensionUtils extUtils = new JcaX509ExtensionUtils();
        builder.addExtension(Extension.basicConstraints, true, new BasicConstraints(true));
        builder.addExtension(Extension.keyUsage, true, new KeyUsage(KeyUsage.keyCertSign | KeyUsage.cRLSign));
        builder.addExtension(Extension.subjectKeyIdentifier, false, extUtils.createSubjectKeyIdentifier(kp.getPublic()));
        builder.addExtension(Extension.authorityKeyIdentifier, false, extUtils.createAuthorityKeyIdentifier(kp.getPublic()));

        ContentSigner signer = new JcaContentSignerBuilder("SHA256withRSA").build(kp.getPrivate());
        X509CertificateHolder holder = builder.build(signer);
        X509Certificate cert = new JcaX509CertificateConverter().getCertificate(holder);
        cert.verify(kp.getPublic());
        return new CaPair(cert, kp.getPrivate());
    }

    private LeafPair generateServerLeaf(X509Certificate caCert, PrivateKey caKey, SanBundle sans) throws Exception {
        KeyPairGenerator kpg = KeyPairGenerator.getInstance("RSA");
        kpg.initialize(2048, random);
        KeyPair kp = kpg.generateKeyPair();

        X500Name issuer = new X509CertificateHolder(caCert.getEncoded()).getSubject();
        X500Name subject = new X500NameBuilder(BCStyle.INSTANCE)
                .addRDN(BCStyle.O, "k6-lab")
                .addRDN(BCStyle.CN, sans.primaryHost())
                .build();

        Instant now = Instant.now();
        Instant desiredNotBefore = now.minus(1, ChronoUnit.HOURS);
        Instant caNotBefore = caCert.getNotBefore().toInstant();
        Instant effectiveNotBefore = caNotBefore.isAfter(desiredNotBefore) && !caNotBefore.isAfter(now)
                ? caNotBefore
                : desiredNotBefore;
        Date notBefore = Date.from(effectiveNotBefore);
        // Срок действия серверного листа не должен выходить за пределы срока действия подписывающего CA
        Instant desiredNotAfter = now.plus(LEAF_VALIDITY_DAYS, ChronoUnit.DAYS);
        Instant caNotAfter = caCert.getNotAfter().toInstant();
        Instant effectiveNotAfter = caNotAfter.isBefore(desiredNotAfter) ? caNotAfter : desiredNotAfter;
        Date notAfter = Date.from(effectiveNotAfter);
        BigInteger serial = new BigInteger(128, random).max(BigInteger.ONE);

        JcaX509v3CertificateBuilder builder = new JcaX509v3CertificateBuilder(
                issuer, serial, notBefore, notAfter, subject, kp.getPublic()
        );
        JcaX509ExtensionUtils extUtils = new JcaX509ExtensionUtils();
        builder.addExtension(Extension.basicConstraints, true, new BasicConstraints(false));
        builder.addExtension(Extension.keyUsage, true, new KeyUsage(KeyUsage.digitalSignature | KeyUsage.keyEncipherment));
        builder.addExtension(Extension.extendedKeyUsage, false, new ExtendedKeyUsage(KeyPurposeId.id_kp_serverAuth));
        builder.addExtension(Extension.subjectKeyIdentifier, false, extUtils.createSubjectKeyIdentifier(kp.getPublic()));
        builder.addExtension(Extension.authorityKeyIdentifier, false, extUtils.createAuthorityKeyIdentifier(caCert));

        List<GeneralName> generalNames = new ArrayList<>();
        for (String dns : sans.dnsNames()) {
            generalNames.add(new GeneralName(GeneralName.dNSName, dns));
        }
        for (String ip : sans.ipAddresses()) {
            InetAddress parsedIp = InetAddress.getByName(ip);
            generalNames.add(new GeneralName(GeneralName.iPAddress, new DEROctetString(parsedIp.getAddress())));
        }
        if (!generalNames.isEmpty()) {
            builder.addExtension(
                    Extension.subjectAlternativeName,
                    false,
                    new GeneralNames(generalNames.toArray(new GeneralName[0]))
            );
        }

        ContentSigner signer = new JcaContentSignerBuilder(signerAlgorithmFor(caKey)).build(caKey);
        X509CertificateHolder holder = builder.build(signer);
        X509Certificate cert = new JcaX509CertificateConverter().getCertificate(holder);
        cert.verify(caCert.getPublicKey());
        return new LeafPair(cert, kp.getPrivate());
    }

    // ==================== Сбор DNS / IP Subject Alternative Names ====================

    private SanBundle collectSans(List<String> savedExtra, String requestHost) {
        Set<String> dnsSet = new LinkedHashSet<>();
        Set<String> ipSet = new LinkedHashSet<>();
        Set<String> autoSet = new LinkedHashSet<>();

        addSanCandidate("localhost", dnsSet, ipSet, autoSet);
        addSanCandidate("127.0.0.1", dnsSet, ipSet, autoSet);
        addSanCandidate("::1", dnsSet, ipSet, autoSet);

        try {
            InetAddress local = InetAddress.getLocalHost();
            addSanCandidate(local.getHostName(), dnsSet, ipSet, autoSet);
            addSanCandidate(local.getCanonicalHostName(), dnsSet, ipSet, autoSet);
            addSanCandidate(stripScopeId(local.getHostAddress()), dnsSet, ipSet, autoSet);
        } catch (Exception ignored) {
        }

        addSanCandidate(System.getenv("HOSTNAME"), dnsSet, ipSet, autoSet);
        addSanCandidate(System.getenv("COMPUTERNAME"), dnsSet, ipSet, autoSet);
        try {
            Path etcHostname = Path.of("/etc/hostname");
            if (Files.isRegularFile(etcHostname)) {
                addSanCandidate(Files.readString(etcHostname, StandardCharsets.UTF_8).strip(), dnsSet, ipSet, autoSet);
            }
        } catch (Exception ignored) {
        }

        if (props.getPublicUrl() != null && !props.getPublicUrl().isBlank()) {
            try {
                URI u = URI.create(props.getPublicUrl().strip());
                if (u.getHost() != null) {
                    addSanCandidate(stripBrackets(u.getHost()), dnsSet, ipSet, autoSet);
                }
            } catch (Exception ignored) {
            }
        }

        try {
            Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
            if (ifaces != null) {
                while (ifaces.hasMoreElements()) {
                    NetworkInterface nif = ifaces.nextElement();
                    if (!nif.isUp()) {
                        continue;
                    }
                    Enumeration<InetAddress> addrs = nif.getInetAddresses();
                    while (addrs.hasMoreElements()) {
                        InetAddress addr = addrs.nextElement();
                        if (addr.isAnyLocalAddress() || addr.isMulticastAddress()) {
                            continue;
                        }
                        if (addr instanceof Inet6Address v6 && (v6.isLinkLocalAddress() || v6.isSiteLocalAddress() && stripScopeId(v6.getHostAddress()).startsWith("fe80"))) {
                            continue;
                        }
                        if (addr instanceof Inet4Address || addr instanceof Inet6Address) {
                            addSanCandidate(stripScopeId(addr.getHostAddress()), dnsSet, ipSet, autoSet);
                        }
                    }
                }
            }
        } catch (Exception ignored) {
        }

        if (props.getHttps() != null && props.getHttps().getExtraSans() != null && !props.getHttps().getExtraSans().isBlank()) {
            for (String token : props.getHttps().getExtraSans().split("[,;\\s]+")) {
                addSanCandidate(token, dnsSet, ipSet, null);
            }
        }
        if (savedExtra != null) {
            for (String token : savedExtra) {
                addSanCandidate(token, dnsSet, ipSet, null);
            }
        }
        String reqHostClean = stripPortFromHostHeader(requestHost);
        if (reqHostClean != null) {
            addSanCandidate(reqHostClean, dnsSet, ipSet, null);
        }

        String primaryHost = choosePrimaryHost(dnsSet, ipSet);
        return new SanBundle(
                primaryHost,
                new ArrayList<>(dnsSet),
                new ArrayList<>(ipSet),
                savedExtra != null ? new ArrayList<>(savedExtra) : List.of(),
                new ArrayList<>(autoSet)
        );
    }

    private static String choosePrimaryHost(Set<String> dnsSet, Set<String> ipSet) {
        for (String d : dnsSet) {
            if (!"localhost".equalsIgnoreCase(d) && !d.startsWith("*.") && d.contains(".")) {
                return d;
            }
        }
        for (String d : dnsSet) {
            if (!"localhost".equalsIgnoreCase(d) && !d.startsWith("*.")) {
                return d;
            }
        }
        for (String ip : ipSet) {
            if (!"127.0.0.1".equals(ip) && !"::1".equals(ip) && !"0:0:0:0:0:0:0:1".equals(ip) && !ip.contains(":")) {
                return ip;
            }
        }
        return "localhost";
    }

    private static String chooseDisplayHost(String requestHostHeader, List<String> certDns, List<String> certIps, String primaryHost) {
        String reqHost = stripPortFromHostHeader(requestHostHeader);
        if (reqHost != null && !reqHost.isBlank() && !"localhost".equalsIgnoreCase(reqHost) && !"127.0.0.1".equals(reqHost)) {
            return reqHost;
        }
        if (primaryHost != null && !primaryHost.isBlank() && !"localhost".equalsIgnoreCase(primaryHost)) {
            return primaryHost;
        }
        if (reqHost != null && !reqHost.isBlank()) {
            return reqHost;
        }
        if (!certDns.isEmpty()) {
            return certDns.get(0);
        }
        if (!certIps.isEmpty()) {
            return certIps.get(0);
        }
        return "localhost";
    }

    private static void addSanCandidate(String raw, Set<String> dnsSet, Set<String> ipSet, Set<String> autoTracker) {
        if (raw == null) {
            return;
        }
        String t = stripBrackets(stripScopeId(raw.strip()));
        if (t.isEmpty() || "0.0.0.0".equals(t) || "::".equals(t) || "0:0:0:0:0:0:0:0".equals(t)) {
            return;
        }
        if (isValidIpLiteral(t)) {
            try {
                String canonicalIp = stripScopeId(InetAddress.getByName(t).getHostAddress());
                ipSet.add(canonicalIp);
                if (autoTracker != null) {
                    autoTracker.add(canonicalIp);
                }
            } catch (Exception ignored) {
            }
            return;
        }
        String lower = t.toLowerCase(Locale.ROOT);
        if (lower.length() <= 253 && DNS_NAME.matcher(lower).matches()) {
            dnsSet.add(lower);
            if (autoTracker != null) {
                autoTracker.add(lower);
            }
        }
    }

    private static List<String> normalizeExtraSans(List<String> requested, String currentHost) {
        Set<String> clean = new LinkedHashSet<>();
        if (requested != null) {
            for (String item : requested) {
                if (item == null) continue;
                for (String part : item.split("[,;\\s]+")) {
                    String t = stripBrackets(stripScopeId(part.strip()));
                    if (t.isEmpty()) continue;
                    if (isValidIpLiteral(t)) {
                        try {
                            clean.add(stripScopeId(InetAddress.getByName(t).getHostAddress()));
                        } catch (Exception e) {
                            throw new IllegalArgumentException("Некорректный IP-адрес в SAN: " + t);
                        }
                    } else {
                        String lower = t.toLowerCase(Locale.ROOT);
                        if (lower.length() > 253 || !DNS_NAME.matcher(lower).matches()) {
                            throw new IllegalArgumentException("Некорректное DNS-имя или IP в SAN: " + t);
                        }
                        clean.add(lower);
                    }
                }
            }
        }
        String hostClean = stripPortFromHostHeader(currentHost);
        if (hostClean != null && !hostClean.isBlank()) {
            Set<String> d = new LinkedHashSet<>();
            Set<String> ip = new LinkedHashSet<>();
            addSanCandidate(hostClean, d, ip, null);
            clean.addAll(d);
            clean.addAll(ip);
        }
        return new ArrayList<>(clean);
    }

    private static boolean isValidIpLiteral(String token) {
        if (token == null || token.isEmpty()) {
            return false;
        }
        if (IPV4_LITERAL.matcher(token).matches()) {
            String[] octets = token.split("\\.");
            for (String o : octets) {
                int v = Integer.parseInt(o);
                if (v < 0 || v > 255) return false;
            }
            return true;
        }
        // IPv6 literal обязан содержать минимум два двоеточия (чтобы исключить host:port и ipv4:port)
        int firstColon = token.indexOf(':');
        if (firstColon < 0 || firstColon == token.lastIndexOf(':')) {
            return false;
        }
        for (int i = 0; i < token.length(); i++) {
            char c = token.charAt(i);
            boolean hex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
            if (!hex && c != ':' && c != '.') {
                return false;
            }
        }
        try {
            // Форма "[ipv6]" разбирается JDK строго как числовой IPv6-литерал без обращения к DNS
            InetAddress.getByName("[" + token + "]");
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    private static String stripScopeId(String addr) {
        if (addr == null) return "";
        int pct = addr.indexOf('%');
        return pct >= 0 ? addr.substring(0, pct) : addr;
    }

    private static String stripBrackets(String host) {
        if (host != null && host.startsWith("[") && host.endsWith("]") && host.length() > 2) {
            return host.substring(1, host.length() - 1);
        }
        return host;
    }

    private static void extractCertSans(X509Certificate cert, List<String> dnsOut, List<String> ipOut) {
        try {
            Collection<List<?>> altNames = cert.getSubjectAlternativeNames();
            if (altNames == null) return;
            for (List<?> entry : altNames) {
                if (entry == null || entry.size() < 2) continue;
                Object typeObj = entry.get(0);
                Object valObj = entry.get(1);
                if (!(typeObj instanceof Integer type) || valObj == null) continue;
                if (type == GeneralName.dNSName) {
                    dnsOut.add(String.valueOf(valObj));
                } else if (type == GeneralName.iPAddress) {
                    ipOut.add(String.valueOf(valObj));
                }
            }
        } catch (Exception ignored) {
        }
    }

    // ==================== Файловые и крипто-утилиты ====================

    private TlsMode readMode(Path dir) {
        Path f = dir.resolve(MODE_FILE);
        if (!Files.isRegularFile(f)) {
            return TlsMode.AUTO_CA;
        }
        try {
            String raw = Files.readString(f, StandardCharsets.UTF_8).strip().toUpperCase(Locale.ROOT);
            return TlsMode.valueOf(raw);
        } catch (Exception e) {
            return TlsMode.AUTO_CA;
        }
    }

    private void saveMode(Path dir, TlsMode mode) throws IOException {
        writePemAtomically(dir.resolve(MODE_FILE), mode.name() + "\n", false);
    }

    private List<String> readSavedExtraSans(Path dir) {
        Path f = dir.resolve(EXTRA_SANS_FILE);
        if (!Files.isRegularFile(f)) {
            return List.of();
        }
        try {
            List<String> out = new ArrayList<>();
            for (String line : Files.readAllLines(f, StandardCharsets.UTF_8)) {
                String s = line.strip();
                if (!s.isEmpty() && !s.startsWith("#")) {
                    out.add(s);
                }
            }
            return out;
        } catch (IOException e) {
            return List.of();
        }
    }

    private void saveExtraSans(Path dir, List<String> sans) throws IOException {
        Path f = dir.resolve(EXTRA_SANS_FILE);
        String content = String.join("\n", sans) + (sans.isEmpty() ? "" : "\n");
        writePemAtomically(f, content, false);
    }

    private String loadOrCreateKeystorePassword(Path pwdFile) throws IOException {
        if (Files.isRegularFile(pwdFile)) {
            String existing = Files.readString(pwdFile, StandardCharsets.UTF_8).strip();
            if (existing.length() >= 16) {
                return existing;
            }
        }
        byte[] bytes = new byte[24];
        random.nextBytes(bytes);
        String generated = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
        writePemAtomically(pwdFile, generated + "\n", true);
        return generated;
    }

    private static void writePkcs12ChainAtomically(Path ksPath,
                                                   String password,
                                                   PrivateKey serverKey,
                                                   List<X509Certificate> chain) throws Exception {
        KeyStore ks = KeyStore.getInstance("PKCS12");
        ks.load(null, null);
        Certificate[] certArray = chain.toArray(new Certificate[0]);
        ks.setKeyEntry(KEY_ALIAS, serverKey, password.toCharArray(), certArray);

        Path tmp = ksPath.resolveSibling(ksPath.getFileName() + ".tmp");
        try (OutputStream os = Files.newOutputStream(tmp)) {
            ks.store(os, password.toCharArray());
        }
        applyRestrictivePermissions(tmp, true);
        Files.move(tmp, ksPath, StandardCopyOption.REPLACE_EXISTING);
        applyRestrictivePermissions(ksPath, true);
    }

    private static void writePemAtomically(Path target, String content, boolean secret) throws IOException {
        Path tmp = target.resolveSibling(target.getFileName() + ".tmp");
        Files.writeString(tmp, content, StandardCharsets.UTF_8);
        applyRestrictivePermissions(tmp, secret);
        Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING);
        applyRestrictivePermissions(target, secret);
    }

    private static void applyRestrictivePermissions(Path path, boolean secret) {
        try {
            PosixFileAttributeView view = Files.getFileAttributeView(path, PosixFileAttributeView.class);
            if (view != null) {
                Files.setPosixFilePermissions(path, PosixFilePermissions.fromString(secret ? "rw-------" : "rw-r--r--"));
            }
        } catch (Exception ignored) {
        }
    }

    private static String toPemCertificates(List<X509Certificate> certs) throws Exception {
        StringBuilder sb = new StringBuilder();
        for (X509Certificate c : certs) {
            sb.append(toPemEncoded("CERTIFICATE", c.getEncoded()));
        }
        return sb.toString();
    }

    private static String toPemPrivateKey(PrivateKey key) {
        return toPemEncoded("PRIVATE KEY", key.getEncoded());
    }

    private static String toPemEncoded(String type, byte[] der) {
        String b64 = Base64.getMimeEncoder(64, new byte[]{'\n'}).encodeToString(der);
        return "-----BEGIN " + type + "-----\n" + b64 + "\n-----END " + type + "-----\n";
    }

    private static List<X509Certificate> readPemCertificateChain(Path path) throws Exception {
        return parsePemCertificatesFromString(Files.readString(path, StandardCharsets.UTF_8));
    }

    private static List<X509Certificate> parsePemCertificatesFromString(String pemText) throws Exception {
        if (pemText == null || pemText.isBlank()) {
            return List.of();
        }
        List<X509Certificate> list = new ArrayList<>();
        CertificateFactory cf = CertificateFactory.getInstance("X.509");
        int idx = 0;
        String beginMarker = "-----BEGIN CERTIFICATE-----";
        String endMarker = "-----END CERTIFICATE-----";
        while (true) {
            int b = pemText.indexOf(beginMarker, idx);
            if (b < 0) break;
            int e = pemText.indexOf(endMarker, b);
            if (e < 0) {
                throw new IllegalArgumentException("Незакрытый блок -----BEGIN CERTIFICATE-----");
            }
            String block = pemText.substring(b, e + endMarker.length());
            X509Certificate cert = (X509Certificate) cf.generateCertificate(
                    new ByteArrayInputStream(block.getBytes(StandardCharsets.UTF_8))
            );
            list.add(cert);
            idx = e + endMarker.length();
        }
        return list;
    }

    private static byte[] getEncodedSafe(X509Certificate cert) {
        try {
            return cert.getEncoded();
        } catch (Exception e) {
            return new byte[0];
        }
    }

    private static String sha256Fingerprint(X509Certificate cert) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(cert.getEncoded());
            String hex = HexFormat.of().withUpperCase().formatHex(digest);
            StringBuilder sb = new StringBuilder(hex.length() + 31);
            for (int i = 0; i < hex.length(); i += 2) {
                if (i > 0) sb.append(':');
                sb.append(hex, i, i + 2);
            }
            return sb.toString();
        } catch (Exception e) {
            return "";
        }
    }
}
