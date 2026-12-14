package ru.k6lab.server.result;

import java.time.Instant;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.Locale;

/** Форматирование значений в шаблонах отчёта и результатов (null -> «—»). */
public class ReportFormat {

    private static final DateTimeFormatter DT = DateTimeFormatter.ofPattern("dd.MM.yyyy HH:mm:ss").withZone(ZoneId.systemDefault());
    private static final DateTimeFormatter TM = DateTimeFormatter.ofPattern("HH:mm:ss").withZone(ZoneId.systemDefault());

    public String n(Double v, int digits) {
        if (v == null || v.isNaN() || v.isInfinite()) {
            return "—";
        }
        String s = String.format(Locale.ROOT, "%." + digits + "f", v);
        return s.startsWith("-") && s.matches("-0(\\.0+)?") ? s.substring(1) : s; // «-0.0» не показываем
    }

    public String n(Double v) {
        return n(v, 1);
    }

    public String dt(Instant t) {
        return t == null ? "—" : DT.format(t);
    }

    public String time(Instant t) {
        return t == null ? "—" : TM.format(t);
    }

    public String status(String s) {
        return switch (s == null ? "" : s) {
            case "SUCCESS" -> "успешна";
            case "FAILED" -> "неуспешна";
            case "UNRELIABLE" -> "недостоверна";
            case "NOT_RUN" -> "не выполнялась";
            default -> s;
        };
    }

    public String css(String s) {
        return switch (s == null ? "" : s) {
            case "SUCCESS" -> "ok";
            case "FAILED" -> "bad";
            case "UNRELIABLE" -> "warn";
            default -> "na";
        };
    }

    public String runStatus(String s) {
        return switch (s == null ? "" : s) {
            case "FINISHED" -> "Завершён";
            case "FAILED" -> "Ошибка";
            case "ABORTED" -> "Прерван";
            case "RUNNING" -> "Выполняется";
            case "STOPPING" -> "Останавливается";
            case "QUEUED" -> "В очереди";
            case "PREPARING" -> "Подготовка";
            default -> s;
        };
    }

    public String deployOperation(String s) {
        return switch (s == null ? "" : s) {
            case "PREFLIGHT" -> "Проверка хоста";
            case "INSTALL" -> "Установка агента";
            case "UPDATE" -> "Обновление агента";
            case "RESTART" -> "Перезапуск агента";
            case "UNINSTALL" -> "Удаление агента";
            case "REDEPLOY" -> "Жёсткий редеплой";
            case "PROFILE" -> "Профилирование хоста";
            case "TUNE_APPLY" -> "Тюнинг ОС: применение";
            case "TUNE_ROLLBACK" -> "Тюнинг ОС: возврат в исходное";
            default -> s;
        };
    }

    public String deployStatus(String s) {
        return switch (s == null ? "" : s) {
            case "PENDING" -> "В очереди";
            case "RUNNING" -> "Выполняется";
            case "WAITING_HOST_KEY" -> "Ждёт подтверждения ключа";
            case "SUCCEEDED" -> "Успешно";
            case "FAILED" -> "Ошибка";
            case "ROLLED_BACK" -> "Откат";
            default -> s;
        };
    }

    /** Класс бейджа для статуса операции над генератором. */
    public String deployBadge(String s) {
        return switch (s == null ? "" : s) {
            case "SUCCEEDED" -> "text-bg-success";
            case "FAILED", "ROLLED_BACK" -> "text-bg-danger";
            case "WAITING_HOST_KEY" -> "text-bg-warning";
            case "RUNNING" -> "text-bg-primary";
            default -> "text-bg-secondary";
        };
    }

    /** Состояние генератора внутри запуска. */
    public String genRunStatus(String s) {
        return switch (s == null ? "" : s) {
            case "RESERVED" -> "Зарезервирован";
            case "PREPARING" -> "Подготовка";
            case "PREPARED" -> "Готов к старту";
            case "RUNNING" -> "Выполняется";
            case "STOPPING" -> "Останавливается";
            case "EXITED" -> "Завершён";
            case "FAILED" -> "Ошибка";
            case "LOST" -> "Потерян";
            default -> s;
        };
    }

    public String genRunBadge(String s) {
        return switch (s == null ? "" : s) {
            case "RUNNING" -> "text-bg-primary";
            case "EXITED" -> "text-bg-success";
            case "FAILED", "LOST" -> "text-bg-danger";
            case "STOPPING" -> "text-bg-warning";
            default -> "text-bg-secondary";
        };
    }

    /** Класс бейджа статуса запуска: пороги k6 не выполнены - предупреждение, а не авария. */
    public String runBadge(String status, boolean thresholdsFailed) {
        return switch (status == null ? "" : status) {
            case "FINISHED" -> thresholdsFailed ? "text-bg-warning" : "text-bg-success";
            case "FAILED" -> "text-bg-danger";
            case "ABORTED" -> "text-bg-secondary";
            case "STOPPING" -> "text-bg-warning";
            default -> "text-bg-primary";
        };
    }

    // ------------------------------------------------------------------ переменные запуска

    /** Переменная запуска для страницы запуска и отчёта: где задана (скрипт или сценарий), имя и значение для показа. */
    public record EnvRow(String scope, String name, String value) {
    }

    private static final java.util.regex.Pattern SENSITIVE = java.util.regex.Pattern.compile(
            "(?i).*(pass(word|wd)?|secret|token|api[_-]?key|private[_-]?key|credential|authorization).*");

