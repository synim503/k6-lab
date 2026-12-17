export interface RawSandboxLine {
  t: number;
  level: string;
  text: string;
}

export type SandboxEntryKind =
  | 'command'
  | 'system'
  | 'console'
  | 'http'
  | 'error'
  | 'summary'
  | 'plain';

export type SummaryRowStyle =
  | 'banner'
  | 'section'
  | 'check-pass'
  | 'check-fail'
  | 'metric-warn'
  | 'metric'
  | 'blank';

export interface HttpDebugInfo {
  direction: 'request' | 'response';
  firstLine: string;
  statusCode: number | null;
  headers: { name: string; value: string }[];
  body: string;
  isJsonBody: boolean;
}

export interface ParsedSandboxEntry {
  index: number;
  kind: SandboxEntryKind;
  level: 'INFO' | 'WARN' | 'ERROR' | 'DEBUG';
  timeShort: string;
  rawText: string;
  title: string;
  body: string;
  jsonBlock: string | null;
  errorDetail: string | null;
  hintDetail: string | null;
  vu: string | null;
  iter: string | null;
  scenario: string | null;
  http: HttpDebugInfo | null;
  summaryStyle: SummaryRowStyle | null;
  /** Лениво вычисляемый нижний регистр для быстрого поиска по логу без повторных аллокаций */
  _searchText?: string;
}

export interface SandboxLogCounts {
  consoleCnt: number;
  httpCnt: number;
  warnCnt: number;
  errCnt: number;
  hasSummary: boolean;
}

export interface SandboxLogParserState {
  rawCount: number;
  inSummary: boolean;
  pendingSummaryBlank: ParsedSandboxEntry | null;
  entries: ParsedSandboxEntry[];
  counts: SandboxLogCounts;
}

export function createSandboxLogParserState(): SandboxLogParserState {
  return {
    rawCount: 0,
    inSummary: false,
    pendingSummaryBlank: null,
    entries: [],
    counts: {
      consoleCnt: 0,
      httpCnt: 0,
      warnCnt: 0,
      errCnt: 0,
      hasSummary: false,
    },
  };
}

export function getSandboxEntrySearchText(e: ParsedSandboxEntry): string {
  if (e._searchText === undefined) {
    e._searchText = [
      e.title,
      e.body,
      e.jsonBlock || '',
      e.errorDetail || '',
      e.hintDetail || '',
      e.rawText,
    ]
      .join('\n')
      .toLowerCase();
  }
  return e._searchText;
}

