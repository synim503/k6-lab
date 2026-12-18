package ru.k6lab.server.mcp;

import com.fasterxml.jackson.databind.JsonNode;
import ru.k6lab.server.user.Role;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Схемы инструментов, ресурсов и промптов MCP, а также безопасное извлечение аргументов из JSON-RPC params.
 */
public final class McpSchema {

    private McpSchema() {
    }

    @FunctionalInterface
    public interface ToolHandler {
        Object execute(JsonNode args, CallContext ctx) throws Exception;
    }

    /**
     * Расширенный результат MCP-инструмента (например для выгрузки файлов и отчётов):
     * {@code textSummary} попадает в {@code content[0].text}, {@code structured} — в {@code structuredContent},
     * а {@code extraContents} — дополнительные блоки {@code content} (например MCP EmbeddedResource {@code blob}).
     */
    public record RichToolResult(
            String textSummary,
            Map<String, Object> structured,
            List<Map<String, Object>> extraContents
    ) {
    }

    public record CallContext(String username, Role role) {
        public boolean canExecute(Role minRole) {
            return ApiTokenService.roleRank(role) >= ApiTokenService.roleRank(minRole);
        }
    }

    public record ToolSpec(
            String name,
            String category,
            String title,
            String description,
            Role minRole,
            boolean readOnly,
            boolean destructive,
            boolean idempotent,
            Map<String, Object> inputSchema,
            Map<String, Object> exampleArgs,
            ToolHandler handler
    ) {
        public Map<String, Object> toMcpDescriptor() {
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("name", name);
            out.put("title", title);
            out.put("description", description);
            out.put("inputSchema", inputSchema);
            Map<String, Object> annotations = new LinkedHashMap<>();
            annotations.put("title", title);
            annotations.put("readOnlyHint", readOnly);
            annotations.put("destructiveHint", destructive);
            annotations.put("idempotentHint", idempotent);
            annotations.put("openWorldHint", false);
            out.put("annotations", annotations);
            return out;
        }

        public Map<String, Object> toUiDto(Role viewerRole) {
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("name", name);
            out.put("category", category);
            out.put("title", title);
            out.put("description", description);
            out.put("minRole", minRole.name());
            out.put("readOnly", readOnly);
            out.put("destructive", destructive);
            out.put("available", ApiTokenService.roleRank(viewerRole) >= ApiTokenService.roleRank(minRole));
            out.put("inputSchema", inputSchema);
            out.put("exampleArgs", exampleArgs != null ? exampleArgs : Map.of());
            return out;
        }
    }

    public record PromptArg(String name, String description, boolean required) {
        public Map<String, Object> toMap() {
            return Map.of("name", name, "description", description, "required", required);
        }
    }

    @FunctionalInterface
    public interface PromptRenderer {
        String render(JsonNode args);
    }

    public record PromptSpec(String name, String title, String description, List<PromptArg> arguments, PromptRenderer renderer) {
        public Map<String, Object> toMcpDescriptor() {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("name", name);
            m.put("title", title);
            m.put("description", description);
            m.put("arguments", arguments.stream().map(PromptArg::toMap).toList());
            return m;
        }
    }

    public static final class SchemaBuilder {
        private final Map<String, Object> properties = new LinkedHashMap<>();
        private final List<String> required = new ArrayList<>();

        public SchemaBuilder str(String name, String desc, boolean req) {
            properties.put(name, Map.of("type", "string", "description", desc));
            if (req) required.add(name);
            return this;
        }

        public SchemaBuilder strEnum(String name, String desc, List<String> values, boolean req) {
            Map<String, Object> p = new LinkedHashMap<>();
            p.put("type", "string");
            p.put("description", desc);
            p.put("enum", values);
            properties.put(name, p);
            if (req) required.add(name);
            return this;
        }

        public SchemaBuilder integer(String name, String desc, boolean req) {
            properties.put(name, Map.of("type", "integer", "description", desc));
            if (req) required.add(name);
            return this;
        }

        public SchemaBuilder number(String name, String desc, boolean req) {
            properties.put(name, Map.of("type", "number", "description", desc));
            if (req) required.add(name);
            return this;
        }

        public SchemaBuilder bool(String name, String desc, boolean req) {
            properties.put(name, Map.of("type", "boolean", "description", desc));
            if (req) required.add(name);
            return this;
        }

        public SchemaBuilder array(String name, String desc, Map<String, Object> itemSchema, boolean req) {
            Map<String, Object> p = new LinkedHashMap<>();
            p.put("type", "array");
            p.put("description", desc);
            p.put("items", itemSchema);
            properties.put(name, p);
            if (req) required.add(name);
            return this;
        }

        public SchemaBuilder objectMap(String name, String desc, String valueType, boolean req) {
            Map<String, Object> p = new LinkedHashMap<>();
            p.put("type", "object");
            p.put("description", desc);
            p.put("additionalProperties", Map.of("type", valueType));
            properties.put(name, p);
            if (req) required.add(name);
            return this;
        }

        public SchemaBuilder prop(String name, Map<String, Object> customSchema, boolean req) {
            properties.put(name, customSchema);
            if (req) required.add(name);
            return this;
        }

