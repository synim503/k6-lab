package ru.k6lab.server;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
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
import org.bouncycastle.cert.jcajce.JcaX509CertificateConverter;
import org.bouncycastle.cert.jcajce.JcaX509ExtensionUtils;
import org.bouncycastle.cert.jcajce.JcaX509v3CertificateBuilder;
import org.bouncycastle.operator.ContentSigner;
import org.bouncycastle.operator.jcajce.JcaContentSignerBuilder;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;
import ru.k6lab.server.mcp.ApiTokenService;
import ru.k6lab.server.tls.TlsCertificateService;
import ru.k6lab.server.user.Role;
import ru.k6lab.server.user.UserRepository;
import ru.k6lab.server.user.UserService;

import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.TrustManagerFactory;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.math.BigInteger;
import java.net.CookieManager;
import java.net.CookiePolicy;
import java.net.HttpCookie;
import java.net.InetAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.SecureRandom;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.security.spec.ECGenParameterSpec;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.Base64;
import java.util.Collection;
import java.util.Date;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.user;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * Сквозная проверка встроенного HTTPS-сервера k6-lab:
 *  1) AUTO_CA: автоматический выпуск локального Root CA + SAN-сертификата и реальные TLS-запросы к /actuator/health и /mcp;
 *  2) CUSTOM_CA: загрузка собственного корпоративного ECDSA P-256 CA (PEM), автогенерация от него серверного SAN-сертификата
 *     и перевыпуск с новыми SAN без замены пользовательского CA и без рестарта Tomcat;
 *  3) CUSTOM_SERVER_CERT: загрузка готового сертификата сервера от внешнего УЦ в формате PKCS#12 (.p12 с паролем) без ключа CA;
 *  4) Сброс обратно на встроенный авто-CA (POST /api/v1/tls/reset-auto).
 */
class HttpsServerIT extends AbstractIT {

    @Autowired
    MockMvc mvc;
    @Autowired
    TlsCertificateService tlsService;
    @Autowired
    UserService userService;
    @Autowired
    UserRepository userRepo;
    @Autowired
    ApiTokenService apiTokens;

    private final ObjectMapper json = new ObjectMapper();
    private final SecureRandom random = new SecureRandom();

