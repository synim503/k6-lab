import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  AlertOctagon,
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  Calendar,
  ChevronDown,
  ChevronsDown,
  ChevronsUp,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  SlidersHorizontal,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import { apiFetch } from '@/lib/api';
import {
  Badge,
  Button,
  Card,
  CardHeader,
  EmptyState,
  Input,
  KpiTile,
  PageHeader,
  SegmentedControl,
  type SegmentedOption,
  Spinner,
  StatusDot,
} from '@/components/ui/primitives';
import { useConfirm } from '@/components/ui/ConfirmContext';
import { PROM_SOURCES_QUERY_KEY, usePromSources } from '@/components/ui/PromSourceSelect';
import { useAuth } from '@/context/AuthContext';
import {
  cn,
  conclusionVariant,
  fmtClockTime,
  fmtClockTimeSec,
  fmtDurationSec,
  fmtShortDate,
  runStatusMeta,
} from '@/lib/utils';

interface DashboardScriptRef {
  id: number;
  name: string;
}

interface DashboardSummary {
  totalGenerators?: number;
  onlineGenerators?: number;
  busyGenerators?: number;
  problemsCount?: number;
  runsCount?: number;
  scriptsCount?: number;
  storagePath?: string | null;
  scriptsWithoutFiles?: DashboardScriptRef[];
}

interface DashboardRunItem {
  id: number;
  scriptId?: number | null;
  scriptName?: string | null;
  loadProfileName?: string | null;
  scheduleId?: number | null;
  status?: string;
  conclusion?: string | null;
  thresholdsFailed?: boolean;
  degraded?: boolean;
  baseline?: boolean;
  error?: string | null;
  stopReason?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  queuedAt?: string | null;
  progressPct?: number | null;
  initializing?: boolean;
  initElapsedSec?: number | null;
  currentStep?: number | null;
  totalSteps?: number | null;
  currentPhase?: string | null;
  elapsedSec?: number | null;
  totalSec?: number | null;
  generatorsCount?: number | null;
  generatorNames?: string[] | null;
  genNames?: string | null;
  maxCpu?: number | null;
  hotCount?: number | null;
  offlineCount?: number | null;
  live?: boolean;
  canStop?: boolean;
}

interface DashboardGeneratorItem {
  id: number;
  name: string;
  host?: string | null;
  status?: string;
  statusLabel?: string | null;
  busy?: boolean;
  maintenance?: boolean;
  cpu?: number | null;
  memPct?: number | null;
  cpuHot?: boolean;
  k6Version?: string | null;
  agentVersion?: string | null;
  agentDrift?: boolean;
  k6Drift?: boolean;
  hasDrift?: boolean;
  clockBad?: boolean;
  clockWarn?: boolean;
  clockOffsetMs?: number | null;
  activeRuns?: number | null;
  activeRunId?: number | null;
  currentRunId?: number | null;
  activeRunIds?: number[] | null;
}

interface ScheduleTimelineBar {
  kind?: string;
  runId?: number | string | null;
  generatorId?: number | string | null;
  genNames?: string | null;
  status?: string | null;
  historical?: boolean;
}

interface ScheduleSlotItem {
  id: number | string;
  runAt?: string | null;
  pending?: boolean;
  status?: string | null;
  scriptId?: number | null;
  scriptName?: string | null;
  profileName?: string | null;
  durationSec?: number | null;
  generatorNames?: string[] | null;
  generatorCount?: number | null;
}

interface ScheduleGuardItem {
  id?: number | string;
  name: string;
  enabled?: boolean;
  lastStatus?: string | null;
  lastStatusTitle?: string | null;
}

interface DashboardScheduleSummary {
  paused?: boolean;
  pauseReason?: string | null;
  pendingCount?: number | null;
  totalPending?: number | null;
  nextSlots?: ScheduleSlotItem[] | null;
  pendingSlots?: ScheduleSlotItem[] | null;
  items?: ScheduleSlotItem[] | null;
  guardErrors?: ScheduleGuardItem[] | null;
  guards?: ScheduleGuardItem[] | null;
  runs24hCount?: number | null;
  busyRunIdsByGen?: Record<string, number[]> | null;
  genNamesByRun?: Record<string, string> | null;
}

interface DashboardResponse {
  summary?: DashboardSummary;
  running?: DashboardRunItem[];
  generators?: DashboardGeneratorItem[];
  problems?: DashboardGeneratorItem[];
  hot?: DashboardGeneratorItem[];
  drift?: DashboardGeneratorItem[];
  lastRuns?: DashboardRunItem[];
  scheduleSummary?: DashboardScheduleSummary | null;
}

interface ScheduleResponse {
  paused?: boolean;
  pauseReason?: string | null;
  activeRuns?: unknown[];
  items?: ScheduleSlotItem[];
  guards?: ScheduleGuardItem[];
  timeline?: {
    bars?: ScheduleTimelineBar[];
  } | null;
}

type RecentRunsFilter = 'ALL' | 'ISSUES' | 'SUCCESS';

interface ActionErrorBanner {
  title: string;
  message: string;
  retryLabel: string;
  onRetry: () => void;
}

const ACTIVE_RUN_STATUSES = new Set<string>(['QUEUED', 'PREPARING', 'RUNNING', 'STOPPING']);
const STOPPED_RUN_STATUSES = new Set<string>(['STOPPED', 'CANCELLED', 'ABORTED']);

function classifyRunOutcome(r: DashboardRunItem): 'issue' | 'success' | 'other' {
  const st = String(r.status || '');
  if (ACTIVE_RUN_STATUSES.has(st)) return 'other';
  const cv = conclusionVariant(r.conclusion);
  if (
    st === 'FAILED' ||
    Boolean(r.thresholdsFailed) ||
    Boolean(r.degraded) ||
    cv === 'danger' ||
    cv === 'warning'
  ) {
    return 'issue';
  }
  if (!STOPPED_RUN_STATUSES.has(st) && (st === 'FINISHED' || st === 'SUCCEEDED' || cv === 'success')) {
    return 'success';
  }
  return 'other';
}

function extractGeneratorRunIds(g: DashboardGeneratorItem): number[] {
  if (Array.isArray(g.activeRunIds) && g.activeRunIds.length > 0) {
    return g.activeRunIds.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0);
  }
  const single = Number(g.activeRunId ?? g.currentRunId ?? 0);
  return Number.isFinite(single) && single > 0 ? [single] : [];
}

function hasActiveTextSelection(): boolean {
  if (typeof window === 'undefined') return false;
  const sel = window.getSelection();
  return Boolean(sel && sel.toString().trim().length > 0);
}

function pluralGenWarning(n: number): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return `${n} генератор недоступен`;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return `${n} генератора недоступны`;
  return `${n} генераторов недоступны`;
}

function fmtClock(sec?: number | null): string {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) {
    return `${h}:${m < 10 ? '0' : ''}${m}:${r < 10 ? '0' : ''}${r}`;
  }
  return `${m}:${r < 10 ? '0' : ''}${r}`;
}

function fmtTimeWithSec(tsMs: number): string {
  if (!tsMs || !Number.isFinite(tsMs)) return '';
  return fmtClockTimeSec(tsMs);
}

function fmtRunDur(startedAt?: string | null, finishedAt?: string | null, nowMs: number = Date.now()): string {
  if (!startedAt) return '—';
  const startMs = Date.parse(startedAt);
  if (Number.isNaN(startMs)) return '—';
  if (!finishedAt) {
    const liveSec = Math.max(0, Math.floor((nowMs - startMs) / 1000));
    return `${fmtDurationSec(liveSec)}…`;
  }
  const endMs = Date.parse(finishedAt);
  if (Number.isNaN(endMs) || endMs < startMs) return '—';
  return fmtDurationSec(Math.floor((endMs - startMs) / 1000));
}

function fmtCountdownShort(runAt?: string | null, nowMs: number = Date.now()): string {
  if (!runAt) return '';
  const diffSec = Math.floor((Date.parse(runAt) - nowMs) / 1000);
  if (Number.isNaN(diffSec)) return '';
  if (diffSec <= 5) return 'сейчас';
  if (diffSec < 60) return `через ${diffSec} с`;
  const m = Math.floor(diffSec / 60);
  if (m < 60) return `через ${m} мин`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm > 0 ? `через ${h} ч ${rm} мин` : `через ${h} ч`;
}

/** Изолированный живой счётчик длительности для незавершённых прогонов (ставится на паузу в фоновой вкладке). */
const LiveDurationText = React.memo(function LiveDurationText({
  startedAt,
  finishedAt,
}: {
  startedAt?: string | null;
  finishedAt?: string | null;
}) {
  const [, setTick] = useState(0);
  const isLive = Boolean(startedAt && !finishedAt);

  useEffect(() => {
    if (!isLive) return;
    let timerId: number | null = null;

    const startTimer = () => {
      if (timerId !== null) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      timerId = window.setInterval(() => {
        setTick((n) => (n + 1) & 0xffff);
      }, 1_000);
    };

    const stopTimer = () => {
      if (timerId !== null) {
        window.clearInterval(timerId);
        timerId = null;
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        setTick((n) => (n + 1) & 0xffff);
        startTimer();
      } else {
        stopTimer();
      }
    };

    startTimer();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      stopTimer();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [isLive]);

  return <>{fmtRunDur(startedAt, finishedAt)}</>;
});

/** Изолированный живой обратный отсчёт до старта слота расписания (ставится на паузу в фоновой вкладке). */
const LiveCountdownText = React.memo(function LiveCountdownText({
  targetAt,
}: {
  targetAt?: string | null;
}) {
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!targetAt) return;
    const targetMs = Date.parse(targetAt);
    if (!Number.isFinite(targetMs)) return;

    let timerId: number | null = null;
    const scheduleNext = () => {
      if (timerId !== null) window.clearTimeout(timerId);
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        timerId = null;
        return;
      }
      const diffMs = targetMs - Date.now();
      const delay = diffMs <= 90_000 && diffMs > -15_000 ? 1_000 : 15_000;
      timerId = window.setTimeout(() => {
        setTick((n) => (n + 1) & 0xffff);
        scheduleNext();
      }, delay);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        setTick((n) => (n + 1) & 0xffff);
        scheduleNext();
      } else if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    };

    scheduleNext();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      if (timerId !== null) window.clearTimeout(timerId);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [targetAt]);

  const countdown = fmtCountdownShort(targetAt);
  if (!countdown) return null;
  return (
    <span className="ml-1.5 font-sans font-normal text-[11px] text-slate-500 dark:text-slate-400">
      ({countdown})
    </span>
  );
});