const SANDBOX_TMP_PATH_RE =
  /(?:file:\/\/\/)?(?:[A-Za-z]:)?(?:\/|\\)[^\s"'()]*?k6lab-sandbox[^/\\\s"'()]+(?:\/|\\)/g;

export const MAX_SANDBOX_LOG_ENTRIES = 25_000;
const MAX_PRETTY_JSON_CHARS = 65_536;

export function cleanSandboxPaths(text: string): string {
  if (!text || !text.includes('k6lab-sandbox')) return text || '';
  return text.replace(SANDBOX_TMP_PATH_RE, '');
}

function formatTimeFromIsoOrEpoch(iso: string | undefined, epochMs: number): string {
  if (iso) {
    const m = iso.match(/T(\d{2}:\d{2}:\d{2})/);
    if (m) return m[1];
  }
  if (epochMs > 0) {
    const d = new Date(epochMs);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  }
  return '';
}

/**
 * Посимвольный разбор Go logrus logfmt-строки k6:
 * time="2026-12-16T10:10:12+03:00" level=info msg="...\n\"..." group= iter=0 source=console vu=1
 * Устойчив к пустым значениям (group= iter=0) и к строкам, обрезанным по лимиту длины.
 */
export function parseLogfmtFields(line: string): Record<string, string> | null {
  if (!line.startsWith('time="') && !line.startsWith('time=') && !line.startsWith('level=')) {
    return null;
  }
  const fields: Record<string, string> = {};
  let i = 0;
  const n = line.length;

  while (i < n) {
    while (i < n && line.charCodeAt(i) <= 32) i++;
    if (i >= n) break;

    const keyStart = i;
    while (i < n) {
      const ch = line[i];
      if (ch === '=' || ch === ' ' || ch === '\t') break;
      i++;
    }
    if (i >= n || line[i] !== '=' || i === keyStart) {
      // Некорректный хвост (например «…» после обрезки длинной строки)
      break;
    }
    const key = line.slice(keyStart, i);
    i++; // пропускаем '='

    if (i >= n || line[i] === ' ' || line[i] === '\t') {
      fields[key] = '';
      continue;
    }

    if (line[i] === '"') {
      i++; // открывающая кавычка
      let out = '';
      while (i < n) {
        const c = line[i];
        if (c === '"') {
          i++;
          break;
        }
        if (c === '\\' && i + 1 < n) {
          const next = line[i + 1];
          if (next === 'n') {
            out += '\n';
            i += 2;
          } else if (next === 'r') {
            i += 2;
          } else if (next === 't') {
            out += '  ';
            i += 2;
          } else if (next === '"' || next === '\\' || next === '/') {
            out += next;
            i += 2;
          } else if (next === 'x' && i + 3 < n && /^[0-9A-Fa-f]{2}$/.test(line.slice(i + 2, i + 4))) {
            out += String.fromCharCode(parseInt(line.slice(i + 2, i + 4), 16));
            i += 4;
          } else if (next === 'u' && i + 5 < n && /^[0-9A-Fa-f]{4}$/.test(line.slice(i + 2, i + 6))) {
            out += String.fromCharCode(parseInt(line.slice(i + 2, i + 6), 16));
            i += 6;
          } else {
            out += next;
            i += 2;
          }
        } else {
          if (c !== '\r') out += c;
          i++;
        }
      }
      fields[key] = out;
    } else {
      const valStart = i;
      while (i < n && line[i] !== ' ' && line[i] !== '\t') i++;
      fields[key] = line.slice(valStart, i);
    }
  }

  return Object.keys(fields).length >= 2 && ('msg' in fields || 'level' in fields) ? fields : null;
}

function normalizeLevel(rawLevel: string | undefined, fallbackLevel: string): 'INFO' | 'WARN' | 'ERROR' | 'DEBUG' {
  const s = (rawLevel || fallbackLevel || 'INFO').toLowerCase();
  if (s.startsWith('err') || s.startsWith('fatal') || s.startsWith('panic')) return 'ERROR';
  if (s.startsWith('warn')) return 'WARN';
  if (s.startsWith('debug')) return 'DEBUG';
  return 'INFO';
}

function tryFormatJsonText(candidate: string): string | null {
  if (!candidate || candidate.length > MAX_PRETTY_JSON_CHARS) return null;
  const trimmed = candidate.trim();
  if (trimmed.length < 2 || trimmed.length > MAX_PRETTY_JSON_CHARS) return null;
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if (!((first === '{' && last === '}') || (first === '[' && last === ']'))) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === 'object') {
      return JSON.stringify(parsed, null, 2);
    }
  } catch {
    // не валидный JSON — оставляем как есть
  }
  return null;
}

/**
 * Если в console.log выведен JSON целиком или после префикса ("Ответ API: {...}"),
 * выделяет префикс и красиво отформатированный JSON-блок.
 */
function splitConsoleTextAndJson(text: string): { lead: string; jsonBlock: string | null } {
  const trimmed = text.trim();
  const whole = tryFormatJsonText(trimmed);
  if (whole) {
    return { lead: '', jsonBlock: whole };
  }
  // Проверяем однострочный префикс + JSON-объект/массив в хвосте
  if (!trimmed.includes('\n')) {
    const braceIdx = trimmed.indexOf('{');
    const bracketIdx = trimmed.indexOf('[');
    let idx = -1;
    if (braceIdx > 0 && bracketIdx > 0) idx = Math.min(braceIdx, bracketIdx);
    else if (braceIdx > 0) idx = braceIdx;
    else if (bracketIdx > 0) idx = bracketIdx;

    if (idx > 0) {
      const tail = trimmed.slice(idx);
      const prettyTail = tryFormatJsonText(tail);
      if (prettyTail) {
        return { lead: trimmed.slice(0, idx).trim(), jsonBlock: prettyTail };
      }
    }
  }
  return { lead: text, jsonBlock: null };
}

