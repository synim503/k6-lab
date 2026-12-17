package ru.k6lab.core.script;

import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Вырезает из {@code export const options = {...}} скрипта поля, которые админка задаёт сама (сценарии, пороги, теги и т.д.).
 * Остальные опции (insecureSkipTLSVerify, userAgent, batch и т.п.) остаются как есть. Если объект опций после этого пуст,
 * выражение заменяется комментарием. Разбор статический: если options заданы не литералом объекта
 * ({@code export const options = getOptions()}), исходник не меняется.
 */
public final class ScriptOptionsStripper {

    /** Опции, которые админка подставляет при запуске через --config (опции скрипта имели бы приоритет над ними). */
    public static final Set<String> MANAGED_KEYS = Set.of("scenarios", "stages", "vus", "duration", "iterations",
            "thresholds", "tags", "systemTags", "summaryTrendStats");

    /** Опции интенсивности/сценариев, которые в режиме отладки (Sandbox) перекрыли бы 1 VU / 1 итерацию из --config. */
    public static final Set<String> SANDBOX_BLOCKING_KEYS = Set.copyOf(ScriptAnalyzer.BLOCKING_OPTIONS);

    private static final Pattern OPTIONS_DECL = Pattern.compile(
            "\\bexport\\s+(const|let|var)\\s+options\\s*(?::[^=;{]+)?=\\s*\\{");
    private static final Pattern EXPORT_LIST = Pattern.compile("\\bexport\\s*\\{([^}]*)\\}");
    private static final Pattern AFTER_EXPORT_FROM = Pattern.compile("^\\s*from\\b");
    private static final Pattern AS_SPLIT = Pattern.compile("\\s+as\\s+");
    private static final Pattern IDENT = Pattern.compile("^[A-Za-z_$][\\w$]*$");
    private static final Pattern KEY = Pattern.compile("^\\s*(?:(['\"])(.*?)\\1|([A-Za-z_$][\\w$]*))\\s*(?::|,|$)", Pattern.DOTALL);

    record OptionsDecl(int declStart, int openBrace, int closeBrace, boolean directExport, String keyword, String localName) {
    }

    private ScriptOptionsStripper() {
    }

    /** @param source новый исходник; @param removed имена вырезанных опций (пусто - исходник не менялся) */
    public record Result(String source, List<String> removed) {
        public boolean changed() {
            return !removed.isEmpty();
        }
    }

    public static Result strip(String src) {
        return strip(src, MANAGED_KEYS);
    }

    public static Result strip(String src, Set<String> keysToStrip) {
        if (src == null || keysToStrip == null || keysToStrip.isEmpty()) {
            return new Result(src == null ? "" : src, List.of());
        }
        String masked = mask(src);
        List<OptionsDecl> rawDecls = findOptionsDeclarations(masked);
        if (rawDecls.isEmpty()) {
            return new Result(src, List.of());
        }
        List<OptionsDecl> decls = deduplicateAndSort(rawDecls);
        String updated = src;
        List<List<String>> removedPerDecl = new ArrayList<>(decls.size());
        for (int i = 0; i < decls.size(); i++) {
            removedPerDecl.add(List.of());
        }
        // Обрабатываем декларации с конца исходника к началу, чтобы сдвиги длины не ломали индексы предыдущих деклараций
        for (int idx = decls.size() - 1; idx >= 0; idx--) {
            OptionsDecl decl = decls.get(idx);
            int open = decl.openBrace();
            int close = decl.closeBrace();
            if (close < 0) {
                continue;
            }
            // свойства верхнего уровня: границы по запятым вне вложенных скобок
            List<int[]> parts = new ArrayList<>();
            int depth = 0;
            int from = open + 1;
            for (int i = open + 1; i < close; i++) {
                char c = masked.charAt(i);
                if (c == '{' || c == '[' || c == '(') {
                    depth++;
                } else if (c == '}' || c == ']' || c == ')') {
                    depth--;
                } else if (c == ',' && depth == 0) {
                    parts.add(new int[]{from, i});
                    from = i + 1;
                }
            }
            parts.add(new int[]{from, close});

            List<String> removed = new ArrayList<>();
            List<String> kept = new ArrayList<>();
            for (int[] p : parts) {
                String seg = src.substring(p[0], p[1]);
                if (masked.substring(p[0], p[1]).isBlank()) {
                    continue; // хвостовая запятая или пустота
                }
                // ключ ищем после возможных комментариев перед свойством
                Matcher k = KEY.matcher(stripLeadingNoise(src, masked, p));
                String key = null;
                if (k.find()) {
                    key = k.group(2) != null ? k.group(2) : k.group(3);
                }
                if (key != null && keysToStrip.contains(key)) {
                    removed.add(key);
                } else {
                    kept.add(seg);
                }
            }
            if (removed.isEmpty()) {
                continue;
            }
            int stmtEnd = close + 1;
            while (stmtEnd < src.length() && (src.charAt(stmtEnd) == ' ' || src.charAt(stmtEnd) == '\t')) {
                stmtEnd++;
            }
            if (stmtEnd < src.length() && src.charAt(stmtEnd) == ';') {
                stmtEnd++;
            }
            String replacement;
            if (kept.isEmpty()) {
                // сохраняем биндинг options (без дублирования export при отдельном export { options }) и блочный комментарий
                String binding = (decl.directExport() ? "export " : "") + decl.keyword() + " " + decl.localName();
                replacement = binding + " = {}; /* options (сценарии, пороги, теги) заданы в админке и подставляются при запуске */";
            } else {
                replacement = src.substring(decl.declStart(), open + 1) + String.join(",", kept)
                        + (kept.get(kept.size() - 1).endsWith("\n") ? "" : "\n") + "}"
                        + src.substring(close + 1, stmtEnd);
            }
            updated = updated.substring(0, decl.declStart()) + replacement + updated.substring(stmtEnd);
            removedPerDecl.set(idx, removed);
        }
        List<String> allRemoved = new ArrayList<>();
        for (List<String> r : removedPerDecl) {
            allRemoved.addAll(r);
        }
        if (allRemoved.isEmpty()) {
            return new Result(src, List.of());
        }
        return new Result(updated, List.copyOf(allRemoved));
    }

