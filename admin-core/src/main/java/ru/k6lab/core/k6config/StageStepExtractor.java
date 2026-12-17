package ru.k6lab.core.k6config;

import com.fasterxml.jackson.databind.JsonNode;
import ru.k6lab.core.profile.StepPlan;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Определяет ступени нагрузки («поиск максимума» и тесты подтверждения с разгоном) из стадий сценариев k6 (ramping-arrival-rate / ramping-vus).
 * Ступенью считается полка — стадия с постоянным ненулевым уровнем (target == предыдущее значение) длительностью от 10 с,
 * идущая после прогрева.
 */
public final class StageStepExtractor {

    private static final int MIN_HOLD_SEC = 10;

    private record Plateau(int startSec, int endSec, double target, double normalizedLoad) {
    }

    private StageStepExtractor() {
    }

    public static List<StepPlan> extract(JsonNode config, int warmupEndSec) {
        return extract(config, warmupEndSec, Map.of(), Map.of());
    }

    /**
     * Извлекает ступени удержания. Если в {@code nominalRates} для выбранного сценария передана номинальная нагрузка 100%
     * (оп/с для ramping-arrival-rate или число VU для ramping-vus из базового профиля скрипта), процент ступени считается
     * от неё (например, 40% -> 60% -> 80% -> 100% -> 120%), а не принудительно принимает 1-ю ступень за 100%.
     */
    public static List<StepPlan> extract(JsonNode config, int warmupEndSec, Map<String, Double> nominalRates) {
        return extract(config, warmupEndSec, nominalRates, nominalRates);
    }

    private record Candidate(String name, boolean arrival, List<Plateau> plateaus, int coverageSec, double peakLoad) {
    }

    public static List<StepPlan> extract(JsonNode config, int warmupEndSec, Map<String, Double> nominalRates,
                                         Map<String, Double> nominalVus) {
        JsonNode scenarios = config == null ? null : config.path("scenarios");
        if (scenarios == null || !scenarios.isObject()) {
            return List.of();
        }
        List<Candidate> candidates = new ArrayList<>();
        int maxCoverage = 0;
        for (var it = scenarios.fields(); it.hasNext(); ) {
            var entry = it.next();
            JsonNode sc = entry.getValue();
            String ex = sc.path("executor").asText("");
            if (!"ramping-arrival-rate".equals(ex) && !"ramping-vus".equals(ex)) {
                continue;
            }
            boolean arrival = "ramping-arrival-rate".equals(ex);
            List<Plateau> found = plateaus(sc, warmupEndSec, arrival);
            if (found.size() >= 2) {
                int coverage = 0;
                double peakLoad = 0;
                for (Plateau p : found) {
                    coverage += Math.max(0, p.endSec() - p.startSec());
                    peakLoad = Math.max(peakLoad, p.normalizedLoad());
                }
                maxCoverage = Math.max(maxCoverage, coverage);
                candidates.add(new Candidate(entry.getKey(), arrival, found, coverage, peakLoad));
            }
        }
        if (candidates.isEmpty()) {
            return List.of();
        }
        // Короткие фоновые сценарии (покрывающие < 50% длительности полок основного сценария) не перехватывают роль ведущего
        double minSubstantialCoverage = maxCoverage * 0.5;
        Candidate winner = null;
        for (Candidate c : candidates) {
            boolean cMajor = c.coverageSec() >= minSubstantialCoverage;
            if (winner == null) {
                winner = c;
                continue;
            }
            boolean wMajor = winner.coverageSec() >= minSubstantialCoverage;
            if (cMajor != wMajor) {
                if (cMajor) {
                    winner = c;
                }
                continue;
            }
            if (c.plateaus().size() > winner.plateaus().size()
                    || (c.plateaus().size() == winner.plateaus().size() && c.coverageSec() > winner.coverageSec())
                    || (c.plateaus().size() == winner.plateaus().size() && c.coverageSec() == winner.coverageSec()
                    && c.peakLoad() > winner.peakLoad())) {
                winner = c;
            }
        }
        List<Plateau> best = winner.plateaus();
        String bestName = winner.name();
        boolean bestArrival = winner.arrival();
        Double nominal = resolveNominal(bestName, bestArrival, nominalRates, nominalVus);
        boolean useNominal = nominal != null && Double.isFinite(nominal) && nominal > 0 && best.get(0).normalizedLoad() > 0;
        double baseTarget = useNominal ? nominal : best.get(0).target();
        List<StepPlan> out = new ArrayList<>(best.size());
        int prevEnd = 0;
        for (int i = 0; i < best.size(); i++) {
            Plateau p = best.get(i);
            int ramp = Math.max(0, p.startSec() - prevEnd);
            int hold = Math.max(1, p.endSec() - p.startSec());
            double val = useNominal ? p.normalizedLoad() : p.target();
            double pct = Math.round((val / baseTarget) * 1000.0) / 10.0;
            String lbl = (pct == Math.rint(pct) ? String.format(Locale.ROOT, "%.0f%%", pct) : String.format(Locale.ROOT, "%.1f%%", pct));
            out.add(new StepPlan(i + 1, pct, ramp, hold, lbl));
            prevEnd = p.endSec();
        }
        return out;
    }

