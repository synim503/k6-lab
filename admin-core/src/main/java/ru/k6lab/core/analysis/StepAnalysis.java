package ru.k6lab.core.analysis;

import java.util.List;
import java.util.Map;

/** Типы анализа результатов по ступеням. */
public final class StepAnalysis {

    private StepAnalysis() {
    }

    /** SLA операции: перцентиль, порог времени (мс), допустимый процент ошибок. */
    public record OpSla(String operation, int percentile, double thresholdMs, double maxErrorPct) {
    }

    /** Измеренные значения операции на участке удержания (перцентили - только из native histograms). */
    public record OpMetrics(String operation, double targetRatePerSec, Double actualRatePerSec,
                            Double p50, Double p90, Double p95, Double p99, Double errorPct, Double dropped,
                            boolean disabled) {

        public OpMetrics(String operation, double targetRatePerSec, Double actualRatePerSec,
                         Double p50, Double p90, Double p95, Double p99, Double errorPct, Double dropped) {
            this(operation, targetRatePerSec, actualRatePerSec, p50, p90, p95, p99, errorPct, dropped, false);
        }

        public Double percentile(int p) {
            return switch (p) {
                case 50 -> p50;
                case 90 -> p90;
                case 95 -> p95;
                case 99 -> p99;
                default -> p95 != null ? p95 : (p99 != null ? p99 : p90);
            };
        }

        /** Отклонение фактической интенсивности от целевой, %. */
        public Double deviationPct() {
            if (actualRatePerSec == null || targetRatePerSec <= 0) {
                return null;
            }
            return (actualRatePerSec - targetRatePerSec) / targetRatePerSec * 100.0;
        }
    }

    /** Пороги успешности ступени (по умолчанию - из ТЗ; настраиваются в сценарии). */
    public record SuccessCriteria(double minRatePct, double maxDropped, double maxCpuPct, double maxDroppedPct) {
        public SuccessCriteria(double minRatePct, double maxDropped, double maxCpuPct) {
            this(minRatePct, maxDropped, maxCpuPct, 0.0);
        }

        public static SuccessCriteria defaults() {
            return new SuccessCriteria(95.0, 0.0, 80.0, 0.0);
        }
    }

    public record OpVerdict(String operation, boolean slaOk, boolean errorsOk, boolean rateOk, boolean droppedOk,
                            boolean dataMissing, Double deviationPct) {
        public boolean ok() {
            return slaOk && errorsOk && rateOk && droppedOk && !dataMissing;
        }
    }