function parseHttpDebugMessage(msg: string): HttpDebugInfo | null {
  const normalized = msg.replace(/\r\n/g, '\n');
  let direction: 'request' | 'response' | null = null;
  let rest = '';
  if (normalized.startsWith('Request:\n')) {
    direction = 'request';
    rest = normalized.slice('Request:\n'.length);
  } else if (normalized.startsWith('Response:\n')) {
    direction = 'response';
    rest = normalized.slice('Response:\n'.length);
  } else {
    return null;
  }

  const splitIdx = rest.indexOf('\n\n');
  const headPart = splitIdx >= 0 ? rest.slice(0, splitIdx) : rest;
  const rawBody = splitIdx >= 0 ? rest.slice(splitIdx + 2).replace(/^\n+|\s+$/g, '') : '';

  const headLines = headPart.split('\n').filter((l) => l.trim().length > 0);
  const firstLine = headLines[0] || (direction === 'request' ? 'HTTP Request' : 'HTTP Response');
  let statusCode: number | null = null;
  if (direction === 'response') {
    const sm = firstLine.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/);
    if (sm) statusCode = parseInt(sm[1], 10);
  }

  const headers: { name: string; value: string }[] = [];
  for (let i = 1; i < headLines.length; i++) {
    const hl = headLines[i];
    const colon = hl.indexOf(':');
    if (colon > 0) {
      headers.push({
        name: hl.slice(0, colon).trim(),
        value: hl.slice(colon + 1).trim(),
      });
    } else {
      headers.push({ name: hl, value: '' });
    }
  }

  const prettyJson = rawBody ? tryFormatJsonText(rawBody) : null;
  return {
    direction,
    firstLine,
    statusCode,
    headers,
    body: prettyJson ?? rawBody,
    isJsonBody: prettyJson !== null,
  };
}

function detectSummaryStyle(line: string, alreadyInSummary: boolean): SummaryRowStyle | null {
  const trimmed = line.trim();
  if (!trimmed) {
    return alreadyInSummary ? 'blank' : null;
  }
  if (trimmed.startsWith('█')) {
    return 'banner';
  }
  if (trimmed.startsWith('✓') || (alreadyInSummary && trimmed.startsWith('↳') && !trimmed.includes('✗ 1') && trimmed.includes('100%'))) {
    return 'check-pass';
  }
  if (trimmed.startsWith('✗') || (alreadyInSummary && trimmed.startsWith('↳'))) {
    return 'check-fail';
  }
  if (
    /^(HTTP|EXECUTION|NETWORK|CUSTOM|WEBSOCKET|GRPC|BROWSER)$/i.test(trimmed) &&
    line.startsWith('  ')
  ) {
    return 'section';
  }
  // Строки метрик k6 вида "    http_req_duration....: avg=12ms ..." или "    checks_total.......: 1 ..."
  if (/^\s{2,}[A-Za-z0-9_{}:,=-]+\.{2,}:\s/.test(line) || (alreadyInSummary && /^\s{2,}\S+.*:\s+\S+/.test(line))) {
    if (
      (trimmed.startsWith('checks_failed') || trimmed.startsWith('http_req_failed')) &&
      !/:\s+0\.00%/.test(trimmed)
    ) {
      return 'metric-warn';
    }
    return 'metric';
  }
  if (
    trimmed.startsWith('running (') ||
    trimmed.startsWith('default ') ||
    trimmed.startsWith('scenarios:') ||
    (alreadyInSummary && line.startsWith('  '))
  ) {
    return 'metric';
  }
  return null;
}

