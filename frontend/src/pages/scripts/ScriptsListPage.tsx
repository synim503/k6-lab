import React, { useEffect, useMemo, useRef, useState } from 'react';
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
  Spinner,
} from '@/components/ui/primitives';
import { useConfirm } from '@/components/ui/ConfirmContext';
import { fmtShortDate, runStatusMeta } from '@/lib/utils';
import { useAuth } from '@/context/AuthContext';
import {
  AlertTriangle,
  Bug,
  CheckCircle2,
  ChevronDown,
  CloudUpload,
  Code2,
  Download,
  FileCode2,
  GitBranch,
  Layers,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sliders,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';

type SourceFilter = 'all' | 'git' | 'local' | 'running';

interface ActionNotice {
  tone: 'danger' | 'success' | 'info';
  text: string;
}

export function ScriptsListPage() {
  const { isAdmin, canEdit } = useAuth();
  const navigate = useNavigate();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const [q, setQ] = useState('');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [stoppingIds, setStoppingIds] = useState<Set<number>>(new Set());
  const [deletingIds, setDeletingIds] = useState<Set<number>>(new Set());
  const [menuOpen, setMenuOpen] = useState(false);
  const [notice, setNotice] = useState<ActionNotice | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [menuOpen]);

  const {
    data,
    isLoading,
    isError,
    error,
    refetch,
  } = useQuery({
    queryKey: ['scripts'],
    queryFn: () => apiFetch('/api/v1/scripts'),
    refetchInterval: (query) => {
      const d = query.state.data as any;
      const hasActive = (d?.items || []).some((s: any) => Boolean(s.activeRun));
      return hasActive ? 6000 : 30_000;
    },
    refetchIntervalInBackground: false,
  });

  const { data: bkData } = useQuery({
    queryKey: ['git-backup'],
    queryFn: () => apiFetch('/api/v1/git-backup'),
    enabled: isAdmin,
  });

  const pushBackupMut = useMutation({
    mutationFn: () => apiFetch('/api/v1/git-backup/push-all', { method: 'POST', body: {} }),
    onMutate: () => setNotice(null),
    onSuccess: (res: any) => {
      qc.invalidateQueries({ queryKey: ['git-backup'] });
      const outcome = res?.outcome;
      const msg =
        outcome?.message ||
        (outcome?.changed === false
          ? `Резервная копия в ветке ${outcome?.branch || 'main'} уже актуальна`
          : 'Скрипты синхронизированы в Git');
      setNotice({
        tone: outcome?.changed === false ? 'info' : 'success',
        text: msg,
      });
      toast.success(msg);
    },
    onError: (err: any) => {
      if (err?.data?.hostKeyRequired) {
        toast.warning('Подтвердите SSH-ключ хоста на странице Git-репозиториев');
        navigate('/git-repos#backup');
      } else {
        const msg = err?.message || 'Не удалось выполнить бэкап скриптов в Git';
        setNotice({ tone: 'danger', text: `Ошибка Git-бэкапа: ${msg}` });
        toast.error(msg);
      }
    },
  });

  const stopMutation = useMutation({
    mutationFn: (runId: number) => apiFetch(`/api/v1/runs/${runId}/stop`, { method: 'POST' }),
    onMutate: (runId) => {
      setNotice(null);
      setStoppingIds((prev) => {
        const next = new Set(prev);
        next.add(runId);
        return next;
      });
    },
    onSuccess: (_res, runId) => {
      toast.success(`Команда остановки прогона #${runId} отправлена`);
      qc.invalidateQueries({ queryKey: ['scripts'] });
    },
    onError: (err: any, runId) => {
      const msg = err?.message || 'Не удалось остановить активный прогон';
      setNotice({ tone: 'danger', text: `Не удалось остановить прогон #${runId}: ${msg}` });
      toast.error(msg);
    },
    onSettled: (_data, _err, runId) => {
      setStoppingIds((prev) => {
        const next = new Set(prev);
        next.delete(runId);
        return next;
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (scriptId: number) => apiFetch(`/api/v1/scripts/${scriptId}/delete`, { method: 'POST' }),
    onMutate: (scriptId) => {
      setNotice(null);
      setDeletingIds((prev) => {
        const next = new Set(prev);
        next.add(scriptId);
        return next;
      });
    },
    onSuccess: () => {
      toast.success('Скрипт удалён');
      qc.invalidateQueries({ queryKey: ['scripts'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
      qc.invalidateQueries({ queryKey: ['schedule'] });
    },
    onError: (err: any) => {
      const msg = err?.message || 'Не удалось удалить скрипт';
      setNotice({ tone: 'danger', text: msg });
      toast.error(msg);
    },
    onSettled: (_data, _err, scriptId) => {
      setDeletingIds((prev) => {
        const next = new Set(prev);
        next.delete(scriptId);
        return next;
      });
    },
  });

  const items: any[] = data?.items || [];

  const counts = useMemo(() => {
    let git = 0;
    let local = 0;
    let running = 0;
    for (const s of items) {
      if (s.gitBranch || s.gitRepoId) git += 1;
      else local += 1;
      if (s.activeRun) running += 1;
    }
    return { all: items.length, git, local, running };
  }, [items]);

  const filtered = useMemo(() => {
    const term = q.trim().toLowerCase();
    return items.filter((s) => {
      const isGit = Boolean(s.gitBranch || s.gitRepoId);
      if (sourceFilter === 'git' && !isGit) return false;
      if (sourceFilter === 'local' && isGit) return false;
      if (sourceFilter === 'running' && !s.activeRun) return false;
      if (!term) return true;
      return (
        s.name.toLowerCase().includes(term) ||
        (s.description || '').toLowerCase().includes(term) ||
        (s.gitBranch || '').toLowerCase().includes(term) ||
        (s.gitRepoName || '').toLowerCase().includes(term) ||
        (s.latestVersion?.entrypoint || '').toLowerCase().includes(term)
      );
    });
  }, [items, q, sourceFilter]);

  const resetFilters = () => {
    setQ('');
    setSourceFilter('all');
    searchInputRef.current?.focus();
  };

  if (isLoading) return <Spinner label="Загрузка скриптов…" />;

  if (isError && !data) {
    return (
      <div className="space-y-3.5">
        <PageHeader title="Скрипты" />
        <Card>
          <EmptyState
            icon={<AlertTriangle className="h-5 w-5 text-rose-500" />}
            title="Не удалось загрузить каталог скриптов"
            description={(error as Error)?.message || 'Проверьте соединение с сервером и повторите попытку.'}
            action={
              <Button variant="outline" size="sm" onClick={() => void refetch()}>
                <RefreshCw className="h-3.5 w-3.5" />
                Повторить
              </Button>
            }
          />
        </Card>
      </div>
    );
  }

  const filterOptions = [
    { value: 'all' as const, label: 'Все', count: counts.all },
    { value: 'git' as const, label: 'С Git', count: counts.git },
    { value: 'local' as const, label: 'Локальные', count: counts.local },
    ...(counts.running > 0 || sourceFilter === 'running'
      ? [{ value: 'running' as const, label: 'Выполняются', count: counts.running }]
      : []),
  ];

  const hasActiveFilter = Boolean(q.trim() || sourceFilter !== 'all');

  const handleTriggerGitBackup = () => {
    setMenuOpen(false);
    if (!bkData?.config?.repoId) {
      navigate('/git-repos#backup');
      toast.info('Выберите Git-репозиторий для бэкапа скриптов');
      return;
    }
    pushBackupMut.mutate();
  };

  const handleRowClick = (e: React.MouseEvent<HTMLTableRowElement>, scriptId: number) => {
    if (e.defaultPrevented) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('a, button, input, select, textarea, [role="button"], [data-no-row-nav]')) {
      return;
    }
    const selection = window.getSelection?.();
    if (selection && selection.toString().trim().length > 0) {
      return;
    }
    navigate(`/scripts/${scriptId}`);
  };

  return (
    <div className="space-y-3.5">
      <PageHeader
        title="Скрипты"
        badge={<Badge variant="neutral">{items.length}</Badge>}
        actions={
          <>
            {canEdit && (
              <Link to="/sandbox">
                <Button variant="ghost" size="sm">
                  <Bug className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">Песочница</span>
                </Button>
              </Link>
            )}

            <div className="relative" ref={menuRef}>
              <Button
                variant="outline"
                size="sm"
                loading={pushBackupMut.isPending}
                onClick={() => setMenuOpen((v) => !v)}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
              >
                <span>Ещё</span>
                <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
              </Button>

              {menuOpen && (
                <div
                  role="menu"
                  className="absolute right-0 mt-1.5 w-60 rounded-xl border border-slate-200 bg-white py-1 shadow-lg z-30 dark:border-[#2a3650] dark:bg-[#131a28]"
                >
                  {isAdmin && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={pushBackupMut.isPending}
                      onClick={handleTriggerGitBackup}
                      className="flex w-full items-center gap-2.5 px-3.5 py-2 text-left text-xs text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#1c263a] cursor-pointer disabled:opacity-50"
                    >
                      <CloudUpload className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
                      <div className="min-w-0">
                        <div className="font-medium">
                          {bkData?.config?.repoId ? 'Бэкап в Git' : 'Настроить Git-бэкап'}
                        </div>
                        {bkData?.config?.repoId && (
                          <div className="text-[11px] text-slate-400 truncate">
                            ветка {bkData.config.branch || 'main'}
                          </div>
                        )}
                      </div>
                    </button>
                  )}

                  <a
                    href="/api/v1/scripts/admin-helper"
                    download="admin.js"
                    role="menuitem"
                    onClick={() => setMenuOpen(false)}
                    className="flex w-full items-center gap-2.5 px-3.5 py-2 text-xs text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#1c263a]"
                  >
                    <Download className="h-3.5 w-3.5 text-slate-500 dark:text-slate-400 shrink-0" />
                    <div>
                      <div className="font-medium">Скачать admin.js</div>
                      <div className="text-[11px] text-slate-400">модуль __admin/admin.js</div>
                    </div>
                  </a>

                  {canEdit && (
                    <Link
                      to="/sandbox"
                      role="menuitem"
                      onClick={() => setMenuOpen(false)}
                      className="flex w-full items-center gap-2.5 px-3.5 py-2 text-xs text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#1c263a] sm:hidden"
                    >
                      <Bug className="h-3.5 w-3.5 text-slate-500 dark:text-slate-400 shrink-0" />
                      <span className="font-medium">Открыть песочницу</span>
                    </Link>
                  )}
                </div>
              )}
            </div>

            {canEdit && (
              <Link to="/scripts/new">
                <Button variant="primary" size="sm">
                  <Plus className="h-4 w-4" />
                  Добавить скрипт
                </Button>
              </Link>
            )}
          </>
        }
      />

      {notice && (
        <div
          role={notice.tone === 'danger' ? 'alert' : 'status'}
          className={
            notice.tone === 'danger'
              ? 'rounded-xl border border-rose-200 bg-rose-50/90 dark:border-rose-500/35 dark:bg-rose-950/30 px-3.5 py-2 text-xs text-rose-800 dark:text-rose-200 flex items-center justify-between gap-2'
              : notice.tone === 'success'
              ? 'rounded-xl border border-emerald-200 bg-emerald-50/90 dark:border-emerald-500/35 dark:bg-emerald-950/30 px-3.5 py-2 text-xs text-emerald-900 dark:text-emerald-200 flex items-center justify-between gap-2'
              : 'rounded-xl border border-indigo-200 bg-indigo-50/90 dark:border-indigo-500/35 dark:bg-indigo-950/30 px-3.5 py-2 text-xs text-indigo-900 dark:text-indigo-200 flex items-center justify-between gap-2'
          }
        >
          <div className="flex items-center gap-2 min-w-0">
            {notice.tone === 'danger' ? (
              <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0" />
            ) : (
              <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            )}
            <span className="break-words">{notice.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-100 shrink-0 cursor-pointer"
            aria-label="Скрыть уведомление"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {items.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2.5 flex-1 min-w-0">
            <div className="relative w-full sm:w-76">
              <Search className="h-3.5 w-3.5 text-slate-400 absolute left-3 top-2.5 pointer-events-none" />
              <Input
                ref={searchInputRef}
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    if (q) {
                      e.preventDefault();
                      e.stopPropagation();
                      setQ('');
                    } else {
                      searchInputRef.current?.blur();
                    }
                  }
                }}
                placeholder="Поиск по имени, описанию, ветке… (Esc — очистить)"
                className="pl-8.5 pr-7 h-8 text-xs"
              />
              {q && (
                <button
                  type="button"
                  onClick={() => {
                    setQ('');
                    searchInputRef.current?.focus();
                  }}
                  className="absolute right-2.5 top-2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                  aria-label="Очистить поиск"
                  title="Очистить поиск (Esc)"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            <SegmentedControl value={sourceFilter} onChange={setSourceFilter} options={filterOptions} size="xs" />
          </div>

          {hasActiveFilter && (
            <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
              <span>
                Найдено: {filtered.length} из {items.length}
              </span>
              <button
                type="button"
                onClick={resetFilters}
                className="inline-flex items-center gap-1 text-indigo-600 dark:text-indigo-400 hover:underline font-medium cursor-pointer"
              >
                <RotateCcw className="h-3 w-3" />
                Сбросить
              </button>
            </div>
          )}
        </div>
      )}

      <Card className="overflow-hidden">
        {items.length === 0 ? (
          <EmptyState
            icon={<FileCode2 className="h-5 w-5" />}
            title="Скриптов пока нет"
            description="Загрузите .js / .zip сценарий k6, импортируйте ветку из Git или создайте из готового шаблона"
            action={
              canEdit ? (
                <Link to="/scripts/new">
                  <Button size="sm">
                    <Plus className="h-4 w-4" />
                    Добавить скрипт
                  </Button>
                </Link>
              ) : undefined
            }
          />
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={<Search className="h-5 w-5" />}
            title="По запросу ничего не найдено"
            description={
              q.trim()
                ? `Нет совпадений для «${q.trim()}»${sourceFilter !== 'all' ? ' в выбранной категории' : ''}.`
                : 'В выбранной категории сейчас нет скриптов.'
            }
            action={
              <Button variant="outline" size="xs" onClick={resetFilters}>
                <RotateCcw className="h-3.5 w-3.5" />
                Сбросить фильтры
              </Button>
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50/80 dark:bg-[#151d2c] text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400 border-b border-slate-200/90 dark:border-[#232e44]">
                <tr>
                  <th className="text-left font-semibold px-4 py-2.5">Скрипт</th>
                  <th className="text-left font-semibold px-3 py-2.5">Версия</th>
                  <th className="text-left font-semibold px-3 py-2.5">Источник / Профили</th>
                  <th className="text-left font-semibold px-3 py-2.5">Последний запуск</th>
                  <th className="text-left font-semibold px-3 py-2.5">Обновлён</th>
                  <th className="text-right font-semibold px-4 py-2.5">Действия</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                {filtered.map((s) => {
                  const v = s.latestVersion;
                  const activeRun = s.activeRun;
                  const lastRun = s.lastRun;
                  const codeHref = v
                    ? canEdit && v.hasFiles !== false
                      ? `/scripts/${s.id}/versions/${v.id}/edit`
                      : `/scripts/${s.id}/versions/${v.id}`
                    : `/scripts/${s.id}`;

                  return (
                    <tr
                      key={s.id}
                      onClick={(e) => handleRowClick(e, s.id)}
                      className="hover:bg-slate-50/80 dark:hover:bg-[#161f31]/80 transition-colors group cursor-pointer"
                    >
                      <td className="px-4 py-2.5 max-w-xs">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <Link
                            to={`/scripts/${s.id}`}
                            className="font-medium text-slate-900 dark:text-slate-100 group-hover:text-indigo-600 dark:group-hover:text-indigo-400 hover:underline transition-colors"
                          >
                            {s.name}
                          </Link>
                          {v && !v.hasFiles && (
                            <Badge variant="danger">
                              <AlertTriangle className="h-3 w-3" />
                              Нет файлов
                            </Badge>
                          )}
                          {v && v.hasFiles && !v.validForModel && (
                            <Badge variant="warning">Ошибка опций</Badge>
                          )}
                        </div>
                        {s.description && (
                          <div
                            title={s.description}
                            className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 line-clamp-1"
                          >
                            {s.description}
                          </div>
                        )}
                      </td>

                      <td className="px-3 py-2.5 whitespace-nowrap">
                        {v ? (
                          <div className="flex items-center gap-1.5">
                            <Link to={`/scripts/${s.id}/versions/${v.id}`}>
                              <Badge
                                variant="neutral"
                                className="font-mono hover:ring-indigo-400 dark:hover:ring-indigo-400 transition-all"
                              >
                                v{v.number}
                              </Badge>
                            </Link>
                            <span
                              title={v.entrypoint}
                              className="text-xs font-mono text-slate-600 dark:text-slate-300 truncate max-w-[130px]"
                            >
                              {v.entrypoint}
                            </span>
                            <span className="text-[11px] text-slate-400 tabular-nums">
                              · {v.operationsCount} оп.
                            </span>
                          </div>
                        ) : (
                          <span className="text-xs text-slate-400">—</span>
                        )}
                      </td>

                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {s.gitBranch ? (
                            <Badge variant="info" className="font-mono">
                              <GitBranch className="h-3 w-3" />
                              {s.gitRepoName ? `${s.gitRepoName}:` : ''}
                              {s.gitBranch}
                            </Badge>
                          ) : (
                            <Badge variant="neutral">{v?.sourceLabel || 'Локальный'}</Badge>
                          )}
                          {s.profilesCount > 0 ? (
                            <Badge variant="default">
                              <Layers className="h-3 w-3" />
                              {s.profilesCount} проф.
                            </Badge>
                          ) : s.loadDefined ? (
                            <Badge variant="success">База</Badge>
                          ) : null}
                        </div>
                      </td>

                      <td
                        className="px-3 py-2.5 whitespace-nowrap"
                        data-no-row-nav={activeRun ? 'true' : undefined}
                      >
                        {activeRun ? (
                          <div
                            className="inline-flex items-center gap-2"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <Link to={`/runs/${activeRun.id}`}>
                              <Badge variant="success" dot pulse>
                                #{activeRun.id} идёт
                              </Badge>
                            </Link>
                            {canEdit && (
                              <Button
                                variant="danger"
                                size="xs"
                                className="h-6.5 px-2"
                                loading={stoppingIds.has(activeRun.id)}
                                title={`Остановить активный прогон #${activeRun.id}`}
                                onClick={async (e) => {
                                  e.stopPropagation();
                                  const ok = await confirm({
                                    title: 'Остановить выполняющийся скрипт?',
                                    message: `Остановить активный запуск #${activeRun.id} скрипта «${s.name}»?`,
                                    confirmText: 'Остановить',
                                    variant: 'warning',
                                  });
                                  if (ok) stopMutation.mutate(activeRun.id);
                                }}
                              >
                                <Square className="h-2.5 w-2.5 fill-current" />
                                <span className="hidden xl:inline text-[11px]">Стоп</span>
                              </Button>
                            )}
                          </div>
                        ) : lastRun ? (
                          <Link to={`/runs/${lastRun.id}`} className="inline-flex items-center">
                            <Badge variant={runStatusMeta(lastRun.status, lastRun.thresholdsFailed).variant} dot>
                              #{lastRun.id} · {runStatusMeta(lastRun.status, lastRun.thresholdsFailed).label}
                            </Badge>
                          </Link>
                        ) : (
                          <span className="text-xs text-slate-400 dark:text-slate-500">—</span>
                        )}
                      </td>

                      <td className="px-3 py-2.5 whitespace-nowrap text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                        {v?.createdAt ? fmtShortDate(v.createdAt) : '—'}
                      </td>

                      <td
                        className="px-4 py-2.5 text-right whitespace-nowrap cursor-default"
                        data-no-row-nav="true"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div className="inline-flex items-center gap-1.5">
                          <Link to={codeHref}>
                            <Button variant="ghost" size="xs" title="Код и файлы">
                              <Code2 className="h-3.5 w-3.5" />
                              <span className="hidden xl:inline">Код</span>
                            </Button>
                          </Link>
                          <Link to={`/scripts/${s.id}/load`}>
                            <Button variant="outline" size="xs" title="Нагрузка и профили">
                              <Sliders className="h-3.5 w-3.5" />
                              <span className="hidden lg:inline">Нагрузка</span>
                            </Button>
                          </Link>
                          {canEdit && (
                            <Link to={`/scripts/${s.id}/run`}>
                              <Button variant="primary" size="xs">
                                <Play className="h-3 w-3 fill-current" />
                                Запустить
                              </Button>
                            </Link>
                          )}
                          {canEdit && !activeRun && (
                            <span className="pl-1.5 ml-0.5 border-l border-slate-200/80 dark:border-[#243047] inline-flex">
                              <Button
                                variant="ghost"
                                size="icon"
                                loading={deletingIds.has(s.id)}
                                title={`Удалить «${s.name}»`}
                                aria-label={`Удалить скрипт ${s.name}`}
                                className="h-7 w-7 text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:text-slate-500 dark:hover:text-rose-400 dark:hover:bg-rose-500/10"
                                onClick={async (e) => {
                                  e.stopPropagation();
                                  const ok = await confirm({
                                    title: 'Удалить скрипт и все его версии?',
                                    message: `Скрипт «${s.name}» и все его версии будут удалены безвозвратно.`,
                                    confirmText: 'Удалить скрипт',
                                    variant: 'danger',
                                  });
                                  if (ok) deleteMutation.mutate(s.id);
                                }}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </Button>
                            </span>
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
  );
}
