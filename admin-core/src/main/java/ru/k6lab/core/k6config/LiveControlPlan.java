package ru.k6lab.core.k6config;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * «Живое» управление интенсивностью во время прогона.
 * <p>
 * k6 не умеет менять rate/stages сценариев после старта; единственный рычаг на лету - число VU исполнителя
 * {@code externally-controlled} через REST API k6. Поэтому в живом режиме все операции выполняет один управляемый сценарий
 * {@value #SCENARIO}: каждый VU делает одну итерацию за период {@code pacingMs}, выбирая операцию взвешенно по её плановой
 * интенсивности (smooth weighted round-robin), и помечает метрики тегом {@code scenario=<операция>}. Тогда
 * <pre>интенсивность = активные VU / pacing</pre>
 * и уровень нагрузки в процентах задаётся числом VU. При нарезке на генераторы k6 сам делит общее число VU по сегментам.
 */
public final class LiveControlPlan {

    public static final String SCENARIO = "k6lab_live";
    public static final String EXEC_FN = "k6labLive";
    /** Обёртка-entrypoint, которую админка кладёт в архив запуска рядом с admin.js. */
    public static final String ENTRYPOINT = "__admin/k6lab-live.js";

    /** Минимум VU на 100% - чтобы шаг регулировки уровня был не грубее ~5%. */
    static final int MIN_VUS_AT_100 = 20;
    static final long MIN_PACING_MS = 1_000;
    static final long MAX_PACING_MS = 120_000;
    public static final double MIN_MAX_PCT = 100;
    public static final double MAX_MAX_PCT = 1000;

    private static final ObjectMapper MAPPER = new ObjectMapper();

    /** Операция живого прогона: плановая интенсивность (оп/с на 100%, весь кластер) и ожидаемая длительность. */
    public record Op(String name, String execFn, double ratePerSec, double expectedDurationSec) {
    }

    private final List<Op> ops;
    private final double totalRatePerSec;
    private final long pacingMs;
    private final double vusAt100;
    private final double maxPct;
    private final double maxRatePerSec;
    private final int maxVus;
    private final int durationSec;

    private LiveControlPlan(List<Op> ops, double totalRatePerSec, long pacingMs, double vusAt100, double maxPct,
                            double maxRatePerSec, int maxVus, int durationSec) {
        this.ops = ops;
        this.totalRatePerSec = totalRatePerSec;
        this.pacingMs = pacingMs;
        this.vusAt100 = vusAt100;
        this.maxPct = maxPct;
        this.maxRatePerSec = maxRatePerSec;
        this.maxVus = maxVus;
        this.durationSec = durationSec;
    }

    /**
     * @param ops            операции живого прогона (допускаются операции с 0 оп/с на старте для включения на лету)
     * @param maxPct         потолок регулировки, % от плана (под него заранее создаются VU)
     * @param durationSec    длительность прогона
     * @param generatorCount число генераторов (минимум по VU на генератор)
     */
    public static LiveControlPlan of(List<Op> ops, double maxPct, int durationSec, int generatorCount) {
        return of(ops, maxPct, durationSec, generatorCount, 0.0);
    }

    /**
     * @param minMaxRatePerSec минимальный суммарный потолок оп/с (например с учётом maxVUs/базы операций, выключенных на старте)
     */
    public static LiveControlPlan of(List<Op> ops, double maxPct, int durationSec, int generatorCount, double minMaxRatePerSec) {
        List<Op> active = new ArrayList<>();
        boolean hasPositive = false;
        if (ops != null) {
            for (Op o : ops) {
                if (o != null && Double.isFinite(o.ratePerSec()) && o.ratePerSec() >= 0 && o.name() != null && o.execFn() != null) {
                    active.add(o);
                    if (o.ratePerSec() > 0) {
                        hasPositive = true;
                    }
                }
            }
        }
        if (active.isEmpty() || !hasPositive) {
            throw new IllegalArgumentException("Для живого управления нужна хотя бы одна операция с интенсивностью больше 0");
        }
        if (!Double.isFinite(maxPct) || maxPct < MIN_MAX_PCT || maxPct > MAX_MAX_PCT) {
            throw new IllegalArgumentException("Потолок живого управления: от " + (int) MIN_MAX_PCT + " до " + (int) MAX_MAX_PCT + " %");
        }
        if (durationSec < 10) {
            throw new IllegalArgumentException("Длительность живого прогона должна быть не меньше 10 секунд");
        }
        int gens = Math.max(1, generatorCount);
        double total = active.stream().mapToDouble(Op::ratePerSec).sum();
        double baseMaxRate = total * maxPct / 100.0;
        double effMaxRate = Double.isFinite(minMaxRatePerSec) && minMaxRatePerSec > baseMaxRate ? minMaxRatePerSec : baseMaxRate;
        double maxDur = active.stream()
                .mapToDouble(o -> Double.isFinite(o.expectedDurationSec()) && o.expectedDurationSec() > 0 ? o.expectedDurationSec() : 0.3)
                .max().orElse(0.3);
        // период итерации: с запасом в 3 ожидаемые длительности (иначе ответ не уложится и интенсивность просядет)
        // и не короче, чем нужно для MIN_VUS_AT_100 VU (иначе регулировка процентами будет слишком грубой)
        long minSafePacing = Math.max(MIN_PACING_MS, (long) Math.ceil(maxDur * 3_000 - 1e-9));
        long pacing = Math.max(minSafePacing, (long) Math.ceil(MIN_VUS_AT_100 / total * 1_000 - 1e-9));
        if (effMaxRate > baseMaxRate + 1e-6) {
            long capVus = Math.max(500L, gens * 150L);
            if (effMaxRate * pacing / 1000.0 > capVus) {
                pacing = Math.max(minSafePacing, (long) Math.floor(capVus * 1000.0 / effMaxRate));
            }
        }
        pacing = Math.min(MAX_PACING_MS, pacing);
        double vus100 = total * pacing / 1000.0;
        int maxVus = Math.max(gens, (int) Math.ceil(effMaxRate * pacing / 1000.0 - 1e-9));
        return new LiveControlPlan(List.copyOf(active), total, pacing, vus100, maxPct, effMaxRate, maxVus, durationSec);
    }

    /** Извлекает целевую пиковую интенсивность (оп/с) сценария arrival-rate из JSON-конфига k6 (0 для VU-исполнителей). */
    public static double scenarioArrivalRatePerSec(com.fasterxml.jackson.databind.JsonNode sc) {
        if (sc == null || !sc.isObject()) {
            return 0;
        }
        String executor = sc.path("executor").asText("");
        if ("constant-arrival-rate".equals(executor)) {
            double unit = ConfigDuration.seconds(sc.path("timeUnit"), 1.0);
            return unit > 0 ? sc.path("rate").asDouble(0) / unit : 0;
        }
        if ("ramping-arrival-rate".equals(executor)) {
            double unit = ConfigDuration.seconds(sc.path("timeUnit"), 1.0);
            if (unit <= 0) {
                return 0;
            }
            double peak = sc.path("startRate").asDouble(0);
            for (com.fasterxml.jackson.databind.JsonNode st : sc.path("stages")) {
                peak = Math.max(peak, st.path("target").asDouble(0));
            }
            return peak / unit;
        }
        return 0;
    }

    /** Проверяет допустимость границ живого управления (потолок 100..1000%, старт 1..maxPct%). */
    public static void validateBounds(double startPct, double maxPct) {
        if (!Double.isFinite(maxPct) || maxPct < MIN_MAX_PCT || maxPct > MAX_MAX_PCT) {
            throw new IllegalArgumentException("Потолок живого управления: от " + (int) MIN_MAX_PCT + " до " + (int) MAX_MAX_PCT + " %");
        }
        if (!Double.isFinite(startPct) || startPct < 1 || startPct > maxPct) {
            throw new IllegalArgumentException("Стартовый уровень живого прогона: от 1 до " + (int) maxPct + " %");
        }
    }

    /**
     * Строит и валидирует план живого управления по итоговому JSON-конфигу k6 (для проверки на этапе планирования).
     */
    public static LiveControlPlan of(com.fasterxml.jackson.databind.JsonNode config, int generatorCount, double startPct, double maxPct) {
        return of(config, Map.of(), generatorCount, startPct, maxPct);
    }

    /**
     * Строит и валидирует план живого управления по итоговому JSON-конфигу k6 с учётом ожидаемых длительностей операций.
     */
    public static LiveControlPlan of(com.fasterxml.jackson.databind.JsonNode config, Map<String, Double> expectedDurationByOp,
                                     int generatorCount, double startPct, double maxPct) {
        validateBounds(startPct, maxPct);
        List<Op> ops = new ArrayList<>();
        if (config != null && config.path("scenarios").isObject()) {
            boolean anyPos = false;
            List<com.fasterxml.jackson.databind.JsonNode> ecNodes = new ArrayList<>();
            List<String> ecNames = new ArrayList<>();
            config.path("scenarios").fields().forEachRemaining(entry -> {
                String name = entry.getKey();
                com.fasterxml.jackson.databind.JsonNode sc = entry.getValue();
                String execFn = sc.hasNonNull("exec") ? sc.get("exec").asText() : "default";
                Double expDur = expectedDurationByOp != null ? expectedDurationByOp.get(name) : null;
                double dur = expDur != null && Double.isFinite(expDur) && expDur > 0 ? expDur : 0.3;
                double rate = scenarioArrivalRatePerSec(sc);
                if (rate <= 0 && "externally-controlled".equals(sc.path("executor").asText(""))) {
                    double vus = Math.max(0, sc.path("vus").asDouble(0));
                    double effDur = expDur != null && Double.isFinite(expDur) && expDur > 0 ? expDur : 1.0;
                    rate = vus > 0 ? (vus / effDur) : 0.0;
                    ops.add(new Op(name, execFn, rate, dur));
                    ecNodes.add(sc);
                    ecNames.add(name);
                    return;
                }
                if (Double.isFinite(rate) && rate > 0) {
                    ops.add(new Op(name, execFn, rate, dur));
                }
            });
            for (Op o : ops) {
                if (o.ratePerSec() > 0) {
                    anyPos = true;
                    break;
                }
            }
            if (!anyPos && !ecNodes.isEmpty()) {
                for (int i = 0; i < ops.size(); i++) {
                    Op prev = ops.get(i);
                    int ecIdx = ecNames.indexOf(prev.name());
                    if (ecIdx >= 0) {
                        double maxV = Math.max(0, ecNodes.get(ecIdx).path("maxVUs").asDouble(0));
                        Double expDur = expectedDurationByOp != null ? expectedDurationByOp.get(prev.name()) : null;
                        double effDur = expDur != null && Double.isFinite(expDur) && expDur > 0 ? expDur : 1.0;
                        if (maxV > 0) {
                            ops.set(i, new Op(prev.name(), prev.execFn(), maxV / effDur, prev.expectedDurationSec()));
                        }
                    }
                }
            }
        }
        int durationSec = (int) Math.max(60, ConfigDuration.of(config).totalSec());
        return of(ops, maxPct, durationSec, generatorCount);
    }

    /** Число VU (на весь кластер) для уровня в процентах, в пределах [0, maxVus]. */
    public int vusFor(double levelPct) {
        if (!Double.isFinite(levelPct) || levelPct <= 0) {
            return 0;
        }
        double pct = Math.max(0, Math.min(maxLevelPct(), levelPct));
        return (int) Math.max(0, Math.min(maxVus, Math.round(vusAt100 * pct / 100.0)));
    }

    /** Число VU (на весь кластер) для суммарной целевой интенсивности (оп/с), в пределах [0, maxVus]. */
    public int vusForRate(double ratePerSec) {
        if (!Double.isFinite(ratePerSec) || ratePerSec <= 0) {
            return 0;
        }
        return (int) Math.max(0, Math.min(maxVus, Math.round(ratePerSec * pacingMs / 1000.0)));
    }

    /** Максимальная суммарная интенсивность (оп/с), достижимая в пределах потолка прогона. */
    public double maxRatePerSec() {
        return maxRatePerSec;
    }

    /** Максимальный допустимый уровень в % (с учётом запаса VU под выключенные на старте операции). */
    public double maxLevelPct() {
        if (totalRatePerSec <= 0 || maxRatePerSec <= totalRatePerSec * maxPct / 100.0 + 1e-6) {
            return maxPct;
        }
        return Math.max(maxPct, Math.round(maxRatePerSec / totalRatePerSec * 1000.0) / 10.0);
    }

    /** Фактический уровень, который даёт целое число VU. */
    public double levelFor(int vus) {
        return vusAt100 <= 0 ? 0 : Math.round(vus / vusAt100 * 1000.0) / 10.0;
    }

    /** Конфиг k6: один сценарий externally-controlled, выполняющий диспетчер операций. */
    public ObjectNode config(double startPct) {
        return config(startPct, ConfigInput.SYSTEM_TAGS, Map.of());
    }

    /** Конфиг k6 с учётом настроек systemTags (например без name при urlNameTag=false) и глобальных переменных окружения env. */
    public ObjectNode config(double startPct, List<String> systemTags, Map<String, String> globalEnv) {
        ObjectNode root = MAPPER.createObjectNode();
        ArrayNode sysTags = root.putArray("systemTags");
        List<String> effTags = systemTags != null ? systemTags : ConfigInput.SYSTEM_TAGS;
        effTags.forEach(sysTags::add);
        ArrayNode stats = root.putArray("summaryTrendStats");
        ConfigInput.TREND_STATS.forEach(stats::add);
        ObjectNode sc = root.putObject("scenarios").putObject(SCENARIO);
        sc.put("executor", "externally-controlled");
        sc.put("vus", Math.max(1, vusFor(startPct)));
        sc.put("maxVUs", maxVus);
        sc.put("duration", durationSec + "s");
        sc.put("exec", EXEC_FN);
        ObjectNode env = sc.putObject("env");
        if (globalEnv != null && !globalEnv.isEmpty()) {
            new java.util.TreeMap<>(globalEnv).forEach((k, v) -> {
                if (k != null && v != null) {
                    env.put(k, v);
                }
            });
        }
        env.put("K6LAB_LIVE_PLAN", planJson());
        env.put("K6LAB_LIVE_PACING_MS", String.valueOf(pacingMs));
        // pacing делает диспетчер: собственный pacing op() из admin.js отключается
        env.put("PACING_MS", "0");
        root.putObject("thresholds");
        return root;
    }

    public String planJson() {
        return planJson(null);
    }

    /** JSON-план операций с пользовательскими весами (оп/с); операции с весом <= 0 исключаются. */
    public String planJson(Map<String, Double> opRates) {
        ArrayNode arr = MAPPER.createArrayNode();
        for (Op o : ops) {
            double w = opRates != null && opRates.containsKey(o.name()) ? opRates.get(o.name()) : o.ratePerSec();
            if (Double.isFinite(w) && w > 0) {
                arr.addObject().put("name", o.name()).put("fn", o.execFn()).put("w", w);
            }
        }
        return arr.toString();
    }

    /** Код обёртки-entrypoint: реэкспорт скрипта пользователя + диспетчер операций с горячим обновлением весов. */
    public static String entrypointSource(String userEntrypoint) {
        String rel = "../" + userEntrypoint.replace('\\', '/');
        String q = rel.replace("\\", "\\\\").replace("'", "\\'");
        return String.join("\n",
                "// Сгенерировано k6-lab: живое управление интенсивностью (не редактировать).",
                "// Все операции выполняет один сценарий externally-controlled: VU делает одну итерацию за K6LAB_LIVE_PACING_MS,",
                "// выбирая операцию взвешенно по её плановой интенсивности. Интенсивность = активные VU / pacing.",
                "// Веса операций могут обновляться на лету через локальный контроллер агента (K6LAB_LIVE_CTRL_URL).",
                "import * as __m from '" + q + "';",
                "import __http from 'k6/http';",
                "import exec from 'k6/execution';",
                "import { sleep } from 'k6';",
                "export * from '" + q + "';",
                "",
                "let PLAN = null, PACING = 1000, TOTAL = 0, cur = null, warmed = false;",
                "let ctrlUrl = '', ctrlVer = 1, lastSync = 0, syncIntervalMs = 1000, lastIterEnd = 0;",
                "",
                "function pollIntervalMs() {",
                "  const vu = typeof __VU === 'number' && __VU > 0 ? __VU : 0;",
                "  return vu > 200 ? Math.min(3000, 500 + (vu % 1000) + Math.floor(vu / 2)) : 500 + (vu % 500);",
                "}",
                "",
                "function fnOf(o) { return o.fn === 'default' ? __m.default : __m[o.fn]; }",
                "",
                "// smooth weighted round-robin: доли операций сохраняются при любом числе VU",
                "function pick() {",
                "  let best = 0;",
                "  for (let i = 0; i < PLAN.length; i++) {",
                "    cur[i] += PLAN[i].w;",
                "    if (cur[i] > cur[best]) best = i;",
                "  }",
                "  cur[best] -= TOTAL;",
                "  return PLAN[best];",
                "}",
                "",
                "function applyPlan(raw) {",
                "  PLAN = (Array.isArray(raw) ? raw : []).filter((o) => o && o.w > 0 && typeof fnOf(o) === 'function');",
                "  TOTAL = PLAN.reduce((s, o) => s + o.w, 0);",
                "  cur = PLAN.map(() => 0);",
                "  if (PLAN.length > 1 && TOTAL > 0) {",
                "    const minW = PLAN.reduce((m, o) => (o.w < m ? o.w : m), TOTAL);",
                "    const cycle = minW > 0 ? Math.min(256, Math.max(PLAN.length, Math.round(TOTAL / minW))) : PLAN.length;",
                "    const spins = Math.floor(Math.random() * cycle);",
                "    for (let s = 0; s < spins; s++) pick();",
                "  }",
                "}",
                "",
                "// env сценария виден только в итерациях, поэтому план читается при первом вызове",
                "function init() {",
                "  let initial = [];",
                "  try { initial = JSON.parse(__ENV.K6LAB_LIVE_PLAN || '[]'); } catch (e) { initial = []; }",
                "  applyPlan(initial);",
                "  if (PLAN.length === 0) console.error('k6-lab: в плане живого прогона нет доступных функций операций');",
                "  PACING = Math.max(1, Number(__ENV.K6LAB_LIVE_PACING_MS) || 1000);",
                "  ctrlUrl = (__ENV.K6LAB_LIVE_CTRL_URL || '').trim();",
                "  syncIntervalMs = pollIntervalMs();",
                "  lastSync = Date.now();",
                "}",
                "",
                "function syncPlan(force) {",
                "  if (!ctrlUrl) return;",
                "  const now = Date.now();",
                "  if (!force && now - lastSync < syncIntervalMs) return;",
                "  lastSync = now;",
                "  exec.vu.metrics.tags.scenario = '" + SCENARIO + "';",
                "  try {",
                "    const planUrl = ctrlUrl + '?v=' + ctrlVer;",
                "    const r = __http.get(planUrl, { timeout: '1s', tags: { k6lab_internal: 'true', name: 'k6lab_live_ctrl' } });",
                "    if (r && r.status === 200 && r.body) {",
                "      const d = JSON.parse(r.body);",
                "      if (d && typeof d.v === 'number' && d.v !== ctrlVer) {",
                "        ctrlVer = d.v;",
                "        if (Array.isArray(d.ops)) applyPlan(d.ops);",
                "      }",
                "    }",
                "  } catch (_) {",
                "    // локальный контроллер временно недоступен - продолжаем по последнему плану",
                "  }",
                "}",
                "",
                "function pace(t0) {",
                "  const left = PACING - (Date.now() - t0);",
                "  if (left > 0) sleep(left / 1000);",
                "  lastIterEnd = Date.now();",
                "}",
                "",
                "function paceAsync(t0) {",
                "  const left = PACING - (Date.now() - t0);",
                "  if (left <= 0) { lastIterEnd = Date.now(); return Promise.resolve(); }",
                "  if (typeof setTimeout === 'function') {",
                "    return new Promise((resolve) => setTimeout(() => { lastIterEnd = Date.now(); resolve(); }, left));",
                "  }",
                "  sleep(left / 1000);",
                "  lastIterEnd = Date.now();",
                "  return Promise.resolve();",
                "}",
                "",
                "export function " + EXEC_FN + "(data) {",
                "  if (PLAN === null) init();",
                "  // новый VU (старт или реактивация после паузы/снижения уровня) входит со случайной задержкой без холостой итерации",
                "  if (!warmed || (lastIterEnd > 0 && Date.now() - lastIterEnd > 2 * PACING)) {",
                "    warmed = true;",
                "    sleep((Math.random() * PACING) / 1000);",
                "  }",
                "  let t0 = Date.now();",
                "  syncPlan(false);",
                "  if (PLAN.length === 0) {",
                "    while (PLAN.length === 0) {",
                "      sleep(0.5);",
                "      syncPlan(true);",
                "    }",
                "    sleep((Math.random() * PACING) / 1000);",
                "    t0 = Date.now();",
                "  }",
                "  const op = pick();",
                "  exec.vu.metrics.tags.scenario = op.name;",
                "  const fn = fnOf(op);",
                "  let res;",
                "  try {",
                "    res = fn(data);",
                "  } catch (e) {",
                "    pace(t0);",
                "    throw e;",
                "  }",
                "  if (res && typeof res.then === 'function') {",
                "    return res.then(",
                "      (v) => paceAsync(t0).then(() => v),",
                "      (e) => paceAsync(t0).then(() => { throw e; })",
                "    );",
                "  }",
                "  pace(t0);",
                "  return res;",
                "}",
                "");
    }

    public List<Op> ops() {
        return ops;
    }

    public double totalRatePerSec() {
        return totalRatePerSec;
    }

    public long pacingMs() {
        return pacingMs;
    }

    public double vusAt100() {
        return vusAt100;
    }

    public double maxPct() {
        return maxPct;
    }

    public int maxVus() {
        return maxVus;
    }

    public int durationSec() {
        return durationSec;
    }

    @Override
    public String toString() {
        return String.format(Locale.ROOT, "LiveControlPlan{total=%.3f op/s, pacing=%d ms, vus100=%.2f, maxVus=%d}",
                totalRatePerSec, pacingMs, vusAt100, maxVus);
    }
}
