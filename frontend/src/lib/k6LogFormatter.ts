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
  /** Компактный нижний регистр только заголовков/метаданных (без многомегабайтных HTTP-дампов) */
  _headerLower?: string;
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

const HEADER_TITLE_CACHE_CAP = 512;

function buildHeaderLower(
  title: string,
  errorDetail: string | null,
  hintDetail: string | null,
  scenario: string | null,
  sourceOrKind: string,
  vu: string | null
): string {
  const shortTitle = title.length > HEADER_TITLE_CACHE_CAP ? title.slice(0, HEADER_TITLE_CACHE_CAP) : title;
  let out = shortTitle;
  if (errorDetail) out += '\n' + errorDetail;
  if (hintDetail) out += '\n' + hintDetail;
  if (scenario) out += '\n' + scenario;
  if (sourceOrKind) out += '\n' + sourceOrKind;
  if (vu) out += '\nvu#' + vu;
  return out.toLowerCase();
}

function getHeaderLower(e: ParsedSandboxEntry): string {
  if (e._headerLower === undefined) {
    e._headerLower = buildHeaderLower(e.title, e.errorDetail, e.hintDetail, e.scenario, e.kind, e.vu);
  }
  return e._headerLower;
}

function includesIgnoreCase(haystack: string | null | undefined, needleLower: string): boolean {
  if (!haystack || !needleLower) return false;
  const nLen = needleLower.length;
  if (haystack.length < nLen) return false;
  if (haystack.length <= 16_384) {
    return haystack.toLowerCase().includes(needleLower);
  }
  const step = 16_384;
  const overlap = Math.max(0, nLen - 1);
  for (let pos = 0; pos < haystack.length; pos += step) {
    const end = Math.min(haystack.length, pos + step + overlap);
    if (haystack.slice(pos, end).toLowerCase().includes(needleLower)) {
      return true;
    }
    if (end === haystack.length) break;
  }
  return false;
}

/**
 * Быстрая фильтрация по поисковому запросу (queryLower уже в нижнем регистре):
 * сначала проверяет компактный `_headerLower`, и лишь при промахе лениво сканирует `body` / `jsonBlock` / HTTP-заголовки
 * без постоянного удержания `.toLowerCase()` копий многомегабайтных HTTP-дампов в RAM.
 */
export function matchesSandboxEntrySearch(e: ParsedSandboxEntry, queryLower: string): boolean {
  if (!queryLower) return true;
  if (getHeaderLower(e).includes(queryLower)) return true;
  if (e.title.length > HEADER_TITLE_CACHE_CAP && includesIgnoreCase(e.title, queryLower)) return true;
  if (e.http && e.http.headers.length > 0) {
    for (let i = 0; i < e.http.headers.length; i++) {
      const h = e.http.headers[i];
      if (includesIgnoreCase(h.name, queryLower) || includesIgnoreCase(h.value, queryLower)) {
        return true;
      }
    }
  }
  if (e.body && includesIgnoreCase(e.body, queryLower)) return true;
  if (e.jsonBlock && includesIgnoreCase(e.jsonBlock, queryLower)) return true;
  if (e.kind === 'summary' && includesIgnoreCase(e.rawText, queryLower)) return true;
  return false;
}

/** Обратная совместимость без постоянного кэширования полных тел в памяти записи */
export function getSandboxEntrySearchText(e: ParsedSandboxEntry): string {
  return [
    getHeaderLower(e),
    e.body ? e.body.toLowerCase() : '',
    e.jsonBlock ? e.jsonBlock.toLowerCase() : '',
  ].join('\n');
}