    private static List<OptionsDecl> deduplicateAndSort(List<OptionsDecl> raw) {
        List<OptionsDecl> sorted = new ArrayList<>(raw);
        sorted.sort(java.util.Comparator.comparingInt(OptionsDecl::declStart));
        List<OptionsDecl> out = new ArrayList<>(sorted.size());
        int lastEnd = -1;
        for (OptionsDecl d : sorted) {
            if (d.closeBrace() <= d.openBrace() || d.declStart() <= lastEnd) {
                continue;
            }
            out.add(d);
            lastEnd = d.closeBrace();
        }
        return out;
    }

    static List<OptionsDecl> findOptionsDeclarations(String masked) {
        int[] topScope = topLevelMask(masked);
        List<OptionsDecl> out = new ArrayList<>();
        Set<String> exportedLocalNames = new java.util.LinkedHashSet<>();
        Matcher direct = OPTIONS_DECL.matcher(masked);
        while (direct.find()) {
            if (topScope[direct.start()] != 0) {
                continue;
            }
            int open = direct.end() - 1;
            int close = matching(masked, open);
            if (close > open) {
                out.add(new OptionsDecl(direct.start(), open, close, true, direct.group(1), "options"));
                exportedLocalNames.add("options");
            }
        }
        // Поддержка паттерна `const options = { ... }; export { options }` и `const opts = { ... }; export { opts as options }`
        Matcher list = EXPORT_LIST.matcher(masked);
        while (list.find()) {
            if (topScope[list.start()] != 0) {
                continue;
            }
            // Игнорируем реэкспорты вида `export { options } from './shared.js'`
            if (AFTER_EXPORT_FROM.matcher(masked.subSequence(list.end(), masked.length())).find()) {
                continue;
            }
            for (String rawPart : list.group(1).split(",")) {
                String p = rawPart.trim();
                if (p.isEmpty()) {
                    continue;
                }
                String[] tokens = AS_SPLIT.split(p, 2);
                String local = tokens[0].trim();
                String exported = tokens.length == 2 ? tokens[1].trim() : local;
                if ("options".equals(exported) && IDENT.matcher(local).matches()) {
                    exportedLocalNames.add(local);
                }
            }
        }
        for (String local : exportedLocalNames) {
            Pattern localDecl = Pattern.compile("\\b(const|let|var)\\s+" + Pattern.quote(local) + "\\s*(?::[^=;{]+)?=\\s*\\{");
            Matcher lm = localDecl.matcher(masked);
            while (lm.find()) {
                if (topScope[lm.start()] != 0) {
                    continue;
                }
                int open = lm.end() - 1;
                boolean alreadyAdded = out.stream().anyMatch(d -> d.openBrace() == open);
                if (alreadyAdded) {
                    continue;
                }
                int close = matching(masked, open);
                if (close > open) {
                    out.add(new OptionsDecl(lm.start(), open, close, false, lm.group(1), local));
                }
            }
        }
        return out;
    }

