package ru.k6lab.server.run;

import org.springframework.core.io.AbstractResource;
import org.springframework.core.io.Resource;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import ru.k6lab.core.runstate.RunStatus;
import ru.k6lab.server.common.Hashes;
import ru.k6lab.server.common.StorageService;

import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.time.Instant;

/**
 * Раздача архива скрипта агенту по одноразовой ссылке (/agent/artifact/{runId}/{token}). Доступна только на порту
 * агентов. Токен привязан к паре run + генератор, действует, пока run готовится, и гасится после первой загрузки.
 */
@RestController
public class AgentArtifactController {

    private final RunGeneratorRepository runGenerators;
    private final RunRepository runs;
    private final RunArtifactService artifacts;
    private final StorageService storage;
    private final RunService runService;

    public AgentArtifactController(RunGeneratorRepository runGenerators, RunRepository runs, RunArtifactService artifacts,
                                   StorageService storage, RunService runService) {
        this.runGenerators = runGenerators;
        this.runs = runs;
        this.artifacts = artifacts;
        this.storage = storage;
        this.runService = runService;
    }

    @GetMapping("/agent/artifact/{runId}/{token}")
    public ResponseEntity<Resource> download(@PathVariable Long runId, @PathVariable String token) throws IOException {
        RunGenerator rg = runGenerators.findByRunIdAndArtifactTokenHash(runId, Hashes.sha256Hex(token)).orElse(null);
        Run run = rg == null ? null : runs.findById(runId).orElse(null);
        if (rg == null || run == null
                || run.getStatus() != RunStatus.PREPARING
                || run.getPlannedStartAt() != null
                || (rg.getStatus() != RunGenerator.Status.PREPARING && rg.getStatus() != RunGenerator.Status.RESERVED)) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN).build();
        }
        RunArtifactService.Artifact a = artifacts.forVersion(runService.versionOf(run));
        final Long rgId = rg.getId();
        final long expectedBytes = a.size();
        Resource lazyResource = new AbstractResource() {
            @Override
            public String getDescription() {
                return "run-artifact-" + runId + "-" + rgId;
            }

            @Override
            public long contentLength() {
                return expectedBytes;
            }

            @Override
            public InputStream getInputStream() throws IOException {
                InputStream raw = storage.open(a.storageKey());
                return new FilterInputStream(raw) {
                    private long sent = 0;
                    private boolean marked = false;

                    @Override
                    public int read() throws IOException {
                        int b = super.read();
                        if (b >= 0) {
                            sent++;
                        } else {
                            markIfComplete();
                        }
                        return b;
                    }

                    @Override
                    public int read(byte[] b, int off, int len) throws IOException {
                        int n = super.read(b, off, len);
                        if (n > 0) {
                            sent += n;
                        } else if (n < 0) {
                            markIfComplete();
                        }
                        return n;
                    }

                    @Override
                    public void close() throws IOException {
                        try {
                            markIfComplete();
                        } finally {
                            super.close();
                        }
                    }

                    private void markIfComplete() {
                        if (!marked && sent >= expectedBytes) {
                            marked = true;
                            try {
                                runService.touchArtifactConsumed(rgId, Instant.now());
                            } catch (RuntimeException ignored) {
                            }
                        }
                    }
                };
            }
        };
        return ResponseEntity.ok()
                .contentType(MediaType.APPLICATION_OCTET_STREAM)
                .contentLength(a.size())
                .header(HttpHeaders.CACHE_CONTROL, "no-store")
                .body(lazyResource);
    }
}
