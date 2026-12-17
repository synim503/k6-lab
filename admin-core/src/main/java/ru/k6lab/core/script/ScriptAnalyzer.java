package ru.k6lab.core.script;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Статический разбор k6-скрипта: список операций (эвристика), использование admin.js, предупреждения,
 * запасная проверка опций (когда k6 недоступен на сервере админки).
 */
public final class ScriptAnalyzer {

    /** Экспорты, которые не являются операциями. */
    public static final Set<String> NOT_OPERATIONS = Set.of("setup", "teardown", "handleSummary", "options");

    /** Имя операции для {@code export default function}: в сценарии k6 для неё поле exec не задаётся. */
    public static final String DEFAULT_FUNCTION = "default";

    private static final Pattern EXPORT_DEFAULT = Pattern.compile("\\bexport\\s+default\\b");

    /** Опции, которые перекрыли бы модель из UI: опции скрипта приоритетнее --config. */
    public static final List<String> BLOCKING_OPTIONS = List.of("scenarios", "stages", "vus", "duration", "iterations");

    private static final Pattern EXPORT_FUNCTION = Pattern.compile("\\bexport\\s+(?:async\\s+)?function\\s*\\*?\\s*([A-Za-z_$][\\w$]*)");
    private static final Pattern EXPORT_CONST_FN = Pattern.compile(
            "\\bexport\\s+(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*(?::[^=;{]+)?=\\s*(?:async\\s+)?(?:function\\b|\\([^)]*\\)\\s*=>|[A-Za-z_$][\\w$]*\\s*=>)");
    private static final Pattern EXPORT_CONST_CALL = Pattern.compile(
            "\\bexport\\s+(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*(?::[^=;{]+)?=\\s*(?!new\\b)([A-Za-z_$][\\w$]*)\\s*\\(");
    private static final Pattern ANY_FN_DECL = Pattern.compile("\\b(?:async\\s+)?function\\s*\\*?\\s+([A-Za-z_$][\\w$]*)\\b");
    private static final Pattern ANY_CONST_FN = Pattern.compile(
            "\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*(?::[^=;{]+)?=\\s*(?:async\\s+)?(?:function\\b|\\([^)]*\\)\\s*=>|[A-Za-z_$][\\w$]*\\s*=>)");
    private static final Pattern ANY_CONST_CALL = Pattern.compile(
            "\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*(?::[^=;{]+)?=\\s*(?!new\\b)([A-Za-z_$][\\w$]*)\\s*\\(");
    private static final Pattern ANY_CONST_ALIAS = Pattern.compile(
            "\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*(?::[^=;{]+)?=\\s*([A-Za-z_$][\\w$]*)\\s*(?:;|,|\\r|\\n|$)");
    private static final Pattern ANY_VALUE_DECL = Pattern.compile(
            "\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*(?::[^=;{]+)?=");
    private static final Pattern LOCAL_FN_DECL = Pattern.compile("\\bfunction\\s+([A-Za-z_$][\\w$]*)\\s*\\([^)]*\\)\\s*\\{");
    private static final Pattern LOCAL_ARROW_FACTORY = Pattern.compile(
            "\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*(?:async\\s+)?(?:\\([^)]*\\)|[A-Za-z_$][\\w$]*)\\s*=>\\s*(?:(?:async\\s+)?(?:function\\b|\\([^)]*\\)\\s*=>|[A-Za-z_$][\\w$]*\\s*=>)|\\{)");
    private static final Pattern RETURN_FN = Pattern.compile(
            "\\breturn\\s+(?:async\\s+)?(?:function\\b|\\([^)]*\\)\\s*=>|[A-Za-z_$][\\w$]*\\s*=>)");
    private static final Pattern FUNCTION_KW = Pattern.compile("\\bfunction\\b");
    private static final Pattern AS_SPLIT = Pattern.compile("\\s+as\\s+");
    private static final Pattern IDENT = Pattern.compile("^[A-Za-z_$][\\w$]*$");
    private static final Pattern RELATIVE_NAMED_IMPORT = Pattern.compile(
            "\\bimport\\s*\\{([^}]*)}\\s*from\\s*['\"]\\.{1,2}/[^'\"]+['\"]");
    private static final Pattern RELATIVE_DEFAULT_IMPORT = Pattern.compile(
            "\\bimport\\s+([A-Za-z_$][\\w$]*)\\s+from\\s*['\"]\\.{1,2}/[^'\"]+['\"]");
    private static final Set<String> NON_FACTORY_BUILTINS = Set.of(
            "open", "require", "parseInt", "parseFloat", "Number", "String", "Boolean", "BigInt", "Symbol", "RegExp",
            "Date", "Array", "Object", "Map", "Set", "JSON", "encodeURI", "encodeURIComponent", "decodeURI",
            "decodeURIComponent", "b64encode", "b64decode", "check", "group", "sleep", "fail");
    private static final Pattern EXPORT_LIST = Pattern.compile("\\bexport\\s*\\{([^}]*)\\}");
    private static final Pattern EXPORT_LIST_WITH_FROM = Pattern.compile("\\bexport\\s*\\{([^}]*)\\}\\s*from\\s*['\"]");
    private static final Pattern HELPER_IMPORT = Pattern.compile(
            "(?:from\\s*|require\\s*\\(\\s*|import\\s*\\(?\\s*)['\"]\\.{1,2}/(?:[^'\"]*/)?__admin/admin\\.js['\"]");
    private static final Pattern SLEEP_CALL = Pattern.compile("\\bsleep\\s*\\(");
    private static final Pattern K6_CHECK_IMPORT = Pattern.compile("import\\s*\\{[^}]*\\bcheck\\b[^}]*}\\s*from\\s*['\"]k6['\"]");
    private static final Pattern DYNAMIC_URL = Pattern.compile(
            "\\bhttp\\.(?:(?:get|post|put|patch|del|delete|head|options)\\s*\\(\\s*`[^`]*\\$\\{|request\\s*\\(\\s*[^,)]*,\\s*`[^`]*\\$\\{)");
    private static final Map<String, Pattern> BLOCKING_UNQUOTED_PATTERNS;
    private static final Map<String, Pattern> BLOCKING_QUOTED_PATTERNS;

