import React, { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  ArrowLeft,
  ChevronDown,
  Clipboard,
  FileText,
  RefreshCw,
  RotateCcw,
  Sliders,
  Trash2,
  Wrench,
} from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { deployOpLabel, deployStatusMeta, fmtDateTime, genStatusMeta } from '@/lib/utils';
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
  const [logLines, setLogLines] = useState(200);
  const [dangerMenuOpen, setDangerMenuOpen] = useState(false);
  const dangerMenuRef = React.useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!dangerMenuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (dangerMenuRef.current && !dangerMenuRef.current.contains(e.target as Node)) {
        setDangerMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDangerMenuOpen(false);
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
    queryFn: () => apiFetch(`/api/v1/generators/${id}`),
    refetchInterval: (q) => (q.state.status === 'error' ? false : 5000),
    enabled: !!id,
  });

  useEffect(() => {
    if (data?.generator) {
      setMaxRuns(String(data.generator.maxConcurrentRuns || 1));
    }
  }, [data?.generator?.maxConcurrentRuns]);

  const logQuery = useQuery<{ log: string }>({
    queryKey: ['generator-log', id, logLines],
    queryFn: () => apiFetch(`/api/v1/generators/${id}/agent-log?lines=${logLines}`),
    enabled: logOpen && !!id && isAdmin,
  });

  const maintMut = useMutation({
    mutationFn: (on: boolean) =>
      apiFetch(`/api/v1/generators/${id}/maintenance`, { method: 'POST', body: { on } }),
    onSuccess: () => {
      toast.success('Режим обслуживания обновлён');
      qc.invalidateQueries({ queryKey: ['generator', id] });
      qc.invalidateQueries({ queryKey: ['generators'] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const settingsMut = useMutation({
    mutationFn: () =>
      apiFetch(`/api/v1/generators/${id}/settings`, {
        method: 'POST',
        body: { maxConcurrentRuns: Math.max(1, Number(maxRuns) || 1) },
      }),
    onSuccess: () => {
      toast.success('Настройки сохранены');
      qc.invalidateQueries({ queryKey: ['generator', id] });
      qc.invalidateQueries({ queryKey: ['generators'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const restartMut = useMutation({
    mutationFn: () => apiFetch<{ deploymentId: number }>(`/api/v1/generators/${id}/restart`, { method: 'POST' }),
    onSuccess: (res) => {
      toast.success('Перезапуск агента запущен');
      navigate(`/deployments/${res.deploymentId}`);
    },
    onError: (e: Error) => toast.error(e.message),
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
    onSuccess: (res) => {
      toast.success('Обновление агента / k6 запущено');
      navigate(`/deployments/${res.deploymentId}`);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const redeployMut = useMutation({
    mutationFn: (keepMode: boolean) =>
      apiFetch<{ deploymentId: number }>(`/api/v1/generators/${id}/redeploy?keepMode=${keepMode}`, {
        method: 'POST',
      }),
    onSuccess: (res) => {
      toast.success('Операция переустановки запущена');
      navigate(`/deployments/${res.deploymentId}`);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const uninstallMut = useMutation({
    mutationFn: () => apiFetch<{ deploymentId: number }>(`/api/v1/generators/${id}/uninstall`, { method: 'POST' }),
    onSuccess: (res) => {
      toast.success('Удаление агента запущено');
      navigate(`/deployments/${res.deploymentId}`);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const forceDeleteMut = useMutation({
    mutationFn: () => apiFetch(`/api/v1/generators/${id}/uninstall?force=true`, { method: 'POST' }),
    onSuccess: () => {
      toast.success('Генератор удалён из базы');
      qc.invalidateQueries({ queryKey: ['generators'] });
      navigate('/generators');
    },
    onError: (e: Error) => toast.error(e.message),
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
          <span className="font-mono tabular-nums">
            {g.host}:{g.sshPort} · {g.osName || 'Linux'} ({g.arch || 'amd64'})
            {g.installMode ? ` · режим ${g.installMode}` : ''}
            {g.supervisor ? ` · ${g.supervisor}` : ''}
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
                  disabled={g.busy}
                  loading={uninstallMut.isPending || forceDeleteMut.isPending}
                  onClick={() => setDangerMenuOpen((v) => !v)}
                  className="text-rose-600 hover:bg-rose-50 hover:text-rose-700 dark:text-rose-400 dark:hover:bg-rose-500/15"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Удаление
                  <ChevronDown className="h-3.5 w-3.5 opacity-70" />
                </Button>
                {dangerMenuOpen && (
                  <div className="absolute right-0 mt-1.5 w-60 rounded-xl border border-slate-200 bg-white p-1.5 shadow-xl z-30 dark:border-[#2a3650] dark:bg-[#131a28]">
                    <button
                      type="button"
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
                    {(g.status === 'ERROR' || g.status === 'OFFLINE') && (
                      <button
                        type="button"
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

                <div className="flex items-end gap-2">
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
                  <Button size="sm" loading={settingsMut.isPending} onClick={() => settingsMut.mutate()}>
                    Сохранить
                  </Button>
                </div>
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
                    data.history.map((d) => {
                      const dst = deployStatusMeta(d.status);
                      const isActive = ['RUNNING', 'PENDING', 'WAITING_HOST_KEY'].includes(
                        String(d.status || '').toUpperCase()
                      );
                      return (
                        <tr key={d.id} className="hover:bg-slate-50/70 dark:hover:bg-[#151d2c]/70">
                          <td className="px-4 py-2.5 font-mono text-xs tabular-nums">
                            <Link
                              to={`/deployments/${d.id}`}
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
                          <td className="px-4 py-2.5 text-xs text-rose-600 dark:text-rose-400 truncate max-w-xs">
                            {d.error || ''}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </Card>
        </div>
      )}

      {/* Модальное окно просмотра лога агента */}
      <Modal
        open={logOpen}
        onClose={() => setLogOpen(false)}
        title={`Журнал службы агента — ${g.name}`}
        maxWidth="max-w-4xl"
        footer={
          <div className="flex items-center justify-between w-full gap-2">
            <div className="flex items-center gap-2">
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
              <Button variant="outline" size="sm" onClick={() => logQuery.refetch()} loading={logQuery.isFetching}>
                <RefreshCw className="h-3.5 w-3.5" />
                Обновить
              </Button>
              {logQuery.data?.log && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    navigator.clipboard.writeText(logQuery.data?.log || '');
                    toast.success('Лог скопирован в буфер обмена');
                  }}
                >
                  <Clipboard className="h-3.5 w-3.5" />
                  Копировать
                </Button>
              )}
            </div>
            <Button variant="outline" size="sm" onClick={() => setLogOpen(false)}>
              Закрыть
            </Button>
          </div>
        }
      >
        {logQuery.isLoading ? (
          <Spinner label="Чтение журнала по SSH…" />
        ) : logQuery.error ? (
          <div className="rounded-lg bg-rose-50 border border-rose-200 p-3 text-xs text-rose-700 dark:bg-rose-500/10 dark:border-rose-500/30 dark:text-rose-300">
            {(logQuery.error as Error).message}
          </div>
        ) : (
          <pre className="rounded-xl border border-[#232e44] bg-[#0b0f18] text-slate-100 p-4 text-xs font-mono overflow-x-auto max-h-[62vh] whitespace-pre-wrap leading-relaxed">
            {logQuery.data?.log || '(пусто)'}
          </pre>
        )}
      </Modal>
    </div>
  );
}

export function GeneratorDetailPage(): React.ReactElement {
  const { id } = useParams<{ id: string }>();
  return <GeneratorDetailPageInner key={id} />;
}