const RequeueSplitButton = React.memo(function RequeueSplitButton({
  runId,
  scriptId,
  onRequeue,
  onConfigureRun,
  pending,
}: {
  runId: number;
  scriptId?: number | null;
  onRequeue: (runId: number, pos: 'front' | 'back') => void;
  onConfigureRun?: (scriptId: number, runId: number) => void;
  pending: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const chevronBtnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const hasConfigureOption = scriptId != null && Boolean(onConfigureRun);

  useEffect(() => {
    if (!open) return;
    const updatePosition = () => {
      if (!ref.current) return;
      const rect = ref.current.getBoundingClientRect();
      if (
        rect.bottom < 0 ||
        rect.top > window.innerHeight ||
        rect.right < 0 ||
        rect.left > window.innerWidth
      ) {
        setOpen(false);
        return;
      }
      const menuWidth = menuRef.current?.offsetWidth || 252;
      const menuHeight = menuRef.current?.offsetHeight || (hasConfigureOption ? 124 : 80);
      const spaceBelow = window.innerHeight - rect.bottom;
      const flipUp = spaceBelow < menuHeight + 12 && rect.top > spaceBelow;
      const top = flipUp
        ? Math.max(8, rect.top - menuHeight - 4)
        : Math.min(window.innerHeight - menuHeight - 8, rect.bottom + 4);
      const left = Math.max(8, Math.min(window.innerWidth - menuWidth - 8, rect.right - menuWidth));
      setMenuPos({ top, left });
    };

    updatePosition();
    const rafId = window.requestAnimationFrame(updatePosition);

    const onDocMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        chevronBtnRef.current?.focus({ preventScroll: true });
      }
    };

    document.addEventListener('mousedown', onDocMouseDown);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', updatePosition, true);
    window.addEventListener('resize', updatePosition);
    return () => {
      window.cancelAnimationFrame(rafId);
      document.removeEventListener('mousedown', onDocMouseDown);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', updatePosition, true);
      window.removeEventListener('resize', updatePosition);
    };
  }, [open, hasConfigureOption]);

  return (
    <div
      ref={ref}
      className="relative inline-flex"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        disabled={pending}
        onClick={(e) => {
          e.stopPropagation();
          setOpen(false);
          onRequeue(runId, 'back');
        }}
        title="Повторить прогон (в конец очереди)"
        aria-label={`Повторить прогон #${runId} в конец очереди`}
        className="inline-flex items-center justify-center h-7 px-2 rounded-l-md border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 hover:text-indigo-600 hover:border-slate-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/40 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-300 dark:hover:bg-[#1d273b] dark:hover:text-indigo-300 text-xs cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
      >
        <RotateCw className={cn('h-3 w-3', pending && 'animate-spin')} />
      </button>
      <button
        ref={chevronBtnRef}
        type="button"
        disabled={pending}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Выбрать позицию в очереди"
        aria-label={`Выбрать позицию в очереди для прогона #${runId}`}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        className={cn(
          'inline-flex items-center justify-center h-7 px-1.5 rounded-r-md border border-l-0 border-slate-200 bg-white text-slate-500 hover:bg-slate-50 hover:text-indigo-600 hover:border-slate-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/40 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-400 dark:hover:bg-[#1d273b] dark:hover:text-indigo-300 text-xs cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed transition-colors',
          open && 'bg-slate-50 text-indigo-600 dark:bg-[#1d273b] dark:text-indigo-300'
        )}
      >
        <ChevronDown className={cn('h-3 w-3 transition-transform', open && 'rotate-180')} />
      </button>
      {open &&
        menuPos &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            style={{ top: menuPos.top, left: menuPos.left }}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
            className="fixed z-50 w-64 rounded-lg border border-slate-200 dark:border-[#32405f] bg-white dark:bg-[#161d2c] py-1 shadow-xl text-left"
          >
            <button
              type="button"
              role="menuitem"
              onClick={(e) => {
                e.stopPropagation();
                setOpen(false);
                onRequeue(runId, 'front');
              }}
              className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-[#222d44] cursor-pointer transition-colors"
            >
              <ChevronsUp className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
              <span>В начало очереди (после текущего)</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={(e) => {
                e.stopPropagation();
                setOpen(false);
                onRequeue(runId, 'back');
              }}
              className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-[#222d44] cursor-pointer transition-colors"
            >
              <ChevronsDown className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
              <span>В конец очереди</span>
            </button>
            {scriptId != null && onConfigureRun && (
              <>
                <div className="my-1 border-t border-slate-100 dark:border-[#232e44]" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpen(false);
                    onConfigureRun(scriptId, runId);
                  }}
                  className="w-full flex items-center gap-2 px-3 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-50/70 dark:text-indigo-300 dark:hover:bg-indigo-500/15 cursor-pointer transition-colors"
                >
                  <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />
                  <span>Изменить параметры и запустить…</span>
                </button>
              </>
            )}
          </div>,
          document.body
        )}
    </div>
  );
});

interface ActiveRunsSectionProps {
  running: DashboardRunItem[];
  activeExecutingCount: number;
  freeGen: number;
  totalGen: number;
  canEdit: boolean;
  genNamesByRun: Map<number, string>;
  stoppingIds: Set<number>;
  onRowNavigate: (path: string) => void;
  onRowKeyDown: (e: React.KeyboardEvent<HTMLElement>, path: string) => void;
  onStopRun: (e: React.MouseEvent, r: DashboardRunItem) => void;
}

const ActiveRunsSection = React.memo(function ActiveRunsSection({
  running,
  activeExecutingCount,
  freeGen,
  totalGen,
  canEdit,
  genNamesByRun,
  stoppingIds,
  onRowNavigate,
  onRowKeyDown,
  onStopRun,
}: ActiveRunsSectionProps) {
  if (running.length === 0) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200/95 bg-white px-4 py-2.5 dark:border-[#232e44] dark:bg-[#111723]">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <StatusDot tone="neutral" />
          <span className="font-medium text-slate-700 dark:text-slate-200">Сейчас активных прогонов нет</span>
          <span className="hidden sm:inline text-slate-300 dark:text-slate-600">·</span>
          <span className="hidden sm:inline text-slate-500 dark:text-slate-400 tabular-nums">
            Свободно генераторов: {freeGen} из {totalGen}
          </span>
        </div>
        <div className="flex items-center gap-2.5">
          <Link
            to="/runs"
            className="text-xs font-medium text-slate-500 hover:text-indigo-600 dark:text-slate-400 dark:hover:text-indigo-300"
          >
            История запусков →
          </Link>
          {canEdit && (
            <Link to="/scripts">
              <Button variant="secondary" size="xs">
                <Play className="h-3 w-3 fill-current" />
                Запустить
              </Button>
            </Link>
          )}
        </div>
      </div>
    );
  }

  return (
    <Card className="border-indigo-200/90 dark:border-indigo-500/35 overflow-hidden">
      <CardHeader className="bg-indigo-50/35 dark:bg-indigo-500/8">
        <div className="flex items-center gap-2 min-w-0">
          <StatusDot
            tone={activeExecutingCount > 0 ? 'success' : 'info'}
            pulse={activeExecutingCount > 0}
          />
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-800 dark:text-slate-100">
            Активные и ожидающие прогоны
          </h2>
          <Badge variant={activeExecutingCount > 0 ? 'success' : 'info'}>{running.length}</Badge>
        </div>
        <Link
          to="/runs"
          className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 hover:underline"
        >
          Все прогоны
          <ArrowRight className="h-3 w-3" />
        </Link>
      </CardHeader>

      <div className="divide-y divide-slate-100 dark:divide-[#1e283c]">
        {running.map((r) => {
          const runId = Number(r.id);
          const runPath = `/runs/${runId}`;
          const meta = runStatusMeta(r.status, r.thresholdsFailed);
          const pct = Math.min(100, Math.max(0, Number(r.progressPct || 0)));
          const targetGenNames =
            genNamesByRun.get(runId) ||
            (Array.isArray(r.generatorNames) && r.generatorNames.length > 0
              ? r.generatorNames.join(', ')
              : r.genNames || undefined);
          const phaseLabel = r.initializing
            ? `Инициализация · ${fmtClock(r.initElapsedSec)}`
            : [
                r.currentStep != null
                  ? `Ступень ${r.currentStep}${r.totalSteps ? '/' + r.totalSteps : ''}`
                  : null,
                r.currentPhase || null,
              ]
                .filter(Boolean)
                .join(' · ') || 'Выполнение';

          return (
            <div
              key={runId}
              role="link"
              tabIndex={0}
              onClick={() => onRowNavigate(runPath)}
              onKeyDown={(e) => onRowKeyDown(e, runPath)}
              className="px-4 py-3 hover:bg-slate-50/80 dark:hover:bg-[#161f31] focus-visible:outline-none focus-visible:bg-indigo-50/40 dark:focus-visible:bg-indigo-500/10 cursor-pointer transition-colors flex flex-col md:flex-row md:items-center justify-between gap-3"
            >
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Link
                    to={runPath}
                    onClick={(e) => e.stopPropagation()}
                    className="font-mono text-xs font-semibold text-indigo-600 hover:underline tabular-nums"
                  >
                    #{runId}
                  </Link>
                  <span className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                    {r.scriptName}
                  </span>
                  <Badge
                    variant={meta.variant}
                    dot
                    pulse={r.status === 'RUNNING' || r.status === 'PREPARING'}
                  >
                    {meta.label}
                  </Badge>
                  {r.live && <Badge variant="purple">Live</Badge>}
                  {(r.offlineCount ?? 0) > 0 && (
                    <Badge variant="warning">нет связи: {r.offlineCount}</Badge>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                  <span className="font-medium text-slate-700 dark:text-slate-300">
                    {r.loadProfileName || 'Базовая нагрузка'}
                  </span>
                  <span>·</span>
                  <span className="truncate max-w-xs" title={targetGenNames || undefined}>
                    {targetGenNames || `Генераторов: ${r.generatorsCount ?? 0}`}
                  </span>
                  {r.maxCpu != null && (
                    <>
                      <span>·</span>
                      <span
                        className={
                          (r.hotCount ?? 0) > 0
                            ? 'font-semibold text-rose-600 dark:text-rose-400'
                            : 'text-slate-600 dark:text-slate-300'
                        }
                      >
                        CPU {Math.round(r.maxCpu)}%
                      </span>
                    </>
                  )}
                </div>
              </div>

              <div className="w-full md:w-72 shrink-0">
                {r.status === 'QUEUED' ? (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                      <span>Ожидает свободные генераторы</span>
                      <span>{fmtClockTime(r.queuedAt)}</span>
                    </div>
                    <div className="h-1.5 w-full rounded-full bg-slate-100 dark:bg-[#1c263a]" />
                  </div>
                ) : (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums">
                      <span className="text-slate-500 dark:text-slate-400 truncate">{phaseLabel}</span>
                      <span className="font-mono font-medium text-slate-700 dark:text-slate-200 shrink-0">
                        {fmtClock(r.elapsedSec)} / {(r.totalSec ?? 0) > 0 ? fmtClock(r.totalSec) : '—'} ({pct}%)
                      </span>
                    </div>
                    <div className="h-1.5 w-full rounded-full bg-slate-100 dark:bg-[#1c263a] overflow-hidden">
                      <div
                        className={cn(
                          'h-full w-full origin-left rounded-full transition-transform duration-300 will-change-transform',
                          r.status === 'STOPPING'
                            ? 'bg-amber-500'
                            : r.status === 'RUNNING' && !r.initializing
                              ? 'bg-emerald-500'
                              : 'bg-indigo-500'
                        )}
                        style={{ transform: `scaleX(${(r.initializing ? 8 : pct) / 100})` }}
                      />
                    </div>
                  </div>
                )}
              </div>

              <div
                className="flex items-center justify-end gap-1.5 shrink-0"
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => e.stopPropagation()}
              >
                {canEdit && r.canStop && r.status !== 'STOPPING' && (
                  <Button
                    variant="outline"
                    size="xs"
                    loading={stoppingIds.has(runId)}
                    onClick={(e) => void onStopRun(e, r)}
                    className="text-rose-600 hover:bg-rose-50 hover:border-rose-200 dark:text-rose-300 dark:hover:bg-rose-500/15"
                    title={r.status === 'QUEUED' ? 'Снять прогон из очереди' : 'Остановить прогон'}
                  >
                    <Square className="h-2.5 w-2.5 fill-current" />
                    Стоп
                  </Button>
                )}
                <Link to={runPath}>
                  <Button variant="secondary" size="xs">
                    Открыть →
                  </Button>
                </Link>
              </div>
            </div>
          );
        })}
      </div>
    </Card>
  );
});