    static {
        Map<String, Pattern> unq = new LinkedHashMap<>();
        Map<String, Pattern> quo = new LinkedHashMap<>();
        for (String key : BLOCKING_OPTIONS) {
            unq.put(key, Pattern.compile("(?:^|[{,\\s])" + Pattern.quote(key) + "\\s*:"));
            quo.put(key, Pattern.compile("(?:^|[{,\\s])['\"]" + Pattern.quote(key) + "['\"]\\s*:"));
        }
        BLOCKING_UNQUOTED_PATTERNS = Map.copyOf(unq);
        BLOCKING_QUOTED_PATTERNS = Map.copyOf(quo);
    }

    private ScriptAnalyzer() {
    }

    public record Operation(String name, String origin) {
        public static final String HEURISTIC = "HEURISTIC";
        public static final String MANUAL = "MANUAL";
    }

    public record Analysis(List<Operation> operations, boolean usesHelper, List<String> warnings) {
    }

    public static Analysis analyze(String source) {
        String code = stripComments(source);
        String masked = ScriptOptionsStripper.mask(source);
        Set<String> factories = detectFactories(code, masked);
        Map<String, Operation> ops = new LinkedHashMap<>();
        collect(EXPORT_FUNCTION, masked, 1, ops);
        collect(EXPORT_CONST_FN, masked, 1, ops);
        collectFactoryExports(masked, factories, ops);
        Set<String> knownFunctions = collectKnownFunctions(code, masked, factories);
        Set<String> valueDecls = collectValueDeclarations(masked);
        Set<Integer> reexportFromStarts = new LinkedHashSet<>();
        Matcher listFrom = EXPORT_LIST_WITH_FROM.matcher(code);
        while (listFrom.find()) {
            reexportFromStarts.add(listFrom.start());
        }
        Matcher list = EXPORT_LIST.matcher(masked);
        while (list.find()) {
            boolean isReexportFromModule = reexportFromStarts.contains(list.start());
            for (String part : list.group(1).split(",")) {
                String p = part.trim();
                if (p.isEmpty()) {
                    continue;
                }
                String[] tokens = AS_SPLIT.split(p, 2);
                String local = tokens[0].trim();
                String exported = tokens.length == 2 ? tokens[1].trim() : local;
                if (!IDENT.matcher(local).matches() || !IDENT.matcher(exported).matches() || NOT_OPERATIONS.contains(exported)) {
                    continue;
                }
                // Отсекаем константы данных/метрик вида `const LIMIT = 123; export { LIMIT }`, но пропускаем функции и реэкспорты из модулей
                if (!isReexportFromModule && valueDecls.contains(local) && !knownFunctions.contains(local)) {
                    continue;
                }
                ops.putIfAbsent(exported, new Operation(exported, Operation.HEURISTIC));
            }
        }
        // export default function () {...}: основная функция k6 тоже может быть операцией (идёт последней в списке)
        if (EXPORT_DEFAULT.matcher(masked).find()) {
            ops.putIfAbsent(DEFAULT_FUNCTION, new Operation(DEFAULT_FUNCTION, Operation.HEURISTIC));
        }
        boolean helper = HELPER_IMPORT.matcher(code).find();
        List<String> warnings = new ArrayList<>();
        if (SLEEP_CALL.matcher(masked).find()) {
            warnings.add("В скрипте есть sleep(): в открытой модели не регулируйте нагрузку sleep, а в закрытой используйте pacing "
                    + "(op() из admin.js делает его сам).");
        }
        if (helper && K6_CHECK_IMPORT.matcher(code).find()) {
            warnings.add("check импортирован из 'k6': op() не увидит его провалы. Импортируйте check из './__admin/admin.js'.");
        }
        if (DYNAMIC_URL.matcher(code).find() && !masked.contains("name:") && !masked.contains("name :")) {
            warnings.add("Запросы с динамическими URL без тега name: вырастет кардинальность метрик. Добавьте tags: { name: '...' }.");
        }
        return new Analysis(new ArrayList<>(ops.values()), helper, warnings);
    }

