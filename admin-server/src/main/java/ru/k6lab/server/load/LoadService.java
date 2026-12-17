package ru.k6lab.server.load;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import ru.k6lab.core.model.OperationSpec;
import ru.k6lab.server.audit.AuditService;
import ru.k6lab.server.script.Script;
import ru.k6lab.server.script.ScriptRepository;
import ru.k6lab.server.script.ScriptService;
import ru.k6lab.server.script.ScriptVersion;
import ru.k6lab.server.secret.SecretService;
import ru.k6lab.server.testdata.ScriptDataFile;
import ru.k6lab.server.testdata.ScriptDataFileRepository;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.regex.Pattern;

/** Нагрузка скрипта: операции с интенсивностью и SLA, длительность, переменные окружения и режимы файлов данных. */
@Service
public class LoadService {

    private static final Pattern OP_NAME = Pattern.compile("^[A-Za-z0-9_-]{1,64}$");
    private static final Pattern FN_NAME = Pattern.compile("^[A-Za-z_$][A-Za-z0-9_$]*$");

    private final ScriptService scripts;
    private final ScriptRepository scriptRepo;
    private final LoadOperationRepository operations;
    private final ScriptDataFileRepository dataFiles;
    private final SecretService secrets;
    private final AuditService audit;
    private final LoadProfileStore profiles;
    private final org.springframework.transaction.support.TransactionTemplate requiresNewTx;

    public LoadService(ScriptService scripts, ScriptRepository scriptRepo, LoadOperationRepository operations,
                       ScriptDataFileRepository dataFiles, SecretService secrets, AuditService audit, LoadProfileStore profiles) {
        this(scripts, scriptRepo, operations, dataFiles, secrets, audit, profiles, null);
    }

    @org.springframework.beans.factory.annotation.Autowired
    public LoadService(ScriptService scripts, ScriptRepository scriptRepo, LoadOperationRepository operations,
                       ScriptDataFileRepository dataFiles, SecretService secrets, AuditService audit, LoadProfileStore profiles,
                       org.springframework.transaction.PlatformTransactionManager txm) {
        this.profiles = profiles;
        this.scripts = scripts;
        this.scriptRepo = scriptRepo;
        this.operations = operations;
        this.dataFiles = dataFiles;
        this.secrets = secrets;
        this.audit = audit;
        if (txm != null) {
            var tpl = new org.springframework.transaction.support.TransactionTemplate(txm);
            tpl.setPropagationBehavior(org.springframework.transaction.TransactionDefinition.PROPAGATION_REQUIRES_NEW);
            this.requiresNewTx = tpl;
        } else {
            this.requiresNewTx = null;
        }
    }

    @Transactional(readOnly = true)
    public List<LoadOperation> operations(Long scriptId) {
        return operations.findByScriptIdOrderByPositionAsc(scriptId);
    }

    /**
     * Включённые операции нагрузки, функции которых есть в последней версии скрипта. После загрузки версии без старой функции
     * её операция не показывается и не запускается (строка в базе остаётся: при откате она вернётся).
     */
    @Transactional(readOnly = true)
    public List<LoadOperation> activeOperations(Long scriptId) {
        return activeOf(scriptId, operations(scriptId)).stream().filter(LoadOperation::isEnabled).toList();
    }

    /** Все операции активной версии скрипта из load_operation, включая временно выключенные (enabled=false). */
    @Transactional(readOnly = true)
    public List<LoadOperation> allActiveVersionOperations(Long scriptId) {
        return activeOf(scriptId, operations(scriptId));
    }

    /** Пакетная проверка наличия описанной нагрузки для списка скриптов одним SQL-запросом (без N+1). */
    @Transactional(readOnly = true)
    public Set<Long> definedScriptIds(java.util.Collection<Long> scriptIds, Map<Long, ScriptVersion> latestByScript) {
        if (scriptIds == null || scriptIds.isEmpty()) {
            return Set.of();
        }
        Map<Long, Set<String>> availableByScript = new java.util.HashMap<>();
        if (latestByScript != null) {
            latestByScript.forEach((sid, v) -> {
                if (v != null) {
                    availableByScript.put(sid, new HashSet<>(v.operationNames()));
                }
            });
        }
        Set<Long> defined = new HashSet<>();
        for (LoadOperation op : operations.findByScriptIdInOrderByScriptIdAscPositionAsc(scriptIds)) {
            if (!op.isEnabled()) {
                continue;
            }
            Set<String> avail = availableByScript.get(op.getScriptId());
            if (avail == null) {
                if (latestByScript == null) {
                    avail = scripts.latest(op.getScriptId()).map(v -> (Set<String>) new HashSet<>(v.operationNames())).orElse(null);
                }
            }
            if (avail == null || avail.contains(op.getExecFn())) {
                defined.add(op.getScriptId());
            }
        }
        return defined;
    }

    /** Из переданных операций (сохранённых или взятых из профиля) - те, функции которых есть в последней версии скрипта. */
    @Transactional(readOnly = true)
    public List<LoadOperation> activeOf(Long scriptId, List<LoadOperation> all) {
        return activeOf(scripts.latest(scriptId).orElse(null), all);
    }

    public List<LoadOperation> activeOf(ScriptVersion latest, List<LoadOperation> all) {
        Set<String> available = latest == null ? null : new HashSet<>(latest.operationNames());
        return available == null ? all : all.stream().filter(o -> available.contains(o.getExecFn())).toList();
    }

    /** Операции нагрузки, функции которых пропали из последней версии скрипта. */
    @Transactional(readOnly = true)
    public List<LoadOperation> staleOperations(Long scriptId) {
        return staleOf(scriptId, operations(scriptId));
    }

    @Transactional(readOnly = true)
    public List<LoadOperation> staleOf(Long scriptId, List<LoadOperation> all) {
        Set<String> active = new HashSet<>();
        activeOf(scriptId, all).forEach(o -> active.add(o.getExecFn()));
        return all.stream().filter(o -> !active.contains(o.getExecFn())).toList();
    }

    @Transactional(readOnly = true)
    public List<ScriptDataFile> dataFiles(Long scriptId) {
        return dataFiles.findByScriptIdOrderByPathAsc(scriptId);
    }

    /** Нагрузка описана, если есть хотя бы одна включённая операция. */
    @Transactional(readOnly = true)
    public boolean isDefined(Long scriptId) {
        return activeOperations(scriptId).stream().anyMatch(LoadOperation::isEnabled);
    }

    /** Данные формы для редактирования; операции последней версии, которых в нагрузке ещё нет, добавляются пустыми строками. */
    @Transactional(readOnly = true)
    public LoadForm toForm(Long scriptId) {
        Script script = scripts.get(scriptId);
        LoadForm f = new LoadForm();
        f.setLevelPct(script.getLevelPct());
        f.setRampSec(0); // разгона нет: нагрузка стартует сразу на целевой интенсивности
        f.setHoldMinutes(script.getHoldSec() / 60.0);
        f.setGeneratorCount(script.getGeneratorCount());
        f.setEnv(script.getEnv());
        f.setStop(LoadForm.StopForm.of(script.getStopCriteria()));
        readBaseConfigIntoForm(script, f);
        List<LoadOperation> saved = allActiveVersionOperations(scriptId);
        for (LoadOperation o : saved) {
            LoadForm.OpForm of = new LoadForm.OpForm();
            of.setName(o.getName());
            of.setExecFn(o.getExecFn());
            of.setRatePerSec(o.isEnabled() || o.getRatePerSec() > 0 ? o.getRatePerSec() : null);
            of.setSlaPercentile(o.getSlaPercentile());
            of.setSlaThresholdMs(o.getSlaThresholdMs());
            of.setMaxErrorPct(o.getMaxErrorPct());
            of.setExpectedDurationSec(o.getExpectedDurationSec());
            of.setFailureSource(o.getFailureSource());
            of.setExecutor(o.getExecutor());
            of.setScenario(o.getScenario());
            of.setEnabled(o.isEnabled());
            f.getOps().add(of);
        }
        completeWithScriptFunctions(scriptId, f);
        applyBaseSlaToFormOps(script, f);
        f.setDataFiles(dataRows(scriptId, dataFiles(scriptId)));
        return f;
    }

