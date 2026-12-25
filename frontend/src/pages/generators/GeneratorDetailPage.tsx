import React, { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronDown,
  Clipboard,
  FileText,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  Sliders,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { cn, copyToClipboard, deployOpLabel, deployStatusMeta, fmtDateTime, genStatusMeta } from '@/lib/utils';
import { useAuth } from '@/context/AuthContext';
import { useConfirm } from '@/components/ui/ConfirmContext';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  Input,
  KpiTile,
  Modal,
  openModalStack,
  PageHeader,
  SectionHeading,
  Select,
  Spinner,
  Switch,
} from '@/components/ui/primitives';

interface GeneratorDetailDto {
  id: number;
  name: string;
  host: string;
  sshPort: number;
  status: string;
  statusLabel: string;
  maintenance: boolean;
  busy: boolean;
  connected: boolean;
  availableForRuns: boolean;
  cpu?: number | null;
  memPct?: number | null;
  netRx?: string | null;
  netTx?: string | null;
  load1?: number | null;
  diskFreeGb?: number | null;
  sockets?: number | null;
  cpuHot: boolean;
  clockOffsetMs?: number | null;
  clockWarn: boolean;
  clockBad: boolean;
  agentVersion?: string | null;
  k6Version?: string | null;
  agentDrift: boolean;
  k6Drift: boolean;
  hasDrift: boolean;
  defaultAgent?: string | null;
  defaultK6?: string | null;
  activeRuns: number;
  maxConcurrentRuns: number;
  lastHeartbeatAt?: string | null;
  installMode?: string | null;
  installDir?: string | null;
  supervisor?: string | null;
  osName?: string | null;
  arch?: string | null;
  serverUrl?: string | null;
  ulimitNofile?: string | number | null;
  activeRunId?: number | null;
  activeRunIds?: number[] | null;
}

interface DeploymentItem {
  id: number;
  operation: string;
  status: string;
  error?: string | null;
  startedBy?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
}

interface RecentRunItem {
  id: number;
  name?: string | null;
  scriptName?: string | null;
  status: string;
  startedAt?: string | null;
  finishedAt?: string | null;
}

interface DistOption {
  id: number;
  kind?: string;
  label?: string;
  version: string;
  arch: string;
  isDefault: boolean;
}

interface GeneratorDetailResponse {
  generator: GeneratorDetailDto;
  history: DeploymentItem[];
  recentRuns?: RecentRunItem[];
  agents: DistOption[];
  k6s: DistOption[];
}

