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

    private record Plateau(int startSec, int endSec, double target, double targetPerSec) {
    }

    private StageStepExtractor() {
    }

    public static List<StepPlan> extract(JsonNode config, int warmupEndSec) {
        return extract(config, warmupEndSec, Map.of());
    }

    /**
     * Извлекает ступени удержания. Если в {@code nominalRates} для выбранного сценария передана номинальная интенсивность 100%
     * (из базового профиля скрипта), процент ступени считается от неё (например, 40% -> 60% -> 80% -> 100% -> 120%),
     * а не принудительно принимает 1-ю ступень за 100%.
     */
    public static List<StepPlan> extract(JsonNode config, int warmupEndSec, Map<String, Double> nominalRates) {
        JsonNode scenarios = config == null ? null : config.path("scenarios");
        if (scenarios == null || !scenarios.isObject()) {
            return List.of();
        }
        List<Plateau> best = List.of();
        String bestName = null;
        int bestSpan = 0;
        for (var it = scenarios.fields(); it.hasNext(); ) {
            var entry = it.next();
            JsonNode sc = entry.getValue();
            String ex = sc.path("executor").asText("");
            if (!"ramping-arrival-rate".equals(ex) && !"ramping-vus".equals(ex)) {
                continue;
            }
            List<Plateau> found = plateaus(sc, warmupEndSec, "ramping-arrival-rate".equals(ex));
            if (found.size() >= 2) {
                int span = found.get(found.size() - 1).endSec();
                if (found.size() > best.size() || (found.size() == best.size() && span > bestSpan)) {
                    best = found;
                    bestName = entry.getKey();
                    bestSpan = span;
                }
            }
        }
        if (best.size() < 2) {
            return List.of();
        }
        Double nominal = bestName != null && nominalRates != null ? nominalRates.get(bestName) : null;
        boolean useNominal = nominal != null && Double.isFinite(nominal) && nominal > 0 && best.get(0).targetPerSec() > 0;
        double baseTarget = useNominal ? nominal : best.get(0).target();
        List<StepPlan> out = new ArrayList<>(best.size());
        int prevEnd = 0;
        for (int i = 0; i < best.size(); i++) {
            Plateau p = best.get(i);
            int ramp = Math.max(0, p.startSec() - prevEnd);
            int hold = Math.max(1, p.endSec() - p.startSec());
            double val = useNominal ? p.targetPerSec() : p.target();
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
        JsonNode scenarios = config == null ? null : config.path("scenarios");
        if (scenarios == null || !scenarios.isObject()) {
            return List.of();
        }
        Plateau best = null;
        String bestName = null;
        for (var it = scenarios.fields(); it.hasNext(); ) {
            var entry = it.next();
            JsonNode sc = entry.getValue();
            String ex = sc.path("executor").asText("");
            if (!"ramping-arrival-rate".equals(ex) && !"ramping-vus".equals(ex)) {
                continue;
            }
            List<Plateau> found = plateaus(sc, warmupEndSec, "ramping-arrival-rate".equals(ex));
            if (found.size() == 1) {
                Plateau p = found.get(0);
                if (p.startSec() > 0 && (best == null || (p.endSec() - p.startSec()) > (best.endSec() - best.startSec()))) {
                    best = p;
                    bestName = entry.getKey();
                }
            }
        }
        if (best == null) {
            return List.of();
        }
        Double nominal = bestName != null && nominalRates != null ? nominalRates.get(bestName) : null;
        double pct = (nominal != null && Double.isFinite(nominal) && nominal > 0 && best.targetPerSec() > 0)
                ? Math.round((best.targetPerSec() / nominal) * 1000.0) / 10.0
                : 100.0;
        String lbl = (pct == Math.rint(pct) ? String.format(Locale.ROOT, "%.0f%%", pct) : String.format(Locale.ROOT, "%.1f%%", pct));
        return List.of(new StepPlan(1, pct, best.startSec(), Math.max(1, best.endSec() - best.startSec()), lbl));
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
                    double perSec = arrival ? target / unit : 0.0;
                    if (!out.isEmpty()) {
                        Plateau last = out.get(out.size() - 1);
                        if (Math.abs(last.target() - target) < 1e-9 && s0 <= last.endSec() + 1) {
                            out.set(out.size() - 1, new Plateau(last.startSec(), Math.max(last.endSec(), s1), target, perSec));
                            t = end;
                            prev = target;
                            continue;
                        }
                    }
                    out.add(new Plateau(s0, s1, target, perSec));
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