interface RecentRunRowProps {
  run: DashboardRunItem;
  canEdit: boolean;
  isRequeueing: boolean;
  onRowNavigate: (path: string) => void;
  onRowKeyDown: (e: React.KeyboardEvent<HTMLElement>, path: string) => void;
  onRequeue: (runId: number, pos: 'front' | 'back') => void;
  onConfigureRun: (scriptId: number, runId: number) => void;
}

const RecentRunRow = React.memo(function RecentRunRow({
  run: r,
  canEdit,
  isRequeueing,
  onRowNavigate,
  onRowKeyDown,
  onRequeue,
  onConfigureRun,
}: RecentRunRowProps) {
  const runId = Number(r.id);
  const runPath = `/runs/${runId}`;
  const meta = runStatusMeta(r.status, r.thresholdsFailed);

  return (
    <tr
      tabIndex={0}
      onClick={() => onRowNavigate(runPath)}
      onKeyDown={(e) => onRowKeyDown(e, runPath)}
      className="hover:bg-slate-50/80 dark:hover:bg-[#161f31] focus-visible:outline-none focus-visible:bg-indigo-50/40 dark:focus-visible:bg-indigo-500/10 cursor-pointer transition-colors group"
    >
      <td className="px-3.5 py-2.5 whitespace-nowrap align-middle">
        <div className="flex items-center gap-1.5">
          <Link
            to={runPath}
            onClick={(e) => e.stopPropagation()}
            className="font-mono text-xs font-semibold text-indigo-600 group-hover:underline hover:underline tabular-nums"
          >
            #{runId}
          </Link>
          {r.baseline && (
            <span
              className="rounded bg-indigo-50 px-1 py-0.2 text-[10px] font-semibold text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-200"
              title="Эталонный прогон (baseline)"
            >
              Эталон
            </span>
          )}
        </div>
      </td>

      <td className="px-3 py-2.5 align-middle max-w-[260px]">
        <div className="font-medium text-slate-900 group-hover:text-indigo-600 dark:text-slate-100 dark:group-hover:text-indigo-300 truncate transition-colors">
          {r.scriptName || '—'}
        </div>
        <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
          {r.loadProfileName || 'Базовая нагрузка'}
          {r.scheduleId != null ? ' · по расписанию' : ''}
        </div>
      </td>

      <td className="px-3 py-2.5 whitespace-nowrap align-middle">
        <Badge variant={meta.variant} dot pulse={meta.active}>
          {meta.label}
        </Badge>
      </td>

      <td className="px-3 py-2.5 text-xs text-slate-600 dark:text-slate-300 whitespace-nowrap tabular-nums align-middle">
        <LiveDurationText startedAt={r.startedAt} finishedAt={r.finishedAt} />
      </td>

      <td className="px-3 py-2.5 align-middle">
        {r.conclusion ? (
          <Badge variant={conclusionVariant(r.conclusion)}>{r.conclusion}</Badge>
        ) : r.thresholdsFailed ? (
          <Badge variant="warning">Нарушение SLA</Badge>
        ) : r.degraded ? (
          <Badge variant="danger">Деградация</Badge>
        ) : r.status === 'FAILED' ? (
          <span
            className="text-xs text-rose-600 dark:text-rose-400 truncate max-w-[165px] inline-block align-middle"
            title={r.error || r.stopReason || undefined}
          >
            {r.stopReason || 'Ошибка выполнения'}
          </span>
        ) : r.status === 'FINISHED' || r.status === 'SUCCEEDED' ? (
          <span className="text-xs text-emerald-600 dark:text-emerald-400">SLA в норме</span>
        ) : (
          <span className="text-xs text-slate-400">—</span>
        )}
      </td>

      <td className="px-3.5 py-2.5 text-right whitespace-nowrap align-middle">
        <div className="inline-flex items-center justify-end gap-2">
          <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            {fmtShortDate(r.startedAt || r.queuedAt)}
          </span>
          {canEdit && r.scriptId != null && (
            <RequeueSplitButton
              runId={runId}
              scriptId={Number(r.scriptId)}
              pending={isRequeueing}
              onRequeue={onRequeue}
              onConfigureRun={onConfigureRun}
            />
          )}
        </div>
      </td>
    </tr>
  );
});

interface RecentRunsTableProps {
  lastRuns: DashboardRunItem[];
  totalRunsCount: number;
  recentPassCount: number;
  recentFailOrSlaCount: number;
  canEdit: boolean;
  requeueingIds: Set<number>;
  onRowNavigate: (path: string) => void;
  onRowKeyDown: (e: React.KeyboardEvent<HTMLElement>, path: string) => void;
  onRequeue: (runId: number, pos: 'front' | 'back') => void;
  onConfigureRun: (scriptId: number, runId: number) => void;
}

