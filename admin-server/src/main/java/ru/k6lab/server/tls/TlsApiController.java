package ru.k6lab.server.tls;

import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.ContentDisposition;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;

/**
 * REST API встроенного HTTPS и управления серверными TLS-сертификатами:
 * статус HTTPS/SAN, скачивание публичного корневого сертификата CA (k6-lab-root-ca.crt) и серверного сертификата,
 * а также перевыпуск сертификата с дополнительными DNS/IP SAN и горячей перезагрузкой SSL без рестарта сервера.
 */
@RestController
@RequestMapping("/api/v1/tls")
public class TlsApiController {

    private static final MediaType PEM_CA_MEDIA_TYPE = MediaType.parseMediaType("application/x-x509-ca-cert");
    private static final MediaType PEM_CERT_MEDIA_TYPE = MediaType.parseMediaType("application/x-pem-file");

    private final TlsCertificateService tls;

    public TlsApiController(TlsCertificateService tls) {
        this.tls = tls;
    }

    public record RegeneratePayload(
            List<String> extraSans,
            Boolean rotateRootCa,
            Boolean includeCurrentHost
    ) {
    }

    @GetMapping("/status")
    public Map<String, Object> status(HttpServletRequest req) {
        return tls.statusDto(effectiveHostHeader(req));
    }

    /**
     * Публичный корневой сертификат локального CA сервера (без закрытого ключа).
     * Доступен без логина, чтобы его можно было скачать одной командой curl или со страницы входа / MCP.
     */
    @GetMapping("/root-ca.crt")
    public ResponseEntity<byte[]> downloadRootCa() {
        byte[] bytes = tls.rootCaPem().getBytes(StandardCharsets.UTF_8);
        HttpHeaders headers = new HttpHeaders();
        headers.setContentType(PEM_CA_MEDIA_TYPE);
        headers.setContentDisposition(ContentDisposition.attachment()
                .filename(TlsCertificateService.ROOT_CA_CERT_FILE, StandardCharsets.UTF_8)
                .build());
        return ResponseEntity.ok().headers(headers).body(bytes);
    }

    @GetMapping("/server.crt")
    public ResponseEntity<byte[]> downloadServerCert() {
        byte[] bytes = tls.serverChainPem().getBytes(StandardCharsets.UTF_8);
        HttpHeaders headers = new HttpHeaders();
        headers.setContentType(PEM_CERT_MEDIA_TYPE);
        headers.setContentDisposition(ContentDisposition.attachment()
                .filename(TlsCertificateService.SERVER_CERT_FILE, StandardCharsets.UTF_8)
                .build());
        return ResponseEntity.ok().headers(headers).body(bytes);
    }

    @PostMapping("/regenerate")
    @PreAuthorize("hasRole('ADMIN')")
    public Map<String, Object> regenerate(@RequestBody(required = false) RegeneratePayload payload,
                                          HttpServletRequest req,
                                          Authentication auth) {
        List<String> extra = payload != null && payload.extraSans() != null ? payload.extraSans() : List.of();
        boolean rotateCa = payload != null && Boolean.TRUE.equals(payload.rotateRootCa());
        boolean includeHost = payload == null || payload.includeCurrentHost() == null || payload.includeCurrentHost();
        String reqHost = includeHost ? effectiveHostHeader(req) : null;
        String actor = auth != null ? auth.getName() : "admin";
        Map<String, Object> res = tls.regenerate(extra, rotateCa, reqHost, actor);
        res.put("ok", true);
        return res;
    }

    public static String effectiveHostHeader(HttpServletRequest req) {
        String forwarded = req.getHeader("X-Forwarded-Host");
        if (forwarded != null && !forwarded.isBlank()) {
            int comma = forwarded.indexOf(',');
            return (comma > 0 ? forwarded.substring(0, comma) : forwarded).strip();
        }
        String host = req.getHeader("Host");
        if (host != null && !host.isBlank()) {
            return host.strip();
        }
        return req.getServerName();
    }
}
