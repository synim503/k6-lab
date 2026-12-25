package ru.k6lab.server.config;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.Cookie;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.apache.catalina.connector.Connector;
import org.apache.catalina.connector.Request;
import org.apache.catalina.connector.Response;
import org.apache.catalina.valves.ValveBase;
import org.apache.coyote.http11.AbstractHttp11Protocol;
import org.apache.tomcat.util.http.MimeHeaders;
import org.apache.tomcat.util.http.Rfc6265CookieProcessor;
import org.apache.tomcat.util.net.SSLHostConfig;
import org.apache.tomcat.util.net.SSLHostConfigCertificate;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.web.embedded.tomcat.TomcatServletWebServerFactory;
import org.springframework.boot.web.server.WebServerFactoryCustomizer;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.Ordered;
import org.springframework.web.filter.OncePerRequestFilter;
import ru.k6lab.server.tls.TlsCertificateService;

import java.io.IOException;

/**
 * Дополнительные коннекторы и изоляция протоколов встроенного Tomcat:
 * 1) Отдельный порт для агентов (по умолчанию 47331) — доступны только пути /agent/**;
 * 2) Встроенный HTTPS-коннектор (по умолчанию 8443) с серверным управлением TLS/CA-сертификатами;
 * 3) Полная изоляция session-cookie между HTTP (K6LAB_SID) и HTTPS (K6LAB_HTTPS_SID), чтобы Secure-cookie
 *    от HTTPS-порта никогда не блокировала вход и CSRF по HTTP (RFC 6265bis Strict Secure Cookies).
 */
@Configuration
public class AgentPortConfig {

    private static final Logger log = LoggerFactory.getLogger(AgentPortConfig.class);

    public static final String HTTP_SESSION_COOKIE = "K6LAB_SID";
    public static final String HTTPS_SESSION_COOKIE = "K6LAB_HTTPS_SID";
    private static final String LEGACY_JSESSIONID = "JSESSIONID";

    @Bean
    WebServerFactoryCustomizer<TomcatServletWebServerFactory> additionalConnectorsCustomizer(AppProperties props,
                                                                                             TlsCertificateService tls) {
        return factory -> {
            factory.addContextCustomizers(context -> {
                ProtocolCookieProcessor cookieProcessor = new ProtocolCookieProcessor();
                cookieProcessor.setSameSiteCookies("Lax");
                context.setCookieProcessor(cookieProcessor);
            });
            factory.addContextValves(new ProtocolSessionIsolationValve());

            Connector agentConnector = new Connector(TomcatServletWebServerFactory.DEFAULT_PROTOCOL);
            agentConnector.setPort(props.getAgentPort());
            factory.addAdditionalTomcatConnectors(agentConnector);
            log.info("Порт для агентов: {}", props.getAgentPort());

            if (tls.isHttpsEnabled()) {
                int httpsPort = props.getHttps().getPort();
                if (httpsPort == props.getAgentPort()) {
                    String err = "HTTPS-порт (" + httpsPort + ") не может совпадать с портом агентов";
                    log.error("{}", err);
                    tls.recordStartupError(err);
                    return;
                }
                try {
                    TlsCertificateService.TlsMaterial mat = tls.ensureMaterial();
                    Connector httpsConnector = new Connector(TomcatServletWebServerFactory.DEFAULT_PROTOCOL);
                    httpsConnector.setPort(httpsPort);
                    httpsConnector.setScheme("https");
                    httpsConnector.setSecure(true);
                    httpsConnector.setMaxPostSize(20 * 1024 * 1024);

                    AbstractHttp11Protocol<?> protocol = (AbstractHttp11Protocol<?>) httpsConnector.getProtocolHandler();
                    protocol.setSSLEnabled(true);
                    protocol.setCompression("on");
                    protocol.setCompressionMinSize(1024);
                    protocol.setCompressibleMimeType(
                            "text/html,text/xml,text/plain,text/css,text/javascript,text/markdown,"
                                    + "application/javascript,application/json,application/xml,image/svg+xml,font/ttf,application/x-font-ttf");

                    SSLHostConfig sslConfig = new SSLHostConfig();
                    sslConfig.setProtocols("TLSv1.2+TLSv1.3");
                    SSLHostConfigCertificate cert = new SSLHostConfigCertificate(sslConfig, SSLHostConfigCertificate.Type.UNDEFINED);
                    cert.setCertificateKeystoreFile(mat.keystorePath().toAbsolutePath().toString());
                    cert.setCertificateKeystorePassword(mat.keystorePassword());
                    cert.setCertificateKeystoreType("PKCS12");
                    cert.setCertificateKeyAlias(TlsCertificateService.KEY_ALIAS);
                    sslConfig.addCertificate(cert);

                    httpsConnector.addSslHostConfig(sslConfig);
                    tls.registerHttpsConnector(httpsConnector);
                    factory.addAdditionalTomcatConnectors(httpsConnector);
                } catch (Exception e) {
                    log.error("Не удалось настроить встроенный HTTPS-коннектор на порту {}: {}", httpsPort, e.getMessage(), e);
                    tls.recordStartupError(e.getMessage());
                }
            }
        };
    }

