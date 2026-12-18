package ru.k6lab.server;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.test.context.support.WithMockUser;
import org.springframework.test.web.servlet.MockMvc;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.redirectedUrl;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.redirectedUrlPattern;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class WebSecurityIT extends AbstractIT {

    @Autowired
    MockMvc mvc;
    @Autowired
    JdbcTemplate jdbc;

    @Test
    void flywayMigratedAndAdminBootstrapped() {
        Integer tables = jdbc.queryForObject("select count(*) from information_schema.tables where table_name in "
                + "('app_user','generator','ssh_credential','known_host','distribution_artifact','deployment','generator_metrics')",
                Integer.class);
        assertThat(tables).isEqualTo(7);
        String hash = jdbc.queryForObject("select password_hash from app_user where username = 'admin'", String.class);
        assertThat(hash).startsWith("$2").isNotEqualTo(ADMIN_PASSWORD); // BCrypt, а не открытый пароль
    }

    @Test
    void anonymousIsRedirectedToLogin() throws Exception {
        mvc.perform(get("/generators")).andExpect(status().is3xxRedirection())
                .andExpect(redirectedUrlPattern("**/login"));
        mvc.perform(get("/login")).andExpect(status().isOk()).andExpect(content().string(org.hamcrest.Matchers.containsString("Войти")));
        mvc.perform(get("/actuator/health")).andExpect(status().isOk());
    }

    @Test
    void formLoginWorksAndWrongPasswordFails() throws Exception {
        mvc.perform(post("/login").param("username", "admin").param("password", ADMIN_PASSWORD).with(csrf()))
                .andExpect(status().is3xxRedirection()).andExpect(redirectedUrl("/"));
        mvc.perform(post("/login").param("username", "admin").param("password", "wrong").with(csrf()))
                .andExpect(status().is3xxRedirection()).andExpect(redirectedUrl("/login?error"));
    }

    @Test
    void csrfIsEnforced() throws Exception {
        mvc.perform(post("/login").param("username", "admin").param("password", ADMIN_PASSWORD))
                .andExpect(status().isForbidden());
    }

    @Test
    @WithMockUser(roles = "USER")
    void userCannotReachAdminSections() throws Exception {
        for (String path : new String[]{"/distributions", "/ssh-credentials", "/users", "/generators/new"}) {
            mvc.perform(get(path)).andExpect(status().isForbidden());
        }
        mvc.perform(post("/generators/update-all").with(csrf())).andExpect(status().isForbidden());
        mvc.perform(post("/generators/1/restart").with(csrf())).andExpect(status().isForbidden());
        // но просматривать генераторы и операции можно
        mvc.perform(get("/generators")).andExpect(status().isOk());
        mvc.perform(get("/deployments")).andExpect(status().isOk());
        mvc.perform(get("/")).andExpect(status().isOk());
    }

    @Test
    @WithMockUser(roles = "ADMIN")
    void adminPagesRender() throws Exception {
        for (String path : new String[]{"/", "/generators", "/generators/table", "/generators/new", "/generators/bulk",
                "/deployments", "/distributions", "/ssh-credentials", "/ssh-credentials/new", "/users", "/tuning", "/tuning/table"}) {
            mvc.perform(get(path)).andExpect(status().isOk());
        }
    }

    @Test
    @WithMockUser(roles = "VIEWER")
    void tuningIsForbiddenForNonAdmins() throws Exception {
        mvc.perform(get("/tuning")).andExpect(status().isForbidden());
        mvc.perform(post("/tuning/apply").with(csrf()).param("generatorIds", "1")).andExpect(status().isForbidden());
    }

    @Test
    @WithMockUser(roles = "ADMIN")
    void sshSecretsAreStoredEncryptedAndNeverRendered() throws Exception {
        mvc.perform(post("/ssh-credentials").with(csrf())
                        .param("name", "it-cred").param("username", "deploy").param("authType", "PASSWORD")
                        .param("secret", "TopSecretPassw0rd").param("sudoPassword", "SudoSecret123"))
                .andExpect(status().is3xxRedirection());
        byte[] enc = jdbc.queryForObject("select secret_enc from ssh_credential where name = 'it-cred'", byte[].class);
        assertThat(new String(enc, java.nio.charset.StandardCharsets.ISO_8859_1)).doesNotContain("TopSecret");
        Long id = jdbc.queryForObject("select id from ssh_credential where name = 'it-cred'", Long.class);

        String list = mvc.perform(get("/ssh-credentials")).andReturn().getResponse().getContentAsString();
        String edit = mvc.perform(get("/ssh-credentials/" + id + "/edit")).andReturn().getResponse().getContentAsString();
        assertThat(list).doesNotContain("TopSecretPassw0rd").doesNotContain("SudoSecret123");
        assertThat(edit).doesNotContain("TopSecretPassw0rd").doesNotContain("SudoSecret123").contains("не показывается");

        // пустой секрет при редактировании не затирает сохранённый
        mvc.perform(post("/ssh-credentials").with(csrf()).param("id", String.valueOf(id))
                        .param("name", "it-cred").param("username", "deploy2").param("authType", "PASSWORD").param("secret", ""))
                .andExpect(status().is3xxRedirection());
        assertThat(jdbc.queryForObject("select secret_enc from ssh_credential where id = ?", byte[].class, id)).isEqualTo(enc);
        assertThat(jdbc.queryForObject("select username from ssh_credential where id = ?", String.class, id)).isEqualTo("deploy2");
    }

    @Test
    void spaJsonLoginDistinguishesCsrfMismatchFromRoleAccessDeniedAndSharesXsrfCookieAcrossHttpAndHttps() throws Exception {
        // 1. Реальный HTTPS-коннектор Tomcat (:HTTPS_PORT) выставляет XSRF-TOKEN без флага Secure,
        // чтобы параллельные вкладки :8080 и :8443 одного стенда видели единый cookie и не перетирали друг друга.
        // (Проверяем через реальный HttpClient, т.к. MockMvc .with(csrf()) подменяет репозиторий на TestCsrfTokenRepository.)
        javax.net.ssl.SSLContext ssl = javax.net.ssl.SSLContext.getInstance("TLS");
        ssl.init(null, new javax.net.ssl.TrustManager[]{new javax.net.ssl.X509TrustManager() {
            @Override public void checkClientTrusted(java.security.cert.X509Certificate[] c, String a) {}
            @Override public void checkServerTrusted(java.security.cert.X509Certificate[] c, String a) {}
            @Override public java.security.cert.X509Certificate[] getAcceptedIssuers() { return new java.security.cert.X509Certificate[0]; }
        }}, new java.security.SecureRandom());
        var client = java.net.http.HttpClient.newBuilder().sslContext(ssl).build();

        var csrfHttpRes = client.send(
                java.net.http.HttpRequest.newBuilder(java.net.URI.create("https://127.0.0.1:" + HTTPS_PORT + "/api/v1/auth/csrf"))
                        .header("Accept", "application/json")
                        .GET().build(),
                java.net.http.HttpResponse.BodyHandlers.ofString());
        assertThat(csrfHttpRes.statusCode()).isEqualTo(200);
        var setCookies = csrfHttpRes.headers().allValues("set-cookie");
        assertThat(setCookies).anySatisfy(sc ->
                assertThat(sc).contains("XSRF-TOKEN=").doesNotContainIgnoringCase("; Secure"));

        // 2. JSON POST /api/v1/auth/login без актуального X-CSRF-TOKEN возвращает 403 с флагом csrf=true и кодом CSRF_INVALID
        // (чтобы SPA автоматически обновила токен и повторила вход, а не показывала ложное «Недостаточно прав»)
        var loginNoCsrfRes = client.send(
                java.net.http.HttpRequest.newBuilder(java.net.URI.create("https://127.0.0.1:" + HTTPS_PORT + "/api/v1/auth/login"))
                        .header("Accept", "application/json")
                        .header("Content-Type", "application/json")
                        .POST(java.net.http.HttpRequest.BodyPublishers.ofString(
                                "{\"username\":\"admin\",\"password\":\"" + ADMIN_PASSWORD + "\"}"))
                        .build(),
                java.net.http.HttpResponse.BodyHandlers.ofString());
        assertThat(loginNoCsrfRes.statusCode()).isEqualTo(403);
        assertThat(loginNoCsrfRes.body()).contains("\"csrf\":true").contains("\"CSRF_INVALID\"").doesNotContain("Недостаточно прав");

        // 3. Реальный отказ по роли (VIEWER вызывает ADMIN-эндпоинт с валидным CSRF) по-прежнему возвращает csrf=false и «Недостаточно прав»
        String roleDeniedBody = mvc.perform(post("/api/v1/users")
                        .with(org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.user("v").roles("VIEWER"))
                        .with(csrf())
                        .accept("application/json")
                        .contentType("application/json")
                        .content("{\"username\":\"x\",\"password\":\"Secret#12345\",\"role\":\"USER\"}"))
                .andExpect(status().isForbidden())
                .andReturn().getResponse().getContentAsString();
        assertThat(roleDeniedBody).contains("\"csrf\":false").contains("Недостаточно прав");
    }
}