    /** Заполняет в форме сохранённые настройки ручной рассылки и общего прогрева из script.successCriteria (с учётом script.warmupSec). */
    public void readBaseConfigIntoForm(Script script, LoadForm f) {
        Map<String, Object> sc = script.getSuccessCriteria();
        f.setBaseProfileActive(false); // постоянной привязки к базовому профилю больше нет
        if (sc == null) {
            if (script.getWarmupSec() > 0) {
                f.setBaseWarmupDuration(script.getWarmupSec() + "s");
            }
            return;
        }
        f.setBaseOverrideEnv(!sc.containsKey("baseOverrideEnv") || Boolean.TRUE.equals(sc.get("baseOverrideEnv")));
        f.setBaseOverrideStop(!sc.containsKey("baseOverrideStop") || Boolean.TRUE.equals(sc.get("baseOverrideStop")));
        f.setBaseOverrideSla(!sc.containsKey("baseOverrideSla") || Boolean.TRUE.equals(sc.get("baseOverrideSla")));
        f.setBaseOverrideWarmup(!sc.containsKey("baseOverrideWarmup") || Boolean.TRUE.equals(sc.get("baseOverrideWarmup")));
        f.setBaseOverrideData(!sc.containsKey("baseOverrideData") || Boolean.TRUE.equals(sc.get("baseOverrideData")));
        f.setBaseOverrideGenerators(!sc.containsKey("baseOverrideGenerators") || Boolean.TRUE.equals(sc.get("baseOverrideGenerators")));
        Object wd = sc.get("baseWarmupDuration");
        String warmDur = wd instanceof String s ? s.strip() : "";
        if (warmDur.isEmpty() && !sc.containsKey("baseWarmupDuration") && script.getWarmupSec() > 0) {
            warmDur = script.getWarmupSec() + "s";
        }
        f.setBaseWarmupDuration(warmDur);
    }

    /** Применяет сохранённые в базовом профиле SLA к операциям формы (в том числе выключенным в базе, но используемым в 40 профилях). */
    @SuppressWarnings("unchecked")
    private void applyBaseSlaToFormOps(Script script, LoadForm f) {
        Map<String, Object> sc = script.getSuccessCriteria();
        if (sc == null || !(sc.get("baseOpSla") instanceof Map<?, ?> rawMap)) {
            return;
        }
        for (LoadForm.OpForm o : f.getOps()) {
            if (o == null || o.blank()) {
                continue;
            }
            Object entry = rawMap.get(o.getName() == null ? "" : o.getName().strip());
            if (!(entry instanceof Map<?, ?>) && o.getExecFn() != null) {
                entry = rawMap.get(o.getExecFn().strip());
            }
            if (entry instanceof Map<?, ?> m) {
                if (m.get("slaPercentile") instanceof Number n) {
                    o.setSlaPercentile(n.intValue());
                }
                if (m.get("slaThresholdMs") instanceof Number n) {
                    o.setSlaThresholdMs(n.doubleValue());
                }
                if (m.get("maxErrorPct") instanceof Number n) {
                    o.setMaxErrorPct(n.doubleValue());
                }
                if (m.get("failureSource") instanceof String fs && !fs.isBlank()) {
                    try {
                        o.setFailureSource(OperationSpec.FailureSource.valueOf(fs));
                    } catch (IllegalArgumentException ignored) {
                    }
                }
            }
        }
    }

    /** Функции последней версии скрипта, которых в форме ещё нет, добавляются выключенными строками (их можно включить и описать). */
    @Transactional(readOnly = true)
    public void completeWithScriptFunctions(Long scriptId, LoadForm f) {
        completeWithScriptFunctions(scripts.latest(scriptId).orElse(null), f);
    }

    public void completeWithScriptFunctions(ScriptVersion latest, LoadForm f) {
        if (f == null) {
            return;
        }
        if (f.getOps() == null) {
            f.setOps(new ArrayList<>());
        }
        Set<String> have = new HashSet<>();
        f.getOps().forEach(o -> {
            if (o != null && o.getExecFn() != null) {
                have.add(o.getExecFn().trim());
            }
        });
        if (latest != null) {
            latest.operationNames().stream().filter(n -> !have.contains(n)).forEach(n -> {
                LoadForm.OpForm of = new LoadForm.OpForm();
                of.setName(n);
                of.setExecFn(n);
                of.setExecutor("constant-arrival-rate");
                of.setEnabled(false);
                f.getOps().add(of);
            });
        }
    }

    /**
     * Оставляет в форме только операции, чьи функции присутствуют в активной (последней) версии скрипта,
     * и дополняет форму новыми функциями этой версии.
     */
    @Transactional(readOnly = true)
    public void filterAndCompleteForActiveVersion(Long scriptId, LoadForm f) {
        if (f == null) {
            return;
        }
        if (f.getOps() == null) {
            f.setOps(new ArrayList<>());
        }
        scripts.latest(scriptId).ifPresent(v -> {
            Set<String> available = new HashSet<>(v.operationNames());
            f.getOps().removeIf(o -> o == null
                    || (o.getExecFn() != null && !o.getExecFn().isBlank() && !available.contains(o.getExecFn().trim())));
        });
        completeWithScriptFunctions(scriptId, f);
    }

    /**
     * При пересохранении существующего профиля сохраняет в JSON профиля операции от других версий скрипта
     * (отсутствующие в активной версии), чтобы при откате версии скрипта их настройки автоматически вернулись.
     */
    @Transactional(readOnly = true)
    public LoadForm withPreservedInactiveProfileOps(Long scriptId, String profileName, LoadForm activeForm) {
        Optional<ScriptVersion> latest = scripts.latest(scriptId);
        if (latest.isEmpty() || profileName == null || profileName.isBlank()) {
            return activeForm;
        }
        String exactName = profileName.strip();
        var existingOpt = profiles.list(scriptId).stream()
                .filter(p -> p.name().equals(exactName))
                .findFirst();
        if (existingOpt.isEmpty()) {
            return activeForm;
        }
        return withPreservedInactiveProfileOps(latest.get(), existingOpt.get(), activeForm);
    }

    LoadForm withPreservedInactiveProfileOps(ScriptVersion latest, LoadProfileStore.Profile existing, LoadForm activeForm) {
        if (latest == null || existing == null) {
            return activeForm;
        }
        Set<String> available = new HashSet<>(latest.operationNames());
        LoadForm copy = LoadJson.fromJson(LoadJson.toJson(activeForm));
        Set<String> usedNames = new HashSet<>();
        if (copy.getOps() != null) {
            copy.getOps().forEach(o -> {
                if (o != null && o.getName() != null) {
                    usedNames.add(o.getName().trim());
                }
            });
        } else {
            copy.setOps(new ArrayList<>());
        }
        try {
            LoadForm prev = LoadJson.fromJson(existing.data());
            if (prev.getOps() != null) {
                for (LoadForm.OpForm oldOp : prev.getOps()) {
                    if (oldOp == null || oldOp.blank() || !oldOp.isEnabled()) {
                        continue;
                    }
                    String fn = oldOp.getExecFn() == null ? "" : oldOp.getExecFn().trim();
                    String nm = oldOp.getName() == null ? "" : oldOp.getName().trim();
                    if (!fn.isEmpty() && !available.contains(fn) && !nm.isEmpty() && usedNames.add(nm)) {
                        copy.getOps().add(oldOp);
                    }
                }
            }
        } catch (RuntimeException ignored) {
        }
        return copy;
    }

    /** Файлы данных последней версии скрипта с уже заданными режимами. */
    public List<LoadForm.DataForm> dataRows(Long scriptId, List<ScriptDataFile> existing) {
        List<LoadForm.DataForm> out = new ArrayList<>();
        Optional<ScriptVersion> v = scripts.latest(scriptId);
        if (v.isEmpty()) {
            return out;
        }
        for (ScriptVersion.FileEntry fe : v.get().getFiles()) {
            if (!fe.kind().equals("DATA")) {
                continue;
            }
            LoadForm.DataForm row = new LoadForm.DataForm();
            row.setPath(fe.path());
            ScriptDataFile ex = existing.stream().filter(d -> fe.path().equals(d.getPath())).findFirst().orElse(null);
            if (ex != null) {
                row.setMode(ex.getMode());
                row.setHasHeader(ex.isHasHeader());
                row.setConsumed(ex.isConsumed());
            } else {
                row.setHasHeader(fe.path().toLowerCase().endsWith(".csv"));
            }
            out.add(row);
        }
        return out;
    }

    /** Сохраняет ручные правки конфига k6 (пустая карта - сброс к расчётному конфигу). */
    @Transactional
    public void saveK6Overrides(Long scriptId, java.util.Map<String, Object> overrides) {
        Script script = scripts.get(scriptId);
        script.setK6Overrides(overrides == null ? new java.util.LinkedHashMap<>() : overrides);
        script.setUpdatedAt(java.time.Instant.now());
        scriptRepo.save(script);
        audit.record(overrides == null || overrides.isEmpty() ? "script.k6config_reset" : "script.k6config_edit", "script", scriptId,
                java.util.Map.of("paths", K6ConfigOverrides.paths(overrides).size()));
    }

    public static final int MAX_GENERATORS = 200;
    public static final double MAX_HOLD_MINUTES = 43_200.0;

    /** Нагрузка, собранная из формы или профиля, но не сохранённая в скрипт: операции, переменные, режимы файлов данных; profileName - у профиля. */
    public record BuiltLoad(List<LoadOperation> ops, Map<String, String> env, List<ScriptDataFile> dataFiles, String profileName,
                            Map<String, Object> stop) {

        public BuiltLoad(List<LoadOperation> ops, Map<String, String> env, List<ScriptDataFile> dataFiles, String profileName) {
            this(ops, env, dataFiles, profileName, null);
        }
    }