    @Bean
    FilterRegistrationBean<PortSeparationFilter> portSeparationFilter(AppProperties props) {
        FilterRegistrationBean<PortSeparationFilter> reg = new FilterRegistrationBean<>(new PortSeparationFilter(props));
        reg.setOrder(Ordered.HIGHEST_PRECEDENCE);
        return reg;
    }

    /**
     * На HTTPS-порту записывает сессионную куку под отдельным именем K6LAB_HTTPS_SID (Secure; HttpOnly),
     * оставляя K6LAB_SID для HTTP-порта без флага Secure.
     */
    static final class ProtocolCookieProcessor extends Rfc6265CookieProcessor {

        @Override
        public String generateHeader(Cookie cookie, HttpServletRequest request) {
            if (request != null && request.isSecure() && HTTP_SESSION_COOKIE.equals(cookie.getName())) {
                Cookie httpsCookie = new Cookie(HTTPS_SESSION_COOKIE, cookie.getValue());
                if (cookie.getPath() != null) {
                    httpsCookie.setPath(cookie.getPath());
                }
                if (cookie.getDomain() != null) {
                    httpsCookie.setDomain(cookie.getDomain());
                }
                httpsCookie.setMaxAge(cookie.getMaxAge());
                httpsCookie.setSecure(true);
                httpsCookie.setHttpOnly(cookie.isHttpOnly());
                cookie.getAttributes().forEach((k, v) -> {
                    if (!"Name".equalsIgnoreCase(k)) {
                        httpsCookie.setAttribute(k, v);
                    }
                });
                return super.generateHeader(httpsCookie, request);
            }
            return super.generateHeader(cookie, request);
        }
    }

    /**
     * На HTTPS-запросах привязывает входящую сессию строго к K6LAB_HTTPS_SID (игнорируя не-Secure K6LAB_SID с HTTP-порта)
     * и автоматически удаляет устаревшую Secure-куку JSESSIONID от прошлых версий.
     */
    static final class ProtocolSessionIsolationValve extends ValveBase {

        ProtocolSessionIsolationValve() {
            super(true);
        }

        @Override
        public void invoke(Request request, Response response) throws IOException, ServletException {
            if (request.isSecure()) {
                String httpsSid = null;
                boolean hasLegacyJsession = false;
                Cookie[] cookies = request.getCookies();
                if (cookies != null) {
                    for (Cookie c : cookies) {
                        if (HTTPS_SESSION_COOKIE.equals(c.getName()) && c.getValue() != null && !c.getValue().isBlank()) {
                            httpsSid = c.getValue();
                        } else if (LEGACY_JSESSIONID.equals(c.getName())) {
                            hasLegacyJsession = true;
                        }
                    }
                }
                request.recycleSessionInfo();
                if (httpsSid != null) {
                    request.setRequestedSessionId(httpsSid);
                    request.setRequestedSessionCookie(true);
                }
                if (hasLegacyJsession) {
                    Cookie clearLegacy = new Cookie(LEGACY_JSESSIONID, "");
                    clearLegacy.setPath("/");
                    clearLegacy.setMaxAge(0);
                    clearLegacy.setSecure(true);
                    clearLegacy.setHttpOnly(true);
                    response.addCookie(clearLegacy);
                }
            }

            getNext().invoke(request, response);

            if (request.isSecure() && !response.isCommitted()) {
                deduplicateHttpsSessionSetCookie(response);
            }
        }

