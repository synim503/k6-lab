import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  BarChart3,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Crosshair,
  Search,
  X,
} from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { Badge, Button } from '@/components/ui/primitives';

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

interface ScheduleTimelineProps {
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

const STEP_MS = 5 * 60_000;
const LEAD_MS = 60_000;
const RANGE_BUCKET_MS = 6 * 3_600_000;
const MAX_HISTORY_CACHE_BARS = 1500;
const SCALES = [
  { h: 1, label: '1 ч' },
  { h: 3, label: '3 ч' },
  { h: 6, label: '6 ч' },
  { h: 12, label: '12 ч' },
  { h: 24, label: '24 ч' },
  { h: 72, label: '3 дня' },
  { h: 168, label: '7 дней' },
];

function pad(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

function hm(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function dm(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${hm(ms)}`;
}

export function toLocalDatetimeValue(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${hm(ms)}`;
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
  // При равном t сначала освобождаем (-1), затем занимаем (+1), т.к. интервалы полуоткрытые [s, e)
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

/**
 * Сплошная заливка с мягким вертикальным градиентом без узкой диагональной штриховки:
 * диагональный repeating-linear-gradient давал муар и мерцание при субпиксельном сдвиге шкалы.
 */
function barVisualStyle(b: TimelineBar): { bg: string; borderCls: string; badgeLabel: string } {
  if (b.kind === 'scheduled') {
    return {
      bg: 'linear-gradient(180deg, #ea580c 0%, #c2410c 100%)',
      borderCls: 'ring-1 ring-inset ring-orange-300/35',
      badgeLabel: 'Запланирован',
    };
  }
  if (b.historical) {
    if (b.status === 'FAILED') {
      return {
        bg: 'linear-gradient(180deg, #ef4444 0%, #dc2626 100%)',
        borderCls: 'ring-1 ring-inset ring-rose-300/30',
        badgeLabel: 'Завершён с ошибкой',
      };
    }
    if (b.status === 'STOPPED' || b.status === 'CANCELLED' || b.status === 'ABORTED') {
      return {
        bg: 'linear-gradient(180deg, #64748b 0%, #475569 100%)',
        borderCls: 'ring-1 ring-inset ring-slate-300/25',
        badgeLabel: 'Остановлен',
      };
    }
    return {
      bg: 'linear-gradient(180deg, #10b981 0%, #059669 100%)',
      borderCls: 'ring-1 ring-inset ring-emerald-300/30',
      badgeLabel: 'Завершён',
    };
  }
  return {
    bg: 'linear-gradient(180deg, #6366f1 0%, #4f46e5 100%)',
    borderCls: 'ring-1 ring-inset ring-indigo-300/40',
    badgeLabel: 'Идёт сейчас',
  };
}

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
  const [hours, setHours] = useState(defaultHours);
  /**
   * null = режим слежения за «сейчас»;
   * число = зафиксированный пользователем старт видимого окна (чтобы фоновый опрос не дёргал шкалу при сдвиге).
   */
  const [pinnedStartMs, setPinnedStartMs] = useState<number | null>(null);
  const [shownKey, setShownKey] = useState<string | null>(null);
  const [hoveredBar, setHoveredBar] = useState<TimelineBar | null>(null);
  const [pickingTime, setPickingTime] = useState(false);
  const [panning, setPanning] = useState(false);
  const [extraWarn, setExtraWarn] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const canvasBoxRef = useRef<HTMLDivElement>(null);
  const trackAreaRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const hoverCoordsRef = useRef<{ left: number; top: number }>({ left: 12, top: 8 });

  const updateTooltipCoords = useCallback((clientX: number, clientY: number) => {
    const box = containerRef.current?.getBoundingClientRect();
    if (!box) return;
    const x = clientX - box.left;
    const y = clientY - box.top;
    const maxLeft = Math.max(12, (box.width || 600) - 290);
    const left = Math.min(Math.max(12, x + 12), maxLeft);
    const top = Math.max(8, y - 84);
    hoverCoordsRef.current = { left, top };
    if (tooltipRef.current) {
      tooltipRef.current.style.left = `${left}px`;
      tooltipRef.current.style.top = `${top}px`;
    }
  }, []);

  useLayoutEffect(() => {
    if (hoveredBar && tooltipRef.current) {
      tooltipRef.current.style.left = `${hoverCoordsRef.current.left}px`;
      tooltipRef.current.style.top = `${hoverCoordsRef.current.top}px`;
    }
  }, [hoveredBar]);

  // Замораживаем базовые данные на время перетаскивания, чтобы 5-секундный фоновый пуллинг не вызывал рывков
  const frozenBaseRef = useRef<TimelineData | null | undefined>(null);
  // Ограниченный кэш исторических полос в чистом состоянии (очищается при смене endpointUrl)
  const [historyBarsMap, setHistoryBarsMap] = useState<Map<string, TimelineBar>>(() => new Map());

  useEffect(() => {
    frozenBaseRef.current = null;
    setHistoryBarsMap((prev) => (prev.size === 0 ? prev : new Map()));
  }, [endpointUrl]);

  const { data: fetchedData, isError } = useQuery<TimelineData>({
    queryKey: ['schedule-timeline', endpointUrl],
    queryFn: () => apiFetch(endpointUrl!),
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

  // Отложенный (debounced) расчёт диапазона подгрузки истории — не спамит запросами во время перетаскивания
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
    queryFn: () => apiFetch(`/api/v1/schedule/timeline?from=${debouncedBounds.from}&to=${debouncedBounds.to}`),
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

  const ticks = useMemo(() => {
    const stepMs =
      hours <= 1
        ? 600_000
        : hours <= 3
          ? 1_800_000
          : hours <= 6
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
    const out: number[] = [];
    for (; t < w1; t += stepMs) out.push(t);
    return out;
  }, [w0, w1, hours]);

  const pct = useCallback((ms: number) => ((ms - w0) / spanMs) * 100, [w0, spanMs]);

  // Предварительная группировка полос по генераторам один раз при обновлении данных (вместо .filter на каждый кадр сдвига)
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

      // События изменения доступности кластера в окне [startMs, busyEndMs)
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

  const selectionState = useMemo(() => {
    if (!interactive || !data || chosenMs === null) return null;
    const f = freeAt(chosenMs);
    const l = pct(chosenMs);
    const r = pct(f.runEnd);
    return { ...f, startMs: chosenMs, l, r };
  }, [interactive, data, chosenMs, freeAt, pct]);

  const measureTrackRect = useCallback(() => {
    if (!trackAreaRef.current) return null;
    const full = trackAreaRef.current.getBoundingClientRect();
    const labelCol = window.innerWidth >= 640 ? 192 : 160;
    return { left: full.left + labelCol, width: Math.max(1, full.width - labelCol) };
  }, []);

  // Актуальные параметры в ref, чтобы обработчики pointermove/wheel никогда не пересоздавались на каждом пикселе сдвига
  const stateRef = useRef({
    w0,
    spanMs,
    hours,
    defaultStartMs,
    interactive,
    onSelectLocalAt,
  });
  stateRef.current = { w0, spanMs, hours, defaultStartMs, interactive, onSelectLocalAt };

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
    };
  }, []);

  const pickTimeFromClientX = useCallback((clientX: number, cachedRect?: { left: number; width: number } | null) => {
    const { w0: curW0, spanMs: curSpan, interactive: isInter, onSelectLocalAt: cb } = stateRef.current;
    if (!isInter || !cb) return;
    const rect = cachedRect || measureTrackRect();
    if (!rect || rect.width <= 0) return;
    const frac = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    const rawMs = Math.round((curW0 + frac * curSpan) / STEP_MS) * STEP_MS;
    const clamped = Math.max(rawMs, ceil5(Date.now() + LEAD_MS));
    setExtraWarn(null);
    cb(toLocalDatetimeValue(clamped));
  }, [measureTrackRect]);

  // Плавное перетаскивание шкалы через rAF без переподписки listener'ов на каждом кадре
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
        pickTimeFromClientX(e.clientX, {
          left: panStartRef.current.rectLeft,
          width: panStartRef.current.rectWidth,
        });
      }
    };

