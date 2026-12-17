package ru.k6lab.server.load;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.springframework.stereotype.Service;
import ru.k6lab.server.script.Script;
import ru.k6lab.server.script.ScriptService;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * Импорт и экспорт профилей нагрузки в JSON. Формат: массив или {"profiles": [...]}; элемент - конфиг нагрузки
 * (тот же JSON, что у «Нагрузка» - «JSON»: operations, env, dataFiles, stop...) плюс "name" - имя профиля
 * и, при общем импорте, "script" - имя скрипта. Профиль с существующим именем обновляется.
 * Всё или ничего: сначала проверяются все профили, сохраняются только если ошибок нет.
 */
@Service
public class ProfileImportService {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    public record Imported(long scriptId, String script, long profileId, String name, boolean updated) {
    }

    private final LoadService load;
    private final LoadProfileStore profiles;
    private final ScriptService scripts;
    private final RunPlanner planner;
    private final org.springframework.transaction.support.TransactionTemplate tx;

    public ProfileImportService(LoadService load, LoadProfileStore profiles, ScriptService scripts, RunPlanner planner) {
        this(load, profiles, scripts, planner, null);
    }

    @org.springframework.beans.factory.annotation.Autowired
    public ProfileImportService(LoadService load, LoadProfileStore profiles, ScriptService scripts, RunPlanner planner,
                                org.springframework.transaction.PlatformTransactionManager txm) {
        this.planner = planner;
        this.load = load;
        this.profiles = profiles;
        this.scripts = scripts;
        this.tx = txm != null ? new org.springframework.transaction.support.TransactionTemplate(txm) : null;
    }

    private record Ready(Script script, String name, String folder, String data) {
    }

    private record ScriptCtx(Script script, ru.k6lab.server.script.ScriptVersion latest,
                             List<LoadOperation> baseActiveOps,
                             java.util.Map<String, LoadProfileStore.Profile> existingByName) {
    }

    private ScriptCtx loadScriptCtx(Script s) {
        var latest = scripts.latest(s.getId()).orElse(null);
        List<LoadOperation> baseActiveOps = load.activeOf(latest, load.operations(s.getId())).stream()
                .filter(LoadOperation::isEnabled)
                .toList();
        java.util.Map<String, LoadProfileStore.Profile> existingByName = new java.util.LinkedHashMap<>();
        for (var p : profiles.list(s.getId())) {
            existingByName.put(p.name(), p);
        }
        return new ScriptCtx(s, latest, baseActiveOps, existingByName);
    }

    /** scriptId != null - профили этого скрипта (поле script в JSON не нужно); null - скрипт берётся из поля script каждого профиля. */
    public List<Imported> importProfiles(Long scriptId, String json, String user) {
        JsonNode root;
        try {
            root = MAPPER.readTree(json == null ? "" : json);
        } catch (JsonProcessingException e) {
            throw new IllegalArgumentException("Некорректный JSON: " + e.getOriginalMessage());
        }
        JsonNode list = root == null ? null : root.isArray() ? root : root.path("profiles");
        if (list == null || !list.isArray() || list.isEmpty()) {
            throw new IllegalArgumentException("Ожидается непустой массив профилей или объект {\"profiles\": [...]}");
        }
        Script fixed = scriptId == null ? null : scripts.get(scriptId);
        java.util.Map<String, Script> scriptsByName = new java.util.LinkedHashMap<>();
        if (fixed == null) {
            for (Script s : scripts.list()) {
                scriptsByName.put(s.getName(), s);
            }
        }
        java.util.Map<Long, ScriptCtx> ctxByScript = new java.util.LinkedHashMap<>();
        if (fixed != null) {
            ctxByScript.put(fixed.getId(), loadScriptCtx(fixed));
        }
        List<Ready> ready = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        int n = 0;
        for (JsonNode item : list) {
            n++;
            try {
                ready.add(prepare(item, fixed, scriptsByName, ctxByScript));
            } catch (IllegalArgumentException | IllegalStateException e) {
                throw new IllegalArgumentException("Профиль №" + n + ": " + e.getMessage(), e);
            }
            Ready r = ready.get(ready.size() - 1);
            if (!seen.add(r.script().getId() + "/" + r.name())) {
                throw new IllegalArgumentException("Профиль №" + n + ": имя «" + r.name() + "» повторяется для скрипта «" + r.script().getName() + "»");
            }
        }
        java.util.function.Supplier<List<Imported>> persistAll = () -> {
            List<Imported> out = new ArrayList<>(ready.size());
            for (Ready r : ready) {
                var saved = profiles.save(r.script().getId(), r.name(), r.folder(), r.data(), user);
                out.add(new Imported(r.script().getId(), r.script().getName(), saved.id(), r.name(), saved.updated()));
            }
            return out;
        };
        return tx != null ? tx.execute(st -> persistAll.get()) : persistAll.get();
    }