    @Transactional
    public void save(Long scriptId, LoadForm f) {
        Script script = scripts.get(scriptId);
        boolean allowEmptyOps = !profiles.list(scriptId).isEmpty();
        List<LoadOperation> existingOps = operations(scriptId);
        List<LoadOperation> preservedFromOtherVersions = staleOf(scriptId, existingOps);
        applyBaseWarmupToProfileOps(f);
        BuiltLoad b = build(scriptId, f, allowEmptyOps);
        List<LoadOperation> toPersist = new ArrayList<>(b.ops());
        Set<String> usedNames = new HashSet<>();
        toPersist.forEach(op -> usedNames.add(op.getName()));

        // Сохраняем в load_operation выключенные операции активной версии с enabled=false (не удаляя их настройки физически)
        List<LoadOperation> activeExisting = activeOf(scriptId, existingOps);
        Map<String, LoadOperation> existingByName = new java.util.LinkedHashMap<>();
        Map<String, LoadOperation> existingByFn = new java.util.LinkedHashMap<>();
        for (LoadOperation ex : activeExisting) {
            existingByName.putIfAbsent(ex.getName(), ex);
            existingByFn.putIfAbsent(ex.getExecFn(), ex);
        }
        Set<String> activeFnSet = scripts.latest(scriptId)
                .map(v -> (Set<String>) new HashSet<>(v.operationNames()))
                .orElse(null);
        if (f.getOps() != null) {
            for (LoadForm.OpForm o : f.getOps()) {
                if (o == null || o.blank() || o.isEnabled()) {
                    continue;
                }
                String fn = o.getExecFn() == null ? "" : o.getExecFn().trim();
                String nm = (o.getName() == null || o.getName().isBlank()) ? fn : o.getName().trim();
                if (nm.isEmpty() || fn.isEmpty() || !OP_NAME.matcher(nm).matches() || !FN_NAME.matcher(fn).matches()) {
                    continue;
                }
                if (activeFnSet != null && !activeFnSet.contains(fn)) {
                    continue;
                }
                LoadOperation prev = existingByName.getOrDefault(nm, existingByFn.get(fn));
                // Невалидный JSON параметров сценария даже у временно выключенной операции не должен молча превращаться в {}
                Map<String, Object> parsedSc = o.parseScenario();
                String rawEx = o.getExecutor() == null || o.getExecutor().isBlank() ? OperationSpec.PROFILE_EXECUTOR : o.getExecutor().trim();
                if (!ru.k6lab.core.k6config.K6ConfigGenerator.executors().contains(rawEx)) {
                    throw new IllegalArgumentException("Операция «" + nm + "»: неизвестный исполнитель «" + rawEx + "». Допустимые: "
                            + String.join(", ", ru.k6lab.core.k6config.K6ConfigGenerator.executors()));
                }
                boolean hasExplicitConfig = (parsedSc != null && !parsedSc.isEmpty())
                        || (o.getRatePerSec() != null && o.getRatePerSec() > 0)
                        || (!"constant-arrival-rate".equals(rawEx) && !OperationSpec.PROFILE_EXECUTOR.equals(rawEx));
                if (prev == null && !hasExplicitConfig) {
                    continue;
                }
                if (!usedNames.add(nm)) {
                    continue;
                }
                validateSlaOnly(o);
                if (o.getExpectedDurationSec() != null && (!Double.isFinite(o.getExpectedDurationSec()) || o.getExpectedDurationSec() <= 0)) {
                    throw new IllegalArgumentException("Операция «" + nm + "»: ожидаемая длительность должна быть больше 0");
                }
                if (o.getRatePerSec() != null && (!Double.isFinite(o.getRatePerSec()) || o.getRatePerSec() < 0)) {
                    throw new IllegalArgumentException("Операция «" + nm + "»: интенсивность не может быть отрицательной");
                }
                LoadOperation dis = new LoadOperation();
                dis.setScriptId(scriptId);
                dis.setPosition(toPersist.size());
                dis.setName(nm);
                dis.setExecFn(fn);
                if (hasExplicitConfig || prev == null || (o.getExecutor() != null && !o.getExecutor().isBlank() && !rawEx.equals(prev.getExecutor()))) {
                    dis.setExecutor(rawEx);
                    Map<String, Object> nextSc = parsedSc != null && !parsedSc.isEmpty()
                            ? new java.util.LinkedHashMap<>(parsedSc)
                            : (prev != null && rawEx.equals(prev.getExecutor()) && prev.getScenario() != null
                            ? new java.util.LinkedHashMap<>(prev.getScenario())
                            : new java.util.LinkedHashMap<>());
                    dis.setScenario(nextSc);
                    double r = effectiveRate(rawEx, nextSc);
                    dis.setRatePerSec(r > 0 ? r : (o.getRatePerSec() != null && o.getRatePerSec() > 0
                            ? o.getRatePerSec() : (prev != null ? prev.getRatePerSec() : 1.0)));
                } else {
                    dis.setExecutor(prev.getExecutor());
                    dis.setScenario(prev.getScenario() == null ? new java.util.LinkedHashMap<>() : new java.util.LinkedHashMap<>(prev.getScenario()));
                    dis.setRatePerSec(o.getRatePerSec() != null && o.getRatePerSec() > 0 ? o.getRatePerSec() : prev.getRatePerSec());
                }
                dis.setExpectedDurationSec(o.getExpectedDurationSec() != null && o.getExpectedDurationSec() > 0
                        ? o.getExpectedDurationSec() : (prev != null ? prev.getExpectedDurationSec() : 0.3));
                dis.setSlaPercentile(o.getSlaPercentile());
                dis.setSlaThresholdMs(o.getSlaThresholdMs() != null ? o.getSlaThresholdMs() : (prev != null ? prev.getSlaThresholdMs() : 1000.0));
                dis.setMaxErrorPct(o.getMaxErrorPct() != null ? o.getMaxErrorPct() : (prev != null ? prev.getMaxErrorPct() : 1.0));
                dis.setFailureSource(o.getFailureSource() != null ? o.getFailureSource() : (prev != null ? prev.getFailureSource() : OperationSpec.FailureSource.HTTP));
                dis.setEnabled(false);
                toPersist.add(dis);
            }
        }

        for (LoadOperation old : preservedFromOtherVersions) {
            if (old.getName() != null && usedNames.add(old.getName())) {
                LoadOperation copy = new LoadOperation();
                copy.setScriptId(scriptId);
                copy.setPosition(toPersist.size());
                copy.setName(old.getName());
                copy.setExecFn(old.getExecFn());
                copy.setRatePerSec(old.getRatePerSec());
                copy.setExpectedDurationSec(old.getExpectedDurationSec());
                copy.setSlaPercentile(old.getSlaPercentile());
                copy.setSlaThresholdMs(old.getSlaThresholdMs());
                copy.setMaxErrorPct(old.getMaxErrorPct());
                copy.setFailureSource(old.getFailureSource());
                copy.setEnabled(old.isEnabled());
                copy.setExecutor(old.getExecutor());
                copy.setScenario(old.getScenario() == null ? new java.util.LinkedHashMap<>() : new java.util.LinkedHashMap<>(old.getScenario()));
                toPersist.add(copy);
            }
        }
        operations.deleteByScriptId(scriptId);
        operations.flush();
        operations.saveAll(toPersist);

        if (f.getGeneratorCount() != null) {
            if (f.getGeneratorCount() < 1 || f.getGeneratorCount() > MAX_GENERATORS) {
                throw new IllegalArgumentException("Число генераторов: от 1 до " + MAX_GENERATORS);
            }
            script.setGeneratorCount(f.getGeneratorCount());
        }
        script.setEnv(b.env());
        script.setStopCriteria(b.stop() == null ? new java.util.LinkedHashMap<>() : new java.util.LinkedHashMap<>(b.stop()));
        saveBaseConfigToScript(script, f);
        // Принудительно обновляем updatedAt, чтобы инвалидировать кэш базовой нагрузки в ScheduleApiController даже при правке только load_operation
        script.setUpdatedAt(java.time.Instant.now());
        scriptRepo.save(script);

        // режимы тестовых данных: только файлы данных последней версии
        dataFiles.deleteByScriptId(scriptId);
        dataFiles.flush();
        b.dataFiles().forEach(dataFiles::save);

        audit.record("script.load", "script", scriptId, Map.of("operations", b.ops().size()));
    }

    /** Валидирует и сохраняет профиль нагрузки с применением общего прогрева формы (applyBaseWarmupToProfileOps). */
    @Transactional
    public LoadProfileStore.Saved saveProfile(Long scriptId, String rawName, String folder, LoadForm f, String user) {
        return saveProfile(scriptId, null, rawName, folder, f, user);
    }