        private static void deduplicateHttpsSessionSetCookie(Response response) {
            MimeHeaders headers = response.getCoyoteResponse().getMimeHeaders();
            String prefix = HTTPS_SESSION_COOKIE + "=";
            int lastMatchIdx = -1;
            for (int i = 0; i < headers.size(); i++) {
                if ("Set-Cookie".equalsIgnoreCase(headers.getName(i).toString())) {
                    String val = headers.getValue(i).toString();
                    if (val != null && val.startsWith(prefix)) {
                        lastMatchIdx = i;
                    }
                }
            }
            if (lastMatchIdx <= 0) {
                return;
            }
            for (int i = lastMatchIdx - 1; i >= 0; i--) {
                if ("Set-Cookie".equalsIgnoreCase(headers.getName(i).toString())) {
                    String val = headers.getValue(i).toString();
                    if (val != null && val.startsWith(prefix)) {
                        headers.removeHeader(i);
                    }
                }
            }
        }
    }

    static class PortSeparationFilter extends OncePerRequestFilter {

        private final AppProperties props;

        PortSeparationFilter(AppProperties props) {
            this.props = props;
        }

        @Override
        protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
                throws ServletException, IOException {
            String rawUri = request.getRequestURI();
            if (isUnsafeUri(rawUri)) {
                response.setStatus(HttpServletResponse.SC_BAD_REQUEST);
                return;
            }
            String normUri = normalizeSlashes(rawUri);
            String contextPath = request.getContextPath();
            if (contextPath != null && !contextPath.isEmpty() && !"/".equals(contextPath) && normUri.startsWith(contextPath)) {
                normUri = normUri.substring(contextPath.length());
                if (normUri.isEmpty()) {
                    normUri = "/";
                }
            }
            boolean agentPort = request.getLocalPort() == props.getAgentPort();
            boolean agentPath = normUri.equals("/agent") || normUri.startsWith("/agent/");
            if (agentPort != agentPath) {
                // не sendError: error-dispatch на /error ушёл бы в цепочку безопасности и дал редирект на /login
                response.setStatus(HttpServletResponse.SC_NOT_FOUND);
                return;
            }
            // Запрещаем кеширование HTML-оболочки SPA (/app/index.html), чтобы после горячей смены TLS-сертификата
            // браузер всегда выполнял полноценный top-level TLS handshake, а не отдавал пустой экран из disk cache.
            if (normUri.equals("/app") || normUri.equals("/app/") || normUri.equals("/app/index.html")
                    || (normUri.startsWith("/app/") && !normUri.startsWith("/app/assets/") && !normUri.contains("."))) {
                response.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
                response.setHeader("Pragma", "no-cache");
                response.setDateHeader("Expires", 0L);
            } else if (normUri.startsWith("/app/assets/")) {
                response.setHeader("Cache-Control", "public, max-age=31536000, immutable");
            } else if (normUri.startsWith("/webjars/")) {
                response.setHeader("Cache-Control", "public, max-age=2592000");
            } else if (normUri.startsWith("/vendor/") || normUri.startsWith("/css/") || normUri.startsWith("/js/")) {
                response.setHeader("Cache-Control", "public, max-age=86400, must-revalidate");
            }
            chain.doFilter(request, response);
        }

        private static boolean isUnsafeUri(String uri) {
            if (uri == null || uri.isEmpty()) {
                return true;
            }
            if (uri.indexOf(';') >= 0 || uri.contains("..") || uri.indexOf('\\') >= 0 || uri.indexOf('\0') >= 0) {
                return true;
            }
            String lower = uri.toLowerCase(java.util.Locale.ROOT);
            return lower.contains("%2e") || lower.contains("%2f") || lower.contains("%5c")
                    || lower.contains("%3b") || lower.contains("%00");
        }

        private static String normalizeSlashes(String uri) {
            if (uri.indexOf("//") < 0) {
                return uri;
            }
            StringBuilder sb = new StringBuilder(uri.length());
            boolean prevSlash = false;
            for (int i = 0; i < uri.length(); i++) {
                char c = uri.charAt(i);
                if (c == '/') {
                    if (!prevSlash) {
                        sb.append(c);
                        prevSlash = true;
                    }
                } else {
                    sb.append(c);
                    prevSlash = false;
                }
            }
            return sb.toString();
        }
    }
}
