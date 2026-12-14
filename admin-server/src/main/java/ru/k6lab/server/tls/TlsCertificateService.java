package ru.k6lab.server.tls;

import org.apache.catalina.LifecycleState;
import org.apache.catalina.connector.Connector;
import org.apache.coyote.ProtocolHandler;
import org.apache.coyote.http11.AbstractHttp11Protocol;
import org.bouncycastle.asn1.DEROctetString;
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
import org.bouncycastle.operator.ContentSigner;
import org.bouncycastle.operator.jcajce.JcaContentSignerBuilder;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.web.context.WebServerInitializedEvent;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Service;
import ru.k6lab.server.audit.AuditService;
import ru.k6lab.server.config.AppProperties;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.math.BigInteger;
import java.net.Inet4Address;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.URI;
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
 * Автоматическая генерация и горячее обновление локального Root CA и серверного TLS-сертификата (SAN)
 * прямо на самом сервере k6-lab без внешних утилит (openssl / keytool не требуются).
 *
 * Создаёт двухуровневую цепочку в config/tls/:
 *  - k6-lab-root-ca.crt / .key (CA:TRUE, 10 лет) — можно один раз добавить в доверенные корневые центры ОС/браузера;
 *  - k6-lab-server.crt / .key (CA:FALSE, serverAuth, 397 дней — по требованиям Chrome/Apple/Mozilla <= 398 дней)
 *    со всеми обнаруженными FQDN/hostname и IP сервера в Subject Alternative Name;
 *  - keystore.p12 — подключается к встроенному HTTPS-коннектору Tomcat с поддержкой горячей перезагрузки без рестарта.
 */
@Service
public class TlsCertificateService {

    private static final Logger log = LoggerFactory.getLogger(TlsCertificateService.class);

    public static final String KEY_ALIAS = "k6lab";
    public static final String ROOT_CA_CERT_FILE = "k6-lab-root-ca.crt";
    private static final String ROOT_CA_KEY_FILE = "k6-lab-root-ca.key";
    public static final String SERVER_CERT_FILE = "k6-lab-server.crt";
    private static final String SERVER_KEY_FILE = "k6-lab-server.key";
    private static final String KEYSTORE_FILE = "keystore.p12";
    private static final String KEYSTORE_PWD_FILE = "keystore.pwd";
    private static final String EXTRA_SANS_FILE = "extra-sans.txt";

    private static final int CA_VALIDITY_DAYS = 3650;
    private static final int LEAF_VALIDITY_DAYS = 397;
    private static final long AUTO_RENEW_BEFORE_DAYS = 30L;

    private static final Pattern IPV4_LITERAL = Pattern.compile("^\\d{1,3}(\\.\\d{1,3}){3}$");
    private static final Pattern DNS_NAME = Pattern.compile("^(\\*\\.)?[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$");

    private final AppProperties props;
    private final AuditService audit;
    private final SecureRandom random = new SecureRandom();

    private volatile Connector httpsConnector;
    private volatile boolean connectorStarted;
    private volatile int listeningHttpsPort;
    private volatile String connectorError;

    public TlsCertificateService(AppProperties props, AuditService audit) {
        this.props = props;
        this.audit = audit;
    }

    public record TlsMaterial(
            Path tlsDir,
            Path keystorePath,
            String keystorePassword,
            Path rootCaCertPath,
            Path serverCertPath,
            X509Certificate rootCaCert,
            X509Certificate serverCert
    ) {
    }