    @Transactional
    public LoadProfileStore.Saved saveProfile(Long scriptId, Long profileId, String rawName, String folder, LoadForm f, String user) {
        String name = rawName == null ? "" : rawName.strip();
        if (name.isEmpty() || name.length() > 120) {
            throw new IllegalArgumentException("Название профиля: от 1 до 120 символов");
        }
        applyBaseWarmupToProfileOps(f);
        filterAndCompleteForActiveVersion(scriptId, f);
        if (f.getOps() != null) {
            f.getOps().removeIf(LoadForm.OpForm::blank);
            f.getOps().forEach(LoadForm.OpForm::parseScenario);
        }
        if (f.getOps() == null || f.getOps().stream().noneMatch(LoadForm.OpForm::isEnabled)) {
            throw new IllegalArgumentException("В профиле нет включённых операций");
        }
        build(scriptId, f);
        String who = (user == null || user.isBlank()) ? "system" : user;
        LoadProfileStore.Saved saved;
        if (profileId != null) {
            var existingById = profiles.find(scriptId, profileId);
            LoadForm toStore = existingById.isPresent()
                    ? withPreservedInactiveProfileOps(scripts.latest(scriptId).orElse(null), existingById.get(), f)
                    : withPreservedInactiveProfileOps(scriptId, name, f);
            saved = profiles.updateById(scriptId, profileId, name, folder, LoadJson.toJson(toStore), who);
        } else {
            LoadForm toStore = withPreservedInactiveProfileOps(scriptId, name, f);
            saved = folder == null
                    ? profiles.save(scriptId, name, LoadJson.toJson(toStore), who)
                    : profiles.save(scriptId, name, folder, LoadJson.toJson(toStore), who);
        }
        filterAndCompleteForActiveVersion(scriptId, f);
        populateWarmupDurationFromOps(f);
        return saved;
    }

    /** Применяет baseWarmupDuration формы к операциям (если прогрев задан или явно отправлен пустым). */
    public void applyBaseWarmupToProfileOps(LoadForm f) {
        if (f == null || f.getOps() == null) {
            return;
        }
        String warmDur = f.getBaseWarmupDuration() == null ? "" : f.getBaseWarmupDuration().strip();
        if (!warmDur.isEmpty()) {
            double sec = ru.k6lab.core.k6config.ConfigDuration.parse(warmDur, -1);
            if (sec < 5 || sec > 3600) {
                throw new IllegalArgumentException("Общий прогрев: укажите длительность от 5 секунд до 1 часа (например, 2m или 30s)");
            }
            applyBaseWarmupToProfileOps(warmDur, f.getOps());
        } else if (f.isBaseConfigSubmitted()) {
            applyBaseWarmupToProfileOps("", f.getOps());
        }
    }

    /** Восстанавливает поле baseWarmupDuration формы по warmup сценариев профиля при открытии профиля. */
    public static void populateWarmupDurationFromOps(LoadForm f) {
        if (f != null && (f.getBaseWarmupDuration() == null || f.getBaseWarmupDuration().isBlank())) {
            f.setBaseWarmupDuration(extractWarmupDurationFromOps(f.getOps()));
        }
    }

    /** Сохраняет метаданные базового профиля (выбранные разделы для ручной рассылки, общий прогрев и SLA) в script.successCriteria. */
    private void saveBaseConfigToScript(Script script, LoadForm f) {
        Map<String, Object> sc = script.getSuccessCriteria() == null
                ? new java.util.LinkedHashMap<>()
                : new java.util.LinkedHashMap<>(script.getSuccessCriteria());
        sc.put("baseProfileActive", false); // автоматическая привязка профилей к базовому отключена
        if (f.isBaseConfigSubmitted() || !sc.containsKey("baseOverrideEnv")) {
            sc.put("baseOverrideEnv", f.isBaseOverrideEnv());
            sc.put("baseOverrideStop", f.isBaseOverrideStop());
            sc.put("baseOverrideSla", f.isBaseOverrideSla());
            sc.put("baseOverrideWarmup", f.isBaseOverrideWarmup());
            sc.put("baseOverrideData", f.isBaseOverrideData());
            sc.put("baseOverrideGenerators", f.isBaseOverrideGenerators());
        }
        String warmDur = f.getBaseWarmupDuration() == null ? "" : f.getBaseWarmupDuration().strip();
        if (!f.isBaseConfigSubmitted() && warmDur.isEmpty()) {
            warmDur = extractWarmupDurationFromOps(f.getOps());
        }
        if (!warmDur.isEmpty()) {
            double sec = ru.k6lab.core.k6config.ConfigDuration.parse(warmDur, -1);
            if (sec < 5 || sec > 3600) {
                throw new IllegalArgumentException("Общий прогрев: укажите длительность от 5 секунд до 1 часа (например, 2m или 30s)");
            }
            script.setWarmupSec((int) Math.round(sec));
        } else {
            script.setWarmupSec(0);
        }
        sc.put("baseWarmupDuration", warmDur);

        Map<String, Object> baseOpSla = sc.get("baseOpSla") instanceof Map<?, ?> prev
                ? new java.util.LinkedHashMap<>((Map<String, Object>) prev)
                : new java.util.LinkedHashMap<>();
        if (f.getOps() != null) {
            for (LoadForm.OpForm o : f.getOps()) {
                if (o == null || o.blank()) {
                    continue;
                }
                validateSlaOnly(o);
                Map<String, Object> slaEntry = new java.util.LinkedHashMap<>();
                slaEntry.put("slaPercentile", o.getSlaPercentile());
                slaEntry.put("slaThresholdMs", o.getSlaThresholdMs() == null ? 1000.0 : o.getSlaThresholdMs());
                slaEntry.put("maxErrorPct", o.getMaxErrorPct() == null ? 1.0 : o.getMaxErrorPct());
                slaEntry.put("failureSource", (o.getFailureSource() == null ? OperationSpec.FailureSource.HTTP : o.getFailureSource()).name());
                if (o.getName() != null && !o.getName().isBlank()) {
                    baseOpSla.put(o.getName().strip(), slaEntry);
                }
                if (o.getExecFn() != null && !o.getExecFn().isBlank()) {
                    baseOpSla.put(o.getExecFn().strip(), slaEntry);
                }
            }
        }
        sc.put("baseOpSla", baseOpSla);
        script.setSuccessCriteria(sc);
    }

    private static String extractWarmupDurationFromOps(List<LoadForm.OpForm> ops) {
        if (ops == null) {
            return "";
        }
        for (LoadForm.OpForm o : ops) {
            if (o == null || !o.isEnabled()) {
                continue;
            }
            Map<String, Object> sc = o.getScenario();
            if (sc.get("warmup") instanceof Map<?, ?> wm) {
                if (wm.get("duration") instanceof String d && !d.isBlank()) {
                    return d.strip();
                }
                if (wm.get("stages") instanceof Number n && n.intValue() > 0 && sc.get("stages") instanceof List<?> st && !st.isEmpty()) {
                    if (st.get(0) instanceof Map<?, ?> first && first.get("duration") instanceof String d && !d.isBlank()) {
                        return d.strip();
                    }
                }
            }
        }
        return "";
    }

    /**
     * Разовое ручное применение выбранных разделов базового профиля к целевому профилю.
     * Для переменных (env): обновляются и добавляются только ключи, заданные в базовом профиле —
     * дополнительные переменные целевого профиля сохраняются без изменений.
     */
    @Transactional(readOnly = true)
    public void applyBaseOverridesToProfileForm(Script script, LoadForm profileForm, boolean force) {
        if (!force) {
            return;
        }
        readBaseConfigIntoForm(script, profileForm);
        if (profileForm.isBaseOverrideGenerators()) {
            profileForm.setGeneratorCount(script.getGeneratorCount());
        }
        if (profileForm.isBaseOverrideEnv() && script.getEnv() != null && !script.getEnv().isEmpty()) {
            Map<String, String> mergedEnv = new java.util.LinkedHashMap<>(profileForm.resolveEnv());
            mergedEnv.putAll(script.getEnv());
            profileForm.setEnv(mergedEnv);
        }
        if (profileForm.isBaseOverrideStop()) {
            profileForm.setStop(LoadForm.StopForm.of(script.getStopCriteria()));
        }
        if (profileForm.isBaseOverrideData()) {
            profileForm.setDataFiles(dataRows(script.getId(), dataFiles(script.getId())));
        }
        if (profileForm.isBaseOverrideSla()) {
            applyBaseSlaToProfileOps(script, profileForm);
        }
        if (profileForm.isBaseOverrideWarmup()) {
            applyBaseWarmupToProfileOps(profileForm.getBaseWarmupDuration(), profileForm.getOps());
        }
    }

    private void applyBaseSlaToProfileOps(Script script, LoadForm profileForm) {
        applyBaseSlaToFormOps(script, profileForm);
        List<LoadOperation> savedOps = allActiveVersionOperations(script.getId());
        if (savedOps.isEmpty()) {
            return;
        }
        for (LoadForm.OpForm po : profileForm.getOps()) {
            if (po == null || po.blank()) {
                continue;
            }
            LoadOperation match = savedOps.stream()
                    .filter(bo -> bo.getName().equals(po.getName()) || bo.getExecFn().equals(po.getExecFn()))
                    .findFirst().orElse(null);
            if (match != null) {
                po.setSlaPercentile(match.getSlaPercentile());
                po.setSlaThresholdMs(match.getSlaThresholdMs());
                po.setMaxErrorPct(match.getMaxErrorPct());
                po.setFailureSource(match.getFailureSource());
            }
        }
    }