    private static void collect(Pattern p, String code, int group, Map<String, Operation> ops) {
        Matcher m = p.matcher(code);
        while (m.find()) {
            String name = m.group(group);
            if (!NOT_OPERATIONS.contains(name)) {
                ops.putIfAbsent(name, new Operation(name, Operation.HEURISTIC));
            }
        }
    }

    /**
     * Распознаёт фабричные экспорты операций вида {@code export const R5_req = makeR5('tpl.json')}
     * или {@code export const op1 = wrapOp('op1', () => { ... })}, не путая их с константами данных
     * ({@code open()}, {@code parseInt()}, {@code new Trend()}).
     */
    private static void collectFactoryExports(String masked, Set<String> factories, Map<String, Operation> ops) {
        Matcher m = EXPORT_CONST_CALL.matcher(masked);
        while (m.find()) {
            String exportedName = m.group(1);
            String callee = m.group(2);
            if (NOT_OPERATIONS.contains(exportedName) || NON_FACTORY_BUILTINS.contains(callee)) {
                continue;
            }
            int openParen = m.end() - 1;
            int closeParen = matchingParen(masked, openParen);
            String callArgs = closeParen > openParen ? masked.substring(openParen + 1, closeParen) : "";
            boolean callbackArg = callArgs.contains("=>") || FUNCTION_KW.matcher(callArgs).find();
            if (factories.contains(callee) || callbackArg) {
                ops.putIfAbsent(exportedName, new Operation(exportedName, Operation.HEURISTIC));
            }
        }
    }

    private static Set<String> collectKnownFunctions(String codeWithoutComments, String masked, Set<String> factories) {
        Set<String> fns = new LinkedHashSet<>(factories);
        Matcher fn = ANY_FN_DECL.matcher(masked);
        while (fn.find()) {
            fns.add(fn.group(1));
        }
        Matcher cfn = ANY_CONST_FN.matcher(masked);
        while (cfn.find()) {
            fns.add(cfn.group(1));
        }
        Matcher call = ANY_CONST_CALL.matcher(masked);
        while (call.find()) {
            String name = call.group(1);
            String callee = call.group(2);
            if (NON_FACTORY_BUILTINS.contains(callee)) {
                continue;
            }
            int openParen = call.end() - 1;
            int closeParen = matchingParen(masked, openParen);
            String callArgs = closeParen > openParen ? masked.substring(openParen + 1, closeParen) : "";
            boolean callbackArg = callArgs.contains("=>") || FUNCTION_KW.matcher(callArgs).find();
            if (factories.contains(callee) || callbackArg) {
                fns.add(name);
            }
        }
        Matcher alias = ANY_CONST_ALIAS.matcher(masked);
        while (alias.find()) {
            if (fns.contains(alias.group(2))) {
                fns.add(alias.group(1));
            }
        }
        return fns;
    }

    private static Set<String> collectValueDeclarations(String masked) {
        Set<String> vals = new LinkedHashSet<>();
        Matcher m = ANY_VALUE_DECL.matcher(masked);
        while (m.find()) {
            vals.add(m.group(1));
        }
        return vals;
    }