        public Map<String, Object> build() {
            Map<String, Object> schema = new LinkedHashMap<>();
            schema.put("type", "object");
            schema.put("properties", properties);
            if (!required.isEmpty()) {
                schema.put("required", List.copyOf(required));
            }
            schema.put("additionalProperties", false);
            return schema;
        }
    }

    public static SchemaBuilder schema() {
        return new SchemaBuilder();
    }

    // ==================== Safe JSON Argument Helpers ====================

    public static String optStr(JsonNode args, String field) {
        if (args == null || !args.hasNonNull(field)) return null;
        String v = args.get(field).asText(null);
        return v == null || v.isBlank() ? null : v.strip();
    }

    public static String reqStr(JsonNode args, String field) {
        String v = optStr(args, field);
        if (v == null) {
            throw new IllegalArgumentException("Обязательный строковый параметр не задан: " + field);
        }
        return v;
    }

    public static Long optLong(JsonNode args, String field) {
        if (args == null || !args.hasNonNull(field)) return null;
        JsonNode n = args.get(field);
        if (n.isNumber()) return n.longValue();
        String s = n.asText("").strip();
        if (s.isEmpty()) return null;
        try {
            return Long.parseLong(s);
        } catch (NumberFormatException e) {
            throw new IllegalArgumentException("Параметр " + field + " должен быть целым числом");
        }
    }

    public static long reqLong(JsonNode args, String field) {
        Long v = optLong(args, field);
        if (v == null) {
            throw new IllegalArgumentException("Обязательный числовой параметр не задан: " + field);
        }
        return v;
    }

    public static Integer optInt(JsonNode args, String field) {
        Long v = optLong(args, field);
        return v == null ? null : v.intValue();
    }

    public static int optInt(JsonNode args, String field, int def, int min, int max) {
        Integer v = optInt(args, field);
        if (v == null) return def;
        return Math.max(min, Math.min(max, v));
    }

    public static Double optDouble(JsonNode args, String field) {
        if (args == null || !args.hasNonNull(field)) return null;
        JsonNode n = args.get(field);
        if (n.isNumber()) return n.doubleValue();
        String s = n.asText("").strip();
        if (s.isEmpty()) return null;
        try {
            return Double.parseDouble(s);
        } catch (NumberFormatException e) {
            throw new IllegalArgumentException("Параметр " + field + " должен быть числом");
        }
    }

    public static Boolean optBool(JsonNode args, String field) {
        if (args == null || !args.hasNonNull(field)) return null;
        JsonNode n = args.get(field);
        if (n.isBoolean()) return n.booleanValue();
        String s = n.asText("").strip().toLowerCase();
        if ("true".equals(s) || "1".equals(s)) return Boolean.TRUE;
        if ("false".equals(s) || "0".equals(s)) return Boolean.FALSE;
        return null;
    }

    public static boolean optBool(JsonNode args, String field, boolean def) {
        Boolean b = optBool(args, field);
        return b != null ? b : def;
    }

    public static List<Long> optLongList(JsonNode args, String field) {
        if (args == null || !args.hasNonNull(field)) return List.of();
        JsonNode arr = args.get(field);
        if (!arr.isArray()) return List.of();
        List<Long> out = new ArrayList<>(arr.size());
        for (JsonNode it : arr) {
            if (it != null && !it.isNull()) {
                if (it.isNumber()) out.add(it.longValue());
                else {
                    String s = it.asText("").strip();
                    if (!s.isEmpty()) out.add(Long.parseLong(s));
                }
            }
        }
        return out;
    }

    public static List<String> optStrList(JsonNode args, String field) {
        if (args == null || !args.hasNonNull(field)) return List.of();
        JsonNode arr = args.get(field);
        if (!arr.isArray()) return List.of();
        List<String> out = new ArrayList<>(arr.size());
        for (JsonNode it : arr) {
            if (it != null && !it.isNull()) {
                String s = it.asText("").strip();
                if (!s.isEmpty()) out.add(s);
            }
        }
        return out;
    }

    public static Map<String, String> optStrMap(JsonNode args, String field) {
        if (args == null || !args.hasNonNull(field)) return Map.of();
        JsonNode obj = args.get(field);
        if (!obj.isObject()) return Map.of();
        Map<String, String> out = new LinkedHashMap<>();
        obj.fields().forEachRemaining(e -> {
            if (e.getKey() != null && !e.getKey().isBlank()) {
                out.put(e.getKey().strip(), e.getValue() == null || e.getValue().isNull() ? "" : e.getValue().asText(""));
            }
        });
        return out;
    }

    public static Map<String, Double> optDoubleMap(JsonNode args, String field) {
        if (args == null || !args.hasNonNull(field)) return Map.of();
        JsonNode obj = args.get(field);
        if (!obj.isObject()) return Map.of();
        Map<String, Double> out = new LinkedHashMap<>();
        obj.fields().forEachRemaining(e -> {
            if (e.getKey() != null && !e.getKey().isBlank() && e.getValue() != null && !e.getValue().isNull()) {
                double v = e.getValue().isNumber() ? e.getValue().doubleValue() : Double.parseDouble(e.getValue().asText("0").strip());
                out.put(e.getKey().strip(), v);
            }
        });
        return out;
    }
}
