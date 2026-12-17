package ru.k6lab.server.script;

import org.apache.commons.compress.archivers.tar.TarArchiveEntry;
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream;
import org.apache.commons.compress.compressors.gzip.GzipCompressorInputStream;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.stereotype.Service;
import ru.k6lab.core.script.ScriptAnalyzer;
import ru.k6lab.core.script.ScriptOptionsStripper;
import ru.k6lab.core.util.ZipUtil;
import ru.k6lab.server.audit.AuditService;
import ru.k6lab.server.common.Hashes;
import ru.k6lab.server.common.StorageService;
import ru.k6lab.server.git.GitClient;
import ru.k6lab.server.git.GitRepo;
import ru.k6lab.server.git.GitRepoService;
import ru.k6lab.server.script.ScriptVersion.FileEntry;
import ru.k6lab.server.script.ScriptVersion.OpEntry;
import ru.k6lab.server.script.ScriptVersion.Source;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

/**
 * Скрипты и версии: загрузка (js/zip/tar.gz), редактор, откат, импорт из Git. Каждая версия проходит валидацию:
 * k6 inspect (опции), блокирующая проверка опций, извлечение операций, определение admin.js, предупреждения.
 */
@Service
public class ScriptService {

    private static final Logger log = LoggerFactory.getLogger(ScriptService.class);
    private static final long MAX_UPLOAD = 512L * 1024 * 1024;
    private static final java.util.concurrent.Semaphore UPLOAD_SEMAPHORE = new java.util.concurrent.Semaphore(4);
    private static final List<String> DEFAULT_ENTRYPOINTS = List.of("main.js", "script.js", "index.js", "test.js");
    private static final Set<String> SCRIPT_EXT = Set.of("js", "mjs", "cjs", "ts");

    private final ScriptRepository scripts;
    private final ScriptVersionRepository versions;
    private final StorageService storage;
    private final K6Tool k6;
    private final AdminHelper helper;
    private final AuditService audit;
    private final GitClient git;
    private final GitRepoService gitRepos;
    private final org.springframework.jdbc.core.JdbcTemplate jdbc;
    private final org.springframework.transaction.support.TransactionTemplate tx;

    public ScriptService(ScriptRepository scripts, ScriptVersionRepository versions, StorageService storage, K6Tool k6,
                         AdminHelper helper, AuditService audit, GitClient git, GitRepoService gitRepos,
                         org.springframework.jdbc.core.JdbcTemplate jdbc,
                         org.springframework.transaction.PlatformTransactionManager txm) {
        this.scripts = scripts;
        this.versions = versions;
        this.storage = storage;
        this.k6 = k6;
        this.helper = helper;
        this.audit = audit;
        this.git = git;
        this.gitRepos = gitRepos;
        this.jdbc = jdbc;
        this.tx = new org.springframework.transaction.support.TransactionTemplate(txm);
    }

    // ------------------------------------------------------------------ запросы

    public List<Script> list() {
        return scripts.findAllByOrderByNameAsc();
    }

    public Script get(Long id) {
        return scripts.findById(id).orElseThrow(() -> new IllegalArgumentException("Скрипт не найден"));
    }

    public List<ScriptVersion> versionsOf(Long scriptId) {
        return versions.findByScriptIdOrderByNumberDesc(scriptId);
    }

    /** Переменные окружения скрипта (то, что подставляется в запуск): сохранение из режима отладки переносит их в нагрузку. */
    @org.springframework.transaction.annotation.Transactional
    public void updateEnv(Long scriptId, java.util.Map<String, String> env) {
        Script script = get(scriptId);
        script.setEnv(env == null ? new java.util.LinkedHashMap<>() : new java.util.LinkedHashMap<>(env));
        scripts.save(script);
        audit.record("script.env", "script", scriptId, java.util.Map.of("vars", script.getEnv().size()));
    }

    /** Запоминает число генераторов последнего запуска как значение по умолчанию для формы запуска. */
    @org.springframework.transaction.annotation.Transactional
    public void rememberGeneratorCount(Long scriptId, int count) {
        Script script = get(scriptId);
        if (script.getGeneratorCount() != count && count >= 1 && count <= 200) {
            script.setGeneratorCount(count);
            scripts.save(script);
        }
    }

    /** Восстанавливает описание и базовые метаданные скрипта (число генераторов, прогрев) из резервной копии Git. */
    @org.springframework.transaction.annotation.Transactional
    public void updateRestoredMetadata(Long scriptId, String description, Integer generatorCount, Integer warmupSec) {
        Script script = get(scriptId);
        boolean changed = false;
        if (description != null) {
            String cleanDesc = blankToNull(description);
            if (!java.util.Objects.equals(script.getDescription(), cleanDesc)) {
                script.setDescription(cleanDesc);
                changed = true;
            }
        }
        if (generatorCount != null && generatorCount >= 1 && generatorCount <= 200
                && script.getGeneratorCount() != generatorCount) {
            script.setGeneratorCount(generatorCount);
            changed = true;
        }
        if (warmupSec != null && warmupSec >= 0 && warmupSec <= 86_400
                && script.getWarmupSec() != warmupSec) {
            script.setWarmupSec(warmupSec);
            changed = true;
        }
        if (changed) {
            script.setUpdatedAt(java.time.Instant.now());
            scripts.save(script);
        }
    }

    public ScriptVersion version(Long scriptId, Long versionId) {
        ScriptVersion v = versions.findById(versionId).orElseThrow(() -> new IllegalArgumentException("Версия не найдена"));
        if (!v.getScriptId().equals(scriptId)) {
            throw new IllegalArgumentException("Версия не принадлежит скрипту");
        }
        return v;
    }

