import React, { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import { Badge, Button, Input, Modal, Select, Switch } from '@/components/ui/primitives';
import { HostKeyConfirmModal } from '@/components/shared/HostKeyConfirmModal';
import { useConfirm } from '@/components/ui/ConfirmContext';
import { requestGuardedNavigate } from '@/hooks/useUnsavedChangesGuard';
import { cn } from '@/lib/utils';
import { useAuth } from '@/context/AuthContext';
import type { HostKeyPromptState } from '@/types/domain';
import {
  AlertTriangle,
  BarChart3,
  Bug,
  CheckCircle2,
  CloudUpload,
  Code2,
  Download,
  FileCode2,
  GitBranch,
  Info,
  Play,
  RefreshCw,
  Sliders,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';

interface HeadNotice {
  tone: 'success' | 'info' | 'danger';
  text: string;
  versionId?: number;
  versionNumber?: number;
}

export interface ScriptHeadProps {
  script: {
    id: number;
    name: string;
    description?: string | null;
    gitRepoId?: number | null;
    gitBranch?: string | null;
    gitRepoName?: string | null;
    gitEntrypoint?: string | null;
    latestVersion?: any;
    versions?: any[];
    hasActiveRun?: boolean;
    activeRun?: any;
    activeRuns?: any[];
  };
  rightActions?: React.ReactNode;
}

export const ScriptHead = React.memo(function ScriptHead({ script, rightActions }: ScriptHeadProps) {
  const { isAdmin, canEdit } = useAuth();
  const qc = useQueryClient();
  const location = useLocation();
  const navigate = useNavigate();
  const confirm = useConfirm();
  const { vid: routeVid } = useParams<{ id?: string; vid?: string }>();

  const [pushOpen, setPushOpen] = useState(false);
  const [repoId, setRepoId] = useState('');
  const [branch, setBranch] = useState('main');
  const [subdir, setSubdir] = useState('');
  const [mode, setMode] = useState<'FULL_BACKUP' | 'CODE_ONLY'>('FULL_BACKUP');
  const [bindScript, setBindScript] = useState(true);
  const [commitMessage, setCommitMessage] = useState('');
  const [pushing, setPushing] = useState(false);
  const [pushModalError, setPushModalError] = useState<string | null>(null);
  const [refreshingRefs, setRefreshingRefs] = useState(false);
  const [extraRefs, setExtraRefs] = useState<any[] | null>(null);
  const [hostKeyPrompt, setHostKeyPrompt] = useState<HostKeyPromptState | null>(null);
  const [headNotice, setHeadNotice] = useState<HeadNotice | null>(null);
  const [pulledLatestOverride, setPulledLatestOverride] = useState<any | null>(null);

  useEffect(() => {
    setHeadNotice(null);
    setPulledLatestOverride(null);
  }, [script.id]);

  const scriptIdStr = String(script.id);
  const scriptIdNum = Number(script.id);

  const propLatestVersion =
    script.latestVersion !== undefined
      ? script.latestVersion
      : Array.isArray(script.versions) && script.versions.length > 0
        ? script.versions[0]
        : undefined;
  const propHasActiveRun =
    script.hasActiveRun !== undefined
      ? Boolean(script.hasActiveRun)
      : script.activeRun !== undefined
        ? Boolean(script.activeRun)
        : Array.isArray(script.activeRuns)
          ? script.activeRuns.length > 0
          : undefined;

  const cachedScriptDetail =
    qc
      .getQueriesData<any>({ queryKey: ['script', scriptIdStr] })
      .map(([, d]) => d)
      .find((d) => d?.latestVersion !== undefined || d?.activeRuns !== undefined) ||
    qc
      .getQueriesData<any>({ queryKey: ['script', scriptIdNum] })
      .map(([, d]) => d)
      .find((d) => d?.latestVersion !== undefined || d?.activeRuns !== undefined) ||
    null;

  const cachedCatalog = qc.getQueryData<any>(['scripts']);
  const cachedCatalogItem = (cachedCatalog?.items || []).find((s: any) => Number(s.id) === scriptIdNum) || null;

  const hasKnownVersion =
    propLatestVersion !== undefined ||
    cachedScriptDetail?.latestVersion !== undefined ||
    cachedCatalogItem !== null;
  const hasKnownActiveRun =
    propHasActiveRun !== undefined ||
    cachedScriptDetail?.activeRuns !== undefined ||
    cachedCatalogItem !== null;

  const needCatalogFallback = !hasKnownVersion || !hasKnownActiveRun;

  const { data: fetchedCatalog } = useQuery({
    queryKey: ['scripts'],
    queryFn: ({ signal }) => apiFetch('/api/v1/scripts', { signal }),
    staleTime: 30_000,
    enabled: needCatalogFallback,
  });

  const catalogItem =
    cachedCatalogItem || (fetchedCatalog?.items || []).find((s: any) => Number(s.id) === scriptIdNum) || null;

  const latestVersion =
    pulledLatestOverride ||
    (propLatestVersion !== undefined ? propLatestVersion : null) ||
    cachedScriptDetail?.latestVersion ||
    catalogItem?.latestVersion ||
    null;

  const hasActiveRun =
    propHasActiveRun !== undefined
      ? propHasActiveRun
      : Boolean(
          catalogItem?.activeRun ||
            (cachedScriptDetail?.activeRuns && cachedScriptDetail.activeRuns.length > 0)
        );

  const cachedRouteVer = routeVid
    ? qc.getQueryData<any>(['script-version', scriptIdStr, String(routeVid)])?.version
    : null;

  const { data: gitMeta, isLoading: loadingBackupMeta } = useQuery({
    queryKey: ['git-backup'],
    queryFn: ({ signal }) => apiFetch('/api/v1/git-backup', { signal }),
    enabled: pushOpen && isAdmin,
    staleTime: 60_000,
  });

  const gitPullMut = useMutation({
    mutationFn: () => apiFetch(`/api/v1/scripts/${script.id}/git-latest`, { method: 'POST' }),
    onMutate: () => setHeadNotice(null),
    onSuccess: (res: any) => {
      const pulledVer = res?.version;
      const prevVid = latestVersion?.id != null ? Number(latestVersion.id) : null;
      const nextVid = pulledVer?.id != null ? Number(pulledVer.id) : null;
      const shortCommit = pulledVer?.commitHash ? String(pulledVer.commitHash).slice(0, 8) : '';
      const isAlreadyUpToDate = prevVid !== null && nextVid !== null && prevVid === nextVid;

      if (pulledVer) {
        setPulledLatestOverride(pulledVer);
        qc.setQueryData(['scripts'], (old: any) => {
          if (!old?.items) return old;
          return {
            ...old,
            items: old.items.map((item: any) =>
              Number(item.id) === scriptIdNum ? { ...item, latestVersion: pulledVer } : item
            ),
          };
        });
      }

      qc.invalidateQueries({ queryKey: ['script', scriptIdStr] });
      qc.invalidateQueries({ queryKey: ['script-version', scriptIdStr] });
      qc.invalidateQueries({ queryKey: ['script-load', scriptIdStr] });
      qc.invalidateQueries({ queryKey: ['script-run-init', scriptIdStr] });
      qc.invalidateQueries({ queryKey: ['scripts'] });

      if (isAlreadyUpToDate) {
        const msg = `Ветка ${script.gitBranch || 'Git'} актуальна — новых коммитов нет (активна v${pulledVer.number}${
          shortCommit ? ` · ${shortCommit}` : ''
        })`;
        setHeadNotice({ tone: 'info', text: msg });
        toast.info(msg);
      } else {
        const msg = `Подтянут новый коммит${shortCommit ? ` ${shortCommit}` : ''} из ${
          script.gitBranch || 'Git'
        } → активирована версия v${pulledVer?.number ?? '?'}`;
        setHeadNotice({
          tone: 'success',
          text: msg,
          versionId: nextVid ?? undefined,
          versionNumber: pulledVer?.number,
        });
        toast.success(msg);
      }
    },
    onError: (err: any) => {
      if (err?.data?.hostKeyRequired) {
        setHostKeyPrompt(err.data);
      } else {
        const msg = err?.message || 'Не удалось синхронизировать ветку Git';
        setHeadNotice({ tone: 'danger', text: `Ошибка синхронизации с Git: ${msg}` });
        toast.error(msg);
      }
    },
  });

  const deleteMut = useMutation({
    mutationFn: () => apiFetch(`/api/v1/scripts/${script.id}/delete`, { method: 'POST' }),
    onMutate: () => setHeadNotice(null),
    onSuccess: () => {
      toast.success('Скрипт удалён');
      qc.invalidateQueries({ queryKey: ['scripts'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
      qc.invalidateQueries({ queryKey: ['schedule'] });
      navigate('/scripts');
    },
    onError: (err: any) => {
      const msg = err?.message || 'Не удалось удалить скрипт';
      setHeadNotice({ tone: 'danger', text: msg });
      toast.error(msg);
    },
  });

  const repos: any[] = gitMeta?.repos || [];

  useEffect(() => {
    if (!pushOpen || !isAdmin || !gitMeta) return;
    const availRepos: any[] = gitMeta?.repos || [];
    const cfg = gitMeta?.config;
    if (script.gitRepoId && availRepos.some((r) => r.id === script.gitRepoId)) {
      setRepoId(String(script.gitRepoId));
      setBranch(script.gitBranch || 'main');
      setSubdir('');
      setMode('CODE_ONLY');
    } else if (cfg?.repoId && availRepos.some((r) => r.id === cfg.repoId)) {
      setRepoId(String(cfg.repoId));
      setBranch(cfg.branch || 'main');
      setSubdir(cfg.subdir || '');
      setMode('FULL_BACKUP');
    } else if (availRepos.length > 0) {
      setRepoId(String(availRepos[0].id));
      setBranch('main');
      setSubdir('');
      setMode('FULL_BACKUP');
    }
    setExtraRefs(null);
    setPushModalError(null);
  }, [pushOpen, isAdmin, gitMeta, script.gitRepoId, script.gitBranch]);

  const selectedRepo = repos.find((r) => String(r.id) === repoId);
  const branchOptions: string[] = (extraRefs ?? selectedRepo?.cachedRefs ?? [])
    .filter((r: any) => r.kind === 'branch')
    .map((r: any) => r.name);

  const handleRefreshRefs = async () => {
    if (!repoId) return;
    setRefreshingRefs(true);
    setPushModalError(null);
    try {
      const res = await apiFetch(`/api/v1/git-repos/${repoId}/refresh`, { method: 'POST' });
      setExtraRefs(res.refs || []);
      toast.success('Список веток обновлён');
    } catch (err: any) {
      if (err?.data?.hostKeyRequired) {
        setHostKeyPrompt(err.data);
      } else {
        const msg = err?.message || 'Не удалось обновить список веток';
        setPushModalError(msg);
        toast.error(msg);
      }
    } finally {
      setRefreshingRefs(false);
    }
  };

  const handlePushToGit = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!repoId) {
      setPushModalError('Выберите Git-репозиторий');
      toast.error('Выберите Git-репозиторий');
      return;
    }
    setPushing(true);
    setPushModalError(null);
    try {
      const targetBranch = branch.trim() || 'main';
      const res = await apiFetch(`/api/v1/scripts/${script.id}/push-git`, {
        method: 'POST',
        body: {
          repoId: Number(repoId),
          branch: targetBranch,
          subdir: subdir.trim(),
          mode,
          commitMessage: commitMessage.trim(),
          bindScript: mode === 'CODE_ONLY' ? bindScript : false,
        },
      });
      const outcome = res?.outcome;
      const shortCommit = outcome?.commit ? String(outcome.commit).slice(0, 8) : '';
      const msg =
        outcome?.message ||
        (outcome?.changed === false
          ? `Ветка ${outcome?.branch || targetBranch} уже актуальна — новых изменений для коммита нет`
          : `Отправлен коммит${shortCommit ? ` ${shortCommit}` : ''} в ветку ${outcome?.branch || targetBranch}`);

      setHeadNotice({
        tone: outcome?.changed === false ? 'info' : 'success',
        text: msg,
      });
      toast.success(msg);
      setPushOpen(false);
      setCommitMessage('');
      qc.invalidateQueries({ queryKey: ['script', scriptIdStr] });
      qc.invalidateQueries({ queryKey: ['scripts'] });
      if (isAdmin) {
        qc.invalidateQueries({ queryKey: ['git-backup'] });
      }
    } catch (err: any) {
      if (err?.data?.hostKeyRequired) {
        setHostKeyPrompt(err.data);
      } else {
        const msg = err?.message || 'Не удалось отправить скрипт в Git';
        setPushModalError(msg);
        toast.error(msg);
      }
    } finally {
      setPushing(false);
    }
  };

  const handleDeleteScript = async () => {
    if (hasActiveRun) {
      const msg = 'Нельзя удалить скрипт, пока выполняется или ожидает активный прогон.';
      setHeadNotice({ tone: 'danger', text: msg });
      toast.warning(msg);
      return;
    }
    const ok = await confirm({
      title: 'Удалить скрипт и все его версии?',
      message: `Скрипт «${script.name}» и все его версии будут удалены безвозвратно.`,
      confirmText: 'Удалить скрипт',
      variant: 'danger',
    });
    if (ok) deleteMut.mutate();
  };

  const targetVid = routeVid || (latestVersion?.id ? String(latestVersion.id) : '');
  const targetHasFiles = routeVid
    ? (cachedRouteVer?.hasFiles ?? latestVersion?.hasFiles) !== false
    : latestVersion?.hasFiles !== false;
  const codeTabTo = targetVid
    ? canEdit && targetHasFiles
      ? `/scripts/${script.id}/versions/${targetVid}/edit`
      : `/scripts/${script.id}/versions/${targetVid}`
    : `/scripts/${script.id}`;

  const pathname = location.pathname;
  const isOverviewTab = pathname === `/scripts/${script.id}`;
  const pushFormId = `git-push-form-${script.id}`;

  const tabs = [
    {
      to: `/scripts/${script.id}`,
      label: 'Обзор и версии',
      icon: <FileCode2 className="h-3.5 w-3.5" />,
      active: isOverviewTab,
    },
    ...(targetVid
      ? [
          {
            to: codeTabTo,
            label: 'Код и файлы',
            icon: <Code2 className="h-3.5 w-3.5" />,
            active: pathname.startsWith(`/scripts/${script.id}/versions/`),
          },
        ]
      : []),
    {
      to: `/scripts/${script.id}/load`,
      label: 'Нагрузка и профили',
      icon: <Sliders className="h-3.5 w-3.5" />,
      active: pathname.startsWith(`/scripts/${script.id}/load`),
    },
    {
      to: `/scripts/${script.id}/charts`,
      label: 'Графики отчёта',
      icon: <BarChart3 className="h-3.5 w-3.5" />,
      active: pathname.startsWith(`/scripts/${script.id}/charts`),
    },
    ...(canEdit
      ? [
          {
            to: `/scripts/${script.id}/run`,
            label: 'Запуск',
            icon: <Play className="h-3.5 w-3.5" />,
            active: pathname.startsWith(`/scripts/${script.id}/run`),
          },
        ]
      : []),
  ];

  return (
    <div className="mb-3.5 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
            <Link to="/scripts" className="hover:text-indigo-600 dark:hover:text-indigo-400 transition-colors">
              Скрипты
            </Link>
            <span className="text-slate-300 dark:text-slate-600">/</span>
            {isOverviewTab ? (
              <span className="truncate text-slate-700 dark:text-slate-300">{script.name}</span>
            ) : (
              <Link
                to={`/scripts/${script.id}`}
                className="truncate text-slate-700 dark:text-slate-300 hover:text-indigo-600 dark:hover:text-indigo-400 transition-colors"
              >
                {script.name}
              </Link>
            )}
          </div>

          <div className="mt-0.5 flex flex-wrap items-center gap-2">
            <h1 className="text-lg font-semibold tracking-tight text-slate-900 dark:text-slate-50 break-words">
              {script.name}
            </h1>
            {latestVersion && (
              <Badge variant="neutral" className="font-mono">
                v{latestVersion.number}
              </Badge>
            )}
            {script.gitBranch && (
              <div className="inline-flex items-center gap-1">
                {isAdmin ? (
                  <button
                    type="button"
                    onClick={() => setPushOpen(true)}
                    title="Привязанная ветка Git — нажмите для отправки в Git"
                    className="inline-flex items-center gap-1 rounded-md bg-indigo-50/90 px-2 py-0.5 text-[11px] leading-4 font-mono font-medium text-indigo-700 ring-1 ring-inset ring-indigo-200/90 hover:bg-indigo-100/80 dark:bg-indigo-500/18 dark:text-indigo-200 dark:ring-indigo-400/35 dark:hover:bg-indigo-500/25 cursor-pointer transition-colors"
                  >
                    <GitBranch className="h-3 w-3 shrink-0" />
                    <span>
                      {script.gitRepoName ? `${script.gitRepoName}:` : ''}
                      {script.gitBranch}
                    </span>
                  </button>
                ) : (
                  <Badge variant="info" className="font-mono" title="Привязанная ветка Git">
                    <GitBranch className="h-3 w-3" />
                    {script.gitRepoName ? `${script.gitRepoName}:` : ''}
                    {script.gitBranch}
                  </Badge>
                )}

                {canEdit && script.gitRepoId && (
                  <button
                    type="button"
                    disabled={gitPullMut.isPending}
                    onClick={() => gitPullMut.mutate()}
                    title={`Подтянуть свежие коммиты из ветки ${script.gitBranch}`}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-1.5 py-0.5 text-[11px] leading-4 font-medium text-slate-600 hover:bg-slate-50 hover:text-indigo-600 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-300 dark:hover:bg-[#1c263a] dark:hover:text-indigo-300 cursor-pointer disabled:opacity-50 transition-colors"
                  >
                    <RefreshCw className={cn('h-3 w-3 shrink-0', gitPullMut.isPending && 'animate-spin')} />
                    <span className="hidden sm:inline">Git pull</span>
                  </button>
                )}
              </div>
            )}
            {script.description && (
              <span
                title={script.description}
                className="hidden md:inline text-xs text-slate-500 dark:text-slate-400 truncate max-w-md"
              >
                — {script.description}
              </span>
            )}
          </div>
          {script.description && (
            <p
              title={script.description}
              className="md:hidden mt-0.5 text-xs text-slate-500 dark:text-slate-400 line-clamp-1"
            >
              {script.description}
            </p>
          )}
        </div>

        {(canEdit || rightActions) && (
          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            {isAdmin && (
              <Button
                variant="ghost"
                size="xs"
                onClick={() => setPushOpen(true)}
                title="Отправить скрипт или полный пакет в Git"
              >
                <CloudUpload className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                <span className="hidden sm:inline">Бэкап в Git</span>
              </Button>
            )}
            {canEdit && (
              <>
                <Link to={`/sandbox?script=${script.id}`}>
                  <Button variant="ghost" size="xs" title="Открыть в песочнице">
                    <Bug className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">Песочница</span>
                  </Button>
                </Link>
                <Button
                  variant="ghost"
                  size="icon"
                  loading={deleteMut.isPending}
                  disabled={hasActiveRun}
                  onClick={handleDeleteScript}
                  title={
                    hasActiveRun
                      ? 'Нельзя удалить скрипт во время активного прогона'
                      : `Удалить скрипт «${script.name}»`
                  }
                  aria-label="Удалить скрипт"
                  className="h-7 w-7 text-slate-400 hover:text-rose-600 dark:text-slate-500 dark:hover:text-rose-400"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </>
            )}
            {rightActions ||
              (canEdit && !pathname.startsWith(`/scripts/${script.id}/run`) && (
                <Link to={`/scripts/${script.id}/run`}>
                  <Button variant="primary" size="sm">
                    <Play className="h-3.5 w-3.5 fill-current" />
                    Запустить
                  </Button>
                </Link>
              ))}
          </div>
        )}
      </div>

      {headNotice && (
        <div
          role={headNotice.tone === 'danger' ? 'alert' : 'status'}
          className={cn(
            'rounded-xl border px-3.5 py-2 text-xs flex flex-wrap items-center justify-between gap-2',
            headNotice.tone === 'danger'
              ? 'border-rose-200 bg-rose-50/90 text-rose-800 dark:border-rose-500/35 dark:bg-rose-950/30 dark:text-rose-200'
              : headNotice.tone === 'success'
                ? 'border-emerald-200 bg-emerald-50/90 text-emerald-900 dark:border-emerald-500/35 dark:bg-emerald-950/30 dark:text-emerald-200'
                : 'border-indigo-200 bg-indigo-50/90 text-indigo-900 dark:border-indigo-500/35 dark:bg-indigo-950/30 dark:text-indigo-200'
          )}
        >
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            {headNotice.tone === 'danger' ? (
              <AlertTriangle className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400 shrink-0" />
            ) : headNotice.tone === 'success' ? (
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            ) : (
              <Info className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
            )}
            <span className="break-words">{headNotice.text}</span>
            {headNotice.versionId != null && (
              <button
                type="button"
                onClick={() => {
                  const dest = canEdit
                    ? `/scripts/${script.id}/versions/${headNotice.versionId}/edit`
                    : `/scripts/${script.id}/versions/${headNotice.versionId}`;
                  void requestGuardedNavigate(dest, navigate);
                }}
                className="inline-flex items-center gap-1 font-semibold underline hover:opacity-80 cursor-pointer"
              >
                <Download className="h-3 w-3" />
                Открыть v{headNotice.versionNumber} →
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={() => setHeadNotice(null)}
            className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-100 shrink-0 cursor-pointer"
            aria-label="Закрыть сообщение"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <nav
        aria-label="Разделы скрипта"
        className="flex items-center gap-1 border-b border-slate-200 dark:border-[#232e44] overflow-x-auto"
      >
        {tabs.map((t) => (
          <Link
            key={t.label}
            to={t.to}
            aria-current={t.active ? 'page' : undefined}
            className={cn(
              'inline-flex items-center gap-1.5 border-b-2 -mb-px px-3 py-1.5 text-[13px] font-medium whitespace-nowrap transition-colors',
              t.active
                ? 'border-indigo-600 text-indigo-600 dark:border-indigo-400 dark:text-indigo-400'
                : 'border-transparent text-slate-500 hover:border-slate-300 hover:text-slate-800 dark:text-slate-400 dark:hover:border-[#36486b] dark:hover:text-slate-200'
            )}
          >
            {t.icon}
            <span>{t.label}</span>
          </Link>
        ))}
      </nav>

      {/* Модальное окно отправки скрипта в Git */}
      <Modal
        open={pushOpen}
        onClose={() => setPushOpen(false)}
        title={
          <span className="flex items-center gap-2">
            <GitBranch className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
            Отправить «{script.name}» в Git
          </span>
        }
        footer={
          repos.length > 0 ? (
            <>
              <Button variant="outline" size="sm" onClick={() => setPushOpen(false)}>
                Отмена
              </Button>
              <Button type="submit" form={pushFormId} size="sm" loading={pushing}>
                <CloudUpload className="h-3.5 w-3.5" />
                Отправить коммит в Git
              </Button>
            </>
          ) : (
            <Button variant="outline" size="sm" onClick={() => setPushOpen(false)}>
              Закрыть
            </Button>
          )
        }
      >
        {loadingBackupMeta ? (
          <div className="py-6 text-center text-xs text-slate-500 dark:text-slate-400">
            Загрузка списка репозиториев…
          </div>
        ) : repos.length === 0 ? (
          <div className="space-y-3 text-xs text-slate-600 dark:text-slate-300">
            <p>В системе ещё не добавлено ни одного Git-репозитория.</p>
            <Link to="/git-repos" onClick={() => setPushOpen(false)}>
              <Button size="sm">
                <GitBranch className="h-3.5 w-3.5" />
                Добавить Git-репозиторий →
              </Button>
            </Link>
          </div>
        ) : (
          <form id={pushFormId} onSubmit={handlePushToGit} className="space-y-3.5 text-xs">
            {pushModalError && (
              <div
                role="alert"
                className="rounded-lg border border-rose-200 bg-rose-50 dark:border-rose-500/35 dark:bg-rose-950/30 px-3 py-2 text-xs text-rose-800 dark:text-rose-200 flex items-start gap-2"
              >
                <AlertTriangle className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                <span className="break-words">{pushModalError}</span>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setMode('FULL_BACKUP')}
                className={cn(
                  'rounded-lg border p-3 text-left transition-colors cursor-pointer',
                  mode === 'FULL_BACKUP'
                    ? 'border-indigo-500 bg-indigo-50/70 text-slate-900 ring-1 ring-indigo-500/40 dark:border-indigo-400 dark:bg-indigo-500/15 dark:text-slate-100'
                    : 'border-slate-200 bg-slate-50/50 text-slate-700 hover:bg-slate-100 dark:border-[#2d3a54] dark:bg-[#0d1320] dark:text-slate-300 dark:hover:bg-[#161f33]'
                )}
              >
                <div className="font-semibold">Полный пакет скрипта</div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                  Код + нагрузка + профили + графики отчёта (<code>scripts/…</code>)
                </div>
              </button>
              <button
                type="button"
                onClick={() => setMode('CODE_ONLY')}
                className={cn(
                  'rounded-lg border p-3 text-left transition-colors cursor-pointer',
                  mode === 'CODE_ONLY'
                    ? 'border-indigo-500 bg-indigo-50/70 text-slate-900 ring-1 ring-indigo-500/40 dark:border-indigo-400 dark:bg-indigo-500/15 dark:text-slate-100'
                    : 'border-slate-200 bg-slate-50/50 text-slate-700 hover:bg-slate-100 dark:border-[#2d3a54] dark:bg-[#0d1320] dark:text-slate-300 dark:hover:bg-[#161f33]'
                )}
              >
                <div className="font-semibold">Только код сценария</div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                  Исходные файлы k6 напрямую в каталог ветки репозитория
                </div>
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
              <div className="sm:col-span-7">
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Git-репозиторий *</label>
                <Select
                  value={repoId}
                  onChange={(e) => {
                    setRepoId(e.target.value);
                    setExtraRefs(null);
                  }}
                >
                  {repos.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name} ({r.url})
                    </option>
                  ))}
                </Select>
              </div>

              <div className="sm:col-span-5">
                <div className="flex items-center justify-between mb-1">
                  <label className="font-medium text-slate-700 dark:text-slate-300">Ветка *</label>
                  <button
                    type="button"
                    disabled={!repoId || refreshingRefs}
                    onClick={handleRefreshRefs}
                    className="inline-flex items-center gap-1 text-[11px] text-indigo-600 dark:text-indigo-400 hover:underline disabled:opacity-40 cursor-pointer"
                  >
                    <RefreshCw className={cn('h-3 w-3', refreshingRefs && 'animate-spin')} />
                    Обновить
                  </button>
                </div>
                <Input
                  required
                  list={`git-push-branches-${script.id}`}
                  value={branch}
                  onChange={(e) => setBranch(e.target.value)}
                  placeholder="main"
                  className="font-mono"
                />
                <datalist id={`git-push-branches-${script.id}`}>
                  {branchOptions.map((b) => (
                    <option key={b} value={b} />
                  ))}
                </datalist>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Подкаталог в репозитории
                </label>
                <Input
                  value={subdir}
                  onChange={(e) => setSubdir(e.target.value)}
                  placeholder={mode === 'FULL_BACKUP' ? 'корень репозитория' : 'например: scenarios/checkout'}
                  className="font-mono"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Сообщение коммита</label>
                <Input
                  value={commitMessage}
                  onChange={(e) => setCommitMessage(e.target.value)}
                  placeholder={
                    mode === 'FULL_BACKUP' ? `backup(script): ${script.name}` : `feat(script): ${script.name}`
                  }
                />
              </div>
            </div>

            {mode === 'CODE_ONLY' && (
              <Switch
                checked={bindScript}
                onChange={setBindScript}
                label={
                  <span className="text-xs">
                    Привязать скрипт к этой ветке для последующего импорта коммитов
                  </span>
                }
              />
            )}
          </form>
        )}
      </Modal>

      {/* Подтверждение SSH-ключа хоста при работе с Git */}
      <HostKeyConfirmModal
        prompt={hostKeyPrompt}
        onClose={() => setHostKeyPrompt(null)}
        onUpdatePrompt={setHostKeyPrompt}
        onConfirmed={(res) => {
          if (res.refs) setExtraRefs(res.refs);
          toast.success('Ключ SSH-хоста подтверждён — повторите операцию');
        }}
      />
    </div>
  );
});