    @SuppressWarnings("unchecked")
    private static void applyBaseWarmupToProfileOps(String warmDur, List<LoadForm.OpForm> ops) {
        if (ops == null) {
            return;
        }
        String dur = warmDur == null ? "" : warmDur.strip();
        double parsedWarmSec = dur.isEmpty() ? 0 : ru.k6lab.core.k6config.ConfigDuration.parse(dur, 0);
        boolean hasExtendingRamping = false;
        if (!dur.isEmpty()) {
            for (LoadForm.OpForm o : ops) {
                if (o == null || o.blank() || !o.isEnabled()) {
                    continue;
                }
                Map<String, Object> sc = o.parseScenario();
                String ex = o.getExecutor() == null ? "" : o.getExecutor().strip();
                if (OperationSpec.isProfile(ex, sc) || !ex.startsWith("ramping-")) {
                    continue;
                }
                if (sc.get("warmup") instanceof Map<?, ?> wm) {
                    if (wm.get("stages") != null || wm.get("target") != null) {
                        hasExtendingRamping = true;
                        break;
                    }
                    double stagesDur = sumStagesDurationSec(sc.get("stages"));
                    if (stagesDur > 0 && parsedWarmSec >= stagesDur) {
                        hasExtendingRamping = true;
                        break;
                    }
                } else {
                    hasExtendingRamping = true;
                    break;
                }
            }
        }
        for (LoadForm.OpForm o : ops) {
            if (o == null || o.blank() || !o.isEnabled()) {
                continue;
            }
            Map<String, Object> sc = new java.util.LinkedHashMap<>(o.parseScenario());
            String ex = o.getExecutor() == null ? "" : o.getExecutor().strip();
            if (OperationSpec.isProfile(ex, sc)) {
                continue;
            }
            boolean isRamp = ex.startsWith("ramping-");
            if (dur.isEmpty()) {
                // прогрев отключён — убираем прогрев из сценария (при старом формате warmup: {stages: N} снимаем только эти N добавленных стадий)
                if (isRamp && sc.get("warmup") instanceof Map<?, ?> wm && wm.get("stages") instanceof Number n && n.intValue() > 0) {
                    int wn = n.intValue();
                    if (sc.get("stages") instanceof List<?> rawStages && rawStages.size() > wn) {
                        sc.put("stages", new ArrayList<>(rawStages.subList(wn, rawStages.size())));
                    }
                }
                sc.remove("warmup");
            } else if (isRamp) {
                // Храним прогрев декларативно в поле warmup, НИКОГДА не затирая пользовательские stages[1].duration в "0s"
                // и сохраняя кастомный warmup.target, если он уже задан!
                if (sc.get("warmup") instanceof Map<?, ?> wm && wm.get("stages") instanceof Number n && n.intValue() > 0) {
                    int wn = n.intValue();
                    Object legacyTarget = null;
                    if (sc.get("stages") instanceof List<?> rawStages && rawStages.size() > wn) {
                        if (rawStages.get(0) instanceof Map<?, ?> firstWarmStage) {
                            legacyTarget = firstWarmStage.get("target");
                        }
                        sc.put("stages", new ArrayList<>(rawStages.subList(wn, rawStages.size())));
                    }
                    Map<String, Object> nextWarm = new java.util.LinkedHashMap<>();
                    nextWarm.put("duration", dur);
                    nextWarm.put("target", legacyTarget instanceof Number tn && tn.doubleValue() > 0
                            ? legacyTarget : defaultWarmTarget(ex, sc.get("stages")));
                    sc.put("warmup", nextWarm);
                } else if (sc.get("warmup") instanceof Map<?, ?> wm) {
                    Map<String, Object> nextWarm = new java.util.LinkedHashMap<>();
                    nextWarm.put("duration", dur);
                    if (wm.get("target") != null) {
                        nextWarm.put("target", wm.get("target"));
                    } else {
                        double stagesDur = sumStagesDurationSec(sc.get("stages"));
                        if (stagesDur > 0 && parsedWarmSec >= stagesDur) {
                            nextWarm.put("target", defaultWarmTarget(ex, sc.get("stages")));
                        }
                    }
                    sc.put("warmup", nextWarm);
                } else {
                    Map<String, Object> nextWarm = new java.util.LinkedHashMap<>();
                    nextWarm.put("duration", dur);
                    nextWarm.put("target", defaultWarmTarget(ex, sc.get("stages")));
                    sc.put("warmup", nextWarm);
                }
            } else if ("constant-arrival-rate".equals(ex) || "constant-vus".equals(ex)) {
                boolean wasExtended = sc.get("warmup") instanceof Map<?, ?> prevWm && Boolean.TRUE.equals(prevWm.get("extend"));
                if (hasExtendingRamping || wasExtended) {
                    Map<String, Object> nextWarm = new java.util.LinkedHashMap<>();
                    nextWarm.put("duration", dur);
                    nextWarm.put("extend", true);
                    sc.put("warmup", nextWarm);
                } else {
                    sc.put("warmup", Map.of("duration", dur));
                }
            }
            o.setScenario(sc);
        }
    }

    private static long defaultWarmTarget(String executor, Object rawStages) {
        double firstTarget = executor.contains("arrival") ? 50 : 20;
        if (rawStages instanceof List<?> list) {
            for (Object item : list) {
                if (item instanceof Map<?, ?> m && m.get("target") instanceof Number tn && tn.doubleValue() > 0) {
                    firstTarget = tn.doubleValue();
                    break;
                }
            }
        }
        return Math.max(1L, Math.round(firstTarget));
    }

    private static double sumStagesDurationSec(Object rawStages) {
        double sum = 0;
        if (rawStages instanceof List<?> list) {
            for (Object item : list) {
                if (item instanceof Map<?, ?> m) {
                    sum += Math.max(0, ru.k6lab.core.k6config.ConfigDuration.seconds(m.get("duration"), 0));
                }
            }
        }
        return sum;
    }

    /** Режим рассылки разделов из базового профиля в целевые профили. */
    public enum SyncMode {
        /** Добавить новые элементы и перезаписать совпадающие, сохранив уникальные настройки целевого профиля. */
        MERGE,
        /** Полностью заменить раздел копией из базового профиля (удалив лишние ключи/правила целевого профиля). */
        REPLACE
    }

    /** Параметры адресной рассылки разделов базового профиля. targetProfileIds == null означает все профили скрипта. */
    public record BaseSyncOptions(
            boolean env,
            boolean stop,
            boolean sla,
            boolean warmup,
            boolean data,
            boolean generators,
            SyncMode mode,
            List<Long> targetProfileIds
    ) {
        public boolean hasAnySection() {
            return env || stop || sla || warmup || data || generators;
        }
    }

    /** Итог адресной рассылки базовых разделов в профили: число обновлённых профилей и причины пропусков по несовместимым профилям. */
    public record SyncResult(int updated, List<String> errors) {
    }

    /** Прописывает базовые параметры скрипта напрямую во все сохранённые профили скрипта (в режиме слияния по умолчанию). */
    public int syncBaseToAllProfiles(Long scriptId, String user) {
        return syncBaseToAllProfilesDetailed(scriptId, user).updated();
    }

    public SyncResult syncBaseToAllProfilesDetailed(Long scriptId, String user) {
        Script script = scripts.get(scriptId);
        LoadForm f = toForm(scriptId);
        readBaseConfigIntoForm(script, f);
        BaseSyncOptions opts = new BaseSyncOptions(
                f.isBaseOverrideEnv(),
                f.isBaseOverrideStop(),
                f.isBaseOverrideSla(),
                f.isBaseOverrideWarmup(),
                f.isBaseOverrideData(),
                f.isBaseOverrideGenerators(),
                SyncMode.MERGE,
                null
        );
        return syncBaseToProfilesDetailed(scriptId, null, opts, user);
    }

    /**
     * Адресная рассылка выбранных разделов базового профиля во все или выбранные профили
     * с поддержкой режимов {@link SyncMode#MERGE} («добавить с перезаписью существующих») и {@link SyncMode#REPLACE} («заменить полностью»).
     */
    public int syncBaseToProfiles(Long scriptId, LoadForm submittedBaseForm, BaseSyncOptions opts, String user) {
        return syncBaseToProfilesDetailed(scriptId, submittedBaseForm, opts, user).updated();
    }

