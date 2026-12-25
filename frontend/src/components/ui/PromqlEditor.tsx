import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import { cn } from '@/lib/utils';
import { AlertCircle, Check, CheckCircle2, Copy, Play, Sparkles, X } from 'lucide-react';
import { PromSourceSelect, normalizeSourceId } from '@/components/ui/PromSourceSelect';

async function copyPromqlToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback below for non-HTTPS internal stands
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

interface SuggestionItem {
  value: string;
  insertText: string;
  cursorBack?: number;
  kind: 'fn' | 'agg' | 'kw' | 'metric' | 'label' | 'var' | 'range';
  detail?: string;
}

const PROMQL_FUNCTIONS: SuggestionItem[] = [
  { value: 'rate()', insertText: 'rate()', cursorBack: 1, kind: 'fn', detail: 'Скорость роста счётчика за окно, /с' },
  { value: 'irate()', insertText: 'irate()', cursorBack: 1, kind: 'fn', detail: 'Мгновенная скорость по двум последним точкам' },
  { value: 'increase()', insertText: 'increase()', cursorBack: 1, kind: 'fn', detail: 'Прирост счётчика за окно' },
  { value: 'histogram_quantile(0.95, )', insertText: 'histogram_quantile(0.95, )', cursorBack: 1, kind: 'fn', detail: 'Перцентиль по гистограмме' },
  { value: 'histogram_count()', insertText: 'histogram_count()', cursorBack: 1, kind: 'fn', detail: 'Число наблюдений native histogram' },
  { value: 'histogram_sum()', insertText: 'histogram_sum()', cursorBack: 1, kind: 'fn', detail: 'Сумма наблюдений native histogram' },
  { value: 'avg_over_time()', insertText: 'avg_over_time()', cursorBack: 1, kind: 'fn', detail: 'Среднее gauge за окно' },
  { value: 'max_over_time()', insertText: 'max_over_time()', cursorBack: 1, kind: 'fn', detail: 'Максимум gauge за окно' },
  { value: 'min_over_time()', insertText: 'min_over_time()', cursorBack: 1, kind: 'fn', detail: 'Минимум gauge за окно' },
  { value: 'quantile_over_time(0.95, )', insertText: 'quantile_over_time(0.95, )', cursorBack: 1, kind: 'fn', detail: 'Квантиль gauge во времени' },
  { value: 'clamp_min(, 0)', insertText: 'clamp_min(, 0)', cursorBack: 4, kind: 'fn', detail: 'Ограничить снизу' },
  { value: 'clamp_max(, 100)', insertText: 'clamp_max(, 100)', cursorBack: 6, kind: 'fn', detail: 'Ограничить сверху' },
  { value: 'changes()', insertText: 'changes()', cursorBack: 1, kind: 'fn', detail: 'Число изменений значения за окно' },
  { value: 'deriv()', insertText: 'deriv()', cursorBack: 1, kind: 'fn', detail: 'Производная gauge по МНК' },
  { value: 'delta()', insertText: 'delta()', cursorBack: 1, kind: 'fn', detail: 'Разница gauge на краях окна' },
  { value: 'absent()', insertText: 'absent()', cursorBack: 1, kind: 'fn', detail: '1, если вектор пуст' },
  { value: 'vector(0)', insertText: 'vector(0)', cursorBack: 1, kind: 'fn', detail: 'Скаляр как мгновенный вектор' },
  { value: 'round()', insertText: 'round()', cursorBack: 1, kind: 'fn', detail: 'Округление значений серий' },
  { value: 'sum()', insertText: 'sum()', cursorBack: 1, kind: 'agg', detail: 'Сумма по сериям' },
  { value: 'sum by () ()', insertText: 'sum by () ()', cursorBack: 4, kind: 'agg', detail: 'Сумма в разрезе меток' },
  { value: 'avg()', insertText: 'avg()', cursorBack: 1, kind: 'agg', detail: 'Среднее по сериям' },
  { value: 'avg by () ()', insertText: 'avg by () ()', cursorBack: 4, kind: 'agg', detail: 'Среднее в разрезе меток' },
  { value: 'max()', insertText: 'max()', cursorBack: 1, kind: 'agg', detail: 'Максимум по сериям' },
  { value: 'max by () ()', insertText: 'max by () ()', cursorBack: 4, kind: 'agg', detail: 'Максимум в разрезе меток' },
  { value: 'min()', insertText: 'min()', cursorBack: 1, kind: 'agg', detail: 'Минимум по сериям' },
  { value: 'count()', insertText: 'count()', cursorBack: 1, kind: 'agg', detail: 'Количество серий' },
  { value: 'topk(5, )', insertText: 'topk(5, )', cursorBack: 1, kind: 'agg', detail: 'Топ K наибольших серий' },
  { value: 'bottomk(5, )', insertText: 'bottomk(5, )', cursorBack: 1, kind: 'agg', detail: 'Топ K наименьших серий' },
  { value: 'by ()', insertText: 'by ()', cursorBack: 1, kind: 'kw', detail: 'Группировка по меткам' },
  { value: 'without ()', insertText: 'without ()', cursorBack: 1, kind: 'kw', detail: 'Исключить метки из группировки' },
  { value: 'ignoring ()', insertText: 'ignoring ()', cursorBack: 1, kind: 'kw', detail: 'Игнорировать метки при бинарной операции' },
  { value: 'group_left ()', insertText: 'group_left ()', cursorBack: 1, kind: 'kw', detail: 'Many-to-one объединение меток' },
  { value: 'or', insertText: 'or ', kind: 'kw', detail: 'Объединение/фолбэк векторов' },
  { value: 'unless', insertText: 'unless ', kind: 'kw', detail: 'Исключение совпадающих серий' },
];