    const onUp = () => {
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

  // Нативный non-passive обработчик колеса/тачпада с rAF-коалесингом (исключает предупреждения passive event и рывки)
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

  const shiftWindow = (fraction: number) => {
    setHoveredBar(null);
    const step = Math.round(spanMs * fraction);
    setPinnedStartMs((prev) => (prev !== null ? prev : defaultStartMs) + step);
  };

  const handleResetToNow = () => {
    setHoveredBar(null);
    setPinnedStartMs(null);
  };

  const handleFindNextFree = () => {
    if (!data || !onSelectLocalAt) return;
    let t = ceil5(Date.now() + LEAD_MS);
    const limit = t + 7 * 86_400_000;
    for (; t < limit; t += STEP_MS) {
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
    setExtraWarn(`В ближайшие 7 дней не нашлось окна, когда свободно ${needN} генераторов.`);
  };

  const selectedBar = useMemo(() => {
    if (!shownKey || !data?.bars) return null;
    return data.bars.find((b) => (b.runId ? `r${b.runId}` : `s${b.scheduleId}`) === shownKey) || null;
  }, [shownKey, data?.bars]);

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
      pickTimeFromClientX(clientX, rect);
    }
  };

  const renderBar = (b: TimelineBar, customText?: string) => {
    const l = Math.max(0, pct(b.from));
    const r = Math.min(100, pct(b.to));
    if (r <= 0 || l >= 100 || r <= l) return null;
    const widthPct = Math.max(0.45, r - l);
    const key = b.runId ? `r${b.runId}` : `s${b.scheduleId}`;
    const isSel = shownKey === key;
    const vis = barVisualStyle(b);

    return (
      <div
        key={barUniqueKey(b)}
        onPointerDown={(e) => {
          // Если зажат Shift — позволяем тянуть шкалу даже поверх полосы
          if (e.shiftKey) return;
          e.stopPropagation();
        }}
        onMouseEnter={(e) => {
          if (panning || pickingTime) return;
          updateTooltipCoords(e.clientX, e.clientY);
          setHoveredBar((prev) => (prev === b ? prev : b));
        }}
        onMouseMove={(e) => {
          if (panning || pickingTime) return;
          updateTooltipCoords(e.clientX, e.clientY);
        }}
        onMouseLeave={() => {
          setHoveredBar((prev) => (prev === b ? null : prev));
        }}
        onClick={(e) => {
          if (panStartRef.current?.moved) return;
          e.stopPropagation();
          const next = shownKey === key ? null : key;
          setShownKey(next);
          if (next && b.scheduleId && onJumpToScheduleRow && !interactive) {
            onJumpToScheduleRow(b.scheduleId);
          }
        }}
        style={{
          left: `${l}%`,
          width: `${Math.min(100 - l, widthPct)}%`,
          background: vis.bg,
        }}
        className={`absolute top-[3px] bottom-[3px] z-10 rounded px-1.5 text-[11px] leading-[22px] font-medium text-white truncate select-none ${
          vis.borderCls
        } ${panning || pickingTime ? 'pointer-events-none' : 'cursor-pointer hover:brightness-110'} ${
          b.historical ? 'opacity-85' : 'shadow-2xs'
        } ${isSel ? 'ring-2 ring-slate-900 dark:ring-white z-20 opacity-100' : ''}`}
      >
        {customText || b.label}
      </div>
    );
  };

