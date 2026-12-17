package ru.k6lab.core.script;

import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;

class ScriptOptionsStripperTest {

    @Test
    void optionsWithOnlyManagedKeysAreReplacedWithAComment() {
        var r = ScriptOptionsStripper.strip("import http from 'k6/http';\nexport const options = { vus: 10, duration: '1m' };\nexport default function () {}\n");
        assertThat(r.removed()).containsExactly("vus", "duration");
        assertThat(r.source()).doesNotContain("vus:").doesNotContain("duration").contains("заданы в админке")
                .contains("import http from 'k6/http';").contains("export default function () {}");
    }

    @Test
    void unmanagedOptionsStayAndNestedBracesAndStringsAreHandled() {
        String src = """
                export const options = {
                  insecureSkipTLSVerify: true,
                  // сценарии
                  scenarios: { a: { executor: 'constant-vus', vus: 1, duration: '1s', env: { X: '}' } } },
                  'thresholds': { http_req_duration: ['p(95)<500'] },
                  userAgent: "my}agent",
                  tags: { team: 'x, y' },
                };
                export default function () {}
                """;
        var r = ScriptOptionsStripper.strip(src);
        assertThat(r.removed()).containsExactly("scenarios", "thresholds", "tags");
        assertThat(r.source()).contains("insecureSkipTLSVerify: true").contains("userAgent: \"my}agent\"")
                .doesNotContain("scenarios").doesNotContain("thresholds").doesNotContain("team").contains("export default function () {}");
        // объект остался корректным: скобки сбалансированы, статические опции на месте
        assertThat(ScriptOptionsStripper.mask(r.source()).chars().filter(c -> c == '{').count())
                .isEqualTo(ScriptOptionsStripper.mask(r.source()).chars().filter(c -> c == '}').count());
    }

    @Test
    void scriptsWithoutManagedOptionsAreNotTouched() {
        for (String s : new String[]{
                "export default function () {}",
                "export const options = { insecureSkipTLSVerify: true };\nexport default function () {}",
                "export const options = getOptions();\nexport default function () {}",
                "// export const options = { vus: 1 };\nexport default function () {}",
                "const t = 'export const options = { vus: 1 }';\nexport default function () {}"}) {
            var r = ScriptOptionsStripper.strip(s);
            assertThat(r.changed()).as(s).isFalse();
            assertThat(r.source()).isEqualTo(s);
        }
    }

    @Test
    void typedAndLetDeclarationsAreSupported() {
        var r = ScriptOptionsStripper.strip("export let options: Options = { stages: [{ duration: '1s', target: 1 }], iterations: 5 }\nexport default function () {}");
        assertThat(r.removed()).containsExactly("stages", "iterations");
        assertThat(r.source()).doesNotContain("stages").contains("export default function () {}");
    }

    @Test
    void sandboxBlockingKeysStripStagesAndScenariosWhileKeepingThresholdsAndTlsAuth() {
        String src = """
                export const options = {
                  stages: [{ duration: '10m', target: 200 }],
                  thresholds: { checks: ['rate==1.0'] },
                  tlsAuth: [{ domains: ['api.internal'], cert: 'CERT', key: 'KEY' }],
                };
                export function myOp() {}
                """;
        var r = ScriptOptionsStripper.strip(src, ScriptOptionsStripper.SANDBOX_BLOCKING_KEYS);
        assertThat(r.removed()).containsExactly("stages");
        assertThat(r.source())
                .doesNotContain("stages")
                .contains("thresholds")
                .contains("tlsAuth")
                .contains("export function myOp()");
    }

    @Test
    void postfixIncrementDivisionAndUnterminatedStringLineDoNotCorruptOptionsParsing() {
        String src = """
                let a = 10, b = 5;
                const x = a++ / 2 + b-- / 2;
                // даже если выше встретилась незакрытая кавычка до конца строки, разбор options ниже не ломается:
                const broken = 'unterminated
                export const options = {
                  vus: 20,
                  duration: '30s',
                  insecureSkipTLSVerify: true,
                };
                export default function () { return x / 2; }
                """;
        var r = ScriptOptionsStripper.strip(src);
        assertThat(r.removed()).containsExactly("vus", "duration");
        assertThat(r.source()).contains("insecureSkipTLSVerify: true")
                .doesNotContain("vus: 20")
                .contains("export default function () { return x / 2; }");
    }

    @Test
    void handlesExportListOptionsRegexInTemplateAndTsNonNullAssertionDivision() {
        String src = """
                const tpl = `brace:${/{/.test('a{b')}`;
                const half = count! / 2 + items[0]! / 4;
                const myOpts = {
                  vus: 15,
                  duration: '45s',
                  insecureSkipTLSVerify: true,
                };
                export { myOpts   as   options };
                export default function () { return half / 2; }
                """;
        var r = ScriptOptionsStripper.strip(src);
        assertThat(r.removed()).containsExactly("vus", "duration");
        assertThat(r.source())
                .contains("const myOpts = {")
                .contains("insecureSkipTLSVerify: true")
                .contains("export { myOpts   as   options };")
                .doesNotContain("vus: 15");

        String allManaged = "const options = { vus: 5, duration: '10s' };\nexport { options };\nexport default function () {}\n";
        var r2 = ScriptOptionsStripper.strip(allManaged);
        assertThat(r2.removed()).containsExactly("vus", "duration");
        assertThat(r2.source()).contains("const options = {};").doesNotContain("export const options = {};").contains("export { options };");
    }

    @Test
    void ignoresReexportsAndFunctionLocalOptionsAndStripsMultipleTopLevelDeclarationsInReverseOrder() {
        // 1. export { options } from './shared.js' — это реэкспорт из другого модуля, локальная переменная options внутри функции не трогается
        String reexport = """
                import http from 'k6/http';
                export { options } from './shared-options.js';
                export default function () {
                  const options = { tags: { endpoint: 'pay' }, timeout: '5s' };
                  http.get('http://localhost/pay', options);
                }
                """;
        var rReexport = ScriptOptionsStripper.strip(reexport);
        assertThat(rReexport.changed()).isFalse();
        assertThat(rReexport.source()).isEqualTo(reexport);

        // 2. Локальная const options = { tags: ... } в функции перед верхнеуровневой const options = { vus: 10 }; export { options }
        String localPlusTop = """
                function makeReqParams() {
                  const options = { tags: { name: 'inner' }, headers: { 'X-Test': '1' } };
                  return options;
                }
                const options = {
                  vus: 10,
                  duration: '30s',
                  insecureSkipTLSVerify: true,
                };
                export { options };
                export default function () {}
                """;
        var rLocal = ScriptOptionsStripper.strip(localPlusTop);
        assertThat(rLocal.removed()).containsExactly("vus", "duration");
        assertThat(rLocal.source())
                .contains("const options = { tags: { name: 'inner' }, headers: { 'X-Test': '1' } };")
                .contains("insecureSkipTLSVerify: true")
                .doesNotContain("vus: 10")
                .doesNotContain("duration: '30s'");

        // 3. Несколько валидных верхнеуровневых деклараций options обрабатываются в обратном порядке смещений без поломки индексов
        String multiTop = """
                var options = { vus: 5, userAgent: 'k6-a' };
                export var options = { duration: '2m', batch: 10 };
                export default function () {}
                """;
        var rMulti = ScriptOptionsStripper.strip(multiTop);
        assertThat(rMulti.removed()).containsExactly("vus", "duration");
        assertThat(rMulti.source())
                .contains("userAgent: 'k6-a'")
                .contains("batch: 10")
                .doesNotContain("vus: 5")
                .doesNotContain("duration: '2m'");
    }
}
