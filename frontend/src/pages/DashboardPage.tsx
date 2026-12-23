import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  AlertOctagon,
  AlertTriangle,
  ArrowRight,
  Calendar,
  ChevronDown,
  ChevronsDown,
  ChevronsUp,
  Play,
  Plus,
  RotateCw,
  Square,
  Terminal,
} from 'lucide-react';
import { apiFetch } from '@/lib/api';
import {
  Badge,
  Button,
  Card,
  CardHeader,
  EmptyState,
  KpiTile,
  PageHeader,
  Spinner,
  StatusDot,
} from '@/components/ui/primitives';
import { useConfirm } from '@/components/ui/ConfirmContext';
import { usePromSources } from '@/components/ui/PromSourceSelect';
import { useAuth } from '@/context/AuthContext';
import {
  cn,
  conclusionVariant,
  fmtClockTime,
  fmtDurationSec,
  fmtShortDate,
  runStatusMeta,
} from '@/lib/utils';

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

function fmtRunDur(startedAt?: string | null, finishedAt?: string | null): string {
  if (!startedAt) return '—';
  const startMs = new Date(startedAt).getTime();
  if (Number.isNaN(startMs)) return '—';
  if (!finishedAt) {
    const liveSec = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
    return `${fmtDurationSec(liveSec)}…`;
  }
  const endMs = new Date(finishedAt).getTime();
  if (Number.isNaN(endMs) || endMs < startMs) return '—';
  return fmtDurationSec(Math.floor((endMs - startMs) / 1000));
}

function fmtCountdownShort(runAt?: string | null): string {
  if (!runAt) return '';
  const diffSec = Math.floor((new Date(runAt).getTime() - Date.now()) / 1000);
  if (Number.isNaN(diffSec)) return '';
  if (diffSec <= 5) return 'сейчас';
  if (diffSec < 60) return `через ${diffSec} с`;
  const m = Math.floor(diffSec / 60);
  if (m < 60) return `через ${m} мин`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm > 0 ? `через ${h} ч ${rm} мин` : `через ${h} ч`;
}

function RequeueSplitButton({
  runId,
  onRequeue,
  pending,
}: {
  runId: number;
  onRequeue: (runId: number, pos: 'front' | 'back') => void;
  pending: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const updatePosition = () => {
      if (!ref.current) return;
      const rect = ref.current.getBoundingClientRect();
      const menuWidth = 248;
      const menuHeight = 76;
      const spaceBelow = window.innerHeight - rect.bottom;
      const top = spaceBelow >= menuHeight + 8 ? rect.bottom + 4 : Math.max(8, rect.top - menuHeight - 4);
      const left = Math.max(8, Math.min(window.innerWidth - menuWidth - 8, rect.right - menuWidth));
      setMenuPos({ top, left });
    };
    updatePosition();
    const onDoc = (e: MouseEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onScrollOrResize = () => updatePosition();
    document.addEventListener('mousedown', onDoc);
    window.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScrollOrResize, true);
    window.addEventListener('resize', onScrollOrResize);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScrollOrResize, true);
      window.removeEventListener('resize', onScrollOrResize);
    };
  }, [open]);

  return (
    <div ref={ref} className="relative inline-flex" onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        disabled={pending}
        onClick={() => onRequeue(runId, 'back')}
        title="Повторить в конец очереди"
        className="inline-flex items-center justify-center h-6.5 px-1.5 rounded-l-md border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 hover:text-indigo-600 hover:border-slate-300 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-300 dark:hover:bg-[#1d273b] dark:hover:text-indigo-300 text-xs cursor-pointer disabled:opacity-50 transition-colors"
      >
        <RotateCw className={cn('h-3 w-3', pending && 'animate-spin')} />
      </button>
      <button
        type="button"
        disabled={pending}
        onClick={() => setOpen((v) => !v)}
        aria-label="Выбрать позицию в очереди"
        className="inline-flex items-center justify-center h-6.5 px-1 rounded-r-md border border-l-0 border-slate-200 bg-white text-slate-500 hover:bg-slate-50 hover:text-indigo-600 hover:border-slate-300 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-400 dark:hover:bg-[#1d273b] dark:hover:text-indigo-300 text-xs cursor-pointer disabled:opacity-50 transition-colors"
      >
        <ChevronDown className="h-3 w-3" />
      </button>
      {open &&
        menuPos &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={menuRef}
            style={{ top: menuPos.top, left: menuPos.left }}
            onClick={(e) => e.stopPropagation()}
            className="fixed z-50 w-62 rounded-lg border border-slate-200 dark:border-[#32405f] bg-white dark:bg-[#161d2c] py-1 shadow-xl text-left"
          >
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onRequeue(runId, 'front');
              }}
              className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-[#222d44] cursor-pointer"
            >
              <ChevronsUp className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
              В начало очереди (после текущего)
            </button>
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onRequeue(runId, 'back');
              }}
              className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-[#222d44] cursor-pointer"
            >
              <ChevronsDown className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
              В конец очереди
            </button>
          </div>,
          document.body
        )}
    </div>
  );
}