    public ScriptVersion version(Long versionId) {
        return versions.findById(versionId).orElseThrow(() -> new IllegalArgumentException("Версия не найдена"));
    }

    public Optional<ScriptVersion> latest(Long scriptId) {
        return versions.findFirstByScriptIdOrderByNumberDesc(scriptId);
    }

    /** Последние версии для набора скриптов одним SQL-запросом (без N+1). */
    public Map<Long, ScriptVersion> latestByScriptIds(java.util.Collection<Long> scriptIds) {
        if (scriptIds == null || scriptIds.isEmpty()) {
            return Map.of();
        }
        Map<Long, ScriptVersion> out = new java.util.HashMap<>();
        for (ScriptVersion v : versions.findLatestByScriptIds(scriptIds)) {
            out.put(v.getScriptId(), v);
        }
        return out;
    }

    /** Файл версии на месте в хранилище (после переустановки без переноса data/storage его может не быть). */
    public boolean hasFiles(ScriptVersion v) {
        return storage.exists(v.getStorageKey());
    }

    public byte[] zipBytes(ScriptVersion v) throws IOException {
        try (InputStream in = storage.open(v.getStorageKey())) {
            return in.readAllBytes();
        }
    }

    /** Потоковое открытие ZIP-архива версии напрямую из хранилища без материализации всего byte[] в Heap. */
    public InputStream openZipStream(ScriptVersion v) throws IOException {
        return storage.open(v.getStorageKey());
    }

    /** Потоковое чтение одного файла из архива версии без выгрузки всего ZIP в Heap. */
    public byte[] readVersionFile(ScriptVersion v, String path) throws IOException {
        try (InputStream in = storage.open(v.getStorageKey())) {
            return ZipUtil.read(in, path);
        }
    }

    // ------------------------------------------------------------------ создание версий

    public ScriptVersion createFromUpload(String name, String description, String filename, InputStream content,
                                          String entrypoint, String comment) throws IOException {
        Script s = tx.execute(st -> {
            requireName(name);
            if (scripts.existsByNameIgnoreCase(name.trim())) {
                throw new IllegalArgumentException("Скрипт с таким именем уже есть");
            }
            Script n = new Script();
            n.setName(name.trim());
            n.setDescription(blankToNull(description));
            Script saved = scripts.save(n);
            audit.record("script.create", "script", saved.getId(), Map.of("name", saved.getName()));
            return saved;
        });
        try {
            return addVersionFromUpload(s.getId(), filename, content, entrypoint, comment);
        } catch (IOException | RuntimeException e) {
            // скрипт без единой версии бесполезен - откатываем создание
            tx.executeWithoutResult(st -> scripts.deleteById(s.getId()));
            throw e;
        }
    }

    public ScriptVersion createFromFiles(String name, String description, Map<String, byte[]> rawFiles,
                                         String entrypoint, String comment) throws IOException {
        Script s = tx.execute(st -> {
            requireName(name);
            if (scripts.existsByNameIgnoreCase(name.trim())) {
                throw new IllegalArgumentException("Скрипт с таким именем уже есть");
            }
            Script n = new Script();
            n.setName(name.trim());
            n.setDescription(blankToNull(description));
            Script saved = scripts.save(n);
            audit.record("script.create", "script", saved.getId(), Map.of("name", saved.getName()));
            return saved;
        });
        try {
            return addVersionFromFiles(s.getId(), rawFiles, entrypoint, comment);
        } catch (IOException | RuntimeException e) {
            tx.executeWithoutResult(st -> scripts.deleteById(s.getId()));
            throw e;
        }
    }

    public ScriptVersion addVersionFromFiles(Long scriptId, Map<String, byte[]> rawFiles, String entrypoint,
                                             String comment) throws IOException {
        Script s = get(scriptId);
        Map<String, byte[]> clean = sanitizeFileMap(rawFiles);
        String entry = chooseEntrypoint(clean, entrypoint, null);
        return finalizeVersion(s, clean, entry, Source.UPLOAD, comment, null, null, null, null, null, new ArrayList<>());
    }

    public ScriptVersion addVersionFromUpload(Long scriptId, String filename, InputStream content, String entrypoint,
                                              String comment) throws IOException {
        Script s = get(scriptId);
        boolean acquired = false;
        try {
            acquired = UPLOAD_SEMAPHORE.tryAcquire(60, java.util.concurrent.TimeUnit.SECONDS);
            if (!acquired) {
                throw new IllegalStateException("Сервер занят обработкой других загружаемых архивов скриптов, повторите через несколько секунд");
            }
            byte[] data = readLimited(content);
            List<String> notes = new ArrayList<>();
            NormalizedUpload norm = normalizeUploadWithPrefix(filename, data, notes);
            String effectiveEntry = entrypoint;
            if (effectiveEntry != null && !effectiveEntry.isBlank() && norm.strippedPrefix() != null) {
                String safeReq = ZipUtil.safePath(effectiveEntry.trim());
                if (safeReq != null && !norm.files().containsKey(safeReq) && safeReq.startsWith(norm.strippedPrefix())) {
                    effectiveEntry = safeReq.substring(norm.strippedPrefix().length());
                }
            }
            String entry = chooseEntrypoint(norm.files(), effectiveEntry, filename);
            return finalizeVersion(s, norm.files(), entry, Source.UPLOAD, comment, null, null, null, null, null, notes);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IOException("Загрузка архива скрипта прервана", e);
        } finally {
            if (acquired) {
                UPLOAD_SEMAPHORE.release();
            }
        }
    }

