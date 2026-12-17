package ru.k6lab.server.deploy;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import ru.k6lab.server.generator.Generator;
import ru.k6lab.server.generator.GeneratorRepository;

import java.time.Instant;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.NoSuchElementException;
import java.util.Set;
import java.util.function.Consumer;

/** Короткие транзакции для сохранения прогресса операций (вызываются из рабочих потоков). */
@Service
public class DeployStore {

    private final DeploymentRepository deployments;
    private final GeneratorRepository generators;

    public DeployStore(DeploymentRepository deployments, GeneratorRepository generators) {
        this.deployments = deployments;
        this.generators = generators;
    }

    @Transactional
    public Deployment create(Deployment d) {
        return deployments.save(d);
    }

    @Transactional(readOnly = true)
    public Deployment load(Long id) {
        return deployments.findById(id).orElseThrow();
    }

    @Transactional
    public void markRunning(Long id) {
        Deployment d = deployments.findById(id).orElseThrow();
        d.setStatus(Deployment.Status.RUNNING);
        d.setError(null);
        d.setHostKeyFingerprint(null);
        d.setHostKeyPublic(null);
        d.setHostKeyType(null);
        d.setHostKeyHost(null);
        d.setHostKeyPort(null);
        d.setFinishedAt(null);
    }

    @Transactional
    public void saveProgress(Long id, List<Deployment.StepInfo> steps, String log) {
        Deployment d = deployments.findById(id).orElseThrow();
        d.setSteps(List.copyOf(steps));
        d.setLog(log);
    }

    @Transactional
    public void finish(Long id, Deployment.Status status, String error, List<Deployment.StepInfo> steps, String log) {
        Deployment d = deployments.findById(id).orElseThrow();
        d.setStatus(status);
        d.setError(error);
        d.setSteps(List.copyOf(steps));
        d.setLog(log);
        d.setFinishedAt(Instant.now());
    }

    @Transactional
    public boolean claimHostKeyConfirm(Long id) {
        return deployments.claimHostKeyConfirm(id) > 0;
    }

    @Transactional
    public void waitHostKey(Long id, String host, int port, String type, String fingerprint, String publicKey,
                            List<Deployment.StepInfo> steps, String log) {
        Deployment d = deployments.findById(id).orElseThrow();
        d.setStatus(Deployment.Status.WAITING_HOST_KEY);
        d.setHostKeyHost(host);
        d.setHostKeyPort(port);
        d.setHostKeyType(type);
        d.setHostKeyFingerprint(fingerprint);
        d.setHostKeyPublic(publicKey);
        d.setSteps(List.copyOf(steps));
        d.setLog(log);
        d.setFinishedAt(Instant.now());
    }

    @Transactional
    public void updateGenerator(Long id, Consumer<Generator> change) {
        generators.findById(id).ifPresent(change);
    }

    @Transactional(readOnly = true)
    public boolean hasActive(Long generatorId) {
        return deployments.findFirstByGeneratorIdAndStatusIn(generatorId,
                List.of(Deployment.Status.PENDING, Deployment.Status.RUNNING, Deployment.Status.WAITING_HOST_KEY)).isPresent();
    }

    @Transactional(readOnly = true)
    public Generator loadGenerator(Long id) {
        return generators.findById(id).orElseThrow();
    }

    @Transactional
    public void deleteGenerator(Long id) {
        generators.findById(id).ifPresent(generators::delete);
    }

    @Transactional
    public int cancelWaitingHostKey(Long generatorId, String reason) {
        if (generatorId == null) {
            return 0;
        }
        List<Deployment> waiting = deployments.findByGeneratorIdAndStatus(generatorId, Deployment.Status.WAITING_HOST_KEY);
        if (waiting.isEmpty()) {
            return 0;
        }
        String err = (reason == null || reason.isBlank()) ? "Операция отменена" : reason;
        Instant now = Instant.now();
        for (Deployment d : waiting) {
            d.setStatus(Deployment.Status.FAILED);
            d.setError(err);
            d.setFinishedAt(now);
        }
        return waiting.size();
    }

    @Transactional
    public Deployment cancelWaitingDeployment(Long id, String reason) {
        String err = (reason == null || reason.isBlank()) ? "Подтверждение ключа хоста отменено" : reason;
        Instant now = Instant.now();
        if (deployments.claimHostKeyCancel(id, err, now) == 0) {
            if (!deployments.existsById(id)) {
                throw new NoSuchElementException("Операция не найдена");
            }
            throw new IllegalStateException("Операция не ждёт подтверждения ключа хоста");
        }
        Deployment d = deployments.findById(id).orElseThrow();
        String prevLog = d.getLog() == null ? "" : d.getLog();
        d.setLog(prevLog + (prevLog.isEmpty() || prevLog.endsWith("\n") ? "" : "\n") + "✖ " + err + "\n");
        if (d.getGeneratorId() != null) {
            generators.findById(d.getGeneratorId()).ifPresent(g -> {
                if (g.getStatus() == Generator.Status.INSTALLING) {
                    g.setStatus(Generator.Status.ERROR);
                } else if (g.getStatus() == Generator.Status.REMOVING) {
                    boolean wasInstalled = g.getSupervisor() != null || g.getLastHelloAt() != null;
                    g.setStatus(wasInstalled ? Generator.Status.OFFLINE : Generator.Status.ERROR);
                }
            });
        }
        return d;
    }

    /** При старте сервера операции, «зависшие» в RUNNING/PENDING/WAITING_HOST_KEY от прошлого процесса, помечаются как прерванные. */
    @Transactional
    public int failOrphans() {
        List<Deployment> orphans = deployments.findByStatusIn(List.of(
                Deployment.Status.RUNNING, Deployment.Status.PENDING, Deployment.Status.WAITING_HOST_KEY));
        Instant now = Instant.now();
        Set<Long> genIds = new LinkedHashSet<>();
        for (Deployment d : orphans) {
            d.setStatus(Deployment.Status.FAILED);
            d.setError("Операция прервана перезапуском сервера");
            d.setFinishedAt(now);
            if (d.getGeneratorId() != null) {
                genIds.add(d.getGeneratorId());
            }
        }
        for (Long gid : genIds) {
            generators.findById(gid).ifPresent(g -> {
                if (g.getStatus() == Generator.Status.INSTALLING || g.getStatus() == Generator.Status.REMOVING) {
                    g.setStatus(Generator.Status.ERROR);
                }
            });
        }
        return orphans.size();
    }
}
