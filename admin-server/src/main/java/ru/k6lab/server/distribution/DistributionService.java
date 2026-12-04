package ru.k6lab.server.distribution;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.security.core.context.SecurityContextHolder;
import ru.k6lab.server.audit.AuditService;
import ru.k6lab.server.common.StorageService;
import ru.k6lab.server.distribution.DistributionArtifact.Arch;
import ru.k6lab.server.distribution.DistributionArtifact.Kind;

import java.io.IOException;
import java.io.InputStream;
import java.util.List;
import java.util.Map;
import java.util.Optional;

@Service
public class DistributionService {

    private final DistributionRepository repo;
    private final StorageService storage;
    private final AuditService audit;
    private final org.springframework.transaction.support.TransactionTemplate tx;

    public DistributionService(DistributionRepository repo, StorageService storage, AuditService audit,
                               org.springframework.transaction.PlatformTransactionManager txm) {
        this.repo = repo;
        this.storage = storage;
        this.audit = audit;
        this.tx = new org.springframework.transaction.support.TransactionTemplate(txm);
    }

    @Transactional(readOnly = true)
    public List<DistributionArtifact> list() {
        return repo.findAllByOrderByKindAscCreatedAtDesc();
    }

    @Transactional(readOnly = true)
    public List<DistributionArtifact> listDefaults() {
        return repo.findByIsDefaultTrue();
    }

    public DistributionArtifact upload(Kind kind, String label, String version, Arch arch, String filename,
                                       InputStream content, boolean makeDefault) throws IOException {
        String normLabel = label == null ? "" : label.trim();
        if (version == null || version.isBlank()) {
            throw new IllegalArgumentException("Укажите версию");
        }
        String trimmedVersion = version.trim();
        if (kind == Kind.XK6 && normLabel.isEmpty()) {
            throw new IllegalArgumentException("Для xk6-сборки укажите метку");
        }
        boolean jar = filename != null && filename.toLowerCase().endsWith(".jar");
        if (kind == Kind.AGENT && jar && arch != Arch.ANY) {
            throw new IllegalArgumentException("Агент (jar) не зависит от архитектуры - выберите «любая»");
        }
        if (kind == Kind.AGENT && !jar && arch == Arch.ANY) {
            throw new IllegalArgumentException("Агент-бинарь (Go) собран под конкретную архитектуру - укажите linux-amd64 или linux-arm64");
        }
        if ((kind == Kind.K6 || kind == Kind.XK6 || kind == Kind.JRE) && arch == Arch.ANY) {
            throw new IllegalArgumentException("Для " + kind.getTitle() + " нужно указать архитектуру");
        }
        if ((kind == Kind.K6 || kind == Kind.XK6) && filename != null
                && filename.toLowerCase().matches(".*\\.(tar\\.gz|tgz|zip|gz)$")) {
            throw new IllegalArgumentException("Нужен сам исполняемый файл k6, а не архив: распакуйте " + filename
                    + " и загрузите бинарь (на генераторе он кладётся как есть)");
        }
        String uploadedBy = SecurityContextHolder.getContext().getAuthentication() == null ? null
                : SecurityContextHolder.getContext().getAuthentication().getName();
        // Записываем файл на диск ДО открытия транзакции БД, чтобы многомегабайтная загрузка не удерживала соединение пула HikariCP
        StorageService.StoredFile stored = storage.store("artifacts", filename, content);
        try {
            return tx.execute(st -> {
                if (repo.findFirstByKindAndVersionAndArchAndLabel(kind, trimmedVersion, arch, normLabel).isPresent()) {
                    throw new IllegalArgumentException("Такая версия уже загружена");
                }
                DistributionArtifact a = new DistributionArtifact();
                a.setKind(kind);
                a.setLabel(normLabel);
                a.setVersion(trimmedVersion);
                a.setArch(arch);
                a.setFilename(filename);
                a.setStorageKey(stored.key());
                a.setSha256(stored.sha256());
                a.setSizeBytes(stored.size());
                a.setUploadedBy(uploadedBy);
                // первый артефакт этого семейства/архитектуры автоматически становится версией по умолчанию
                boolean isK6Family = kind == Kind.K6 || kind == Kind.XK6;
                boolean first = isK6Family
                        ? (repo.findByKindOrderByCreatedAtDesc(Kind.K6).stream().noneMatch(x -> x.getArch() == arch)
                                && repo.findByKindOrderByCreatedAtDesc(Kind.XK6).stream().noneMatch(x -> x.getArch() == arch))
                        : repo.findByKindOrderByCreatedAtDesc(kind).stream().noneMatch(x -> x.getArch() == arch);
                DistributionArtifact saved = repo.save(a);
                if (makeDefault || first) {
                    markDefault(saved);
                }
                audit.record("distribution.upload", "distribution", saved.getId(),
                        Map.of("kind", kind, "version", saved.getVersion(), "arch", arch, "sha256", saved.getSha256()));
                return saved;
            });
        } catch (RuntimeException e) {
            try {
                storage.delete(stored.key());
            } catch (IOException ignored) {
            }
            throw e;
        }
    }

