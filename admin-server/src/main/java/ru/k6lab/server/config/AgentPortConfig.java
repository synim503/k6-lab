package ru.k6lab.server.config;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.apache.catalina.connector.Connector;
import org.apache.coyote.http11.AbstractHttp11Protocol;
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
 * Дополнительные коннекторы встроенного Tomcat:
 * 1) Отдельный порт для агентов (по умолчанию 47331) — доступны только пути /agent/**;
 * 2) Встроенный HTTPS-коннектор (по умолчанию 8443) с автоматически генерируемым на самом сервере
 *    локальным Root CA и серверным SAN-сертификатом (веб-интерфейс, REST API и /mcp).
 */
@Configuration
public class AgentPortConfig {

    private static final Logger log = LoggerFactory.getLogger(AgentPortConfig.class);

    @Bean
    WebServerFactoryCustomizer<TomcatServletWebServerFactory> additionalConnectorsCustomizer(AppProperties props,
                                                                                             TlsCertificateService tls) {
        return factory -> {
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

                    AbstractHttp11Protocol<?> protocol = (AbstractHttp11Protocol<?>) httpsConnector.getProtocolHandler();
                    protocol.setSSLEnabled(true);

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

    static class PortSeparationFilter extends OncePerRequestFilter {

        private final AppProperties props;

        PortSeparationFilter(AppProperties props) {
            this.props = props;
        }

        @Override
        protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
                throws ServletException, IOException {
            boolean agentPort = request.getLocalPort() == props.getAgentPort();
            boolean agentPath = request.getRequestURI().startsWith("/agent/");
            if (agentPort != agentPath) {
                // не sendError: error-dispatch на /error ушёл бы в цепочку безопасности и дал редирект на /login
                response.setStatus(HttpServletResponse.SC_NOT_FOUND);
                return;
            }
            chain.doFilter(request, response);
        }
    }
}