    @Test
    void builtInHttpsSupportsAutoCaCustomEcdsaCaCustomPkcs12ServerCertAndHotReload() throws Exception {
        if (!userRepo.existsByUsername("admin")) {
            userService.create("admin", ADMIN_PASSWORD, Role.ADMIN);
        }

        // 1. AUTO_CA: публичное скачивание k6-lab-root-ca.crt без логина и проверка статуса TLS
        byte[] rootCaBytes = mvc.perform(get("/api/v1/tls/root-ca.crt"))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsByteArray();
        String rootCaPem = new String(rootCaBytes, StandardCharsets.UTF_8);
        assertThat(rootCaPem).contains("-----BEGIN CERTIFICATE-----");

        String statusBody = mvc.perform(get("/api/v1/tls/status")
                        .with(user("admin").roles("ADMIN"))
                        .header("Host", "stand-alpha.esrt.sber.ru:8080"))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        JsonNode statusJson = json.readTree(statusBody);
        assertThat(statusJson.path("active").asBoolean()).isTrue();
        assertThat(statusJson.path("mode").asText()).isEqualTo("AUTO_CA");
        assertThat(statusJson.path("httpsPort").asInt()).isEqualTo(HTTPS_PORT);
        assertThat(statusJson.path("httpsMcpUrl").asText()).isEqualTo("https://stand-alpha.esrt.sber.ru:" + HTTPS_PORT + "/mcp");

        // VIEWER не может управлять сертификатами (403)
        mvc.perform(post("/api/v1/tls/custom-ca")
                        .with(user("viewer_u").roles("VIEWER"))
                        .with(csrf())
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{}"))
                .andExpect(status().isForbidden());

        CertificateFactory cf = CertificateFactory.getInstance("X.509");
        X509Certificate autoRootCa = (X509Certificate) cf.generateCertificate(new ByteArrayInputStream(rootCaBytes));
        assertThat(autoRootCa.getBasicConstraints()).isGreaterThanOrEqualTo(0);

        HttpClient autoHttpsClient = buildStrictHttpsClient(autoRootCa);

        // Реальный HTTPS-запрос по DNS SAN и к /mcp по IP SAN
        HttpResponse<String> healthResp = autoHttpsClient.send(
                HttpRequest.newBuilder(URI.create("https://localhost:" + HTTPS_PORT + "/actuator/health")).GET().build(),
                HttpResponse.BodyHandlers.ofString()
        );
        assertThat(healthResp.statusCode()).isEqualTo(200);
        assertThat(healthResp.body()).contains("\"UP\"");

        ApiTokenService.CreatedToken tok = apiTokens.create("admin", "HTTPS MCP Test", Role.USER, 7);
        HttpResponse<String> mcpResp = autoHttpsClient.send(
                HttpRequest.newBuilder(URI.create("https://127.0.0.1:" + HTTPS_PORT + "/mcp"))
                        .header("Authorization", "Bearer " + tok.rawToken())
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofString(
                                "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"k6lab_overview\",\"arguments\":{}}}"
                        ))
                        .build(),
                HttpResponse.BodyHandlers.ofString()
        );
        assertThat(mcpResp.statusCode()).isEqualTo(200);
        assertThat(json.readTree(mcpResp.body()).path("result").path("isError").asBoolean()).isFalse();

        // /agent/** изолирован на HTTPS-порту (404)
        HttpResponse<String> agentOnHttps = autoHttpsClient.send(
                HttpRequest.newBuilder(URI.create("https://localhost:" + HTTPS_PORT + "/agent/ws")).GET().build(),
                HttpResponse.BodyHandlers.ofString()
        );
        assertThat(agentOnHttps.statusCode()).isEqualTo(404);

        // 2. CUSTOM_CA: генерируем внешний корпоративный ECDSA P-256 CA и загружаем его через /api/v1/tls/custom-ca
        KeyPairGenerator ecKpg = KeyPairGenerator.getInstance("EC");
        ecKpg.initialize(new ECGenParameterSpec("secp256r1"), random);
        KeyPair corpEcdsaCaKp = ecKpg.generateKeyPair();
        X509Certificate corpEcdsaCaCert = generateTestCa(corpEcdsaCaKp, "Sber Test Corporate ECDSA CA", "SHA256withECDSA");

        // Чужой ключ отклоняется с 400
        KeyPair wrongEcKp = ecKpg.generateKeyPair();
        mvc.perform(post("/api/v1/tls/custom-ca")
                        .with(user("admin").roles("ADMIN"))
                        .with(csrf())
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(json.writeValueAsString(Map.of(
                                "caCertPem", toPem("CERTIFICATE", corpEcdsaCaCert.getEncoded()),
                                "caKeyPem", toPem("PRIVATE KEY", wrongEcKp.getPrivate().getEncoded())
                        ))))
                .andExpect(status().isBadRequest());

        // Загружаем валидный корпоративный ECDSA CA + доп. SAN
        String customCaResp = mvc.perform(post("/api/v1/tls/custom-ca")
                        .with(user("admin").roles("ADMIN"))
                        .with(csrf())
                        .header("Host", "tsles-tgr000052.esrt.sber.ru:8080")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(json.writeValueAsString(Map.of(
                                "caCertPem", toPem("CERTIFICATE", corpEcdsaCaCert.getEncoded()),
                                "caKeyPem", toPem("PRIVATE KEY", corpEcdsaCaKp.getPrivate().getEncoded()),
                                "extraSans", List.of("ecdsa-stand.sber.internal")
                        ))))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        JsonNode customCaJson = json.readTree(customCaResp);
        assertThat(customCaJson.path("mode").asText()).isEqualTo("CUSTOM_CA");
        assertThat(customCaJson.path("hotReloaded").asBoolean()).isTrue();
        assertThat(customCaJson.path("caSubject").asText()).contains("Sber Test Corporate ECDSA CA");

        // Клиент, доверяющий ИСКЛЮЧИТЕЛЬНО нашему корпоративному ECDSA CA (без старого autoRootCa!), успешно работает по HTTPS
        HttpClient corpCaClient = buildStrictHttpsClient(corpEcdsaCaCert);
        HttpResponse<String> corpHealth = corpCaClient.send(
                HttpRequest.newBuilder(URI.create("https://localhost:" + HTTPS_PORT + "/actuator/health")).GET().build(),
                HttpResponse.BodyHandlers.ofString()
        );
        assertThat(corpHealth.statusCode()).isEqualTo(200);

        // Перевыпуск SAN в режиме CUSTOM_CA сохраняет наш корпоративный ECDSA CA и добавляет новые SAN
        String regenCustomCaBody = mvc.perform(post("/api/v1/tls/regenerate")
                        .with(user("admin").roles("ADMIN"))
                        .with(csrf())
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(json.writeValueAsString(Map.of(
                                "extraSans", List.of("ecdsa-stand.sber.internal", "vip-k6lab.sber.internal", "10.77.88.99")
                        ))))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        assertThat(json.readTree(regenCustomCaBody).path("mode").asText()).isEqualTo("CUSTOM_CA");

        SSLContext corpSslCtx = buildStrictSslContext(corpEcdsaCaCert);
        try (SSLSocket socket = (SSLSocket) corpSslCtx.getSocketFactory().createSocket("127.0.0.1", HTTPS_PORT)) {
            socket.startHandshake();
            X509Certificate liveLeaf = (X509Certificate) socket.getSession().getPeerCertificates()[0];
            liveLeaf.verify(corpEcdsaCaCert.getPublicKey());
            assertThat(extractSanSet(liveLeaf)).contains("localhost", "127.0.0.1", "vip-k6lab.sber.internal", "10.77.88.99");
        }

        // Попытка загрузить обычный листовой сертификат (CA:FALSE) в /api/v1/tls/custom-ca возвращает понятную ошибку 400
        KeyPairGenerator rsaKpg = KeyPairGenerator.getInstance("RSA");
        rsaKpg.initialize(2048, random);
        KeyPair extRootCaKp = rsaKpg.generateKeyPair();
        X509Certificate extRootCaCert = generateTestCa(extRootCaKp, "External Vault Root CA", "SHA256withRSA");
        KeyPair issuedLeafKp = rsaKpg.generateKeyPair();
        X509Certificate issuedLeafCert = generateTestLeaf(extRootCaCert, extRootCaKp.getPrivate(), issuedLeafKp);

        String leafAsCaErr = mvc.perform(post("/api/v1/tls/custom-ca")
                        .with(user("admin").roles("ADMIN"))
                        .with(csrf())
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(json.writeValueAsString(Map.of(
                                "caCertPem", toPem("CERTIFICATE", issuedLeafCert.getEncoded()),
                                "caKeyPem", toPem("PRIVATE KEY", issuedLeafKp.getPrivate().getEncoded())
                        ))))
                .andExpect(status().isBadRequest())
                .andReturn().getResponse().getContentAsString();
        assertThat(leafAsCaErr).contains("Готовый сертификат сервера");

        // 3. CUSTOM_SERVER_CERT: упаковываем готовый серверный сертификат + External Vault Root CA в PKCS#12 (.p12) с паролем (БЕЗ ключа CA!)
        KeyStore p12 = KeyStore.getInstance("PKCS12");
        p12.load(null, null);
        String p12Pass = "P12#SecretPass!";
        p12.setKeyEntry("corp-srv", issuedLeafKp.getPrivate(), p12Pass.toCharArray(), new Certificate[]{issuedLeafCert, extRootCaCert});
        ByteArrayOutputStream p12Out = new ByteArrayOutputStream();
        p12.store(p12Out, p12Pass.toCharArray());
        String p12B64 = Base64.getEncoder().encodeToString(p12Out.toByteArray());

        String customSrvResp = mvc.perform(post("/api/v1/tls/custom-server")
                        .with(user("admin").roles("ADMIN"))
                        .with(csrf())
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(json.writeValueAsString(Map.of(
                                "p12Base64", p12B64,
                                "p12Password", p12Pass
                        ))))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        JsonNode customSrvJson = json.readTree(customSrvResp);
        assertThat(customSrvJson.path("mode").asText()).isEqualTo("CUSTOM_SERVER_CERT");
        assertThat(customSrvJson.path("hotReloaded").asBoolean()).isTrue();
        assertThat(customSrvJson.path("caSubject").asText()).contains("External Vault Root CA");

        // Клиент, доверяющий ТОЛЬКО External Vault Root CA, подключается к живому HTTPS-порту и к /mcp!
        HttpClient extVaultClient = buildStrictHttpsClient(extRootCaCert);
        HttpResponse<String> vaultMcpResp = extVaultClient.send(
                HttpRequest.newBuilder(URI.create("https://localhost:" + HTTPS_PORT + "/mcp"))
                        .header("Authorization", "Bearer " + tok.rawToken())
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofString("{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"ping\"}"))
                        .build(),
                HttpResponse.BodyHandlers.ofString()
        );
        assertThat(vaultMcpResp.statusCode()).isEqualTo(200);