const RecentRunsTable = React.memo(function RecentRunsTable({
  lastRuns,
  totalRunsCount,
  recentPassCount,
  recentFailOrSlaCount,
  canEdit,
  requeueingIds,
  onRowNavigate,
  onRowKeyDown,
  onRequeue,
  onConfigureRun,
}: RecentRunsTableProps) {
  const [recentFilter, setRecentFilter] = useState<RecentRunsFilter>('ALL');
  const [recentSearch, setRecentSearch] = useState('');
  const deferredSearch = useDeferredValue(recentSearch);

  const recentFilterOptions = useMemo<SegmentedOption<RecentRunsFilter>[]>(
    () => [
      { value: 'ALL', label: 'Все', count: lastRuns.length },
      { value: 'ISSUES', label: 'С нарушениями и ошибками', count: recentFailOrSlaCount },
      { value: 'SUCCESS', label: 'Успешные', count: recentPassCount },
    ],
    [lastRuns.length, recentFailOrSlaCount, recentPassCount]
  );

  const decoratedRuns = useMemo(() => {
    return lastRuns.map((r) => {
      const meta = runStatusMeta(r.status, r.thresholdsFailed);
      const idStr = String(r.id);
      return {
        run: r,
        outcome: classifyRunOutcome(r),
        haystack: `#${idStr} ${r.scriptName || ''} ${r.loadProfileName || ''} ${r.conclusion || ''} ${
          r.stopReason || ''
        } ${meta.label}`.toLowerCase(),
      };
    });
  }, [lastRuns]);

  const filteredLastRuns = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    return decoratedRuns
      .filter((entry) => {
        if (recentFilter === 'ISSUES' && entry.outcome !== 'issue') return false;
        if (recentFilter === 'SUCCESS' && entry.outcome !== 'success') return false;
        if (q && !entry.haystack.includes(q)) return false;
        return true;
      })
      .map((entry) => entry.run);
  }, [decoratedRuns, recentFilter, deferredSearch]);

  return (
    <Card className="overflow-visible">
      <CardHeader className="flex-col items-stretch gap-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-baseline gap-2 min-w-0">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Последние запуски
            </h2>
            <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
              {filteredLastRuns.length === lastRuns.length
                ? `${lastRuns.length} из ${totalRunsCount}`
                : `${filteredLastRuns.length} из ${lastRuns.length} (всего ${totalRunsCount})`}
            </span>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <Link
              to="/runs/compare"
              className="text-xs font-medium text-slate-500 hover:text-indigo-600 dark:text-slate-400 dark:hover:text-indigo-300"
            >
              Сравнение
            </Link>
            <Link to="/runs" className="text-xs font-medium text-indigo-600 hover:underline">
              Все запуски →
            </Link>
          </div>
        </div>

        {lastRuns.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <SegmentedControl<RecentRunsFilter>
              size="xs"
              value={recentFilter}
              onChange={setRecentFilter}
              options={recentFilterOptions}
            />

            <div className="relative w-full sm:w-48">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3 w-3 text-slate-400" />
              <Input
                value={recentSearch}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => setRecentSearch(e.target.value)}
                placeholder="Фильтр: #ID, скрипт…"
                aria-label="Быстрый поиск по последним запускам"
                className="h-7 pl-7 pr-6 py-1 text-xs"
              />
              {recentSearch && (
                <button
                  type="button"
                  onClick={() => setRecentSearch('')}
                  aria-label="Очистить быстрый поиск"
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>
        )}
      </CardHeader>

      {lastRuns.length === 0 ? (
        <EmptyState
          title="Запусков ещё не было"
          description="Выберите нагрузочный скрипт и запустите первый прогон для сбора метрик."
          action={
            canEdit ? (
              <Link to="/scripts">
                <Button size="sm">
                  <Play className="h-3.5 w-3.5 fill-current" />
                  Запустить тест
                </Button>
              </Link>
            ) : undefined
          }
        />
      ) : filteredLastRuns.length === 0 ? (
        <EmptyState
          title={
            recentFilter === 'ISSUES' && !recentSearch.trim()
              ? 'Нарушений SLA и ошибок в последних запусках нет'
              : 'Среди последних запусков совпадений не найдено'
          }
          description={
            recentFilter === 'ISSUES' && !recentSearch.trim()
              ? 'Все недавние завершённые прогоны уложились в пороги SLA без ошибок выполнения.'
              : 'Сбросьте быстрый фильтр или перейдите в полный журнал запусков для поиска по всей истории.'
          }
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                variant="secondary"
                size="xs"
                onClick={() => {
                  setRecentFilter('ALL');
                  setRecentSearch('');
                }}
              >
                Показать все ({lastRuns.length})
              </Button>
              <Link to="/runs">
                <Button variant="outline" size="xs">
                  Полный журнал запусков →
                </Button>
              </Link>
            </div>
          }
        />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50/80 border-b border-slate-200/80 text-slate-500 dark:bg-[#151d2c] dark:border-[#232e44]">
              <tr>
                <th className="px-3.5 py-2 text-left">#ID</th>
                <th className="px-3 py-2 text-left">Скрипт и профиль</th>
                <th className="px-3 py-2 text-left">Статус</th>
                <th className="px-3 py-2 text-left">Длительность</th>
                <th className="px-3 py-2 text-left">Заключение / SLA</th>
                <th className="px-3.5 py-2 text-right">Время</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
              {filteredLastRuns.map((r) => (
                <RecentRunRow
                  key={r.id}
                  run={r}
                  canEdit={canEdit}
                  isRequeueing={requeueingIds.has(Number(r.id))}
                  onRowNavigate={onRowNavigate}
                  onRowKeyDown={onRowKeyDown}
                  onRequeue={onRequeue}
                  onConfigureRun={onConfigureRun}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
});

interface GeneratorsStripProps {
  generators: DashboardGeneratorItem[];
  onlineGen: number;
  totalGen: number;
  isAdmin: boolean;
  busyRunIdsByGen: Map<number, number[]>;
  onRowNavigate: (path: string) => void;
  onRowKeyDown: (e: React.KeyboardEvent<HTMLElement>, path: string) => void;
}

const GeneratorsStrip = React.memo(function GeneratorsStrip({
  generators,
  onlineGen,
  totalGen,
  isAdmin,
  busyRunIdsByGen,
  onRowNavigate,
  onRowKeyDown,
}: GeneratorsStripProps) {
  return (
    <Card className="overflow-hidden">
      <CardHeader>
        <div className="flex items-baseline gap-2 min-w-0">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            Состояние генераторов
          </h2>
          <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            {onlineGen}/{totalGen}
          </span>
        </div>
        <Link to="/generators" className="text-xs font-medium text-indigo-600 hover:underline shrink-0">
          {totalGen > generators.length ? `Все ${totalGen} →` : 'Все →'}
        </Link>
      </CardHeader>

      {generators.length === 0 ? (
        <EmptyState
          title="Серверы не добавлены"
          description="Подключите нагрузочные генераторы для запуска тестов."
          action={
            isAdmin ? (
              <Link to="/generators?add=1">
                <Button variant="outline" size="xs">
                  <Plus className="h-3.5 w-3.5" />
                  Добавить сервер
                </Button>
              </Link>
            ) : undefined
          }
        />
      ) : (
        <ul className="divide-y divide-slate-100 dark:divide-[#1e283c]">
          {generators.map((g) => {
            const genId = Number(g.id);
            const genPath = `/generators/${genId}`;
            const isBusy = g.status === 'ONLINE' && Boolean(g.busy);
            const isOk = g.status === 'ONLINE' && !g.busy && !g.maintenance;
            const dotTone: 'neutral' | 'success' | 'warning' | 'danger' | 'info' = isBusy
              ? 'info'
              : isOk
                ? 'success'
                : g.maintenance
                  ? 'neutral'
                  : g.status === 'OFFLINE'
                    ? 'warning'
                    : 'danger';
            const badgeVariant = isBusy
              ? 'info'
              : isOk
                ? 'success'
                : g.maintenance
                  ? 'neutral'
                  : g.status === 'OFFLINE'
                    ? 'warning'
                    : 'danger';

            const timelineBusyRuns = busyRunIdsByGen.get(genId) || [];
            const busyRuns =
              timelineBusyRuns.length > 0 ? timelineBusyRuns : extractGeneratorRunIds(g);
            const hasTelemetry = g.cpu != null || g.memPct != null;
            const cpuVal = g.cpu != null ? Math.min(100, Math.max(0, Math.round(g.cpu))) : null;
            const memVal = g.memPct != null ? Math.min(100, Math.max(0, Math.round(g.memPct))) : null;

            return (
              <li
                key={genId}
                role="link"
                tabIndex={0}
                onClick={() => onRowNavigate(genPath)}
                onKeyDown={(e) => onRowKeyDown(e, genPath)}
                className="px-3.5 py-2.5 space-y-1.5 hover:bg-slate-50/80 dark:hover:bg-[#161f31] focus-visible:outline-none focus-visible:bg-indigo-50/40 dark:focus-visible:bg-indigo-500/10 cursor-pointer transition-colors group"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <StatusDot tone={dotTone} pulse={isBusy} />
                    <Link
                      to={genPath}
                      onClick={(e) => e.stopPropagation()}
                      className="text-xs font-semibold text-slate-900 group-hover:text-indigo-600 hover:underline dark:text-slate-100 dark:group-hover:text-indigo-300 truncate transition-colors"
                    >
                      {g.name}
                    </Link>
                  </div>

                  {isBusy && busyRuns.length > 0 ? (
                    <Link
                      to={`/runs/${busyRuns[0]}`}
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => e.stopPropagation()}
                      title={`Открыть активный прогон #${busyRuns[0]}`}
                      className="shrink-0"
                    >
                      <Badge variant="info" dot pulse className="hover:ring-indigo-400">
                        #{busyRuns[0]}
                        {busyRuns.length > 1 ? ` +${busyRuns.length - 1}` : ''}
                      </Badge>
                    </Link>
                  ) : (
                    <Badge variant={badgeVariant} className="shrink-0">
                      {g.maintenance
                        ? 'обслуживание'
                        : g.busy
                          ? `занят${(g.activeRuns ?? 0) > 1 ? ` (${g.activeRuns})` : ''}`
                          : g.statusLabel || g.status}
                    </Badge>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-1.5 pl-4">
                  <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 truncate">
                    {g.host}
                  </span>
                  {g.k6Version && (
                    <span className="rounded bg-slate-100 px-1.5 py-0.2 font-mono text-[10px] text-slate-600 dark:bg-[#1c263a] dark:text-slate-300">
                      k6 {g.k6Version}
                    </span>
                  )}
                  {g.hasDrift && (
                    <span
                      className="rounded bg-amber-50 px-1.5 py-0.2 text-[10px] font-medium text-amber-700 ring-1 ring-inset ring-amber-200/80 dark:bg-amber-500/15 dark:text-amber-300 dark:ring-amber-400/30"
                      title="Версия агента или k6 отличается от основного дистрибутива"
                    >
                      дрейф
                    </span>
                  )}
                  {(g.clockBad || g.clockWarn) && (
                    <span
                      className="rounded bg-amber-50 px-1.5 py-0.2 text-[10px] font-medium text-amber-700 dark:bg-amber-500/15 dark:text-amber-300"
                      title={`Рассинхрон времени: ${g.clockOffsetMs ?? '—'} мс`}
                    >
                      NTP Δ
                    </span>
                  )}
                </div>

                {hasTelemetry && (
                  <div className="grid grid-cols-2 gap-2.5 pl-4 pt-0.5">
                    <div>
                      <div className="flex items-center justify-between text-[10px] text-slate-500 dark:text-slate-400 tabular-nums">
                        <span>CPU</span>
                        <span
                          className={
                            cpuVal !== null && (g.cpuHot || cpuVal > 80)
                              ? 'font-semibold text-rose-600 dark:text-rose-400'
                              : 'text-slate-700 dark:text-slate-300'
                          }
                        >
                          {cpuVal !== null ? `${cpuVal}%` : '—'}
                        </span>
                      </div>
                      <div className="mt-0.5 h-1 rounded-full bg-slate-100 dark:bg-[#1c263a] overflow-hidden">
                        {cpuVal !== null && (
                          <div
                            className={cn(
                              'h-full w-full origin-left rounded-full transition-transform duration-300',
                              g.cpuHot || cpuVal > 80
                                ? 'bg-rose-500'
                                : cpuVal > 60
                                  ? 'bg-amber-500'
                                  : 'bg-indigo-500'
                            )}
                            style={{ transform: `scaleX(${cpuVal / 100})` }}
                          />
                        )}
                      </div>
                    </div>

                    <div>
                      <div className="flex items-center justify-between text-[10px] text-slate-500 dark:text-slate-400 tabular-nums">
                        <span>RAM</span>
                        <span
                          className={
                            memVal !== null && memVal > 85
                              ? 'font-semibold text-rose-600 dark:text-rose-400'
                              : 'text-slate-700 dark:text-slate-300'
                          }
                        >
                          {memVal !== null ? `${memVal}%` : '—'}
                        </span>
                      </div>
                      <div className="mt-0.5 h-1 rounded-full bg-slate-100 dark:bg-[#1c263a] overflow-hidden">
                        {memVal !== null && (
                          <div
                            className={cn(
                              'h-full w-full origin-left rounded-full transition-transform duration-300',
                              memVal > 85
                                ? 'bg-rose-500'
                                : memVal > 70
                                  ? 'bg-amber-500'
                                  : 'bg-emerald-500'
                            )}
                            style={{ transform: `scaleX(${memVal / 100})` }}
                          />
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
          {totalGen > generators.length && (
            <li className="px-3.5 py-2 text-center text-xs bg-slate-50/70 dark:bg-[#151d2c]">
              <Link to="/generators" className="font-medium text-indigo-600 hover:underline">
                Показано {generators.length} из {totalGen} · Открыть пул →
              </Link>
            </li>
          )}
        </ul>
      )}
    </Card>
  );
});

interface UpcomingScheduleCardProps {
  isSchedulePaused: boolean;
  isScheduleInitialLoading: boolean;
  pendingSlots: ScheduleSlotItem[];
  pendingTotalCount: number;
  canEdit: boolean;
  onRowNavigate: (path: string) => void;
  onRowKeyDown: (e: React.KeyboardEvent<HTMLElement>, path: string) => void;
}

const UpcomingScheduleCard = React.memo(function UpcomingScheduleCard({
  isSchedulePaused,
  isScheduleInitialLoading,
  pendingSlots,
  pendingTotalCount,
  canEdit,
  onRowNavigate,
  onRowKeyDown,
}: UpcomingScheduleCardProps) {
  const topSlots = pendingSlots.slice(0, 5);
  const remainingCount = Math.max(0, pendingTotalCount - topSlots.length);

  return (
    <Card className="overflow-hidden">
      <CardHeader>
        <div className="flex items-center gap-2 min-w-0">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
            Ближайшие слоты расписания
          </h2>
          {isSchedulePaused && (
            <Badge variant="warning" dot>
              Пауза
            </Badge>
          )}
        </div>
        <Link to="/schedule" className="text-xs font-medium text-indigo-600 hover:underline shrink-0">
          Расписание →
        </Link>
      </CardHeader>

      {isScheduleInitialLoading ? (
        <div className="px-4 py-5 text-center text-xs text-slate-500 dark:text-slate-400">
          Загрузка расписания…
        </div>
      ) : topSlots.length === 0 ? (
        <div className="px-4 py-5 text-center">
          <div className="text-xs text-slate-500 dark:text-slate-400">Запланированных запусков нет</div>
          {canEdit && (
            <Link
              to="/schedule"
              className="mt-1.5 inline-block text-xs font-medium text-indigo-600 hover:underline"
            >
              Запланировать прогон →
            </Link>
          )}
        </div>
      ) : (
        <ul className="divide-y divide-slate-100 dark:divide-[#1e283c]">
          {topSlots.map((slot) => {
            const genLabel =
              Array.isArray(slot.generatorNames) && slot.generatorNames.length > 0
                ? slot.generatorNames.join(', ')
                : `${slot.generatorCount || 1} ген.`;
            return (
              <li
                key={slot.id}
                role="link"
                tabIndex={0}
                onClick={() => onRowNavigate('/schedule')}
                onKeyDown={(e) => onRowKeyDown(e, '/schedule')}
                className="px-3.5 py-2.5 space-y-0.5 hover:bg-slate-50/80 dark:hover:bg-[#161f31] focus-visible:outline-none focus-visible:bg-indigo-50/40 dark:focus-visible:bg-indigo-500/10 cursor-pointer transition-colors group"
              >
                <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
                  <span className="font-mono font-semibold text-indigo-600 dark:text-indigo-300">
                    {fmtShortDate(slot.runAt)}
                    <LiveCountdownText targetAt={slot.runAt} />
                  </span>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-[140px]">
                    {slot.durationSec ? fmtDurationSec(slot.durationSec) : '—'} · {genLabel}
                  </span>
                </div>
                <div className="flex items-baseline gap-1.5 min-w-0">
                  {slot.scriptId != null ? (
                    <Link
                      to={`/scripts/${slot.scriptId}`}
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => e.stopPropagation()}
                      className="text-xs font-medium text-slate-900 hover:text-indigo-600 hover:underline dark:text-slate-100 dark:hover:text-indigo-300 truncate"
                    >
                      {slot.scriptName || `Скрипт #${slot.scriptId}`}
                    </Link>
                  ) : (
                    <span className="text-xs font-medium text-slate-900 dark:text-slate-100 truncate">
                      {slot.scriptName || '—'}
                    </span>
                  )}
                  {slot.profileName && (
                    <span className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                      · {slot.profileName}
                    </span>
                  )}
                </div>
              </li>
            );
          })}
          {remainingCount > 0 && (
            <li className="px-3.5 py-2 text-center text-xs bg-slate-50/70 dark:bg-[#151d2c]">
              <Link to="/schedule" className="font-medium text-indigo-600 hover:underline">
                Ещё в очереди: {remainingCount} · Открыть расписание →
              </Link>
            </li>
          )}
        </ul>
      )}
    </Card>
  );
});

export function DashboardPage() {
  const { isAdmin, canEdit } = useAuth();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const qc = useQueryClient();

  const [attnOpen, setAttnOpen] = useState(false);
  const [requeueingIds, setRequeueingIds] = useState<Set<number>>(() => new Set<number>());
  const [stoppingIds, setStoppingIds] = useState<Set<number>>(() => new Set<number>());
  const [actionError, setActionError] = useState<ActionErrorBanner | null>(null);

  const { sources: promSources } = usePromSources();

  const {
    data,
    isLoading,
    isFetching: dashboardFetching,
    isError: dashboardIsError,
    error: dashboardError,
    dataUpdatedAt: dashboardUpdatedAt,
    refetch: refetchDashboard,
  } = useQuery<DashboardResponse>({
    queryKey: ['dashboard'],
    queryFn: ({ signal }) => apiFetch<DashboardResponse>('/api/v1/dashboard', { signal }),
    refetchInterval: (query) => {
      const d = query.state.data;
      const hasActive =
        (d?.running?.length || 0) > 0 ||
        (d?.generators || []).some((g) => Boolean(g.busy));
      return hasActive ? 5_000 : 25_000;
    },
    refetchIntervalInBackground: false,
  });

  const embeddedScheduleSummary = (data as any)?.scheduleSummary as
    | DashboardScheduleSummary
    | null
    | undefined;
  const shouldFetchScheduleFallback = Boolean(data && !embeddedScheduleSummary);

  const {
    data: scheduleData,
    isLoading: scheduleLoading,
    isFetching: scheduleFetching,
    isError: scheduleIsError,
    error: scheduleError,
    dataUpdatedAt: scheduleUpdatedAt,
    refetch: refetchSchedule,
  } = useQuery<ScheduleResponse>({
    queryKey: ['schedule'],
    queryFn: ({ signal }) => apiFetch<ScheduleResponse>('/api/v1/schedule', { signal }),
    enabled: shouldFetchScheduleFallback,
    refetchInterval: 25_000,
    refetchIntervalInBackground: false,
  });

  const handleManualRefresh = useCallback(() => {
    void refetchDashboard();
    if (shouldFetchScheduleFallback) {
      void refetchSchedule();
    }
    void qc.invalidateQueries({ queryKey: PROM_SOURCES_QUERY_KEY });
  }, [qc, refetchDashboard, refetchSchedule, shouldFetchScheduleFallback]);

  const requeueMut = useMutation({
    mutationFn: ({ runId, position }: { runId: number; position: 'front' | 'back' }) =>
      apiFetch<{ message?: string }>(`/api/v1/runs/${runId}/requeue`, {
        method: 'POST',
        body: { position },
      }),
    onMutate: ({ runId }) => {
      const id = Number(runId);
      setActionError(null);
      setRequeueingIds((prev) => {
        const next = new Set(prev);
        next.add(id);
        return next;
      });
    },
    onSuccess: (res) => {
      toast.success(res?.message || 'Прогон добавлен в очередь', {
        action: { label: 'Расписание', onClick: () => navigate('/schedule') },
      });
      void qc.invalidateQueries({ queryKey: ['dashboard'] });
      void qc.invalidateQueries({ queryKey: ['schedule'] });
      void qc.invalidateQueries({ queryKey: ['runs'] });
    },
    onError: (err: Error, vars) => {
      const id = Number(vars.runId);
      const msg = err.message || 'Ошибка постановки прогона в очередь';
      toast.error(`Не удалось повторить прогон #${id}: ${msg}`);
      setActionError({
        title: `Не удалось поставить прогон #${id} в очередь`,
        message: msg,
        retryLabel: 'Повторить',
        onRetry: () => requeueMut.mutate({ runId: id, position: vars.position }),
      });
    },
    onSettled: (_data, _err, vars) => {
      const id = Number(vars.runId);
      setRequeueingIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    },
  });

  const stopRunMut = useMutation({
    mutationFn: (runId: number) => apiFetch(`/api/v1/runs/${runId}/stop`, { method: 'POST' }),
    onMutate: (runId) => {
      const id = Number(runId);
      setActionError(null);
      setStoppingIds((prev) => {
        const next = new Set(prev);
        next.add(id);
        return next;
      });
    },
    onSuccess: (_res, runId) => {
      toast.success(`Запрошена остановка прогона #${runId}`);
      void qc.invalidateQueries({ queryKey: ['dashboard'] });
      void qc.invalidateQueries({ queryKey: ['schedule'] });
      void qc.invalidateQueries({ queryKey: ['runs'] });
    },
    onError: (err: Error, runId) => {
      const id = Number(runId);
      const msg = err.message || 'Ошибка при остановке прогона';
      toast.error(`Не удалось остановить прогон #${id}: ${msg}`);
      setActionError({
        title: `Не удалось остановить прогон #${id}`,
        message: msg,
        retryLabel: 'Повторить остановку',
        onRetry: () => stopRunMut.mutate(id),
      });
    },
    onSettled: (_data, _err, runId) => {
      const id = Number(runId);
      setStoppingIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    },
  });

  const requeueMutate = requeueMut.mutate;
  const stopRunMutate = stopRunMut.mutate;

  const handleRequeueRun = useCallback(
    (targetRunId: number, position: 'front' | 'back') => {
      requeueMutate({ runId: targetRunId, position });
    },
    [requeueMutate]
  );

  const handleConfigureRun = useCallback(
    (sid: number, rid: number) => {
      navigate(`/scripts/${sid}/run?fromRun=${rid}`);
    },
    [navigate]
  );

  const handleStopRun = useCallback(
    async (e: React.MouseEvent, r: DashboardRunItem) => {
      e.stopPropagation();
      const runId = Number(r.id);
      const isQueued = r.status === 'QUEUED';
      const ok = await confirm({
        title: isQueued ? `Отменить запуск #${runId}?` : `Остановить прогон #${runId}?`,
        message: isQueued
          ? `Прогон «${r.scriptName || `#${runId}`}» будет снят с ожидания генераторов.`
          : `Нагрузочный тест «${r.scriptName || `#${runId}`}» будет принудительно остановлен на всех генераторах.`,
        confirmText: isQueued ? 'Снять из очереди' : 'Остановить тест',
        variant: 'danger',
      });
      if (!ok) return;
      stopRunMutate(runId);
    },
    [confirm, stopRunMutate]
  );

  const timelineLookup = useMemo(() => {
    const busyRunIdsByGen = new Map<number, number[]>();
    const genNamesByRun = new Map<number, string>();
    const distinctRunIds24h = new Set<number>();

    if (embeddedScheduleSummary) {
      if (embeddedScheduleSummary.busyRunIdsByGen) {
        for (const [gidKey, runIds] of Object.entries(embeddedScheduleSummary.busyRunIdsByGen)) {
          const gid = Number(gidKey);
          if (Number.isFinite(gid) && Array.isArray(runIds)) {
            busyRunIdsByGen.set(
              gid,
              runIds.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0)
            );
          }
        }
      }
      if (embeddedScheduleSummary.genNamesByRun) {
        for (const [ridKey, names] of Object.entries(embeddedScheduleSummary.genNamesByRun)) {
          const rid = Number(ridKey);
          if (Number.isFinite(rid) && typeof names === 'string' && names.trim()) {
            genNamesByRun.set(rid, names.trim());
          }
        }
      }
    }

    const bars: ScheduleTimelineBar[] = scheduleData?.timeline?.bars || [];
    for (const b of bars) {
      if (b?.kind !== 'run' || b.runId == null) continue;
      const rid = Number(b.runId);
      if (!Number.isFinite(rid)) continue;
      distinctRunIds24h.add(rid);
      if (!b.historical) {
        if (typeof b.genNames === 'string' && b.genNames.trim() && !genNamesByRun.has(rid)) {
          genNamesByRun.set(rid, b.genNames.trim());
        }
        if (b.generatorId != null && b.status !== 'QUEUED') {
          const gid = Number(b.generatorId);
          const list = busyRunIdsByGen.get(gid) || [];
          if (!list.includes(rid)) list.push(rid);
          busyRunIdsByGen.set(gid, list);
        }
      }
    }
    return { busyRunIdsByGen, genNamesByRun, runs24hCount: distinctRunIds24h.size };
  }, [embeddedScheduleSummary, scheduleData]);

  const pendingSlots = useMemo<ScheduleSlotItem[]>(() => {
    if (embeddedScheduleSummary) {
      const rawSlots =
        embeddedScheduleSummary.nextSlots ??
        embeddedScheduleSummary.pendingSlots ??
        embeddedScheduleSummary.items ??
        [];
      return [...rawSlots]
        .filter((it) => it && (it.pending !== false || it.status === 'PENDING' || it.status === 'STARTING'))
        .sort((a, b) => (Date.parse(a.runAt || '') || 0) - (Date.parse(b.runAt || '') || 0));
    }
    const raw: ScheduleSlotItem[] = scheduleData?.items || [];
    return raw
      .filter((it) => Boolean(it?.pending) || it?.status === 'PENDING' || it?.status === 'STARTING')
      .sort((a, b) => (Date.parse(a.runAt || '') || 0) - (Date.parse(b.runAt || '') || 0));
  }, [embeddedScheduleSummary, scheduleData]);

  const pendingSlotsTotalCount =
    embeddedScheduleSummary?.pendingCount != null
      ? Number(embeddedScheduleSummary.pendingCount)
      : embeddedScheduleSummary?.totalPending != null
        ? Number(embeddedScheduleSummary.totalPending)
        : pendingSlots.length;

  const guardErrors = useMemo<ScheduleGuardItem[]>(() => {
    if (embeddedScheduleSummary) {
      if (Array.isArray(embeddedScheduleSummary.guardErrors)) {
        return embeddedScheduleSummary.guardErrors;
      }
      if (Array.isArray(embeddedScheduleSummary.guards)) {
        return embeddedScheduleSummary.guards.filter(
          (g) => Boolean(g?.enabled) && (g?.lastStatus === 'PROM_ERROR' || g?.lastStatus === 'SSH_ERROR')
        );
      }
      return [];
    }
    const raw: ScheduleGuardItem[] = scheduleData?.guards || [];
    return raw.filter(
      (g) => Boolean(g?.enabled) && (g?.lastStatus === 'PROM_ERROR' || g?.lastStatus === 'SSH_ERROR')
    );
  }, [embeddedScheduleSummary, scheduleData]);

  const lastRunsList: DashboardRunItem[] = data?.lastRuns ?? [];

  const recentRunsStats = useMemo(() => {
    let passCount = 0;
    let issueCount = 0;
    const cutoff24h = Date.now() - 24 * 3600 * 1000;
    let fallback24h = 0;
    for (const r of lastRunsList) {
      const outcome = classifyRunOutcome(r);
      if (outcome === 'issue') issueCount += 1;
      else if (outcome === 'success') passCount += 1;
      const ts = Date.parse(r.startedAt || r.queuedAt || '');
      if (Number.isFinite(ts) && ts >= cutoff24h) {
        fallback24h += 1;
      }
    }
    return { passCount, issueCount, fallback24h };
  }, [lastRunsList]);

  const handleRowNavigate = useCallback(
    (path: string) => {
      if (hasActiveTextSelection()) return;
      navigate(path);
    },
    [navigate]
  );

  const handleRowKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLElement>, path: string) => {
      if (e.target !== e.currentTarget) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        navigate(path);
      }
    },
    [navigate]
  );

  if (isLoading && !data) {
    return <Spinner label="Загрузка обзора стенда…" />;
  }

  if (!data) {
    const errMsg =
      dashboardError instanceof Error
        ? dashboardError.message
        : 'Не удалось получить данные телеметрии стенда';
    return (
      <div className="space-y-4">
        <PageHeader title="Обзор стенда" />
        <Card className="border-rose-200/95 dark:border-rose-500/35 p-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-start gap-3 min-w-0">
              <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-rose-50 text-rose-600 ring-1 ring-inset ring-rose-200 dark:bg-rose-500/15 dark:text-rose-300 dark:ring-rose-400/30">
                <AlertOctagon className="h-4.5 w-4.5" />
              </span>
              <div className="min-w-0">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Не удалось загрузить обзор стенда
                </h2>
                <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-300 break-words">{errMsg}</p>
              </div>
            </div>
            <Button
              variant="primary"
              size="sm"
              loading={dashboardFetching}
              onClick={handleManualRefresh}
              className="shrink-0"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Повторить загрузку
            </Button>
          </div>
        </Card>
      </div>
    );
  }

  const {
    summary = {},
    running = [],
    generators = [],
    problems = [],
    hot = [],
    drift = [],
    lastRuns = [],
  } = data;

  const missingFiles: DashboardScriptRef[] = summary.scriptsWithoutFiles || [];
  const totalGen = Number(summary.totalGenerators || 0);
  const onlineGen = Number(summary.onlineGenerators || 0);
  const busyGen = Number(summary.busyGenerators || 0);
  const freeGen = Math.max(0, onlineGen - busyGen);
  const unavailableGen = Math.max(0, totalGen - onlineGen);
  const problemsCount = Number(summary.problemsCount ?? problems.length);

  const activeExecutingRuns: DashboardRunItem[] = running.filter((r) => r.status !== 'QUEUED');
  const queuedRuns: DashboardRunItem[] = running.filter((r) => r.status === 'QUEUED');

  const peakActiveCpu: number | null = activeExecutingRuns.reduce<number | null>((acc, r) => {
    if (typeof r.maxCpu !== 'number') return acc;
    return acc === null ? r.maxCpu : Math.max(acc, r.maxCpu);
  }, null);

  const mainProm = promSources.find((s) => s.main) ?? null;
  const promNotConfigured = mainProm !== null && !mainProm.queryable;
  const isSchedulePaused = Boolean(
    embeddedScheduleSummary ? embeddedScheduleSummary.paused : scheduleData?.paused
  );
  const schedulePauseReason =
    (embeddedScheduleSummary ? embeddedScheduleSummary.pauseReason : scheduleData?.pauseReason) ?? null;
  const nextSlot = pendingSlots[0] || null;
  const totalQueueCount = queuedRuns.length + pendingSlotsTotalCount;

  const recentPassCount = recentRunsStats.passCount;
  const recentFailOrSlaCount = recentRunsStats.issueCount;

  const runs24hCount =
    embeddedScheduleSummary?.runs24hCount != null
      ? Number(embeddedScheduleSummary.runs24hCount)
      : scheduleData?.timeline
        ? timelineLookup.runs24hCount
        : recentRunsStats.fallback24h;

  const recentFailedRuns: DashboardRunItem[] = lastRuns.filter((r) => r.status === 'FAILED');

  // Дедупликация проблемных генераторов (недоступен / перегрев CPU / дрейф версий)
  type IssueGeneratorEntry = {
    id: number;
    name: string;
    reasons: { text: string; tone: 'danger' | 'warning' }[];
  };
  const issueGeneratorsMap = new Map<number, IssueGeneratorEntry>();
  const getIssueEntry = (g: { id: number; name: string }): IssueGeneratorEntry => {
    let entry = issueGeneratorsMap.get(g.id);
    if (!entry) {
      entry = { id: g.id, name: g.name, reasons: [] };
      issueGeneratorsMap.set(g.id, entry);
    }
    return entry;
  };
  for (const g of problems) {
    getIssueEntry(g).reasons.push({
      text: g.statusLabel || g.status || 'недоступен',
      tone: g.status === 'ERROR' ? 'danger' : 'warning',
    });
  }
  for (const g of hot) {
    getIssueEntry(g).reasons.push({ text: `CPU ${Math.round(g.cpu || 0)}%`, tone: 'danger' });
  }
  for (const g of drift) {
    const driftParts: string[] = [];
    if (g.agentDrift) driftParts.push(`агент ${g.agentVersion || '—'}`);
    if (g.k6Drift) driftParts.push(`k6 ${g.k6Version || '—'}`);
    getIssueEntry(g).reasons.push({
      text: driftParts.length > 0 ? `дрейф (${driftParts.join(', ')})` : 'расхождение версий',
      tone: 'warning',
    });
  }
  const issueGenerators: IssueGeneratorEntry[] = Array.from(issueGeneratorsMap.values());

  const hasOperationalDiagnostics =
    promNotConfigured ||
    guardErrors.length > 0 ||
    issueGenerators.length > 0 ||
    recentFailedRuns.length > 0;

  const standStatus: {
    tone: 'neutral' | 'success' | 'warning' | 'danger' | 'info';
    pulse: boolean;
    label: string;
  } =
    totalGen === 0
      ? { tone: 'neutral', pulse: false, label: 'Генераторы не настроены' }
      : onlineGen === 0
        ? { tone: 'danger', pulse: false, label: 'Нет генераторов в сети' }
        : activeExecutingRuns.length > 0
          ? { tone: 'info', pulse: true, label: `Идёт нагрузка (${activeExecutingRuns.length})` }
          : problemsCount > 0 || promNotConfigured
            ? { tone: 'warning', pulse: false, label: 'Стенд с предупреждениями' }
            : { tone: 'success', pulse: false, label: 'Стенд готов' };

  const isRefreshing = dashboardFetching || (shouldFetchScheduleFallback && scheduleFetching);
  const lastUpdatedTs = Math.max(
    dashboardUpdatedAt || 0,
    shouldFetchScheduleFallback ? scheduleUpdatedAt || 0 : 0
  );
  const lastUpdatedLabel = fmtTimeWithSec(lastUpdatedTs);
  const pollWarningMessage =
    dashboardIsError && dashboardError instanceof Error
      ? dashboardError.message
      : shouldFetchScheduleFallback && scheduleIsError && scheduleError instanceof Error
        ? scheduleError.message
        : dashboardIsError || (shouldFetchScheduleFallback && scheduleIsError)
          ? 'Потеряна связь при фоновом обновлении'
          : null;

  return (
    <div className="space-y-4">
      {/* 1. Компактная инженерная шапка со статусом стенда и ручным обновлением */}
      <PageHeader
        title="Обзор стенда"
        badge={
          <span className="inline-flex flex-wrap items-center gap-2 rounded-full border border-slate-200/90 bg-white px-2.5 py-0.5 text-xs font-medium text-slate-700 dark:border-[#243047] dark:bg-[#151d2c] dark:text-slate-200 tabular-nums">
            <span className="inline-flex items-center gap-1.5">
              <StatusDot tone={standStatus.tone} pulse={standStatus.pulse} />
              <span>{standStatus.label}</span>
            </span>
            <span className="text-slate-300 dark:text-slate-600">·</span>
            <span className="text-slate-500 dark:text-slate-400">
              {onlineGen}/{totalGen} в сети
            </span>
            {mainProm && (
              <>
                <span className="text-slate-300 dark:text-slate-600">·</span>
                {!mainProm.queryable && isAdmin ? (
                  <Link
                    to="/settings"
                    className="text-amber-600 hover:underline dark:text-amber-400"
                    title="Открыть настройки Prometheus"
                  >
                    Prometheus не настроен
                  </Link>
                ) : (
                  <span
                    className={
                      mainProm.queryable
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-amber-600 dark:text-amber-400'
                    }
                  >
                    Prometheus {mainProm.queryable ? 'ОК' : 'не настроен'}
                  </span>
                )}
              </>
            )}
          </span>
        }
        actions={
          <>
            <div className="inline-flex items-center gap-2">
              {lastUpdatedLabel && (
                <span
                  className="hidden sm:inline text-[11px] text-slate-400 dark:text-slate-500 tabular-nums"
                  title="Время последнего обновления данных стенда"
                >
                  Обновлено {lastUpdatedLabel}
                </span>
              )}
              <Button
                variant="outline"
                size="sm"
                onClick={handleManualRefresh}
                disabled={isRefreshing}
                title={
                  lastUpdatedLabel
                    ? `Обновить телеметрию стенда (последнее обновление в ${lastUpdatedLabel})`
                    : 'Обновить телеметрию стенда'
                }
              >
                <RefreshCw className={cn('h-3.5 w-3.5', isRefreshing && 'animate-spin text-indigo-600 dark:text-indigo-400')} />
                Обновить
              </Button>
            </div>
            <Link to="/schedule">
              <Button variant="outline" size="sm">
                <Calendar className="h-3.5 w-3.5" />
                Расписание
              </Button>
            </Link>
            {canEdit && (
              <Link to="/sandbox">
                <Button variant="outline" size="sm">
                  <Terminal className="h-3.5 w-3.5" />
                  Отладчик
                </Button>
              </Link>
            )}
            <Link to="/scripts">
              <Button variant="primary" size="sm">
                {canEdit ? (
                  <>
                    <Play className="h-3.5 w-3.5 fill-current" />
                    Запустить тест
                  </>
                ) : (
                  'Скрипты'
                )}
              </Button>
            </Link>
          </>
        }
      />

      {/* 2. Полоса интерактивных KPI-плиток телеметрии (0 тупиковых метрик) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <Link
          to="/runs"
          aria-label="Активные запуски — открыть журнал запусков"
          title="Перейти в журнал запусков"
          className="block group rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/45"
        >
          <KpiTile
            className="h-full transition-colors duration-150 group-hover:border-indigo-300 group-hover:bg-slate-50/45 group-hover:shadow-xs dark:group-hover:border-indigo-500/55 dark:group-hover:bg-[#151e30]"
            label="Активные запуски"
            tone={activeExecutingRuns.length > 0 ? 'success' : queuedRuns.length > 0 ? 'accent' : 'neutral'}
            activePulse={activeExecutingRuns.length > 0}
            value={activeExecutingRuns.length}
            rightSlot={
              <span className="inline-flex items-center gap-1">
                {peakActiveCpu !== null ? (
                  <Badge variant={peakActiveCpu > 80 ? 'danger' : 'info'}>
                    пик CPU {Math.round(peakActiveCpu)}%
                  </Badge>
                ) : (
                  <span className="text-[11px] font-medium text-slate-400 group-hover:text-indigo-600 dark:group-hover:text-indigo-400 transition-colors">
                    Журнал
                  </span>
                )}
                <ArrowUpRight className="h-3.5 w-3.5 text-slate-300 group-hover:text-indigo-600 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-focus-visible:text-indigo-600 dark:text-slate-600 dark:group-hover:text-indigo-400 transition-all shrink-0" />
              </span>
            }
            meta={
              <div className="flex items-center justify-between gap-2">
                <span>В очереди: {queuedRuns.length}</span>
                <span>Всего: {summary.runsCount ?? 0}</span>
              </div>
            }
          />
        </Link>

        <Link
          to="/generators"
          aria-label="Пул генераторов — открыть управление генераторами"
          title="Перейти к пулу генераторов"
          className="block group rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/45"
        >
          <KpiTile
            className="h-full transition-colors duration-150 group-hover:border-indigo-300 group-hover:bg-slate-50/45 group-hover:shadow-xs dark:group-hover:border-indigo-500/55 dark:group-hover:bg-[#151e30]"
            label="Пул генераторов"
            tone={
              totalGen === 0
                ? 'neutral'
                : problemsCount > 0
                  ? 'warning'
                  : onlineGen === totalGen
                    ? 'success'
                    : 'neutral'
            }
            value={
              <span className="inline-flex items-baseline gap-1">
                <span>{onlineGen}</span>
                <span className="text-base font-normal text-slate-400 dark:text-slate-500">/ {totalGen}</span>
              </span>
            }
            rightSlot={
              <span className="inline-flex items-center gap-1">
                <span className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400 tabular-nums">
                  {freeGen} своб.
                </span>
                <ArrowUpRight className="h-3.5 w-3.5 text-slate-300 group-hover:text-indigo-600 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-focus-visible:text-indigo-600 dark:text-slate-600 dark:group-hover:text-indigo-400 transition-all shrink-0" />
              </span>
            }
            meta={
              <div className="space-y-1.5 pt-0.5">
                <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-[#1c263a]">
                  {totalGen > 0 && freeGen > 0 && (
                    <div
                      className="h-full bg-emerald-500"
                      style={{ width: `${(freeGen / totalGen) * 100}%` }}
                      title={`Свободны: ${freeGen}`}
                    />
                  )}
                  {totalGen > 0 && busyGen > 0 && (
                    <div
                      className="h-full bg-indigo-500"
                      style={{ width: `${(busyGen / totalGen) * 100}%` }}
                      title={`Заняты: ${busyGen}`}
                    />
                  )}
                  {totalGen > 0 && unavailableGen > 0 && (
                    <div
                      className="h-full bg-rose-400/85 dark:bg-rose-500/75"
                      style={{ width: `${(unavailableGen / totalGen) * 100}%` }}
                      title={`Недоступны или на обслуживании: ${unavailableGen}`}
                    />
                  )}
                </div>
                <div className="flex items-center justify-between text-[11px]">
                  <span>Занято: {busyGen}</span>
                  <span className={problemsCount > 0 ? 'text-amber-600 dark:text-amber-400 font-medium' : ''}>
                    Ошибки/оффлайн: {problemsCount}
                  </span>
                </div>
              </div>
            }
          />
        </Link>

        <Link
          to="/schedule"
          aria-label="Очередь и расписание — открыть расписание запусков"
          title="Перейти в очередь и расписание"
          className="block group rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/45"
        >
          <KpiTile
            className="h-full transition-colors duration-150 group-hover:border-indigo-300 group-hover:bg-slate-50/45 group-hover:shadow-xs dark:group-hover:border-indigo-500/55 dark:group-hover:bg-[#151e30]"
            label="Очередь и расписание"
            tone={
              isSchedulePaused || guardErrors.length > 0
                ? 'warning'
                : totalQueueCount > 0
                  ? 'accent'
                  : 'neutral'
            }
            value={totalQueueCount}
            rightSlot={
              <span className="inline-flex items-center gap-1">
                {isSchedulePaused ? (
                  <Badge variant="warning" dot>
                    Пауза
                  </Badge>
                ) : guardErrors.length > 0 ? (
                  <Badge variant="danger" dot>
                    Guard ({guardErrors.length})
                  </Badge>
                ) : nextSlot?.runAt ? (
                  <span className="text-[11px] font-medium text-indigo-600 dark:text-indigo-300 tabular-nums">
                    {fmtShortDate(nextSlot.runAt)}
                  </span>
                ) : (
                  <span className="text-[11px] text-slate-400 group-hover:text-indigo-600 dark:group-hover:text-indigo-400 transition-colors">
                    Пусто
                  </span>
                )}
                <ArrowUpRight className="h-3.5 w-3.5 text-slate-300 group-hover:text-indigo-600 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-focus-visible:text-indigo-600 dark:text-slate-600 dark:group-hover:text-indigo-400 transition-all shrink-0" />
              </span>
            }
            meta={
              isSchedulePaused ? (
                <span
                  className="text-amber-700 dark:text-amber-300 truncate block"
                  title={schedulePauseReason || undefined}
                >
                  Очередь на паузе{schedulePauseReason ? ` · ${schedulePauseReason}` : ''}
                </span>
              ) : guardErrors.length > 0 ? (
                <span className="text-rose-600 dark:text-rose-300 truncate block">
                  Сбой проверки: {guardErrors[0].name}
                </span>
              ) : nextSlot ? (
                <span className="truncate block">
                  След.: {nextSlot.scriptName}
                  {nextSlot.profileName ? ` · ${nextSlot.profileName}` : ''}
                </span>
              ) : queuedRuns.length > 0 ? (
                <span>Ожидают генераторы: {queuedRuns.length}</span>
              ) : (
                <span>Запланированных слотов нет</span>
              )
            }
          />
        </Link>

        <Link
          to="/scripts"
          aria-label="Скрипты и SLA — открыть каталог скриптов"
          title="Перейти в каталог нагрузочных скриптов"
          className="block group rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/45"
        >
          <KpiTile
            className="h-full transition-colors duration-150 group-hover:border-indigo-300 group-hover:bg-slate-50/45 group-hover:shadow-xs dark:group-hover:border-indigo-500/55 dark:group-hover:bg-[#151e30]"
            label="Скрипты и SLA"
            tone={missingFiles.length > 0 ? 'danger' : recentFailOrSlaCount > 0 ? 'warning' : 'neutral'}
            value={summary.scriptsCount ?? 0}
            rightSlot={
              <span className="inline-flex items-center gap-1">
                <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400 tabular-nums">
                  за 24ч: {runs24hCount}
                </span>
                <ArrowUpRight className="h-3.5 w-3.5 text-slate-300 group-hover:text-indigo-600 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-focus-visible:text-indigo-600 dark:text-slate-600 dark:group-hover:text-indigo-400 transition-all shrink-0" />
              </span>
            }
            meta={
              recentPassCount + recentFailOrSlaCount > 0 ? (
                <div className="space-y-1.5 pt-0.5">
                  <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-[#1c263a]">
                    {recentPassCount > 0 && (
                      <div
                        className="h-full bg-emerald-500"
                        style={{
                          width: `${(recentPassCount / (recentPassCount + recentFailOrSlaCount)) * 100}%`,
                        }}
                      />
                    )}
                    {recentFailOrSlaCount > 0 && (
                      <div
                        className="h-full bg-rose-500"
                        style={{
                          width: `${(recentFailOrSlaCount / (recentPassCount + recentFailOrSlaCount)) * 100}%`,
                        }}
                      />
                    )}
                  </div>
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                      В норме: {recentPassCount}
                    </span>
                    <span
                      className={
                        recentFailOrSlaCount > 0
                          ? 'text-rose-600 dark:text-rose-400 font-medium'
                          : 'text-slate-400'
                      }
                    >
                      Сбои / SLA: {recentFailOrSlaCount}
                    </span>
                  </div>
                </div>
              ) : (
                <span>Сценариев в каталоге: {summary.scriptsCount ?? 0}</span>
              )
            }
          />
        </Link>
      </div>

      {/* 3A. Компактная полоса ошибок действий, фонового опроса, блокеров и диагностики */}
      {(actionError !== null ||
        pollWarningMessage !== null ||
        missingFiles.length > 0 ||
        hasOperationalDiagnostics) && (
        <div className="space-y-2">
          {actionError && (
            <div
              role="alert"
              className="rounded-lg border border-rose-300/95 bg-rose-50/90 px-3.5 py-2 text-xs text-rose-950 dark:border-rose-500/45 dark:bg-rose-500/15 dark:text-rose-100 flex flex-wrap items-center justify-between gap-2"
            >
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
                <AlertOctagon className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400 shrink-0" />
                <span className="font-semibold">{actionError.title}:</span>
                <span className="text-rose-800 dark:text-rose-200 break-words">{actionError.message}</span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0 ml-auto">
                <Button variant="outline" size="xs" onClick={actionError.onRetry}>
                  <RotateCw className="h-3 w-3" />
                  {actionError.retryLabel}
                </Button>
                <button
                  type="button"
                  onClick={() => setActionError(null)}
                  aria-label="Скрыть уведомление об ошибке"
                  title="Закрыть"
                  className="rounded-md p-1 text-rose-600 hover:bg-rose-100 dark:text-rose-300 dark:hover:bg-rose-500/25 cursor-pointer transition-colors"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {pollWarningMessage && (
            <div
              role="status"
              className="rounded-lg border border-amber-200/95 bg-amber-50/75 px-3.5 py-2 text-xs text-amber-950 dark:border-amber-500/35 dark:bg-amber-500/10 dark:text-amber-100 flex flex-wrap items-center justify-between gap-2"
            >
              <div className="flex items-center gap-2 min-w-0">
                <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                <span className="truncate">
                  Фоновое обновление временно недоступно ({pollWarningMessage}). Показаны последние полученные данные.
                </span>
              </div>
              <Button variant="outline" size="xs" loading={isRefreshing} onClick={handleManualRefresh}>
                <RefreshCw className="h-3 w-3" />
                Повторить
              </Button>
            </div>
          )}

          {missingFiles.length > 0 && (
            <div className="rounded-lg border border-rose-200/95 bg-rose-50/75 px-3.5 py-2 text-xs text-rose-900 dark:border-rose-500/35 dark:bg-rose-500/10 dark:text-rose-200 flex flex-wrap items-center gap-x-2 gap-y-1">
              <AlertOctagon className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400 shrink-0" />
              <span className="font-semibold">Отсутствуют файлы скриптов ({missingFiles.length}):</span>
              <span className="min-w-0 truncate">
                {missingFiles.slice(0, 6).map((s, idx) => (
                  <React.Fragment key={s.id}>
                    {idx > 0 && ', '}
                    <Link to={`/scripts/${s.id}`} className="underline font-medium hover:text-rose-700">
                      {s.name}
                    </Link>
                  </React.Fragment>
                ))}
                {missingFiles.length > 6 && ` (+${missingFiles.length - 6})`}
              </span>
              {summary.storagePath && (
                <code className="ml-auto font-mono text-[11px] rounded bg-rose-100/90 dark:bg-rose-500/20 px-1.5 py-0.5">
                  {summary.storagePath}
                </code>
              )}
            </div>
          )}

          {hasOperationalDiagnostics && (
            <div className="rounded-lg border border-amber-200/95 bg-amber-50/65 px-3.5 py-2 text-xs text-amber-950 dark:border-amber-500/35 dark:bg-amber-500/10 dark:text-amber-100">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <span className="inline-flex items-center gap-1.5 font-semibold text-amber-800 dark:text-amber-300">
                  <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                  Диагностика:
                </span>

                {promNotConfigured && (
                  <span className="inline-flex items-center gap-1.5">
                    <span>Prometheus не настроен</span>
                    {isAdmin && (
                      <Link
                        to="/settings"
                        className="font-semibold text-indigo-700 dark:text-indigo-300 hover:underline"
                      >
                        Настройки →
                      </Link>
                    )}
                  </span>
                )}

                {guardErrors.length > 0 && (
                  <span className="inline-flex items-center gap-1.5 text-rose-700 dark:text-rose-300">
                    <span>
                      Автопроверка «{guardErrors[0].name}»: {guardErrors[0].lastStatusTitle || 'ошибка'}
                      {guardErrors.length > 1 ? ` (+${guardErrors.length - 1})` : ''}
                    </span>
                    <Link to="/schedule" className="font-semibold underline">
                      Проверить
                    </Link>
                  </span>
                )}

                {problems.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setAttnOpen((v) => !v)}
                    className="hover:underline cursor-pointer text-left"
                  >
                    {pluralGenWarning(problems.length)}
                  </button>
                )}

                {hot.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setAttnOpen((v) => !v)}
                    className="text-rose-700 dark:text-rose-300 font-medium hover:underline cursor-pointer"
                  >
                    CPU &gt; 80%: {hot.length}
                  </button>
                )}

                {drift.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setAttnOpen((v) => !v)}
                    className="hover:underline cursor-pointer"
                  >
                    Дрейф версий агента/k6: {drift.length}
                  </button>
                )}

                {recentFailedRuns.length > 0 && (
                  <span className="inline-flex items-center gap-1">
                    <span>Сбой прогона</span>
                    <Link
                      to={`/runs/${recentFailedRuns[0].id}`}
                      className="font-mono font-semibold text-rose-700 dark:text-rose-300 underline"
                    >
                      #{recentFailedRuns[0].id}
                    </Link>
                    <span className="text-slate-600 dark:text-slate-300 truncate max-w-[180px]">
                      ({recentFailedRuns[0].scriptName})
                    </span>
                    {recentFailedRuns.length > 1 && <span>+{recentFailedRuns.length - 1}</span>}
                  </span>
                )}

                <div className="ml-auto flex items-center gap-2">
                  {issueGenerators.length > 0 && (
                    <button
                      type="button"
                      aria-expanded={attnOpen}
                      onClick={() => setAttnOpen((v) => !v)}
                      className="inline-flex items-center gap-1 font-medium text-amber-800 dark:text-amber-200 hover:underline cursor-pointer"
                    >
                      Генераторы ({issueGenerators.length})
                      <ChevronDown className={cn('h-3 w-3 transition-transform', attnOpen && 'rotate-180')} />
                    </button>
                  )}
                  {drift.length > 0 && canEdit && (
                    <Link
                      to="/deployments"
                      className="font-medium text-indigo-700 dark:text-indigo-300 hover:underline"
                    >
                      Обновить агенты →
                    </Link>
                  )}
                </div>
              </div>

              {attnOpen && issueGenerators.length > 0 && (
                <div className="mt-2 pt-2 border-t border-amber-200/80 dark:border-amber-500/25 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-1.5">
                  {issueGenerators.map((g) => {
                    const hasDanger = g.reasons.some((reason) => reason.tone === 'danger');
                    return (
                      <Link
                        key={g.id}
                        to={`/generators/${g.id}`}
                        className="flex items-center justify-between gap-2 rounded-md border border-amber-200/70 bg-white/70 px-2.5 py-1 hover:border-indigo-300 hover:bg-white dark:border-amber-500/25 dark:bg-[#141c2b] dark:hover:border-indigo-400/50 dark:hover:bg-[#1a2438] transition-colors min-w-0"
                      >
                        <span className="inline-flex items-center gap-1.5 min-w-0">
                          <StatusDot tone={hasDanger ? 'danger' : 'warning'} />
                          <span className="font-semibold text-indigo-700 dark:text-indigo-300 truncate">
                            {g.name}
                          </span>
                        </span>
                        <span
                          className={cn(
                            'truncate text-[11px]',
                            hasDanger
                              ? 'text-rose-700 dark:text-rose-300 font-medium'
                              : 'text-slate-600 dark:text-slate-300'
                          )}
                        >
                          {g.reasons.map((r) => r.text).join(' · ')}
                        </span>
                      </Link>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* 3B. Живая панель активных и ожидающих прогонов */}
      <ActiveRunsSection
        running={running}
        activeExecutingCount={activeExecutingRuns.length}
        freeGen={freeGen}
        totalGen={totalGen}
        canEdit={canEdit}
        genNamesByRun={timelineLookup.genNamesByRun}
        stoppingIds={stoppingIds}
        onRowNavigate={handleRowNavigate}
        onRowKeyDown={handleRowKeyDown}
        onStopRun={handleStopRun}
      />

      {/* 3C. Двухколоночное рабочее пространство 8 / 4 */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* Левая колонка: Последние запуски с быстрым фильтром и поиском */}
        <div className="lg:col-span-8">
          <RecentRunsTable
            lastRuns={lastRuns}
            totalRunsCount={summary.runsCount ?? lastRuns.length}
            recentPassCount={recentPassCount}
            recentFailOrSlaCount={recentFailOrSlaCount}
            canEdit={canEdit}
            requeueingIds={requeueingIds}
            onRowNavigate={handleRowNavigate}
            onRowKeyDown={handleRowKeyDown}
            onRequeue={handleRequeueRun}
            onConfigureRun={handleConfigureRun}
          />
        </div>

        {/* Правая колонка: Состояние генераторов + Ближайшие слоты расписания */}
        <div className="lg:col-span-4 space-y-4">
          <GeneratorsStrip
            generators={generators}
            onlineGen={onlineGen}
            totalGen={totalGen}
            isAdmin={isAdmin}
            busyRunIdsByGen={timelineLookup.busyRunIdsByGen}
            onRowNavigate={handleRowNavigate}
            onRowKeyDown={handleRowKeyDown}
          />

          <UpcomingScheduleCard
            isSchedulePaused={isSchedulePaused}
            isScheduleInitialLoading={shouldFetchScheduleFallback && scheduleLoading && !scheduleData}
            pendingSlots={pendingSlots}
            pendingTotalCount={pendingSlotsTotalCount}
            canEdit={canEdit}
            onRowNavigate={handleRowNavigate}
            onRowKeyDown={handleRowKeyDown}
          />
        </div>
      </div>
    </div>
  );
}