  const durationSecVal = data?.durationSec || 0;
  const isPanned = pinnedStartMs !== null && Math.abs(pinnedStartMs - defaultStartMs) >= 60_000;
  const nowVisible = !!data && data.nowMs >= w0 && data.nowMs <= w1;
  const nowLeftPct = data ? pct(data.nowMs) : 0;

  return (
    <div ref={containerRef} className="relative space-y-2">
      {/* Шапка таймлайна с навигацией по времени и масштабом */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
            <BarChart3 className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
            <span>Занятость генераторов</span>
          </div>
          <span className="rounded-md bg-slate-100 dark:bg-[#1f2940] px-2 py-0.5 font-mono text-[11px] font-medium text-slate-700 dark:text-slate-200 tabular-nums">
            {dm(w0)} — {dm(w1)}
          </span>
          <span className="hidden xl:inline text-[11px] text-slate-400 dark:text-slate-500">
            {interactive ? 'клик — старт · Shift+тянуть — прокрутка' : 'тяните мышью или Shift+колесо для прокрутки'}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {/* Кнопки прокрутки по времени */}
          <div className="inline-flex items-center rounded-lg border border-slate-300 dark:border-[#344262] bg-white dark:bg-[#182032] overflow-hidden">
            <button
              type="button"
              title="Назад на целый экран"
              onClick={() => shiftWindow(-1)}
              className="px-1.5 py-1 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-[#232f48] border-r border-slate-200 dark:border-[#2d3a56] cursor-pointer"
            >
              <ChevronsLeft className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title="Назад на четверть окна"
              onClick={() => shiftWindow(-0.25)}
              className="px-1.5 py-1 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-[#232f48] border-r border-slate-200 dark:border-[#2d3a56] cursor-pointer"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={handleResetToNow}
              className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium border-r border-slate-200 dark:border-[#2d3a56] transition-colors cursor-pointer ${
                isPanned
                  ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-200 font-semibold hover:bg-indigo-100 dark:hover:bg-indigo-500/30'
                  : 'text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-[#232f48]'
              }`}
            >
              <Crosshair className="h-3 w-3" />
              Сейчас
            </button>
            <button
              type="button"
              title="Вперёд на четверть окна"
              onClick={() => shiftWindow(0.25)}
              className="px-1.5 py-1 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-[#232f48] border-r border-slate-200 dark:border-[#2d3a56] cursor-pointer"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title="Вперёд на целый экран"
              onClick={() => shiftWindow(1)}
              className="px-1.5 py-1 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-[#232f48] cursor-pointer"
            >
              <ChevronsRight className="h-3.5 w-3.5" />
            </button>
          </div>

          {/* Переключатель масштаба */}
          <div className="inline-flex rounded-lg border border-slate-300 dark:border-[#344262] bg-white dark:bg-[#182032] overflow-hidden">
            {SCALES.map((s) => (
              <button
                key={s.h}
                type="button"
                onClick={() => setHours(s.h)}
                className={`px-2 py-1 text-xs font-medium transition-colors border-r last:border-r-0 border-slate-200 dark:border-[#2d3a56] cursor-pointer ${
                  hours === s.h
                    ? 'bg-slate-800 text-white dark:bg-indigo-500 dark:text-white'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-[#232f48]'
                }`}
              >
                {s.label}
              </button>
            ))}
          </div>

          {interactive && (
            <Button variant="outline" size="xs" onClick={handleFindNextFree} className="border-indigo-300 text-indigo-700 dark:text-indigo-300">
              <Search className="h-3 w-3" />
              Ближайшее свободное
            </Button>
          )}
        </div>
      </div>

      {/* Полотно таймлайна */}
      <div
        ref={canvasBoxRef}
        className="rounded-xl border border-slate-200 dark:border-[#2b3752] bg-white dark:bg-[#111724] p-1 select-none overflow-hidden"
      >
        {!data ? (
          <div className="p-3 text-xs text-slate-400">
            {isError ? 'Не удалось загрузить занятость генераторов.' : 'Загрузка…'}
          </div>
        ) : (
          <div ref={trackAreaRef} className="relative max-h-[520px] overflow-y-auto text-xs">
            {/* Верхняя ось времени */}
            <div
              onPointerDown={(e) => {
                if (e.button !== 0 && e.pointerType === 'mouse') return;
                beginTrackDrag(e.clientX, 'pan');
              }}
              className={`sticky top-0 z-20 flex h-[28px] items-stretch bg-slate-50/95 dark:bg-[#182032]/95 border-b border-slate-200 dark:border-[#2b3752] ${
                panning ? 'cursor-grabbing' : 'cursor-grab'
              }`}
            >
              <div className="w-40 sm:w-48 shrink-0 px-2 pt-1.5 text-[11px] font-semibold text-slate-500 dark:text-slate-400 border-r border-slate-200/80 dark:border-[#2b3752]">
                Генератор
              </div>
              <div className="relative flex-1 min-w-0 overflow-hidden">
                {ticks.map((t, idx) => (
                  <div
                    key={`axis-tick-${idx}`}
                    style={{ left: `${pct(t)}%` }}
                    className="absolute top-1.5 -translate-x-1/2 text-[11px] font-medium text-slate-600 dark:text-slate-300 whitespace-nowrap tabular-nums pointer-events-none"
                  >
                    {hours >= 24 ? dm(t) : hm(t)}
                  </div>
                ))}
                {nowVisible && (
                  <div
                    style={{ left: `${nowLeftPct}%` }}
                    className="absolute top-0.5 -translate-x-1/2 rounded bg-rose-600 px-1 py-0 text-[9px] font-bold text-white shadow-2xs pointer-events-none"
                  >
                    сейчас
                  </div>
                )}
              </div>
            </div>

            {/* Область строк с единым общим слоем вертикальной сетки (в 10 раз меньше DOM-узлов при сдвиге) */}
            <div
              onPointerDown={(e) => {
                if (e.button !== 0 && e.pointerType === 'mouse') return;
                if (!interactive || e.shiftKey) {
                  beginTrackDrag(e.clientX, 'pan');
                } else {
                  beginTrackDrag(e.clientX, 'pick');
                }
              }}
              className={`relative ${
                interactive ? 'cursor-crosshair' : panning ? 'cursor-grabbing' : 'cursor-grab'
              } touch-none`}
            >
              {/* Единый сквозной слой сетки и маркера «сейчас» поверх дорожек */}
              {(poolRows.length > 0 || data.generators.length > 0) && (
                <div className="pointer-events-none absolute inset-y-0 left-40 sm:left-48 right-0 z-[5] overflow-hidden">
                  {ticks.map((t, idx) => (
                    <div
                      key={`grid-line-${idx}`}
                      style={{ left: `${pct(t)}%` }}
                      className="absolute inset-y-0 w-px bg-slate-200/80 dark:bg-[#243049]"
                    />
                  ))}
                  {nowVisible && (
                    <div
                      style={{ left: `${nowLeftPct}%` }}
                      className="absolute inset-y-0 w-[2px] bg-rose-600/85 z-20"
                    />
                  )}
                </div>
              )}

              {/* Запланированные «любые свободные» */}
              {poolRows.map((b) => (
                <div key={`pool-${b.scheduleId}`} className="flex h-[28px] items-stretch">
                  <div
                    className="w-40 sm:w-48 shrink-0 truncate px-2 pt-1.5 font-semibold text-amber-700 dark:text-amber-300 border-r border-slate-200/70 dark:border-[#2b3752] bg-amber-50/30 dark:bg-amber-500/10"
                    title="Запись расписания займёт любые свободные генераторы на момент старта"
                  >
                    любые свободные ×{b.count}
                  </div>
                  <div className="relative flex-1 min-w-0 bg-slate-50/90 dark:bg-[#131b2b] border-b border-slate-200/70 dark:border-[#232e46] overflow-hidden">
                    {renderBar(b, `${b.label} · ×${b.count}`)}
                  </div>
                </div>
              ))}

              {/* Строки конкретных генераторов */}
              {data.generators.length === 0 ? (
                <div className="p-3 text-xs text-slate-400">Серверов нет.</div>
              ) : (
                data.generators.map((g) => {
                  const rowBars = barsByGenerator.get(g.id) || [];
                  return (
                    <div key={g.id} className="flex h-[28px] items-stretch">
                      <div
                        className={`w-40 sm:w-48 shrink-0 truncate px-2 pt-1.5 font-medium text-slate-700 dark:text-slate-200 border-r border-slate-200/70 dark:border-[#2b3752] flex items-center gap-1.5 ${
                          g.online ? 'bg-white dark:bg-[#141c2c]' : 'opacity-60 bg-slate-100 dark:bg-[#0e1420]'
                        }`}
                        title={`${g.name}${g.online ? '' : ' (не в сети / обслуживание)'}`}
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                            g.online ? 'bg-emerald-500' : 'bg-slate-400'
                          }`}
                        />
                        <span className="truncate">{g.name}</span>
                      </div>
                      <div
                        className={`relative flex-1 min-w-0 border-b border-slate-200/70 dark:border-[#232e46] overflow-hidden ${
                          g.online
                            ? 'bg-slate-50/70 dark:bg-[#121928]'
                            : 'bg-slate-100/90 dark:bg-[#0c111b]'
                        }`}
                      >
                        {rowBars.map((b) => renderBar(b))}
                      </div>
                    </div>
                  );
                })
              )}

              {/* Оверлей выбранного интервала в режиме планирования */}
              {interactive && selectionState && selectionState.r > 0 && selectionState.l < 100 && (
                <div className="pointer-events-none absolute inset-y-0 left-40 sm:left-48 right-0 z-[15] overflow-hidden">
                  <div
                    style={{
                      left: `${Math.max(0, selectionState.l)}%`,
                      width: `${Math.min(100, selectionState.r) - Math.max(0, selectionState.l)}%`,
                    }}
                    className={`absolute inset-y-0 rounded border-2 ${
                      selectionState.ok
                        ? 'border-emerald-600 bg-emerald-500/20'
                        : 'border-rose-600 bg-rose-500/20'
                    }`}
                  />
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Всплывающий тултип при наведении на полосу (координаты двигаются через DOM ref без ререндера сетки) */}
      {hoveredBar && !panning && !pickingTime && (
        <div
          ref={tooltipRef}
          style={{
            left: hoverCoordsRef.current.left,
            top: hoverCoordsRef.current.top,
          }}
          className="pointer-events-none absolute z-40 w-72 rounded-xl bg-slate-900/95 px-3 py-2 text-[11px] text-slate-100 shadow-xl ring-1 ring-white/10 space-y-1"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-bold text-white truncate">{hoveredBar.script}</span>
            <span className="rounded bg-white/15 px-1.5 py-0.5 text-[10px] font-medium shrink-0">
              {barVisualStyle(hoveredBar).badgeLabel}
            </span>
          </div>
          {hoveredBar.profile && <div className="text-indigo-200 truncate">Профиль: {hoveredBar.profile}</div>}
          <div className="font-mono text-slate-300">
            {dm(hoveredBar.from)} — {dm(hoveredBar.to)} (~
            {Math.max(1, Math.round((hoveredBar.to - hoveredBar.from) / 60_000))} мин)
          </div>
          {hoveredBar.genNames && <div className="text-slate-300 truncate">Серверы: {hoveredBar.genNames}</div>}
          {hoveredBar.by && <div className="text-slate-400">Назначил: {hoveredBar.by}</div>}
        </div>
      )}

      {/* Подсказка проверки доступности генераторов */}
      {interactive && data && (
        <div className="text-xs">
          {selectionState ? (
            selectionState.ok ? (
              <span className="text-emerald-700 dark:text-emerald-400 font-medium">
                ✓ {dm(selectionState.startMs)} — {hm(selectionState.runEnd)} (~{Math.round(durationSecVal / 60)} мин):
                свободно {selectionState.avail} из {selectionState.online} генераторов в сети, нужно {selectionState.need}
                {selectionState.pool > 0 ? ` (уже запланировано на это время: ${selectionState.pool})` : ''}.
                {(selectionState.r < 0 || selectionState.l > 100) && ' (выбранное время вне текущего экрана)'}
              </span>
            ) : (
              <span className="text-rose-600 dark:text-rose-400 font-medium">
                ✗ {dm(selectionState.startMs)} — {hm(selectionState.runEnd)} (~{Math.round(durationSecVal / 60)} мин):{' '}
                {selectionState.bad.length > 0
                  ? `заняты или не в сети: ${selectionState.bad
                      .map((gid) => data.generators.find((g) => g.id === gid)?.name || `#${gid}`)
                      .join(', ')}`
                  : `свободно ${selectionState.avail}, нужно ${selectionState.need}${
                      selectionState.pool > 0 ? ` (запланировано другими запусками: ${selectionState.pool})` : ''
                    }`}
                . Запуск будет пропущен — выберите другое время или нажмите «Ближайшее свободное».
              </span>
            )
          ) : queuePosition === 'front' ? (
            <span className="text-indigo-700 dark:text-indigo-300 font-medium">
              Тест встанет в начало очереди сразу после текущего запуска (~{Math.round(durationSecVal / 60)} мин).
            </span>
          ) : queuePosition === 'back' ? (
            <span className="text-indigo-700 dark:text-indigo-300 font-medium">
              Тест встанет в конец очереди после всех ожидающих (~{Math.round(durationSecVal / 60)} мин).
            </span>
          ) : (
            <span className="text-slate-500 dark:text-slate-400">
              Время не выбрано — подберётся ближайшее свободное окно. Длительность: ~{Math.round(durationSecVal / 60)} мин.
            </span>
          )}
          {extraWarn && <div className="text-amber-700 dark:text-amber-400 mt-0.5">{extraWarn}</div>}
        </div>
      )}

      {/* Легенда */}
      <div className="flex flex-wrap items-center gap-3.5 text-[11px] text-slate-500 dark:text-slate-400">
        <span className="inline-flex items-center gap-1">
          <i className="inline-block w-3.5 h-2.5 rounded-[2px] bg-indigo-600" />
          идёт сейчас
        </span>
        <span className="inline-flex items-center gap-1">
          <i className="inline-block w-3.5 h-2.5 rounded-[2px] bg-orange-600" />
          запланирован
        </span>
        <span className="inline-flex items-center gap-1">
          <i className="inline-block w-3.5 h-2.5 rounded-[2px] bg-emerald-600 opacity-85" />
          завершён (история)
        </span>
        <span className="inline-flex items-center gap-1">
          <i className="inline-block w-3.5 h-2.5 rounded-[2px] border border-slate-300 dark:border-[#344262] bg-slate-200 dark:bg-[#0c111b]" />
          не в сети / обслуживание
        </span>
        {interactive && (
          <span className="inline-flex items-center gap-1">
            <i className="inline-block w-3.5 h-2.5 rounded-[2px] border-2 border-emerald-600 bg-emerald-500/25" />
            ваш запуск
          </span>
        )}
        <span className="inline-flex items-center gap-1">
          <i className="inline-block w-[3px] h-2.5 rounded-[1px] bg-rose-600" />
          сейчас
        </span>
      </div>

      {/* Карточка подробностей выбранной полосы */}
      {selectedBar && (
        <div className="rounded-xl border border-slate-200 dark:border-[#2c3854] bg-slate-50/80 dark:bg-[#151d2e] px-3.5 py-2.5 text-xs">
          <div className="flex items-center justify-between gap-2 mb-2">
            <div className="flex items-center gap-2">
              <Badge
                variant={
                  selectedBar.kind === 'scheduled'
                    ? 'warning'
                    : selectedBar.historical
                      ? selectedBar.status === 'FAILED'
                        ? 'danger'
                        : 'success'
                      : 'info'
                }
              >
                {barVisualStyle(selectedBar).badgeLabel}
              </Badge>
              <strong className="text-slate-900 dark:text-slate-100">{selectedBar.script}</strong>
            </div>
            <button
              type="button"
              onClick={() => setShownKey(null)}
              className="rounded p-1 text-slate-400 hover:bg-slate-200 dark:hover:bg-[#25314a] hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
              aria-label="Закрыть"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <dl className="grid grid-cols-[135px_1fr] gap-x-3 gap-y-1">
            <dt className="text-slate-500 dark:text-slate-400 font-medium">Профиль нагрузки</dt>
            <dd className="text-slate-800 dark:text-slate-200">{selectedBar.profile || 'нагрузка скрипта'}</dd>

            <dt className="text-slate-500 dark:text-slate-400 font-medium">Интервал</dt>
            <dd className="text-slate-800 dark:text-slate-200">
              {dm(selectedBar.from)} — {dm(selectedBar.to)} (~
              {Math.max(1, Math.round((selectedBar.to - selectedBar.from) / 60_000))} мин)
            </dd>

            {!!selectedBar.genCount && (
              <>
                <dt className="text-slate-500 dark:text-slate-400 font-medium">Генераторов</dt>
                <dd className="text-slate-800 dark:text-slate-200">
                  {selectedBar.genCount}
                  {selectedBar.genNames ? `: ${selectedBar.genNames}` : ' (любые свободные на момент старта)'}
                </dd>
              </>
            )}

            {selectedBar.intensity && (
              <>
                <dt className="text-slate-500 dark:text-slate-400 font-medium">Интенсивность</dt>
                <dd className="text-slate-800 dark:text-slate-200 font-mono">{selectedBar.intensity}</dd>
              </>
            )}

            {selectedBar.env && (
              <>
                <dt className="text-slate-500 dark:text-slate-400 font-medium">Переменные</dt>
                <dd className="text-slate-800 dark:text-slate-200 font-mono whitespace-pre-wrap">{selectedBar.env}</dd>
              </>
            )}

            {selectedBar.by && (
              <>
                <dt className="text-slate-500 dark:text-slate-400 font-medium">Назначил</dt>
                <dd className="text-slate-800 dark:text-slate-200">{selectedBar.by}</dd>
              </>
            )}

            {(selectedBar.runId || selectedBar.scheduleId) && (
              <>
                <dt className="text-slate-500 dark:text-slate-400 font-medium">Переход</dt>
                <dd>
                  {selectedBar.runId ? (
                    <Link to={`/runs/${selectedBar.runId}`} className="text-indigo-600 dark:text-indigo-400 hover:underline font-semibold">
                      Открыть отчёт запуска #{selectedBar.runId} →
                    </Link>
                  ) : selectedBar.scheduleId ? (
                    onJumpToScheduleRow ? (
                      <button
                        type="button"
                        onClick={() => onJumpToScheduleRow(selectedBar.scheduleId!)}
                        className="text-indigo-600 dark:text-indigo-400 hover:underline font-semibold cursor-pointer"
                      >
                        Перейти к строке #{selectedBar.scheduleId} в очереди ↓
                      </button>
                    ) : (
                      <Link to="/schedule" className="text-indigo-600 dark:text-indigo-400 hover:underline font-semibold">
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