    /**
     * Значение переменной для показа. Ссылка на секрет ${secret:ИМЯ} показывается как есть (само значение в запуск подставляет агент),
     * а значение переменной с именем, похожим на пароль или токен, скрывается: отчёт уходит людям, которым секрет знать не нужно.
     */
    public static String envValue(String name, String value) {
        if (value == null) {
            return "";
        }
        if (value.contains("${secret:")) {
            return value;
        }
        return name != null && SENSITIVE.matcher(name).matches() && !value.isEmpty() ? "•••••• (скрыто)" : value;
    }

    /** Переменные запуска: общие для скрипта (из снимка запуска) и заданные у сценариев (из конфига k6); служебные не показываются. */
    public static java.util.List<EnvRow> envRows(java.util.Map<String, String> scriptEnv, com.fasterxml.jackson.databind.JsonNode k6Config) {
        java.util.List<EnvRow> out = new java.util.ArrayList<>();
        if (scriptEnv != null) {
            java.util.Map<String, String> sorted = new java.util.TreeMap<>();
            scriptEnv.forEach((k, v) -> {
                if (k != null) {
                    sorted.put(k, v);
                }
            });
            sorted.forEach((k, v) -> out.add(new EnvRow("скрипт", k, envValue(k, v))));
        }
        if (k6Config != null) {
            k6Config.path("scenarios").fields().forEachRemaining(sc -> {
                java.util.Map<String, String> env = new java.util.TreeMap<>();
                sc.getValue().path("env").fields().forEachRemaining(e -> env.put(e.getKey(), e.getValue().asText()));
                env.remove("K6LAB_WARMUP_END_MS");
                env.forEach((k, v) -> out.add(new EnvRow("сценарий " + sc.getKey(), k, envValue(k, v))));
            });
        }
        return out;
    }

    /**
     * Человекочитаемое описание целевой нагрузки операции для отчётов (HTML / DOCX / Markdown):
     * показывает RPS для constant-arrival-rate, пиковый/диапазонный RPS для ramping-arrival-rate
     * и число VU для *-vus / externally-controlled вместо «0.000».
     */
    public String opTargetLabel(ru.k6lab.server.run.RunSnapshot.OpInfo op, com.fasterxml.jackson.databind.JsonNode k6Config) {
        if (op == null) {
            return "—";
        }
        if (k6Config != null && k6Config.path("scenarios").has(op.name())) {
            com.fasterxml.jackson.databind.JsonNode sc = k6Config.path("scenarios").path(op.name());
            String ex = sc.path("executor").asText("");
            double unit = Math.max(1e-9, ru.k6lab.core.k6config.ConfigDuration.seconds(sc.path("timeUnit"), 1));
            switch (ex) {
                case "constant-arrival-rate" -> {
                    double rate = sc.path("rate").asDouble(0) / unit;
                    if (rate > 0) {
                        return fmtRate(rate) + " оп/с";
                    }
                }
                case "ramping-arrival-rate" -> {
                    double peak = sc.path("startRate").asDouble(0) / unit;
                    double minPos = peak > 0 ? peak : Double.POSITIVE_INFINITY;
                    com.fasterxml.jackson.databind.JsonNode stages = sc.path("stages");
                    if (stages.isArray()) {
                        double prev = sc.path("startRate").asDouble(0);
                        for (com.fasterxml.jackson.databind.JsonNode st : stages) {
                            double t = st.path("target").asDouble(0);
                            double dur = ru.k6lab.core.k6config.ConfigDuration.seconds(st.path("duration"), 0);
                            double r = t / unit;
                            if (r > 0) {
                                peak = Math.max(peak, r);
                                if (dur >= 10 && Math.abs(t - prev) < 1e-9) {
                                    minPos = Math.min(minPos, r);
                                }
                            }
                            prev = t;
                        }
                    }
                    if (peak > 0) {
                        if (Double.isFinite(minPos) && minPos > 0 && peak > minPos + 1e-6) {
                            return fmtRate(minPos) + "–" + fmtRate(peak) + " оп/с (пик " + fmtRate(peak) + ")";
                        }
                        return "до " + fmtRate(peak) + " оп/с";
                    }
                }
                case "constant-vus", "per-vu-iterations", "shared-iterations" -> {
                    long vus = sc.path("vus").asLong(0);
                    if (vus > 0) {
                        return vus + " VU";
                    }
                }
                case "ramping-vus" -> {
                    long peakVus = sc.path("startVUs").asLong(0);
                    com.fasterxml.jackson.databind.JsonNode stages = sc.path("stages");
                    if (stages.isArray()) {
                        for (com.fasterxml.jackson.databind.JsonNode st : stages) {
                            peakVus = Math.max(peakVus, st.path("target").asLong(0));
                        }
                    }
                    if (peakVus > 0) {
                        return "до " + peakVus + " VU";
                    }
                }
                case "externally-controlled" -> {
                    long maxVus = sc.path("maxVUs").asLong(sc.path("vus").asLong(0));
                    return maxVus > 0 ? "внешнее упр. (до " + maxVus + " VU)" : "внешнее управление";
                }
                default -> {
                }
            }
        }
        if (op.ratePerSec() > 0) {
            return fmtRate(op.ratePerSec()) + " оп/с";
        }
        return "по сценарию k6";
    }

    private static String fmtRate(double v) {
        if (Math.abs(v - Math.rint(v)) < 1e-6) {
            return String.format(Locale.ROOT, "%.0f", v);
        }
        if (v >= 10) {
            return String.format(Locale.ROOT, "%.1f", v);
        }
        return String.format(Locale.ROOT, "%.2f", v);
    }
}