/**
 * Инкрементально парсит очередную порцию сырых строк песочницы,
 * сохраняя контекст итоговой сводки k6 между чанками и обновляя счётчики за O(chunk.length).
 */
export function appendSandboxLogLines(
  state: SandboxLogParserState,
  newRawLines: RawSandboxLine[]
): SandboxLogParserState {
  if (!newRawLines || newRawLines.length === 0) {
    return state;
  }

  const added: ParsedSandboxEntry[] = [];
  const nextCounts: SandboxLogCounts = { ...state.counts };

  const pushEntry = (entry: ParsedSandboxEntry) => {
    added.push(entry);
    if (entry.kind === 'console') nextCounts.consoleCnt++;
    if (entry.kind === 'http') nextCounts.httpCnt++;
    if (entry.kind === 'summary') nextCounts.hasSummary = true;
    if (entry.level === 'ERROR') {
      nextCounts.errCnt++;
      nextCounts.warnCnt++;
    } else if (entry.level === 'WARN') {
      nextCounts.warnCnt++;
    }
  };

  const getLastEmitted = (): ParsedSandboxEntry | undefined =>
    added.length > 0 ? added[added.length - 1] : state.entries[state.entries.length - 1];

  for (let i = 0; i < newRawLines.length; i++) {
    const ln = newRawLines[i];
    const idx = state.rawCount++;
    const raw = ln.text ?? '';
    const trimmed = raw.trim();

    // Стартовая команда "$ k6 run ..."
    if (idx === 0 && raw.startsWith('$ k6 ')) {
      state.pendingSummaryBlank = null;
      pushEntry({
        index: idx,
        kind: 'command',
        level: 'INFO',
        timeShort: formatTimeFromIsoOrEpoch(undefined, ln.t),
        rawText: raw,
        title: raw,
        body: '',
        jsonBlock: null,
        errorDetail: null,
        hintDetail: null,
        vu: null,
        iter: null,
        scenario: null,
        http: null,
        summaryStyle: null,
      });
      continue;
    }

    // Служебные примечания самой платформы до запуска/после обрезки
    if (
      raw.startsWith('Из options скрипта для отладки ') ||
      raw.startsWith('Функция default не экспортирована ') ||
      raw.startsWith('… вывод обрезан ')
    ) {
      state.pendingSummaryBlank = null;
      pushEntry({
        index: idx,
        kind: 'system',
        level: normalizeLevel(undefined, ln.level),
        timeShort: formatTimeFromIsoOrEpoch(undefined, ln.t),
        rawText: raw,
        title: raw,
        body: '',
        jsonBlock: null,
        errorDetail: null,
        hintDetail: null,
        vu: null,
        iter: null,
        scenario: null,
        http: null,
        summaryStyle: null,
      });
      continue;
    }

    // Проверяем logfmt-строки k6 (logrus)
    const fields = parseLogfmtFields(raw);
    if (fields) {
      state.inSummary = false;
      state.pendingSummaryBlank = null;
      const level = normalizeLevel(fields.level, ln.level);
      const timeShort = formatTimeFromIsoOrEpoch(fields.time, ln.t);
      const source = (fields.source || '').toLowerCase();
      const errField = fields.error ? cleanSandboxPaths(fields.error) : null;
      const hintField = fields.hint ? cleanSandboxPaths(fields.hint) : null;
      const vu = fields.vu || null;
      const iter = fields.iter !== undefined && fields.iter !== '' ? fields.iter : null;
      const scenario = fields.scenario || null;

      if (source === 'http-debug') {
        const http = parseHttpDebugMessage(fields.msg ?? '');
        if (http) {
          pushEntry({
            index: idx,
            kind: 'http',
            level,
            timeShort,
            rawText: raw,
            title: http.firstLine,
            body: http.body,
            jsonBlock: null,
            errorDetail: errField,
            hintDetail: hintField,
            vu,
            iter,
            scenario,
            http,
            summaryStyle: null,
          });
          continue;
        }
      }

      const rawMsg = cleanSandboxPaths((fields.msg ?? '').replace(/\r\n/g, '\n').replace(/\n+$/, ''));

      if (source === 'console') {
        const { lead, jsonBlock } = splitConsoleTextAndJson(rawMsg);
        pushEntry({
          index: idx,
          kind: 'console',
          level,
          timeShort,
          rawText: raw,
          title: lead,
          body: '',
          jsonBlock,
          errorDetail: errField,
          hintDetail: hintField,
          vu,
          iter,
          scenario,
          http: null,
          summaryStyle: null,
        });
        continue;
      }

      if (source === 'stacktrace' || level === 'ERROR' || level === 'WARN' || errField) {
        pushEntry({
          index: idx,
          kind: 'error',
          level: level === 'INFO' && errField ? 'ERROR' : level,
          timeShort,
          rawText: raw,
          title: source === 'stacktrace' ? 'Исключение JavaScript (Stacktrace)' : rawMsg || 'Ошибка выполнения k6',
          body: source === 'stacktrace' ? rawMsg : '',
          jsonBlock: null,
          errorDetail: errField,
          hintDetail: hintField,
          vu,
          iter,
          scenario,
          http: null,
          summaryStyle: null,
        });
        continue;
      }

      // Прочие информационные сообщения движка k6
      pushEntry({
        index: idx,
        kind: 'system',
        level,
        timeShort,
        rawText: raw,
        title: rawMsg || raw,
        body: '',
        jsonBlock: null,
        errorDetail: null,
        hintDetail: hintField,
        vu,
        iter,
        scenario,
        http: null,
        summaryStyle: null,
      });
      continue;
    }

    // Пустые строки вне сводки k6 пропускаем, а внутри сводки схлопываем максимум до одной пустой строки
    // и откладываем до прихода следующей непустой строки сводки (чтобы не оставлять хвостовых пустых строк)
    const sumStyle = detectSummaryStyle(raw, state.inSummary);
    if (sumStyle !== null) {
      if (sumStyle === 'blank') {
        const prev = getLastEmitted();
        if (prev && prev.kind === 'summary' && prev.summaryStyle !== 'blank' && !state.pendingSummaryBlank) {
          state.pendingSummaryBlank = {
            index: idx,
            kind: 'summary',
            level: 'INFO',
            timeShort: '',
            rawText: raw,
            title: raw,
            body: '',
            jsonBlock: null,
            errorDetail: null,
            hintDetail: null,
            vu: null,
            iter: null,
            scenario: null,
            http: null,
            summaryStyle: 'blank',
          };
        }
        continue;
      }

      state.inSummary = true;
      if (state.pendingSummaryBlank) {
        pushEntry(state.pendingSummaryBlank);
        state.pendingSummaryBlank = null;
      }
      pushEntry({
        index: idx,
        kind: 'summary',
        level: sumStyle === 'check-fail' || sumStyle === 'metric-warn' ? 'WARN' : 'INFO',
        timeShort: '',
        rawText: raw,
        title: raw,
        body: '',
        jsonBlock: null,
        errorDetail: null,
        hintDetail: null,
        vu: null,
        iter: null,
        scenario: null,
        http: null,
        summaryStyle: sumStyle,
      });
      continue;
    }

    if (!trimmed) {
      continue;
    }

    state.pendingSummaryBlank = null;
    const plainLevel = normalizeLevel(undefined, ln.level);
    pushEntry({
      index: idx,
      kind: plainLevel === 'ERROR' || plainLevel === 'WARN' ? 'error' : 'plain',
      level: plainLevel,
      timeShort: formatTimeFromIsoOrEpoch(undefined, ln.t),
      rawText: raw,
      title: cleanSandboxPaths(raw),
      body: '',
      jsonBlock: null,
      errorDetail: null,
      hintDetail: null,
      vu: null,
      iter: null,
      scenario: null,
      http: null,
      summaryStyle: null,
    });
  }

  if (added.length > 0) {
    let combined = state.entries.length === 0 ? added : [...state.entries, ...added];
    if (combined.length > MAX_SANDBOX_LOG_ENTRIES) {
      const overflow = combined.length - MAX_SANDBOX_LOG_ENTRIES;
      const evicted = combined.slice(0, overflow);
      combined = combined.slice(overflow);
      for (let k = 0; k < evicted.length; k++) {
        const ev = evicted[k];
        if (ev.kind === 'console' && nextCounts.consoleCnt > 0) nextCounts.consoleCnt--;
        if (ev.kind === 'http' && nextCounts.httpCnt > 0) nextCounts.httpCnt--;
        if (ev.level === 'ERROR') {
          if (nextCounts.errCnt > 0) nextCounts.errCnt--;
          if (nextCounts.warnCnt > 0) nextCounts.warnCnt--;
        } else if (ev.level === 'WARN') {
          if (nextCounts.warnCnt > 0) nextCounts.warnCnt--;
        }
      }
      if (nextCounts.hasSummary && !combined.some((x) => x.kind === 'summary')) {
        nextCounts.hasSummary = false;
      }
    }
    state.entries = combined;
    state.counts = nextCounts;
  }

  return state;
}