    public SyncResult syncBaseToProfilesDetailed(Long scriptId, LoadForm submittedBaseForm, BaseSyncOptions opts, String user) {
        if (opts == null || !opts.hasAnySection()) {
            throw new IllegalArgumentException("Выберите хотя бы один раздел для отправки в профили");
        }
        if (opts.targetProfileIds() != null && opts.targetProfileIds().isEmpty()) {
            throw new IllegalArgumentException("Выберите хотя бы один целевой профиль");
        }
        Script script = scripts.get(scriptId);
        ScriptVersion latest = scripts.latest(scriptId).orElse(null);
        SyncMode mode = opts.mode() == null ? SyncMode.MERGE : opts.mode();
        Set<Long> filterIds = opts.targetProfileIds() == null ? null : new HashSet<>(opts.targetProfileIds());

        List<LoadForm.OpForm> sourceOps = submittedBaseForm != null && submittedBaseForm.getOps() != null
                ? submittedBaseForm.getOps()
                : toForm(scriptId).getOps();

        String warmDur;
        if (submittedBaseForm != null && submittedBaseForm.getBaseWarmupDuration() != null) {
            warmDur = submittedBaseForm.getBaseWarmupDuration().strip();
        } else if (script.getSuccessCriteria() != null && script.getSuccessCriteria().get("baseWarmupDuration") instanceof String ws) {
            warmDur = ws.strip();
        } else {
            warmDur = extractWarmupDurationFromOps(sourceOps);
        }
        if (opts.warmup() && !warmDur.isEmpty()) {
            double warmSec = ru.k6lab.core.k6config.ConfigDuration.parse(warmDur, -1);
            if (!Double.isFinite(warmSec) || warmSec < 5 || warmSec > 3600) {
                throw new IllegalArgumentException("Общий прогрев: укажите длительность от 5 секунд до 1 часа (например, 2m или 30s)");
            }
        }

        List<LoadForm.DataForm> baseDataRows = opts.data() ? dataRows(scriptId, dataFiles(scriptId)) : List.of();
        String who = user == null || user.isBlank() ? "system" : user;
        int updated = 0;
        List<String> syncErrors = new ArrayList<>();

        for (var p : profiles.list(scriptId)) {
            if (filterIds != null && !filterIds.contains(p.id())) {
                continue;
            }
            try {
                LoadForm pf = LoadJson.fromJson(p.data());
                applySelectedSectionsToProfile(script, sourceOps, warmDur, baseDataRows, pf, opts, mode);
                // Валидируем профиль целиком перед записью в БД, чтобы не испортить профиль несовместимым прогревом/параметрами
                build(script, latest, pf, false);
                String updatedJson = LoadJson.toJson(pf);
                if (requiresNewTx != null) {
                    requiresNewTx.executeWithoutResult(st -> profiles.updateById(scriptId, p.id(), p.name(), p.folder(), updatedJson, who));
                } else {
                    profiles.updateById(scriptId, p.id(), p.name(), p.folder(), updatedJson, who);
                }
                updated++;
            } catch (RuntimeException e) {
                String errMsg = "«" + p.name() + "»: " + e.getMessage();
                syncErrors.add(errMsg);
                org.slf4j.LoggerFactory.getLogger(LoadService.class)
                        .warn("Скрипт {}: не удалось синхронизировать базовые параметры в профиль {}: {}", scriptId, errMsg, e.toString());
            }
        }
        audit.record("script.load_sync_profiles", "script", scriptId, Map.of(
                "updated", updated,
                "errors", syncErrors.size(),
                "mode", mode.name(),
                "targeted", filterIds != null
        ));
        return new SyncResult(updated, List.copyOf(syncErrors));
    }

    private void applySelectedSectionsToProfile(Script script,
                                                List<LoadForm.OpForm> baseOps,
                                                String baseWarmupDur,
                                                List<LoadForm.DataForm> baseDataRows,
                                                LoadForm pf,
                                                BaseSyncOptions opts,
                                                SyncMode mode) {
        if (opts.generators()) {
            pf.setGeneratorCount(script.getGeneratorCount());
        }

        if (opts.env()) {
            Map<String, String> baseEnv = script.getEnv() == null ? Map.of() : script.getEnv();
            if (mode == SyncMode.REPLACE) {
                pf.setEnv(baseEnv);
            } else {
                Map<String, String> mergedEnv = new java.util.LinkedHashMap<>(pf.resolveEnv());
                mergedEnv.putAll(baseEnv);
                pf.setEnv(mergedEnv);
            }
        }

        if (opts.stop()) {
            LoadForm.StopForm baseStop = LoadForm.StopForm.of(script.getStopCriteria());
            if (mode == SyncMode.REPLACE || pf.getStop() == null) {
                pf.setStop(baseStop);
            } else {
                LoadForm.StopForm cur = pf.getStop();
                cur.setRateEnabled(baseStop.isRateEnabled());
                cur.setMinRatePct(baseStop.getMinRatePct());
                cur.setDroppedEnabled(baseStop.isDroppedEnabled());
                cur.setMaxDroppedPct(baseStop.getMaxDroppedPct());
                cur.setErrorsEnabled(baseStop.isErrorsEnabled());
                cur.setPercentileEnabled(baseStop.isPercentileEnabled());
                cur.setSlaMultiplier(baseStop.getSlaMultiplier());
                cur.setConsecutive(baseStop.getConsecutive());
                cur.setWindowSec(baseStop.getWindowSec());
                cur.setExtraStepOnMaxSearch(baseStop.isExtraStepOnMaxSearch());

                List<LoadForm.CustomCheckForm> mergedChecks = new ArrayList<>();
                if (cur.getCustomChecks() != null) {
                    for (LoadForm.CustomCheckForm ex : cur.getCustomChecks()) {
                        if (ex != null && !ex.blank()) {
                            mergedChecks.add(ex);
                        }
                    }
                }
                if (baseStop.getCustomChecks() != null) {
                    for (LoadForm.CustomCheckForm bc : baseStop.getCustomChecks()) {
                        if (bc == null || bc.blank()) {
                            continue;
                        }
                        String bName = bc.getName() == null ? "" : bc.getName().strip().toLowerCase();
                        String bQuery = bc.getPromql() == null ? "" : bc.getPromql().strip();
                        int matchIdx = -1;
                        for (int i = 0; i < mergedChecks.size(); i++) {
                            LoadForm.CustomCheckForm item = mergedChecks.get(i);
                            String iName = item.getName() == null ? "" : item.getName().strip().toLowerCase();
                            String iQuery = item.getPromql() == null ? "" : item.getPromql().strip();
                            if ((!bName.isEmpty() && bName.equals(iName))
                                    || (bName.isEmpty() && !bQuery.isEmpty() && bQuery.equals(iQuery))) {
                                matchIdx = i;
                                break;
                            }
                        }
                        LoadForm.CustomCheckForm copy = LoadForm.CustomCheckForm.of(bc.toSpec());
                        if (matchIdx >= 0) {
                            mergedChecks.set(matchIdx, copy);
                        } else {
                            mergedChecks.add(copy);
                        }
                    }
                }
                cur.setCustomChecks(mergedChecks);
            }
        }

        if (opts.sla()) {
            completeWithScriptFunctions(script.getId(), pf);
            applySlaWithMode(script, baseOps, pf, mode);
        }

        if (opts.warmup()) {
            applyBaseWarmupToProfileOps(baseWarmupDur, pf.getOps());
        }

        if (opts.data()) {
            if (mode == SyncMode.REPLACE || pf.getDataFiles() == null || pf.getDataFiles().isEmpty()) {
                pf.setDataFiles(new ArrayList<>(baseDataRows));
            } else {
                Map<String, LoadForm.DataForm> byPath = new java.util.LinkedHashMap<>();
                for (LoadForm.DataForm existing : pf.getDataFiles()) {
                    if (existing != null && existing.getPath() != null) {
                        byPath.put(existing.getPath(), existing);
                    }
                }
                for (LoadForm.DataForm bd : baseDataRows) {
                    if (bd != null && bd.getPath() != null) {
                        byPath.put(bd.getPath(), bd);
                    }
                }
                pf.setDataFiles(new ArrayList<>(byPath.values()));
            }
        }
    }

    private void applySlaWithMode(Script script, List<LoadForm.OpForm> baseOps, LoadForm pf, SyncMode mode) {
        if (pf.getOps() == null || pf.getOps().isEmpty()) {
            return;
        }
        List<LoadForm.OpForm> effectiveSource = baseOps == null ? List.of()
                : baseOps.stream().filter(o -> o != null && !o.blank()).toList();

        if (mode == SyncMode.REPLACE) {
            applyBaseSlaToFormOps(script, pf);
        }
        Map<?, ?> storedBaseSla = script.getSuccessCriteria() != null && script.getSuccessCriteria().get("baseOpSla") instanceof Map<?, ?> m
                ? m : Map.of();

        for (LoadForm.OpForm po : pf.getOps()) {
            if (po == null || po.blank()) {
                continue;
            }
            String pName = po.getName() == null ? "" : po.getName().strip();
            String pFn = po.getExecFn() == null ? "" : po.getExecFn().strip();
            LoadForm.OpForm match = effectiveSource.stream()
                    .filter(bo -> {
                        String bName = bo.getName() == null ? "" : bo.getName().strip();
                        if (!bName.isEmpty() && bName.equals(pName)) {
                            return true;
                        }
                        String bFn = bo.getExecFn() == null ? "" : bo.getExecFn().strip();
                        return !bFn.isEmpty() && bFn.equals(pFn);
                    })
                    .findFirst()
                    .orElse(null);

            if (match != null) {
                po.setSlaPercentile(match.getSlaPercentile());
                po.setSlaThresholdMs(match.getSlaThresholdMs() == null ? 1000.0 : match.getSlaThresholdMs());
                po.setMaxErrorPct(match.getMaxErrorPct() == null ? 1.0 : match.getMaxErrorPct());
                po.setFailureSource(match.getFailureSource() == null ? OperationSpec.FailureSource.HTTP : match.getFailureSource());
            } else if (mode == SyncMode.REPLACE) {
                boolean fromBaseMap = (!pName.isEmpty() && storedBaseSla.get(pName) instanceof Map<?, ?>)
                        || (!pFn.isEmpty() && storedBaseSla.get(pFn) instanceof Map<?, ?>);
                if (!fromBaseMap) {
                    po.setSlaPercentile(95);
                    po.setSlaThresholdMs(1000.0);
                    po.setMaxErrorPct(1.0);
                    po.setFailureSource(OperationSpec.FailureSource.HTTP);
                }
            }
        }
    }