export function DashboardPage() {
  const { isAdmin, canEdit } = useAuth();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [attnOpen, setAttnOpen] = useState(false);
  const [requeueingIds, setRequeueingIds] = useState<Set<number>>(new Set());
  const [stoppingIds, setStoppingIds] = useState<Set<number>>(new Set());

  const { sources: promSources } = usePromSources();

  const { data, isLoading } = useQuery({
    queryKey: ['dashboard'],
    queryFn: () => apiFetch('/api/v1/dashboard'),
    refetchInterval: (query) => {
      const d = query.state.data as any;
      const hasActive =
        (d?.running?.length || 0) > 0 ||
        (d?.generators || []).some((g: any) => Boolean(g.busy));
      return hasActive ? 5000 : 25_000;
    },
    refetchIntervalInBackground: false,
  });

  const { data: scheduleData, isLoading: scheduleLoading } = useQuery({
    queryKey: ['schedule'],
    queryFn: () => apiFetch('/api/v1/schedule'),
    refetchInterval: (query) => {
      const d = query.state.data as any;
      const hasActive =
        (d?.activeRuns?.length || 0) > 0 ||
        (d?.items || []).some((i: any) => i.pending || i.status === 'STARTING');
      return hasActive ? 8000 : 25_000;
    },
    refetchIntervalInBackground: false,
  });

  const requeueMut = useMutation({
    mutationFn: ({ runId, position }: { runId: number; position: 'front' | 'back' }) =>
      apiFetch(`/api/v1/runs/${runId}/requeue`, { method: 'POST', body: { position } }),
    onMutate: ({ runId }) => {
      setRequeueingIds((prev) => {
        const next = new Set(prev);
        next.add(runId);
        return next;
      });
    },
    onSuccess: (res: any) => {
      toast.success(res?.message || 'Прогон добавлен в очередь', {
        action: { label: 'Расписание', onClick: () => navigate('/schedule') },
      });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
      qc.invalidateQueries({ queryKey: ['schedule'] });
    },
    onError: (err: Error) => toast.error(err.message),
    onSettled: (_data, _err, vars) => {
      setRequeueingIds((prev) => {
        const next = new Set(prev);
        next.delete(vars.runId);
        return next;
      });
    },
  });

  const stopRunMut = useMutation({
    mutationFn: (runId: number) => apiFetch(`/api/v1/runs/${runId}/stop`, { method: 'POST' }),
    onMutate: (runId) => {
      setStoppingIds((prev) => {
        const next = new Set(prev);
        next.add(runId);
        return next;
      });
    },
    onSuccess: (_res, runId) => {
      toast.success(`Запрошена остановка прогона #${runId}`);
      qc.invalidateQueries({ queryKey: ['dashboard'] });
      qc.invalidateQueries({ queryKey: ['schedule'] });
      qc.invalidateQueries({ queryKey: ['runs'] });
    },
    onError: (err: Error) => toast.error(err.message),
    onSettled: (_data, _err, runId) => {
      setStoppingIds((prev) => {
        const next = new Set(prev);
        next.delete(runId);
        return next;
      });
    },
  });

  const timelineLookup = useMemo(() => {
    const busyRunIdsByGen = new Map<number, number[]>();
    const genNamesByRun = new Map<number, string>();
    const distinctRunIds24h = new Set<number>();
    const bars: any[] = scheduleData?.timeline?.bars || [];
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
  }, [scheduleData]);

  const pendingSlots = useMemo(() => {
    const raw: any[] = scheduleData?.items || [];
    return raw
      .filter((it) => Boolean(it?.pending) || it?.status === 'PENDING' || it?.status === 'STARTING')
      .sort((a, b) => new Date(a.runAt || 0).getTime() - new Date(b.runAt || 0).getTime());
  }, [scheduleData]);

  const guardErrors = useMemo(() => {
    const raw: any[] = scheduleData?.guards || [];
    return raw.filter(
      (g) => Boolean(g?.enabled) && (g?.lastStatus === 'PROM_ERROR' || g?.lastStatus === 'SSH_ERROR')
    );
  }, [scheduleData]);

  if (isLoading || !data) {
    return <Spinner label="Загрузка обзора стенда…" />;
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

  const missingFiles: { id: number; name: string }[] = summary.scriptsWithoutFiles || [];
  const totalGen = Number(summary.totalGenerators || 0);
  const onlineGen = Number(summary.onlineGenerators || 0);
  const busyGen = Number(summary.busyGenerators || 0);
  const freeGen = Math.max(0, onlineGen - busyGen);
  const unavailableGen = Math.max(0, totalGen - onlineGen);
  const problemsCount = Number(summary.problemsCount ?? problems.length);

  const activeExecutingRuns: any[] = running.filter((r: any) => r.status !== 'QUEUED');
  const queuedRuns: any[] = running.filter((r: any) => r.status === 'QUEUED');

  const peakActiveCpu: number | null = activeExecutingRuns.reduce((acc: number | null, r: any) => {
    if (typeof r.maxCpu !== 'number') return acc;
    return acc === null ? r.maxCpu : Math.max(acc, r.maxCpu);
  }, null);

  const mainProm = promSources.find((s) => s.main) ?? null;
  const promNotConfigured = mainProm !== null && !mainProm.queryable;
  const isSchedulePaused = Boolean(scheduleData?.paused);
  const nextSlot = pendingSlots[0] || null;
  const totalQueueCount = queuedRuns.length + pendingSlots.length;

  // Сводка SLA и итогов по последним завершённым прогонам
  const terminalLastRuns: any[] = lastRuns.filter(
    (r: any) => !['QUEUED', 'PREPARING', 'RUNNING', 'STOPPING'].includes(String(r.status || ''))
  );
  let recentPassCount = 0;
  let recentFailOrSlaCount = 0;
  for (const r of terminalLastRuns) {
    const cv = conclusionVariant(r.conclusion);
    const isStopped = ['STOPPED', 'CANCELLED', 'ABORTED'].includes(String(r.status || ''));
    if (r.status === 'FAILED' || r.thresholdsFailed || r.degraded || cv === 'danger' || cv === 'warning') {
      recentFailOrSlaCount += 1;
    } else if (!isStopped && (r.status === 'FINISHED' || r.status === 'SUCCEEDED' || cv === 'success')) {
      recentPassCount += 1;
    }
  }

  const fallback24h = lastRuns.filter((r: any) => {
    const ts = new Date(r.startedAt || r.queuedAt || 0).getTime();
    return Number.isFinite(ts) && Date.now() - ts <= 24 * 3600 * 1000;
  }).length;
  const runs24hCount = scheduleData?.timeline ? timelineLookup.runs24hCount : fallback24h;

  const recentFailedRuns: any[] = lastRuns.filter((r: any) => r.status === 'FAILED');

  // Дедупликация проблемных генераторов (недоступен / перегрев CPU / дрейф версий)
  type IssueGeneratorEntry = { id: number; name: string; reasons: { text: string; tone: 'danger' | 'warning' }[] };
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
  const issueGenerators = Array.from(issueGeneratorsMap.values());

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

  const handleStopRun = async (e: React.MouseEvent, r: any) => {
    e.stopPropagation();
    const isQueued = r.status === 'QUEUED';
    const ok = await confirm({
      title: isQueued ? `Отменить запуск #${r.id}?` : `Остановить прогон #${r.id}?`,
      message: isQueued
        ? `Прогон «${r.scriptName}» будет снят с ожидания генераторов.`
        : `Нагрузочный тест «${r.scriptName}» будет принудительно остановлен на всех генераторах.`,
      confirmText: isQueued ? 'Снять из очереди' : 'Остановить тест',
      variant: 'danger',
    });
    if (!ok) return;
    stopRunMut.mutate(Number(r.id));
  };

  return (
    <div className="space-y-4">
      {/* 1. Компактная инженерная шапка со статусом стенда */}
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
                <span
                  className={
                    mainProm.queryable
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-amber-600 dark:text-amber-400'
                  }
                >
                  Prometheus {mainProm.queryable ? 'ОК' : 'не настроен'}
                </span>
              </>
            )}
          </span>
        }
        actions={
          <>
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

      {/* 2. Полоса KPI телеметрии */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <Link to="/runs" className="block group">
          <KpiTile
            className="h-full group-hover:border-indigo-300 dark:group-hover:border-indigo-500/50"
            label="Активные запуски"
            tone={activeExecutingRuns.length > 0 ? 'success' : queuedRuns.length > 0 ? 'accent' : 'neutral'}
            activePulse={activeExecutingRuns.length > 0}
            value={activeExecutingRuns.length}
            rightSlot={
              peakActiveCpu !== null ? (
                <Badge variant={peakActiveCpu > 80 ? 'danger' : 'info'}>
                  пик CPU {Math.round(peakActiveCpu)}%
                </Badge>
              ) : (
                <span className="text-[11px] font-medium text-slate-400 group-hover:text-indigo-600 dark:group-hover:text-indigo-400 transition-colors">
                  Журнал →
                </span>
              )
            }
            meta={
              <div className="flex items-center justify-between gap-2">
                <span>В очереди: {queuedRuns.length}</span>
                <span>Всего: {summary.runsCount ?? 0}</span>
              </div>
            }
          />
        </Link>

        <Link to="/generators" className="block group">
          <KpiTile
            className="h-full group-hover:border-indigo-300 dark:group-hover:border-indigo-500/50"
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
              <span className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400 tabular-nums">
                {freeGen} своб.
              </span>
            }
            meta={
              <div className="space-y-1.5 pt-0.5">
                <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-[#1c263a]">
                  {totalGen > 0 && freeGen > 0 && (
                    <div
                      className="h-full bg-emerald-500 transition-all"
                      style={{ width: `${(freeGen / totalGen) * 100}%` }}
                      title={`Свободны: ${freeGen}`}
                    />
                  )}
                  {totalGen > 0 && busyGen > 0 && (
                    <div
                      className="h-full bg-indigo-500 transition-all"
                      style={{ width: `${(busyGen / totalGen) * 100}%` }}
                      title={`Заняты: ${busyGen}`}
                    />
                  )}
                  {totalGen > 0 && unavailableGen > 0 && (
                    <div
                      className="h-full bg-rose-400/85 dark:bg-rose-500/75 transition-all"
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

        <Link to="/schedule" className="block group">
          <KpiTile
            className="h-full group-hover:border-indigo-300 dark:group-hover:border-indigo-500/50"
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
              isSchedulePaused ? (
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
                <span className="text-[11px] text-slate-400">Пусто</span>
              )
            }
            meta={
              isSchedulePaused ? (
                <span
                  className="text-amber-700 dark:text-amber-300 truncate block"
                  title={scheduleData?.pauseReason || undefined}
                >
                  Очередь на паузе{scheduleData?.pauseReason ? ` · ${scheduleData.pauseReason}` : ''}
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

        <Link to="/scripts" className="block group">
          <KpiTile
            className="h-full group-hover:border-indigo-300 dark:group-hover:border-indigo-500/50"
            label="Скрипты и SLA"
            tone={missingFiles.length > 0 ? 'danger' : recentFailOrSlaCount > 0 ? 'warning' : 'neutral'}
            value={summary.scriptsCount ?? 0}
            rightSlot={
              <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400 tabular-nums">
                за 24ч: {runs24hCount}
              </span>
            }
            meta={
              recentPassCount + recentFailOrSlaCount > 0 ? (
                <div className="space-y-1.5 pt-0.5">
                  <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-[#1c263a]">
                    {recentPassCount > 0 && (
                      <div
                        className="h-full bg-emerald-500 transition-all"
                        style={{
                          width: `${(recentPassCount / (recentPassCount + recentFailOrSlaCount)) * 100}%`,
                        }}
                      />
                    )}
                    {recentFailOrSlaCount > 0 && (
                      <div
                        className="h-full bg-rose-500 transition-all"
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

      {/* 3A. Компактная полоса блокеров и диагностики (показывается только при реальных отклонениях) */}
      {(missingFiles.length > 0 || hasOperationalDiagnostics) && (
        <div className="space-y-2">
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
                      <Link to="/settings" className="font-semibold text-indigo-700 dark:text-indigo-300 hover:underline">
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

                {problems.length > 0 && <span>{pluralGenWarning(problems.length)}</span>}

                {hot.length > 0 && (
                  <span className="text-rose-700 dark:text-rose-300 font-medium">
                    CPU &gt; 80%: {hot.length}
                  </span>
                )}

                {drift.length > 0 && (
                  <span>
                    Дрейф версий агента/k6: {drift.length}
                  </span>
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
                      onClick={() => setAttnOpen((v) => !v)}
                      className="inline-flex items-center gap-1 font-medium text-amber-800 dark:text-amber-200 hover:underline cursor-pointer"
                    >
                      Генераторы ({issueGenerators.length})
                      <ChevronDown className={cn('h-3 w-3 transition-transform', attnOpen && 'rotate-180')} />
                    </button>
                  )}
                  {drift.length > 0 && canEdit && (
                    <Link to="/deployments" className="font-medium text-indigo-700 dark:text-indigo-300 hover:underline">
                      Обновить агенты →
                    </Link>
                  )}
                </div>
              </div>

              {attnOpen && issueGenerators.length > 0 && (
                <div className="mt-2 pt-2 border-t border-amber-200/80 dark:border-amber-500/25 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-1.5">
                  {issueGenerators.map((g) => (
                    <div key={g.id} className="flex items-center gap-1.5 min-w-0">
                      <Link
                        to={`/generators/${g.id}`}
                        className="font-semibold text-indigo-700 dark:text-indigo-300 hover:underline truncate"
                      >
                        {g.name}
                      </Link>
                      <span className="text-slate-400">—</span>
                      <span className="truncate text-slate-700 dark:text-slate-300">
                        {g.reasons.map((r) => r.text).join(' · ')}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* 3B. Живая панель активных и ожидающих прогонов (или компактная однострочная плашка простоя) */}
      {running.length === 0 ? (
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
      ) : (
        <Card className="border-indigo-200/90 dark:border-indigo-500/35 overflow-hidden">
          <CardHeader className="bg-indigo-50/35 dark:bg-indigo-500/8">
            <div className="flex items-center gap-2 min-w-0">
              <StatusDot
                tone={activeExecutingRuns.length > 0 ? 'success' : 'info'}
                pulse={activeExecutingRuns.length > 0}
              />
              <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-800 dark:text-slate-100">
                Активные и ожидающие прогоны
              </h2>
              <Badge variant={activeExecutingRuns.length > 0 ? 'success' : 'info'}>{running.length}</Badge>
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
            {running.map((r: any) => {
              const meta = runStatusMeta(r.status, r.thresholdsFailed);
              const pct = Math.min(100, Math.max(0, Number(r.progressPct || 0)));
              const targetGenNames = timelineLookup.genNamesByRun.get(Number(r.id));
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
                  key={r.id}
                  onClick={() => navigate(`/runs/${r.id}`)}
                  className="px-4 py-3 hover:bg-slate-50/80 dark:hover:bg-[#161f31] cursor-pointer transition-colors flex flex-col md:flex-row md:items-center justify-between gap-3"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Link
                        to={`/runs/${r.id}`}
                        onClick={(e) => e.stopPropagation()}
                        className="font-mono text-xs font-semibold text-indigo-600 hover:underline tabular-nums"
                      >
                        #{r.id}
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
                      {r.offlineCount > 0 && (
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
                              r.hotCount > 0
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
                            {fmtClock(r.elapsedSec)} / {r.totalSec > 0 ? fmtClock(r.totalSec) : '—'} ({pct}%)
                          </span>
                        </div>
                        <div className="h-1.5 w-full rounded-full bg-slate-100 dark:bg-[#1c263a] overflow-hidden">
                          <div
                            className={cn(
                              'h-full rounded-full transition-all',
                              r.status === 'STOPPING'
                                ? 'bg-amber-500'
                                : r.status === 'RUNNING' && !r.initializing
                                  ? 'bg-emerald-500'
                                  : 'bg-indigo-500'
                            )}
                            style={{ width: `${r.initializing ? 8 : pct}%` }}
                          />
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="flex items-center justify-end gap-1.5 shrink-0" onClick={(e) => e.stopPropagation()}>
                    {canEdit && r.canStop && r.status !== 'STOPPING' && (
                      <Button
                        variant="outline"
                        size="xs"
                        loading={stoppingIds.has(r.id)}
                        onClick={(e) => handleStopRun(e, r)}
                        className="text-rose-600 hover:bg-rose-50 hover:border-rose-200 dark:text-rose-300 dark:hover:bg-rose-500/15"
                        title={r.status === 'QUEUED' ? 'Снять прогон из очереди' : 'Остановить прогон'}
                      >
                        <Square className="h-2.5 w-2.5 fill-current" />
                        Стоп
                      </Button>
                    )}
                    <Link to={`/runs/${r.id}`}>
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
      )}

      {/* 3C. Двухколоночное рабочее пространство 8 / 4 */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* Левая колонка: Последние запуски */}
        <div className="lg:col-span-8">
          <Card className="overflow-visible">
            <CardHeader>
              <div className="flex items-baseline gap-2 min-w-0">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Последние запуски</h2>
                <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                  {lastRuns.length} из {summary.runsCount ?? lastRuns.length}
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
                    {lastRuns.map((r: any) => {
                      const meta = runStatusMeta(r.status, r.thresholdsFailed);
                      return (
                        <tr
                          key={r.id}
                          onClick={() => navigate(`/runs/${r.id}`)}
                          className="hover:bg-slate-50/80 cursor-pointer transition-colors"
                        >
                          <td className="px-3.5 py-2.5 whitespace-nowrap align-middle">
                            <div className="flex items-center gap-1.5">
                              <Link
                                to={`/runs/${r.id}`}
                                onClick={(e) => e.stopPropagation()}
                                className="font-mono text-xs font-semibold text-indigo-600 hover:underline tabular-nums"
                              >
                                #{r.id}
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
                            <div className="font-medium text-slate-900 dark:text-slate-100 truncate">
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
                            {fmtRunDur(r.startedAt, r.finishedAt)}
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
                                  runId={r.id}
                                  pending={requeueingIds.has(r.id)}
                                  onRequeue={(runId, position) => requeueMut.mutate({ runId, position })}
                                />
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </div>

        {/* Правая колонка: Состояние генераторов + Ближайшие слоты расписания */}
        <div className="lg:col-span-4 space-y-4">
          {/* Состояние генераторов */}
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
                {generators.map((g: any) => {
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

                  const busyRuns = timelineLookup.busyRunIdsByGen.get(Number(g.id)) || [];
                  const hasTelemetry = g.cpu != null || g.memPct != null;
                  const cpuVal = g.cpu != null ? Math.min(100, Math.max(0, Math.round(g.cpu))) : null;
                  const memVal = g.memPct != null ? Math.min(100, Math.max(0, Math.round(g.memPct))) : null;

                  return (
                    <li key={g.id} className="px-3.5 py-2.5 space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <StatusDot tone={dotTone} pulse={isBusy} />
                          <Link
                            to={`/generators/${g.id}`}
                            className="text-xs font-semibold text-slate-900 hover:text-indigo-600 dark:text-slate-100 dark:hover:text-indigo-300 truncate"
                          >
                            {g.name}
                          </Link>
                        </div>

                        {isBusy && busyRuns.length > 0 ? (
                          <Link to={`/runs/${busyRuns[0]}`} className="shrink-0">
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
                                ? `занят${g.activeRuns > 1 ? ` (${g.activeRuns})` : ''}`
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
                                    'h-full rounded-full transition-all',
                                    g.cpuHot || cpuVal > 80
                                      ? 'bg-rose-500'
                                      : cpuVal > 60
                                        ? 'bg-amber-500'
                                        : 'bg-indigo-500'
                                  )}
                                  style={{ width: `${cpuVal}%` }}
                                />
                              )}
                            </div>
                          </div>

                          <div>
                            <div className="flex items-center justify-between text-[10px] text-slate-500 dark:text-slate-400 tabular-nums">
                              <span>RAM</span>
                              <span className="text-slate-700 dark:text-slate-300">
                                {memVal !== null ? `${memVal}%` : '—'}
                              </span>
                            </div>
                            <div className="mt-0.5 h-1 rounded-full bg-slate-100 dark:bg-[#1c263a] overflow-hidden">
                              {memVal !== null && (
                                <div
                                  className={cn(
                                    'h-full rounded-full transition-all',
                                    memVal > 85
                                      ? 'bg-rose-500'
                                      : memVal > 70
                                        ? 'bg-amber-500'
                                        : 'bg-emerald-500'
                                  )}
                                  style={{ width: `${memVal}%` }}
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

          {/* Ближайшие слоты расписания */}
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

            {scheduleLoading && !scheduleData ? (
              <div className="px-4 py-5 text-center text-xs text-slate-500 dark:text-slate-400">
                Загрузка расписания…
              </div>
            ) : pendingSlots.length === 0 ? (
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
                {pendingSlots.slice(0, 5).map((slot: any) => {
                  const countdown = fmtCountdownShort(slot.runAt);
                  const genLabel =
                    Array.isArray(slot.generatorNames) && slot.generatorNames.length > 0
                      ? slot.generatorNames.join(', ')
                      : `${slot.generatorCount || 1} ген.`;
                  return (
                    <li key={slot.id} className="px-3.5 py-2.5 space-y-0.5">
                      <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
                        <span className="font-mono font-semibold text-indigo-600 dark:text-indigo-300">
                          {fmtShortDate(slot.runAt)}
                          {countdown ? (
                            <span className="ml-1.5 font-sans font-normal text-[11px] text-slate-500 dark:text-slate-400">
                              ({countdown})
                            </span>
                          ) : null}
                        </span>
                        <span className="text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-[140px]">
                          {slot.durationSec ? fmtDurationSec(slot.durationSec) : '—'} · {genLabel}
                        </span>
                      </div>
                      <div className="flex items-baseline gap-1.5 min-w-0">
                        {slot.scriptId != null ? (
                          <Link
                            to={`/scripts/${slot.scriptId}`}
                            className="text-xs font-medium text-slate-900 hover:text-indigo-600 dark:text-slate-100 dark:hover:text-indigo-300 truncate"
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
                {pendingSlots.length > 5 && (
                  <li className="px-3.5 py-2 text-center text-xs bg-slate-50/70 dark:bg-[#151d2c]">
                    <Link to="/schedule" className="font-medium text-indigo-600 hover:underline">
                      Ещё в очереди: {pendingSlots.length - 5} · Открыть расписание →
                    </Link>
                  </li>
                )}
              </ul>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}