const BUILTIN_METRICS: { name: string; detail: string }[] = [
  { name: 'k6_http_req_duration_seconds', detail: 'k6: время HTTP-запроса (гистограмма)' },
  { name: 'k6_http_reqs_total', detail: 'k6: счётчик HTTP-запросов' },
  { name: 'k6_http_req_failed_rate', detail: 'k6: доля неуспешных HTTP-запросов' },
  { name: 'k6_iterations_total', detail: 'k6: завершённые итерации сценариев' },
  { name: 'k6_iteration_duration_seconds', detail: 'k6: длительность полной итерации' },
  { name: 'k6_dropped_iterations_total', detail: 'k6: пропущенные итерации (нехватка VU/CPU)' },
  { name: 'k6_vus', detail: 'k6: текущее число активных VU' },
  { name: 'k6_vus_max', detail: 'k6: выделенный пул VU' },
  { name: 'k6_checks_rate', detail: 'k6: доля успешных check()' },
  { name: 'k6_data_sent_bytes_total', detail: 'k6: отправленный трафик, байт' },
  { name: 'k6_data_received_bytes_total', detail: 'k6: полученный трафик, байт' },
  { name: 'k6_op_duration_seconds', detail: 'k6 helper: время операции op()' },
  { name: 'k6_op_count_total', detail: 'k6 helper: счётчик вызовов op()' },
  { name: 'k6_op_errors_total', detail: 'k6 helper: ошибки операций op()' },
  { name: 'node_cpu_seconds_total', detail: 'Host: время CPU по режимам (idle, user, system, iowait)' },
  { name: 'node_memory_MemAvailable_bytes', detail: 'Host: доступная оперативная память, байт' },
  { name: 'node_memory_MemTotal_bytes', detail: 'Host: общий объём RAM, байт' },
  { name: 'node_load1', detail: 'Host: Load Average за 1 минуту' },
  { name: 'node_load5', detail: 'Host: Load Average за 5 минут' },
  { name: 'node_filesystem_avail_bytes', detail: 'Host: свободное место на ФС, байт' },
  { name: 'node_filesystem_size_bytes', detail: 'Host: общий размер ФС, байт' },
  { name: 'node_disk_io_time_seconds_total', detail: 'Host: время занятости диска I/O' },
  { name: 'node_disk_read_bytes_total', detail: 'Host: чтение с диска, байт' },
  { name: 'node_disk_written_bytes_total', detail: 'Host: запись на диск, байт' },
  { name: 'node_network_receive_bytes_total', detail: 'Host: входящий сетевой трафик, байт' },
  { name: 'node_network_transmit_bytes_total', detail: 'Host: исходящий сетевой трафик, байт' },
  { name: 'node_netstat_Tcp_CurrEstab', detail: 'Host: активные TCP ESTABLISHED соединения' },
  { name: 'node_sockstat_TCP_tw', detail: 'Host: сокеты в состоянии TIME_WAIT' },
  { name: 'jvm_memory_used_bytes', detail: 'JVM: используемая память (heap/nonheap)' },
  { name: 'jvm_memory_max_bytes', detail: 'JVM: максимальный размер памяти' },
  { name: 'jvm_gc_pause_seconds_sum', detail: 'JVM: суммарное время пауз GC' },
  { name: 'jvm_gc_pause_seconds_count', detail: 'JVM: количество пауз GC' },
  { name: 'jvm_threads_live_threads', detail: 'JVM: живые потоки' },
  { name: 'hikaricp_connections_active', detail: 'DB Pool: активные соединения HikariCP' },
  { name: 'hikaricp_connections_max', detail: 'DB Pool: максимум соединений HikariCP' },
  { name: 'hikaricp_connections_pending', detail: 'DB Pool: потоки в очереди за соединением' },
  { name: 'http_server_requests_seconds_count', detail: 'Spring/Micrometer: счётчик HTTP-запросов' },
  { name: 'http_server_requests_seconds_sum', detail: 'Spring/Micrometer: суммарное время HTTP-запросов' },
  { name: 'process_cpu_usage', detail: 'Process: загрузка CPU процессом (0..1)' },
  { name: 'go_goroutines', detail: 'Go: количество горутин' },
  { name: 'up', detail: 'Prometheus: доступность таргета (1/0)' },
];

const BUILTIN_LABELS: { name: string; detail: string }[] = [
  { name: 'test_run_id', detail: 'ID запуска в k6-lab ({run_id})' },
  { name: 'scenario', detail: 'Имя сценария / операции k6' },
  { name: 'instance', detail: 'Хост:порт таргета Prometheus' },
  { name: 'job', detail: 'Имя scrape-job в Prometheus' },
  { name: 'name', detail: 'Имя запроса / URL-группы в k6' },
  { name: 'status', detail: 'HTTP статус-код ответа' },
  { name: 'method', detail: 'HTTP метод (GET, POST…)' },
  { name: 'expected_response', detail: 'Ожидаемый ответ k6 ("true" / "false")' },
  { name: 'mode', detail: 'Режим CPU (idle, system, user, iowait)' },
  { name: 'area', detail: 'Область памяти JVM (heap / nonheap)' },
  { name: 'mountpoint', detail: 'Точка монтирования ФС (/ , /var…)' },
  { name: 'fstype', detail: 'Тип файловой системы' },
  { name: 'device', detail: 'Устройство диска или сети' },
  { name: 'le', detail: 'Верхняя граница корзины гистограммы' },
  { name: 'phase', detail: 'Фаза нагрузки (warmup)' },
];

const EMPTY_STRINGS: string[] = [];

const PROMQL_FUNCTIONS_INDEXED = PROMQL_FUNCTIONS.map((item) => ({
  item,
  lower: item.value.toLowerCase(),
}));

