import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  CalendarClock,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Crosshair,
  Search,
  X,
} from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { Badge, Button, openModalStack, SegmentedControl, StatusDot } from '@/components/ui/primitives';
import { cn, fmtClockTime, fmtShortDate } from '@/lib/utils';

export interface TimelineGenerator {
  id: number;
  name: string;
  online: boolean;
  slots: number;
}

export interface TimelineBar {
  kind: 'run' | 'scheduled';
  runId?: number | null;
  scheduleId?: number | null;
  generatorId?: number | null;
  count: number;
  from: number;
  to: number;
  busyTo?: number | null;
  label: string;
  script: string;
  profile?: string | null;
  status?: string | null;
  genCount?: number | null;
  genNames?: string | null;
  intensity?: string | null;
  env?: string | null;
  by?: string | null;
  scheduled?: boolean;
  historical?: boolean;
  durationSec?: number | null;
}

export interface TimelineData {
  nowMs: number;
  durationSec?: number;
  tailSec: number;
  generators: TimelineGenerator[];
  bars: TimelineBar[];
}

export interface ScheduleTimelineProps {
  /** Переданные данные (например, из /api/v1/schedule) либо будут загружены с endpointUrl */
  initialData?: TimelineData | null;
  /** URL подгрузки (например, /api/v1/schedule/timeline или /scripts/{id}/schedule/timeline?profile=...) */
  endpointUrl?: string;
  /** Масштаб по умолчанию в часах (12 для /schedule, 6 для запуска скрипта) */
  defaultHours?: number;
  /** Режим выбора времени кликом/перетаскиванием по шкале */
  interactive?: boolean;
  /** Текущее значение datetime-local (YYYY-MM-DDTHH:mm) */
  selectedLocalAt?: string;
  /** Позиция в очереди ('front' | 'back' | '') для подсказки в интерактивном режиме */
  queuePosition?: string;
  /** Сколько генераторов требуется (если не выбраны конкретные) */
  neededCount?: number;
  /** Явно выбранные ID генераторов */
  pickedGeneratorIds?: number[];
  /** Коллбэк выбора времени на шкале */
  onSelectLocalAt?: (localVal: string) => void;
  /** Коллбэк клика по ссылке записи расписания (подсветка строки в таблице /schedule) */
  onJumpToScheduleRow?: (scheduleId: number) => void;
}

interface FormattedTick {
  ms: number;
  label: string;
}

const STEP_MS = 5 * 60_000;
const LEAD_MS = 60_000;
const RANGE_BUCKET_MS = 6 * 3_600_000;
const MAX_HISTORY_CACHE_BARS = 1500;

const SCALES = [
  { h: 6, label: '6ч' },
  { h: 12, label: '12ч' },
  { h: 24, label: '24ч' },
  { h: 72, label: '3д' },
  { h: 168, label: '7д' },
] as const;

const SCALE_OPTIONS = SCALES.map((s) => ({
  value: String(s.h),
  label: s.label,
}));

