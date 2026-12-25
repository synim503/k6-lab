import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

const TW_CACHE = new Map<string, string>();

export function cn(...inputs: ClassValue[]): string {
  if (inputs.length === 1 && typeof inputs[0] === 'string') {
    return inputs[0];
  }
  const raw = clsx(inputs);
  if (!raw || !raw.includes(' ')) return raw;
  const cached = TW_CACHE.get(raw);
  if (cached !== undefined) return cached;
  const merged = twMerge(raw);
  if (TW_CACHE.size > 1500) {
    TW_CACHE.clear();
  }
  TW_CACHE.set(raw, merged);
  return merged;
}

/** Оборачивает голый IPv6-адрес в квадратные скобки для безопасной подстановки в URL origin. */
export function formatUrlHost(host: string): string {
  const clean = (host || '').trim();
  if (!clean) return 'localhost';
  return clean.includes(':') && !clean.startsWith('[') ? `[${clean}]` : clean;
}

/**
 * Надёжное копирование текста в буфер обмена с резервным сценарием (execCommand)
 * для корпоративных HTTP-стендов (http://IP:8080, где window.isSecureContext === false
 * и navigator.clipboard отсутствует), без прокрутки страницы и потери фокуса.
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function' &&
    (typeof window === 'undefined' || window.isSecureContext !== false)
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Переходим к резервному копированию через скрытый textarea
    }
  }
  if (typeof document === 'undefined') return false;
  const prevActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.left = '-9999px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, ta.value.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    if (prevActive && document.contains(prevActive)) {
      prevActive.focus({ preventScroll: true });
    }
    return ok;
  } catch {
    if (prevActive && document.contains(prevActive)) {
      prevActive.focus({ preventScroll: true });
    }
    return false;
  }
}

const DTF_DATE_TIME = new Intl.DateTimeFormat('ru-RU', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

const DTF_SHORT_DATE = new Intl.DateTimeFormat('ru-RU', {
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});

const DTF_CLOCK_HM = new Intl.DateTimeFormat('ru-RU', {
  hour: '2-digit',
  minute: '2-digit',
});

const DTF_CLOCK_HMS = new Intl.DateTimeFormat('ru-RU', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

const DTF_DAY_LONG = new Intl.DateTimeFormat('ru-RU', {
  day: 'numeric',
  month: 'long',
});

const DTF_DAY_LONG_YEAR = new Intl.DateTimeFormat('ru-RU', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
});

function toEpochMs(val?: string | number | Date | null): number {
  if (val == null || val === '') return NaN;
  if (typeof val === 'number') return val;
  if (val instanceof Date) return val.getTime();
  return Date.parse(val);
}

export function fmtDateTime(val?: string | number | Date | null): string {
  const ts = toEpochMs(val);
  return Number.isFinite(ts) ? DTF_DATE_TIME.format(ts) : '—';
}

export function fmtShortDate(val?: string | number | Date | null): string {
  const ts = toEpochMs(val);
  return Number.isFinite(ts) ? DTF_SHORT_DATE.format(ts) : '—';
}

export function fmtClockTime(val?: string | number | Date | null): string {
  const ts = toEpochMs(val);
  return Number.isFinite(ts) ? DTF_CLOCK_HM.format(ts) : '—';
}

export function fmtClockTimeSec(val?: string | number | Date | null): string {
  const ts = toEpochMs(val);
  return Number.isFinite(ts) ? DTF_CLOCK_HMS.format(ts) : '—';
}

let dayRefCacheStamp = 0;
let cachedTodayKey = '';
let cachedYestKey = '';
let cachedNowYear = 0;
const DAY_HEADING_CACHE = new Map<string, { key: string; label: string }>();
const UNKNOWN_DAY_HEADING = Object.freeze({ key: 'unknown', label: 'Без даты' });

export function fmtDayHeading(val?: string | number | null): { key: string; label: string } {
  const ts = toEpochMs(val);
  if (!Number.isFinite(ts)) return UNKNOWN_DAY_HEADING;
  const nowMs = Date.now();
  if (nowMs - dayRefCacheStamp > 30_000) {
    const now = new Date(nowMs);
    cachedNowYear = now.getFullYear();
    const nextToday = `${cachedNowYear}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    if (nextToday !== cachedTodayKey) {
      DAY_HEADING_CACHE.clear();
      cachedTodayKey = nextToday;
      const yest = new Date(cachedNowYear, now.getMonth(), now.getDate() - 1);
      cachedYestKey = `${yest.getFullYear()}-${String(yest.getMonth() + 1).padStart(2, '0')}-${String(yest.getDate()).padStart(2, '0')}`;
    }
    dayRefCacheStamp = nowMs;
  }

  const d = new Date(ts);
  const y = d.getFullYear();
  const key = `${y}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const hit = DAY_HEADING_CACHE.get(key);
  if (hit) return hit;

  const full = y !== cachedNowYear ? DTF_DAY_LONG_YEAR.format(ts) : DTF_DAY_LONG.format(ts);
  const res =
    key === cachedTodayKey
      ? { key, label: `Сегодня, ${full}` }
      : key === cachedYestKey
        ? { key, label: `Вчера, ${full}` }
        : { key, label: full };
  if (DAY_HEADING_CACHE.size > 400) DAY_HEADING_CACHE.clear();
  DAY_HEADING_CACHE.set(key, res);
  return res;
}

export function conclusionVariant(conclusion?: string | null): BadgeVariant {
  if (!conclusion) return 'default';
  const c = conclusion.trim().toLowerCase();
  if (c === 'pass' || c.includes('выдерживается') || c.includes('успеш')) return 'success';
  if (c === 'fail' || c.includes('деградац') || c.includes('провал') || c.includes('ошибк')) return 'danger';
  if (c.includes('недостовер')) return 'neutral';
  if (c.includes('нарушен') || c.includes('sla') || c.includes('превыш')) return 'warning';
  return 'info';
}

export function fmtDurationSec(sec?: number | null): string {
  if (sec == null || sec < 0 || Number.isNaN(sec)) return '—';
  const s = Math.round(sec);
  if (s < 60) return `${s} с`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return m > 0 ? `${h} ч ${m} мин` : `${h} ч`;
  return rem > 0 ? `${m} мин ${rem} с` : `${m} мин`;
}

export function fmtBytes(bytes?: number | null): string {
  if (bytes == null || Number.isNaN(bytes)) return '—';
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} ГБ`;
}

const DUR_CACHE = new Map<string, number>();
const DUR_TOKEN_RE = /(\d+(?:\.\d+)?)(ms|s|m|h)/gi;
const DUR_DIGITS_RE = /^\d+$/;

export function parseDurationToSec(dur?: string | null): number {
  if (!dur) return 0;
  const key = typeof dur === 'string' ? dur : String(dur);
  const hit = DUR_CACHE.get(key);
  if (hit !== undefined) return hit;

  const s = key.trim();
  DUR_TOKEN_RE.lastIndex = 0;
  let total = 0;
  let matched = false;
  let m: RegExpExecArray | null;
  while ((m = DUR_TOKEN_RE.exec(s)) !== null) {
    matched = true;
    const n = parseFloat(m[1]);
    const u = m[2].toLowerCase();
    if (u === 'ms') total += n / 1000;
    else if (u === 's') total += n;
    else if (u === 'm') total += n * 60;
    else if (u === 'h') total += n * 3600;
  }
  if (!matched && DUR_DIGITS_RE.test(s)) {
    total = parseInt(s, 10);
  }
  if (DUR_CACHE.size > 600) DUR_CACHE.clear();
  DUR_CACHE.set(key, total);
  return total;
}

export type BadgeVariant = 'default' | 'neutral' | 'success' | 'warning' | 'danger' | 'info' | 'purple';

const RUN_META_QUEUED = Object.freeze({ label: 'В очереди', variant: 'info' as BadgeVariant, active: true });
const RUN_META_PREPARING = Object.freeze({ label: 'Подготовка', variant: 'info' as BadgeVariant, active: true });
const RUN_META_RUNNING = Object.freeze({ label: 'Выполняется', variant: 'success' as BadgeVariant, active: true });
const RUN_META_STOPPING = Object.freeze({ label: 'Останавливается', variant: 'warning' as BadgeVariant, active: true });
const RUN_META_THR_FAILED = Object.freeze({ label: 'Пороги не пройдены', variant: 'warning' as BadgeVariant, active: false });
const RUN_META_FINISHED = Object.freeze({ label: 'Завершён', variant: 'success' as BadgeVariant, active: false });
const RUN_META_STOPPED = Object.freeze({ label: 'Прерван', variant: 'default' as BadgeVariant, active: false });
const RUN_META_FAILED = Object.freeze({ label: 'Ошибка', variant: 'danger' as BadgeVariant, active: false });
const RUN_META_DEFAULT = Object.freeze({ label: '—', variant: 'default' as BadgeVariant, active: false });

export function runStatusMeta(status?: string, thresholdsFailed?: boolean): { label: string; variant: BadgeVariant; active: boolean } {
  switch (status) {
    case 'QUEUED':
      return RUN_META_QUEUED;
    case 'PREPARING':
      return RUN_META_PREPARING;
    case 'RUNNING':
      return RUN_META_RUNNING;
    case 'STOPPING':
      return RUN_META_STOPPING;
    case 'FINISHED':
    case 'SUCCEEDED':
      return thresholdsFailed ? RUN_META_THR_FAILED : RUN_META_FINISHED;
    case 'STOPPED':
    case 'CANCELLED':
    case 'ABORTED':
      return RUN_META_STOPPED;
    case 'FAILED':
      return RUN_META_FAILED;
    default:
      return status ? { label: status, variant: 'default', active: false } : RUN_META_DEFAULT;
  }
}

const GEN_META_MAINT = Object.freeze({ label: 'Обслуживание', variant: 'default' as BadgeVariant });
const GEN_META_BUSY = Object.freeze({ label: 'Занят', variant: 'info' as BadgeVariant });
const GEN_META_ONLINE = Object.freeze({ label: 'В сети', variant: 'success' as BadgeVariant });
const GEN_META_OFFLINE = Object.freeze({ label: 'Не в сети', variant: 'warning' as BadgeVariant });
const GEN_META_INSTALLING = Object.freeze({ label: 'Установка…', variant: 'info' as BadgeVariant });
const GEN_META_ERROR = Object.freeze({ label: 'Ошибка', variant: 'danger' as BadgeVariant });
const GEN_META_DEFAULT = Object.freeze({ label: '—', variant: 'default' as BadgeVariant });

export function genStatusMeta(status?: string, maintenance?: boolean, busy?: boolean): { label: string; variant: BadgeVariant } {
  if (maintenance) return GEN_META_MAINT;
  if (busy) return GEN_META_BUSY;
  switch (status) {
    case 'ONLINE':
      return GEN_META_ONLINE;
    case 'OFFLINE':
      return GEN_META_OFFLINE;
    case 'INSTALLING':
    case 'UPDATING':
      return GEN_META_INSTALLING;
    case 'ERROR':
      return GEN_META_ERROR;
    default:
      return status ? { label: status, variant: 'default' } : GEN_META_DEFAULT;
  }
}

export function deployOpLabel(op?: string): string {
  switch (op) {
    case 'PREFLIGHT': return 'Проверка';
    case 'INSTALL': return 'Установка';
    case 'UPDATE': return 'Обновление';
    case 'RESTART': return 'Перезапуск';
    case 'UNINSTALL': return 'Удаление';
    case 'REDEPLOY': return 'Редеплой';
    case 'PROFILE': return 'Профилирование';
    case 'TUNE_APPLY': return 'Тюнинг';
    case 'TUNE_ROLLBACK': return 'Откат тюнинга';
    default: return op || '—';
  }
}

const DEPLOY_META_SUCCEEDED = Object.freeze({ label: 'Успешно', variant: 'success' as BadgeVariant });
const DEPLOY_META_FAILED = Object.freeze({ label: 'Ошибка', variant: 'danger' as BadgeVariant });
const DEPLOY_META_RUNNING = Object.freeze({ label: 'Выполняется', variant: 'info' as BadgeVariant });
const DEPLOY_META_PENDING = Object.freeze({ label: 'Ожидание', variant: 'default' as BadgeVariant });
const DEPLOY_META_HOST_KEY = Object.freeze({ label: 'Ключ хоста', variant: 'warning' as BadgeVariant });
const DEPLOY_META_ROLLED_BACK = Object.freeze({ label: 'Откачено', variant: 'warning' as BadgeVariant });
const DEPLOY_META_DEFAULT = Object.freeze({ label: '—', variant: 'default' as BadgeVariant });

export function deployStatusMeta(status?: string): { label: string; variant: BadgeVariant } {
  switch (status) {
    case 'SUCCEEDED': return DEPLOY_META_SUCCEEDED;
    case 'FAILED': return DEPLOY_META_FAILED;
    case 'RUNNING': return DEPLOY_META_RUNNING;
    case 'PENDING': return DEPLOY_META_PENDING;
    case 'WAITING_HOST_KEY': return DEPLOY_META_HOST_KEY;
    case 'ROLLED_BACK': return DEPLOY_META_ROLLED_BACK;
    default: return status ? { label: status, variant: 'default' } : DEPLOY_META_DEFAULT;
  }
}

const NATURAL_COLLATOR = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' });

/** Умное сравнение строк с учётом чисел и кириллицы/латиницы без регистра («20%» < «100%», «Шаг 2» < «Шаг 10»). */
export function naturalCompare(a?: string | null, b?: string | null): number {
  const sa = a ?? '';
  const sb = b ?? '';
  if (sa === sb) return 0;
  return NATURAL_COLLATOR.compare(sa, sb);
}