function fmtDuration(startedAt?: string | null, finishedAt?: string | null): string {
  if (!startedAt) return '—';
  const start = Date.parse(startedAt);
  const end = finishedAt ? Date.parse(finishedAt) : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return '—';
  const sec = Math.round((end - start) / 1000);
  if (sec < 60) return `${sec} с`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min} м ${rem} с` : `${min} м`;
}

interface AgentLogModalProps {
  generatorId: string;
  generatorName: string;
  onClose: () => void;
}

const AgentLogModal = memo(function AgentLogModal({
  generatorId,
  generatorName,
  onClose,
}: AgentLogModalProps) {
  const [logLines, setLogLines] = useState(200);
  const [logFilter, setLogFilter] = useState('');
  const deferredLogFilter = useDeferredValue(logFilter);
  const [logCopied, setLogCopied] = useState(false);
  const logPreRef = useRef<HTMLPreElement | null>(null);
  const logCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (logCopyTimerRef.current) clearTimeout(logCopyTimerRef.current);
    };
  }, []);

  const logQuery = useQuery<{ log: string }>({
    queryKey: ['generator-log', generatorId, logLines],
    queryFn: ({ signal }) =>
      apiFetch(`/api/v1/generators/${generatorId}/agent-log?lines=${logLines}`, { signal }),
    enabled: !!generatorId,
  });

  const filteredLines = useMemo(() => {
    const raw = logQuery.data?.log || '';
    if (!raw) return { isFiltered: false, lines: [] as string[] };
    const allLines = raw.split(/\r?\n/);
    const q = deferredLogFilter.trim().toLowerCase();
    if (!q) return { isFiltered: false, lines: allLines };
    const matches: string[] = [];
    for (let i = 0; i < allLines.length; i++) {
      const ln = allLines[i];
      if (ln.toLowerCase().includes(q)) {
        matches.push(`[L${i + 1}] ${ln}`);
      }
    }
    return { isFiltered: true, lines: matches };
  }, [logQuery.data?.log, deferredLogFilter]);

  const handleCopyAgentLog = () => {
    const textToCopy = filteredLines.isFiltered
      ? filteredLines.lines.join('\n')
      : logQuery.data?.log || '';
    void copyToClipboard(textToCopy).then((ok) => {
      if (!ok) {
        toast.error('Не удалось скопировать лог в буфер обмена');
        return;
      }
      setLogCopied(true);
      if (logCopyTimerRef.current) clearTimeout(logCopyTimerRef.current);
      logCopyTimerRef.current = setTimeout(() => setLogCopied(false), 2000);
      toast.success(
        filteredLines.isFiltered ? 'Отфильтрованные строки скопированы' : 'Лог скопирован в буфер обмена'
      );
    });
  };

  return (
    <Modal
      open={true}
      onClose={onClose}
      title={`Журнал службы агента — ${generatorName}`}
      maxWidth="max-w-4xl"
      footer={
        <div className="flex flex-wrap items-center justify-between w-full gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Select
              value={String(logLines)}
              onChange={(e) => setLogLines(Number(e.target.value))}
              className="w-36 h-8 text-xs"
            >
              <option value="100">100 строк</option>
              <option value="200">200 строк</option>
              <option value="500">500 строк</option>
              <option value="1000">1000 строк</option>
            </Select>
            <div className="relative w-48">
              <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <Input
                value={logFilter}
                onChange={(e) => setLogFilter(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && logFilter) {
                    e.preventDefault();
                    e.stopPropagation();
                    setLogFilter('');
                  }
                }}
                placeholder="Фильтр лога…"
                className="pl-8 pr-7 h-8 text-xs font-mono"
              />
              {logFilter && (
                <button
                  type="button"
                  onClick={() => setLogFilter('')}
                  title="Очистить фильтр (Esc)"
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            <Button variant="outline" size="sm" onClick={() => void logQuery.refetch()} loading={logQuery.isFetching}>
              <RefreshCw className="h-3.5 w-3.5" />
              Обновить
            </Button>
            {logQuery.data?.log && (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    if (logPreRef.current) logPreRef.current.scrollTop = 0;
                  }}
                  title="В начало журнала"
                >
                  <ArrowUp className="h-3.5 w-3.5" />
                  Наверх
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    if (logPreRef.current) logPreRef.current.scrollTop = logPreRef.current.scrollHeight;
                  }}
                  title="В конец журнала"
                >
                  <ArrowDown className="h-3.5 w-3.5" />
                  Вниз
                </Button>
                <Button
                  variant={logCopied ? 'secondary' : 'ghost'}
                  size="sm"
                  onClick={handleCopyAgentLog}
                  className={
                    logCopied
                      ? 'text-emerald-700 bg-emerald-50 dark:text-emerald-300 dark:bg-emerald-500/20'
                      : undefined
                  }
                >
                  {logCopied ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                      Скопировано
                    </>
                  ) : (
                    <>
                      <Clipboard className="h-3.5 w-3.5" />
                      Копировать
                    </>
                  )}
                </Button>
              </>
            )}
          </div>
          <Button variant="outline" size="sm" onClick={onClose}>
            Закрыть
          </Button>
        </div>
      }
    >
      {logQuery.isLoading ? (
        <Spinner label="Чтение журнала по SSH…" />
      ) : logQuery.error ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-rose-50 border border-rose-200 p-3 text-xs text-rose-700 dark:bg-rose-500/10 dark:border-rose-500/30 dark:text-rose-300">
          <span>{(logQuery.error as Error).message}</span>
          <Button variant="outline" size="xs" loading={logQuery.isFetching} onClick={() => void logQuery.refetch()}>
            <RefreshCw className="h-3 w-3" />
            Повторить
          </Button>
        </div>
      ) : filteredLines.isFiltered && filteredLines.lines.length === 0 ? (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-[#232e44] bg-[#0b0f18] p-4 text-xs text-slate-400">
          <span>Строки по запросу «{logFilter}» не найдены.</span>
          <Button variant="outline" size="xs" onClick={() => setLogFilter('')}>
            Сбросить фильтр
          </Button>
        </div>
      ) : (
        <pre
          ref={logPreRef}
          className="rounded-xl border border-[#232e44] bg-[#0b0f18] text-slate-100 p-4 text-xs font-mono overflow-x-auto max-h-[62vh] whitespace-pre-wrap leading-relaxed"
        >
          {filteredLines.lines.length === 0
            ? '(пусто)'
            : filteredLines.lines.map((ln, idx) => (
                <div key={idx} className="cv-log-line">
                  {ln || <br />}
                </div>
              ))}
        </pre>
      )}
    </Modal>
  );
});

const GeneratorDeployHistoryRow = memo(function GeneratorDeployHistoryRow({
  d,
  onOpen,
}: {
  d: DeploymentItem;
  onOpen: (id: number) => void;
}) {
  const dst = deployStatusMeta(d.status);
  const isActive = ['RUNNING', 'PENDING', 'WAITING_HOST_KEY'].includes(
    String(d.status || '').toUpperCase()
  );
  const waitingKey = d.status === 'WAITING_HOST_KEY';

  return (
    <tr
      onClick={() => onOpen(d.id)}
      className="cv-row cursor-pointer hover:bg-slate-50/80 dark:hover:bg-[#151d2c]/80 transition-colors"
    >
      <td className="px-4 py-2.5 font-mono text-xs tabular-nums">
        <Link
          to={`/deployments/${d.id}`}
          onClick={(e) => e.stopPropagation()}
          className="font-semibold text-indigo-600 hover:underline dark:text-indigo-400"
        >
          #{d.id}
        </Link>
      </td>
      <td className="px-3 py-2.5 text-xs font-medium text-slate-800 dark:text-slate-200">
        {deployOpLabel(d.operation)}
      </td>
      <td className="px-3 py-2.5">
        <Badge variant={dst.variant} dot pulse={isActive}>
          {dst.label}
        </Badge>
      </td>
      <td className="px-3 py-2.5 text-xs text-slate-600 dark:text-slate-400">
        {d.startedBy || '—'}
      </td>
      <td className="px-3 py-2.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
        {fmtDateTime(d.startedAt)}
      </td>
      <td className="px-3 py-2.5 font-mono text-xs text-slate-500 dark:text-slate-400 tabular-nums">
        {fmtDuration(d.startedAt, d.finishedAt)}
      </td>
      <td className="px-4 py-2.5 text-xs max-w-xs" title={d.error || undefined}>
        {waitingKey ? (
          <span className="inline-flex items-center gap-1 font-medium text-amber-700 dark:text-amber-300">
            <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
            Подтвердить SSH-ключ →
          </span>
        ) : (
          <span className="text-rose-600 dark:text-rose-400 truncate block">{d.error || ''}</span>
        )}
      </td>
    </tr>
  );
});

function GeneratorDetailPageInner() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { isAdmin, canEdit } = useAuth();
  const confirm = useConfirm();

  const [maxRuns, setMaxRuns] = useState('1');
  const [agentArtifactId, setAgentArtifactId] = useState('');
  const [k6ArtifactId, setK6ArtifactId] = useState('');
  const [logOpen, setLogOpen] = useState(false);
  const [hostCopied, setHostCopied] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [dangerMenuOpen, setDangerMenuOpen] = useState(false);
  const dangerMenuRef = useRef<HTMLDivElement | null>(null);
  const hostCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (hostCopyTimerRef.current) clearTimeout(hostCopyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!dangerMenuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (openModalStack.length > 0) return;
      if (dangerMenuRef.current && !dangerMenuRef.current.contains(e.target as Node)) {
        setDangerMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || openModalStack.length > 0) return;
      e.preventDefault();
      e.stopPropagation();
      setDangerMenuOpen(false);
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [dangerMenuOpen]);

  const { data, isLoading, error, refetch, isFetching } = useQuery<GeneratorDetailResponse>({
    queryKey: ['generator', id],
    queryFn: ({ signal }) => apiFetch(`/api/v1/generators/${id}`, { signal }),
    refetchInterval: (q) => {
      if (q.state.status === 'error') return false;
      const gen = q.state.data?.generator;
      const hist = q.state.data?.history || [];
      const hasActiveDeploy = hist.some((d) =>
        ['RUNNING', 'PENDING', 'WAITING_HOST_KEY', 'QUEUED'].includes(String(d.status || '').toUpperCase())
      );
      const st = String(gen?.status || '').toUpperCase();
      const isBusyOrDeploying =
        Boolean(gen?.busy) ||
        (gen?.activeRuns ?? 0) > 0 ||
        ['INSTALLING', 'UPDATING', 'DEPLOYING', 'PENDING', 'RUNNING'].includes(st) ||
        hasActiveDeploy;
      return isBusyOrDeploying ? 5_000 : 15_000;
    },
    refetchIntervalInBackground: false,
    enabled: !!id,
  });

  useEffect(() => {
    if (data?.generator) {
      setMaxRuns(String(data.generator.maxConcurrentRuns || 1));
    }
  }, [data?.generator?.maxConcurrentRuns]);

  const handleCloseLogModal = useCallback(() => {
    setLogOpen(false);
  }, []);

  const handleOpenDeployment = useCallback(
    (depId: number) => {
      navigate(`/deployments/${depId}`);
    },
    [navigate]
  );

  const maintMut = useMutation({
    mutationFn: (on: boolean) =>
      apiFetch(`/api/v1/generators/${id}/maintenance`, { method: 'POST', body: { on } }),
    onMutate: () => setActionError(null),
    onSuccess: () => {
      toast.success('Режим обслуживания обновлён');
      qc.invalidateQueries({ queryKey: ['generator', id] });
      qc.invalidateQueries({ queryKey: ['generators'] });
    },
    onError: (e: Error) => {
      setActionError(`Не удалось переключить режим обслуживания: ${e.message}`);
      toast.error(e.message);
    },
  });

  const settingsMut = useMutation({
    mutationFn: () =>
      apiFetch(`/api/v1/generators/${id}/settings`, {
        method: 'POST',
        body: { maxConcurrentRuns: Math.max(1, Math.min(16, Number(maxRuns) || 1)) },
      }),
    onMutate: () => setActionError(null),
    onSuccess: () => {
      toast.success('Настройки сохранены');
      qc.invalidateQueries({ queryKey: ['generator', id] });
      qc.invalidateQueries({ queryKey: ['generators'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
    },
    onError: (e: Error) => {
      setActionError(`Не удалось сохранить настройки: ${e.message}`);
      toast.error(e.message);
    },
  });

  const restartMut = useMutation({
    mutationFn: () => apiFetch<{ deploymentId: number }>(`/api/v1/generators/${id}/restart`, { method: 'POST' }),
    onMutate: () => setActionError(null),
    onSuccess: (res) => {
      toast.success('Перезапуск агента запущен');
      navigate(`/deployments/${res.deploymentId}`);
    },
    onError: (e: Error) => {
      setActionError(`Ошибка запуска перезапуска по SSH: ${e.message}`);
      toast.error(e.message);
    },
  });

  const updateMut = useMutation({
    mutationFn: () =>
      apiFetch<{ deploymentId: number }>(`/api/v1/generators/${id}/update`, {
        method: 'POST',
        body: {
          agentArtifactId: agentArtifactId ? Number(agentArtifactId) : null,
          k6ArtifactId: k6ArtifactId ? Number(k6ArtifactId) : null,
        },
      }),
    onMutate: () => setActionError(null),
    onSuccess: (res) => {
      toast.success('Обновление агента / k6 запущено');
      navigate(`/deployments/${res.deploymentId}`);
    },
    onError: (e: Error) => {
      setActionError(`Ошибка запуска обновления по SSH: ${e.message}`);
      toast.error(e.message);
    },
  });

  const redeployMut = useMutation({
    mutationFn: (keepMode: boolean) =>
      apiFetch<{ deploymentId: number }>(`/api/v1/generators/${id}/redeploy?keepMode=${keepMode}`, {
        method: 'POST',
      }),
    onMutate: () => setActionError(null),
    onSuccess: (res) => {
      toast.success('Операция переустановки запущена');
      navigate(`/deployments/${res.deploymentId}`);
    },
    onError: (e: Error) => {
      setActionError(`Ошибка запуска переустановки по SSH: ${e.message}`);
      toast.error(e.message);
    },
  });

  const uninstallMut = useMutation({
    mutationFn: () => apiFetch<{ deploymentId: number }>(`/api/v1/generators/${id}/uninstall`, { method: 'POST' }),
    onMutate: () => setActionError(null),
    onSuccess: (res) => {
      toast.success('Удаление агента запущено');
      navigate(`/deployments/${res.deploymentId}`);
    },
    onError: (e: Error) => {
      setActionError(`Ошибка удаления по SSH: ${e.message}`);
      toast.error(e.message);
    },
  });

  const forceDeleteMut = useMutation({
    mutationFn: () => apiFetch(`/api/v1/generators/${id}/uninstall?force=true`, { method: 'POST' }),
    onMutate: () => setActionError(null),
    onSuccess: () => {
      toast.success('Генератор удалён из базы');
      qc.invalidateQueries({ queryKey: ['generators'] });
      navigate('/generators');
    },
    onError: (e: Error) => {
      setActionError(`Ошибка удаления записи генератора: ${e.message}`);
      toast.error(e.message);
    },
  });

  if (error) {
    return (
      <Card className="p-6 max-w-xl mx-auto mt-6 space-y-4">
        <div className="space-y-1">
          <div className="text-base font-semibold text-rose-700 dark:text-rose-400">
            Не удалось загрузить генератор
          </div>
          <div className="text-xs text-slate-600 dark:text-slate-400">
            {(error as Error)?.message || String(error)}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" loading={isFetching} onClick={() => void refetch()}>
            <RefreshCw className="h-3.5 w-3.5" />
            Повторить
          </Button>
          <Link to="/generators">
            <Button variant="outline" size="sm">
              <ArrowLeft className="h-3.5 w-3.5" />
              К списку генераторов
            </Button>
          </Link>
        </div>
      </Card>
    );
  }

  if (isLoading || !data) return <Spinner label="Загрузка генератора…" />;

  const g = data.generator;
  const st = genStatusMeta(g.status, g.maintenance, g.busy);
  const activeRunIds = Array.isArray(g.activeRunIds)
    ? g.activeRunIds.filter((n) => typeof n === 'number' && n > 0)
    : typeof g.activeRunId === 'number' && g.activeRunId > 0
      ? [g.activeRunId]
      : [];
  const recentRuns = data.recentRuns || [];
  const waitingHostKeyOp = data.history.find((d) => d.status === 'WAITING_HOST_KEY');
  const latestOp = data.history[0];
  const latestFailedOp =
    latestOp && String(latestOp.status || '').toUpperCase() === 'FAILED'
      ? latestOp
      : g.status === 'ERROR'
        ? data.history.find((d) => String(d.status || '').toUpperCase() === 'FAILED')
        : undefined;

  const copyHostAddress = () => {
    const addr = `${g.host}:${g.sshPort}`;
    void copyToClipboard(addr).then((ok) => {
      if (!ok) {
        toast.error('Не удалось скопировать адрес хоста');
        return;
      }
      setHostCopied(true);
      if (hostCopyTimerRef.current) clearTimeout(hostCopyTimerRef.current);
      hostCopyTimerRef.current = setTimeout(() => setHostCopied(false), 1800);
      toast.success(`Скопировано: ${addr}`);
    });
  };

  const handleHardRedeploy = async () => {
    const isUserMode = g.installMode === 'USER';
    const ok = await confirm({
      title: 'Полная переустановка генератора',
      message: isUserMode
        ? `Агент и k6 на сервере «${g.name}» (${g.host}) будут полностью удалены и установлены заново в пользовательском режиме (без sudo).`
        : `Агент и k6 на сервере «${g.name}» (${g.host}) будут полностью удалены и установлены заново.`,
      confirmText: 'Переустановить',
      variant: 'warning',
    });
    if (ok) redeployMut.mutate(isUserMode);
  };

  const handleUninstall = async () => {
    setDangerMenuOpen(false);
    const ok = await confirm({
      title: 'Удалить генератор',
      message: `Служба агента и файлы k6 будут удалены с хоста «${g.host}», а генератор удалён из базы.`,
      confirmText: 'Удалить с сервера',
      variant: 'danger',
    });
    if (ok) uninstallMut.mutate();
  };

  const handleForceDelete = async () => {
    setDangerMenuOpen(false);
    const ok = await confirm({
      title: 'Удалить запись генератора из базы',
      message: `Генератор «${g.name}» (${g.host}) будет сразу удалён из базы админки без подключения по SSH и без sudo.`,
      confirmText: 'Удалить из базы',
      variant: 'danger',
    });
    if (ok) forceDeleteMut.mutate();
  };

  return (
    <div className="space-y-4">
      <PageHeader
        breadcrumbs={
          <div className="inline-flex items-center gap-1.5">
            <Link to="/generators" className="hover:text-slate-900 dark:hover:text-slate-100">
              Генераторы
            </Link>
            <span>/</span>
            <span className="text-slate-800 dark:text-slate-200 font-medium">{g.name}</span>
          </div>
        }
        title={g.name}
        badge={
          <div className="inline-flex flex-wrap items-center gap-1.5">
            <Badge variant={st.variant} dot pulse={g.busy}>
              {st.label}
            </Badge>
            {g.hasDrift && <Badge variant="warning">Доступно обновление</Badge>}
            {g.clockBad && <Badge variant="danger">Рассинхрон {g.clockOffsetMs} мс</Badge>}
            {!g.clockBad && g.clockWarn && <Badge variant="warning">Часы {g.clockOffsetMs} мс</Badge>}
          </div>
        }
        subtitle={
          <span className="inline-flex flex-wrap items-center gap-1.5 font-mono tabular-nums">
            <span>
              {g.host}:{g.sshPort}
            </span>
            <button
              type="button"
              onClick={copyHostAddress}
              title={`Скопировать ${g.host}:${g.sshPort}`}
              className={cn(
                'inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 font-sans text-[10px] font-medium transition-colors cursor-pointer',
                hostCopied
                  ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-[#1c263a] dark:text-slate-300 dark:hover:bg-[#26334d]'
              )}
            >
              {hostCopied ? (
                <>
                  <Check className="h-3 w-3" />
                  <span>Скопировано</span>
                </>
              ) : (
                <>
                  <Clipboard className="h-3 w-3" />
                  <span>Копировать</span>
                </>
              )}
            </button>
            <span>
              · {g.osName || 'Linux'} ({g.arch || 'amd64'})
              {g.installMode ? ` · режим ${g.installMode}` : ''}
              {g.supervisor ? ` · ${g.supervisor}` : ''}
            </span>
          </span>
        }
        actions={
          canEdit && isAdmin ? (
            <div className="flex flex-wrap items-center gap-2">
              {g.status === 'ERROR' && (
                <Button
                  variant="primary"
                  size="sm"
                  loading={redeployMut.isPending}
                  onClick={() => redeployMut.mutate(true)}
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  Повторить установку
                </Button>
              )}
              <Button variant="outline" size="sm" onClick={() => setLogOpen(true)}>
                <FileText className="h-3.5 w-3.5" />
                Лог агента
              </Button>
              <Link to="/tuning">
                <Button variant="outline" size="sm">
                  <Sliders className="h-3.5 w-3.5" />
                  Тюнинг ОС
                </Button>
              </Link>
              <Button
                variant="outline"
                size="sm"
                loading={restartMut.isPending}
                disabled={g.busy}
                onClick={() => restartMut.mutate()}
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Перезапустить
              </Button>
              <Button
                variant="outline"
                size="sm"
                loading={redeployMut.isPending}
                disabled={g.busy}
                onClick={handleHardRedeploy}
              >
                <Wrench className="h-3.5 w-3.5" />
                Редеплой
              </Button>

              {/* Изолированная группа деструктивных операций удаления */}
              <div ref={dangerMenuRef} className="relative">
                <Button
                  variant="ghost"
                  size="sm"
                  aria-haspopup="menu"
                  aria-expanded={dangerMenuOpen}
                  disabled={g.busy}
                  loading={uninstallMut.isPending || forceDeleteMut.isPending}
                  onClick={() => setDangerMenuOpen((v) => !v)}
                  className="text-rose-600 hover:bg-rose-50 hover:text-rose-700 dark:text-rose-400 dark:hover:bg-rose-500/15"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Удаление
                  <ChevronDown className={cn('h-3.5 w-3.5 opacity-70 transition-transform', dangerMenuOpen && 'rotate-180')} />
                </Button>
                {dangerMenuOpen && (
                  <div
                    role="menu"
                    className="absolute right-0 mt-1.5 w-64 rounded-xl border border-slate-200 bg-white p-1.5 shadow-xl z-30 dark:border-[#2a3650] dark:bg-[#131a28]"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      onClick={handleUninstall}
                      className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-rose-700 hover:bg-rose-50 dark:text-rose-300 dark:hover:bg-rose-500/15 cursor-pointer"
                    >
                      <Trash2 className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                      <div>
                        <div className="font-semibold">Удалить с сервера по SSH</div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">
                          Остановить службу, очистить файлы и удалить запись
                        </div>
                      </div>
                    </button>
                    {(g.status === 'ERROR' || g.status === 'OFFLINE' || !g.connected) && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={handleForceDelete}
                        className="mt-0.5 flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-[#1d273b] cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5 shrink-0 mt-0.5 text-rose-500" />
                        <div>
                          <div className="font-semibold">Удалить только из базы</div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">
                            Мгновенно без подключения по SSH
                          </div>
                        </div>
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          ) : undefined
        }
      />

      {/* Оперативная диагностика ошибок SSH / preflight и ожидания ключа */}
      {actionError && (
        <div className="flex items-start justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-800 dark:border-rose-500/35 dark:bg-rose-500/10 dark:text-rose-200">
          <div className="flex items-start gap-2 min-w-0">
            <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
            <div className="min-w-0 break-words font-medium">{actionError}</div>
          </div>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="text-rose-500 hover:text-rose-700 dark:hover:text-rose-200 cursor-pointer shrink-0"
            aria-label="Скрыть ошибку"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {waitingHostKeyOp && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50/90 px-4 py-3 text-xs text-amber-950 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-100">
          <div className="flex items-start gap-2.5 min-w-0">
            <ShieldAlert className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
            <div>
              <div className="font-semibold">
                Операция #{waitingHostKeyOp.id} ({deployOpLabel(waitingHostKeyOp.operation)}) ожидает подтверждения SSH-ключа хоста
              </div>
              <div className="text-amber-800 dark:text-amber-200/90 mt-0.5">
                Проверьте SHA256-отпечаток удалённого сервера и разрешите продолжение подключения.
              </div>
            </div>
          </div>
          <Link to={`/deployments/${waitingHostKeyOp.id}`}>
            <Button variant="warning" size="sm">
              Подтвердить SSH-ключ →
            </Button>
          </Link>
        </div>
      )}

      {!waitingHostKeyOp && (g.status === 'ERROR' || latestFailedOp) && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50/90 px-4 py-3 text-xs text-rose-900 dark:border-rose-500/35 dark:bg-rose-500/10 dark:text-rose-100">
          <div className="flex items-start gap-2.5 min-w-0 flex-1">
            <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
            <div className="min-w-0 space-y-0.5">
              <div className="font-semibold">
                {latestFailedOp
                  ? `Сбой SSH-операции #${latestFailedOp.id} (${deployOpLabel(latestFailedOp.operation)})`
                  : 'Генератор находится в состоянии ошибки'}
              </div>
              <div className="font-mono text-[11px] text-rose-800 dark:text-rose-200 break-words">
                {latestFailedOp?.error || 'Проверьте доступность SSH, права пользователя или журнал последней операции.'}
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {latestFailedOp && (
              <Link to={`/deployments/${latestFailedOp.id}`}>
                <Button variant="outline" size="xs">
                  Открыть лог #{latestFailedOp.id} →
                </Button>
              </Link>
            )}
            {canEdit && isAdmin && (
              <Button
                variant="primary"
                size="xs"
                loading={redeployMut.isPending}
                onClick={() => redeployMut.mutate(true)}
              >
                <RotateCcw className="h-3 w-3" />
                Повторить установку
              </Button>
            )}
          </div>
        </div>
      )}

      {/* Телеметрия ресурсов и окружения хоста */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        <KpiTile
          label="CPU / Load"
          value={g.cpu != null ? `${Math.round(g.cpu)}%` : '—'}
          meta={`Load1: ${g.load1 != null ? g.load1.toFixed(2) : '—'} · Сеть ↓${g.netRx || '0'} ↑${g.netTx || '0'}`}
          tone={g.cpuHot ? 'danger' : g.cpu != null && g.cpu >= 65 ? 'warning' : 'neutral'}
        />
        <KpiTile
          label="Память RAM"
          value={g.memPct != null ? `${Math.round(g.memPct)}%` : '—'}
          meta={`Сокетов: ${g.sockets ?? '—'}`}
          tone={g.memPct != null && g.memPct >= 88 ? 'danger' : g.memPct != null && g.memPct >= 70 ? 'warning' : 'neutral'}
        />
        <KpiTile
          label="Свободно на диске"
          value={g.diskFreeGb != null ? `${g.diskFreeGb.toFixed(1)} ГБ` : '—'}
          meta={<span className="font-mono">{g.installDir || (canEdit ? '/opt/k6-agent' : '—')}</span>}
        />
        <KpiTile
          label="ОС / Среда / Ulimit"
          value={`${g.osName || 'Linux'} · ${g.arch || 'amd64'}`}
          meta={
            <span>
              {g.ulimitNofile ? `nofile: ${g.ulimitNofile} · ` : ''}
              {g.supervisor || g.installMode || 'systemd'} · Часы: {g.clockOffsetMs != null ? `${g.clockOffsetMs} мс` : '—'}
            </span>
          }
          tone={g.clockBad ? 'danger' : g.clockWarn ? 'warning' : 'neutral'}
        />
        <KpiTile
          label="Агент / k6"
          value={
            <span className="font-mono text-lg">
              {g.agentVersion || '—'} / {g.k6Version || '—'}
            </span>
          }
          meta={
            g.hasDrift
              ? `Эталон: ${g.defaultAgent || '—'} / ${g.defaultK6 || '—'}`
              : `HB: ${fmtDateTime(g.lastHeartbeatAt)}`
          }
          tone={g.hasDrift ? 'warning' : g.connected ? 'success' : 'neutral'}
        />
      </div>

      {/* Досье конфигурации и управление версиями без вложенных карточек */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <Card className={canEdit ? 'lg:col-span-7' : 'lg:col-span-12'}>
          <CardHeader>
            <span className="font-semibold text-sm text-slate-900 dark:text-slate-100">Досье и лимиты хоста</span>
            <Badge variant={g.busy ? 'info' : 'neutral'} dot={g.busy} pulse={g.busy}>
              Слоты: {g.activeRuns} / {g.maxConcurrentRuns}
            </Badge>
          </CardHeader>
          <CardBody className="space-y-4">
            <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2.5 text-xs">
              <div className="flex items-center justify-between border-b border-slate-100 pb-2 dark:border-[#1e283c]">
                <dt className="text-slate-500 dark:text-slate-400">Агент</dt>
                <dd className="font-mono font-medium text-slate-900 dark:text-slate-100 tabular-nums">
                  {g.agentVersion || '—'}
                  {g.agentDrift && (
                    <span className="text-amber-600 dark:text-amber-400 ml-1.5">(эталон {g.defaultAgent})</span>
                  )}
                </dd>
              </div>
              <div className="flex items-center justify-between border-b border-slate-100 pb-2 dark:border-[#1e283c]">
                <dt className="text-slate-500 dark:text-slate-400">Движок k6</dt>
                <dd className="font-mono font-medium text-slate-900 dark:text-slate-100 tabular-nums">
                  {g.k6Version || '—'}
                  {g.k6Drift && (
                    <span className="text-amber-600 dark:text-amber-400 ml-1.5">(эталон {g.defaultK6})</span>
                  )}
                </dd>
              </div>
              <div className="flex items-center justify-between border-b border-slate-100 pb-2 dark:border-[#1e283c]">
                <dt className="text-slate-500 dark:text-slate-400">Супервизор / Режим</dt>
                <dd className="font-mono text-slate-800 dark:text-slate-200">
                  {g.supervisor || '—'} {g.installMode ? `(${g.installMode})` : ''}
                </dd>
              </div>
              <div className="flex items-center justify-between border-b border-slate-100 pb-2 dark:border-[#1e283c]">
                <dt className="text-slate-500 dark:text-slate-400">Трафик RX / TX</dt>
                <dd className="font-mono text-slate-800 dark:text-slate-200 tabular-nums">
                  ↓ {g.netRx || '0'} · ↑ {g.netTx || '0'}
                </dd>
              </div>
              <div className="sm:col-span-2 flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-2 dark:border-[#1e283c]">
                <dt className="text-slate-500 dark:text-slate-400">Адрес админки (WS)</dt>
                <dd className="font-mono text-slate-800 dark:text-slate-200 break-all">{g.serverUrl || '—'}</dd>
              </div>
            </dl>

            {isAdmin && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                      Режим обслуживания
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      Исключить хост из новых прогонов
                    </div>
                  </div>
                  <Switch
                    checked={g.maintenance}
                    disabled={maintMut.isPending}
                    onChange={(next) => maintMut.mutate(next)}
                  />
                </div>

                <form
                  className="flex items-end gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    settingsMut.mutate();
                  }}
                >
                  <div className="flex-1">
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Параллельных прогонов (1–16)
                    </label>
                    <Input
                      type="number"
                      min={1}
                      max={16}
                      value={maxRuns}
                      onChange={(e) => setMaxRuns(e.target.value)}
                      className="h-8 text-xs tabular-nums"
                    />
                  </div>
                  <Button type="submit" size="sm" loading={settingsMut.isPending}>
                    Сохранить
                  </Button>
                </form>
              </div>
            )}
          </CardBody>
        </Card>

        {canEdit && (
          <Card className="lg:col-span-5">
            <CardHeader>
              <span className="font-semibold text-sm text-slate-900 dark:text-slate-100">
                Обновление агента и k6
              </span>
              <span className="font-mono text-xs text-slate-500 dark:text-slate-400">{g.arch || 'amd64'}</span>
            </CardHeader>
            <CardBody className="space-y-3.5">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Дистрибутив агента
                </label>
                <Select
                  value={agentArtifactId}
                  onChange={(e) => setAgentArtifactId(e.target.value)}
                  disabled={!isAdmin}
                  className="text-xs"
                >
                  <option value="">По умолчанию ({g.defaultAgent || 'актуальная'})</option>
                  {data.agents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.version} ({a.arch}) {a.isDefault ? '★' : ''}
                    </option>
                  ))}
                </Select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Дистрибутив k6
                </label>
                <Select
                  value={k6ArtifactId}
                  onChange={(e) => setK6ArtifactId(e.target.value)}
                  disabled={!isAdmin}
                  className="text-xs"
                >
                  <option value="">По умолчанию ({g.defaultK6 || 'полная xk6'})</option>
                  {data.k6s.map((k) => (
                    <option key={k.id} value={k.id}>
                      {k.version}
                      {k.label ? ` · ${k.label}` : k.kind === 'K6' ? ' · базовый' : ''} ({k.arch}){' '}
                      {k.isDefault ? '★ по умолч.' : ''}
                    </option>
                  ))}
                </Select>
              </div>
              {isAdmin && (
                <div className="flex items-center justify-between pt-1">
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    {g.busy ? 'Дождитесь завершения активного теста' : 'Обновление по SSH без потери настроек'}
                  </span>
                  <Button
                    size="sm"
                    variant={g.hasDrift ? 'warning' : 'primary'}
                    loading={updateMut.isPending}
                    disabled={g.busy}
                    onClick={() => updateMut.mutate()}
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    Обновить
                  </Button>
                </div>
              )}
            </CardBody>
          </Card>
        )}
      </div>

      {/* Активные / недавние прогоны на хосте */}
      {(g.busy || activeRunIds.length > 0 || recentRuns.length > 0) && (
        <div className="space-y-2">
          <SectionHeading
            title="Нагрузочные прогоны на хосте"
            meta={`Занято слотов: ${g.activeRuns} из ${g.maxConcurrentRuns}`}
            actions={
              <Link
                to="/runs"
                className="text-xs font-medium text-indigo-600 hover:underline dark:text-indigo-400"
              >
                Все прогоны →
              </Link>
            }
          />
          <Card className="overflow-hidden">
            {recentRuns.length > 0 ? (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="border-b border-slate-200 bg-slate-50/80 text-[11px] uppercase tracking-wider text-slate-500 dark:border-[#1e283c] dark:bg-[#0e1420] dark:text-slate-400">
                    <tr>
                      <th className="px-4 py-2 text-left font-semibold">Прогон</th>
                      <th className="px-3 py-2 text-left font-semibold">Сценарий</th>
                      <th className="px-3 py-2 text-left font-semibold">Статус</th>
                      <th className="px-4 py-2 text-right font-semibold">Запуск</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                    {recentRuns.map((r) => (
                      <tr key={r.id} className="hover:bg-slate-50/70 dark:hover:bg-[#151d2c]/70">
                        <td className="px-4 py-2 font-mono text-xs">
                          <Link
                            to={`/runs/${r.id}`}
                            className="font-semibold text-indigo-600 hover:underline dark:text-indigo-400"
                          >
                            #{r.id}
                          </Link>
                        </td>
                        <td className="px-3 py-2 text-xs text-slate-800 dark:text-slate-200">
                          {r.name || r.scriptName || '—'}
                        </td>
                        <td className="px-3 py-2">
                          <Badge variant={r.status === 'RUNNING' ? 'info' : 'neutral'} dot={r.status === 'RUNNING'}>
                            {r.status}
                          </Badge>
                        </td>
                        <td className="px-4 py-2 text-right text-xs text-slate-500 tabular-nums">
                          {fmtDateTime(r.startedAt)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <CardBody className="py-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2">
                  <Badge variant="info" dot pulse>
                    Выполняется нагрузка ({g.activeRuns} / {g.maxConcurrentRuns})
                  </Badge>
                  {activeRunIds.map((rid) => (
                    <Link
                      key={rid}
                      to={`/runs/${rid}`}
                      className="font-mono font-semibold text-indigo-600 hover:underline dark:text-indigo-400"
                    >
                      Прогон #{rid}
                    </Link>
                  ))}
                </div>
                <Link to="/runs">
                  <Button variant="outline" size="xs">
                    Перейти к мониторингу прогонов
                  </Button>
                </Link>
              </CardBody>
            )}
          </Card>
        </div>
      )}

      {/* История операций SSH */}
      {canEdit && (
        <div className="space-y-2">
          <SectionHeading
            title="История операций с агентом"
            meta={`${data.history.length} записей`}
            actions={
              <Link
                to="/deployments"
                className="text-xs font-medium text-indigo-600 hover:underline dark:text-indigo-400"
              >
                Весь журнал →
              </Link>
            }
          />
          <Card className="overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-b border-slate-200 bg-slate-50/80 text-[11px] uppercase tracking-wider text-slate-500 dark:border-[#1e283c] dark:bg-[#0e1420] dark:text-slate-400">
                  <tr>
                    <th className="px-4 py-2 text-left font-semibold">ID</th>
                    <th className="px-3 py-2 text-left font-semibold">Операция</th>
                    <th className="px-3 py-2 text-left font-semibold">Статус</th>
                    <th className="px-3 py-2 text-left font-semibold">Инициатор</th>
                    <th className="px-3 py-2 text-left font-semibold">Начало</th>
                    <th className="px-3 py-2 text-left font-semibold">Длит.</th>
                    <th className="px-4 py-2 text-left font-semibold">Детали</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                  {data.history.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-4 py-6 text-center text-xs text-slate-400">
                        Операций на этом хосте пока нет
                      </td>
                    </tr>
                  ) : (
                    data.history.map((d) => (
                      <GeneratorDeployHistoryRow key={d.id} d={d} onOpen={handleOpenDeployment} />
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </Card>
        </div>
      )}

      {/* Изолированное модальное окно просмотра лога агента */}
      {logOpen && id && isAdmin && (
        <AgentLogModal generatorId={id} generatorName={g.name} onClose={handleCloseLogModal} />
      )}
    </div>
  );
}

export function GeneratorDetailPage(): React.ReactElement {
  const { id } = useParams<{ id: string }>();
  return <GeneratorDetailPageInner key={id} />;
}