function pad(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

export function toLocalDatetimeValue(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function ceil5(ms: number): number {
  return Math.ceil(ms / STEP_MS) * STEP_MS;
}

function barBusyEnd(b: TimelineBar): number {
  return b.busyTo != null && b.busyTo > b.to ? b.busyTo : b.to;
}

function barUniqueKey(b: TimelineBar): string {
  return `${b.kind}-${b.runId ?? ''}-${b.scheduleId ?? ''}-${b.generatorId ?? 'pool'}`;
}

/** Бинарный поиск (lowerBound по ov.to > from) пересечения интервала [from, to) с отсортированным непересекающимся списком окон. */
function hasOverlapSorted(windows: { from: number; to: number }[], from: number, to: number): boolean {
  let lo = 0;
  let hi = windows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (windows[mid].to <= from) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo < windows.length && windows[lo].from < to;
}

/**
 * Sweep-line расчёт пикового числа одновременно активных интервалов на полуоткрытом окне [winStart, winEnd)
 * и список интервалов насыщения [satStart, satEnd), где занятость >= capacity.
 */
function analyzeIntervalsOnWindow(
  intervals: { from: number; to: number }[],
  winStart: number,
  winEnd: number,
  capacity: number
): { peak: number; saturated: { from: number; to: number }[] } {
  if (intervals.length === 0 || winEnd <= winStart) {
    return { peak: 0, saturated: [] };
  }
  const events: { t: number; delta: number }[] = [];
  for (const iv of intervals) {
    const s = Math.max(winStart, iv.from);
    const e = Math.min(winEnd, iv.to);
    if (s < e) {
      events.push({ t: s, delta: 1 }, { t: e, delta: -1 });
    }
  }
  if (events.length === 0) {
    return { peak: 0, saturated: [] };
  }
  events.sort((a, b) => a.t - b.t || a.delta - b.delta);

  let cur = 0;
  let peak = 0;
  let satStart: number | null = null;
  const saturated: { from: number; to: number }[] = [];

  for (let i = 0; i < events.length; ) {
    const t = events[i].t;
    const prev = cur;
    while (i < events.length && events[i].t === t) {
      cur += events[i].delta;
      i++;
    }
    if (cur > peak) peak = cur;
    if (prev < capacity && cur >= capacity) {
      satStart = t;
    } else if (prev >= capacity && cur < capacity && satStart !== null) {
      if (t > satStart) saturated.push({ from: satStart, to: t });
      satStart = null;
    }
  }
  if (satStart !== null && winEnd > satStart) {
    saturated.push({ from: satStart, to: winEnd });
  }
  return { peak, saturated };
}

function barVisualStyle(
  b: TimelineBar,
  hasConflict = false
): { cls: string; badgeLabel: string; badgeVariant: 'info' | 'warning' | 'success' | 'danger' | 'neutral' } {
  if (hasConflict) {
    return {
      cls: 'bg-rose-600 text-white ring-2 ring-amber-300 dark:bg-rose-600 dark:ring-amber-300',
      badgeLabel: 'Конфликт ресурсов',
      badgeVariant: 'danger',
    };
  }
  if (b.kind === 'scheduled') {
    return {
      cls: 'bg-amber-600 text-white ring-1 ring-inset ring-amber-700/35 dark:bg-amber-500/90 dark:text-slate-950 dark:font-semibold dark:ring-amber-300/40',
      badgeLabel: 'Запланирован',
      badgeVariant: 'warning',
    };
  }
  if (b.historical) {
    if (b.status === 'FAILED') {
      return {
        cls: 'bg-rose-600/85 text-white ring-1 ring-inset ring-rose-700/30 dark:bg-rose-500/75 dark:ring-rose-300/25',
        badgeLabel: 'Завершён с ошибкой',
        badgeVariant: 'danger',
      };
    }
    if (b.status === 'STOPPED' || b.status === 'CANCELLED' || b.status === 'ABORTED') {
      return {
        cls: 'bg-slate-500/85 text-white ring-1 ring-inset ring-slate-600/30 dark:bg-slate-600/80 dark:ring-slate-400/25',
        badgeLabel: 'Остановлен',
        badgeVariant: 'neutral',
      };
    }
    return {
      cls: 'bg-emerald-600/85 text-white ring-1 ring-inset ring-emerald-700/30 dark:bg-emerald-600/75 dark:ring-emerald-300/25',
      badgeLabel: 'Завершён',
      badgeVariant: 'success',
    };
  }
  return {
    cls: 'bg-indigo-600 text-white ring-1 ring-inset ring-indigo-700/35 dark:bg-indigo-500 dark:ring-indigo-300/35',
    badgeLabel: 'Выполняется',
    badgeVariant: 'info',
  };
}

interface TimelineTracksProps {
  generators: TimelineGenerator[];
  visiblePoolRows: TimelineBar[];
  barsByGenerator: Map<number, TimelineBar[]>;
  conflictsByBarKey: Map<string, string>;
  ticks: FormattedTick[];
  w0: number;
  spanMs: number;
  nowVisible: boolean;
  nowLeftPct: number;
  panning: boolean;
  pickingTime: boolean;
  shownKey: string | null;
  onBarEnter: (b: TimelineBar, clientX: number, clientY: number) => void;
  onBarMove: (clientX: number, clientY: number) => void;
  onBarLeave: (b: TimelineBar) => void;
  onBarClick: (b: TimelineBar) => void;
}

const TimelineTracks = React.memo(function TimelineTracks({
  generators,
  visiblePoolRows,
  barsByGenerator,
  conflictsByBarKey,
  ticks,
  w0,
  spanMs,
  nowVisible,
  nowLeftPct,
  panning,
  pickingTime,
  shownKey,
  onBarEnter,
  onBarMove,
  onBarLeave,
  onBarClick,
}: TimelineTracksProps) {
  const pct = (ms: number) => ((ms - w0) / spanMs) * 100;
  const isInteracting = panning || pickingTime;

  const renderBar = (b: TimelineBar, customText?: string) => {
    const l = Math.max(0, pct(b.from));
    const r = Math.min(100, pct(b.to));
    if (r <= 0 || l >= 100 || r <= l) return null;
    const widthPct = Math.max(0.45, r - l);
    const key = b.runId ? `r${b.runId}` : `s${b.scheduleId}`;
    const bKey = barUniqueKey(b);
    const hasConflict = conflictsByBarKey.has(bKey);
    const isSel = shownKey === key;
    const vis = barVisualStyle(b, hasConflict);

    return (
      <div
        key={bKey}
        onPointerDown={(e) => {
          if (e.shiftKey) return;
          e.stopPropagation();
        }}
        onMouseEnter={(e) => onBarEnter(b, e.clientX, e.clientY)}
        onMouseMove={(e) => onBarMove(e.clientX, e.clientY)}
        onMouseLeave={() => onBarLeave(b)}
        onClick={(e) => {
          e.stopPropagation();
          onBarClick(b);
        }}
        style={{
          left: `${l}%`,
          width: `${Math.min(100 - l, widthPct)}%`,
        }}
        className={cn(
          'absolute top-[3px] bottom-[3px] z-10 flex items-center gap-1 rounded-[4px] px-1.5 text-[11px] leading-none font-medium truncate select-none transition-opacity',
          vis.cls,
          isInteracting ? 'pointer-events-none' : 'cursor-pointer hover:brightness-105',
          b.historical && 'opacity-80',
          isSel && 'ring-2 ring-slate-900 dark:ring-white z-20 opacity-100'
        )}
      >
        {hasConflict && <AlertTriangle className="h-3 w-3 shrink-0 text-amber-200" />}
        <span className="truncate">{customText || b.label}</span>
      </div>
    );
  };

  return (
    <>
      {(visiblePoolRows.length > 0 || generators.length > 0) && (
        <div className="pointer-events-none absolute inset-y-0 left-40 sm:left-48 right-0 z-[5] overflow-hidden">
          {ticks.map((t, idx) => (
            <div
              key={`grid-line-${idx}`}
              style={{ left: `${pct(t.ms)}%` }}
              className="absolute inset-y-0 w-px bg-slate-200/75 dark:bg-[#1e283c]"
            />
          ))}
          {nowVisible && (
            <div
              style={{ left: `${nowLeftPct}%` }}
              className="absolute inset-y-0 w-px bg-rose-500 dark:bg-rose-400 z-20"
            />
          )}
        </div>
      )}

      {/* Строки пула («любые свободные») */}
      {visiblePoolRows.map((b) => (
        <div key={`pool-${b.scheduleId}`} className="flex h-8 items-stretch">
          <div
            className="w-40 sm:w-48 shrink-0 truncate px-2.5 flex items-center gap-1.5 text-[11px] font-medium text-amber-800 dark:text-amber-300 border-r border-b border-slate-200/80 dark:border-[#1f293d] bg-amber-50/45 dark:bg-amber-500/10 tabular-nums"
            title="Запись займёт любые свободные генераторы в момент старта"
          >
            <StatusDot tone="warning" className="h-1.5 w-1.5" />
            <span className="truncate">Пул свободных ×{b.count}</span>
          </div>
          <div className="relative flex-1 min-w-0 bg-amber-50/15 dark:bg-[#101624] border-b border-slate-200/80 dark:border-[#1f293d] overflow-hidden">
            {renderBar(b, `${b.label} · ×${b.count}`)}
          </div>
        </div>
      ))}

      {/* Строки конкретных генераторов */}
      {generators.length === 0 ? (
        <div className="px-4 py-5 text-center text-xs text-slate-400 dark:text-slate-500">
          Генераторы не зарегистрированы
        </div>
      ) : (
        generators.map((g) => {
          const rowBars = barsByGenerator.get(g.id) || [];
          return (
            <div key={g.id} className="flex h-8 items-stretch">
              <div
                className={cn(
                  'w-40 sm:w-48 shrink-0 px-2.5 flex items-center justify-between gap-1.5 border-r border-b border-slate-200/80 dark:border-[#1f293d]',
                  g.online
                    ? 'bg-white text-slate-800 dark:bg-[#111723] dark:text-slate-200'
                    : 'bg-slate-100/80 text-slate-400 dark:bg-[#0b0f18] dark:text-slate-500'
                )}
                title={`${g.name}${g.online ? '' : ' (не в сети / обслуживание)'}`}
              >
                <div className="flex items-center gap-1.5 min-w-0">
                  <StatusDot tone={g.online ? 'success' : 'neutral'} className="h-1.5 w-1.5" />
                  <span className="truncate font-medium text-xs">{g.name}</span>
                </div>
                {g.slots > 1 && (
                  <span className="text-[10px] font-mono text-slate-400 dark:text-slate-500 tabular-nums shrink-0">
                    ×{g.slots}
                  </span>
                )}
              </div>
              <div
                className={cn(
                  'relative flex-1 min-w-0 border-b border-slate-200/80 dark:border-[#1f293d] overflow-hidden',
                  g.online
                    ? 'bg-white dark:bg-[#0e1420]'
                    : 'bg-slate-100/70 dark:bg-[#090d14]'
                )}
              >
                {rowBars.map((b) => renderBar(b))}
              </div>
            </div>
          );
        })
      )}
    </>
  );
});

export const ScheduleTimeline = React.memo(function ScheduleTimeline({
  initialData,
  endpointUrl,
  defaultHours = 12,
  interactive = false,
  selectedLocalAt = '',
  queuePosition = '',
  neededCount = 1,
  pickedGeneratorIds = [],
  onSelectLocalAt,
  onJumpToScheduleRow,
}: ScheduleTimelineProps) {
  const [hours, setHours] = useState<number>(() =>
    SCALES.some((s) => s.h === defaultHours) ? defaultHours : 12
  );
  const [pinnedStartMs, setPinnedStartMs] = useState<number | null>(null);
  const [shownKey, setShownKey] = useState<string | null>(null);
  const [hoveredBar, setHoveredBar] = useState<TimelineBar | null>(null);
  const [pickingTime, setPickingTime] = useState(false);
  const [panning, setPanning] = useState(false);
  const [extraWarn, setExtraWarn] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const containerRectRef = useRef<DOMRect | null>(null);
  const canvasBoxRef = useRef<HTMLDivElement>(null);
  const trackAreaRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const hoverCoordsRef = useRef<{ left: number; top: number }>({ left: 12, top: 8 });
  const rafTooltipRef = useRef<number | null>(null);
  const pendingHoverPtRef = useRef<{ clientX: number; clientY: number } | null>(null);

  const computeTooltipCoords = useCallback((clientX: number, clientY: number, box: DOMRect) => {
    const x = clientX - box.left;
    const y = clientY - box.top;
    const maxLeft = Math.max(12, (box.width || 600) - 296);
    const left = Math.min(Math.max(12, x + 12), maxLeft);
    const top = Math.max(8, y - 88);
    return { left, top };
  }, []);

  useEffect(() => {
    const invalidateCachedRect = () => {
      containerRectRef.current = null;
    };
    window.addEventListener('scroll', invalidateCachedRect, { passive: true, capture: true });
    window.addEventListener('resize', invalidateCachedRect, { passive: true });
    return () => {
      window.removeEventListener('scroll', invalidateCachedRect, true);
      window.removeEventListener('resize', invalidateCachedRect);
      if (rafTooltipRef.current !== null) {
        window.cancelAnimationFrame(rafTooltipRef.current);
      }
    };
  }, []);

  useLayoutEffect(() => {
    if (hoveredBar && tooltipRef.current) {
      tooltipRef.current.style.transform = `translate3d(${hoverCoordsRef.current.left}px, ${hoverCoordsRef.current.top}px, 0)`;
    }
  }, [hoveredBar]);

  const frozenBaseRef = useRef<TimelineData | null | undefined>(null);
  const [historyBarsMap, setHistoryBarsMap] = useState<Map<string, TimelineBar>>(() => new Map());

  useEffect(() => {
    frozenBaseRef.current = null;
    setHistoryBarsMap((prev) => (prev.size === 0 ? prev : new Map()));
  }, [endpointUrl]);

  const { data: fetchedData, isError } = useQuery<TimelineData>({
    queryKey: ['schedule-timeline', endpointUrl],
    queryFn: ({ signal }) => apiFetch(endpointUrl!, { signal }),
    enabled: !!endpointUrl && !initialData,
    refetchInterval: 20_000,
    refetchIntervalInBackground: false,
    placeholderData: keepPreviousData,
  });

  const rawBaseData = endpointUrl ? fetchedData || initialData : initialData;
  if (!panning && !pickingTime && rawBaseData) {
    frozenBaseRef.current = rawBaseData;
  }
  const baseData = (panning || pickingTime) && frozenBaseRef.current ? frozenBaseRef.current : rawBaseData;

  const spanMs = hours * 3_600_000;
  const liveNowMs = baseData?.nowMs || Date.now();
  const anchorNowMs = Math.floor(liveNowMs / 60_000) * 60_000;
  const defaultLeadBack = interactive ? 0 : Math.min(30 * 60_000, Math.round(spanMs * 0.06));
  const defaultStartMs = anchorNowMs - defaultLeadBack;

  const w0 = pinnedStartMs !== null ? pinnedStartMs : defaultStartMs;
  const w1 = w0 + spanMs;

  const [debouncedBounds, setDebouncedBounds] = useState<{ from: number; to: number; active: boolean }>({
    from: 0,
    to: 0,
    active: false,
  });

  useEffect(() => {
    if (endpointUrl) {
      setDebouncedBounds((prev) => (prev.active ? { from: 0, to: 0, active: false } : prev));
      return;
    }
    const needHistory = w0 < anchorNowMs - 20 * 3_600_000;
    if (!needHistory) {
      return;
    }
    const nextFrom = Math.floor((w0 - 12 * 3_600_000) / RANGE_BUCKET_MS) * RANGE_BUCKET_MS;
    const nextTo = Math.ceil((w1 + 12 * 3_600_000) / RANGE_BUCKET_MS) * RANGE_BUCKET_MS;
    const delay = panning ? 220 : 80;
    const timer = window.setTimeout(() => {
      setDebouncedBounds((prev) =>
        prev.active && prev.from === nextFrom && prev.to === nextTo
          ? prev
          : { from: nextFrom, to: nextTo, active: true }
      );
    }, delay);
    return () => window.clearTimeout(timer);
  }, [endpointUrl, w0, w1, anchorNowMs, panning]);

  const { data: rangeData } = useQuery<TimelineData>({
    queryKey: ['schedule-timeline-range', debouncedBounds.from, debouncedBounds.to],
    queryFn: ({ signal }) =>
      apiFetch(`/api/v1/schedule/timeline?from=${debouncedBounds.from}&to=${debouncedBounds.to}`, { signal }),
    enabled: !endpointUrl && debouncedBounds.active && debouncedBounds.to > debouncedBounds.from,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });

  useEffect(() => {
    if (!rangeData?.bars?.length) return;
    setHistoryBarsMap((prev) => {
      let changed = false;
      const next = new Map(prev);
      for (const b of rangeData.bars) {
        if (b.historical) {
          const key = barUniqueKey(b);
          if (next.get(key) !== b) {
            next.delete(key);
            next.set(key, b);
            changed = true;
          }
        }
      }
      if (!changed) return prev;
      while (next.size > MAX_HISTORY_CACHE_BARS) {
        const oldestKey = next.keys().next().value;
        if (oldestKey === undefined) break;
        next.delete(oldestKey);
      }
      return next;
    });
  }, [rangeData]);

  const data = useMemo<TimelineData | null | undefined>(() => {
    if (!baseData) return rangeData;
    if (historyBarsMap.size === 0 && !rangeData?.bars?.length) {
      return baseData;
    }
    const map = new Map<string, TimelineBar>(historyBarsMap);
    if (rangeData?.bars) {
      for (const b of rangeData.bars) {
        if (b.historical) {
          map.set(barUniqueKey(b), b);
        }
      }
    }
    for (const b of baseData.bars) {
      map.set(barUniqueKey(b), b);
    }
    return { ...baseData, bars: Array.from(map.values()) };
  }, [baseData, rangeData, historyBarsMap]);

  const ticks = useMemo<FormattedTick[]>(() => {
    const stepMs =
      hours <= 6
        ? 3_600_000
        : hours <= 12
          ? 7_200_000
          : hours <= 24
            ? 10_800_000
            : hours <= 72
              ? 43_200_000
              : 86_400_000;
    const mid = new Date(w0);
    mid.setHours(0, 0, 0, 0);
    let t = mid.getTime() + Math.ceil((w0 - mid.getTime()) / stepMs) * stepMs;
    const useDateFmt = hours >= 24;
    const out: FormattedTick[] = [];
    for (; t < w1; t += stepMs) {
      out.push({
        ms: t,
        label: useDateFmt ? fmtShortDate(t) : fmtClockTime(t),
      });
    }
    return out;
  }, [w0, w1, hours]);

  const pct = useCallback((ms: number) => ((ms - w0) / spanMs) * 100, [w0, spanMs]);

  const { poolRows, barsByGenerator } = useMemo(() => {
    const pools: TimelineBar[] = [];
    const byGen = new Map<number, TimelineBar[]>();
    if (!data?.bars) return { poolRows: pools, barsByGenerator: byGen };

    const seenPool = new Set<number>();
    for (const b of data.bars) {
      if (b.generatorId == null) {
        if (b.scheduleId != null && !seenPool.has(b.scheduleId)) {
          seenPool.add(b.scheduleId);
          pools.push(b);
        }
      } else {
        const list = byGen.get(b.generatorId);
        if (list) list.push(b);
        else byGen.set(b.generatorId, [b]);
      }
    }
    return { poolRows: pools, barsByGenerator: byGen };
  }, [data?.bars]);

  // Автоматическое обнаружение конфликтов слотов генераторов и перегрузки общего пула
  const conflictsByBarKey = useMemo(() => {
    const map = new Map<string, string>();
    if (!data?.bars?.length) return map;

    const genById = new Map<number, TimelineGenerator>();
    let totalOnlineSlots = 0;
    for (const g of data.generators) {
      genById.set(g.id, g);
      if (g.online) {
        totalOnlineSlots += Math.max(1, g.slots || 1);
      }
    }

    for (const [genId, gBars] of barsByGenerator.entries()) {
      const gen = genById.get(genId);
      const activeBars = gBars.filter((b) => !b.historical);
      if (activeBars.length === 0) continue;

      if (gen && !gen.online) {
        for (const b of activeBars) {
          if (b.kind === 'scheduled') {
            map.set(barUniqueKey(b), `Генератор «${gen.name}» не в сети`);
          }
        }
      }

      const slots = Math.max(1, gen?.slots || 1);
      if (activeBars.length > slots) {
        const ivs = activeBars.map((b) => ({ from: b.from, to: barBusyEnd(b) }));
        let minFrom = Infinity;
        let maxTo = -Infinity;
        for (const iv of ivs) {
          if (iv.from < minFrom) minFrom = iv.from;
          if (iv.to > maxTo) maxTo = iv.to;
        }
        const { saturated: overbooked } = analyzeIntervalsOnWindow(ivs, minFrom, maxTo, slots + 1);
        if (overbooked.length > 0) {
          for (const b of activeBars) {
            const bKey = barUniqueKey(b);
            if (!map.has(bKey) && hasOverlapSorted(overbooked, b.from, barBusyEnd(b))) {
              map.set(bKey, `Пересечение запусков на «${gen?.name || `#${genId}`}»`);
            }
          }
        }
      }
    }

    const clusterEvents: { t: number; delta: number }[] = [];
    const activeCandidates: TimelineBar[] = [];
    const seenPoolIds = new Set<number>();

    for (const b of data.bars) {
      if (b.historical) continue;
      const bEnd = barBusyEnd(b);
      if (bEnd <= b.from) continue;
      if (b.generatorId == null) {
        if (b.scheduleId != null && seenPoolIds.has(b.scheduleId)) continue;
        if (b.scheduleId != null) seenPoolIds.add(b.scheduleId);
        const demand = Math.max(1, b.count || 1);
        clusterEvents.push({ t: b.from, delta: demand }, { t: bEnd, delta: -demand });
        activeCandidates.push(b);
      } else {
        clusterEvents.push({ t: b.from, delta: 1 }, { t: bEnd, delta: -1 });
        activeCandidates.push(b);
      }
    }

    if (clusterEvents.length > 0) {
      clusterEvents.sort((a, b) => a.t - b.t || a.delta - b.delta);
      let curDemand = 0;
      let overStart: number | null = null;
      const overWindows: { from: number; to: number }[] = [];

      for (let i = 0; i < clusterEvents.length; ) {
        const t = clusterEvents[i].t;
        const prev = curDemand;
        while (i < clusterEvents.length && clusterEvents[i].t === t) {
          curDemand += clusterEvents[i].delta;
          i++;
        }
        if (prev <= totalOnlineSlots && curDemand > totalOnlineSlots) {
          overStart = t;
        } else if (prev > totalOnlineSlots && curDemand <= totalOnlineSlots && overStart !== null) {
          if (t > overStart) overWindows.push({ from: overStart, to: t });
          overStart = null;
        }
      }

      if (overWindows.length > 0) {
        for (const b of activeCandidates) {
          if (b.kind !== 'scheduled') continue;
          const bKey = barUniqueKey(b);
          if (map.has(bKey)) continue;
          if (hasOverlapSorted(overWindows, b.from, barBusyEnd(b))) {
            map.set(bKey, `Недостаточно слотов в пуле (доступно ${totalOnlineSlots})`);
          }
        }
      }
    }

    return map;
  }, [data, barsByGenerator]);

  const conflictCount = useMemo(() => {
    if (conflictsByBarKey.size === 0 || !data?.bars) return 0;
    const uniq = new Set<string>();
    for (const b of data.bars) {
      const k = barUniqueKey(b);
      if (conflictsByBarKey.has(k)) {
        uniq.add(b.scheduleId != null ? `s:${b.scheduleId}` : b.runId != null ? `r:${b.runId}` : k);
      }
    }
    return uniq.size;
  }, [conflictsByBarKey, data?.bars]);

  const freeAt = useCallback(
    (startMs: number) => {
      if (!data) {
        return { ok: true, avail: 0, need: 1, online: 0, bad: [] as number[], pool: 0, end: startMs, runEnd: startMs };
      }
      const runDurSec = Math.max(15, data.durationSec || 0);
      const runEndMs = startMs + runDurSec * 1000;
      const rawBusySec = (data.durationSec || 0) + (data.tailSec || 0);
      const busyEndMs = startMs + Math.max(runDurSec, rawBusySec) * 1000;
      const needN = pickedGeneratorIds.length > 0 ? pickedGeneratorIds.length : Math.max(1, neededCount || 1);

      let sustainedFree = 0;
      const freeIds = new Set<number>();
      let online = 0;

      const deltaMap = new Map<number, { freeDelta: number; poolDelta: number }>();
      const addClusterDelta = (t: number, freeDelta: number, poolDelta: number) => {
        const entry = deltaMap.get(t);
        if (entry) {
          entry.freeDelta += freeDelta;
          entry.poolDelta += poolDelta;
        } else {
          deltaMap.set(t, { freeDelta, poolDelta });
        }
      };
      addClusterDelta(startMs, 0, 0);

      for (const g of data.generators) {
        if (!g.online) continue;
        online++;
        const slots = Math.max(1, g.slots || 1);
        const gBars = barsByGenerator.get(g.id) || [];
        const activeIvs: { from: number; to: number }[] = [];
        for (const b of gBars) {
          if (!b.historical) {
            const bEnd = barBusyEnd(b);
            if (b.from < busyEndMs && bEnd > startMs) {
              activeIvs.push({ from: b.from, to: bEnd });
            }
          }
        }
        const { peak, saturated } = analyzeIntervalsOnWindow(activeIvs, startMs, busyEndMs, slots);
        if (peak < slots) {
          sustainedFree++;
          freeIds.add(g.id);
        }
        for (const sat of saturated) {
          addClusterDelta(sat.from, -1, 0);
          if (sat.to < busyEndMs) {
            addClusterDelta(sat.to, +1, 0);
          }
        }
      }

      const seenPoolSchedules = new Set<number>();
      for (const b of data.bars) {
        if (b.historical || b.generatorId != null || b.scheduleId == null) continue;
        if (seenPoolSchedules.has(b.scheduleId)) continue;
        const bEnd = barBusyEnd(b);
        const s = Math.max(startMs, b.from);
        const e = Math.min(busyEndMs, bEnd);
        if (s < e) {
          seenPoolSchedules.add(b.scheduleId);
          const demand = Math.max(1, b.count || 1);
          addClusterDelta(s, 0, +demand);
          if (e < busyEndMs) {
            addClusterDelta(e, 0, -demand);
          }
        }
      }

      const pts = Array.from(deltaMap.keys()).sort((a, b) => a - b);
      let curFree = online;
      let curPool = 0;
      let peakPool = 0;
      let minInstantSurplus = online;

      for (let i = 0; i < pts.length; i++) {
        const t = pts[i];
        const d = deltaMap.get(t)!;
        curFree += d.freeDelta;
        curPool += d.poolDelta;
        const nextT = i + 1 < pts.length ? pts[i + 1] : busyEndMs;
        if (nextT > t) {
          if (curPool > peakPool) peakPool = curPool;
          const surplus = curFree - curPool;
          if (surplus < minInstantSurplus) minInstantSurplus = surplus;
        }
      }

      const avail = Math.max(0, Math.min(sustainedFree, minInstantSurplus));
      const bad: number[] = [];
      let ok: boolean;
      if (pickedGeneratorIds.length > 0) {
        for (const id of pickedGeneratorIds) {
          if (!freeIds.has(id)) bad.push(id);
        }
        ok = bad.length === 0;
      } else {
        ok = avail >= needN;
      }
      return { ok, avail, need: needN, online, bad, pool: peakPool, end: busyEndMs, runEnd: runEndMs };
    },
    [data, barsByGenerator, neededCount, pickedGeneratorIds]
  );

  const chosenMs = useMemo(() => {
    if (!interactive || !selectedLocalAt) return null;
    const d = new Date(selectedLocalAt);
    return Number.isNaN(d.getTime()) ? null : d.getTime();
  }, [interactive, selectedLocalAt]);

  // Проверка доступности ресурсов для выбранного момента отделена от pct/w0, чтобы при 60 FPS панорамировании не запускать sweep-line
  const chosenConflict = useMemo(() => {
    if (!interactive || !data || chosenMs === null) return null;
    return { ...freeAt(chosenMs), startMs: chosenMs };
  }, [interactive, data, chosenMs, freeAt]);

  const selectionState = useMemo(() => {
    if (!chosenConflict) return null;
    return {
      ...chosenConflict,
      l: pct(chosenConflict.startMs),
      r: pct(chosenConflict.runEnd),
    };
  }, [chosenConflict, pct]);

  const measureTrackRect = useCallback(() => {
    if (!trackAreaRef.current) return null;
    const full = trackAreaRef.current.getBoundingClientRect();
    const labelCol = window.innerWidth >= 640 ? 192 : 160;
    return { left: full.left + labelCol, width: Math.max(1, full.width - labelCol) };
  }, []);

  const stateRef = useRef({
    w0,
    spanMs,
    hours,
    defaultStartMs,
    interactive,
    panning,
    pickingTime,
    onSelectLocalAt,
    onJumpToScheduleRow,
  });
  stateRef.current = {
    w0,
    spanMs,
    hours,
    defaultStartMs,
    interactive,
    panning,
    pickingTime,
    onSelectLocalAt,
    onJumpToScheduleRow,
  };

  const panStartRef = useRef<{
    clientX: number;
    startW0: number;
    rectLeft: number;
    rectWidth: number;
    moved: boolean;
  } | null>(null);

  const rafPanRef = useRef<number | null>(null);
  const pendingStartMsRef = useRef<number | null>(null);
  const wheelAccumMsRef = useRef<number>(0);
  const rafWheelRef = useRef<number | null>(null);
  const rafPickRef = useRef<number | null>(null);
  const pendingPickClientXRef = useRef<number | null>(null);
  const lastPickedMsRef = useRef<number | null>(chosenMs);

  if (!pickingTime) {
    lastPickedMsRef.current = chosenMs;
  }

  const schedulePinnedUpdate = useCallback((nextStartMs: number) => {
    pendingStartMsRef.current = nextStartMs;
    if (rafPanRef.current !== null) return;
    rafPanRef.current = window.requestAnimationFrame(() => {
      rafPanRef.current = null;
      if (pendingStartMsRef.current !== null) {
        setPinnedStartMs(pendingStartMsRef.current);
      }
    });
  }, []);

  useEffect(() => {
    return () => {
      if (rafPanRef.current !== null) window.cancelAnimationFrame(rafPanRef.current);
      if (rafWheelRef.current !== null) window.cancelAnimationFrame(rafWheelRef.current);
      if (rafPickRef.current !== null) window.cancelAnimationFrame(rafPickRef.current);
    };
  }, []);

  const pickTimeFromClientX = useCallback(
    (clientX: number, cachedRect?: { left: number; width: number } | null, forceEmit = false) => {
      const { w0: curW0, spanMs: curSpan, interactive: isInter, onSelectLocalAt: cb } = stateRef.current;
      if (!isInter || !cb) return;
      const rect = cachedRect || measureTrackRect();
      if (!rect || rect.width <= 0) return;
      const frac = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      const rawMs = Math.round((curW0 + frac * curSpan) / STEP_MS) * STEP_MS;
      const clamped = Math.max(rawMs, ceil5(Date.now() + LEAD_MS));
      if (!forceEmit && lastPickedMsRef.current === clamped) {
        return;
      }
      lastPickedMsRef.current = clamped;
      setExtraWarn((prev) => (prev === null ? prev : null));
      cb(toLocalDatetimeValue(clamped));
    },
    [measureTrackRect]
  );

  useEffect(() => {
    if (!pickingTime && !panning) return;

    const onMove = (e: PointerEvent) => {
      if (panning && panStartRef.current) {
        const { clientX: startX, startW0, rectWidth } = panStartRef.current;
        const dx = e.clientX - startX;
        if (Math.abs(dx) > 3) panStartRef.current.moved = true;
        const deltaMs = Math.round((-dx / rectWidth) * stateRef.current.spanMs);
        schedulePinnedUpdate(startW0 + deltaMs);
      } else if (pickingTime && panStartRef.current) {
        pendingPickClientXRef.current = e.clientX;
        if (rafPickRef.current === null) {
          rafPickRef.current = window.requestAnimationFrame(() => {
            rafPickRef.current = null;
            const nextX = pendingPickClientXRef.current;
            const panSnap = panStartRef.current;
            if (nextX !== null && panSnap) {
              pickTimeFromClientX(
                nextX,
                { left: panSnap.rectLeft, width: panSnap.rectWidth },
                false
              );
            }
          });
        }
      }
    };

    const onUp = () => {
      if (rafPickRef.current !== null) {
        window.cancelAnimationFrame(rafPickRef.current);
        rafPickRef.current = null;
      }
      pendingPickClientXRef.current = null;
      setPickingTime(false);
      setPanning(false);
    };

    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [pickingTime, panning, pickTimeFromClientX, schedulePinnedUpdate]);

  useEffect(() => {
    const el = canvasBoxRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      const { hours: curHours, spanMs: curSpan, w0: curW0 } = stateRef.current;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const idx = SCALES.findIndex((s) => s.h === curHours);
        if (idx >= 0) {
          const nextIdx = e.deltaY > 0 ? Math.min(SCALES.length - 1, idx + 1) : Math.max(0, idx - 1);
          if (nextIdx !== idx) {
            const nextH = SCALES[nextIdx].h;
            const centerMs = curW0 + curSpan * 0.5;
            setHours(nextH);
            setPinnedStartMs((prev) => (prev === null ? null : Math.round(centerMs - nextH * 3_600_000 * 0.5)));
          }
        }
        return;
      }

      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.shiftKey ? e.deltaY : 0;
      if (delta !== 0) {
        e.preventDefault();
        setHoveredBar(null);
        wheelAccumMsRef.current += Math.round((delta / 420) * curSpan);
        if (rafWheelRef.current === null) {
          rafWheelRef.current = window.requestAnimationFrame(() => {
            rafWheelRef.current = null;
            const step = wheelAccumMsRef.current;
            wheelAccumMsRef.current = 0;
            if (step !== 0) {
              setPinnedStartMs((prev) => (prev !== null ? prev : stateRef.current.defaultStartMs) + step);
            }
          });
        }
      }
    };

    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const handleBarEnter = useCallback(
    (b: TimelineBar, clientX: number, clientY: number) => {
      if (stateRef.current.panning || stateRef.current.pickingTime) return;
      const box = containerRef.current?.getBoundingClientRect() ?? null;
      containerRectRef.current = box;
      if (box) {
        const coords = computeTooltipCoords(clientX, clientY, box);
        hoverCoordsRef.current = coords;
        if (tooltipRef.current) {
          tooltipRef.current.style.transform = `translate3d(${coords.left}px, ${coords.top}px, 0)`;
        }
      }
      setHoveredBar((prev) => (prev === b ? prev : b));
    },
    [computeTooltipCoords]
  );

  const handleBarMove = useCallback(
    (clientX: number, clientY: number) => {
      if (stateRef.current.panning || stateRef.current.pickingTime) return;
      pendingHoverPtRef.current = { clientX, clientY };
      if (rafTooltipRef.current !== null) return;
      rafTooltipRef.current = window.requestAnimationFrame(() => {
        rafTooltipRef.current = null;
        const pt = pendingHoverPtRef.current;
        if (!pt) return;
        const box = containerRectRef.current || containerRef.current?.getBoundingClientRect() || null;
        if (!box) return;
        containerRectRef.current = box;
        const coords = computeTooltipCoords(pt.clientX, pt.clientY, box);
        hoverCoordsRef.current = coords;
        if (tooltipRef.current) {
          tooltipRef.current.style.transform = `translate3d(${coords.left}px, ${coords.top}px, 0)`;
        }
      });
    },
    [computeTooltipCoords]
  );

  const handleBarLeave = useCallback((b: TimelineBar) => {
    setHoveredBar((prev) => (prev === b ? null : prev));
  }, []);

  const handleBarClick = useCallback((b: TimelineBar) => {
    if (panStartRef.current?.moved) return;
    const key = b.runId ? `r${b.runId}` : `s${b.scheduleId}`;
    setShownKey((prev) => {
      const next = prev === key ? null : key;
      if (next && b.scheduleId && stateRef.current.onJumpToScheduleRow && !stateRef.current.interactive) {
        stateRef.current.onJumpToScheduleRow(b.scheduleId);
      }
      return next;
    });
  }, []);

  const shiftWindow = (fraction: number) => {
    setHoveredBar(null);
    const step = Math.round(spanMs * fraction);
    setPinnedStartMs((prev) => (prev !== null ? prev : defaultStartMs) + step);
  };

  const handleResetToNow = () => {
    setHoveredBar(null);
    setPinnedStartMs(null);
  };

  // Быстрый поиск ближайшего свободного окна по точкам освобождения занятых слотов (вместо шага в 5 мин × 2016 итераций)
  const handleFindNextFree = useCallback(() => {
    if (!data || !onSelectLocalAt) return;
    const baseStart = ceil5(Date.now() + LEAD_MS);
    const limit = baseStart + 7 * 86_400_000;

    const candidatesSet = new Set<number>([baseStart]);
    for (const b of data.bars) {
      if (b.historical) continue;
      const busyEndSnap = ceil5(barBusyEnd(b));
      if (busyEndSnap >= baseStart && busyEndSnap < limit) {
        candidatesSet.add(busyEndSnap);
      }
      const toSnap = ceil5(b.to);
      if (toSnap >= baseStart && toSnap < limit) {
        candidatesSet.add(toSnap);
      }
    }
    const candidates = Array.from(candidatesSet).sort((a, b) => a - b);

    for (const t of candidates) {
      const f = freeAt(t);
      if (f.ok) {
        onSelectLocalAt(toLocalDatetimeValue(t));
        if (t < w0 || f.runEnd > w1) {
          setPinnedStartMs(Math.max(defaultStartMs, t - Math.round(spanMs * 0.15)));
        }
        setExtraWarn(null);
        return;
      }
    }
    const needN = pickedGeneratorIds.length > 0 ? pickedGeneratorIds.length : Math.max(1, neededCount || 1);
    setExtraWarn(`В ближайшие 7 дней нет свободного окна на ${needN} ген.`);
  }, [data, onSelectLocalAt, freeAt, w0, w1, defaultStartMs, spanMs, pickedGeneratorIds, neededCount]);

  const selectedBar = useMemo(() => {
    if (!shownKey || !data?.bars) return null;
    return data.bars.find((b) => (b.runId ? `r${b.runId}` : `s${b.scheduleId}`) === shownKey) || null;
  }, [shownKey, data?.bars]);

  const selectedConflict = useMemo(() => {
    if (!shownKey || !data?.bars) return null;
    for (const b of data.bars) {
      const key = b.runId ? `r${b.runId}` : `s${b.scheduleId}`;
      if (key === shownKey) {
        const msg = conflictsByBarKey.get(barUniqueKey(b));
        if (msg) return msg;
      }
    }
    return null;
  }, [shownKey, data?.bars, conflictsByBarKey]);

  // Закрытие инспектора выбранного слота клавишей Escape (если поверх страницы не открыта модалка)
  useEffect(() => {
    if (!shownKey) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (openModalStack.length > 0) return;
      const activeEl = document.activeElement as HTMLElement | null;
      if (
        activeEl &&
        (activeEl.tagName === 'INPUT' ||
          activeEl.tagName === 'TEXTAREA' ||
          activeEl.tagName === 'SELECT' ||
          activeEl.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      setShownKey(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [shownKey]);

  const conflictBars = useMemo(() => {
    if (conflictsByBarKey.size === 0 || !data?.bars) return [] as TimelineBar[];
    const seen = new Set<string>();
    const list: TimelineBar[] = [];
    for (const b of data.bars) {
      const bKey = barUniqueKey(b);
      if (!conflictsByBarKey.has(bKey)) continue;
      const entityKey = b.runId ? `r${b.runId}` : b.scheduleId ? `s${b.scheduleId}` : bKey;
      if (seen.has(entityKey)) continue;
      seen.add(entityKey);
      list.push(b);
    }
    list.sort((a, b) => a.from - b.from);
    return list;
  }, [conflictsByBarKey, data?.bars]);

  const handleJumpToConflict = useCallback(() => {
    if (conflictBars.length === 0) return;
    setHoveredBar(null);
    const curIdx = shownKey
      ? conflictBars.findIndex((b) => (b.runId ? `r${b.runId}` : `s${b.scheduleId}`) === shownKey)
      : -1;
    const target = conflictBars[(curIdx + 1) % conflictBars.length];
    const targetKey = target.runId ? `r${target.runId}` : `s${target.scheduleId}`;
    setShownKey(targetKey);
    if (target.from < w0 || target.to > w1) {
      setPinnedStartMs(Math.round(target.from - spanMs * 0.15));
    }
    if (target.scheduleId && onJumpToScheduleRow && !interactive) {
      onJumpToScheduleRow(target.scheduleId);
    }
  }, [conflictBars, shownKey, w0, w1, spanMs, onJumpToScheduleRow, interactive]);

  const visiblePoolRows = useMemo(
    () => poolRows.filter((b) => b.to > w0 && b.from < w1),
    [poolRows, w0, w1]
  );

  // Умная подсказка, если все запланированные слоты лежат за пределами выбранного горизонта (например, 6ч / 12ч)
  const horizonInsight = useMemo(() => {
    if (!data?.bars?.length) return null;
    const visibleScheduled = new Set<string>();
    const futureScheduled = new Map<string, { from: number; to: number; script: string }>();
    const pastPendingScheduled = new Map<string, { from: number; to: number; script: string }>();

    for (const b of data.bars) {
      if (b.kind !== 'scheduled') continue;
      const idKey = b.scheduleId != null ? `s:${b.scheduleId}` : barUniqueKey(b);
      if (b.to > w0 && b.from < w1) {
        visibleScheduled.add(idKey);
      } else if (b.from >= w1) {
        const prev = futureScheduled.get(idKey);
        if (!prev || b.from < prev.from) {
          futureScheduled.set(idKey, { from: b.from, to: b.to, script: b.script });
        }
      } else if (b.to <= w0) {
        const prev = pastPendingScheduled.get(idKey);
        if (!prev || b.from < prev.from) {
          pastPendingScheduled.set(idKey, { from: b.from, to: b.to, script: b.script });
        }
      }
    }

    for (const visKey of visibleScheduled) {
      futureScheduled.delete(visKey);
      pastPendingScheduled.delete(visKey);
    }

    if (visibleScheduled.size > 0) return null;

    if (futureScheduled.size > 0) {
      let nextFromMs = Infinity;
      let maxToMs = -Infinity;
      let nextScript = '';
      for (const item of futureScheduled.values()) {
        if (item.from < nextFromMs) {
          nextFromMs = item.from;
          nextScript = item.script;
        }
        if (item.to > maxToMs) {
          maxToMs = item.to;
        }
      }
      const curScaleLabel = SCALES.find((s) => s.h === hours)?.label || `${hours}ч`;
      // Подбираем масштаб из SCALES (вплоть до 7д), который вместит все будущие слоты или хотя бы ближайший от текущего якоря
      const fitAllScale = SCALES.find(
        (s) => s.h > hours && defaultStartMs + s.h * 3_600_000 >= maxToMs
      );
      const fitFirstScale = SCALES.find(
        (s) => s.h > hours && defaultStartMs + s.h * 3_600_000 > nextFromMs + 15 * 60_000
      );
      const suggestedScale = fitAllScale || fitFirstScale || null;

      return {
        direction: 'future' as const,
        count: futureScheduled.size,
        targetMs: nextFromMs,
        nextScript,
        curScaleLabel,
        suggestedScale,
      };
    }

    if (pastPendingScheduled.size > 0) {
      let earliestMs = Infinity;
      let nextScript = '';
      for (const item of pastPendingScheduled.values()) {
        if (item.from < earliestMs) {
          earliestMs = item.from;
          nextScript = item.script;
        }
      }
      const curScaleLabel = SCALES.find((s) => s.h === hours)?.label || `${hours}ч`;
      return {
        direction: 'earlier' as const,
        count: pastPendingScheduled.size,
        targetMs: earliestMs,
        nextScript,
        curScaleLabel,
        suggestedScale: null,
      };
    }

    return null;
  }, [data?.bars, w0, w1, hours, defaultStartMs]);

  const beginTrackDrag = (clientX: number, mode: 'pan' | 'pick') => {
    const rect = measureTrackRect() || { left: 0, width: 600 };
    setHoveredBar(null);
    panStartRef.current = {
      clientX,
      startW0: w0,
      rectLeft: rect.left,
      rectWidth: rect.width,
      moved: false,
    };
    if (mode === 'pan') {
      setPanning(true);
    } else {
      setPickingTime(true);
      pickTimeFromClientX(clientX, rect, lastPickedMsRef.current === null);
    }
  };

  const durationSecVal = data?.durationSec || 0;
  const isPanned = pinnedStartMs !== null && Math.abs(pinnedStartMs - defaultStartMs) >= 60_000;
  const nowVisible = !!data && data.nowMs >= w0 && data.nowMs <= w1;
  const nowLeftPct = data ? pct(data.nowMs) : 0;

  const hoveredConflict = hoveredBar ? conflictsByBarKey.get(barUniqueKey(hoveredBar)) : null;

  return (
    <div ref={containerRef} className="relative space-y-2.5">
      {/* Шапка таймлайна: окно дат, индикатор конфликтов, навигация и масштаб */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            Таймлайн генераторов
          </span>
          <span className="rounded-md border border-slate-200/90 bg-slate-50 px-2 py-0.5 font-mono text-[11px] font-medium text-slate-700 dark:border-[#243047] dark:bg-[#151d2c] dark:text-slate-200 tabular-nums">
            {fmtShortDate(w0)} — {fmtShortDate(w1)}
          </span>
          {conflictCount > 0 && (
            <button
              type="button"
              onClick={handleJumpToConflict}
              title="Нажмите, чтобы перейти к конфликтному слоту и открыть детали"
              className="cursor-pointer transition-transform active:scale-98"
            >
              <Badge variant="danger" dot className="hover:brightness-95">
                Конфликтов: {conflictCount} →
              </Badge>
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {/* Сдвиг окна по времени */}
          <div className="inline-flex items-center rounded-lg border border-slate-200/95 bg-white dark:border-[#243047] dark:bg-[#151d2c] overflow-hidden">
            <button
              type="button"
              title="Назад на экран"
              onClick={() => shiftWindow(-1)}
              className="px-1.5 py-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-[#1e283d] dark:hover:text-white border-r border-slate-200/80 dark:border-[#243047] cursor-pointer"
            >
              <ChevronsLeft className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title="Назад на 25%"
              onClick={() => shiftWindow(-0.25)}
              className="px-1.5 py-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-[#1e283d] dark:hover:text-white border-r border-slate-200/80 dark:border-[#243047] cursor-pointer"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title={
                isPanned || !nowVisible
                  ? 'Вернуться к текущему времени'
                  : 'Окно привязано к текущему времени'
              }
              onClick={handleResetToNow}
              className={cn(
                'inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium border-r border-slate-200/80 dark:border-[#243047] transition-colors cursor-pointer',
                isPanned || !nowVisible
                  ? 'bg-indigo-50 text-indigo-700 font-semibold hover:bg-indigo-100 dark:bg-indigo-500/20 dark:text-indigo-200 dark:hover:bg-indigo-500/30'
                  : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-[#1e283d]'
              )}
            >
              <Crosshair className="h-3 w-3" />
              Сейчас
            </button>
            <button
              type="button"
              title="Вперёд на 25%"
              onClick={() => shiftWindow(0.25)}
              className="px-1.5 py-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-[#1e283d] dark:hover:text-white border-r border-slate-200/80 dark:border-[#243047] cursor-pointer"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title="Вперёд на экран"
              onClick={() => shiftWindow(1)}
              className="px-1.5 py-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-[#1e283d] dark:hover:text-white cursor-pointer"
            >
              <ChevronsRight className="h-3.5 w-3.5" />
            </button>
          </div>

          {!nowVisible && !panning && (
            <Button variant="outline" size="xs" onClick={handleResetToNow} title="Вернуть шкалу к текущему моменту">
              <Crosshair className="h-3 w-3 text-rose-500" />
              К текущему времени
            </Button>
          )}

          {/* Горизонт масштаба */}
          <SegmentedControl
            size="xs"
            value={String(hours)}
            onChange={(next) => setHours(Number(next))}
            options={SCALE_OPTIONS}
          />

          {interactive && (
            <Button variant="outline" size="xs" onClick={handleFindNextFree}>
              <Search className="h-3 w-3" />
              Ближайшее окно
            </Button>
          )}
        </div>
      </div>

      {/* Подсказка пустого горизонта, если все запланированные запуски находятся за пределами текущего окна */}
      {horizonInsight && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200/90 bg-amber-50/75 dark:border-amber-500/30 dark:bg-amber-500/10 px-3 py-2 text-xs text-amber-950 dark:text-amber-100 tabular-nums">
          <div className="flex items-center gap-2 min-w-0">
            <CalendarClock className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
            <span>
              {horizonInsight.direction === 'future' ? (
                <>
                  В выбранном окне <strong>{horizonInsight.curScaleLabel}</strong> слотов нет, но далее запланировано{' '}
                  <strong>{horizonInsight.count}</strong> (ближайший: <strong>{fmtShortDate(horizonInsight.targetMs)}</strong>
                  {horizonInsight.nextScript ? ` · ${horizonInsight.nextScript}` : ''}).
                </>
              ) : (
                <>
                  В текущем окне <strong>{horizonInsight.curScaleLabel}</strong> слотов нет — запланированные записи (
                  <strong>{horizonInsight.count}</strong>) находятся раньше по шкале (с{' '}
                  <strong>{fmtShortDate(horizonInsight.targetMs)}</strong>).
                </>
              )}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            {horizonInsight.suggestedScale && (
              <Button
                variant="outline"
                size="xs"
                onClick={() => {
                  setHoveredBar(null);
                  setHours(horizonInsight.suggestedScale!.h);
                  setPinnedStartMs(null);
                }}
                className="border-amber-300 bg-white text-amber-900 hover:bg-amber-100/70 dark:border-amber-400/40 dark:bg-[#151d2c] dark:text-amber-100 dark:hover:bg-amber-500/20"
              >
                Показать {horizonInsight.suggestedScale.label}
              </Button>
            )}
            <Button
              variant="outline"
              size="xs"
              onClick={() => {
                setHoveredBar(null);
                setPinnedStartMs(
                  Math.max(defaultStartMs, Math.round(horizonInsight.targetMs - spanMs * 0.12))
                );
              }}
              className="border-amber-300 bg-white text-amber-900 hover:bg-amber-100/70 dark:border-amber-400/40 dark:bg-[#151d2c] dark:text-amber-100 dark:hover:bg-amber-500/20"
            >
              Перейти к слоту →
            </Button>
          </div>
        </div>
      )}

      {/* Инженерное полотно Ганта */}
      <div
        ref={canvasBoxRef}
        className="rounded-xl border border-slate-200/95 bg-white dark:border-[#232e44] dark:bg-[#0d121d] select-none overflow-hidden"
      >
        {!data ? (
          <div className="px-4 py-6 text-center text-xs text-slate-400 dark:text-slate-500">
            {isError ? 'Не удалось загрузить занятость генераторов.' : 'Загрузка шкалы занятости…'}
          </div>
        ) : (
          <div ref={trackAreaRef} className="relative max-h-[520px] overflow-y-auto text-xs">
            {/* Верхняя липкая шкала времени */}
            <div
              onPointerDown={(e) => {
                if (e.button !== 0 && e.pointerType === 'mouse') return;
                beginTrackDrag(e.clientX, 'pan');
              }}
              className={cn(
                'sticky top-0 z-20 flex h-7 items-stretch bg-slate-50/95 dark:bg-[#131a29]/95 border-b border-slate-200/90 dark:border-[#232e44]',
                panning ? 'cursor-grabbing' : 'cursor-grab'
              )}
            >
              <div className="w-40 sm:w-48 shrink-0 px-2.5 flex items-center text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 border-r border-slate-200/90 dark:border-[#232e44]">
                Генератор
              </div>
              <div className="relative flex-1 min-w-0 overflow-hidden">
                {ticks.map((t, idx) => (
                  <div
                    key={`axis-tick-${idx}`}
                    style={{ left: `${pct(t.ms)}%` }}
                    className="absolute inset-y-0 flex items-center -translate-x-1/2 text-[11px] font-mono font-medium text-slate-500 dark:text-slate-400 whitespace-nowrap tabular-nums pointer-events-none"
                  >
                    {t.label}
                  </div>
                ))}
                {nowVisible && (
                  <div
                    style={{ left: `${nowLeftPct}%` }}
                    className="absolute top-1 -translate-x-1/2 rounded-xs bg-rose-600 px-1.5 py-px text-[9px] font-semibold uppercase tracking-wide text-white pointer-events-none"
                  >
                    Сейчас
                  </div>
                )}
              </div>
            </div>

            {/* Дорожки генераторов со сквозной сеткой (изолированы в React.memo от ререндеров тултипа и выбора времени) */}
            <div
              onPointerDown={(e) => {
                if (e.button !== 0 && e.pointerType === 'mouse') return;
                if (!interactive || e.shiftKey) {
                  beginTrackDrag(e.clientX, 'pan');
                } else {
                  beginTrackDrag(e.clientX, 'pick');
                }
              }}
              className={cn(
                'relative touch-none',
                interactive ? 'cursor-crosshair' : panning ? 'cursor-grabbing' : 'cursor-grab'
              )}
            >
              <TimelineTracks
                generators={data.generators}
                visiblePoolRows={visiblePoolRows}
                barsByGenerator={barsByGenerator}
                conflictsByBarKey={conflictsByBarKey}
                ticks={ticks}
                w0={w0}
                spanMs={spanMs}
                nowVisible={nowVisible}
                nowLeftPct={nowLeftPct}
                panning={panning}
                pickingTime={pickingTime}
                shownKey={shownKey}
                onBarEnter={handleBarEnter}
                onBarMove={handleBarMove}
                onBarLeave={handleBarLeave}
                onBarClick={handleBarClick}
              />

              {/* Оверлей выбранного интервала в интерактивном режиме */}
              {interactive && selectionState && selectionState.r > 0 && selectionState.l < 100 && (
                <div className="pointer-events-none absolute inset-y-0 left-40 sm:left-48 right-0 z-[15] overflow-hidden">
                  <div
                    style={{
                      left: `${Math.max(0, selectionState.l)}%`,
                      width: `${Math.min(100, selectionState.r) - Math.max(0, selectionState.l)}%`,
                    }}
                    className={cn(
                      'absolute inset-y-0 border-x-2',
                      selectionState.ok
                        ? 'border-emerald-500 bg-emerald-500/15'
                        : 'border-rose-500 bg-rose-500/15'
                    )}
                  />
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Всплывающий тултип (позиционируется через GPU transform без reflow) */}
      {hoveredBar && !panning && !pickingTime && (
        <div
          ref={tooltipRef}
          style={{
            left: 0,
            top: 0,
            transform: `translate3d(${hoverCoordsRef.current.left}px, ${hoverCoordsRef.current.top}px, 0)`,
          }}
          className="pointer-events-none absolute top-0 left-0 !mt-0 z-40 w-72 rounded-lg border border-slate-700/90 bg-slate-900/95 dark:border-[#2d3a54] dark:bg-[#0b0f18]/95 px-3 py-2 text-[11px] text-slate-100 shadow-md space-y-1 will-change-transform"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-white truncate">{hoveredBar.script}</span>
            <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-medium shrink-0">
              {barVisualStyle(hoveredBar, Boolean(hoveredConflict)).badgeLabel}
            </span>
          </div>
          {hoveredConflict && (
            <div className="flex items-center gap-1 text-amber-300 font-medium">
              <AlertTriangle className="h-3 w-3 shrink-0" />
              <span>{hoveredConflict}</span>
            </div>
          )}
          {hoveredBar.profile && <div className="text-indigo-200 truncate">Профиль: {hoveredBar.profile}</div>}
          <div className="font-mono text-slate-300 tabular-nums">
            {fmtShortDate(hoveredBar.from)} — {fmtShortDate(hoveredBar.to)} (~
            {Math.max(1, Math.round((hoveredBar.to - hoveredBar.from) / 60_000))} мин)
          </div>
          {hoveredBar.genNames && <div className="text-slate-300 truncate">Генераторы: {hoveredBar.genNames}</div>}
          {hoveredBar.by && <div className="text-slate-400">Автор: {hoveredBar.by}</div>}
        </div>
      )}

      {/* Интерактивный статус проверки окна */}
      {interactive && data && (
        <div className="text-xs tabular-nums">
          {selectionState ? (
            selectionState.ok ? (
              <span className="text-emerald-700 dark:text-emerald-400 font-medium">
                ✓ {fmtShortDate(selectionState.startMs)} — {fmtClockTime(selectionState.runEnd)} (~
                {Math.round(durationSecVal / 60)} мин): доступно {selectionState.avail} из {selectionState.online} ген.
                (требуется {selectionState.need}
                {selectionState.pool > 0 ? `, в пуле забронировано: ${selectionState.pool}` : ''}).
                {(selectionState.r < 0 || selectionState.l > 100) && ' [вне текущего экрана]'}
              </span>
            ) : (
              <span className="text-rose-600 dark:text-rose-400 font-medium">
                ✗ {fmtShortDate(selectionState.startMs)} — {fmtClockTime(selectionState.runEnd)} (~
                {Math.round(durationSecVal / 60)} мин):{' '}
                {selectionState.bad.length > 0
                  ? `недоступны: ${selectionState.bad
                      .map((gid) => data.generators.find((g) => g.id === gid)?.name || `#${gid}`)
                      .join(', ')}`
                  : `свободно ${selectionState.avail}, требуется ${selectionState.need}${
                      selectionState.pool > 0 ? ` (в пуле: ${selectionState.pool})` : ''
                    }`}
                . Выберите другое окно или нажмите «Ближайшее окно».
              </span>
            )
          ) : queuePosition === 'front' ? (
            <span className="text-indigo-700 dark:text-indigo-300 font-medium">
              Встанет первым в очередь после текущего запуска (~{Math.round(durationSecVal / 60)} мин).
            </span>
          ) : queuePosition === 'back' ? (
            <span className="text-indigo-700 dark:text-indigo-300 font-medium">
              Встанет в конец очереди после всех ожидающих (~{Math.round(durationSecVal / 60)} мин).
            </span>
          ) : (
            <span className="text-slate-500 dark:text-slate-400">
              Кликните по шкале для выбора старта (~{Math.round(durationSecVal / 60)} мин) или оставьте автоподбор.
            </span>
          )}
          {extraWarn && <div className="text-amber-700 dark:text-amber-400 mt-0.5">{extraWarn}</div>}
        </div>
      )}

      {/* Компактная легенда + подсказка навигации */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1.5">
            <i className="inline-block w-3 h-2 rounded-[2px] bg-indigo-600 dark:bg-indigo-500" />
            выполняется
          </span>
          <span className="inline-flex items-center gap-1.5">
            <i className="inline-block w-3 h-2 rounded-[2px] bg-amber-600 dark:bg-amber-500" />
            в очереди
          </span>
          <span className="inline-flex items-center gap-1.5">
            <i className="inline-block w-3 h-2 rounded-[2px] bg-emerald-600/85" />
            завершён
          </span>
          <span className="inline-flex items-center gap-1.5">
            <i className="inline-block w-3 h-2 rounded-[2px] bg-rose-600 ring-1 ring-amber-300" />
            конфликт / ошибка
          </span>
          {interactive && (
            <span className="inline-flex items-center gap-1.5">
              <i className="inline-block w-3 h-2 rounded-[2px] border border-emerald-500 bg-emerald-500/20" />
              выбранное окно
            </span>
          )}
          <span className="inline-flex items-center gap-1.5">
            <i className="inline-block w-px h-2.5 bg-rose-500" />
            сейчас
          </span>
        </div>
        <span className="hidden lg:inline text-[11px] text-slate-400 dark:text-slate-500">
          {interactive
            ? 'Клик — выбор времени · Shift+перетаскивание — панорама'
            : 'Перетаскивание или Shift+колесо — панорама · Ctrl+колесо — масштаб'}
        </span>
      </div>

      {/* Инспектор выбранного блока */}
      {selectedBar && (
        <div className="rounded-xl border border-slate-200/95 bg-slate-50/70 dark:border-[#232e44] dark:bg-[#111723] px-3.5 py-2.5 text-xs">
          <div className="flex items-center justify-between gap-2 mb-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={barVisualStyle(selectedBar, Boolean(selectedConflict)).badgeVariant} dot>
                {barVisualStyle(selectedBar, Boolean(selectedConflict)).badgeLabel}
              </Badge>
              <strong className="text-slate-900 dark:text-slate-100">{selectedBar.script}</strong>
              {selectedConflict && (
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-rose-600 dark:text-rose-400">
                  <AlertTriangle className="h-3.5 w-3.5" />
                  {selectedConflict}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setShownKey(null)}
              title="Закрыть инспектор (Esc)"
              className="rounded-md p-1 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 dark:hover:bg-[#1e283d] dark:hover:text-slate-200 cursor-pointer"
              aria-label="Закрыть инспектор"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <dl className="grid grid-cols-[130px_1fr] gap-x-3 gap-y-1">
            <dt className="text-slate-500 dark:text-slate-400">Профиль</dt>
            <dd className="text-slate-800 dark:text-slate-200 font-medium">{selectedBar.profile || 'Базовая нагрузка'}</dd>

            <dt className="text-slate-500 dark:text-slate-400">Интервал</dt>
            <dd className="text-slate-800 dark:text-slate-200 font-mono tabular-nums">
              {fmtShortDate(selectedBar.from)} — {fmtShortDate(selectedBar.to)} (~
              {Math.max(1, Math.round((selectedBar.to - selectedBar.from) / 60_000))} мин)
            </dd>

            {!!selectedBar.genCount && (
              <>
                <dt className="text-slate-500 dark:text-slate-400">Генераторы</dt>
                <dd className="text-slate-800 dark:text-slate-200 tabular-nums">
                  {selectedBar.genCount}
                  {selectedBar.genNames ? `: ${selectedBar.genNames}` : ' (из свободного пула)'}
                </dd>
              </>
            )}

            {selectedBar.intensity && (
              <>
                <dt className="text-slate-500 dark:text-slate-400">Интенсивность</dt>
                <dd className="text-slate-800 dark:text-slate-200 font-mono tabular-nums">{selectedBar.intensity}</dd>
              </>
            )}

            {selectedBar.env && (
              <>
                <dt className="text-slate-500 dark:text-slate-400">Переменные</dt>
                <dd className="text-slate-800 dark:text-slate-200 font-mono whitespace-pre-wrap">{selectedBar.env}</dd>
              </>
            )}

            {selectedBar.by && (
              <>
                <dt className="text-slate-500 dark:text-slate-400">Назначил</dt>
                <dd className="text-slate-800 dark:text-slate-200">{selectedBar.by}</dd>
              </>
            )}

            {(selectedBar.runId || selectedBar.scheduleId) && (
              <>
                <dt className="text-slate-500 dark:text-slate-400">Действие</dt>
                <dd>
                  {selectedBar.runId ? (
                    <Link
                      to={`/runs/${selectedBar.runId}`}
                      className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium"
                    >
                      Открыть прогон #{selectedBar.runId} →
                    </Link>
                  ) : selectedBar.scheduleId ? (
                    onJumpToScheduleRow ? (
                      <button
                        type="button"
                        onClick={() => onJumpToScheduleRow(selectedBar.scheduleId!)}
                        className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium cursor-pointer"
                      >
                        К записи #{selectedBar.scheduleId} в таблице ↓
                      </button>
                    ) : (
                      <Link to="/schedule" className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium">
                        Запись расписания #{selectedBar.scheduleId}
                      </Link>
                    )
                  ) : null}
                </dd>
              </>
            )}
          </dl>
        </div>
      )}
    </div>
  );
});