/** Сортирует профили: сначала без папки по естественному порядку имени, затем по папкам и имени внутри папки. */
export function sortProfilesSmart<T extends { name?: string | null; folder?: string | null }>(list: T[]): T[] {
  if (list.length <= 1) return [...list];
  const decorated = list.map((item) => ({ item, f: (item.folder || '').trim() }));
  decorated.sort((a, b) => {
    if (Boolean(a.f) !== Boolean(b.f)) {
      return a.f ? 1 : -1;
    }
    if (a.f !== b.f) {
      const fc = naturalCompare(a.f, b.f);
      if (fc !== 0) return fc;
    }
    return naturalCompare(a.item.name, b.item.name);
  });
  return decorated.map((d) => d.item);
}

/** Группирует отсортированные профили по папкам (корень folder='' идёт первым). */
export function groupProfilesByFolder<T extends { name?: string | null; folder?: string | null }>(
  list: T[]
): { folder: string; items: T[] }[] {
  const sorted = sortProfilesSmart(list);
  const map = new Map<string, T[]>();
  for (const item of sorted) {
    const f = (item.folder || '').trim();
    const bucket = map.get(f);
    if (bucket) bucket.push(item);
    else map.set(f, [item]);
  }
  return Array.from(map.entries()).map(([folder, items]) => ({ folder, items }));
}