const RANGE_SUGGESTIONS_WITH_MACROS: { item: SuggestionItem; lower: string }[] = [
  { value: '{range}', insertText: '{range}', kind: 'range' as const, detail: 'Авто-окно расчёта (напр. 60s)' },
  { value: '{step_range}', insertText: '{step_range}', kind: 'range' as const, detail: 'Длина всей полки ступени (напр. 300s)' },
  { value: '{run_id}', insertText: '{run_id}', kind: 'range' as const, detail: 'ID текущего запуска' },
  { value: '15s', insertText: '15s', kind: 'range' as const, detail: 'Окно 15 секунд' },
  { value: '30s', insertText: '30s', kind: 'range' as const, detail: 'Окно 30 секунд' },
  { value: '1m', insertText: '1m', kind: 'range' as const, detail: 'Окно 1 минута' },
  { value: '5m', insertText: '5m', kind: 'range' as const, detail: 'Окно 5 минут' },
].map((item) => ({ item, lower: item.value.toLowerCase() }));

const RANGE_SUGGESTIONS_PLAIN: { item: SuggestionItem; lower: string }[] = [
  { value: '30s', insertText: '30s', kind: 'range' as const, detail: 'Окно 30 секунд' },
  { value: '1m', insertText: '1m', kind: 'range' as const, detail: 'Окно 1 минута' },
  { value: '2m', insertText: '2m', kind: 'range' as const, detail: 'Окно 2 минуты' },
  { value: '5m', insertText: '5m', kind: 'range' as const, detail: 'Окно 5 минут' },
  { value: '15m', insertText: '15m', kind: 'range' as const, detail: 'Окно 15 минут' },
].map((item) => ({ item, lower: item.value.toLowerCase() }));