    private static Set<String> detectFactories(String codeWithoutComments, String masked) {
        Set<String> factories = new LinkedHashSet<>();
        Matcher fn = LOCAL_FN_DECL.matcher(masked);
        while (fn.find()) {
            String name = fn.group(1);
            int openBrace = fn.end() - 1;
            int closeBrace = matchingBrace(masked, openBrace);
            if (closeBrace > openBrace) {
                String body = masked.substring(openBrace + 1, closeBrace);
                if (RETURN_FN.matcher(body).find()) {
                    factories.add(name);
                }
            }
        }
        Matcher arrow = LOCAL_ARROW_FACTORY.matcher(masked);
        while (arrow.find()) {
            String name = arrow.group(1);
            char last = masked.charAt(arrow.end() - 1);
            if (last != '{') {
                factories.add(name);
            } else {
                int openBrace = arrow.end() - 1;
                int closeBrace = matchingBrace(masked, openBrace);
                if (closeBrace > openBrace && RETURN_FN.matcher(masked.substring(openBrace + 1, closeBrace)).find()) {
                    factories.add(name);
                }
            }
        }
        Matcher relNamed = RELATIVE_NAMED_IMPORT.matcher(codeWithoutComments);
        while (relNamed.find()) {
            for (String part : relNamed.group(1).split(",")) {
                String p = part.trim();
                if (p.isEmpty()) continue;
                String[] tokens = AS_SPLIT.split(p, 2);
                String local = (tokens.length == 2 ? tokens[1] : tokens[0]).trim();
                if (IDENT.matcher(local).matches() && !NON_FACTORY_BUILTINS.contains(local)) {
                    factories.add(local);
                }
            }
        }
        Matcher relDef = RELATIVE_DEFAULT_IMPORT.matcher(codeWithoutComments);
        while (relDef.find()) {
            String local = relDef.group(1);
            if (!NON_FACTORY_BUILTINS.contains(local)) {
                factories.add(local);
            }
        }
        return factories;
    }

    private static int matchingBrace(String s, int open) {
        int depth = 0;
        for (int i = open; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '{') depth++;
            else if (c == '}' && --depth == 0) return i;
        }
        return -1;
    }

    private static int matchingParen(String s, int open) {
        int depth = 0;
        for (int i = open; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '(') depth++;
            else if (c == ')' && --depth == 0) return i;
        }
        return -1;
    }

    /**
     * Запасная проверка (если k6 недоступен): ищет блокирующие ключи внутри {@code export const options = {...}}.
     * Консервативно: ключ на любой глубине объекта options считается нарушением.
     */
    public static List<String> blockedOptionKeys(String source) {
        if (source == null || source.isBlank()) {
            return List.of();
        }
        String masked = ScriptOptionsStripper.mask(source);
        List<ScriptOptionsStripper.OptionsDecl> decls = ScriptOptionsStripper.findOptionsDeclarations(masked);
        Set<String> found = new LinkedHashSet<>();
        for (ScriptOptionsStripper.OptionsDecl decl : decls) {
            int start = decl.openBrace();
            int end = Math.max(start, decl.closeBrace());
            // используем исходный текст с замаскированными комментариями/строками, чтобы не терять строковые ключи вроде 'vus': 10
            String body = source.substring(start, end);
            String maskedBody = masked.substring(start, end);
            for (String key : BLOCKING_OPTIONS) {
                if (BLOCKING_UNQUOTED_PATTERNS.get(key).matcher(maskedBody).find()
                        || BLOCKING_QUOTED_PATTERNS.get(key).matcher(body).find()) {
                    found.add(key);
                }
            }
        }
        return new ArrayList<>(found);
    }

    private static final Pattern EXPORT_STAR_FROM = Pattern.compile(
            "\\bexport\\s*\\*\\s*from\\s*['\"](\\.{1,2}/[^'\"]+)['\"]");

    /** Относительные пути модулей из {@code export * from './...'} (с игнорированием закомментированных строк). */
    public static List<String> reexportModules(String source) {
        if (source == null || source.isBlank()) {
            return List.of();
        }
        String code = stripComments(source);
        Matcher m = EXPORT_STAR_FROM.matcher(code);
        List<String> out = new ArrayList<>();
        while (m.find()) {
            out.add(m.group(1));
        }
        return out;
    }

    /** Удаляет однострочные и блочные комментарии, корректно обходя строки, шаблоны и RegExp-литералы. */
    static String stripComments(String s) {
        return ScriptOptionsStripper.scanJs(s, false);
    }
}