    /**
     * Для одноступенчатого теста подтверждения/стабильности (ramping-* с 1 полкой и предшествующим разгоном, например 3m разгон -> 60m полка):
     * выделяет время разгона отдельно от удержания, чтобы разгон не занижал среднюю интенсивность на полке.
     */
    public static List<StepPlan> extractSingleStepWithRamp(JsonNode config, int warmupEndSec, Map<String, Double> nominalRates) {
        return extractSingleStepWithRamp(config, warmupEndSec, nominalRates, nominalRates);
    }

    public static List<StepPlan> extractSingleStepWithRamp(JsonNode config, int warmupEndSec, Map<String, Double> nominalRates,
                                                           Map<String, Double> nominalVus) {
        JsonNode scenarios = config == null ? null : config.path("scenarios");
        if (scenarios == null || !scenarios.isObject()) {
            return List.of();
        }
        Plateau best = null;
        String bestName = null;
        boolean bestArrival = true;
        for (var it = scenarios.fields(); it.hasNext(); ) {
            var entry = it.next();
            JsonNode sc = entry.getValue();
            String ex = sc.path("executor").asText("");
            if (!"ramping-arrival-rate".equals(ex) && !"ramping-vus".equals(ex)) {
                continue;
            }
            boolean arrival = "ramping-arrival-rate".equals(ex);
            List<Plateau> found = plateaus(sc, warmupEndSec, arrival);
            if (found.size() == 1) {
                Plateau p = found.get(0);
                if (p.startSec() > 0 && (best == null || (p.endSec() - p.startSec()) > (best.endSec() - best.startSec()))) {
                    best = p;
                    bestName = entry.getKey();
                    bestArrival = arrival;
                }
            }
        }
        if (best == null) {
            return List.of();
        }
        Double nominal = resolveNominal(bestName, bestArrival, nominalRates, nominalVus);
        double pct = (nominal != null && Double.isFinite(nominal) && nominal > 0 && best.normalizedLoad() > 0)
                ? Math.round((best.normalizedLoad() / nominal) * 1000.0) / 10.0
                : 100.0;
        String lbl = (pct == Math.rint(pct) ? String.format(Locale.ROOT, "%.0f%%", pct) : String.format(Locale.ROOT, "%.1f%%", pct));
        return List.of(new StepPlan(1, pct, best.startSec(), Math.max(1, best.endSec() - best.startSec()), lbl));
    }

    private static Double resolveNominal(String name, boolean arrival, Map<String, Double> nominalRates,
                                         Map<String, Double> nominalVus) {
        if (name == null) {
            return null;
        }
        if (!arrival) {
            return nominalVus != null ? nominalVus.get(name) : null;
        }
        return nominalRates != null ? nominalRates.get(name) : null;
    }

    private static List<Plateau> plateaus(JsonNode sc, int warmupEndSec, boolean arrival) {
        JsonNode stages = sc.path("stages");
        if (!stages.isArray() || stages.isEmpty()) {
            return List.of();
        }
        double t = ConfigDuration.seconds(sc.path("startTime"), 0);
        double unit = arrival ? Math.max(1e-9, ConfigDuration.seconds(sc.path("timeUnit"), 1)) : 1.0;
        double prev = sc.path(arrival ? "startRate" : "startVUs").asDouble(0);
        int warm = scenarioWarmupEndSec(sc, warmupEndSec);
        List<Plateau> out = new ArrayList<>();
        for (JsonNode st : stages) {
            double dur = ConfigDuration.seconds(st.path("duration"), 0);
            double target = st.path("target").asDouble(0);
            double end = t + Math.max(0, dur);
            if (dur > 0 && target > 0 && Math.abs(target - prev) < 1e-9) {
                int s0 = (int) Math.round(Math.max(t, warm));
                int s1 = (int) Math.round(end);
                if (s1 - s0 >= MIN_HOLD_SEC) {
                    // Для ramping-arrival-rate нормируем в оп/с (target / timeUnit), для ramping-vus — целевые VU (target)
                    double normalizedLoad = arrival ? target / unit : target;
                    if (!out.isEmpty()) {
                        Plateau last = out.get(out.size() - 1);
                        if (Math.abs(last.target() - target) < 1e-9 && s0 <= last.endSec() + 1) {
                            out.set(out.size() - 1, new Plateau(last.startSec(), Math.max(last.endSec(), s1), target, normalizedLoad));
                            t = end;
                            prev = target;
                            continue;
                        }
                    }
                    out.add(new Plateau(s0, s1, target, normalizedLoad));
                }
            }
            t = end;
            prev = target;
        }
        return out;
    }

    private static int scenarioWarmupEndSec(JsonNode sc, int fallbackWarmupEndSec) {
        JsonNode wMs = sc.path("env").path(K6ConfigGenerator.WARMUP_END_ENV);
        if (!wMs.isMissingNode() && !wMs.isNull()) {
            try {
                long ms = wMs.isNumber() ? wMs.asLong() : Long.parseLong(wMs.asText().trim());
                return (int) Math.max(0, Math.round(ms / 1000.0));
            } catch (NumberFormatException ignored) {
            }
        }
        return Math.max(0, fallbackWarmupEndSec);
    }
}
