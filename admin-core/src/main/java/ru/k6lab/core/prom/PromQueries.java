package ru.k6lab.core.prom;

/**
 * Построение PromQL-запросов к метрикам k6 (remote write; гистограммы - native либо классические _bucket{le}).
 * <p>
 * Все перцентили считаются ТОЛЬКО через {@code histogram_quantile} по native histograms за окно: сначала
 * суммирование гистограмм по всем генераторам (sum), затем квантиль - это единственный корректный способ агрегации.
 * Перцентили из summary и REST API k6 накопительные, считаются на одном генераторе и в анализе не используются.
 * Имена метрик не зашиты в код: они задаются {@link Names} (настройка, проверяется диагностикой).
 */
public final class PromQueries {

    private PromQueries() {
    }

    /** Имена метрик в Prometheus (с суффиксами единиц). По умолчанию - по документации k6 для native histograms. */
    public record Names(String opDuration, String iterationDuration, String iterations, String dropped, String opCount,
                        String opErrors, String httpReqFailed, String checks, String vus, boolean classic,
                        String httpReqDuration) {

        public Names {
            if (httpReqDuration == null || httpReqDuration.isBlank()) {
                httpReqDuration = defaultHttpReqDuration(iterationDuration);
            }
        }

        /** Обратная совместимость: httpReqDuration вычисляется из iterationDuration по умолчанию. */
        public Names(String opDuration, String iterationDuration, String iterations, String dropped, String opCount,
                     String opErrors, String httpReqFailed, String checks, String vus, boolean classic) {
            this(opDuration, iterationDuration, iterations, dropped, opCount, opErrors, httpReqFailed, checks, vus,
                    classic, defaultHttpReqDuration(iterationDuration));
        }

        /** native histograms (по умолчанию в этом конструкторе). */
        public Names(String opDuration, String iterationDuration, String iterations, String dropped, String opCount,
                     String opErrors, String httpReqFailed, String checks, String vus) {
            this(opDuration, iterationDuration, iterations, dropped, opCount, opErrors, httpReqFailed, checks, vus,
                    false, defaultHttpReqDuration(iterationDuration));
        }

        /** С явным именем метрики http_req_duration (native histograms по умолчанию). */
        public Names(String opDuration, String iterationDuration, String iterations, String dropped, String opCount,
                     String opErrors, String httpReqFailed, String checks, String vus, String httpReqDuration) {
            this(opDuration, iterationDuration, iterations, dropped, opCount, opErrors, httpReqFailed, checks, vus,
                    false, httpReqDuration);
        }

        /** Максимум VU (vus_max): к имени метрики vus добавляется суффикс _max. */
        public String vusMax() {
            return vus + "_max";
        }

        public static String defaultHttpReqDuration(String iterationDuration) {
            return iterationDuration != null && iterationDuration.contains("iteration_duration")
                    ? iterationDuration.replace("iteration_duration", "http_req_duration")
                    : "k6_http_req_duration_seconds";
        }

        public static Names defaults() {
            return new Names("k6_op_duration_seconds", "k6_iteration_duration_seconds", "k6_iterations_total",
                    "k6_dropped_iterations_total", "k6_op_count_total", "k6_op_errors_total", "k6_http_req_failed_rate",
                    "k6_checks_rate", "k6_vus", false, "k6_http_req_duration_seconds");
        }

        /** Те же имена, но гистограммы - классические (_bucket{le}), которые агент формирует из native histograms. */
        public Names withClassic(boolean classic) {
            return new Names(opDuration, iterationDuration, iterations, dropped, opCount, opErrors, httpReqFailed, checks,
                    vus, classic, httpReqDuration);
        }
    }

    /** Источник метрик SLA: helper (op_duration/op_errors) либо iteration_duration + http_req_failed/checks. */
    public enum FailureSource { HELPER, HTTP, CHECKS }

    private static String selector(String metric, long runId, String scenarioFilter) {
        return selector(metric, runId, scenarioFilter, false, false);
    }