    /** Возвращает массив суммарной глубины скобок `{}` и `()` в каждой позиции masked (0 = уровень модуля). */
    private static int[] topLevelMask(String masked) {
        int[] depths = new int[masked.length() + 1];
        int braces = 0;
        int parens = 0;
        for (int i = 0; i < masked.length(); i++) {
            depths[i] = braces + parens;
            char c = masked.charAt(i);
            if (c == '{') {
                braces++;
            } else if (c == '}' && braces > 0) {
                braces--;
            } else if (c == '(') {
                parens++;
            } else if (c == ')' && parens > 0) {
                parens--;
            }
        }
        depths[masked.length()] = braces + parens;
        return depths;
    }

    /** Текст сегмента без ведущих комментариев (они в masked уже пробелы) - по исходнику, но с ключом на том же месте. */
    private static String stripLeadingNoise(String src, String masked, int[] p) {
        int i = p[0];
        while (i < p[1] && Character.isWhitespace(masked.charAt(i))) {
            i++;
        }
        return src.substring(i, p[1]);
    }

    /** Индекс парной закрывающей скобки или -1. */
    private static int matching(String masked, int open) {
        int depth = 0;
        for (int i = open; i < masked.length(); i++) {
            char c = masked.charAt(i);
            if (c == '{') {
                depth++;
            } else if (c == '}' && --depth == 0) {
                return i;
            }
        }
        return -1;
    }

    /**
     * Копия исходника той же длины: содержимое комментариев, строк, шаблонных литералов и RegExp-литералов
     * заменено пробелами (кавычки и вложенные {@code ${...}} выражения в шаблонах корректно отслеживаются).
     */
    static String mask(String s) {
        return scanJs(s, true);
    }

    /**
     * Общий JS-лексер: всегда заменяет комментарии пробелами; при {@code maskLiterals=true} также маскирует
     * содержимое строковых, шаблонных и RegExp-литералов, сохраняя длину строки и переводы строк.
     */
    static String scanJs(String s, boolean maskLiterals) {
        StringBuilder out = new StringBuilder(s.length());
        int n = s.length();
        int i = 0;
        // стек глубин фигурных скобок внутри вложенных выражений ${ ... } шаблонных литералов
        java.util.ArrayDeque<Integer> tplBraces = new java.util.ArrayDeque<>();
        int lastSigIdx = -1;
        while (i < n) {
            char c = s.charAt(i);
            if (c == '/' && i + 1 < n && s.charAt(i + 1) == '/') {
                while (i < n && s.charAt(i) != '\n') {
                    out.append(' ');
                    i++;
                }
            } else if (c == '/' && i + 1 < n && s.charAt(i + 1) == '*') {
                out.append("  ");
                i += 2;
                while (i < n && !(s.charAt(i) == '*' && i + 1 < n && s.charAt(i + 1) == '/')) {
                    out.append(s.charAt(i) == '\n' ? '\n' : ' ');
                    i++;
                }
                if (i < n) {
                    out.append("  ");
                    i += 2;
                }
            } else if (c == '\'' || c == '"') {
                out.append(c);
                i++;
                while (i < n && s.charAt(i) != c) {
                    if (s.charAt(i) == '\\' && i + 1 < n) {
                        char next = s.charAt(i + 1);
                        if (next == '\r' && i + 2 < n && s.charAt(i + 2) == '\n') {
                            out.append(maskLiterals ? " \r\n" : "\\\r\n");
                            i += 3;
                            continue;
                        }
                        if (maskLiterals) {
                            out.append(next == '\n' ? " \n" : "  ");
                        } else {
                            out.append('\\').append(next);
                        }
                        i += 2;
                        continue;
                    }
                    char ch = s.charAt(i);
                    if (ch == '\n' || ch == '\r') {
                        // незакрытый строковый литерал ' или " в JS обрывается на неэкранированном переводе строки
                        break;
                    }
                    out.append(maskLiterals ? ' ' : ch);
                    i++;
                }
                if (i < n && s.charAt(i) == c) {
                    out.append(c);
                    i++;
                }
                lastSigIdx = out.length() - 1;
            } else if (c == '`') {
                out.append('`');
                i = scanTemplatePart(s, i + 1, out, tplBraces, maskLiterals);
                // Если scanTemplatePart остановился на `${`, впереди начало выражения (может начинаться RegExp), иначе закрылся `
                lastSigIdx = (!out.isEmpty() && out.charAt(out.length() - 1) == '`') ? out.length() - 1 : -1;
            } else if (c == '/' && canStartRegex(s, out, lastSigIdx)) {
                out.append('/');
                i++;
                boolean inClass = false;
                while (i < n) {
                    char ch = s.charAt(i);
                    if (ch == '\\' && i + 1 < n) {
                        if (maskLiterals) {
                            out.append("  ");
                        } else {
                            out.append(ch).append(s.charAt(i + 1));
                        }
                        i += 2;
                        continue;
                    }
                    if (ch == '\n') {
                        out.append('\n');
                        i++;
                        break;
                    }
                    if (ch == '[') {
                        inClass = true;
                    } else if (ch == ']') {
                        inClass = false;
                    } else if (ch == '/' && !inClass) {
                        out.append('/');
                        i++;
                        while (i < n && Character.isLetter(s.charAt(i))) {
                            out.append(s.charAt(i));
                            i++;
                        }
                        break;
                    }
                    out.append(maskLiterals ? ' ' : ch);
                    i++;
                }
                lastSigIdx = out.length() - 1;
            } else {
                if (c == '{' && !tplBraces.isEmpty()) {
                    tplBraces.push(tplBraces.pop() + 1);
                } else if (c == '}' && !tplBraces.isEmpty()) {
                    int depth = tplBraces.pop();
                    if (depth == 0) {
                        // конец выражения ${ ... } — возвращаемся в тело шаблонного литерала
                        out.append(maskLiterals ? ' ' : '}');
                        i = scanTemplatePart(s, i + 1, out, tplBraces, maskLiterals);
                        lastSigIdx = (!out.isEmpty() && out.charAt(out.length() - 1) == '`') ? out.length() - 1 : -1;
                        continue;
                    }
                    tplBraces.push(depth - 1);
                }
                out.append(c);
                if (!Character.isWhitespace(c)) {
                    lastSigIdx = out.length() - 1;
                }
                i++;
            }
        }
        return out.toString();
    }

