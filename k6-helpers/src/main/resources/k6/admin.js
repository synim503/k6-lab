// admin.js - helper-модуль k6-lab. Кладётся рядом со скриптом: __admin/admin.js
// Импорт:  import { op } from './__admin/admin.js';
//
// Одна операция = одна экспортируемая функция:
//   export function createPayment() { op(() => { ... }); }
//
// op(fn):
//   * пишет длительность fn (без pacing) в Trend  op_duration (секунды при выгрузке в Prometheus);
//   * неуспех = исключение, явный fail() или проваленный check (из этого модуля) внутри fn -> Rate op_failed;
//   * дополнительно ведёт Counter op_count / op_errors: Rate нельзя корректно агрегировать между
//     генераторами, а счётчики можно (процент ошибок = sum(op_errors) / sum(op_count));
//   * если задан __ENV.PACING_MS, досыпает до конца периода (если fn уже дольше pacing - ничего не делает).
import { Trend, Rate, Counter } from 'k6/metrics';
import { sleep, check as k6check } from 'k6';
import exec from 'k6/execution';

export const opDuration = new Trend('op_duration', true);
export const opFailed = new Rate('op_failed');
export const opCount = new Counter('op_count');
export const opErrors = new Counter('op_errors');

// Стек синхронно выполняемых кадров op() и список активных async-кадров текущего VU:
// исключает взаимное загрязнение op_errors при вложенных вызовах и параллельных async-операциях (Promise.all).
const syncStack = [];
const asyncFrames = [];

function createFrame() {
    const frame = {
        failed: false,
        check: function (val, sets, tags) {
            const ok = tags === undefined ? k6check(val, sets) : k6check(val, sets, tags);
            if (!ok) {
                frame.failed = true;
            }
            return ok;
        },
        fail: function () {
            frame.failed = true;
        }
    };
    return frame;
}

function removeAsyncFrame(frame) {
    const idx = asyncFrames.indexOf(frame);
    if (idx >= 0) {
        asyncFrames.splice(idx, 1);
    }
}

// k6 не позволяет читать значения метрик из скрипта (в том числе счётчик checks), а обычный
// check из 'k6' прозрачно не перехватить (импорт - неизменяемая привязка). Поэтому внутри op()
// используйте check из этого модуля (или ctx.check при конкурентных async op()): он полностью совместим по сигнатуре и считает провалы.
// Исключения и явный fail() ловятся всегда.
export function check(val, sets, tags) {
    const ok = tags === undefined ? k6check(val, sets) : k6check(val, sets, tags);
    if (!ok) {
        if (syncStack.length > 0) {
            syncStack[syncStack.length - 1].failed = true;
        } else if (asyncFrames.length === 1) {
            asyncFrames[0].failed = true;
        }
    }
    return ok;
}

function pacingMs() {
    const raw = __ENV.PACING_MS;
    if (raw === undefined || raw === '') {
        return 0;
    }
    const v = parseInt(raw, 10);
    return isNaN(v) || v < 0 ? 0 : v;
}

let cachedWarmRaw;
let cachedWarmEndMs = 0;

function warmEndMs() {
    const raw = __ENV.K6LAB_WARMUP_END_MS;
    if (raw === cachedWarmRaw) {
        return cachedWarmEndMs;
    }
    cachedWarmRaw = raw;
    if (raw === undefined || raw === '') {
        cachedWarmEndMs = 0;
        return 0;
    }
    const v = parseInt(raw, 10);
    cachedWarmEndMs = isNaN(v) || v <= 0 ? 0 : v;
    return cachedWarmEndMs;
}

function phase() {
    const endMs = warmEndMs();
    return endMs > 0 && exec.instance.currentTestRunDuration < endMs ? 'warmup' : 'main';
}

function recordOpMetrics(started, frame, failed) {
    const elapsed = Date.now() - started;
    if (frame.failed) {
        failed = true;
    }

    // фаза: до конца прогрева (K6LAB_WARMUP_END_MS - мс от старта теста, задаёт админка) метрики помечаются phase=warmup,
    // дальше phase=main. В итоги, SLA и пороги k6 идёт только main; на графиках видно всё.
    const tags = { phase: phase() };
    opDuration.add(elapsed, tags);
    opFailed.add(failed, tags);
    opCount.add(1, tags);
    if (failed) {
        opErrors.add(1, tags);
    }
    return elapsed;
}

function recordOpOutcome(started, frame, failed, hasError, error, pacing) {
    const elapsed = recordOpMetrics(started, frame, failed);

    if (pacing > 0 && elapsed < pacing) {
        sleep((pacing - elapsed) / 1000);
    }

    if (hasError) {
        throw error;
    }
}

function paceOpAsync(elapsed, pacing) {
    if (!(pacing > 0 && elapsed < pacing)) {
        return Promise.resolve();
    }
    const left = pacing - elapsed;
    if (typeof setTimeout === 'function') {
        return new Promise(function (resolve) {
            setTimeout(resolve, left);
        });
    }
    sleep(left / 1000);
    return Promise.resolve();
}

export function op(fn) {
    const pacing = pacingMs();
    const frame = createFrame();
    const ctx = { check: frame.check, fail: frame.fail };
    const started = Date.now();
    let result;
    syncStack.push(frame);
    try {
        result = fn(ctx);
    } catch (e) {
        syncStack.pop();
        recordOpOutcome(started, frame, true, true, e, pacing);
        return undefined;
    }
    syncStack.pop();

    // Поддержка async-функций k6 (asyncRequest, gRPC, browser): если fn() вернула Promise, замеряем реальное завершение
    if (result && typeof result.then === 'function') {
        asyncFrames.push(frame);
        return result.then(
            function (val) {
                removeAsyncFrame(frame);
                const elapsed = recordOpMetrics(started, frame, false);
                return paceOpAsync(elapsed, pacing).then(function () {
                    return val;
                });
            },
            function (err) {
                removeAsyncFrame(frame);
                const elapsed = recordOpMetrics(started, frame, true);
                return paceOpAsync(elapsed, pacing).then(function () {
                    throw err;
                });
            }
        );
    }

    recordOpOutcome(started, frame, false, false, undefined, pacing);
    return result;
}