const CURSOR_MOVEMENT_KEYS = new Set([
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

function isEscapedAt(str: string, idx: number): boolean {
  let backslashes = 0;
  for (let k = idx - 1; k >= 0 && str[k] === '\\'; k--) {
    backslashes++;
  }
  return backslashes % 2 === 1;
}

function checkBrackets(expr: string): string | null {
  const stack: string[] = [];
  const pairs: Record<string, string> = { ')': '(', '}': '{', ']': '[' };
  const expectedClose: Record<string, string> = { '(': ')', '{': '}', '[': ']' };
  let quote: "'" | '"' | '`' | null = null;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (quote) {
      if (ch === quote && (quote === '`' || !isEscapedAt(expr, i))) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(' || ch === '{' || ch === '[') {
      stack.push(ch);
    } else if (ch === ')' || ch === '}' || ch === ']') {
      const top = stack.pop();
      if (top !== pairs[ch]) {
        return `Лишняя или непарная «${ch}»`;
      }
    }
  }
  if (quote) return 'Незакрытая кавычка';
  if (stack.length > 0) {
    const last = stack[stack.length - 1];
    return `Не закрыта «${last}» → ожидается «${expectedClose[last]}»`;
  }
  return null;
}

interface CursorContext {
  mode: 'var' | 'range' | 'label' | 'expr';
  word: string;
  start: number;
  end: number;
  metricForLabel?: string;
}

function isSameCursorContext(prev: CursorContext | null, next: CursorContext | null): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  return (
    prev.mode === next.mode &&
    prev.word === next.word &&
    prev.metricForLabel === next.metricForLabel &&
    prev.start === next.start &&
    prev.end === next.end
  );
}

function scanPromqlPrefix(left: string): {
  inQuote: "'" | '"' | '`' | null;
  openStack: { ch: '(' | '{' | '['; idx: number }[];
} {
  let inQuote: "'" | '"' | '`' | null = null;
  const openStack: { ch: '(' | '{' | '['; idx: number }[] = [];
  const pairs: Record<string, '(' | '{' | '['> = { ')': '(', '}': '{', ']': '[' };

  for (let i = 0; i < left.length; i++) {
    const ch = left[i];
    if (inQuote) {
      if (ch === inQuote && (inQuote === '`' || !isEscapedAt(left, i))) {
        inQuote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      inQuote = ch;
      continue;
    }
    if (ch === '(' || ch === '{' || ch === '[') {
      openStack.push({ ch, idx: i });
    } else if (ch === ')' || ch === '}' || ch === ']') {
      if (openStack.length > 0 && openStack[openStack.length - 1].ch === pairs[ch]) {
        openStack.pop();
      }
    }
  }

  return { inQuote, openStack };
}

function analyzeCursor(text: string, pos: number, allowMacros: boolean): CursorContext {
  const left = text.slice(0, pos);
  const right = text.slice(pos);

  // 1. $var (разрешено в т.ч. внутри строковых литералов "..." и '...')
  const varMatch = left.match(/\$([A-Za-z0-9_]*)$/);
  if (varMatch) {
    const endMatch = right.match(/^[A-Za-z0-9_]*/);
    const tail = endMatch ? endMatch[0] : '';
    return {
      mode: 'var',
      word: varMatch[1],
      start: pos - varMatch[0].length,
      end: pos + tail.length,
    };
  }

  const { inQuote, openStack } = scanPromqlPrefix(left);
  // Внутри строкового литерала ('...', "...", `...`) не подсказываем имена меток/метрик/функций
  if (inQuote) {
    return {
      mode: 'expr',
      word: '',
      start: pos,
      end: pos,
    };
  }

  const innermost = openStack.length > 0 ? openStack[openStack.length - 1] : null;

  // 2. Внутри [...] (длительность окна)
  if (innermost?.ch === '[') {
    const inside = left.slice(innermost.idx + 1);
    if (!inside.includes('\n')) {
      const endMatch = right.match(/^[A-Za-z0-9_{}]*/);
      const tail = endMatch ? endMatch[0] : '';
      return {
        mode: 'range',
        word: inside.trim(),
        start: innermost.idx + 1,
        end: pos + tail.length,
      };
    }
  }

  // 3. Внутри {...} — либо макрос {range}/{run_id}, либо имя метки (вне '...' и "...")
  if (innermost?.ch === '{') {
    const lastOpenBrace = innermost.idx;
    const insideBrace = left.slice(lastOpenBrace + 1);
    const beforeBrace = left.slice(0, lastOpenBrace);
    const metricMatch = beforeBrace.match(/([a-zA-Z_:][a-zA-Z0-9_:]*)\s*$/);
    // Если перед '{' нет имени метрики и разрешены макросы — подсказываем {range} / {run_id}
    if (!metricMatch && allowMacros && /^[a-z_]*$/i.test(insideBrace)) {
      const closeAhead = right.startsWith('}') ? 1 : 0;
      return {
        mode: 'range',
        word: insideBrace,
        start: lastOpenBrace,
        end: pos + closeAhead,
      };
    }
    // Если курсор сразу после оператора сравнения (=, !=, =~, !~) без кавычки — не предлагаем имя метки
    if (!/[=!~]\s*$/.test(insideBrace)) {
      const lblMatch = insideBrace.match(/([a-zA-Z_][a-zA-Z0-9_]*)?$/);
      const word = lblMatch?.[1] || '';
      const endMatch = right.match(/^[a-zA-Z0-9_]*/);
      const tail = endMatch ? endMatch[0] : '';
      return {
        mode: 'label',
        word,
        start: pos - word.length,
        end: pos + tail.length,
        metricForLabel: metricMatch?.[1],
      };
    }
    return {
      mode: 'expr',
      word: '',
      start: pos,
      end: pos,
    };
  }

  // 4. Обычный идентификатор метрики или функции PromQL
  const idLeft = left.match(/[a-zA-Z_:][a-zA-Z0-9_:]*$/);
  const idRight = right.match(/^[a-zA-Z0-9_:]*/);
  const word = idLeft ? idLeft[0] : '';
  const tail = idLeft && idRight ? idRight[0] : '';
  return {
    mode: 'expr',
    word,
    start: pos - word.length,
    end: pos + tail.length,
  };
}

export interface PromqlEditorProps {
  value: string;
  onChange: (next: string) => void;
  placeholder?: string;
  rows?: number;
  scriptId?: number | string | null;
  variables?: string[];
  varValues?: Record<string, string>;
  allowMacros?: boolean;
  extraMetrics?: string[];
  showToolbar?: boolean;
  showTestButton?: boolean;
  disabled?: boolean;
  className?: string;
  textareaRef?: (el: HTMLTextAreaElement | null) => void;
  /** Источник Prometheus (null - основной). Используется для автодополнения и проверки запроса. */
  sourceId?: number | null;
  /** Если задан - над полем показывается выбор источника Prometheus. */
  onSourceChange?: (id: number | null) => void;
}

export const PromqlEditor = React.memo(function PromqlEditor({
  value,
  onChange,
  placeholder = 'sum by (scenario) (rate(k6_http_reqs_total[{range}]))',
  rows = 2,
  scriptId,
  variables = EMPTY_STRINGS,
  varValues,
  allowMacros = true,
  extraMetrics = EMPTY_STRINGS,
  showToolbar = true,
  showTestButton = true,
  disabled = false,
  className,
  textareaRef,
  sourceId,
  onSourceChange,
}: PromqlEditorProps) {
  const sid = normalizeSourceId(sourceId);
  const sourceQs = sid != null ? `sourceId=${sid}` : '';
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLTextAreaElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const interactingWithPopupRef = useRef(false);
  const blurTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const testAbortRef = useRef<AbortController | null>(null);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [dropUp, setDropUp] = useState(false);
  const [copied, setCopied] = useState(false);
  const [ctx, setCtx] = useState<CursorContext | null>(null);
  const [activeIdx, setActiveIdx] = useState(0);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<any | null>(null);

  useEffect(() => {
    setTestResult(null);
  }, [sid]);

  useEffect(() => {
    if (!value.trim() && copied) {
      setCopied(false);
    }
  }, [value, copied]);

  useEffect(() => {
    return () => {
      if (blurTimerRef.current !== null) {
        window.clearTimeout(blurTimerRef.current);
        blurTimerRef.current = null;
      }
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      testAbortRef.current?.abort();
      testAbortRef.current = null;
    };
  }, []);

  const { data: promMetricsData } = useQuery({
    queryKey: ['prometheus-global-metrics', sid],
    queryFn: ({ signal }) => apiFetch(`/api/v1/prometheus/metrics${sourceQs ? `?${sourceQs}` : ''}`, { signal }),
    enabled: focused,
    staleTime: 60_000,
    retry: false,
  });

  const activeMetricForLabels = ctx?.mode === 'label' ? ctx.metricForLabel || '' : '';
  const { data: promLabelsData } = useQuery({
    queryKey: ['prometheus-labels', activeMetricForLabels, sid],
    queryFn: ({ signal }) =>
      apiFetch(
        `/api/v1/prometheus/labels?${[activeMetricForLabels ? `metric=${encodeURIComponent(activeMetricForLabels)}` : '', sourceQs].filter(Boolean).join('&')}`,
        { signal }
      ),
    enabled: focused && ctx?.mode === 'label',
    staleTime: 60_000,
    retry: false,
  });

  const allMetrics = useMemo(() => {
    const map = new Map<string, string>();
    for (const bm of BUILTIN_METRICS) {
      map.set(bm.name, bm.detail);
    }
    const serverList: string[] = promMetricsData?.metrics || EMPTY_STRINGS;
    for (const m of serverList) {
      if (!map.has(m)) map.set(m, 'Prometheus метрика');
    }
    for (const m of extraMetrics) {
      if (m && !map.has(m)) map.set(m, 'Prometheus метрика');
    }
    return Array.from(map.entries(), ([name, detail]) => ({
      name,
      lower: name.toLowerCase(),
      detail,
    }));
  }, [promMetricsData?.metrics, extraMetrics]);

  const allLabels = useMemo(() => {
    const map = new Map<string, string>();
    for (const bl of BUILTIN_LABELS) {
      map.set(bl.name, bl.detail);
    }
    const serverLabels: string[] = promLabelsData?.labels || EMPTY_STRINGS;
    const defaultDetail = activeMetricForLabels ? `Метка ${activeMetricForLabels}` : 'Метка Prometheus';
    for (const l of serverLabels) {
      if (!map.has(l)) map.set(l, defaultDetail);
    }
    return Array.from(map.entries(), ([name, detail]) => ({
      name,
      lower: name.toLowerCase(),
      detail,
    }));
  }, [promLabelsData?.labels, activeMetricForLabels]);

  const indexedVariables = useMemo(
    () => variables.map((name) => ({ name, lower: name.toLowerCase() })),
    [variables]
  );

  const suggestions = useMemo<SuggestionItem[]>(() => {
    if (!focused || dismissed || !ctx) return [];
    const q = ctx.word.toLowerCase();

    if (ctx.mode === 'var') {
      const out: SuggestionItem[] = [];
      for (let i = 0; i < indexedVariables.length && out.length < 16; i++) {
        const v = indexedVariables[i];
        if (!q || v.lower.includes(q)) {
          out.push({
            value: `$${v.name}`,
            insertText: `$${v.name}`,
            kind: 'var',
            detail: varValues?.[v.name] ? `= ${varValues[v.name]}` : 'Переменная',
          });
        }
      }
      return out;
    }

    if (ctx.mode === 'range') {
      const baseRanges = allowMacros ? RANGE_SUGGESTIONS_WITH_MACROS : RANGE_SUGGESTIONS_PLAIN;
      const cleanQ = q.startsWith('{') ? q.slice(1) : q;
      const out: SuggestionItem[] = [];
      for (let i = 0; i < baseRanges.length; i++) {
        if (!cleanQ || baseRanges[i].lower.includes(cleanQ)) {
          out.push(baseRanges[i].item);
        }
      }
      return out;
    }

    if (ctx.mode === 'label') {
      const matched = q ? allLabels.filter((l) => l.lower.includes(q)) : allLabels.slice();
      matched.sort((a, b) => {
        const ap = q && a.lower.startsWith(q) ? 0 : 1;
        const bp = q && b.lower.startsWith(q) ? 0 : 1;
        return ap !== bp ? ap - bp : a.name.localeCompare(b.name);
      });
      return matched.slice(0, 18).map((l) => ({
        value: l.name,
        insertText: l.name === 'test_run_id' && allowMacros ? 'test_run_id="{run_id}"' : `${l.name}=""`,
        cursorBack: l.name === 'test_run_id' && allowMacros ? 0 : 1,
        kind: 'label',
        detail: l.detail,
      }));
    }

    // mode === 'expr': показываем подсказки при вводе >= 1 символа
    if (q.length < 1) return [];

    const fnPrefix: SuggestionItem[] = [];
    const fnSub: SuggestionItem[] = [];
    for (let i = 0; i < PROMQL_FUNCTIONS_INDEXED.length; i++) {
      const fn = PROMQL_FUNCTIONS_INDEXED[i];
      if (fn.lower.startsWith(q)) {
        fnPrefix.push(fn.item);
      } else if (fn.lower.includes(q)) {
        fnSub.push(fn.item);
      }
    }

    const starts: SuggestionItem[] = [];
    const contains: SuggestionItem[] = [];
    for (let i = 0; i < allMetrics.length; i++) {
      const m = allMetrics[i];
      const ml = m.lower;
      if (ml === q) continue;
      if (ml.startsWith(q)) {
        starts.push({ value: m.name, insertText: m.name, kind: 'metric', detail: m.detail });
        if (starts.length >= 12) break;
      } else if (starts.length + contains.length < 12 && ml.includes(q)) {
        contains.push({ value: m.name, insertText: m.name, kind: 'metric', detail: m.detail });
      }
    }

    const varItems: SuggestionItem[] = [];
    for (let i = 0; i < indexedVariables.length; i++) {
      const v = indexedVariables[i];
      if (v.lower.includes(q)) {
        varItems.push({
          value: `$${v.name}`,
          insertText: `$${v.name}`,
          kind: 'var',
          detail: varValues?.[v.name] ? `= ${varValues[v.name]}` : 'Переменная',
        });
      }
    }

    // Сначала префиксные функции/агрегации, затем метрики по префиксу, затем остальные
    return [...fnPrefix, ...starts, ...varItems, ...fnSub, ...contains].slice(0, 20);
  }, [focused, dismissed, ctx, indexedVariables, varValues, allowMacros, allLabels, allMetrics]);

  useEffect(() => {
    setActiveIdx(0);
  }, [ctx?.word, ctx?.mode, suggestions.length]);

  useEffect(() => {
    if (!listRef.current || suggestions.length === 0) return;
    const activeEl = listRef.current.children[activeIdx] as HTMLElement | undefined;
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [activeIdx, suggestions.length]);

  const hasSuggestions = suggestions.length > 0;

  useEffect(() => {
    if (!hasSuggestions) return;

    let rafId: number | null = null;

    const updatePlacement = () => {
      rafId = null;
      const el = wrapperRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const dialogEl = el.closest('[role="dialog"]');
      const boundaryRect = dialogEl ? dialogEl.getBoundingClientRect() : null;
      const bottomEdge = boundaryRect ? Math.min(window.innerHeight, boundaryRect.bottom) : window.innerHeight;
      const topEdge = boundaryRect ? Math.max(0, boundaryRect.top) : 0;
      const spaceBelow = bottomEdge - rect.bottom;
      const spaceAbove = rect.top - topEdge;
      const nextDropUp = spaceBelow < 240 && spaceAbove > spaceBelow;
      setDropUp((prev) => (prev === nextDropUp ? prev : nextDropUp));
    };

    const schedulePlacement = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(updatePlacement);
    };

    const onWindowScroll = (e: Event) => {
      if (listRef.current && e.target instanceof Node && listRef.current.contains(e.target)) {
        return;
      }
      schedulePlacement();
    };

    updatePlacement();

    const onOutsidePointerDown = (ev: PointerEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(ev.target as Node)) {
        interactingWithPopupRef.current = false;
        setDismissed(true);
      }
    };

    const onWindowPointerUp = () => {
      if (interactingWithPopupRef.current) {
        interactingWithPopupRef.current = false;
        innerRef.current?.focus({ preventScroll: true });
      }
    };

    window.addEventListener('resize', schedulePlacement);
    window.addEventListener('scroll', onWindowScroll, true);
    document.addEventListener('pointerdown', onOutsidePointerDown);
    window.addEventListener('pointerup', onWindowPointerUp);
    return () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      window.removeEventListener('resize', schedulePlacement);
      window.removeEventListener('scroll', onWindowScroll, true);
      document.removeEventListener('pointerdown', onOutsidePointerDown);
      window.removeEventListener('pointerup', onWindowPointerUp);
    };
  }, [hasSuggestions]);

  const updateCtx = useCallback((next: CursorContext | null) => {
    setCtx((prev) => (isSameCursorContext(prev, next) ? prev : next));
  }, []);

  const refreshCursor = (el: HTMLTextAreaElement) => {
    const pos = el.selectionStart ?? el.value.length;
    updateCtx(analyzeCursor(el.value, pos, allowMacros));
  };

  const applySuggestion = (item: SuggestionItem) => {
    if (!ctx) return;
    const before = value.slice(0, ctx.start);
    const after = value.slice(ctx.end);
    const next = before + item.insertText + after;
    onChange(next);
    setDismissed(true);
    const nextCursor = before.length + item.insertText.length - (item.cursorBack || 0);
    requestAnimationFrame(() => {
      const el = innerRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
        setDismissed(false);
        updateCtx(analyzeCursor(next, nextCursor, allowMacros));
      }
    });
  };

  const insertTokenAtCursor = (token: string) => {
    if (disabled) return;
    const el = innerRef.current;
    const start = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? start;
    const next = value.slice(0, start) + token + value.slice(end);
    onChange(next);
    const nextPos = start + token.length;
    requestAnimationFrame(() => {
      const target = innerRef.current;
      if (target) {
        target.focus();
        target.setSelectionRange(nextPos, nextPos);
        updateCtx(analyzeCursor(next, nextPos, allowMacros));
      }
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Ctrl+Space принудительно открывает подсказки
    if ((e.ctrlKey || e.metaKey) && e.code === 'Space') {
      e.preventDefault();
      setDismissed(false);
      const el = e.currentTarget;
      const pos = el.selectionStart ?? el.value.length;
      const c = analyzeCursor(el.value, pos, allowMacros);
      updateCtx(c.word ? c : { ...c, word: 'k6_' });
      return;
    }

    if (suggestions.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIdx((prev) => (prev + 1) % suggestions.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIdx((prev) => (prev - 1 + suggestions.length) % suggestions.length);
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey)) {
        e.preventDefault();
        applySuggestion(suggestions[activeIdx] || suggestions[0]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.nativeEvent.stopImmediatePropagation?.();
        setDismissed(true);
        return;
      }
    }
  };

  const handleTestQuery = async () => {
    if (!value.trim()) return;
    testAbortRef.current?.abort();
    const ac = new AbortController();
    testAbortRef.current = ac;
    setTesting(true);
    try {
      const res = await apiFetch('/api/v1/prometheus/test-query', {
        method: 'POST',
        signal: ac.signal,
        allowOkFalse: true,
        body: {
          promql: value,
          scriptId: scriptId ? Number(scriptId) : null,
          rangeSec: 60,
          vars: varValues || undefined,
          sourceId: sid,
        },
      });
      if (!ac.signal.aborted) {
        setTestResult(res);
      }
    } catch (err: any) {
      if (ac.signal.aborted || err?.name === 'AbortError') return;
      const errData = err?.data && typeof err.data === 'object' ? (err.data as Record<string, unknown>) : {};
      setTestResult({ ...errData, ok: false, error: err?.message || 'Ошибка выполнения запроса' });
    } finally {
      if (testAbortRef.current === ac) {
        setTesting(false);
      }
    }
  };

  const bracketError = useMemo(() => (value.trim() ? checkBrackets(value) : null), [value]);

  const usedVarSet = useMemo(() => {
    const set = new Set<string>();
    if (!value || variables.length === 0) return set;
    for (const v of variables) {
      if (value.includes(`$${v}`) || value.includes(`\${${v}}`) || value.includes(`[[${v}]]`)) {
        set.add(v);
      }
    }
    return set;
  }, [value, variables]);

  const kindBadge = (kind: SuggestionItem['kind']) => {
    const base = 'w-11 text-center rounded px-1 py-0.5 font-mono text-[10px] font-semibold shrink-0';
    switch (kind) {
      case 'fn':
        return <span className={cn(base, 'bg-indigo-50 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300')}>fn</span>;
      case 'agg':
        return <span className={cn(base, 'bg-purple-50 text-purple-700 dark:bg-purple-500/20 dark:text-purple-300')}>agg</span>;
      case 'kw':
        return <span className={cn(base, 'bg-amber-50 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300')}>kw</span>;
      case 'label':
        return <span className={cn(base, 'bg-sky-50 text-sky-700 dark:bg-sky-500/20 dark:text-sky-300')}>label</span>;
      case 'var':
        return <span className={cn(base, 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300')}>$var</span>;
      case 'range':
        return <span className={cn(base, 'bg-slate-200/80 text-slate-700 dark:bg-[#1e283d] dark:text-slate-300')}>range</span>;
      default:
        return <span className={cn(base, 'bg-slate-100 text-slate-600 dark:bg-[#182133] dark:text-slate-400')}>metric</span>;
    }
  };

  const handleCopyPromql = async () => {
    if (!value.trim()) return;
    const ok = await copyPromqlToClipboard(value);
    if (!ok) return;
    setCopied(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopied(false);
    }, 1800);
  };

  const visibleVariables = variables.slice(0, 8);
  const hiddenVarCount = Math.max(0, variables.length - visibleVariables.length);
  const hasValue = Boolean(value.trim());
  const hasFooterItems =
    showToolbar &&
    (hasValue ||
      (!disabled && (Boolean(bracketError) || visibleVariables.length > 0 || focused)));

  return (
    <div className={cn('space-y-1.5', className)}>
      {onSourceChange && (
        <div className="flex items-center">
          <PromSourceSelect
            value={sid}
            disabled={disabled}
            onChange={(id) => {
              testAbortRef.current?.abort();
              setTesting(false);
              setTestResult(null);
              onSourceChange(id);
            }}
          />
        </div>
      )}

      <div ref={wrapperRef} className="relative">
        <div
          className={cn(
            'rounded-lg border bg-white dark:bg-[#0b0f18] transition-colors',
            bracketError
              ? 'border-amber-400/90 focus-within:border-amber-500 focus-within:ring-2 focus-within:ring-amber-500/15 dark:border-amber-500/60'
              : 'border-slate-200/95 hover:border-slate-300 focus-within:border-indigo-500 focus-within:ring-2 focus-within:ring-indigo-500/15 dark:border-[#2d3a54] dark:hover:border-[#3b4c6e] dark:focus-within:border-indigo-400',
            disabled && 'bg-slate-50 dark:bg-[#111723]'
          )}
        >
          <textarea
            ref={(el) => {
              innerRef.current = el;
              textareaRef?.(el);
            }}
            rows={rows}
            disabled={disabled}
            value={value}
            spellCheck={false}
            placeholder={placeholder}
            onFocus={(e) => {
              if (blurTimerRef.current !== null) {
                window.clearTimeout(blurTimerRef.current);
                blurTimerRef.current = null;
              }
              setFocused(true);
              setDismissed(false);
              refreshCursor(e.currentTarget);
            }}
            onBlur={() => {
              if (interactingWithPopupRef.current) return;
              if (blurTimerRef.current !== null) {
                window.clearTimeout(blurTimerRef.current);
              }
              blurTimerRef.current = window.setTimeout(() => {
                blurTimerRef.current = null;
                if (!interactingWithPopupRef.current) {
                  setFocused(false);
                }
              }, 180);
            }}
            onClick={(e) => {
              setDismissed(false);
              refreshCursor(e.currentTarget);
            }}
            onKeyUp={(e) => {
              if (!CURSOR_MOVEMENT_KEYS.has(e.key)) return;
              if (suggestions.length > 0 && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) return;
              refreshCursor(e.currentTarget);
            }}
            onKeyDown={handleKeyDown}
            onChange={(e) => {
              const next = e.target.value;
              onChange(next);
              setDismissed(false);
              const pos = e.target.selectionStart ?? next.length;
              updateCtx(analyzeCursor(next, pos, allowMacros));
            }}
            className={cn(
              'block w-full rounded-lg bg-transparent px-3 py-2 font-mono text-[12.5px] leading-[1.55] tracking-[-0.01em] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none resize-y',
              disabled && 'opacity-65 cursor-not-allowed'
            )}
          />

          {hasFooterItems && (
            <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-slate-100 bg-slate-50/70 px-2.5 py-1 text-[11px] rounded-b-lg dark:border-[#1e283c] dark:bg-[#111723]/80">
              <div className="flex flex-wrap items-center gap-1 min-w-0">
                {!disabled && bracketError ? (
                  <span className="inline-flex items-center gap-1 rounded border border-amber-200/90 bg-amber-50 px-1.5 py-0.5 font-medium text-amber-700 dark:border-amber-400/30 dark:bg-amber-500/15 dark:text-amber-300">
                    <AlertCircle className="h-3 w-3 shrink-0" />
                    {bracketError}
                  </span>
                ) : (
                  !disabled &&
                  focused && (
                    <span className="inline-flex items-center gap-1 text-[10px] text-slate-400 dark:text-slate-500 mr-1">
                      <Sparkles className="h-2.5 w-2.5 text-indigo-400" />
                      <span>Ctrl+Space — автодополнение</span>
                      {allowMacros && <span className="hidden sm:inline font-mono">· {'{range}'} · {'{run_id}'}</span>}
                    </span>
                  )
                )}

                {!disabled &&
                  visibleVariables.map((v) => {
                    const active = usedVarSet.has(v);
                    const val = varValues?.[v];
                    return (
                      <button
                        key={v}
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          insertTokenAtCursor(`$${v}`);
                        }}
                        title={val ? `$${v} = ${val} (клик — вставить в запрос)` : `Вставить $${v}`}
                        className={cn(
                          'inline-flex items-center gap-1 rounded px-1.5 py-0.2 font-mono text-[10.5px] transition-colors cursor-pointer',
                          active
                            ? 'bg-emerald-50 text-emerald-700 ring-1 ring-inset ring-emerald-200/90 dark:bg-emerald-500/15 dark:text-emerald-300 dark:ring-emerald-400/30'
                            : 'bg-white text-slate-600 ring-1 ring-inset ring-slate-200/90 hover:text-indigo-700 hover:ring-indigo-300 dark:bg-[#151d2c] dark:text-slate-300 dark:ring-[#2d3a54] dark:hover:text-indigo-300 dark:hover:ring-indigo-400/40'
                        )}
                      >
                        <span>${v}</span>
                      </button>
                    );
                  })}
                {!disabled && hiddenVarCount > 0 && (
                  <span className="text-[10px] text-slate-400 dark:text-slate-500 tabular-nums">
                    +{hiddenVarCount}
                  </span>
                )}
              </div>

              {hasValue && (
                <div className="inline-flex items-center gap-1.5 shrink-0 ml-auto">
                  <button
                    type="button"
                    onClick={handleCopyPromql}
                    title="Скопировать PromQL-запрос в буфер обмена"
                    className={cn(
                      'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium cursor-pointer transition-colors',
                      copied
                        ? 'border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-500/50 dark:bg-emerald-500/15 dark:text-emerald-300'
                        : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-300 dark:hover:border-[#3e5075] dark:hover:text-white'
                    )}
                  >
                    {copied ? (
                      <>
                        <Check className="h-2.5 w-2.5 text-emerald-600 dark:text-emerald-400" />
                        <span>Скопировано</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-2.5 w-2.5 text-slate-400 dark:text-slate-400" />
                        <span>Копировать PromQL</span>
                      </>
                    )}
                  </button>

                  {!disabled && showTestButton && (
                    <button
                      type="button"
                      disabled={testing}
                      onClick={handleTestQuery}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:border-indigo-300 hover:bg-indigo-50/70 hover:text-indigo-700 disabled:opacity-40 cursor-pointer dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-200 dark:hover:border-indigo-500/50 dark:hover:bg-indigo-500/15 dark:hover:text-indigo-300 transition-colors"
                    >
                      <Play className="h-2.5 w-2.5 fill-current text-indigo-500 dark:text-indigo-400" />
                      {testing ? 'Запрос…' : 'Проверить PromQL'}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Выпадающее меню автодополнения */}
        {suggestions.length > 0 && (
          <div
            onPointerDown={() => {
              interactingWithPopupRef.current = true;
              if (blurTimerRef.current !== null) {
                window.clearTimeout(blurTimerRef.current);
                blurTimerRef.current = null;
              }
            }}
            className={cn(
              'absolute left-0 right-0 z-40 overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl dark:border-[#2d3a54] dark:bg-[#111723]',
              dropUp ? 'bottom-full mb-1' : 'top-full mt-1'
            )}
          >
            <div
              ref={listRef}
              className="max-h-56 overflow-y-auto divide-y divide-slate-100 dark:divide-[#1e283c]"
            >
              {suggestions.map((s, idx) => (
                <button
                  key={`${s.kind}-${s.value}`}
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applySuggestion(s);
                  }}
                  onMouseEnter={() => setActiveIdx(idx)}
                  className={cn(
                    'flex w-full items-center justify-between gap-3 px-2.5 py-1.5 text-left text-xs transition-colors cursor-pointer',
                    idx === activeIdx
                      ? 'bg-indigo-50/90 text-indigo-950 dark:bg-indigo-500/20 dark:text-indigo-100'
                      : 'text-slate-800 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#182132]'
                  )}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {kindBadge(s.kind)}
                    <code className="font-mono text-[12px] font-medium truncate">{s.value}</code>
                  </div>
                  {s.detail && (
                    <span className="text-[11px] text-slate-400 dark:text-slate-500 truncate max-w-[46%]">
                      {s.detail}
                    </span>
                  )}
                </button>
              ))}
            </div>
            <div className="flex items-center justify-between border-t border-slate-100 bg-slate-50/80 px-2.5 py-1 text-[10px] text-slate-400 dark:border-[#1e283c] dark:bg-[#0d121c] dark:text-slate-500">
              <span>↑↓ выбор · Tab / Enter вставить · Esc закрыть</span>
              <div className="inline-flex items-center gap-2">
                <span className="tabular-nums">{suggestions.length} вар.</span>
                <button
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    interactingWithPopupRef.current = false;
                    setDismissed(true);
                  }}
                  className="inline-flex items-center gap-0.5 rounded px-1 py-0.2 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 dark:hover:bg-[#1c263a] dark:hover:text-slate-200 cursor-pointer"
                  title="Скрыть подсказки (Esc)"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Результат живой проверки PromQL */}
      {testResult && (
        <div
          className={cn(
            'rounded-lg border px-3 py-2 text-xs space-y-1.5',
            testResult.ok
              ? 'border-emerald-200/90 bg-emerald-50/60 text-emerald-950 dark:border-emerald-500/35 dark:bg-[#111723] dark:text-emerald-200'
              : 'border-rose-200/90 bg-rose-50/70 text-rose-900 dark:border-rose-500/40 dark:bg-[#111723] dark:text-rose-200'
          )}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-medium tabular-nums">
              {testResult.ok ? (
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
              ) : (
                <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-600 dark:text-rose-400" />
              )}
              <span>
                {testResult.ok
                  ? `Prometheus${testResult.source && testResult.source !== 'Основной' ? ` «${testResult.source}»` : ''} · серий: ${testResult.count ?? 0}`
                  : `Ошибка PromQL: ${testResult.error || testResult.message || 'Ошибка выполнения запроса'}`}
              </span>
            </span>
            <button
              type="button"
              onClick={() => setTestResult(null)}
              className="rounded p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
              aria-label="Скрыть результат проверки"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          {testResult.query && testResult.query !== value && (
            <div className="rounded bg-white/70 px-2 py-1 font-mono text-[11px] text-slate-600 break-all dark:bg-[#0b0f18] dark:text-slate-300">
              {testResult.query}
            </div>
          )}
          {testResult.ok && Array.isArray(testResult.samples) && testResult.samples.length > 0 && (
            <div className="max-h-28 overflow-y-auto divide-y divide-emerald-200/60 dark:divide-[#1e283c] pt-0.5">
              {testResult.samples.slice(0, 8).map((s: any, idx: number) => {
                const lbls = Object.entries(s.labels || {})
                  .map(([k, v]) => `${k}="${v}"`)
                  .join(', ');
                return (
                  <div key={idx} className="flex items-center justify-between gap-3 py-0.5 font-mono text-[11px]">
                    <span className="truncate text-slate-700 dark:text-slate-300">{lbls ? `{${lbls}}` : '{scalar}'}</span>
                    <span className="font-semibold text-emerald-800 dark:text-emerald-300 shrink-0 tabular-nums">
                      {typeof s.value === 'number' ? Number(s.value.toFixed(4)) : 'NaN'}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
});