    private static int scanTemplatePart(String s, int i, StringBuilder out, java.util.ArrayDeque<Integer> tplBraces, boolean maskLiterals) {
        int n = s.length();
        while (i < n) {
            char ch = s.charAt(i);
            if (ch == '\\' && i + 1 < n) {
                if (maskLiterals) {
                    out.append("  ");
                } else {
                    out.append(ch).append(s.charAt(i + 1));
                }
                i += 2;
                continue;
            }
            if (ch == '$' && i + 1 < n && s.charAt(i + 1) == '{') {
                out.append(maskLiterals ? "  " : "${");
                tplBraces.push(0);
                return i + 2;
            }
            if (ch == '`') {
                out.append('`');
                return i + 1;
            }
            out.append(maskLiterals ? (ch == '\n' ? '\n' : ' ') : ch);
            i++;
        }
        return i;
    }

    private static boolean isRegexPrefixKeyword(String word) {
        return word.equals("return") || word.equals("case") || word.equals("throw")
                || word.equals("in") || word.equals("of") || word.equals("typeof")
                || word.equals("void") || word.equals("delete") || word.equals("yield")
                || word.equals("await") || word.equals("else");
    }

    private static boolean canStartRegex(String s, StringBuilder out, int lastSigIdx) {
        if (lastSigIdx < 0) {
            return true;
        }
        char prev = out.charAt(lastSigIdx);
        // после постфиксных ++ и -- символ '/' — всегда деление, а не RegExp-литерал
        if ((prev == '+' || prev == '-') && lastSigIdx > 0 && out.charAt(lastSigIdx - 1) == prev) {
            return false;
        }
        // В TypeScript `!` после выражения на той же строке (`count! / 2`, `arr[0]! / 2`, `fn()! / 2`) — постфиксный non-null assertion
        if (prev == '!') {
            int j = lastSigIdx - 1;
            while (j >= 0 && (out.charAt(j) == '!' || out.charAt(j) == ' ' || out.charAt(j) == '\t')) {
                j--;
            }
            if (j >= 0 && out.charAt(j) != '\n' && out.charAt(j) != '\r') {
                char b = out.charAt(j);
                if (b == ')' || b == ']' || b == '\'' || b == '"' || b == '`') {
                    return false;
                }
                if (Character.isJavaIdentifierPart(b)) {
                    int start = j;
                    while (start > 0 && Character.isJavaIdentifierPart(out.charAt(start - 1))) {
                        start--;
                    }
                    String word = out.substring(start, j + 1);
                    if (!isRegexPrefixKeyword(word)) {
                        return false;
                    }
                }
            }
            return true;
        }
        if ("([{:;,=!?&|+-*%^~<>".indexOf(prev) >= 0) {
            return true;
        }
        // ключевые слова, после которых может начинаться RegExp-литерал (return /x/, case /x/, typeof /x/ и т.д.)
        if (Character.isJavaIdentifierPart(prev)) {
            int start = lastSigIdx;
            while (start > 0 && Character.isJavaIdentifierPart(out.charAt(start - 1))) {
                start--;
            }
            String word = out.substring(start, lastSigIdx + 1);
            return isRegexPrefixKeyword(word);
        }
        return false;
    }
}
