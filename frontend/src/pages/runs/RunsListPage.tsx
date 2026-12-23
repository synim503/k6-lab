import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  PageHeader,
  SegmentedControl,
  Select,
  Spinner,
} from '@/components/ui/primitives';
import { useConfirm } from '@/components/ui/ConfirmContext';
import { useAuth } from '@/context/AuthContext';
import {
  cn,
  conclusionVariant,
  fmtClockTime,
  fmtDayHeading,
  fmtDurationSec,
  runStatusMeta,
} from '@/lib/utils';
import {
  AlertTriangle,
  ArrowRight,
  CalendarClock,
  ChevronLeft,
  ChevronRight,
  GitCompare,
  ListPlus,
  PlayCircle,
  RotateCcw,
  Search,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';

type RunGroupKey = '' | 'ACTIVE' | 'OK' | 'ISSUES' | 'STOPPED';

const ACTIVE_STATUSES = new Set(['RUNNING', 'PREPARING', 'QUEUED', 'STOPPING']);

export function RunsListPage() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const confirm = useConfirm();
  const { canEdit } = useAuth();
  const [scriptId, setScriptId] = useState('');
  const [group, setGroup] = useState<RunGroupKey>('');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [page, setPage] = useState(0);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [stoppingRunIds, setStoppingRunIds] = useState<Set<number>>(new Set());
  const [deletingRunIds, setDeletingRunIds] = useState<Set<number>>(new Set());
  const [requeueingById, setRequeueingById] = useState<Record<number, 'front' | 'back' | undefined>>({});

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
      setPage(0);
    }, 240);
    return () => clearTimeout(t);
  }, [searchInput]);

  const { data, isLoading } = useQuery({
    queryKey: ['runs', scriptId, group, debouncedQuery, page],
    queryFn: () => {
      const sp = new URLSearchParams({ page: String(page), size: '30' });
      if (scriptId) sp.set('scriptId', scriptId);
      if (group) sp.set('group', group);
      if (debouncedQuery) sp.set('q', debouncedQuery);
      return apiFetch(`/api/v1/runs?${sp.toString()}`);
    },
    refetchInterval: (query) => {
      const d = query.state.data as any;
      const hasActive =
        (d?.activeRuns?.length || 0) > 0 ||
        (d?.counts?.active || 0) > 0 ||
        (d?.items || []).some((r: any) => ACTIVE_STATUSES.has(r.status));
      return hasActive ? 5000 : 30_000;
    },
    refetchIntervalInBackground: false,
  });

  const requeueMut = useMutation({
    mutationFn: ({ id, position }: { id: number; position: 'front' | 'back' }) =>
      apiFetch(`/api/v1/runs/${id}/requeue`, { method: 'POST', body: { position } }),
    onMutate: ({ id, position }) => {
      setRequeueingById((prev) => ({ ...prev, [id]: position }));
    },
    onSuccess: (res) => {
      toast.success(res.message || 'Прогон поставлен в очередь');
      qc.invalidateQueries({ queryKey: ['runs'] });
      qc.invalidateQueries({ queryKey: ['schedule'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
    },
    onError: (err: any) => toast.error(err.message),
    onSettled: (_data, _err, vars) => {
      setRequeueingById((prev) => {
        const next = { ...prev };
        delete next[vars.id];
        return next;
      });
    },
  });

  const stopMut = useMutation({
    mutationFn: (runId: number) => apiFetch(`/api/v1/runs/${runId}/stop`, { method: 'POST' }),
    onMutate: (runId) => {
      setStoppingRunIds((prev) => {
        const next = new Set(prev);
        next.add(runId);
        return next;
      });
    },
    onSuccess: () => {
      toast.info('Команда остановки отправлена');
      qc.invalidateQueries({ queryKey: ['runs'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
      qc.invalidateQueries({ queryKey: ['generators'] });
    },
    onError: (err: any) => toast.error(err.message),
    onSettled: (_data, _err, runId) => {
      setStoppingRunIds((prev) => {
        const next = new Set(prev);
        next.delete(runId);
        return next;
      });
    },
  });

  const deleteMut = useMutation({
    mutationFn: (runId: number) => apiFetch(`/api/v1/runs/${runId}`, { method: 'DELETE' }),
    onMutate: (runId) => {
      setDeletingRunIds((prev) => {
        const next = new Set(prev);
        next.add(runId);
        return next;
      });
    },
    onSuccess: (_res, runId) => {
      toast.success(`Прогон #${runId} удалён`);
      setSelectedIds((prev) => prev.filter((x) => x !== runId));
      qc.invalidateQueries({ queryKey: ['runs'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
    },
    onError: (err: any) => toast.error(err.message),
    onSettled: (_data, _err, runId) => {
      setDeletingRunIds((prev) => {
        const next = new Set(prev);
        next.delete(runId);
        return next;
      });
    },
  });

  const toggleSelectRun = useCallback((runId: number) => {
    setSelectedIds((prev) => {
      if (prev.includes(runId)) return prev.filter((x) => x !== runId);
      if (prev.length >= 6) {
        toast.warning('Для сравнения можно выбрать не более 6 прогонов');
        return prev;
      }
      return [...prev, runId];
    });
  }, []);

  const handleStopRun = useCallback(
    async (ar: any) => {
      const ok = await confirm({
        title: `Остановить прогон #${ar.id}?`,
        message: `Тест «${ar.scriptName || `#${ar.id}`}» будет принудительно завершён на всех генераторах.`,
        confirmText: 'Остановить прогон',
        variant: 'danger',
      });
      if (ok) stopMut.mutate(ar.id);
    },
    [confirm, stopMut]
  );

  const handleDeleteRun = useCallback(
    async (r: any) => {
      const ok = await confirm({
        title: `Удалить прогон #${r.id}?`,
        message: `Отчёт и метрики прогона «${r.scriptName || `#${r.id}`}» будут удалены безвозвратно.`,
        confirmText: 'Удалить',
        variant: 'danger',
      });
      if (ok) deleteMut.mutate(r.id);
    },
    [confirm, deleteMut]
  );

  const items: any[] = data?.items || [];
  const activeRuns: any[] = data?.activeRuns || [];
  const scripts: any[] = data?.scripts || [];
  const counts = data?.counts || { all: 0, active: 0, ok: 0, issues: 0, stopped: 0 };

  const dayGroups = useMemo(() => {
    const groups: { key: string; label: string; runs: any[] }[] = [];
    const byKey = new Map<string, { key: string; label: string; runs: any[] }>();
    for (const r of items) {
      const dh = fmtDayHeading(r.startedAt || r.queuedAt);
      let g = byKey.get(dh.key);
      if (!g) {
        g = { key: dh.key, label: dh.label, runs: [] };
        byKey.set(dh.key, g);
        groups.push(g);
      }
      g.runs.push(r);
    }
    return groups;
  }, [items]);

  if (isLoading && !data) return <Spinner label="Загрузка запусков…" />;

  const hasFilters = Boolean(scriptId || group || searchInput.trim());
  const totalCount = data?.totalElements ?? counts.all ?? 0;
  const activeCount = counts.active ?? activeRuns.length ?? 0;

  const headerBadges: React.ReactNode = (
    <div className="inline-flex items-center gap-1.5">
      <Badge variant="neutral">{totalCount}</Badge>
      {activeCount > 0 && (
        <Badge variant="info" dot pulse>
          активно: {activeCount}
        </Badge>
      )}
    </div>
  );

  const statusOptions = [
    { value: '' as RunGroupKey, label: 'Все', count: counts.all ?? 0 },
    { value: 'ACTIVE' as RunGroupKey, label: 'Активные', count: counts.active ?? 0 },
    { value: 'OK' as RunGroupKey, label: 'Завершённые', count: counts.ok ?? 0 },
    { value: 'ISSUES' as RunGroupKey, label: 'С нарушениями / Ошибки', count: counts.issues ?? 0 },
    ...((counts.stopped ?? 0) > 0 || group === 'STOPPED'
      ? [{ value: 'STOPPED' as RunGroupKey, label: 'Остановленные', count: counts.stopped ?? 0 }]
      : []),
  ];

  return (
    <div className="space-y-3.5 pb-14">
      <PageHeader
        title="Запуски"
        badge={headerBadges}
        actions={
          <div className="flex items-center gap-2">
            {selectedIds.length === 1 && (
              <span className="text-xs text-slate-500 dark:text-slate-400">
                Выбран <strong className="font-mono text-slate-800 dark:text-slate-200">#{selectedIds[0]}</strong> —
                отметьте ещё 1 для сравнения
              </span>
            )}
            <Link to="/schedule">
              <Button variant="outline" size="sm">
                <CalendarClock className="h-3.5 w-3.5" />
                Расписание и очередь
              </Button>
            </Link>
          </div>
        }
      />

      {/* Компактная лента текущих активных прогонов */}
      {activeRuns.length > 0 && group !== 'OK' && group !== 'ISSUES' && group !== 'STOPPED' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-2.5">
          {activeRuns.map((ar) => {
            const st = runStatusMeta(ar.status, ar.thresholdsFailed);
            const pct = Math.max(0, Math.min(100, Number(ar.progressPct) || 0));
            const isRunning = ar.status === 'RUNNING' || ar.status === 'PREPARING';
            return (
              <div
                key={ar.id}
                className="rounded-xl border border-indigo-300/90 bg-indigo-50/45 px-3.5 py-2.5 dark:border-indigo-500/40 dark:bg-indigo-500/10 flex flex-col gap-2"
              >
                <div className="flex items-center justify-between gap-2.5">
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <Link
                      to={`/runs/${ar.id}`}
                      className="font-mono text-xs font-semibold text-indigo-700 dark:text-indigo-300 hover:underline tabular-nums"
                    >
                      #{ar.id}
                    </Link>
                    <Link
                      to={`/runs/${ar.id}`}
                      className="text-sm font-semibold text-slate-900 dark:text-slate-100 hover:text-indigo-600 dark:hover:text-indigo-300 truncate"
                    >
                      {ar.scriptName}
                    </Link>
                    {ar.loadProfileName && <Badge variant="neutral">{ar.loadProfileName}</Badge>}
                    <Badge variant={st.variant} dot pulse={isRunning}>
                      {st.label}
                    </Badge>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {canEdit && ar.canStop && (
                      <Button
                        variant="danger"
                        size="xs"
                        loading={stoppingRunIds.has(ar.id)}
                        onClick={() => handleStopRun(ar)}
                      >
                        <Square className="h-3 w-3 fill-current" />
                        Стоп
                      </Button>
                    )}
                    <Link to={`/runs/${ar.id}`}>
                      <Button variant="primary" size="xs">
                        Открыть
                        <ArrowRight className="h-3 w-3" />
                      </Button>
                    </Link>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-300 tabular-nums">
                  <div className="flex flex-wrap items-center gap-3">
                    {ar.totalSteps > 0 && (
                      <span>
                        Ступень <strong>{ar.currentStep ?? 1}</strong>/{ar.totalSteps}
                      </span>
                    )}
                    {ar.totalSec > 0 && (
                      <span>
                        {fmtDurationSec(ar.elapsedSec)} / {fmtDurationSec(ar.totalSec)}
                      </span>
                    )}
                    {ar.generatorsCount > 0 && <span>{ar.generatorsCount} ген.</span>}
                  </div>
                  {ar.status === 'RUNNING' && ar.totalSec > 0 && (
                    <span className="text-[11px] font-mono text-indigo-700 dark:text-indigo-300">{Math.round(pct)}%</span>
                  )}
                </div>

                {ar.status === 'RUNNING' && ar.totalSec > 0 && (
                  <div className="w-full h-1 rounded-full bg-indigo-200/70 dark:bg-indigo-950 overflow-hidden">
                    <div
                      className="h-full rounded-full bg-indigo-600 dark:bg-indigo-400 transition-all duration-500"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Однострочная панель фильтрации */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2 flex-1 min-w-0">
          <div className="relative w-full sm:w-64 shrink-0">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-400" />
            <Input
              value={searchInput}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setSearchInput(e.target.value)}
              placeholder="Поиск: #ID, скрипт, автор, вердикт…"
              className="h-8 pl-8 pr-7 text-xs"
            />
            {searchInput && (
              <button
                type="button"
                onClick={() => setSearchInput('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                aria-label="Очистить поиск"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <SegmentedControl<RunGroupKey>
            size="xs"
            value={group}
            onChange={(next) => {
              setGroup(next);
              setPage(0);
            }}
            options={statusOptions}
          />
        </div>

        <div className="flex items-center gap-2 shrink-0 w-full sm:w-auto">
          <Select
            value={scriptId}
            onChange={(e) => {
              setScriptId(e.target.value);
              setPage(0);
            }}
            className="w-full sm:w-52 text-xs h-8"
          >
            <option value="">Все скрипты</option>
            {scripts.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>

          {hasFilters && (
            <Button
              variant="ghost"
              size="xs"
              onClick={() => {
                setScriptId('');
                setGroup('');
                setSearchInput('');
                setDebouncedQuery('');
                setPage(0);
              }}
            >
              <X className="h-3.5 w-3.5" />
              Сбросить
            </Button>
          )}
        </div>
      </div>

      {/* Плавающая панель сравнения при выборе ≥ 2 прогонов */}
      {selectedIds.length >= 2 && (
        <div className="fixed bottom-5 left-1/2 -translate-x-1/2 z-30 flex flex-wrap items-center gap-3 rounded-xl border border-slate-300 bg-slate-900/95 px-4 py-2.5 text-xs text-white shadow-xl backdrop-blur dark:border-indigo-500/45 dark:bg-[#131b2e]/95">
          <div className="flex items-center gap-2">
            <GitCompare className="h-4 w-4 text-indigo-400 shrink-0" />
            <span className="font-semibold tabular-nums">Выбрано: {selectedIds.length}</span>
            <div className="hidden sm:flex items-center gap-1">
              {selectedIds.map((sid) => (
                <button
                  key={sid}
                  type="button"
                  onClick={() => toggleSelectRun(sid)}
                  title={`Убрать #${sid}`}
                  className="inline-flex items-center gap-1 rounded bg-white/10 hover:bg-white/20 px-1.5 py-0.5 font-mono text-[11px] tabular-nums cursor-pointer transition-colors"
                >
                  #{sid}
                  <X className="h-2.5 w-2.5 opacity-70" />
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Button
              size="xs"
              variant="primary"
              onClick={() => navigate(`/runs/compare?ids=${selectedIds.join(',')}`)}
            >
              Сравнить прогоны →
            </Button>
            <button
              type="button"
              onClick={() => setSelectedIds([])}
              className="rounded-md px-2 py-1 text-xs text-slate-300 hover:bg-white/10 hover:text-white cursor-pointer transition-colors"
            >
              Сбросить
            </button>
          </div>
        </div>
      )}

      {/* Инженерный журнал запусков с группировкой по дням */}
      {items.length === 0 ? (
        <Card>
          <EmptyState
            icon={<PlayCircle className="h-5 w-5" />}
            title={hasFilters ? 'По выбранным фильтрам запусков не найдено' : 'Запусков пока нет'}
            description={
              hasFilters
                ? 'Сбросьте фильтры или уточните поисковый запрос.'
                : 'Откройте нужный сценарий, чтобы запустить первый нагрузочный тест.'
            }
          />
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="border-b border-slate-200/90 bg-slate-50/80 text-left text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:border-[#1e283c] dark:bg-[#0d1320] dark:text-slate-400">
                  <th className="w-9 px-3 py-2.5">
                    {selectedIds.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setSelectedIds([])}
                        title="Сбросить выбор"
                        className="text-slate-400 hover:text-rose-500 cursor-pointer"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </th>
                  <th className="px-3 py-2.5 whitespace-nowrap">ID / Время</th>
                  <th className="px-3 py-2.5">Скрипт и профиль</th>
                  <th className="px-3 py-2.5 whitespace-nowrap">Статус</th>
                  <th className="px-3 py-2.5 whitespace-nowrap text-right">Длительность</th>
                  <th className="px-3 py-2.5 whitespace-nowrap text-right">Ген.</th>
                  <th className="px-3 py-2.5 whitespace-nowrap">Вердикт SLA</th>
                  <th className="px-3 py-2.5 whitespace-nowrap hidden xl:table-cell">Автор</th>
                  <th className="px-3 py-2.5 whitespace-nowrap text-right">Действия</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-[#1a2336]">
                {dayGroups.map((dg) => (
                  <React.Fragment key={dg.key}>
                    <tr className="bg-slate-50/75 dark:bg-[#0e1523]">
                      <td
                        colSpan={9}
                        className="px-3.5 py-1.5 text-[11px] font-semibold text-slate-600 dark:text-slate-300"
                      >
                        <div className="flex items-center justify-between">
                          <span>{dg.label}</span>
                          <span className="font-normal text-slate-400 dark:text-slate-500 tabular-nums">
                            {dg.runs.length} прог.
                          </span>
                        </div>
                      </td>
                    </tr>

                    {dg.runs.map((r) => {
                      const st = runStatusMeta(r.status, r.thresholdsFailed);
                      const isSelected = selectedIds.includes(r.id);
                      const isActive = ACTIVE_STATUSES.has(r.status);
                      const isRunning = r.status === 'RUNNING' || r.status === 'PREPARING';
                      const durSec =
                        r.durationSec != null && Number(r.durationSec) > 0
                          ? Number(r.durationSec)
                          : r.startedAt && r.finishedAt
                            ? Math.max(
                                1,
                                Math.round(
                                  (new Date(r.finishedAt).getTime() - new Date(r.startedAt).getTime()) / 1000
                                )
                              )
                            : r.elapsedSec > 0
                              ? Number(r.elapsedSec)
                              : 0;
                      const genCount = r.generatorsCount ?? r.generatorCount ?? null;
                      const noteText = r.error || r.stopReason;
                      const canStopRow = canEdit && (Boolean(r.canStop) || isActive) && r.status !== 'STOPPING';

                      return (
                        <tr
                          key={r.id}
                          className={cn(
                            'transition-colors hover:bg-slate-50/80 dark:hover:bg-[#151e30]',
                            isSelected && 'bg-indigo-50/55 dark:bg-indigo-500/10'
                          )}
                        >
                          <td className="px-3 py-2.5 align-middle">
                            <input
                              type="checkbox"
                              checked={isSelected}
                              onChange={() => toggleSelectRun(r.id)}
                              title="Выбрать прогон для сравнения (от 2 до 6)"
                              className="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 cursor-pointer"
                            />
                          </td>

                          <td className="px-3 py-2.5 align-middle whitespace-nowrap tabular-nums">
                            <Link
                              to={`/runs/${r.id}`}
                              className="font-mono text-xs font-semibold text-slate-900 hover:text-indigo-600 dark:text-slate-100 dark:hover:text-indigo-400"
                            >
                              #{r.id}
                            </Link>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400">
                              {fmtClockTime(r.startedAt || r.queuedAt)}
                            </div>
                          </td>

                          <td className="px-3 py-2.5 align-middle min-w-[220px]">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Link
                                to={`/runs/${r.id}`}
                                className="font-semibold text-slate-900 hover:text-indigo-600 dark:text-slate-100 dark:hover:text-indigo-400 truncate max-w-[300px]"
                              >
                                {r.scriptName}
                              </Link>
                              {r.baseline && <Badge variant="warning">★ Эталон</Badge>}
                              {r.loadProfileName && <Badge variant="neutral">{r.loadProfileName}</Badge>}
                            </div>
                            {noteText && (
                              <div
                                className="mt-0.5 flex items-center gap-1 text-[11px] text-amber-700 dark:text-amber-300 truncate max-w-md"
                                title={noteText}
                              >
                                <AlertTriangle className="h-3 w-3 shrink-0" />
                                <span className="truncate">{noteText}</span>
                              </div>
                            )}
                          </td>

                          <td className="px-3 py-2.5 align-middle whitespace-nowrap">
                            <div className="inline-flex items-center gap-1">
                              <Badge variant={st.variant} dot pulse={isRunning}>
                                {st.label}
                              </Badge>
                              {r.degraded && <Badge variant="danger">Потеря ген.</Badge>}
                            </div>
                          </td>

                          <td className="px-3 py-2.5 align-middle whitespace-nowrap text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                            {durSec > 0 ? fmtDurationSec(durSec) : '—'}
                          </td>

                          <td className="px-3 py-2.5 align-middle whitespace-nowrap text-right font-mono tabular-nums text-slate-600 dark:text-slate-400">
                            {genCount != null && genCount > 0 ? genCount : '—'}
                          </td>

                          <td className="px-3 py-2.5 align-middle whitespace-nowrap">
                            {r.conclusion ? (
                              <Badge variant={conclusionVariant(r.conclusion)}>{r.conclusion}</Badge>
                            ) : (
                              <span className="text-slate-400 dark:text-slate-500">—</span>
                            )}
                          </td>

                          <td className="px-3 py-2.5 align-middle whitespace-nowrap text-slate-500 dark:text-slate-400 hidden xl:table-cell">
                            {r.createdBy || '—'}
                          </td>

                          <td className="px-3 py-2.5 align-middle whitespace-nowrap text-right">
                            <div className="inline-flex items-center justify-end gap-1">
                              {canStopRow && (
                                <Button
                                  variant="ghost"
                                  size="xs"
                                  loading={stoppingRunIds.has(r.id)}
                                  title="Остановить активный прогон"
                                  onClick={() => handleStopRun(r)}
                                  className="text-rose-600 hover:text-rose-700 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-500/15"
                                >
                                  <Square className="h-3 w-3 fill-current" />
                                  Стоп
                                </Button>
                              )}

                              {canEdit && !isActive && (
                                <>
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    loading={requeueingById[r.id] === 'back'}
                                    disabled={Boolean(requeueingById[r.id])}
                                    title="Повторить в конец очереди"
                                    onClick={() => requeueMut.mutate({ id: r.id, position: 'back' })}
                                    className="h-7 w-7"
                                  >
                                    <RotateCcw className="h-3.5 w-3.5" />
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    loading={requeueingById[r.id] === 'front'}
                                    disabled={Boolean(requeueingById[r.id])}
                                    title="Поставить первым в очередь"
                                    onClick={() => requeueMut.mutate({ id: r.id, position: 'front' })}
                                    className="h-7 w-7"
                                  >
                                    <ListPlus className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                                  </Button>
                                </>
                              )}

                              {canEdit && Boolean(r.canDelete) && !isActive && (
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  loading={deletingRunIds.has(r.id)}
                                  title="Удалить прогон"
                                  onClick={() => handleDeleteRun(r)}
                                  className="h-7 w-7 text-slate-400 hover:text-rose-600 dark:hover:text-rose-400"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </Button>
                              )}

                              <Link to={`/runs/${r.id}`}>
                                <Button variant="outline" size="xs">
                                  Отчёт
                                </Button>
                              </Link>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </React.Fragment>
                ))}
              </tbody>
            </table>
          </div>

          {data.totalPages > 1 && (
            <div className="flex items-center justify-between border-t border-slate-100 px-4 py-2.5 text-xs text-slate-500 dark:border-[#1e283c] dark:text-slate-400 tabular-nums">
              <span>
                Страница <strong className="text-slate-800 dark:text-slate-200">{data.page + 1}</strong> из{' '}
                {data.totalPages} · всего {data.totalElements}
              </span>
              <div className="flex items-center gap-1.5">
                <Button variant="outline" size="xs" disabled={page <= 0} onClick={() => setPage((p) => p - 1)}>
                  <ChevronLeft className="h-3.5 w-3.5" />
                  Назад
                </Button>
                <Button
                  variant="outline"
                  size="xs"
                  disabled={page + 1 >= data.totalPages}
                  onClick={() => setPage((p) => p + 1)}
                >
                  Вперёд
                  <ChevronRight className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