    /** Проверяет форму нагрузки и собирает из неё операции, переменные и режимы файлов данных, ничего не сохраняя (общая часть сохранения и запуска по профилю). */
    @Transactional(readOnly = true)
    public BuiltLoad build(Long scriptId, LoadForm f) {
        return build(scriptId, f, false);
    }

    @Transactional(readOnly = true)
    public BuiltLoad build(Long scriptId, LoadForm f, boolean allowEmptyOps) {
        return build(scripts.get(scriptId), scripts.latest(scriptId).orElse(null), f, allowEmptyOps);
    }

    @Transactional(readOnly = true)
    public BuiltLoad build(Script script, ScriptVersion latestVersion, LoadForm f, boolean allowEmptyOps) {
        Long scriptId = script.getId();
        if (!Double.isFinite(f.getLevelPct()) || f.getLevelPct() <= 0) {
            throw new IllegalArgumentException("Уровень нагрузки должен быть больше 0");
        }
        if (f.getRampSec() < 0 || f.getRampSec() > 86_400) {
            throw new IllegalArgumentException("Разгон не может быть отрицательным");
        }
        if (!Double.isFinite(f.getHoldMinutes()) || f.getHoldMinutes() > MAX_HOLD_MINUTES) {
            throw new IllegalArgumentException("Длительность удержания: от 1 секунды до 30 суток (43200 минут)");
        }
        long holdSecLong = Math.round(f.getHoldMinutes() * 60.0);
        if (holdSecLong < 1 || holdSecLong > 43_200L * 60L) {
            throw new IllegalArgumentException("Длительность должна быть не меньше секунды");
        }
        int holdSec = (int) holdSecLong;
        Map<String, String> env = f.resolveEnv();
        Set<String> refSecrets = SecretService.referencedNames(env);
        if (!refSecrets.isEmpty()) {
            secrets.requireExist(refSecrets);
        }
        int effGeneratorCount = f.getGeneratorCount() != null && f.getGeneratorCount() >= 1
                ? f.getGeneratorCount()
                : Math.max(1, script.getGeneratorCount());

        Set<String> names = new HashSet<>();
        List<LoadOperation> built = new ArrayList<>();
        for (LoadForm.OpForm o : f.getOps()) {
            if (o == null || o.blank() || !o.isEnabled()) {
                continue; // выключенная операция в нагрузке не участвует и не хранится
            }
            validateOp(o, names);
            String executor = o.getExecutor() == null || o.getExecutor().isBlank() ? OperationSpec.PROFILE_EXECUTOR : o.getExecutor().trim();
            Map<String, Object> scenario = o.parseScenario();
            double rate = o.getRatePerSec() == null ? 0 : o.getRatePerSec();
            if (OperationSpec.isProfile(executor, scenario)) {
                // режим «по профилю» больше не поддерживается: операция с оп/с становится constant-arrival-rate (уровень и удержание из формы/конфига)
                if (rate <= 0) {
                    continue;
                }
                var converted = ru.k6lab.core.k6config.ProfileConverter.toConstantArrivalRate(rate, f.getLevelPct(), holdSec,
                        o.getExpectedDurationSec() == null ? 0.3 : o.getExpectedDurationSec(), effGeneratorCount, scenario);
                executor = "constant-arrival-rate";
                scenario = converted.scenario();
                rate = converted.ratePerSec();
            } else {
                rate = effectiveRate(executor, scenario);
            }
            LoadOperation op = new LoadOperation();
            op.setScriptId(scriptId);
            op.setPosition(built.size());
            op.setName(o.getName().trim());
            op.setExecFn(o.getExecFn().trim());
            op.setRatePerSec(rate);
            op.setExpectedDurationSec(o.getExpectedDurationSec() == null ? 0.3 : o.getExpectedDurationSec());
            op.setSlaPercentile(o.getSlaPercentile());
            op.setSlaThresholdMs(o.getSlaThresholdMs() == null ? 1000 : o.getSlaThresholdMs());
            op.setMaxErrorPct(o.getMaxErrorPct() == null ? 1 : o.getMaxErrorPct());
            op.setFailureSource(o.getFailureSource() == null ? OperationSpec.FailureSource.HTTP : o.getFailureSource());
            op.setExecutor(executor);
            op.setScenario(scenario);
            built.add(op);
        }
        for (LoadOperation b : built) {
            ru.k6lab.core.k6config.K6ConfigGenerator.validateExecutor(b.toSpec()); // поля сценария - сразу при сохранении
        }
        if (built.isEmpty() && !allowEmptyOps) {
            throw new IllegalArgumentException("Включите хотя бы одну операцию");
        }
        // режимы тестовых данных: только файлы данных последней версии
        List<ScriptDataFile> data = new ArrayList<>();
        Set<String> dataPaths = new HashSet<>();
        if (latestVersion != null) {
            latestVersion.getFiles().stream().filter(x -> x.kind().equals("DATA")).forEach(x -> dataPaths.add(x.path()));
        }
        for (LoadForm.DataForm d : f.getDataFiles()) {
            if (d == null || d.getPath() == null || !dataPaths.contains(d.getPath())) {
                continue;
            }
            ScriptDataFile df = new ScriptDataFile();
            df.setScriptId(scriptId);
            df.setPath(d.getPath());
            df.setMode(d.getMode() == null ? ScriptDataFile.Mode.SHARED : d.getMode());
            df.setHasHeader(d.isHasHeader());
            df.setConsumed(d.isConsumed());
            data.add(df);
        }
        LoadForm.StopForm stopForm = f.getStop() == null ? new LoadForm.StopForm() : f.getStop();
        stopForm.validate();
        return new BuiltLoad(built, env, data, null, stopForm.toMap());
    }

    /** Нагрузка из сохранённого профиля скрипта для запуска (операции, переменные, файлы данных); профиль полностью независим от базовой нагрузки. */
    @Transactional(readOnly = true)
    public BuiltLoad fromProfile(Long scriptId, Long profileId) {
        var p = profiles.find(scriptId, profileId).orElseThrow(() -> new IllegalArgumentException("Профиль нагрузки не найден (возможно, удалён)"));
        return fromProfile(scriptId, p);
    }

    /** Собирает нагрузку из уже загруженного объекта профиля без повторного SELECT из load_profile (убирает N+1 в runInit). */
    @Transactional(readOnly = true)
    public BuiltLoad fromProfile(Long scriptId, LoadProfileStore.Profile p) {
        return fromProfile(scripts.get(scriptId), scripts.latest(scriptId).orElse(null), p);
    }

    @Transactional(readOnly = true)
    public BuiltLoad fromProfile(Script script, ScriptVersion latestVersion, LoadProfileStore.Profile p) {
        try {
            LoadForm pf = LoadJson.fromJson(p.data());
            BuiltLoad b = build(script, latestVersion, pf, false);
            return new BuiltLoad(b.ops(), b.env(), b.dataFiles(), p.name(), b.stop());
        } catch (IllegalArgumentException | IllegalStateException e) {
            throw new IllegalArgumentException("Профиль «" + p.name() + "»: " + e.getMessage());
        }
    }

    private static final com.fasterxml.jackson.databind.ObjectMapper INSPECT_MAPPER = new com.fasterxml.jackson.databind.ObjectMapper();
    private static final Pattern SECRET_REF = Pattern.compile("\\$\\{secret:[^}]+}");