        // 4. Сброс обратно на автогенерируемый CA k6-lab (/api/v1/tls/reset-auto)
        String resetResp = mvc.perform(post("/api/v1/tls/reset-auto")
                        .with(user("admin").roles("ADMIN"))
                        .with(csrf()))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        assertThat(json.readTree(resetResp).path("mode").asText()).isEqualTo("AUTO_CA");

        byte[] freshAutoCaBytes = mvc.perform(get("/api/v1/tls/root-ca.crt"))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsByteArray();
        X509Certificate freshAutoCa = (X509Certificate) cf.generateCertificate(new ByteArrayInputStream(freshAutoCaBytes));
        HttpResponse<String> freshHealth = buildStrictHttpsClient(freshAutoCa).send(
                HttpRequest.newBuilder(URI.create("https://localhost:" + HTTPS_PORT + "/actuator/health")).GET().build(),
                HttpResponse.BodyHandlers.ofString()
        );
        assertThat(freshHealth.statusCode()).isEqualTo(200);
    }

    @Test
    void httpsAndHttpSessionsAreIsolatedAndInvalidServerCertsAreRejected() throws Exception {
        if (!userRepo.existsByUsername("admin")) {
            userService.create("admin", ADMIN_PASSWORD, Role.ADMIN);
        }

        // Гарантируем старт теста с чистого AUTO_CA
        mvc.perform(post("/api/v1/tls/reset-auto").with(user("admin").roles("ADMIN")).with(csrf()))
                .andExpect(status().isOk());

        byte[] rootCaBytes = mvc.perform(get("/api/v1/tls/root-ca.crt"))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsByteArray();
        CertificateFactory cf = CertificateFactory.getInstance("X.509");
        X509Certificate autoRootCa = (X509Certificate) cf.generateCertificate(new ByteArrayInputStream(rootCaBytes));

        // 1. Симулируем единое хранилище cookie браузера для localhost (общее между :8443 и :8080, как в Chrome RFC 6265bis),
        //    в котором УЖЕ лежит «отравленная» Secure-кука JSESSIONID от прошлых версий.
        CookieManager browserJar = new CookieManager(null, CookiePolicy.ACCEPT_ALL);
        HttpCookie poisonedLegacy = new HttpCookie("JSESSIONID", "legacy-secure-jsessionid");
        poisonedLegacy.setPath("/");
        poisonedLegacy.setSecure(true);
        browserJar.getCookieStore().add(URI.create("https://localhost/"), poisonedLegacy);

        SSLContext sslContext = buildStrictSslContext(autoRootCa);
        SSLParameters sslParams = new SSLParameters();
        sslParams.setEndpointIdentificationAlgorithm("HTTPS");
        HttpClient browser = HttpClient.newBuilder()
                .cookieHandler(browserJar)
                .sslContext(sslContext)
                .sslParameters(sslParams)
                .connectTimeout(Duration.ofSeconds(10))
                .build();

        // Проверяем HTML SPA на :8443 — запрет disk cache (no-store) и отсутствие блокирующего HSTS (max-age=0)
        HttpResponse<String> httpsSpa = browser.send(
                HttpRequest.newBuilder(URI.create("https://localhost:" + HTTPS_PORT + "/app/")).GET().build(),
                HttpResponse.BodyHandlers.ofString()
        );
        assertThat(httpsSpa.statusCode()).isEqualTo(200);
        assertThat(httpsSpa.headers().firstValue("Cache-Control").orElse("")).contains("no-store");
        assertThat(httpsSpa.headers().firstValue("Strict-Transport-Security").orElse("")).contains("max-age=0");

        // Логинимся по HTTPS (:8443) -> должна выставиться K6LAB_HTTPS_SID (Secure), а НЕ K6LAB_SID (Secure)
        HttpResponse<String> httpsMeBefore = browser.send(
                HttpRequest.newBuilder(URI.create("https://localhost:" + HTTPS_PORT + "/api/v1/auth/me"))
                        .header("Accept", "application/json")
                        .GET().build(),
                HttpResponse.BodyHandlers.ofString()
        );
        assertThat(httpsMeBefore.statusCode()).isEqualTo(200);
        List<String> httpsSetCookies = httpsMeBefore.headers().allValues("Set-Cookie");
        assertThat(httpsSetCookies).anyMatch(h -> h.startsWith("K6LAB_HTTPS_SID=") && h.toLowerCase().contains("secure"));
        assertThat(httpsSetCookies).noneMatch(h -> h.startsWith("K6LAB_SID="));

        String httpsCsrf = json.readTree(httpsMeBefore.body()).path("csrfToken").asText();
        HttpResponse<String> httpsLogin = browser.send(
                HttpRequest.newBuilder(URI.create("https://localhost:" + HTTPS_PORT + "/api/v1/auth/login"))
                        .header("Content-Type", "application/json")
                        .header("Accept", "application/json")
                        .header("X-CSRF-TOKEN", httpsCsrf)
                        .POST(HttpRequest.BodyPublishers.ofString(
                                json.writeValueAsString(Map.of("username", "admin", "password", ADMIN_PASSWORD))
                        )).build(),
                HttpResponse.BodyHandlers.ofString()
        );
        assertThat(httpsLogin.statusCode()).isEqualTo(200);
        assertThat(json.readTree(httpsLogin.body()).path("authenticated").asBoolean()).isTrue();
        assertThat(httpsLogin.headers().allValues("Set-Cookie").stream().filter(h -> h.startsWith("K6LAB_HTTPS_SID=")).count())
                .isEqualTo(1);

        // Теперь в ЭТОМ ЖЕ браузере переходим на HTTP (:httpPort) и логинимся — вход НЕ должен падать с 403 «Недостаточно прав»!
        HttpResponse<String> httpMeBefore = browser.send(
                HttpRequest.newBuilder(URI.create("http://localhost:" + httpPort + "/api/v1/auth/me"))
                        .header("Accept", "application/json")
                        .GET().build(),
                HttpResponse.BodyHandlers.ofString()
        );
        assertThat(httpMeBefore.statusCode()).isEqualTo(200);
        assertThat(httpMeBefore.headers().allValues("Set-Cookie"))
                .anyMatch(h -> h.startsWith("K6LAB_SID=") && !h.toLowerCase().contains("secure"));
        JsonNode httpMeJson = json.readTree(httpMeBefore.body());
        assertThat(httpMeJson.path("httpPort").asInt()).isEqualTo(httpPort);
        String httpCsrf = httpMeJson.path("csrfToken").asText();

        HttpResponse<String> httpLogin = browser.send(
                HttpRequest.newBuilder(URI.create("http://localhost:" + httpPort + "/api/v1/auth/login"))
                        .header("Content-Type", "application/json")
                        .header("Accept", "application/json")
                        .header("X-CSRF-TOKEN", httpCsrf)
                        .POST(HttpRequest.BodyPublishers.ofString(
                                json.writeValueAsString(Map.of("username", "admin", "password", ADMIN_PASSWORD))
                        )).build(),
                HttpResponse.BodyHandlers.ofString()
        );
        assertThat(httpLogin.statusCode()).isEqualTo(200);
        assertThat(json.readTree(httpLogin.body()).path("authenticated").asBoolean()).isTrue();

        // Оба протокола одновременно сохраняют независимые авторизованные сессии
        HttpResponse<String> httpMeAfter = browser.send(
                HttpRequest.newBuilder(URI.create("http://localhost:" + httpPort + "/api/v1/auth/me")).GET().build(),
                HttpResponse.BodyHandlers.ofString()
        );
        HttpResponse<String> httpsMeAfter = browser.send(
                HttpRequest.newBuilder(URI.create("https://localhost:" + HTTPS_PORT + "/api/v1/auth/me")).GET().build(),
                HttpResponse.BodyHandlers.ofString()
        );
        assertThat(json.readTree(httpMeAfter.body()).path("authenticated").asBoolean()).isTrue();
        assertThat(json.readTree(httpsMeAfter.body()).path("authenticated").asBoolean()).isTrue();

        // 2. Защита от ошибочной загрузки CA-сертификата или клиентского mTLS-сертификата в режим «Готовый сертификат сервера»
        KeyPairGenerator rsaKpg = KeyPairGenerator.getInstance("RSA");
        rsaKpg.initialize(2048, random);
        KeyPair rootKp = rsaKpg.generateKeyPair();
        X509Certificate rootCert = generateTestCa(rootKp, "Test Root CA", "SHA256withRSA");

        String caInServerErr = mvc.perform(post("/api/v1/tls/custom-server")
                        .with(user("admin").roles("ADMIN"))
                        .with(csrf())
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(json.writeValueAsString(Map.of(
                                "certPem", toPem("CERTIFICATE", rootCert.getEncoded()),
                                "keyPem", toPem("PRIVATE KEY", rootKp.getPrivate().getEncoded())
                        ))))
                .andExpect(status().isBadRequest())
                .andReturn().getResponse().getContentAsString();
        assertThat(caInServerErr).contains("Свой CA");

        // Клиентский mTLS-сертификат (ExtendedKeyUsage = clientAuth без serverAuth) отклоняется с 400
        KeyPair clientKp = rsaKpg.generateKeyPair();
        X509Certificate clientOnlyCert = generateClientOnlyLeaf(rootCert, rootKp.getPrivate(), clientKp);
        String clientInServerErr = mvc.perform(post("/api/v1/tls/custom-server")
                        .with(user("admin").roles("ADMIN"))
                        .with(csrf())
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(json.writeValueAsString(Map.of(
                                "certPem", toPem("CERTIFICATE", clientOnlyCert.getEncoded()),
                                "keyPem", toPem("PRIVATE KEY", clientKp.getPrivate().getEncoded())
                        ))))
                .andExpect(status().isBadRequest())
                .andReturn().getResponse().getContentAsString();
        assertThat(clientInServerErr).contains("serverAuth");

        // 3. Трёхуровневая цепочка [Root -> Intermediate -> Leaf], переданная в ОБРАТНОМ порядке PEM, автоматически сортируется по RFC 8446
        KeyPair interKp = rsaKpg.generateKeyPair();
        X509Certificate interCert = generateIntermediateCa(rootCert, rootKp.getPrivate(), interKp, "Test Intermediate CA");
        KeyPair leafKp = rsaKpg.generateKeyPair();
        X509Certificate leafCert = generateTestLeaf(interCert, interKp.getPrivate(), leafKp);

        String reversedBundlePem = toPem("CERTIFICATE", rootCert.getEncoded())
                + toPem("CERTIFICATE", interCert.getEncoded())
                + toPem("CERTIFICATE", leafCert.getEncoded());

        mvc.perform(post("/api/v1/tls/custom-server")
                        .with(user("admin").roles("ADMIN"))
                        .with(csrf())
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(json.writeValueAsString(Map.of(
                                "certPem", reversedBundlePem,
                                "keyPem", toPem("PRIVATE KEY", leafKp.getPrivate().getEncoded())
                        ))))
                .andExpect(status().isOk());

        // Клиент знает ТОЛЬКО Root CA (без Intermediate CA в своём trustStore) — рукопожатие проходит только если сервер отдал цепочку в верном порядке [Leaf, Intermediate, Root]!
        HttpResponse<String> chainHealth = buildStrictHttpsClient(rootCert).send(
                HttpRequest.newBuilder(URI.create("https://localhost:" + HTTPS_PORT + "/actuator/health")).GET().build(),
                HttpResponse.BodyHandlers.ofString()
        );
        assertThat(chainHealth.statusCode()).isEqualTo(200);

        // Возвращаем AUTO_CA после теста
        mvc.perform(post("/api/v1/tls/reset-auto").with(user("admin").roles("ADMIN")).with(csrf()))
                .andExpect(status().isOk());
    }

    private X509Certificate generateTestCa(KeyPair kp, String cn, String sigAlg) throws Exception {
        X500Name subject = new X500NameBuilder(BCStyle.INSTANCE)
                .addRDN(BCStyle.O, "Corp Test PKI")
                .addRDN(BCStyle.CN, cn)
                .build();
        Instant now = Instant.now();
        JcaX509v3CertificateBuilder b = new JcaX509v3CertificateBuilder(
                subject,
                new BigInteger(128, random).max(BigInteger.ONE),
                Date.from(now.minus(1, ChronoUnit.HOURS)),
                Date.from(now.plus(365, ChronoUnit.DAYS)),
                subject,
                kp.getPublic()
        );
        JcaX509ExtensionUtils ext = new JcaX509ExtensionUtils();
        b.addExtension(Extension.basicConstraints, true, new BasicConstraints(true));
        b.addExtension(Extension.keyUsage, true, new KeyUsage(KeyUsage.keyCertSign | KeyUsage.cRLSign));
        b.addExtension(Extension.subjectKeyIdentifier, false, ext.createSubjectKeyIdentifier(kp.getPublic()));
        ContentSigner signer = new JcaContentSignerBuilder(sigAlg).build(kp.getPrivate());
        return new JcaX509CertificateConverter().getCertificate(b.build(signer));
    }

    private X509Certificate generateIntermediateCa(X509Certificate rootCert, PrivateKey rootKey, KeyPair interKp, String cn) throws Exception {
        X500Name issuer = new org.bouncycastle.cert.X509CertificateHolder(rootCert.getEncoded()).getSubject();
        X500Name subject = new X500NameBuilder(BCStyle.INSTANCE)
                .addRDN(BCStyle.O, "Corp Test PKI")
                .addRDN(BCStyle.CN, cn)
                .build();
        Instant now = Instant.now();
        JcaX509v3CertificateBuilder b = new JcaX509v3CertificateBuilder(
                issuer,
                new BigInteger(128, random).max(BigInteger.ONE),
                Date.from(now.minus(1, ChronoUnit.HOURS)),
                Date.from(now.plus(300, ChronoUnit.DAYS)),
                subject,
                interKp.getPublic()
        );
        JcaX509ExtensionUtils ext = new JcaX509ExtensionUtils();
        b.addExtension(Extension.basicConstraints, true, new BasicConstraints(0));
        b.addExtension(Extension.keyUsage, true, new KeyUsage(KeyUsage.keyCertSign | KeyUsage.cRLSign));
        b.addExtension(Extension.subjectKeyIdentifier, false, ext.createSubjectKeyIdentifier(interKp.getPublic()));
        b.addExtension(Extension.authorityKeyIdentifier, false, ext.createAuthorityKeyIdentifier(rootCert));
        ContentSigner signer = new JcaContentSignerBuilder("SHA256withRSA").build(rootKey);
        return new JcaX509CertificateConverter().getCertificate(b.build(signer));
    }

    private X509Certificate generateClientOnlyLeaf(X509Certificate caCert, PrivateKey caKey, KeyPair leafKp) throws Exception {
        X500Name issuer = new org.bouncycastle.cert.X509CertificateHolder(caCert.getEncoded()).getSubject();
        X500Name subject = new X500NameBuilder(BCStyle.INSTANCE)
                .addRDN(BCStyle.O, "Corp mTLS Client")
                .addRDN(BCStyle.CN, "mtls-client")
                .build();
        Instant now = Instant.now();
        JcaX509v3CertificateBuilder b = new JcaX509v3CertificateBuilder(
                issuer,
                new BigInteger(128, random).max(BigInteger.ONE),
                Date.from(now.minus(1, ChronoUnit.HOURS)),
                Date.from(now.plus(90, ChronoUnit.DAYS)),
                subject,
                leafKp.getPublic()
        );
        b.addExtension(Extension.basicConstraints, true, new BasicConstraints(false));
        b.addExtension(Extension.keyUsage, true, new KeyUsage(KeyUsage.digitalSignature));
        b.addExtension(Extension.extendedKeyUsage, true, new ExtendedKeyUsage(KeyPurposeId.id_kp_clientAuth));
        ContentSigner signer = new JcaContentSignerBuilder("SHA256withRSA").build(caKey);
        return new JcaX509CertificateConverter().getCertificate(b.build(signer));
    }

    private X509Certificate generateTestLeaf(X509Certificate caCert, PrivateKey caKey, KeyPair leafKp) throws Exception {
        X500Name issuer = new org.bouncycastle.cert.X509CertificateHolder(caCert.getEncoded()).getSubject();
        X500Name subject = new X500NameBuilder(BCStyle.INSTANCE)
                .addRDN(BCStyle.O, "Corp Server")
                .addRDN(BCStyle.CN, "localhost")
                .build();
        Instant now = Instant.now();
        JcaX509v3CertificateBuilder b = new JcaX509v3CertificateBuilder(
                issuer,
                new BigInteger(128, random).max(BigInteger.ONE),
                Date.from(now.minus(1, ChronoUnit.HOURS)),
                Date.from(now.plus(180, ChronoUnit.DAYS)),
                subject,
                leafKp.getPublic()
        );
        JcaX509ExtensionUtils ext = new JcaX509ExtensionUtils();
        b.addExtension(Extension.basicConstraints, true, new BasicConstraints(false));
        b.addExtension(Extension.keyUsage, true, new KeyUsage(KeyUsage.digitalSignature | KeyUsage.keyEncipherment));
        b.addExtension(Extension.extendedKeyUsage, false, new ExtendedKeyUsage(KeyPurposeId.id_kp_serverAuth));
        b.addExtension(Extension.authorityKeyIdentifier, false, ext.createAuthorityKeyIdentifier(caCert));
        b.addExtension(Extension.subjectAlternativeName, false, new GeneralNames(new GeneralName[]{
                new GeneralName(GeneralName.dNSName, "localhost"),
                new GeneralName(GeneralName.iPAddress, new DEROctetString(InetAddress.getByName("127.0.0.1").getAddress()))
        }));
        ContentSigner signer = new JcaContentSignerBuilder("SHA256withRSA").build(caKey);
        return new JcaX509CertificateConverter().getCertificate(b.build(signer));
    }

    private static String toPem(String type, byte[] der) {
        return "-----BEGIN " + type + "-----\n"
                + Base64.getMimeEncoder(64, new byte[]{'\n'}).encodeToString(der)
                + "\n-----END " + type + "-----\n";
    }

    private static Set<String> extractSanSet(X509Certificate cert) throws Exception {
        Set<String> out = new HashSet<>();
        Collection<List<?>> altNames = cert.getSubjectAlternativeNames();
        if (altNames != null) {
            for (List<?> entry : altNames) {
                out.add(String.valueOf(entry.get(1)));
            }
        }
        return out;
    }

    private static HttpClient buildStrictHttpsClient(X509Certificate trustedRootCa) throws Exception {
        SSLContext sslContext = buildStrictSslContext(trustedRootCa);
        SSLParameters sslParams = new SSLParameters();
        sslParams.setEndpointIdentificationAlgorithm("HTTPS");
        return HttpClient.newBuilder()
                .sslContext(sslContext)
                .sslParameters(sslParams)
                .connectTimeout(Duration.ofSeconds(10))
                .build();
    }

    private static SSLContext buildStrictSslContext(X509Certificate trustedRootCa) throws Exception {
        KeyStore trustStore = KeyStore.getInstance(KeyStore.getDefaultType());
        trustStore.load(null, null);
        trustStore.setCertificateEntry("trusted-ca", trustedRootCa);

        TrustManagerFactory tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        tmf.init(trustStore);

        SSLContext ctx = SSLContext.getInstance("TLS");
        ctx.init(null, tmf.getTrustManagers(), null);
        return ctx;
    }
}