    /** Сохранение из редактора = новая версия. */
    public ScriptVersion saveEdit(Long scriptId, Long baseVersionId, String file, String newContent, String comment) throws IOException {
        Script s = get(scriptId);
        ScriptVersion base = version(scriptId, baseVersionId);
        String path = ZipUtil.safePath(file);
        if (path == null) {
            throw new IllegalArgumentException("Недопустимый путь файла");
        }
        Map<String, byte[]> files = ZipUtil.readAll(new ByteArrayInputStream(zipBytes(base)));
        if (!files.containsKey(path)) {
            throw new IllegalArgumentException("Файла " + path + " нет в версии");
        }
        files.put(path, newContent.getBytes(StandardCharsets.UTF_8));
        return finalizeVersion(s, files, base.getEntrypoint(), Source.EDITOR,
                blankToNull(comment) != null ? comment : "правка " + path, base.getId(),
                base.getGitRepoId(), base.getGitRef(), base.getGitBranch(), base.getCommitHash(), new ArrayList<>());
    }

    /**
     * Автосохранение из редактора:
     * - если содержимое файла не изменилось — возвращает текущую версию без записи;
     * - при allowInPlace=true и если текущая версия создана редактором, является последней и ещё не использована
     *   ни в одном запуске/сценарии — обновляет её на месте (не плодя десятки версий на каждое нажатие клавиш);
     * - иначе создаёт новую версию, сохраняя прежнюю неизменной.
     */
    public ScriptVersion autosaveEdit(Long scriptId, Long baseVersionId, String file, String newContent,
                                      boolean allowInPlace) throws IOException {
        Script s = get(scriptId);
        ScriptVersion base = version(scriptId, baseVersionId);
        String path = ZipUtil.safePath(file);
        if (path == null) {
            throw new IllegalArgumentException("Недопустимый путь файла");
        }
        Map<String, byte[]> files = ZipUtil.readAll(new ByteArrayInputStream(zipBytes(base)));
        if (!files.containsKey(path)) {
            throw new IllegalArgumentException("Файла " + path + " нет в версии");
        }
        byte[] updated = (newContent == null ? "" : newContent).getBytes(StandardCharsets.UTF_8);
        if (java.util.Arrays.equals(files.get(path), updated)) {
            return base;
        }
        files.put(path, updated);
        if (!allowInPlace) {
            return finalizeVersion(s, files, base.getEntrypoint(), Source.EDITOR,
                    "правка " + path, base.getId(),
                    base.getGitRepoId(), base.getGitRef(), base.getGitBranch(), base.getCommitHash(), new ArrayList<>());
        }
        PreparedVersion prep = prepareVersion(files, base.getEntrypoint(), new ArrayList<>(), previousManualOps(scriptId, base.getId()));
        var stored = storage.store("scripts", s.getName() + ".zip", new ByteArrayInputStream(prep.zip()));
        final String[] oldKeyToDelete = new String[1];
        try {
            ScriptVersion result = tx.execute(st -> {
                ScriptVersion cur = versions.findById(baseVersionId)
                        .filter(x -> scriptId.equals(x.getScriptId()))
                        .orElse(null);
                if (cur != null && canUpdateInPlace(scriptId, cur)) {
                    oldKeyToDelete[0] = cur.getStorageKey();
                    applyPrepared(cur, prep, stored.key());
                    return versions.saveAndFlush(cur);
                }
                return null;
            });
            if (result != null) {
                if (oldKeyToDelete[0] != null && !oldKeyToDelete[0].equals(stored.key())) {
                    try {
                        storage.delete(oldKeyToDelete[0]);
                    } catch (IOException cleanupEx) {
                        log.warn("Не удалось удалить старый архив {}: {}", oldKeyToDelete[0], cleanupEx.toString());
                    }
                }
                return result;
            }
            // Версия уже использована в запуске или не последняя — создаём новую версию из уже подготовленного архива
            return persistNewVersion(s, prep, stored.key(), Source.EDITOR, "правка " + path, base.getId(),
                    base.getGitRepoId(), base.getGitRef(), base.getGitBranch(), base.getCommitHash());
        } catch (RuntimeException e) {
            try {
                storage.delete(stored.key());
            } catch (IOException cleanupEx) {
                log.warn("Не удалось удалить осиротевший архив {}: {}", stored.key(), cleanupEx.toString());
            }
            throw e;
        }
    }

    private boolean canUpdateInPlace(Long scriptId, ScriptVersion v) {
        if (v.getSource() != Source.EDITOR) {
            return false;
        }
        if (v.getNumber() != versions.maxNumber(scriptId)) {
            return false;
        }
        Integer runsCnt = jdbc.queryForObject("select count(*) from run where script_version_id = ?",
                Integer.class, v.getId());
        return runsCnt == null || runsCnt == 0;
    }

    /** Откат = новая версия из содержимого старой. */
    public ScriptVersion rollback(Long scriptId, Long versionId) throws IOException {
        Script s = get(scriptId);
        ScriptVersion old = version(scriptId, versionId);
        Map<String, byte[]> files = ZipUtil.readAll(new ByteArrayInputStream(zipBytes(old)));
        return finalizeVersion(s, files, old.getEntrypoint(), Source.ROLLBACK, "откат к версии " + old.getNumber(),
                old.getId(), old.getGitRepoId(), old.getGitRef(), old.getGitBranch(), old.getCommitHash(), new ArrayList<>());
    }