    /**
     * Оставляет по одной версии агента на архитектуру: ту, что по умолчанию (иначе самую новую). Старые версии не нужны:
     * обновление генераторов всегда ставит актуальную.
     * @return сколько версий удалено
     */
    @Transactional
    public int pruneAgents() throws IOException {
        int removed = 0;
        for (Arch arch : Arch.values()) {
            List<DistributionArtifact> all = repo.findByKindOrderByCreatedAtDesc(Kind.AGENT).stream()
                    .filter(a -> a.getArch() == arch).toList();
            if (all.size() < 2) {
                continue;
            }
            DistributionArtifact keep = all.stream().filter(DistributionArtifact::isDefault).findFirst().orElse(all.get(0));
            keep.setDefault(true);
            for (DistributionArtifact a : all) {
                if (!a.getId().equals(keep.getId())) {
                    repo.delete(a);
                    repo.flush();
                    storage.delete(a.getStorageKey());
                    audit.record("distribution.prune", "distribution", a.getId(), Map.of("version", a.getVersion()));
                    removed++;
                }
            }
        }
        return removed;
    }

    @Transactional
    public void setDefault(Long id) {
        DistributionArtifact a = repo.findById(id).orElseThrow();
        markDefault(a);
        audit.record("distribution.default", "distribution", id, null);
    }

    private void markDefault(DistributionArtifact a) {
        List<Kind> family = (a.getKind() == Kind.K6 || a.getKind() == Kind.XK6)
                ? List.of(Kind.K6, Kind.XK6)
                : List.of(a.getKind());
        for (Kind k : family) {
            for (DistributionArtifact other : repo.findByKindOrderByCreatedAtDesc(k)) {
                if (other.getArch() == a.getArch() && other.isDefault() && !other.getId().equals(a.getId())) {
                    other.setDefault(false);
                }
            }
        }
        a.setDefault(true);
    }

    @Transactional
    public void delete(Long id) throws IOException {
        DistributionArtifact a = repo.findById(id).orElseThrow();
        repo.delete(a);
        repo.flush();
        storage.delete(a.getStorageKey());
        audit.record("distribution.delete", "distribution", id, Map.of("version", a.getVersion()));
    }

    @Transactional(readOnly = true)
    public Optional<DistributionArtifact> find(Long id) {
        return repo.findById(id);
    }

    /** Версия по умолчанию для вида и архитектуры (точное совпадение архитектуры приоритетнее ANY). */
    @Transactional(readOnly = true)
    public Optional<DistributionArtifact> defaultFor(Kind kind, Arch arch) {
        List<DistributionArtifact> exact = repo.findDefaultsExact(kind, arch);
        if (!exact.isEmpty()) {
            return Optional.of(exact.get(0));
        }
        return repo.findDefaults(kind, arch).stream().findFirst();
    }

    /**
     * Исполняемый бинарь k6 по умолчанию для архитектуры: в приоритете полная сборка {@link Kind#XK6} с флагом default
     * (включающая Kafka, SQL, MQTT, SSE, Faker), затем выбранный по умолчанию {@link Kind#K6}, затем любая доступная сборка под архитектуру.
     */
    @Transactional(readOnly = true)
    public Optional<DistributionArtifact> defaultK6For(Arch arch) {
        return defaultFor(Kind.XK6, arch)
                .or(() -> defaultFor(Kind.K6, arch))
                .or(() -> repo.findByKindOrderByCreatedAtDesc(Kind.XK6).stream()
                        .filter(x -> x.getArch() == arch).findFirst())
                .or(() -> repo.findByKindOrderByCreatedAtDesc(Kind.K6).stream()
                        .filter(x -> x.getArch() == arch).findFirst());
    }
}
