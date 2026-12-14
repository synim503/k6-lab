package ru.k6lab.server;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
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
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.time.Duration;
import java.util.Collection;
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
 *  - автоматический выпуск двухуровневой PKI (локальный Root CA + серверный SAN-сертификат) на самом сервере;
 *  - строгая PKIX + hostname проверка по https://localhost:<port> и https://127.0.0.1:<port> с доверием только k6-lab-root-ca.crt;
 *  - работа веб-интерфейса, REST API и встроенного MCP-сервера (/mcp) по HTTPS + блокировка /agent/** (404);
 *  - горячий перевыпуск сертификата с кастомными DNS/IP SAN без перезапуска Tomcat.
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

    @Test
    void builtInHttpsConnectorAutoGeneratesRootCaAndLeafSanCertServesMcpAndHotReloadsCustomSans() throws Exception {
        if (!userRepo.existsByUsername("admin")) {
            userService.create("admin", ADMIN_PASSWORD, Role.ADMIN);
        }

        // 1. Публичное скачивание k6-lab-root-ca.crt без логина и проверка статуса TLS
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
        assertThat(statusJson.path("httpsPort").asInt()).isEqualTo(HTTPS_PORT);
        assertThat(statusJson.path("httpsMcpUrl").asText()).isEqualTo("https://stand-alpha.esrt.sber.ru:" + HTTPS_PORT + "/mcp");

        // VIEWER не может перевыпускать сертификаты (403)
        mvc.perform(post("/api/v1/tls/regenerate")
                        .with(user("viewer_u").roles("VIEWER"))
                        .with(csrf())
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"extraSans\":[\"evil.local\"]}"))
                .andExpect(status().isForbidden());

        // 2. Собираем строгий SSLContext, доверяющий ИСКЛЮЧИТЕЛЬНО сгенерированному сервером k6-lab-root-ca.crt
        CertificateFactory cf = CertificateFactory.getInstance("X.509");
        X509Certificate rootCaCert = (X509Certificate) cf.generateCertificate(new ByteArrayInputStream(rootCaBytes));
        assertThat(rootCaCert.getBasicConstraints()).isGreaterThanOrEqualTo(0); // CA:TRUE

        SSLContext sslContext = buildStrictSslContext(rootCaCert);
        SSLParameters sslParams = new SSLParameters();
        sslParams.setEndpointIdentificationAlgorithm("HTTPS");

        HttpClient httpsClient = HttpClient.newBuilder()
                .sslContext(sslContext)
                .sslParameters(sslParams)
                .connectTimeout(Duration.ofSeconds(10))
                .build();

        // 3. Реальный HTTPS-запрос по DNS SAN (https://localhost:<HTTPS_PORT>/actuator/health)
        HttpResponse<String> healthResp = httpsClient.send(
                HttpRequest.newBuilder(URI.create("https://localhost:" + HTTPS_PORT + "/actuator/health"))
                        .GET()
                        .build(),
                HttpResponse.BodyHandlers.ofString()
        );
        assertThat(healthResp.statusCode()).isEqualTo(200);
        assertThat(healthResp.body()).contains("\"UP\"");

        // 4. Реальный HTTPS-запрос к встроенному MCP-серверу по IP SAN (https://127.0.0.1:<HTTPS_PORT>/mcp)
        ApiTokenService.CreatedToken tok = apiTokens.create("admin", "HTTPS MCP Test", Role.USER, 7);
        HttpResponse<String> mcpResp = httpsClient.send(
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
        JsonNode mcpJson = json.readTree(mcpResp.body());
        assertThat(mcpJson.path("result").path("isError").asBoolean()).isFalse();

        // Порт агентов изолирован: /agent/** на HTTPS-порту отдаёт 404
        HttpResponse<String> agentOnHttps = httpsClient.send(
                HttpRequest.newBuilder(URI.create("https://localhost:" + HTTPS_PORT + "/agent/ws"))
                        .GET()
                        .build(),
                HttpResponse.BodyHandlers.ofString()
        );
        assertThat(agentOnHttps.statusCode()).isEqualTo(404);

        // 5. Горячий перевыпуск сертификата с дополнительными DNS и IP SAN без рестарта Tomcat и без смены Root CA
        String regenBody = mvc.perform(post("/api/v1/tls/regenerate")
                        .with(user("admin").roles("ADMIN"))
                        .with(csrf())
                        .header("Host", "tsles-tgr000052.esrt.sber.ru:8080")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(json.writeValueAsString(Map.of(
                                "extraSans", List.of("k6lab-custom.sber.internal", "10.77.88.99"),
                                "rotateRootCa", false,
                                "includeCurrentHost", true
                        ))))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        JsonNode regenJson = json.readTree(regenBody);
        assertThat(regenJson.path("ok").asBoolean()).isTrue();
        assertThat(regenJson.path("hotReloaded").asBoolean()).isTrue();

        // Открываем живой TLS-сокет к HTTPS_PORT со старым sslContext (тем же Root CA!) и проверяем SAN нового сертификата
        try (SSLSocket socket = (SSLSocket) sslContext.getSocketFactory().createSocket("127.0.0.1", HTTPS_PORT)) {
            socket.startHandshake();
            X509Certificate liveLeaf = (X509Certificate) socket.getSession().getPeerCertificates()[0];
            assertThat(liveLeaf.getBasicConstraints()).isEqualTo(-1); // CA:FALSE
            liveLeaf.verify(rootCaCert.getPublicKey());

            Set<String> liveSans = new HashSet<>();
            Collection<List<?>> altNames = liveLeaf.getSubjectAlternativeNames();
            assertThat(altNames).isNotNull();
            for (List<?> entry : altNames) {
                liveSans.add(String.valueOf(entry.get(1)));
            }
            assertThat(liveSans).contains(
                    "localhost",
                    "127.0.0.1",
                    "k6lab-custom.sber.internal",
                    "tsles-tgr000052.esrt.sber.ru",
                    "10.77.88.99"
            );
        }
    }

    private static SSLContext buildStrictSslContext(X509Certificate trustedRootCa) throws Exception {
        KeyStore trustStore = KeyStore.getInstance(KeyStore.getDefaultType());
        trustStore.load(null, null);
        trustStore.setCertificateEntry("k6lab-root-ca", trustedRootCa);

        TrustManagerFactory tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        tmf.init(trustStore);

        SSLContext ctx = SSLContext.getInstance("TLS");
        ctx.init(null, tmf.getTrustManagers(), null);
        return ctx;
    }
}
