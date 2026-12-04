package ru.k6lab.server.script;

import org.junit.jupiter.api.Test;
import ru.k6lab.core.k6config.ConfigInput;
import ru.k6lab.core.k6config.GeneratedConfig;
import ru.k6lab.core.k6config.K6ConfigGenerator;
import ru.k6lab.core.model.OperationSpec;
import ru.k6lab.core.profile.StepPlan;
import ru.k6lab.core.script.ScriptAnalyzer;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * Гарантирует, что все поставляемые примеры скриптов (examples/*) проходят статический анализ без предупреждений
 * и корректно компилируются генератором конфига k6 как в открытой, так и в закрытой моделях нагрузки.
 */
class ScriptExamplesValidationTest {

    @Test
    void allBundledExamplesPassAnalyzerAndOpenClosedModels() throws IOException {
        Path examplesRoot = Path.of("..", "examples").normalize();
        if (!Files.isDirectory(examplesRoot)) {
            examplesRoot = Path.of("examples");
        }
        assertThat(examplesRoot).isDirectory();

        List<Path> dirs;
        try (var stream = Files.list(examplesRoot)) {
            dirs = stream.filter(Files::isDirectory).sorted().toList();
        }
        assertThat(dirs).hasSize(7);

        List<StepPlan> steps = List.of(
                new StepPlan(1, 100.0, 10, 30, "step-1"),
                new StepPlan(2, 150.0, 10, 30, "step-2")
        );

        for (Path dir : dirs) {
            Path mainJs = dir.resolve("main.js");
            assertThat(mainJs).as("main.js in %s", dir.getFileName()).isRegularFile();

            String source = Files.readString(mainJs, StandardCharsets.UTF_8);
            ScriptAnalyzer.Analysis analysis = ScriptAnalyzer.analyze(source);

            assertThat(analysis.usesHelper())
                    .as("Example %s should import ./__admin/admin.js", dir.getFileName())
                    .isTrue();
            assertThat(analysis.warnings())
                    .as("Example %s must have zero analyzer warnings", dir.getFileName())
                    .isEmpty();
            assertThat(ScriptAnalyzer.blockedOptionKeys(source))
                    .as("Example %s must not contain blocking k6 options", dir.getFileName())
                    .isEmpty();

            List<String> namedOps = analysis.operations().stream()
                    .map(ScriptAnalyzer.Operation::name)
                    .filter(n -> !"default".equals(n))
                    .toList();
            assertThat(namedOps)
                    .as("Example %s must export at least one named operation", dir.getFileName())
                    .isNotEmpty();

            // Проверка генерации конфига в ОТКРЫТОЙ модели (Mode.OPEN)
            List<OperationSpec> openSpecs = new ArrayList<>();
            for (String fn : namedOps) {
                openSpecs.add(new OperationSpec(
                        fn, fn, OperationSpec.Mode.OPEN, 10.0, 0.5, null,
                        null, null, null, 95, 500.0, 1.0, OperationSpec.FailureSource.HTTP,
                        Map.of(), Map.of(), true, null
                ));
            }
            GeneratedConfig openCfg = K6ConfigGenerator.generate(ConfigInput.of(openSpecs, steps, true));
            assertThat(openCfg.warnings()).as("Open model warnings for %s", dir.getFileName()).isEmpty();
            assertThat(openCfg.operations()).hasSameSizeAs(namedOps);

            // Проверка генерации конфига в ЗАКРЫТОЙ модели (Mode.CLOSED с pacing)
            List<OperationSpec> closedSpecs = new ArrayList<>();
            for (String fn : namedOps) {
                closedSpecs.add(new OperationSpec(
                        fn, fn, OperationSpec.Mode.CLOSED, 5.0, 0.2, 1000,
                        null, null, null, 95, 500.0, 1.0, OperationSpec.FailureSource.HTTP,
                        Map.of(), Map.of(), true, null
                ));
            }
            GeneratedConfig closedCfg = K6ConfigGenerator.generate(ConfigInput.of(closedSpecs, steps, true));
            assertThat(closedCfg.warnings()).as("Closed model warnings for %s", dir.getFileName()).isEmpty();
            assertThat(closedCfg.operations()).hasSameSizeAs(namedOps);
        }
    }
}