    /** Кастомное правило проверки метрики из Prometheus наравне с SLA (например, CPU сервера <= 80%, RAM <= 85%, пул соединений БД <= 90). */
    public record CustomCheck(String name, String promql, String cmp, double threshold, String unit,
                              boolean stepSla, boolean autoStop, Long sourceId, String agg) {

        /** Правило с агрегацией по умолчанию (WORST - худшее за ступень с защитой от разовых всплесков). */
        public CustomCheck(String name, String promql, String cmp, double threshold, String unit,
                           boolean stepSla, boolean autoStop, Long sourceId) {
            this(name, promql, cmp, threshold, unit, stepSla, autoStop, sourceId, "WORST");
        }

        /** Правило к основному Prometheus (sourceId = null, agg = WORST). */
        public CustomCheck(String name, String promql, String cmp, double threshold, String unit,
                           boolean stepSla, boolean autoStop) {
            this(name, promql, cmp, threshold, unit, stepSla, autoStop, null, "WORST");
        }

        /** Правило без контроля SLA и автостопа: опрашивается справочно в режиме «Только наблюдение». */
        public boolean observationOnly() {
            return !stepSla && !autoStop;
        }

        public boolean upperBound() {
            String c = normalizedCmp();
            return "LTE".equals(c) || "LT".equals(c);
        }

        /** Нормализованный способ агрегации точек на окне ступени: WORST (по умолчанию), AVG, P95, LAST. */
        public String normalizedAgg() {
            if (agg == null || agg.isBlank()) {
                return "WORST";
            }
            return switch (agg.trim().toUpperCase(java.util.Locale.ROOT)) {
                case "AVG", "MEAN", "AVERAGE" -> "AVG";
                case "P95", "P05", "P5", "PERCENTILE", "QUANTILE" -> "P95";
                case "LAST", "END" -> "LAST";
                default -> "WORST";
            };
        }

        public String aggTitle() {
            return switch (normalizedAgg()) {
                case "AVG" -> "Среднее за ступень";
                case "P95" -> upperBound() ? "p95 за ступень" : "p5 за ступень";
                case "LAST" -> "На конец ступени";
                default -> "Худшее за ступень";
            };
        }

        public String aggShortTitle() {
            return switch (normalizedAgg()) {
                case "AVG" -> "среднее";
                case "P95" -> upperBound() ? "p95" : "p5";
                case "LAST" -> "на конец";
                default -> "худшее";
            };
        }

        public String roleTitle(String slaLabel) {
            if (stepSla && autoStop) {
                return "SLA + Автостоп";
            }
            if (stepSla) {
                return slaLabel;
            }
            if (autoStop) {
                return "Автостоп";
            }
            return "Только наблюдение";
        }

        /** Нормализованный оператор сравнения: LTE (<=), LT (<), GTE (>=), GT (>). По умолчанию LTE. */
        public String normalizedCmp() {
            if (cmp == null || cmp.isBlank()) {
                return "LTE";
            }
            return switch (cmp.trim().toUpperCase(java.util.Locale.ROOT)) {
                case "LTE", "<=", "≤" -> "LTE";
                case "LT", "<" -> "LT";
                case "GTE", ">=", "≥" -> "GTE";
                case "GT", ">" -> "GT";
                default -> "LTE";
            };
        }

        public String cmpSymbol() {
            return switch (normalizedCmp()) {
                case "LT" -> "<";
                case "GTE" -> "≥";
                case "GT" -> ">";
                default -> "≤";
            };
        }

        public String violationSymbol() {
            return switch (normalizedCmp()) {
                case "LT" -> "≥";
                case "GTE" -> "<";
                case "GT" -> "≤";
                default -> ">";
            };
        }

        /** Проверяет, укладывается ли измеренное значение в допустимый порог правила. */
        public boolean passes(double value) {
            return switch (normalizedCmp()) {
                case "LT" -> value < threshold;
                case "GTE" -> value >= threshold;
                case "GT" -> value > threshold;
                default -> value <= threshold;
            };
        }

        public String formatThreshold() {
            String num = formatMetricNumber(threshold);
            String u = unit == null || unit.isBlank() ? "" : " " + unit.trim();
            return cmpSymbol() + " " + num + u;
        }

        public String formatViolation(double actual, String seriesLabel) {
            return formatViolationWithAgg(actual, seriesLabel, false);
        }

        public String formatStepViolation(double actual, String seriesLabel) {
            return formatViolationWithAgg(actual, seriesLabel, !"WORST".equals(normalizedAgg()));
        }

        private String formatViolationWithAgg(double actual, String seriesLabel, boolean includeAgg) {
            String actStr = formatMetricNumber(actual);
            String thrStr = formatMetricNumber(threshold);
            if (actStr.equals(thrStr) && Double.compare(actual, threshold) != 0
                    && Double.isFinite(actual) && Double.isFinite(threshold)) {
                actStr = formatHighPrecision(actual);
                thrStr = formatHighPrecision(threshold);
            }
            String u = unit == null || unit.isBlank() ? "" : " " + unit.trim();
            String aggSuffix = includeAgg ? " [" + aggShortTitle() + "]" : "";
            String labelSuffix = seriesLabel == null || seriesLabel.isBlank() ? "" : " (" + seriesLabel + ")";
            return name + aggSuffix + labelSuffix + ": " + actStr + u + " " + violationSymbol() + " " + thrStr + u;
        }

        private static String formatMetricNumber(double v) {
            if (!Double.isFinite(v)) {
                return String.valueOf(v);
            }
            if (v == Math.rint(v) && Math.abs(v) < 1e15) {
                return Long.toString((long) v);
            }
            double abs = Math.abs(v);
            if (abs >= 10.0) {
                return java.math.BigDecimal.valueOf(v)
                        .setScale(2, java.math.RoundingMode.HALF_UP)
                        .stripTrailingZeros()
                        .toPlainString();
            }
            if (abs >= 1.0) {
                return java.math.BigDecimal.valueOf(v)
                        .setScale(2, java.math.RoundingMode.HALF_UP)
                        .stripTrailingZeros()
                        .toPlainString();
            }
            return new java.math.BigDecimal(Double.toString(v))
                    .round(new java.math.MathContext(3, java.math.RoundingMode.HALF_UP))
                    .stripTrailingZeros()
                    .toPlainString();
        }

        private static String formatHighPrecision(double v) {
            if (v == Math.rint(v) && Math.abs(v) < 1e15) {
                return Long.toString((long) v);
            }
            return new java.math.BigDecimal(Double.toString(v))
                    .round(new java.math.MathContext(6, java.math.RoundingMode.HALF_UP))
                    .stripTrailingZeros()
                    .toPlainString();
        }
    }