    public record SanBundle(String primaryHost, List<String> dnsNames, List<String> ipAddresses, List<String> extraSans, List<String> autoDetected) {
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
            log.info("HTTPS веб-интерфейс и MCP активны: https://<host>:{} (корневой сертификат CA: {})", actualPort, caFile);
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
     * Гарантирует наличие валидного Root CA, серверного SAN-сертификата и PKCS#12 keystore на диске.
     * Если серверный сертификат отсутствует или истекает менее чем через 30 дней — выпускает новый от текущего Root CA.
     */
    public synchronized TlsMaterial ensureMaterial() {
        try {
            Path dir = tlsDir();
            Files.createDirectories(dir);

            String pwd = loadOrCreateKeystorePassword(dir.resolve(KEYSTORE_PWD_FILE));
            Path caCertPath = dir.resolve(ROOT_CA_CERT_FILE);
            Path caKeyPath = dir.resolve(ROOT_CA_KEY_FILE);
            Path srvCertPath = dir.resolve(SERVER_CERT_FILE);
            Path srvKeyPath = dir.resolve(SERVER_KEY_FILE);
            Path ksPath = dir.resolve(KEYSTORE_FILE);

            SanBundle sans = collectSans(readSavedExtraSans(dir), null);

            X509Certificate caCert = null;
            PrivateKey caKey = null;
            if (Files.isRegularFile(caCertPath) && Files.isRegularFile(caKeyPath)) {
                try {
                    caCert = readPemCertificate(caCertPath);
                    caKey = readPemPrivateKey(caKeyPath);
                    if (caCert.getNotAfter().toInstant().isBefore(Instant.now().plus(AUTO_RENEW_BEFORE_DAYS, ChronoUnit.DAYS))) {
                        log.info("Локальный Root CA истекает {}, перевыпускаем Root CA", caCert.getNotAfter());
                        caCert = null;
                        caKey = null;
                    }
                } catch (Exception e) {
                    log.warn("Не удалось прочитать существующий Root CA ({}), генерируем заново", e.getMessage());
                    caCert = null;
                    caKey = null;
                }
            }

            boolean caRegenerated = false;
            if (caCert == null || caKey == null) {
                CaPair generatedCa = generateRootCa(sans.primaryHost());
                caCert = generatedCa.cert();
                caKey = generatedCa.key();
                writePemAtomically(caCertPath, toPemCertificate(caCert), false);
                writePemAtomically(caKeyPath, toPemPrivateKey(caKey), true);
                caRegenerated = true;
                log.info("Сгенерирован локальный Root CA сервера: {} ({})", caCert.getSubjectX500Principal().getName(), caCertPath);
            }

            X509Certificate srvCert = null;
            PrivateKey srvKey = null;
            if (!caRegenerated && Files.isRegularFile(srvCertPath) && Files.isRegularFile(srvKeyPath) && Files.isRegularFile(ksPath)) {
                try {
                    srvCert = readPemCertificate(srvCertPath);
                    srvKey = readPemPrivateKey(srvKeyPath);
                    Instant renewThreshold = Instant.now().plus(AUTO_RENEW_BEFORE_DAYS, ChronoUnit.DAYS);
                    if (srvCert.getNotAfter().toInstant().isBefore(renewThreshold)) {
                        log.info("Серверный TLS-сертификат истекает {}, автоматически продлеваем от локального Root CA", srvCert.getNotAfter());
                        srvCert = null;
                        srvKey = null;
                    } else {
                        srvCert.verify(caCert.getPublicKey());
                    }
                } catch (Exception e) {
                    log.warn("Серверный TLS-сертификат требует перевыпуска ({})", e.getMessage());
                    srvCert = null;
                    srvKey = null;
                }
            }

            if (srvCert == null || srvKey == null) {
                LeafPair leaf = generateServerLeaf(caCert, caKey, sans);
                srvCert = leaf.cert();
                srvKey = leaf.key();
                writePemAtomically(srvCertPath, toPemCertificate(srvCert) + toPemCertificate(caCert), false);
                writePemAtomically(srvKeyPath, toPemPrivateKey(srvKey), true);
                writePkcs12Atomically(ksPath, pwd, srvKey, srvCert, caCert);
                log.info("Выпущен серверный TLS-сертификат (DNS SAN: {}, IP SAN: {})", sans.dnsNames(), sans.ipAddresses());
            } else if (!Files.isRegularFile(ksPath)) {
                writePkcs12Atomically(ksPath, pwd, srvKey, srvCert, caCert);
            }

            return new TlsMaterial(dir, ksPath, pwd, caCertPath, srvCertPath, caCert, srvCert);
        } catch (Exception e) {
            throw new IllegalStateException("Не удалось подготовить TLS-сертификаты сервера: " + e.getMessage(), e);
        }
    }