    /**
     * Импорт из Git: ветка/тег/коммит + путь к entrypoint. Если для этого коммита и entrypoint версия уже есть,
     * возвращается она. scriptId == null создаёт новый скрипт с именем name.
     */
    public ScriptVersion importFromGit(Long scriptId, String name, Long repoId, String ref, String entrypoint,
                                       String comment) throws IOException {
        GitRepo repo = gitRepos.get(repoId);
        if (entrypoint == null || entrypoint.isBlank()) {
            throw new IllegalArgumentException("Укажите путь к entrypoint относительно каталога репозитория");
        }
        if (ref == null || ref.isBlank()) {
            throw new IllegalArgumentException("Укажите ветку, тег или коммит");
        }
        git.sync(repo.getId(), repo.getUrl(), gitRepos.authFor(repo));
        String commit = git.resolve(repo.getId(), ref.trim());
        boolean isBranch = git.refs(repo.getId()).stream().anyMatch(r -> r.kind().equals("branch") && r.name().equals(ref.trim()));
        Script s;
        if (scriptId == null) {
            s = tx.execute(st -> {
                requireName(name);
                if (scripts.existsByNameIgnoreCase(name.trim())) {
                    throw new IllegalArgumentException("Скрипт с таким именем уже есть");
                }
                Script n = new Script();
                n.setName(name.trim());
                n.setGitRepoId(repo.getId());
                n.setGitBranch(isBranch ? ref.trim() : null);
                n.setGitEntrypoint(entrypoint.trim());
                Script saved = scripts.save(n);
                audit.record("script.create", "script", saved.getId(), Map.of("name", saved.getName(), "git", repo.getName()));
                return saved;
            });
        } else {
            s = get(scriptId);
            Optional<ScriptVersion> same = versions.findFirstByScriptIdAndCommitHashAndEntrypointOrderByNumberDesc(
                    s.getId(), commit, entrypoint.trim());
            if (same.isPresent()) {
                return same.get();
            }
            if (s.getGitRepoId() == null) {
                Script fs = s;
                tx.executeWithoutResult(st -> {
                    Script x = scripts.findById(fs.getId()).orElseThrow();
                    x.setGitRepoId(repo.getId());
                    x.setGitBranch(isBranch ? ref.trim() : null);
                    x.setGitEntrypoint(entrypoint.trim());
                });
            }
        }
        boolean acquired = false;
        try {
            acquired = UPLOAD_SEMAPHORE.tryAcquire(60, java.util.concurrent.TimeUnit.SECONDS);
            if (!acquired) {
                throw new IllegalStateException("Сервер занят обработкой других архивов скриптов, повторите через несколько секунд");
            }
            byte[] zip = git.exportZip(repo.getId(), commit, repo.getSubdir());
            Map<String, byte[]> files = ZipUtil.readAll(new ByteArrayInputStream(zip));
            List<String> notes = new ArrayList<>();
            String entry = chooseEntrypoint(files, entrypoint.trim(), null);
            return finalizeVersion(s, files, entry, Source.GIT, blankToNull(comment), null, repo.getId(), ref.trim(),
                    isBranch ? ref.trim() : null, commit, notes);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            if (scriptId == null && versions.countByScriptId(s.getId()) == 0) {
                tx.executeWithoutResult(st -> scripts.deleteById(s.getId()));
            }
            throw new IOException("Импорт из Git прерван", e);
        } catch (IOException | RuntimeException e) {
            if (scriptId == null && versions.countByScriptId(s.getId()) == 0) {
                tx.executeWithoutResult(st -> scripts.deleteById(s.getId()));
            }
            throw e;
        } finally {
            if (acquired) {
                UPLOAD_SEMAPHORE.release();
            }
        }
    }

    /** Привязывает скрипт к репозиторию и ветке Git (используется при выгрузке кода скрипта в Git). */
    @org.springframework.transaction.annotation.Transactional
    public Script bindGit(Long scriptId, Long repoId, String branch, String entrypoint) {
        Script s = get(scriptId);
        s.setGitRepoId(repoId);
        s.setGitBranch(branch != null && !branch.isBlank() ? branch.trim() : "main");
        if (entrypoint != null && !entrypoint.isBlank()) {
            s.setGitEntrypoint(entrypoint.trim());
        }
        return scripts.save(s);
    }

    /** «Последняя версия ветки Git» с фиксацией коммита (используется при запуске сценария). */
    public ScriptVersion importLatestOfBranch(Long scriptId) throws IOException {
        Script s = get(scriptId);
        if (s.getGitRepoId() == null || s.getGitBranch() == null) {
            throw new IllegalStateException("Скрипт не привязан к ветке Git");
        }
        return importFromGit(scriptId, null, s.getGitRepoId(), s.getGitBranch(), s.getGitEntrypoint(),
                "последняя версия ветки " + s.getGitBranch());
    }

    /** Новые коммиты в ветке относительно последней импортированной версии. */
    public List<GitClient.CommitInfo> checkGitUpdates(Long scriptId) throws IOException {
        Script s = get(scriptId);
        if (s.getGitRepoId() == null || s.getGitBranch() == null) {
            throw new IllegalStateException("Скрипт не привязан к ветке Git");
        }
        GitRepo repo = gitRepos.get(s.getGitRepoId());
        git.sync(repo.getId(), repo.getUrl(), gitRepos.authFor(repo));
        String head = git.resolve(repo.getId(), s.getGitBranch());
        Optional<ScriptVersion> last = versions.findFirstByScriptIdAndGitBranchOrderByNumberDesc(scriptId, s.getGitBranch());
        String from = last.map(ScriptVersion::getCommitHash).orElse(null);
        if (head.equals(from)) {
            return List.of();
        }
        return git.log(repo.getId(), from, head, 50);
    }