    private static String selector(String metric, long runId, String scenarioFilter, boolean regex) {
        return selector(metric, runId, scenarioFilter, regex, false);
    }

    private static String selector(String metric, long runId, String scenarioFilter, boolean regex, boolean excludeWarmup) {
        StringBuilder sb = new StringBuilder(metric).append("{test_run_id=\"").append(runId).append('"');
        if (scenarioFilter != null) {
            sb.append(regex ? ",scenario=~\"" : ",scenario=\"").append(escape(scenarioFilter)).append('"');
        }
        if (excludeWarmup) {
            sb.append(",phase!=\"warmup\"");
        }
        return sb.append('}').toString();
    }

    static String escape(String v) {
        return v.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n").replace("\r", "\\r");
    }

    /** Экранирует метасимволы RE2/PromQL-регулярного выражения для точного сопоставления литерального имени операции. */
    public static String escapeRegex(String literal) {
        if (literal == null || literal.isEmpty()) {
            return "";
        }
        StringBuilder sb = new StringBuilder(literal.length() + 8);
        for (int i = 0; i < literal.length(); i++) {
            char c = literal.charAt(i);
            if ("\\.*+?^$()[]{}|".indexOf(c) >= 0) {
                sb.append('\\');
            }
            sb.append(c);
        }
        return sb.toString();
    }

    private static String scenarioAlternation(java.util.Collection<String> scenarios) {
        StringBuilder sb = new StringBuilder();
        for (String sc : scenarios) {
            if (sc == null || sc.isBlank()) {
                continue;
            }
            if (sb.length() > 0) {
                sb.append('|');
            }
            sb.append(escapeRegex(sc));
        }
        return sb.toString();
    }

    private static String range(long seconds) {
        return Math.max(1, seconds) + "s";
    }

    /**
     * Перцентиль времени отклика, мс, по каждой операции (scenario) за окно: время HTTP-запросов (http_req_duration);
     * при helper - время операции op() (op_duration, для старых запусков).
     */
    public static String percentileMs(Names n, boolean helper, int percentile, long runId, long rangeSec) {
        if (helper) {
            return quantile(n.opDuration(), n.classic(), percentile, runId, null, false, true, rangeSec);
        }
        // у сценариев без HTTP-запросов (gRPC, брокеры, SQL) http_req_duration нет: для них берётся время итерации, иначе SLA было бы «нет данных»
        return "(" + quantile(n.httpReqDuration(), n.classic(), percentile, runId, null, false, rangeSec) + ") or ("
                + quantile(n.iterationDuration(), n.classic(), percentile, runId, null, false, rangeSec) + ")";
    }

    /** Перцентиль времени HTTP-запросов (http_req_duration), мс, с опциональным фильтром по одной операции scenario (снижает кардинальность поиска в VictoriaMetrics). */
    public static String httpPercentileMs(Names n, int percentile, long runId, String scenarioFilter, long rangeSec) {
        return quantile(n.httpReqDuration(), n.classic(), percentile, runId, scenarioFilter, false, rangeSec);
    }

    /** Перцентиль времени HTTP-запросов для пачки операций {@code scenario=~"op1|op2|..."} (обход лимита серий пачками вместо поштучного цикла). */
    public static String httpPercentileMsForScenarios(Names n, int percentile, long runId, java.util.Collection<String> scenarios, long rangeSec) {
        if (scenarios == null || scenarios.isEmpty()) {
            return httpPercentileMs(n, percentile, runId, null, rangeSec);
        }
        if (scenarios.size() == 1) {
            return httpPercentileMs(n, percentile, runId, scenarios.iterator().next(), rangeSec);
        }
        return quantile(n.httpReqDuration(), n.classic(), percentile, runId, scenarioAlternation(scenarios), true, rangeSec);
    }

    /** Перцентиль времени метода целиком (итерации: все запросы, паузы и работа генератора), мс, по сценариям. Показатель здоровья генератора, не SLA. */
    public static String iterationPercentileMs(Names n, int percentile, long runId, long rangeSec) {
        return quantile(n.iterationDuration(), n.classic(), percentile, runId, null, false, rangeSec);
    }

