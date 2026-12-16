package ru.k6lab.server.run;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;

import java.util.List;
import java.util.Map;

/**
 * Snapshot запуска: версия скрипта, операции, ступени, SLA, критерии. Результаты и отчёты строятся по нему,
 * поэтому не зависят от последующих правок нагрузки скрипта.
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public record RunSnapshot(ScriptInfo script, Map<String, String> env, List<OpInfo> operations, List<StepInfo> steps,
                          int gracefulStopSec, int gracefulRampDownSec, List<DataFileInfo> dataFiles,
                          Map<String, Object> stopCriteria, Map<String, Object> successCriteria, boolean usesHelper,
                          List<GeneratorInfo> generators, String segmentSequence, List<String> warnings, Warmup warmup) {

    public RunSnapshot {
        env = env != null ? env : Map.of();
        operations = operations != null ? operations : List.of();
        steps = steps != null ? steps : List.of();
        dataFiles = dataFiles != null ? dataFiles : List.of();
        stopCriteria = stopCriteria != null ? stopCriteria : Map.of();
        successCriteria = successCriteria != null ? successCriteria : Map.of();
        generators = generators != null ? generators : List.of();
        warnings = warnings != null ? warnings : List.of();
    }

    public static final RunSnapshot EMPTY = new RunSnapshot(
            null, Map.of(), List.of(), List.of(), 0, 0, List.of(), Map.of(), Map.of(), false, List.of(), null, List.of(), null);

    /** Snapshot живого прогона: одна стартовая ступень на весь тест (дальше ступени добавляются при смене уровня), без прогрева. */
    public RunSnapshot withLive(List<StepInfo> liveSteps, List<String> liveWarnings) {
        List<OpInfo> ops = operations.stream()
                .map(o -> new OpInfo(o.name(), o.execFn(), o.ratePerSec(), o.expectedDurationSec(), o.slaPercentile(), o.slaThresholdMs(),
                        o.maxErrorPct(), o.failureSource(), o.enabled(), 0))
                .toList();
        return new RunSnapshot(script, env, ops, liveSteps, gracefulStopSec, gracefulRampDownSec, dataFiles, stopCriteria,
                successCriteria, usesHelper, generators, segmentSequence, liveWarnings, null);
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record ScriptInfo(Long id, String name, Long versionId, int versionNumber, String sha256, String entrypoint,
                             String source, String commit, String branch) {
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record OpInfo(String name, String execFn, double ratePerSec, double expectedDurationSec, int slaPercentile,
                         double slaThresholdMs, double maxErrorPct, String failureSource, boolean enabled, double warmRatePerSec) {
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record StepInfo(int no, String label, double levelPct, int rampSec, int holdSec) {
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record DataFileInfo(String path, String mode, boolean hasHeader, boolean consumed) {
    }

    /** Прогрев в начале запуска: длительность (pct - только у старых запусков, где прогрев был долей нагрузки); null - без прогрева. */
    @JsonIgnoreProperties(ignoreUnknown = true)
    public record Warmup(int sec, int pct) {
        public int durationSec() {
            return sec;
        }
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record GeneratorInfo(Long id, String name, int weight, String segment) {
    }
}