    public void delete(Long scriptId) {
        Integer active = jdbc.queryForObject(
                "select count(*) from run where script_id = ? and status in ('QUEUED','PREPARING','RUNNING','STOPPING')",
                Integer.class, scriptId);
        if (active != null && active > 0) {
            throw new IllegalStateException("Нельзя удалить скрипт: есть активные или ожидающие запуски (" + active + ")");
        }
        List<ScriptVersion> vs = versions.findByScriptIdOrderByNumberDesc(scriptId);
        tx.executeWithoutResult(st -> scripts.deleteById(scriptId));
        for (ScriptVersion v : vs) {
            try {
                storage.delete(v.getStorageKey());
            } catch (IOException e) {
                log.warn("Не удалось удалить файл версии {}: {}", v.getId(), e.toString());
            }
        }
        audit.record("script.delete", "script", scriptId, null);
    }

    // ------------------------------------------------------------------ ручное управление операциями

    public ScriptVersion addOperation(Long scriptId, Long versionId, String opName) {
        String n = opName == null ? "" : opName.trim();
        if (!n.matches("[A-Za-z_$][\\w$]*")) {
            throw new IllegalArgumentException("Имя операции должно быть именем JS-функции");
        }
        return tx.execute(st -> {
            ScriptVersion v = version(scriptId, versionId);
            if (v.getOperations().stream().noneMatch(o -> o.name().equals(n))) {
                List<OpEntry> ops = new ArrayList<>(v.getOperations());
                ops.add(new OpEntry(n, ScriptAnalyzer.Operation.MANUAL));
                v.setOperations(ops);
                versions.save(v);
            }
            return v;
        });
    }

    public ScriptVersion removeOperation(Long scriptId, Long versionId, String opName) {
        return tx.execute(st -> {
            ScriptVersion v = version(scriptId, versionId);
            List<OpEntry> ops = new ArrayList<>(v.getOperations());
            ops.removeIf(o -> o.name().equals(opName));
            v.setOperations(ops);
            return versions.save(v);
        });
    }

    // ------------------------------------------------------------------ ядро: нормализация, валидация, сохранение

    private record PreparedVersion(byte[] zip, String sha, String entrypoint, K6Tool.Inspect inspect,
                                   List<OpEntry> operations, boolean valid, String invalidReason,
                                   boolean usesHelper, List<String> warnings, List<FileEntry> files) {
    }

    private List<OpEntry> previousManualOps(Long scriptId, Long baseVersionId) {
        Optional<ScriptVersion> prevOpt = Optional.empty();
        if (baseVersionId != null) {
            prevOpt = versions.findById(baseVersionId).filter(v -> scriptId != null && scriptId.equals(v.getScriptId()));
        }
        if (prevOpt.isEmpty() && scriptId != null) {
            prevOpt = versions.findFirstByScriptIdOrderByNumberDesc(scriptId);
        }
        if (prevOpt.isEmpty() || prevOpt.get().getOperations() == null) {
            return List.of();
        }
        List<OpEntry> manual = new ArrayList<>();
        for (OpEntry op : prevOpt.get().getOperations()) {
            if (op != null && op.name() != null && !op.name().isBlank()
                    && ScriptAnalyzer.Operation.MANUAL.equalsIgnoreCase(op.origin())) {
                manual.add(new OpEntry(op.name(), ScriptAnalyzer.Operation.MANUAL));
            }
        }
        return manual;
    }

    private PreparedVersion prepareVersion(Map<String, byte[]> rawFiles, String entrypoint, List<String> notes) throws IOException {
        return prepareVersion(rawFiles, entrypoint, notes, List.of());
    }