/**
 * Превращает массив сырых строк SandboxService в аккуратно распарсенные записи
 * без дублирующихся пустых отступов вокруг итоговой сводки k6.
 */
export function parseSandboxLogLines(rawLines: RawSandboxLine[]): ParsedSandboxEntry[] {
  const st = createSandboxLogParserState();
  appendSandboxLogLines(st, rawLines);
  return st.entries;
}

/** Формирует чистый читаемый текст для копирования/скачивания в форматированном режиме. */
export function formatEntriesForClipboard(entries: ParsedSandboxEntry[]): string {
  const parts: string[] = [];
  for (const e of entries) {
    if (e.kind === 'command') {
      parts.push(e.title);
    } else if (e.kind === 'console') {
      const prefix = `[${e.timeShort || '--:--:--'}] [${e.level === 'INFO' ? 'CONSOLE' : e.level}]`;
      if (e.title && e.jsonBlock) {
        parts.push(`${prefix} ${e.title}\n${e.jsonBlock}`);
      } else if (e.jsonBlock) {
        parts.push(`${prefix}\n${e.jsonBlock}`);
      } else {
        parts.push(`${prefix} ${e.title}`);
      }
    } else if (e.kind === 'http' && e.http) {
      const arrow = e.http.direction === 'request' ? '>>> HTTP REQUEST' : '<<< HTTP RESPONSE';
      const meta = [e.vu ? `vu=${e.vu}` : '', e.iter !== null ? `iter=${e.iter}` : ''].filter(Boolean).join(' ');
      const hdrs = e.http.headers.map((h) => (h.value ? `  ${h.name}: ${h.value}` : `  ${h.name}`)).join('\n');
      let block = `[${e.timeShort || '--:--:--'}] ${arrow}${meta ? ` (${meta})` : ''}: ${e.http.firstLine}`;
      if (hdrs) block += `\n${hdrs}`;
      if (e.http.body) block += `\n\n${e.http.body}`;
      parts.push(block);
    } else if (e.kind === 'error') {
      let block = `[${e.timeShort || '--:--:--'}] [${e.level}] ${e.title}`;
      if (e.body) block += `\n${e.body}`;
      if (e.errorDetail) block += `\n  Причина: ${e.errorDetail}`;
      if (e.hintDetail) block += `\n  Подсказка: ${e.hintDetail}`;
      parts.push(block);
    } else if (e.kind === 'summary') {
      parts.push(e.rawText);
    } else {
      parts.push(e.title || e.rawText);
    }
  }
  return parts.join('\n');
}