    /** Перцентиль времени итерации с опциональным фильтром по конкретной операции scenario. */
    public static String iterationPercentileMs(Names n, int percentile, long runId, String scenarioFilter, long rangeSec) {
        return quantile(n.iterationDuration(), n.classic(), percentile, runId, scenarioFilter, false, rangeSec);
    }

    private static String quantile(String metric, boolean classicHistogram, int percentile, long runId,
                                   String scenarioFilter, boolean regex, long rangeSec) {
        return quantile(metric, classicHistogram, percentile, runId, scenarioFilter, regex, false, rangeSec);
    }

    private static String quantile(String metric, boolean classicHistogram, int percentile, long runId,
                                   String scenarioFilter, boolean regex, boolean excludeWarmup, long rangeSec) {
        if (classicHistogram) {
            // классические корзины: суммируем по всем генераторам с сохранением le, затем квантиль
            return "histogram_quantile(" + (percentile / 100.0) + ", sum by (scenario, le) (increase("
                    + selector(metric + "_bucket", runId, scenarioFilter, regex, excludeWarmup) + "[" + range(rangeSec) + "]))) * 1000";
        }
        return "histogram_quantile(" + (percentile / 100.0) + ", sum by (scenario) (increase("
                + selector(metric, runId, scenarioFilter, regex, excludeWarmup) + "[" + range(rangeSec) + "]))) * 1000";
    }

    /** Фактическая интенсивность, оп/с, по операциям. */
    public static String ratePerSec(Names n, long runId, long rangeSec) {
        return "sum by (scenario) (increase(" + selector(n.iterations(), runId, null) + "[" + range(rangeSec) + "])) / "
                + Math.max(1, rangeSec);
    }

    /** Процент ошибок по операциям. С helper - по счётчикам (корректная агрегация между генераторами). */
    public static String errorPct(Names n, FailureSource source, long runId, long rangeSec) {
        String r = range(rangeSec);
        return switch (source) {
            case HELPER -> {
                String count = "sum by (scenario) (increase(" + selector(n.opCount(), runId, null, false, true) + "[" + r + "]))";
                // при нуле ошибок серия opErrors отсутствует: fallback на 0% только если в окне реально были операции (> 0), иначе «нет данных»
                yield "100 * (sum by (scenario) (increase(" + selector(n.opErrors(), runId, null, false, true) + "[" + r
                        + "])) / (" + count + " > 0) or ((" + count + ") > 0) * 0)";
            }
            case HTTP -> {
                // по счётчикам запросов за окно: http_req_failed в Prometheus - доля с начала теста отдельно по каждому набору меток
                // (status, name, генератор), её среднее не взвешено числом запросов и не относится к окну.
                // Для не-HTTP протоколов (gRPC, Kafka, SQL, WS), где http_req_duration отсутствует, но есть итерации — fallback на 0%.
                yield httpErrorPctForScenario(n, runId, null, rangeSec);
            }
            case CHECKS -> "100 * (1 - avg by (scenario) (avg_over_time(" + selector(n.checks(), runId, null) + "[" + r + "])))";
        };
    }

    /** Процент HTTP-ошибок с опциональным фильтром по одной операции scenario. */
    public static String httpErrorPctForScenario(Names n, long runId, String scenarioFilter, long rangeSec) {
        return httpErrorPctInternal(n, runId, scenarioFilter, false, rangeSec);
    }

    /** Процент HTTP-ошибок для пачки операций {@code scenario=~"op1|op2|..."}. */
    public static String httpErrorPctForScenarios(Names n, long runId, java.util.Collection<String> scenarios, long rangeSec) {
        if (scenarios == null || scenarios.isEmpty()) {
            return httpErrorPctInternal(n, runId, null, false, rangeSec);
        }
        if (scenarios.size() == 1) {
            return httpErrorPctInternal(n, runId, scenarios.iterator().next(), false, rangeSec);
        }
        return httpErrorPctInternal(n, runId, scenarioAlternation(scenarios), true, rangeSec);
    }

