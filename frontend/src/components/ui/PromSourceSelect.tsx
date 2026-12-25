import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Database } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { cn } from '@/lib/utils';

/** Источник Prometheus для PromQL: id = null - основной (из настроек, куда k6 пишет метрики). */
export interface PromSourceOption {
  id: number | null;
  name: string;
  queryUrl?: string | null;
  main: boolean;
  queryable: boolean;
}

export const PROM_SOURCES_QUERY_KEY = ['prometheus-sources'];

const EMPTY_SOURCES: PromSourceOption[] = [];

/** Список источников (основной + добавленные в «Настройки → Prometheus»). */
export function usePromSources(enabled = true) {
  const q = useQuery<{ items?: PromSourceOption[] } | PromSourceOption[]>({
    queryKey: PROM_SOURCES_QUERY_KEY,
    queryFn: ({ signal }) => apiFetch('/api/v1/prometheus/sources', { signal }),
    enabled,
    staleTime: 60_000,
    retry: false,
  });
  const sources = Array.isArray(q.data) ? q.data : q.data?.items ?? EMPTY_SOURCES;
  return { sources, isLoading: q.isLoading };
}

/** null/0/undefined - основной источник. */
export function normalizeSourceId(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Подпись источника для списков/бейджей. */
export function promSourceName(sources: PromSourceOption[], id: number | null | undefined): string {
  const sid = normalizeSourceId(id);
  if (sid == null) return 'Основной';
  if (sources.length === 0) return `Источник #${sid}`;
  return sources.find((s) => s.id === sid)?.name ?? `удалён (#${sid})`;
}

export interface PromSourceSelectProps {
  value: number | null | undefined;
  onChange: (id: number | null) => void;
  disabled?: boolean;
  className?: string;
  /** Показывать даже если кроме основного источников нет. */
  alwaysVisible?: boolean;
  compact?: boolean;
}

/**
 * Выбор источника Prometheus. Если дополнительных источников нет и правило ссылается на основной,
 * селектор скрыт, чтобы не перегружать формы.
 */
export const PromSourceSelect = React.memo(function PromSourceSelect({
  value,
  onChange,
  disabled,
  className,
  alwaysVisible,
  compact,
}: PromSourceSelectProps) {
  const { sources } = usePromSources();
  const sid = normalizeSourceId(value);
  const selectedSource = sources.find((s) => normalizeSourceId(s.id) === sid);
  const missing = sid != null && sources.length > 0 && !selectedSource;
  const unconfigured = !missing && Boolean(selectedSource && !selectedSource.queryable);
  if (!alwaysVisible && !missing && !unconfigured && sid == null && !sources.some((s) => !s.main)) {
    return null;
  }

  const tooltipText = missing
    ? `Источник Prometheus #${sid} был удалён — выберите доступный источник`
    : unconfigured
      ? `Источник «${selectedSource?.main ? 'Основной' : selectedSource?.name || 'Prometheus'}» не настроен для PromQL-запросов (проверьте Настройки → Prometheus)`
      : selectedSource?.queryUrl
        ? `Источник Prometheus: ${selectedSource.main ? 'Основной' : selectedSource.name} (${selectedSource.queryUrl})`
        : 'Из какого источника Prometheus / VictoriaMetrics выполнять PromQL';

  return (
    <label
      className={cn(
        'inline-flex items-center gap-1.5 text-[11px] transition-colors select-none',
        compact
          ? 'h-6 rounded-md border px-2'
          : 'h-7.5 rounded-lg border px-2.5',
        missing
          ? 'border-rose-300 bg-rose-50/70 text-rose-700 dark:border-rose-500/50 dark:bg-rose-500/10 dark:text-rose-300'
          : unconfigured
            ? 'border-amber-300 bg-amber-50/70 text-amber-800 dark:border-amber-500/45 dark:bg-amber-500/10 dark:text-amber-200'
            : 'border-slate-200/95 bg-white text-slate-600 hover:border-slate-300 focus-within:border-indigo-500 focus-within:ring-2 focus-within:ring-indigo-500/15 dark:border-[#2d3a54] dark:bg-[#111723] dark:text-slate-300 dark:hover:border-[#3e5075] dark:focus-within:border-indigo-400',
        disabled && 'opacity-60 cursor-not-allowed',
        className
      )}
      title={tooltipText}
    >
      {missing ? (
        <AlertTriangle className="h-3 w-3 shrink-0 text-rose-500 dark:text-rose-400" />
      ) : unconfigured ? (
        <AlertTriangle className="h-3 w-3 shrink-0 text-amber-500 dark:text-amber-400" />
      ) : (
        <Database className="h-3 w-3 shrink-0 text-indigo-500 dark:text-indigo-400" />
      )}
      {!compact && <span className="shrink-0 text-slate-500 dark:text-slate-400">Источник:</span>}
      <select
        value={sid == null ? '' : String(sid)}
        disabled={disabled}
        onChange={(e) => onChange(normalizeSourceId(e.target.value))}
        className={cn(
          'min-w-0 flex-1 truncate border-0 bg-transparent dark:bg-transparent py-0 pr-1 text-[11px] font-medium focus:outline-none',
          compact && 'max-w-[14rem]',
          disabled ? 'cursor-not-allowed' : 'cursor-pointer',
          missing
            ? 'text-rose-700 dark:text-rose-200'
            : unconfigured
              ? 'text-amber-800 dark:text-amber-200'
              : 'text-slate-800 dark:text-slate-100'
        )}
      >
        {sources.length === 0 && (
          <option value="" className="bg-white text-slate-900 dark:bg-[#111723] dark:text-slate-100">
            Основной
          </option>
        )}
        {sources.map((s) => (
          <option
            key={s.id ?? 'main'}
            value={s.id == null ? '' : String(s.id)}
            className="bg-white text-slate-900 dark:bg-[#111723] dark:text-slate-100"
          >
            {s.main ? (compact ? 'Основной' : 'Основной (k6 remote write)') : s.name}
            {!s.queryable ? ' — не настроен' : ''}
          </option>
        ))}
        {missing && (
          <option value={String(sid)} className="bg-white text-slate-900 dark:bg-[#111723] dark:text-slate-100">
            Удалённый источник #{sid}
          </option>
        )}
      </select>
      {missing && !compact && (
        <span className="shrink-0 rounded bg-rose-100 px-1 py-0.2 text-[10px] font-semibold text-rose-700 dark:bg-rose-500/20 dark:text-rose-200">
          не найден
        </span>
      )}
    </label>
  );
});