    /** Результат проверки одного кастомного правила Prometheus за окно. */
    public record CustomCheckResult(CustomCheck check, Double value, String worstSeries, boolean ok, boolean dataMissing) {
    }

    public enum Status { SUCCESS, FAILED, UNRELIABLE }

    public record StepVerdict(int stepNo, Status status, List<OpVerdict> operations, List<String> reasons) {
        public boolean success() {
            return status == Status.SUCCESS;
        }
    }

    public static StepVerdict analyze(int stepNo, boolean reliable, boolean generatorsOverloaded,
                                      List<OpMetrics> metrics, Map<String, OpSla> sla, SuccessCriteria c) {
        return analyze(stepNo, reliable, generatorsOverloaded, metrics, sla, c, List.of(), 60L);
    }

    public static StepVerdict analyze(int stepNo, boolean reliable, boolean generatorsOverloaded,
                                      List<OpMetrics> metrics, Map<String, OpSla> sla, SuccessCriteria c,
                                      List<CustomCheckResult> customChecks) {
        return analyze(stepNo, reliable, generatorsOverloaded, metrics, sla, c, customChecks, 60L);
    }

    public static StepVerdict analyze(int stepNo, boolean reliable, boolean generatorsOverloaded,
                                      List<OpMetrics> metrics, Map<String, OpSla> sla, SuccessCriteria c,
                                      List<CustomCheckResult> customChecks, long winSec) {
        long effWinSec = winSec > 0 ? winSec : 60L;
        java.util.ArrayList<OpVerdict> ops = new java.util.ArrayList<>();
        java.util.ArrayList<String> reasons = new java.util.ArrayList<>();
        for (OpMetrics m : metrics) {
            OpSla s = sla.get(m.operation());
            if (s == null) {
                throw new IllegalArgumentException("Нет SLA для операции " + m.operation());
            }
            Double p = finite(m.percentile(s.percentile()));
            Double err = finite(m.errorPct());
            Double rate = finite(m.actualRatePerSec());
            Double dropped = finite(m.dropped());
            boolean disabledZeroTarget = m.disabled()
                    || (m.targetRatePerSec() <= 0 && (rate == null || rate <= 0.0) && p == null && (err == null || err <= 0.0));
            boolean missing = !disabledZeroTarget && (p == null || err == null || rate == null);
            boolean slaOk = disabledZeroTarget ? (p == null || p <= s.thresholdMs()) : (p != null && p <= s.thresholdMs());
            boolean errorsOk = disabledZeroTarget ? (err == null || err <= s.maxErrorPct()) : (err != null && err <= s.maxErrorPct());
            Double dev = m.deviationPct();
            boolean rateOk = m.targetRatePerSec() <= 0 || (rate != null
                    && rate >= m.targetRatePerSec() * c.minRatePct() / 100.0);
            boolean droppedOk;
            if (dropped == null) {
                droppedOk = true;
            } else if (c.maxDroppedPct() > 0) {
                // Допустимая доля дропов за реальную длительность окна ступени effWinSec либо абсолютный лимит maxDropped
                double plannedTotal = m.targetRatePerSec() > 0
                        ? m.targetRatePerSec() * effWinSec
                        : (rate != null ? rate * effWinSec + dropped : dropped);
                double approxPct = plannedTotal > 0 ? (dropped / plannedTotal) * 100.0 : 0.0;
                droppedOk = dropped <= c.maxDropped() || approxPct <= c.maxDroppedPct();
            } else {
                droppedOk = dropped <= c.maxDropped();
            }
            OpVerdict v = new OpVerdict(m.operation(), slaOk, errorsOk, rateOk, droppedOk, missing, dev);
            ops.add(v);
            if (missing) {
                reasons.add(m.operation() + ": нет данных");
            }
            if (p != null && !slaOk) {
                reasons.add(String.format(java.util.Locale.ROOT, "%s: p%d = %.0f мс > SLA %.0f мс", m.operation(),
                        s.percentile(), p, s.thresholdMs()));
            }
            if (err != null && !errorsOk) {
                reasons.add(String.format(java.util.Locale.ROOT, "%s: ошибки %.2f%% > %.2f%%", m.operation(), err, s.maxErrorPct()));
            }
            if (!rateOk && rate != null) {
                reasons.add(String.format(java.util.Locale.ROOT, "%s: интенсивность %.1f%% от цели (< %.0f%%)", m.operation(),
                        rate / m.targetRatePerSec() * 100.0, c.minRatePct()));
            }
            if (!droppedOk) {
                reasons.add(m.operation() + ": dropped_iterations = " + dropped.longValue());
            }
        }
        boolean customFailed = false;
        if (customChecks != null) {
            for (CustomCheckResult cr : customChecks) {
                if (cr.check() == null || !cr.check().stepSla()) {
                    continue;
                }
                if (cr.dataMissing() || cr.value() == null || !Double.isFinite(cr.value())) {
                    customFailed = true;
                    String detail = cr.worstSeries() != null && !cr.worstSeries().isBlank()
                            ? " (" + cr.worstSeries() + ")" : "";
                    reasons.add(cr.check().name() + ": нет данных" + detail);
                } else if (!cr.ok()) {
                    customFailed = true;
                    reasons.add(cr.check().formatStepViolation(cr.value(), cr.worstSeries()));
                }
            }
        }
        if (ops.isEmpty() && sla != null && !sla.isEmpty()) {
            reasons.add("нет метрик ни по одной операции");
        }
        if (generatorsOverloaded) {
            reasons.add("генераторы перегружены (CPU > " + (int) c.maxCpuPct() + "%) - результат не отражает возможности системы");
        }
        Status status;
        if (!reliable) {
            status = Status.UNRELIABLE;
            reasons.add(0, "ступень недостоверна: генератор отсутствовал во время ступени");
        } else if (generatorsOverloaded || customFailed || ops.stream().anyMatch(o -> !o.ok())
                || (ops.isEmpty() && sla != null && !sla.isEmpty())) {
            status = Status.FAILED;
        } else {
            status = Status.SUCCESS;
        }
        return new StepVerdict(stepNo, status, ops, reasons);
    }

    private static Double finite(Double v) {
        return v != null && Double.isFinite(v) ? v : null;
    }
}
