import { useQuery } from '@tanstack/react-query';
import { Database } from 'lucide-react';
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

/** Список источников (основной + добавленные в «Настройки → Prometheus»). */
export function usePromSources() {
  const q = useQuery<{ items: PromSourceOption[] }>({
    queryKey: PROM_SOURCES_QUERY_KEY,
    queryFn: () => apiFetch('/api/v1/prometheus/sources'),
    staleTime: 60_000,
    retry: false,
  });
  return { sources: q.data?.items ?? [], isLoading: q.isLoading };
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
  return sources.find((s) => s.id === sid)?.name ?? `удалён (#${sid})`;
}

interface PromSourceSelectProps {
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
export function PromSourceSelect({ value, onChange, disabled, className, alwaysVisible, compact }: PromSourceSelectProps) {
  const { sources } = usePromSources();
  const sid = normalizeSourceId(value);
  const missing = sid != null && sources.length > 0 && !sources.some((s) => s.id === sid);
  if (!alwaysVisible && !missing && sid == null && sources.filter((s) => !s.main).length === 0) {
    return null;
  }
  return (
    <label
      className={cn(
        'inline-flex items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-300',
        compact ? '' : 'rounded-md border border-slate-200 dark:border-[#323d56] bg-slate-50 dark:bg-[#121826] px-2 py-1',
        className
      )}
      title="Из какого Prometheus выполнять этот PromQL"
    >
      <Database className="h-3 w-3 shrink-0 text-indigo-500" />
      <span className="shrink-0">Источник:</span>
      <select
        value={sid == null ? '' : String(sid)}
        disabled={disabled}
        onChange={(e) => onChange(normalizeSourceId(e.target.value))}
        className={cn(
          'min-w-0 max-w-[16rem] truncate rounded border bg-white dark:bg-[#0b0f17] px-1.5 py-0.5 text-[11px] font-medium text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 cursor-pointer',
          missing ? 'border-rose-400 text-rose-700' : 'border-slate-300 dark:border-[#323d56]'
        )}
      >
        {sources.length === 0 && <option value="">Основной</option>}
        {sources.map((s) => (
          <option key={s.id ?? 'main'} value={s.id == null ? '' : String(s.id)}>
            {s.main ? 'Основной (k6 remote write)' : s.name}
            {!s.queryable ? ' — не настроен' : ''}
          </option>
        ))}
        {missing && <option value={String(sid)}>Удалённый источник #{sid}</option>}
      </select>
      {missing && <span className="text-rose-600">выберите другой</span>}
    </label>
  );
}