    private Ready prepare(JsonNode item, Script fixed, java.util.Map<String, Script> scriptsByName,
                          java.util.Map<Long, ScriptCtx> ctxByScript) {
        if (!(item instanceof ObjectNode obj)) {
            throw new IllegalArgumentException("профиль должен быть JSON-объектом");
        }
        ObjectNode cfg = obj.deepCopy();
        String name = cfg.path("name").asText("").strip();
        cfg.remove("name");
        String folder = cfg.has("folder") ? LoadProfileStore.normalizeFolder(cfg.path("folder").asText("")) : null;
        cfg.remove("folder");
        String scriptName = cfg.path("script").asText("").strip();
        cfg.remove("script");
        if (name.isEmpty() || name.length() > 120) {
            throw new IllegalArgumentException("name: от 1 до 120 символов");
        }
        Script script = fixed;
        if (script == null) {
            if (scriptName.isEmpty()) {
                throw new IllegalArgumentException("не указан script (имя скрипта)");
            }
            script = scriptsByName.get(scriptName);
            if (script == null) {
                throw new IllegalArgumentException("скрипт «" + scriptName + "» не найден");
            }
        }
        final Script resolvedScript = script;
        ScriptCtx sc = ctxByScript.computeIfAbsent(resolvedScript.getId(), id -> loadScriptCtx(resolvedScript));
        LoadForm f = LoadJson.fromJson(cfg.toString());
        f.getOps().removeIf(LoadForm.OpForm::blank);
        f.getOps().forEach(LoadForm.OpForm::parseScenario);
        if (f.getOps().stream().noneMatch(LoadForm.OpForm::isEnabled)) {
            throw new IllegalArgumentException("«" + name + "»: нет включённых операций");
        }
        load.completeWithScriptFunctions(sc.latest(), f);
        requireFunctionsExist(resolvedScript, sc.latest(), f, name);
        try {
            // полная проверка как при запуске и планировании (в том числе что функции операций есть в скрипте):
            // ошибку видно при импорте, а не в назначенный час
            var built = load.build(resolvedScript, sc.latest(), f, false);
            int effGens = f.getGeneratorCount() != null && f.getGeneratorCount() >= 1
                    ? f.getGeneratorCount()
                    : Math.max(1, resolvedScript.getGeneratorCount());
            RunPlan plan = planner.plan(resolvedScript, sc.latest(), sc.baseActiveOps(), effGens, built);
            if (!plan.ok()) {
                throw new IllegalArgumentException(String.join("; ", plan.errors()));
            }
        } catch (IllegalArgumentException | IllegalStateException e) {
            throw new IllegalArgumentException("«" + name + "»: " + e.getMessage());
        }
        LoadProfileStore.Profile existing = sc.existingByName().get(name);
        LoadForm toPersist = existing != null
                ? load.withPreservedInactiveProfileOps(sc.latest(), existing, f)
                : f;
        return new Ready(resolvedScript, name, folder, LoadJson.toJson(toPersist));
    }

    /**
     * Функции операций должны быть в последней версии скрипта. Без этой проверки, если не нашлась ни одна функция, сервер писал бы общее
     * «Не описана нагрузка»; здесь называем ненайденные функции и перечисляем доступные.
     */
    private void requireFunctionsExist(Script script, ru.k6lab.server.script.ScriptVersion version, LoadForm f, String profile) {
        if (version == null) {
            return;
        }
        java.util.Set<String> available = scripts.operationNames(version);
        List<String> missing = f.getOps().stream().filter(LoadForm.OpForm::isEnabled)
                .map(o -> o.getExecFn() == null ? "" : o.getExecFn().trim()).filter(fn -> !fn.isEmpty() && !available.contains(fn)).distinct().toList();
        if (!missing.isEmpty()) {
            throw new IllegalArgumentException("«" + profile + "»: в скрипте «" + script.getName() + "» (v" + version.getNumber() + ") нет функции "
                    + String.join(", ", missing) + ". Доступные функции: " + (available.isEmpty() ? "нет" : String.join(", ", available)));
        }
    }

    /** Профили скрипта в формате импорта (для переноса между стендами и правки руками). */
    public String export(Long scriptId) {
        try {
            var arr = MAPPER.createArrayNode();
            for (var p : profiles.list(scriptId)) {
                ObjectNode n = MAPPER.createObjectNode();
                n.put("name", p.name());
                if (p.folder() != null && !p.folder().isBlank()) {
                    n.put("folder", p.folder());
                }
                JsonNode cfg = MAPPER.readTree(p.data());
                cfg.fields().forEachRemaining(e -> n.set(e.getKey(), e.getValue()));
                arr.add(n);
            }
            ObjectNode root = MAPPER.createObjectNode();
            root.set("profiles", arr);
            return MAPPER.writerWithDefaultPrettyPrinter().writeValueAsString(root);
        } catch (JsonProcessingException e) {
            throw new IllegalStateException(e);
        }
    }
}