    private PreparedVersion prepareVersion(Map<String, byte[]> rawFiles, String entrypoint, List<String> notes,
                                           List<OpEntry> inheritedManualOps) throws IOException {
        Map<String, byte[]> files = new LinkedHashMap<>();
        rawFiles.forEach((path, bytes) -> files.put(path, stripUtf8BomIfTextCodeOrJson(path, bytes)));
        // __admin/ принадлежит админке и подкладывается при подготовке запуска; пользовательскую копию не храним
        if (files.keySet().removeIf(p -> p.startsWith("__admin/"))) {
            notes.add("Каталог __admin/ из архива проигнорирован: актуальный admin.js админка кладёт сама при запуске.");
        }
        if (!files.containsKey(entrypoint)) {
            throw new IllegalArgumentException("Entrypoint «" + entrypoint + "» не найден среди файлов версии");
        }
        // сценарии, пороги, теги и прочее, что админка подставляет при запуске, из options скрипта вырезаем: опции скрипта
        // имели бы приоритет над --config и перекрыли бы нагрузку из админки
        if (isScript(entrypoint)) {
            var stripped = ScriptOptionsStripper.strip(new String(files.get(entrypoint), StandardCharsets.UTF_8));
            if (stripped.changed()) {
                files.put(entrypoint, stripped.source().getBytes(StandardCharsets.UTF_8));
                notes.add("Из options скрипта вырезано: " + String.join(", ", stripped.removed())
                        + ". Нагрузку, пороги и теги задаёт админка и подставляет их при запуске.");
            }
        }
        byte[] zip = ZipUtil.write(files);
        String sha = sha256(zip);

        // анализ исходников (включая реэкспорты export * from './...')
        String entrySource = new String(files.get(entrypoint), StandardCharsets.UTF_8);
        ScriptAnalyzer.Analysis analysis = ScriptAnalyzer.analyze(entrySource);
        List<ScriptAnalyzer.Operation> mergedOps = collectReexportedOperations(entrypoint, entrySource, files, analysis.operations());
        boolean usesHelper = analysis.usesHelper();
        for (Map.Entry<String, byte[]> f : files.entrySet()) {
            if (!usesHelper && isScript(f.getKey())) {
                usesHelper = ScriptAnalyzer.analyze(new String(f.getValue(), StandardCharsets.UTF_8)).usesHelper();
            }
        }
        List<String> warnings = new ArrayList<>(notes);
        warnings.addAll(analysis.warnings());
        if (mergedOps.isEmpty() && (inheritedManualOps == null || inheritedManualOps.isEmpty())) {
            warnings.add("Экспортируемые функции-операции не найдены (список определяется эвристикой): добавьте операции вручную на странице версии.");
        }

        // k6 inspect и блокирующая проверка опций
        K6Tool.Inspect inspect;
        Path dir = Files.createTempDirectory("k6lab-inspect");
        try {
            ZipUtil.extract(new ByteArrayInputStream(zip), dir);
            Path adminDir = dir.resolve("__admin");
            Files.createDirectories(adminDir);
            Files.write(adminDir.resolve("admin.js"), helper.content());
            inspect = k6.inspect(dir, entrypoint);
        } finally {
            deleteTree(dir);
        }
        boolean valid;
        String invalidReason = null;
        switch (inspect.status()) {
            case OK -> {
                List<String> blocked = new ArrayList<>();
                for (String key : ScriptAnalyzer.BLOCKING_OPTIONS) {
                    if (isSet(inspect.options().get(key))) {
                        blocked.add(key);
                    }
                }
                valid = blocked.isEmpty();
                if (!valid) {
                    invalidReason = blockedMessage(blocked);
                }
            }
            case FAILED -> {
                valid = false;
                invalidReason = "k6 inspect завершился с ошибкой, опции скрипта проверить не удалось: " + inspect.error();
            }
            default -> {
                List<String> blocked = ScriptAnalyzer.blockedOptionKeys(entrySource);
                valid = blocked.isEmpty();
                warnings.add(inspect.error() + ". Использована приблизительная статическая проверка опций.");
                if (!valid) {
                    invalidReason = blockedMessage(blocked);
                }
            }
        }

        List<FileEntry> fileList = new ArrayList<>();
        for (Map.Entry<String, byte[]> f : files.entrySet()) {
            fileList.add(new FileEntry(f.getKey(), f.getValue().length, isScript(f.getKey()) ? "SCRIPT" : "DATA"));
        }
        fileList.sort(Comparator.comparing(FileEntry::path));

        List<OpEntry> ops = new ArrayList<>(mergedOps.stream()
                .map(o -> new OpEntry(o.name(), o.origin())).toList());
        if (inheritedManualOps != null && !inheritedManualOps.isEmpty()) {
            Set<String> existingNames = new HashSet<>();
            for (OpEntry o : ops) {
                existingNames.add(o.name());
            }
            for (OpEntry manual : inheritedManualOps) {
                if (manual != null && manual.name() != null && existingNames.add(manual.name())) {
                    ops.add(new OpEntry(manual.name(), ScriptAnalyzer.Operation.MANUAL));
                }
            }
        }
        return new PreparedVersion(zip, sha, entrypoint, inspect, ops, valid, invalidReason, usesHelper, warnings, fileList);
    }

    private static void collectReexportsRecursive(String currentPath, String source, Map<String, byte[]> files,
                                                  Set<String> visited, Map<String, ScriptAnalyzer.Operation> byName) {
        int slash = currentPath.lastIndexOf('/');
        String baseDir = slash >= 0 ? currentPath.substring(0, slash + 1) : "";
        for (String rel : ScriptAnalyzer.reexportModules(source)) {
            String target = resolveArchiveModule(baseDir + rel, files);
            if (target != null && visited.add(target)) {
                String subSrc = new String(files.get(target), StandardCharsets.UTF_8);
                for (ScriptAnalyzer.Operation op : ScriptAnalyzer.analyze(subSrc).operations()) {
                    if (!ScriptAnalyzer.DEFAULT_FUNCTION.equals(op.name())) {
                        byName.putIfAbsent(op.name(), op);
                    }
                }
                collectReexportsRecursive(target, subSrc, files, visited, byName);
            }
        }
    }

    private static byte[] stripUtf8BomIfTextCodeOrJson(String path, byte[] bytes) {
        if (bytes == null || bytes.length < 3 || path == null) {
            return bytes;
        }
        if ((bytes[0] & 0xFF) == 0xEF && (bytes[1] & 0xFF) == 0xBB && (bytes[2] & 0xFF) == 0xBF) {
            String low = path.toLowerCase(Locale.ROOT);
            if (isScript(low) || low.endsWith(".json")) {
                return Arrays.copyOfRange(bytes, 3, bytes.length);
            }
        }
        return bytes;
    }

    private static List<ScriptAnalyzer.Operation> collectReexportedOperations(String entrypoint, String entrySource,
                                                                              Map<String, byte[]> files,
                                                                              List<ScriptAnalyzer.Operation> initial) {
        Map<String, ScriptAnalyzer.Operation> byName = new LinkedHashMap<>();
        ScriptAnalyzer.Operation defOp = null;
        for (ScriptAnalyzer.Operation op : initial) {
            if (ScriptAnalyzer.DEFAULT_FUNCTION.equals(op.name())) {
                defOp = op;
            } else {
                byName.putIfAbsent(op.name(), op);
            }
        }
        Set<String> visited = new HashSet<>();
        visited.add(entrypoint);
        collectReexportsRecursive(entrypoint, entrySource, files, visited, byName);
        List<ScriptAnalyzer.Operation> out = new ArrayList<>(byName.values());
        if (defOp != null) {
            out.add(defOp);
        }
        return out;
    }

