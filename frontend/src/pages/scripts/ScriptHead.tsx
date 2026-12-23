import React, { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import { Badge, Button, Input, Modal, Select, Switch } from '@/components/ui/primitives';
import { HostKeyConfirmModal } from '@/components/shared/HostKeyConfirmModal';
import { useConfirm } from '@/components/ui/ConfirmContext';
import { cn } from '@/lib/utils';
import { useAuth } from '@/context/AuthContext';
import type { HostKeyPromptState } from '@/types/domain';
import {
  BarChart3,
  Bug,
  CloudUpload,
  Code2,
  FileCode2,
  GitBranch,
  Play,
  RefreshCw,
  Sliders,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';

export function ScriptHead({
  script,
  rightActions,
}: {
  script: {
    id: number;
    name: string;
    description?: string | null;
    gitRepoId?: number | null;
    gitBranch?: string | null;
    gitRepoName?: string | null;
    gitEntrypoint?: string | null;
  };
  rightActions?: React.ReactNode;
}) {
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
  const [refreshingRefs, setRefreshingRefs] = useState(false);
  const [extraRefs, setExtraRefs] = useState<any[] | null>(null);
  const [hostKeyPrompt, setHostKeyPrompt] = useState<HostKeyPromptState | null>(null);

  const { data: scriptsCatalog } = useQuery({
    queryKey: ['scripts'],
    queryFn: () => apiFetch('/api/v1/scripts'),
    staleTime: 30_000,
  });

  const cachedScriptDetail = qc
    .getQueriesData<any>({ queryKey: ['script', String(script.id)] })
    .map(([, d]) => d)
    .find((d) => d?.latestVersion);
  const catalogItem = (scriptsCatalog?.items || []).find((s: any) => Number(s.id) === Number(script.id));
  const latestVersion = cachedScriptDetail?.latestVersion || catalogItem?.latestVersion || null;

  const { data: gitMeta, isLoading: loadingBackupMeta } = useQuery({
    queryKey: ['git-backup'],
    queryFn: () => apiFetch('/api/v1/git-backup'),
    enabled: pushOpen && isAdmin,
  });

  const { data: gitReposFallback, isLoading: loadingReposFallback } = useQuery({
    queryKey: ['git-repos'],
    queryFn: () => apiFetch('/api/v1/git-repos'),
    enabled: pushOpen && !isAdmin,
  });

  const deleteMut = useMutation({
    mutationFn: () => apiFetch(`/api/v1/scripts/${script.id}/delete`, { method: 'POST' }),
    onSuccess: () => {
      toast.success('Скрипт удалён');
      qc.invalidateQueries({ queryKey: ['scripts'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
      qc.invalidateQueries({ queryKey: ['schedule'] });
      navigate('/scripts');
    },
    onError: (err: any) => toast.error(err.message),
  });

  const loadingMeta = isAdmin ? loadingBackupMeta : loadingReposFallback;
  const repos: any[] = isAdmin ? gitMeta?.repos || [] : gitReposFallback?.items || [];

  useEffect(() => {
    if (!pushOpen || (isAdmin ? !gitMeta : !gitReposFallback)) return;
    const availRepos: any[] = isAdmin ? gitMeta?.repos || [] : gitReposFallback?.items || [];
    const cfg = isAdmin ? gitMeta?.config : null;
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
  }, [pushOpen, isAdmin, gitMeta, gitReposFallback, script.gitRepoId, script.gitBranch]);

  const selectedRepo = repos.find((r) => String(r.id) === repoId);
  const branchOptions: string[] = (extraRefs ?? selectedRepo?.cachedRefs ?? [])
    .filter((r: any) => r.kind === 'branch')
    .map((r: any) => r.name);

  const handleRefreshRefs = async () => {
    if (!repoId) return;
    setRefreshingRefs(true);
    try {
      const res = await apiFetch(`/api/v1/git-repos/${repoId}/refresh`, { method: 'POST' });
      setExtraRefs(res.refs || []);
      toast.success('Список веток обновлён');
    } catch (err: any) {
      if (err?.data?.hostKeyRequired) setHostKeyPrompt(err.data);
      else toast.error(err.message);
    } finally {
      setRefreshingRefs(false);
    }
  };

  const handlePushToGit = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!repoId) {
      toast.error('Выберите Git-репозиторий');
      return;
    }
    setPushing(true);
    try {
      const res = await apiFetch(`/api/v1/scripts/${script.id}/push-git`, {
        method: 'POST',
        body: {
          repoId: Number(repoId),
          branch: branch.trim() || 'main',
          subdir: subdir.trim(),
          mode,
          commitMessage: commitMessage.trim(),
          bindScript: mode === 'CODE_ONLY' ? bindScript : false,
        },
      });
      toast.success(res?.outcome?.message || 'Скрипт отправлен в Git');
      setPushOpen(false);
      setCommitMessage('');
      qc.invalidateQueries({ queryKey: ['script', String(script.id)] });
      qc.invalidateQueries({ queryKey: ['scripts'] });
      if (isAdmin) {
        qc.invalidateQueries({ queryKey: ['git-backup'] });
      }
    } catch (err: any) {
      if (err?.data?.hostKeyRequired) {
        setHostKeyPrompt(err.data);
      } else {
        toast.error(err.message);
      }
    } finally {
      setPushing(false);
    }
  };

  const handleDeleteScript = async () => {
    const ok = await confirm({
      title: 'Удалить скрипт и все его версии?',
      message: `Скрипт «${script.name}» и все его версии будут удалены безвозвратно.`,
      confirmText: 'Удалить скрипт',
      variant: 'danger',
    });
    if (ok) deleteMut.mutate();
  };

  const targetVid = routeVid || (latestVersion?.id ? String(latestVersion.id) : '');
  const codeTabTo = targetVid
    ? canEdit && latestVersion?.hasFiles !== false
      ? `/scripts/${script.id}/versions/${targetVid}/edit`
      : `/scripts/${script.id}/versions/${targetVid}`
    : `/scripts/${script.id}`;

  const pathname = location.pathname;
  const tabs = [
    {
      to: `/scripts/${script.id}`,
      label: 'Обзор и версии',
      icon: <FileCode2 className="h-3.5 w-3.5" />,
      active: pathname === `/scripts/${script.id}`,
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
            <span className="truncate text-slate-700 dark:text-slate-300">{script.name}</span>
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
              canEdit ? (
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
              )
            )}
            {script.description && (
              <span className="hidden md:inline text-xs text-slate-500 dark:text-slate-400 truncate max-w-md">
                — {script.description}
              </span>
            )}
          </div>
        </div>

        {(canEdit || rightActions) && (
          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            {canEdit && (
              <>
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => setPushOpen(true)}
                  title="Отправить скрипт или полный пакет в Git"
                >
                  <CloudUpload className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                  <span className="hidden sm:inline">Бэкап в Git</span>
                </Button>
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
                  onClick={handleDeleteScript}
                  title="Удалить скрипт"
                  className="h-7 w-7 text-slate-400 hover:text-rose-600 dark:text-slate-500 dark:hover:text-rose-400"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </>
            )}
            {rightActions ||
              (canEdit && (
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

      <div className="flex items-center gap-1 border-b border-slate-200 dark:border-[#232e44] overflow-x-auto">
        {tabs.map((t) => (
          <Link
            key={t.label}
            to={t.to}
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
      </div>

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
              <Button size="sm" loading={pushing} onClick={() => handlePushToGit()}>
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
        {loadingMeta ? (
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
          <form onSubmit={handlePushToGit} className="space-y-3.5 text-xs">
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

      {/* Подтверждение SSH-ключа хоста при отправке в Git */}
      <HostKeyConfirmModal
        prompt={hostKeyPrompt}
        onClose={() => setHostKeyPrompt(null)}
        onUpdatePrompt={setHostKeyPrompt}
        onConfirmed={(res) => {
          if (res.refs) setExtraRefs(res.refs);
          toast.success('Ключ SSH-хоста подтверждён — повторите отправку');
        }}
      />
    </div>
  );
}