const SANDBOX_TMP_PATH_RE =
  /(?:file:\/\/\/)?(?:[A-Za-z]:)?(?:\/|\\)[^\s"'()]*?k6lab-sandbox[^/\\\s"'()]+(?:\/|\\)/g;

export const MAX_SANDBOX_LOG_ENTRIES = 25_000;
const DEFAULT_MAX_PRETTY_JSON_CHARS = 256_000;
const DISPLAY_BODY_LRU_LIMIT = 200;
const displayBodyCache = new Map<string, string>();

/**
 * Ленивое форматирование JSON-тел только для видимых карточек лога с ограниченным LRU-кэшем (~200 записей).
 * Пропускает `JSON.parse` для тел крупнее `maxPrettyLen` (по умолчанию 256 КБ).
 */
export function formatLogBodyForDisplay(
  body: string,
  maxPrettyLen: number = DEFAULT_MAX_PRETTY_JSON_CHARS
): string {
  if (!body || body.length < 2 || body.length > maxPrettyLen) {
    return body || '';
  }
  const trimmed = body.trim();
  if (trimmed.length < 2 || trimmed.length > maxPrettyLen) {
    return body;
  }
  const first = trimmed.charCodeAt(0);
  const last = trimmed.charCodeAt(trimmed.length - 1);
  // '{' = 123, '}' = 125, '[' = 91, ']' = 93
  if (!((first === 123 && last === 125) || (first === 91 && last === 93))) {
    return body;
  }

  const cacheKey = maxPrettyLen === DEFAULT_MAX_PRETTY_JSON_CHARS ? trimmed : `${maxPrettyLen}:${trimmed}`;
  const cached = displayBodyCache.get(cacheKey);
  if (cached !== undefined) {
    displayBodyCache.delete(cacheKey);
    displayBodyCache.set(cacheKey, cached);
    return cached;
  }

  let formatted = body;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === 'object') {
      formatted = JSON.stringify(parsed, null, 2);
    }
  } catch {
    formatted = body;
  }

  if (displayBodyCache.size >= DISPLAY_BODY_LRU_LIMIT) {
    const oldestKey = displayBodyCache.keys().next().value;
    if (oldestKey !== undefined) {
      displayBodyCache.delete(oldestKey);
    }
  }
  displayBodyCache.set(cacheKey, formatted);
  return formatted;
}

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

function isHexCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function hasHexSpan(str: string, start: number, count: number): boolean {
  if (start + count > str.length) return false;
  for (let k = 0; k < count; k++) {
    if (!isHexCode(str.charCodeAt(start + k))) return false;
  }
  return true;
}

/**
 * Быстрый разбор Go logrus logfmt-строки k6 со срезами непрерывных диапазонов `raw.slice(...)`
 * вместо посимвольных аллокаций `out += c` (обработка escape-последовательностей только при встрече `\\` внутри кавычек).
 */
export function parseLogfmtFields(line: string): Record<string, string> | null {
  if (!line.startsWith('time="') && !line.startsWith('time=') && !line.startsWith('level=')) {
    return null;
  }
  const fields: Record<string, string> = {};
  let i = 0;
  const n = line.length;
  let fieldCount = 0;

  while (i < n) {
    while (i < n && line.charCodeAt(i) <= 32) i++;
    if (i >= n) break;

    const keyStart = i;
    while (i < n) {
      const code = line.charCodeAt(i);
      if (code === 61 || code === 32 || code === 9) break; // '=', ' ', '\t'
      i++;
    }
    if (i >= n || line.charCodeAt(i) !== 61 || i === keyStart) {
      // Некорректный хвост (например «…» после обрезки длинной строки)
      break;
    }
    const key = line.slice(keyStart, i);
    i++; // пропускаем '='

    if (i >= n || line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9) {
      fields[key] = '';
      fieldCount++;
      continue;
    }

    if (line.charCodeAt(i) === 34) {
      // Значение в двойных кавычках — режем непрерывными кусками между '\\' и '\r'
      i++; // открывающая кавычка
      let segStart = i;
      let out = '';
      let closed = false;
      while (i < n) {
        const code = line.charCodeAt(i);
        if (code === 34) {
          out = out ? out + line.slice(segStart, i) : line.slice(segStart, i);
          i++;
          closed = true;
          break;
        }
        if (code === 13) {
          if (i > segStart) out += line.slice(segStart, i);
          i++;
          segStart = i;
          continue;
        }
        if (code === 92 && i + 1 < n) {
          if (i > segStart) out += line.slice(segStart, i);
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
          } else if (next === 'x' && hasHexSpan(line, i + 2, 2)) {
            out += String.fromCharCode(parseInt(line.slice(i + 2, i + 4), 16));
            i += 4;
          } else if (next === 'u' && hasHexSpan(line, i + 2, 4)) {
            out += String.fromCharCode(parseInt(line.slice(i + 2, i + 6), 16));
            i += 6;
          } else {
            out += next;
            i += 2;
          }
          segStart = i;
          continue;
        }
        i++;
      }
      if (!closed && i > segStart) {
        out = out ? out + line.slice(segStart, i) : line.slice(segStart, i);
      }
      fields[key] = out;
      fieldCount++;
    } else {
      const valStart = i;
      while (i < n) {
        const code = line.charCodeAt(i);
        if (code === 32 || code === 9) break;
        i++;
      }
      fields[key] = line.slice(valStart, i);
      fieldCount++;
    }
  }

  return fieldCount >= 2 && ('msg' in fields || 'level' in fields) ? fields : null;
}