    /**
     * Перевыпускает серверный TLS-сертификат (и при необходимости Root CA) с новыми SAN и горячо перезагружает SSL в Tomcat без перезапуска процесса.
     */
    public synchronized Map<String, Object> regenerate(List<String> requestedExtraSans,
                                                       boolean rotateRootCa,
                                                       String currentRequestHost,
                                                       String actor) {
        try {
            Path dir = tlsDir();
            Files.createDirectories(dir);

            List<String> normalizedExtra = normalizeExtraSans(requestedExtraSans, currentRequestHost);
            saveExtraSans(dir, normalizedExtra);

            String pwd = loadOrCreateKeystorePassword(dir.resolve(KEYSTORE_PWD_FILE));
            Path caCertPath = dir.resolve(ROOT_CA_CERT_FILE);
            Path caKeyPath = dir.resolve(ROOT_CA_KEY_FILE);
            Path srvCertPath = dir.resolve(SERVER_CERT_FILE);
            Path srvKeyPath = dir.resolve(SERVER_KEY_FILE);
            Path ksPath = dir.resolve(KEYSTORE_FILE);

            SanBundle sans = collectSans(normalizedExtra, currentRequestHost);

            X509Certificate caCert = null;
            PrivateKey caKey = null;
            if (!rotateRootCa && Files.isRegularFile(caCertPath) && Files.isRegularFile(caKeyPath)) {
                try {
                    caCert = readPemCertificate(caCertPath);
                    caKey = readPemPrivateKey(caKeyPath);
                } catch (Exception ignored) {
                    caCert = null;
                    caKey = null;
                }
            }
            if (caCert == null || caKey == null) {
                CaPair generatedCa = generateRootCa(sans.primaryHost());
                caCert = generatedCa.cert();
                caKey = generatedCa.key();
                writePemAtomically(caCertPath, toPemCertificate(caCert), false);
                writePemAtomically(caKeyPath, toPemPrivateKey(caKey), true);
            }

            LeafPair leaf = generateServerLeaf(caCert, caKey, sans);
            writePemAtomically(srvCertPath, toPemCertificate(leaf.cert()) + toPemCertificate(caCert), false);
            writePemAtomically(srvKeyPath, toPemPrivateKey(leaf.key()), true);
            writePkcs12Atomically(ksPath, pwd, leaf.key(), leaf.cert(), caCert);

            boolean hotReloaded = reloadTomcatSsl();

            audit.record("tls.regenerate", "tls", null, Map.of(
                    "actor", actor != null ? actor : "system",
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

    public synchronized String rootCaPem() {
        TlsMaterial m = ensureMaterial();
        try {
            return Files.readString(m.rootCaCertPath(), StandardCharsets.UTF_8);
        } catch (IOException e) {
            return toPemEncoded("CERTIFICATE", getEncodedSafe(m.rootCaCert()));
        }
    }

    public synchronized String serverChainPem() {
        TlsMaterial m = ensureMaterial();
        try {
            return Files.readString(m.serverCertPath(), StandardCharsets.UTF_8);
        } catch (IOException e) {
            return toPemEncoded("CERTIFICATE", getEncodedSafe(m.serverCert()))
                    + toPemEncoded("CERTIFICATE", getEncodedSafe(m.rootCaCert()));
        }
    }

    public synchronized Map<String, Object> statusDto(String requestHostHeader) {
        TlsMaterial mat = ensureMaterial();
        Path dir = mat.tlsDir();
        List<String> savedExtra = readSavedExtraSans(dir);
        SanBundle currentAuto = collectSans(savedExtra, null);

        List<String> certDns = new ArrayList<>();
        List<String> certIps = new ArrayList<>();
        extractCertSans(mat.serverCert(), certDns, certIps);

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
        out.put("httpsPort", port);
        out.put("bindError", connectorError);
        out.put("httpsOrigin", httpsOrigin);
        out.put("httpsAppUrl", httpsOrigin + "/app/");
        out.put("httpsMcpUrl", httpsOrigin + "/mcp");
        out.put("httpsMcpSseUrl", httpsOrigin + "/mcp/sse");
        out.put("rootCaDownloadUrl", "/api/v1/tls/root-ca.crt");
        out.put("serverCertDownloadUrl", "/api/v1/tls/server.crt");
        out.put("tlsDir", dir.toString());
        out.put("rootCaFile", mat.rootCaCertPath().toString());
        out.put("serverCertFile", mat.serverCertPath().toString());

        out.put("subject", mat.serverCert().getSubjectX500Principal().getName());
        out.put("issuer", mat.serverCert().getIssuerX500Principal().getName());
        out.put("serialHex", mat.serverCert().getSerialNumber().toString(16).toUpperCase(Locale.ROOT));
        out.put("notBefore", srvNotBefore);
        out.put("notAfter", srvNotAfter);
        out.put("daysRemaining", daysRemaining);
        out.put("sha256Fingerprint", sha256Fingerprint(mat.serverCert()));

        out.put("caSubject", mat.rootCaCert().getSubjectX500Principal().getName());
        out.put("caNotAfter", mat.rootCaCert().getNotAfter().toInstant());
        out.put("caSha256Fingerprint", sha256Fingerprint(mat.rootCaCert()));

        out.put("dnsSans", certDns);
        out.put("ipSans", certIps);
        out.put("extraSans", savedExtra);
        out.put("autoDetectedSans", currentAuto.autoDetected());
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
        Date notBefore = Date.from(now.minus(1, ChronoUnit.HOURS));
        Date notAfter = Date.from(now.plus(LEAF_VALIDITY_DAYS, ChronoUnit.DAYS));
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

        ContentSigner signer = new JcaContentSignerBuilder("SHA256withRSA").build(caKey);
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
        // Предпочитаем FQDN с точкой (например tsles-tgr000052.esrt.sber.ru), затем короткий hostname != localhost, затем IP != 127.0.0.1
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
        if (IPV4_LITERAL.matcher(token).matches()) {
            String[] octets = token.split("\\.");
            for (String o : octets) {
                int v = Integer.parseInt(o);
                if (v < 0 || v > 255) return false;
            }
            return true;
        }
        return token.contains(":");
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

    private static void writePkcs12Atomically(Path ksPath,
                                              String password,
                                              PrivateKey serverKey,
                                              X509Certificate serverCert,
                                              X509Certificate caCert) throws Exception {
        KeyStore ks = KeyStore.getInstance("PKCS12");
        ks.load(null, null);
        ks.setKeyEntry(KEY_ALIAS, serverKey, password.toCharArray(), new Certificate[]{serverCert, caCert});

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

    private static String toPemCertificate(X509Certificate cert) throws Exception {
        return toPemEncoded("CERTIFICATE", cert.getEncoded());
    }

    private static String toPemPrivateKey(PrivateKey key) {
        return toPemEncoded("PRIVATE KEY", key.getEncoded());
    }

    private static String toPemEncoded(String type, byte[] der) {
        String b64 = Base64.getMimeEncoder(64, new byte[]{'\n'}).encodeToString(der);
        return "-----BEGIN " + type + "-----\n" + b64 + "\n-----END " + type + "-----\n";
    }

    private static X509Certificate readPemCertificate(Path path) throws Exception {
        byte[] bytes = Files.readAllBytes(path);
        CertificateFactory cf = CertificateFactory.getInstance("X.509");
        return (X509Certificate) cf.generateCertificate(new ByteArrayInputStream(bytes));
    }

    private static PrivateKey readPemPrivateKey(Path path) throws Exception {
        String pem = Files.readString(path, StandardCharsets.UTF_8);
        int begin = pem.indexOf("-----BEGIN PRIVATE KEY-----");
        int end = pem.indexOf("-----END PRIVATE KEY-----");
        if (begin < 0 || end <= begin) {
            throw new IllegalArgumentException("Не найден блок PKCS#8 PRIVATE KEY в " + path);
        }
        String b64 = pem.substring(begin + "-----BEGIN PRIVATE KEY-----".length(), end)
                .replaceAll("\\s+", "");
        byte[] der = Base64.getDecoder().decode(b64);
        return KeyFactory.getInstance("RSA").generatePrivate(new PKCS8EncodedKeySpec(der));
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
