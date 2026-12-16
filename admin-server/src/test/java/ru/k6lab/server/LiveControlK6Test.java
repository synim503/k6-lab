package ru.k6lab.server;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import ru.k6lab.core.k6config.LiveControlPlan;

import java.io.BufferedReader;
import java.net.ServerSocket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * Живое управление интенсивностью на реальном k6: обёртка и конфиг, которые генерирует админка, + смена числа VU через
 * REST API k6 (так делает агент по команде SCALE_VUS). Проверяется, что интенсивность меняется пропорционально уровню,
 * доли операций сохраняются, метрики размечены тегом scenario=<операция>, а open()/setup() скрипта работают.
 */
class LiveControlK6Test {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    @Test
    void levelChangeScalesThroughputAndKeepsOperationShares(@TempDir Path dir) throws Exception {
        Path k6 = findK6();
        Assumptions.assumeTrue(k6 != null, "k6 не найден в PATH");

        Files.writeString(dir.resolve("data.txt"), "DATA_OK", StandardCharsets.UTF_8);
        Files.writeString(dir.resolve("main.js"), String.join("\n",
                "import { sleep } from 'k6';",
                "const D = open('./data.txt');",
                "export function setup() { return { tok: 'SETUP_OK' }; }",
                "export function search(data) { if (data.tok !== 'SETUP_OK' || D !== 'DATA_OK') throw new Error('bad init'); sleep(0.02); }",
                "export function getDoc(data) { sleep(0.02); }",
                "export default function () {}",
                ""), StandardCharsets.UTF_8);
        Files.createDirectories(dir.resolve("__admin"));
        Files.writeString(dir.resolve(LiveControlPlan.ENTRYPOINT), LiveControlPlan.entrypointSource("main.js"), StandardCharsets.UTF_8);

        // 3 + 1 оп/с на 100%: pacing = max(1 с, 20 VU / 4 оп/с = 5 с) => 100% = 20 VU
        LiveControlPlan plan = LiveControlPlan.of(List.of(
                new LiveControlPlan.Op("search", "search", 3, 0.1),
                new LiveControlPlan.Op("getDoc", "getDoc", 1, 0.1)), 200, 40, 1);
        assertThat(plan.pacingMs()).isEqualTo(5_000);
        Files.writeString(dir.resolve("cfg.json"), MAPPER.writeValueAsString(plan.config(25)), StandardCharsets.UTF_8);

        int port;
        try (ServerSocket s = new ServerSocket(0)) {
            port = s.getLocalPort();
        }
        Path out = dir.resolve("out.json");
        ProcessBuilder pb = new ProcessBuilder(k6.toString(), "run", "--quiet", "--no-color", "--address=127.0.0.1:" + port,
                "--config", "cfg.json", "--out", "json=" + out, LiveControlPlan.ENTRYPOINT)
                .directory(dir.toFile()).redirectErrorStream(true);
        pb.environment().put("K6_NO_USAGE_REPORT", "true");
        Process p = pb.start();
        StringBuilder log = new StringBuilder();
        Thread reader = new Thread(() -> {
            try (BufferedReader r = p.inputReader(StandardCharsets.UTF_8)) {
                String line;
                while ((line = r.readLine()) != null) {
                    log.append(line).append('\n');
                }
            } catch (Exception ignored) {
            }
        });
        reader.start();

        HttpClient http = HttpClient.newHttpClient();
        Instant started = Instant.now();
        // 25% = 5 VU (1 оп/с) первые 15 с, затем 150% = 30 VU (6 оп/с)
        Thread.sleep(15_000);
        int vus = plan.vusFor(150);
        HttpResponse<String> patch = http.send(HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/v1/status"))
                .method("PATCH", HttpRequest.BodyPublishers.ofString(
                        "{\"data\":{\"type\":\"status\",\"id\":\"default\",\"attributes\":{\"vus\":" + vus + "}}}"))
                .header("Content-Type", "application/json").build(), HttpResponse.BodyHandlers.ofString());
        assertThat(patch.statusCode()).as(patch.body()).isEqualTo(200);
        Instant scaledAt = Instant.now();

        assertThat(p.waitFor(90, TimeUnit.SECONDS)).isTrue();
        reader.join(5_000);
        assertThat(log.toString()).doesNotContain("bad init").doesNotContain("level=error");

        Map<String, Integer> byOp = new HashMap<>();
        List<Double> lowWindow = new ArrayList<>();
        List<Double> highWindow = new ArrayList<>();
        for (String line : Files.readAllLines(out, StandardCharsets.UTF_8)) {
            if (!line.contains("\"metric\":\"iterations\"") || !line.contains("\"type\":\"Point\"")) {
                continue;
            }
            JsonNode n = MAPPER.readTree(line).path("data");
            String sc = n.path("tags").path("scenario").asText();
            Instant t = OffsetDateTime.parse(n.path("time").asText()).toInstant();
            if (sc.equals(LiveControlPlan.SCENARIO)) {
                continue; // служебная первая итерация VU (случайная задержка входа)
            }
            byOp.merge(sc, 1, Integer::sum);
            double sec = (t.toEpochMilli() - started.toEpochMilli()) / 1000.0;
            double afterScale = (t.toEpochMilli() - scaledAt.toEpochMilli()) / 1000.0;
            if (sec >= 5 && sec < 15) {
                lowWindow.add(sec);
            } else if (afterScale >= 8 && afterScale < 22) {
                highWindow.add(afterScale);
            }
        }
        assertThat(byOp.keySet()).containsExactlyInAnyOrder("search", "getDoc");
        double share = byOp.get("search") / (double) (byOp.get("search") + byOp.get("getDoc"));
        assertThat(share).as("доля search ~ 3/4: %s", byOp).isBetween(0.65, 0.85);
        double lowRate = lowWindow.size() / 10.0;
        double highRate = highWindow.size() / 14.0;
        assertThat(lowRate).as("25%% = 1 оп/с, факт %.2f", lowRate).isBetween(0.6, 1.4);
        assertThat(highRate).as("150%% = 6 оп/с, факт %.2f", highRate).isBetween(4.8, 7.2);
    }

    private static Path findK6() {
        String path = System.getenv("PATH");
        if (path == null) {
            return null;
        }
        boolean win = System.getProperty("os.name", "").toLowerCase().contains("win");
        for (String dir : path.split(java.io.File.pathSeparator)) {
            if (dir.isBlank()) {
                continue;
            }
            Path c = Path.of(dir.trim(), win ? "k6.exe" : "k6");
            if (Files.isRegularFile(c) && Files.isExecutable(c)) {
                return c;
            }
        }
        return null;
    }
}