function normalizeLevel(rawLevel: string | undefined, fallbackLevel: string): 'INFO' | 'WARN' | 'ERROR' | 'DEBUG' {
  const s = (rawLevel || fallbackLevel || 'INFO').toLowerCase();
  if (s.startsWith('err') || s.startsWith('fatal') || s.startsWith('panic')) return 'ERROR';
  if (s.startsWith('warn')) return 'WARN';
  if (s.startsWith('debug')) return 'DEBUG';
  return 'INFO';
}

function looksLikeJsonCandidate(candidate: string): boolean {
  if (!candidate || candidate.length < 2) return false;
  const trimmed = candidate.trim();
  if (trimmed.length < 2) return false;
  const first = trimmed.charCodeAt(0);
  const last = trimmed.charCodeAt(trimmed.length - 1);
  if (first === 123 && last === 125) {
    // '{}' или содержит хотя бы ':' и '"'
    return trimmed.length === 2 || (trimmed.includes(':') && trimmed.includes('"'));
  }
  if (first === 91 && last === 93) {
    if (trimmed.length === 2) return true;
    // Первый непробельный символ внутри массива должен быть допустимым началом JSON-значения, а не '[admin]'
    let idx = 1;
    while (idx < trimmed.length - 1 && trimmed.charCodeAt(idx) <= 32) idx++;
    const inner = trimmed[idx];
    if (inner === '{' || inner === '[' || inner === '"' || (inner >= '0' && inner <= '9') || inner === '-') {
      return true;
    }
    const rest = trimmed.slice(idx);
    return rest.startsWith('true') || rest.startsWith('false') || rest.startsWith('null');
  }
  return false;
}

/**
 * Без жадного `JSON.parse` / `JSON.stringify` при парсинге потока логов:
 * выделяет сырой JSON-блок, который форматируется лениво при отрисовке видимых карточек через `formatLogBodyForDisplay`.
 */