    private static String resolveArchiveModule(String rawRelPath, Map<String, byte[]> files) {
        String norm = ZipUtil.safePath(rawRelPath);
        if (norm == null) {
            return null;
        }
        if (files.containsKey(norm)) {
            return norm;
        }
        for (String ext : List.of(".js", ".mjs", ".ts", "/index.js")) {
            if (files.containsKey(norm + ext)) {
                return norm + ext;
            }
        }
        return null;
    }

    private static void applyPrepared(ScriptVersion v, PreparedVersion prep, String storageKey) {
        v.setStorageKey(storageKey);
        v.setEntrypoint(prep.entrypoint());
        v.setSha256(prep.sha());
        v.setSizeBytes(prep.zip().length);
        v.setInspectStatus(prep.inspect().status());
        v.setInspectResult(prep.inspect().options());
        v.setInspectError(prep.inspect().error());
        v.setOperations(new ArrayList<>(prep.operations()));
        v.setValidForModel(prep.valid());
        v.setInvalidReason(prep.invalidReason());
        v.setUsesHelper(prep.usesHelper());
        v.setWarnings(new ArrayList<>(prep.warnings()));
        v.setFiles(new ArrayList<>(prep.files()));
    }

    private ScriptVersion finalizeVersion(Script script, Map<String, byte[]> rawFiles, String entrypoint, Source source,
                                          String comment, Long parentVersionId, Long gitRepoId, String gitRef,
                                          String gitBranch, String commit, List<String> notes) throws IOException {
        PreparedVersion prep = prepareVersion(rawFiles, entrypoint, notes, previousManualOps(script.getId(), parentVersionId));
        var stored = storage.store("scripts", script.getName() + ".zip", new ByteArrayInputStream(prep.zip()));
        try {
            return persistNewVersion(script, prep, stored.key(), source, comment, parentVersionId,
                    gitRepoId, gitRef, gitBranch, commit);
        } catch (RuntimeException e) {
            try {
                storage.delete(stored.key());
            } catch (IOException cleanupEx) {
                log.warn("Не удалось удалить осиротевший архив {}: {}", stored.key(), cleanupEx.toString());
            }
            throw e;
        }
    }

    private ScriptVersion persistNewVersion(Script script, PreparedVersion prep, String storageKey, Source source,
                                            String comment, Long parentVersionId, Long gitRepoId, String gitRef,
                                            String gitBranch, String commit) {
        for (int attempt = 0; ; attempt++) {
            try {
                return tx.execute(st -> {
                    ScriptVersion v = new ScriptVersion();
                    v.setScriptId(script.getId());
                    v.setNumber(versions.maxNumber(script.getId()) + 1);
                    v.setSource(source);
                    v.setComment(blankToNull(comment));
                    v.setParentVersionId(parentVersionId);
                    v.setGitRepoId(gitRepoId);
                    v.setGitRef(gitRef);
                    v.setGitBranch(gitBranch);
                    v.setCommitHash(commit);
                    applyPrepared(v, prep, storageKey);
                    var auth = SecurityContextHolder.getContext().getAuthentication();
                    v.setCreatedBy(auth == null ? "system" : auth.getName());
                    ScriptVersion saved = versions.saveAndFlush(v);
                    audit.record("script.version", "script_version", saved.getId(),
                            Map.of("script", script.getName(), "number", saved.getNumber(), "source", source.name()));
                    return saved;
                });
            } catch (DataIntegrityViolationException e) {
                if (attempt >= 3) {
                    throw e;
                }
            }
        }
    }

    private static String blockedMessage(List<String> blocked) {
        return "В options скрипта объявлены: " + String.join(", ", blocked) + ". Опции скрипта имеют приоритет над --config "
                + "и перекроют модель нагрузки из UI. Удалите их из скрипта: профиль нагрузки задаётся моделью и профилем.";
    }

    private static boolean isSet(Object v) {
        if (v == null) {
            return false;
        }
        if (v instanceof Map<?, ?> m) {
            return !m.isEmpty();
        }
        if (v instanceof java.util.Collection<?> c) {
            return !c.isEmpty();
        }
        return true;
    }

    // ------------------------------------------------------------------ загрузка

    private static byte[] readLimited(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[64 * 1024];
        long total = 0;
        int n;
        while ((n = in.read(buf)) > 0) {
            total += n;
            if (total > MAX_UPLOAD) {
                throw new IllegalArgumentException("Файл слишком большой (максимум " + MAX_UPLOAD / 1024 / 1024 + " МБ)");
            }
            out.write(buf, 0, n);
        }
        if (total == 0) {
            throw new IllegalArgumentException("Файл пуст");
        }
        return out.toByteArray();
    }

    private record NormalizedUpload(Map<String, byte[]> files, String strippedPrefix) {
    }

    static Map<String, byte[]> normalizeUpload(String filename, byte[] data, List<String> notes) throws IOException {
        return normalizeUploadWithPrefix(filename, data, notes).files();
    }