    /**
     * Создаёт в рабочем каталоге {@code dir} временную обёртку entrypoint для {@code k6 inspect --execution-requirements},
     * подставляющую переменные окружения профиля/скрипта в {@code __ENV} до инициализации пользовательского модуля
     * (ссылки {@code ${secret:...}} заменяются безопасной заглушкой без расшифровки секретов).
     */
    public static String prepareInspectEntrypoint(java.nio.file.Path dir, ScriptVersion version, Map<String, String> rawEnv)
            throws java.io.IOException {
        String entry = version.getEntrypoint();
        if (rawEnv == null || rawEnv.isEmpty()) {
            return entry;
        }
        Map<String, String> safeEnv = new java.util.LinkedHashMap<>();
        rawEnv.forEach((k, v) -> {
            if (k != null && !k.isBlank()) {
                String val = v == null ? "" : SECRET_REF.matcher(v).replaceAll("placeholder");
                safeEnv.put(k.strip(), val);
            }
        });
        if (safeEnv.isEmpty()) {
            return entry;
        }
        java.nio.file.Path adminDir = dir.resolve("__admin");
        java.nio.file.Files.createDirectories(adminDir);
        String envJson = INSPECT_MAPPER.writeValueAsString(safeEnv);
        java.nio.file.Files.writeString(adminDir.resolve("__k6lab_inspect_env.js"),
                "if (typeof __ENV === 'object' && __ENV !== null) { Object.assign(__ENV, " + envJson + "); }\n",
                java.nio.charset.StandardCharsets.UTF_8);
        String rel = "../" + entry.replace('\\', '/');
        String q = rel.replace("\\", "\\\\").replace("'", "\\'");
        StringBuilder wrapper = new StringBuilder();
        wrapper.append("import './__k6lab_inspect_env.js';\n");
        wrapper.append("export * from '").append(q).append("';\n");
        if (version.operationNames().contains("default")) {
            wrapper.append("export { default } from '").append(q).append("';\n");
        }
        java.nio.file.Files.writeString(adminDir.resolve("__k6lab_inspect_entry.js"),
                wrapper.toString(), java.nio.charset.StandardCharsets.UTF_8);
        return "__admin/__k6lab_inspect_entry.js";
    }

    /** Названия включённых операций каждого профиля скрипта (только функции, присутствующие в активной версии скрипта). */
    @Transactional(readOnly = true)
    public Map<Long, List<String>> profileOperationNames(Long scriptId) {
        Set<String> available = scripts.latest(scriptId).map(v -> (Set<String>) new HashSet<>(v.operationNames())).orElse(null);
        Map<Long, List<String>> out = new java.util.LinkedHashMap<>();
        for (var p : profiles.list(scriptId)) {
            try {
                out.put(p.id(), LoadJson.fromJson(p.data()).getOps().stream()
                        .filter(LoadForm.OpForm::isEnabled)
                        .filter(o -> !o.blank())
                        .filter(o -> available == null || (o.getExecFn() != null && available.contains(o.getExecFn().trim())))
                        .map(LoadForm.OpForm::getName).toList());
            } catch (IllegalArgumentException e) {
                out.put(p.id(), List.of());
            }
        }
        return out;
    }

    /** Переменные каждого профиля текстом KEY=VALUE (для подстановки в форму планирования). */
    @Transactional(readOnly = true)
    public Map<Long, String> profileEnvText(Long scriptId) {
        Map<Long, String> out = new java.util.LinkedHashMap<>();
        for (var p : profiles.list(scriptId)) {
            try {
                LoadForm pf = LoadJson.fromJson(p.data());
                String t = pf.getEnvText();
                out.put(p.id(), t == null ? "" : t);
            } catch (IllegalArgumentException e) {
                out.put(p.id(), "");
            }
        }
        return out;
    }

    /** Сохранённое число генераторов профиля (null, если в профиле не задано или профиль повреждён). */
    @Transactional(readOnly = true)
    public Integer profileGeneratorCount(Long scriptId, Long profileId) {
        if (scriptId == null || profileId == null) {
            return null;
        }
        return profiles.find(scriptId, profileId).map(LoadService::profileGeneratorCount).orElse(null);
    }

    public static Integer profileGeneratorCount(LoadProfileStore.Profile p) {
        if (p == null) {
            return null;
        }
        try {
            Integer gc = LoadJson.fromJson(p.data()).getGeneratorCount();
            return gc != null && gc >= 1 ? gc : null;
        } catch (RuntimeException e) {
            return null;
        }
    }

    /** Интенсивность в оп/с для constant-arrival-rate и пиковая по стадиям для ramping-arrival-rate; для остальных исполнителей плана по оп/с нет. */
    static double effectiveRate(String executor, Map<String, Object> scenario) {
        if (scenario == null) {
            return 0;
        }
        double unit = ru.k6lab.core.k6config.ConfigDuration.seconds(scenario.getOrDefault("timeUnit", "1s"), 1);
        if (!Double.isFinite(unit) || unit <= 0) {
            return 0;
        }
        if ("constant-arrival-rate".equals(executor) && scenario.get("rate") instanceof Number n) {
            double r = n.doubleValue() / unit;
            return Double.isFinite(r) ? Math.max(0, r) : 0;
        }
        if ("ramping-arrival-rate".equals(executor)) {
            double peak = scenario.get("startRate") instanceof Number sr && Double.isFinite(sr.doubleValue()) ? sr.doubleValue() : 0.0;
            if (scenario.get("stages") instanceof Iterable<?> stages) {
                for (Object item : stages) {
                    if (item instanceof Map<?, ?> st && st.get("target") instanceof Number tn && Double.isFinite(tn.doubleValue())) {
                        peak = Math.max(peak, tn.doubleValue());
                    } else if (item instanceof Map<?, ?> st && st.get("target") != null) {
                        try {
                            double parsed = Double.parseDouble(String.valueOf(st.get("target")).trim());
                            if (Double.isFinite(parsed)) {
                                peak = Math.max(peak, parsed);
                            }
                        } catch (NumberFormatException ignored) {
                        }
                    }
                }
            }
            double r = peak / unit;
            return Double.isFinite(r) ? Math.max(0, r) : 0;
        }
        return 0;
    }

    private static void validateSlaOnly(LoadForm.OpForm o) {
        String label = o.getName() == null ? (o.getExecFn() == null ? "?" : o.getExecFn()) : o.getName();
        if (o.getSlaPercentile() != 90 && o.getSlaPercentile() != 95 && o.getSlaPercentile() != 99) {
            throw new IllegalArgumentException("Операция «" + label + "»: перцентиль SLA - 90, 95 или 99");
        }
        if (o.getSlaThresholdMs() != null && (!Double.isFinite(o.getSlaThresholdMs()) || o.getSlaThresholdMs() <= 0)) {
            throw new IllegalArgumentException("Операция «" + label + "»: порог времени ответа должен быть больше 0");
        }
        if (o.getMaxErrorPct() != null && (!Double.isFinite(o.getMaxErrorPct()) || o.getMaxErrorPct() < 0 || o.getMaxErrorPct() > 100)) {
            throw new IllegalArgumentException("Операция «" + label + "»: допустимый % ошибок - от 0 до 100");
        }
    }

    private static void validateOp(LoadForm.OpForm o, Set<String> names) {
        String label = o.getName() == null ? "?" : o.getName();
        if (o.getName() == null || !OP_NAME.matcher(o.getName().trim()).matches()) {
            throw new IllegalArgumentException("Операция «" + label + "»: имя - латиница, цифры, _ и - (до 64 символов)");
        }
        if (!names.add(o.getName().trim())) {
            throw new IllegalArgumentException("Имя операции «" + label + "» повторяется");
        }
        if (o.getExecFn() == null || !FN_NAME.matcher(o.getExecFn().trim()).matches()) {
            throw new IllegalArgumentException("Операция «" + label + "»: укажите функцию скрипта (имя экспортируемой функции)");
        }
        String ex = o.getExecutor() == null || o.getExecutor().isBlank() ? OperationSpec.PROFILE_EXECUTOR : o.getExecutor().trim();
        if (!ru.k6lab.core.k6config.K6ConfigGenerator.executors().contains(ex)) {
            throw new IllegalArgumentException("Операция «" + label + "»: неизвестный исполнитель «" + ex + "». Допустимые: "
                    + String.join(", ", ru.k6lab.core.k6config.K6ConfigGenerator.executors()));
        }
        o.parseScenario(); // ошибка в JSON параметров - сразу понятным сообщением
        if (o.getSlaPercentile() != 90 && o.getSlaPercentile() != 95 && o.getSlaPercentile() != 99) {
            throw new IllegalArgumentException("Операция «" + label + "»: перцентиль SLA - 90, 95 или 99");
        }
        if (o.getSlaThresholdMs() != null && (!Double.isFinite(o.getSlaThresholdMs()) || o.getSlaThresholdMs() <= 0)) {
            throw new IllegalArgumentException("Операция «" + label + "»: порог времени ответа должен быть больше 0");
        }
        if (o.getMaxErrorPct() != null && (!Double.isFinite(o.getMaxErrorPct()) || o.getMaxErrorPct() < 0 || o.getMaxErrorPct() > 100)) {
            throw new IllegalArgumentException("Операция «" + label + "»: допустимый % ошибок - от 0 до 100");
        }
        if (o.getExpectedDurationSec() != null && (!Double.isFinite(o.getExpectedDurationSec()) || o.getExpectedDurationSec() <= 0)) {
            throw new IllegalArgumentException("Операция «" + label + "»: ожидаемая длительность должна быть больше 0");
        }
        if (o.getRatePerSec() != null && (!Double.isFinite(o.getRatePerSec()) || o.getRatePerSec() < 0)) {
            throw new IllegalArgumentException("Операция «" + label + "»: интенсивность не может быть отрицательной");
        }
    }
}