function splitConsoleTextAndJson(text: string): { lead: string; jsonBlock: string | null } {
  const trimmed = text.trim();
  if (looksLikeJsonCandidate(trimmed)) {
    return { lead: '', jsonBlock: trimmed };
  }
  if (!trimmed.includes('\n')) {
    const braceIdx = trimmed.indexOf('{');
    const bracketIdx = trimmed.indexOf('[');
    let idx = -1;
    if (braceIdx > 0 && bracketIdx > 0) idx = Math.min(braceIdx, bracketIdx);
    else if (braceIdx > 0) idx = braceIdx;
    else if (bracketIdx > 0) idx = bracketIdx;

    if (idx > 0) {
      const tail = trimmed.slice(idx);
      if (looksLikeJsonCandidate(tail)) {
        return { lead: trimmed.slice(0, idx).trim(), jsonBlock: tail };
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
  let hasJsonContentType = false;
  for (let i = 1; i < headLines.length; i++) {
    const hl = headLines[i];
    const colon = hl.indexOf(':');
    if (colon > 0) {
      const name = hl.slice(0, colon).trim();
      const value = hl.slice(colon + 1).trim();
      if (!hasJsonContentType && name.length === 12 && name.toLowerCase() === 'content-type') {
        hasJsonContentType = value.toLowerCase().includes('json');
      }
      headers.push({ name, value });
    } else {
      headers.push({ name: hl, value: '' });
    }
  }

  const isJsonBody = Boolean(rawBody && (looksLikeJsonCandidate(rawBody) || hasJsonContentType));
  return {
    direction,
    firstLine,
    statusCode,
    headers,
    body: rawBody,
    isJsonBody,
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
  if (
    trimmed.startsWith('✓') ||
    (alreadyInSummary && trimmed.startsWith('↳') && !trimmed.includes('✗ 1') && trimmed.includes('100%'))
  ) {
    return 'check-pass';
  }
  if (trimmed.startsWith('✗') || (alreadyInSummary && trimmed.startsWith('↳'))) {
    return 'check-fail';
  }
  if (/^(HTTP|EXECUTION|NETWORK|CUSTOM|WEBSOCKET|GRPC|BROWSER)$/i.test(trimmed) && line.startsWith('  ')) {
    return 'section';
  }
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
        _headerLower: buildHeaderLower(raw, null, null, null, 'command', null),
      });
      continue;
    }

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
        _headerLower: buildHeaderLower(raw, null, null, null, 'system', null),
      });
      continue;
    }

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
            _headerLower: buildHeaderLower(http.firstLine, errField, hintField, scenario, source, vu),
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
          _headerLower: buildHeaderLower(lead, errField, hintField, scenario, source, vu),
        });
        continue;
      }

      if (source === 'stacktrace' || level === 'ERROR' || level === 'WARN' || errField) {
        const errTitle =
          source === 'stacktrace' ? 'Исключение JavaScript (Stacktrace)' : rawMsg || 'Ошибка выполнения k6';
        pushEntry({
          index: idx,
          kind: 'error',
          level: level === 'INFO' && errField ? 'ERROR' : level,
          timeShort,
          rawText: raw,
          title: errTitle,
          body: source === 'stacktrace' ? rawMsg : '',
          jsonBlock: null,
          errorDetail: errField,
          hintDetail: hintField,
          vu,
          iter,
          scenario,
          http: null,
          summaryStyle: null,
          _headerLower: buildHeaderLower(errTitle, errField, hintField, scenario, source || 'error', vu),
        });
        continue;
      }

      const sysTitle = rawMsg || raw;
      pushEntry({
        index: idx,
        kind: 'system',
        level,
        timeShort,
        rawText: raw,
        title: sysTitle,
        body: '',
        jsonBlock: null,
        errorDetail: null,
        hintDetail: hintField,
        vu,
        iter,
        scenario,
        http: null,
        summaryStyle: null,
        _headerLower: buildHeaderLower(sysTitle, null, hintField, scenario, source || 'system', vu),
      });
      continue;
    }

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
            _headerLower: '',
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
        _headerLower: buildHeaderLower(raw, null, null, null, 'summary', null),
      });
      continue;
    }

    if (!trimmed) {
      continue;
    }

    state.pendingSummaryBlank = null;
    const plainLevel = normalizeLevel(undefined, ln.level);
    const plainTitle = cleanSandboxPaths(raw);
    const plainKind = plainLevel === 'ERROR' || plainLevel === 'WARN' ? 'error' : 'plain';
    pushEntry({
      index: idx,
      kind: plainKind,
      level: plainLevel,
      timeShort: formatTimeFromIsoOrEpoch(undefined, ln.t),
      rawText: raw,
      title: plainTitle,
      body: '',
      jsonBlock: null,
      errorDetail: null,
      hintDetail: null,
      vu: null,
      iter: null,
      scenario: null,
      http: null,
      summaryStyle: null,
      _headerLower: buildHeaderLower(plainTitle, null, null, null, plainKind, null),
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
      const prettyJson = e.jsonBlock ? formatLogBodyForDisplay(e.jsonBlock) : null;
      if (e.title && prettyJson) {
        parts.push(`${prefix} ${e.title}\n${prettyJson}`);
      } else if (prettyJson) {
        parts.push(`${prefix}\n${prettyJson}`);
      } else {
        parts.push(`${prefix} ${e.title}`);
      }
    } else if (e.kind === 'http' && e.http) {
      const arrow = e.http.direction === 'request' ? '>>> HTTP REQUEST' : '<<< HTTP RESPONSE';
      const meta = [e.vu ? `vu=${e.vu}` : '', e.iter !== null ? `iter=${e.iter}` : ''].filter(Boolean).join(' ');
      const hdrs = e.http.headers.map((h) => (h.value ? `  ${h.name}: ${h.value}` : `  ${h.name}`)).join('\n');
      let block = `[${e.timeShort || '--:--:--'}] ${arrow}${meta ? ` (${meta})` : ''}: ${e.http.firstLine}`;
      if (hdrs) block += `\n${hdrs}`;
      if (e.http.body) {
        const bodyText = e.http.isJsonBody ? formatLogBodyForDisplay(e.http.body) : e.http.body;
        block += `\n\n${bodyText}`;
      }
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