    private static NormalizedUpload normalizeUploadWithPrefix(String filename, byte[] data, List<String> notes) throws IOException {
        String fn = filename == null ? "script.js" : filename.replace('\\', '/');
        fn = fn.substring(fn.lastIndexOf('/') + 1);
        String lower = fn.toLowerCase();
        Map<String, byte[]> files;
        String strippedPrefix = null;
        if (lower.endsWith(".js") || lower.endsWith(".mjs")) {
            files = new LinkedHashMap<>();
            files.put(fn, data);
        } else if (lower.endsWith(".zip")) {
            Map<String, byte[]> raw = ZipUtil.readAll(new ByteArrayInputStream(data));
            files = ZipUtil.stripSingleTopDir(raw);
            strippedPrefix = detectStrippedPrefix(raw, files);
        } else if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz") || lower.endsWith(".tar")) {
            Map<String, byte[]> raw = readTar(data, !lower.endsWith(".tar"));
            files = ZipUtil.stripSingleTopDir(raw);
            strippedPrefix = detectStrippedPrefix(raw, files);
        } else {
            throw new IllegalArgumentException("Поддерживаются файлы .js, .mjs и архивы .zip, .tar.gz, .tgz");
        }
        return new NormalizedUpload(sanitizeFileMap(files), strippedPrefix);
    }

    private static String detectStrippedPrefix(Map<String, byte[]> raw, Map<String, byte[]> stripped) {
        if (raw == stripped || raw.isEmpty() || stripped.isEmpty()) {
            return null;
        }
        String firstRaw = raw.keySet().iterator().next();
        int slash = firstRaw.indexOf('/');
        return slash > 0 ? firstRaw.substring(0, slash + 1) : null;
    }

    private static Map<String, byte[]> sanitizeFileMap(Map<String, byte[]> files) {
        Map<String, byte[]> clean = new LinkedHashMap<>();
        for (Map.Entry<String, byte[]> e : files.entrySet()) {
            String p = ZipUtil.safePath(e.getKey());
            if (p == null) {
                throw new IllegalArgumentException("Недопустимый путь в архиве: " + e.getKey());
            }
            if (p.startsWith("__MACOSX/") || p.endsWith(".DS_Store")) {
                continue;
            }
            clean.put(p, e.getValue());
        }
        if (clean.isEmpty()) {
            throw new IllegalArgumentException("В архиве нет файлов");
        }
        return clean;
    }

    private static Map<String, byte[]> readTar(byte[] data, boolean gz) throws IOException {
        Map<String, byte[]> files = new LinkedHashMap<>();
        long total = 0;
        byte[] buf = new byte[64 * 1024];
        InputStream raw = new ByteArrayInputStream(data);
        try (TarArchiveInputStream tar = new TarArchiveInputStream(gz ? new GzipCompressorInputStream(raw) : raw)) {
            TarArchiveEntry e;
            while ((e = tar.getNextEntry()) != null) {
                if (!e.isFile()) {
                    continue; // каталоги, симлинки и устройства пропускаем
                }
                if (files.size() >= ZipUtil.MAX_ENTRIES) {
                    throw new IllegalArgumentException("Архив слишком большой");
                }
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                int n;
                while ((n = tar.read(buf)) > 0) {
                    total += n;
                    if (total > ZipUtil.MAX_IN_MEMORY_BYTES) {
                        throw new IllegalArgumentException("Архив слишком большой (максимум распакованных файлов в памяти "
                                + (ZipUtil.MAX_IN_MEMORY_BYTES / 1024 / 1024) + " МБ)");
                    }
                    bos.write(buf, 0, n);
                }
                files.put(e.getName(), bos.toByteArray());
            }
        }
        return files;
    }

    static String chooseEntrypoint(Map<String, byte[]> files, String requested, String uploadedName) {
        if (requested != null && !requested.isBlank()) {
            String p = ZipUtil.safePath(requested.trim());
            if (p == null || !files.containsKey(p)) {
                throw new IllegalArgumentException("Entrypoint «" + requested + "» не найден в загруженных файлах");
            }
            return p;
        }
        List<String> js = files.keySet().stream().filter(ScriptService::isScript).toList();
        if (js.size() == 1) {
            return js.get(0);
        }
        for (String d : DEFAULT_ENTRYPOINTS) {
            if (files.containsKey(d)) {
                return d;
            }
        }
        List<String> rootJs = js.stream().filter(p -> !p.contains("/")).toList();
        if (rootJs.size() == 1) {
            return rootJs.get(0);
        }
        throw new IllegalArgumentException("Укажите entrypoint: в архиве несколько .js-файлов (" + String.join(", ",
                js.stream().limit(8).toList()) + (js.size() > 8 ? ", …" : "") + ")");
    }

    static boolean isScript(String path) {
        int dot = path.lastIndexOf('.');
        return dot >= 0 && SCRIPT_EXT.contains(path.substring(dot + 1).toLowerCase());
    }

    private static String sha256(byte[] data) {
        return java.util.HexFormat.of().formatHex(Hashes.sha256Digest().digest(data));
    }

    private static void requireName(String name) {
        if (name == null || name.isBlank()) {
            throw new IllegalArgumentException("Укажите имя скрипта");
        }
    }

    private static String blankToNull(String s) {
        return s == null || s.isBlank() ? null : s.trim();
    }

    private static void deleteTree(Path dir) {
        try (var walk = Files.walk(dir)) {
            walk.sorted(Comparator.reverseOrder()).forEach(p -> p.toFile().delete());
        } catch (IOException ignored) {
            // временный каталог, best-effort
        }
    }

    /** Список имён операций версии (для проверки при запуске: все операции модели есть в версии). */
    public Set<String> operationNames(ScriptVersion v) {
        return new LinkedHashSet<>(v.operationNames());
    }
}