    private static String httpErrorPctInternal(Names n, long runId, String scenarioFilter, boolean regex, long rangeSec) {
        String r = range(rangeSec);
        String all = httpCount(n, runId, scenarioFilter, regex, r, false);
        String iterZero = "(sum by (scenario) (increase(" + selector(n.iterations(), runId, scenarioFilter, regex) + "[" + r + "])) > 0) * 0";
        return "(100 * (" + httpCount(n, runId, scenarioFilter, regex, r, true) + " / (" + all + " > 0) or ((" + all + ") > 0) * 0)) or (" + iterZero + ")";
    }

    /** Число HTTP-запросов за окно по операциям (счётчик гистограммы http_req_duration); failedOnly - только неуспешные. */
    private static String httpCount(Names n, long runId, String scenarioFilter, boolean regex, String range, boolean failedOnly) {
        StringBuilder labels = new StringBuilder("{test_run_id=\"").append(runId).append('"');
        if (scenarioFilter != null) {
            labels.append(regex ? ",scenario=~\"" : ",scenario=\"").append(escape(scenarioFilter)).append('"');
        }
        if (failedOnly) {
            labels.append(",expected_response=\"false\"");
        }
        labels.append('}');
        return n.classic()
                ? "sum by (scenario) (increase(" + n.httpReqDuration() + "_count" + labels + "[" + range + "]))"
                : "sum by (scenario) (histogram_count(increase(" + n.httpReqDuration() + labels + "[" + range + "])))";
    }

    /** dropped_iterations за окно по операциям. */
    public static String dropped(Names n, long runId, long rangeSec) {
        return "sum by (scenario) (increase(" + selector(n.dropped(), runId, null) + "[" + range(rangeSec) + "]))";
    }

    /** Мгновенная скорость роста dropped_iterations (ит/с) в моменте по операциям за короткое окно. */
    public static String droppedRatePerSec(Names n, long runId, long rangeSec) {
        long r = Math.max(1, rangeSec);
        return "sum by (scenario) (increase(" + selector(n.dropped(), runId, null) + "[" + range(r) + "])) / " + r;
    }

    /** Суммарные VU run (метрика vus без разбивки по scenario). */
    public static String totalVus(Names n, long runId) {
        return "sum(" + selector(n.vus(), runId, null) + ")";
    }

    /**
     * Нагрузка реально началась: появились завершённые итерации - те же данные, по которым строятся графики интенсивности. Привязка
     * шкалы запуска к ним (а не к появлению VU) даёт полосу прогрева, начинающуюся там же, где начинается график.
     */
    public static String runStarted(Names n, long runId) {
        return "sum(" + selector(n.iterations(), runId, null) + ") > 0";
    }

    /** Суммарный максимум VU run (метрика vus_max без разбивки по scenario). */
    public static String totalVusMax(Names n, long runId) {
        return "sum(" + selector(n.vusMax(), runId, null) + ")";
    }

    /**
     * Время (unix, секунды) последнего принятого Prometheus сэмпла run. По нему считается задержка метрик:
     * remote write + интервал отправки k6, из-за чего данные отстают от реального хода теста.
     */
    public static String lastSampleTime(Names n, long runId) {
        return "max(timestamp(" + selector(n.iterations(), runId, null) + "))";
    }

    /**
     * Время (unix, секунды) свежего сэмпла самого отстающего генератора run:
     * для каждого генератора берётся его последний сэмпл {@code max by (generator)}, затем минимум среди генераторов.
     */
    public static String minGeneratorLastSampleTime(Names n, long runId) {
        return "min(max by (generator) (timestamp(" + selector(n.iterations(), runId, null) + ")))";
    }

    /** Любой ряд run - проверка, что данные пришли. */
    public static String anySeries(String metric, long runId, long rangeSec) {
        return "sum(increase(" + selector(metric, runId, null) + "[" + range(rangeSec) + "]))";
    }
}
