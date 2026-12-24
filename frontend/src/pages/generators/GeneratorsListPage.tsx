import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  ArrowUpDown,
  Check,
  Clipboard,
  HardDrive,
  Network,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  Sliders,
  Tag,
  Wrench,
  X,
} from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { cn, copyToClipboard, fmtShortDate, genStatusMeta } from '@/lib/utils';
import { useAuth } from '@/context/AuthContext';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  KpiTile,
  Modal,
  PageHeader,
  SegmentedControl,
  Select,
  Spinner,
  Switch,
  Textarea,
} from '@/components/ui/primitives';

interface GeneratorItem {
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
  activeRunId?: number | null;
  currentRunId?: number | null;
  activeRunIds?: number[] | null;
  tags?: string[] | string | null;
  installMode?: string | null;
  arch?: string | null;
}

interface SshCredOption {
  id: number;
  name: string;
  username: string;
  authType: string;
}

interface DistOption {
  id: number;
  kind?: string;
  version: string;
  arch: string;
  label?: string;
  isDefault: boolean;
}

interface GeneratorsListResponse {
  items: GeneratorItem[];
  outdatedCount: number;
  defaultServerUrl: string;
  sshCredentials: SshCredOption[];
  agents: DistOption[];
  k6s: DistOption[];
}

type SortKey = 'name' | 'status' | 'cpu' | 'mem' | 'load' | 'disk';
type StatusFilter = 'ALL' | 'ONLINE' | 'BUSY' | 'ISSUES' | 'MAINT';

function extractTags(raw?: string[] | string | null): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((t) => String(t).trim()).filter(Boolean);
  }
  return String(raw)
    .split(/[,;\s]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

function getActiveRunIds(g: GeneratorItem): number[] {
  if (Array.isArray(g.activeRunIds) && g.activeRunIds.length > 0) {
    return g.activeRunIds.filter((n) => typeof n === 'number' && n > 0);
  }
  const single = g.activeRunId ?? g.currentRunId;
  if (typeof single === 'number' && single > 0) return [single];
  return [];
}

export function GeneratorsListPage(): React.ReactElement {
  const { isAdmin } = useAuth();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const qc = useQueryClient();

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('ALL');
  const [onlyDrift, setOnlyDrift] = useState(false);
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<SortKey>('name');
  const [sortAsc, setSortAsc] = useState(true);

  const [addOpen, setAddOpen] = useState(false);
  const [addTab, setAddTab] = useState<'quick' | 'bulk' | 'advanced'>('quick');
  const [addFormError, setAddFormError] = useState<string | null>(null);
  const [copiedHostId, setCopiedHostId] = useState<number | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  // Quick Add state
  const [qName, setQName] = useState('');
  const [qHost, setQHost] = useState('');
  const [qPort, setQPort] = useState('22');
  const [qUser, setQUser] = useState('root');
  const [qMode, setQMode] = useState<'SYSTEM' | 'USER'>('SYSTEM');
  const [qDir, setQDir] = useState('');
  const [qAuthType, setQAuthType] = useState<'PASSWORD' | 'KEY'>('PASSWORD');
  const [qPassword, setQPassword] = useState('');
  const [qKey, setQKey] = useState('');
  const [qPassphrase, setQPassphrase] = useState('');
  const [qSudo, setQSudo] = useState('');
  const [qServerUrl, setQServerUrl] = useState('');
  const [qTuneOs, setQTuneOs] = useState(true);

  // Bulk Add state
  const [bHosts, setBHosts] = useState('');
  const [bDefaultPort, setBDefaultPort] = useState('22');
  const [bCredId, setBCredId] = useState('');
  const [bMode, setBMode] = useState<'SYSTEM' | 'USER'>('SYSTEM');
  const [bServerUrl, setBServerUrl] = useState('');
  const [bTuneOs, setBTuneOs] = useState(true);

  // Advanced Add state
  const [aName, setAName] = useState('');
  const [aHost, setAHost] = useState('');
  const [aPort, setAPort] = useState('22');
  const [aCredId, setACredId] = useState('');
  const [aMode, setAMode] = useState<'SYSTEM' | 'USER'>('SYSTEM');
  const [aDir, setADir] = useState('');
  const [aServerUrl, setAServerUrl] = useState('');
  const [aTuneOs, setATuneOs] = useState(true);
  const [aMaxRuns, setAMaxRuns] = useState('1');
  const [aAgentId, setAAgentId] = useState('');
  const [aK6Id, setAK6Id] = useState('');

  const { data, isLoading } = useQuery<GeneratorsListResponse>({
    queryKey: ['generators'],
    queryFn: () => apiFetch('/api/v1/generators'),
    refetchInterval: 5000,
  });

  const openAddModal = () => {
    const defUrl = data?.defaultServerUrl || '';
    const firstCred = data?.sshCredentials?.[0]?.id ? String(data.sshCredentials[0].id) : '';
    if (!qServerUrl) setQServerUrl(defUrl);
    if (!bServerUrl) setBServerUrl(defUrl);
    if (!aServerUrl) setAServerUrl(defUrl);
    if (!bCredId && firstCred) setBCredId(firstCred);
    if (!aCredId && firstCred) setACredId(firstCred);
    setAddFormError(null);
    setAddOpen(true);
  };

  const copyGeneratorHost = (gen: GeneratorItem) => {
    const addr = `${gen.host}:${gen.sshPort}`;
    void copyToClipboard(addr).then((ok) => {
      if (!ok) {
        toast.error('Не удалось скопировать адрес генератора');
        return;
      }
      setCopiedHostId(gen.id);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedHostId(null), 1800);
      toast.success(`Скопировано: ${addr}`);
    });
  };

  useEffect(() => {
    if (isAdmin && data && searchParams.get('add') === '1') {
      openAddModal();
      setSearchParams({}, { replace: true });
    }
  }, [isAdmin, data, searchParams]);

  const updateAllMut = useMutation({
    mutationFn: (force: boolean) => apiFetch(`/api/v1/generators/update-all?force=${force}`, { method: 'POST' }),
    onSuccess: (res: { count: number }) => {
      toast.success(
        res.count > 0 ? `Запущено обновление на ${res.count} генераторах` : 'Нет свободных генераторов для обновления'
      );
      qc.invalidateQueries({ queryKey: ['generators'] });
      if (res.count > 0) navigate('/deployments');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const rowUpdateMut = useMutation({
    mutationFn: (gen: GeneratorItem) =>
      gen.status === 'ERROR'
        ? apiFetch<{ deploymentId: number }>(`/api/v1/generators/${gen.id}/redeploy?keepMode=true`, {
            method: 'POST',
          })
        : apiFetch<{ deploymentId: number }>(`/api/v1/generators/${gen.id}/update`, {
            method: 'POST',
            body: { agentArtifactId: null, k6ArtifactId: null },
          }),
    onSuccess: (res, gen) => {
      toast.success(gen.status === 'ERROR' ? 'Повторная установка запущена' : 'Обновление запущено');
      qc.invalidateQueries({ queryKey: ['generators'] });
      navigate(`/deployments/${res.deploymentId}`);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const rowRestartMut = useMutation({
    mutationFn: (genId: number) =>
      apiFetch<{ deploymentId: number }>(`/api/v1/generators/${genId}/restart`, { method: 'POST' }),
    onSuccess: (res) => {
      toast.success('Перезапуск агента запущен');
      qc.invalidateQueries({ queryKey: ['generators'] });
      navigate(`/deployments/${res.deploymentId}`);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const rowMaintMut = useMutation({
    mutationFn: ({ id, on }: { id: number; on: boolean }) =>
      apiFetch(`/api/v1/generators/${id}/maintenance`, { method: 'POST', body: { on } }),
    onSuccess: () => {
      toast.success('Режим обслуживания обновлён');
      qc.invalidateQueries({ queryKey: ['generators'] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const quickMut = useMutation({
    mutationFn: () =>
      apiFetch<{ deploymentId: number }>('/api/v1/generators/quick-add', {
        method: 'POST',
        body: {
          name: qName.trim() || undefined,
          host: qHost.trim(),
          port: Number(qPort) || 22,
          username: qUser.trim(),
          authType: qAuthType,
          password: qAuthType === 'PASSWORD' ? qPassword : '',
          privateKey: qAuthType === 'KEY' ? qKey : '',
          passphrase: qPassphrase || undefined,
          sudoPassword: qMode === 'SYSTEM' ? qSudo || undefined : undefined,
          mode: qMode,
          dir: qMode === 'USER' && qDir.trim() ? qDir.trim() : undefined,
          serverUrl: qServerUrl.trim() || undefined,
          tuneOs: qMode === 'SYSTEM' && qTuneOs,
        },
      }),
    onSuccess: (res) => {
      toast.success('Установка генератора запущена');
      setAddFormError(null);
      setAddOpen(false);
      qc.invalidateQueries({ queryKey: ['generators'] });
      navigate(`/deployments/${res.deploymentId}`);
    },
    onError: (e: Error) => {
      setAddFormError(e.message || 'Не удалось запустить установку по SSH');
      toast.error(e.message);
    },
  });

  const bulkParsedCount = useMemo(
    () =>
      bHosts
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith('#')).length,
    [bHosts]
  );

  const bulkMut = useMutation({
    mutationFn: () =>
      apiFetch<{ deploymentIds: number[] }>('/api/v1/generators/bulk', {
        method: 'POST',
        body: {
          hosts: bHosts,
          defaultPort: Number(bDefaultPort) || 22,
          credentialId: Number(bCredId),
          mode: bMode,
          serverUrl: bServerUrl.trim() || undefined,
          tuneOs: bTuneOs,
        },
      }),
    onSuccess: (res) => {
      toast.success(`Запущена установка ${res.deploymentIds.length} хостов`);
      setAddFormError(null);
      setAddOpen(false);
      qc.invalidateQueries({ queryKey: ['generators'] });
      if (res.deploymentIds.length === 1) {
        navigate(`/deployments/${res.deploymentIds[0]}`);
      } else {
        navigate('/deployments');
      }
    },
    onError: (e: Error) => {
      setAddFormError(e.message || 'Не удалось запустить массовую установку');
      toast.error(e.message);
    },
  });

  const advMut = useMutation({
    mutationFn: () =>
      apiFetch<{ deploymentId: number }>('/api/v1/generators', {
        method: 'POST',
        body: {
          name: aName.trim() || aHost.trim(),
          host: aHost.trim(),
          sshPort: Number(aPort) || 22,
          credentialId: Number(aCredId),
          mode: aMode,
          dir: aDir.trim() || undefined,
          serverUrl: aServerUrl.trim() || undefined,
          tuneOs: aTuneOs,
          maxConcurrentRuns: Math.max(1, Number(aMaxRuns) || 1),
          agentArtifactId: aAgentId ? Number(aAgentId) : null,
          k6ArtifactId: aK6Id ? Number(aK6Id) : null,
        },
      }),
    onSuccess: (res) => {
      toast.success('Установка генератора запущена');
      setAddFormError(null);
      setAddOpen(false);
      qc.invalidateQueries({ queryKey: ['generators'] });
      navigate(`/deployments/${res.deploymentId}`);
    },
    onError: (e: Error) => {
      setAddFormError(e.message || 'Не удалось запустить установку генератора');
      toast.error(e.message);
    },
  });

  const handleAddSubmit = (e?: { preventDefault?: () => void }) => {
    e?.preventDefault?.();
    setAddFormError(null);
    if (addTab === 'quick') {
      if (quickMut.isPending) return;
      if (!qHost.trim()) {
        setAddFormError('Укажите IP-адрес или DNS-имя хоста.');
        return;
      }
      const pNum = Number(qPort);
      if (!Number.isInteger(pNum) || pNum < 1 || pNum > 65535) {
        setAddFormError('Укажите корректный SSH-порт (1–65535).');
        return;
      }
      if (!qUser.trim()) {
        setAddFormError('Укажите имя пользователя SSH (например, root или ubuntu).');
        return;
      }
      if (qAuthType === 'KEY' && !qKey.trim()) {
        setAddFormError('Вставьте приватный SSH-ключ (PEM / OpenSSH) или переключите вход на пароль.');
        return;
      }
      quickMut.mutate();
      return;
    }
    if (addTab === 'bulk') {
      if (bulkMut.isPending) return;
      if (bulkParsedCount === 0) {
        setAddFormError('Добавьте хотя бы один хост в список для массовой установки.');
        return;
      }
      const pNum = Number(bDefaultPort);
      if (!Number.isInteger(pNum) || pNum < 1 || pNum > 65535) {
        setAddFormError('Укажите корректный SSH-порт по умолчанию (1–65535).');
        return;
      }
      if (!bCredId) {
        setAddFormError('Выберите сохранённую SSH-учётку для подключения к хостам.');
        return;
      }
      bulkMut.mutate();
      return;
    }
    if (advMut.isPending) return;
    if (!aHost.trim()) {
      setAddFormError('Укажите IP-адрес или DNS-имя хоста.');
      return;
    }
    const pNum = Number(aPort);
    if (!Number.isInteger(pNum) || pNum < 1 || pNum > 65535) {
      setAddFormError('Укажите корректный SSH-порт (1–65535).');
      return;
    }
    if (!aCredId) {
      setAddFormError('Выберите сохранённую SSH-учётку.');
      return;
    }
    advMut.mutate();
  };

  const toggleSort = (key: SortKey) => {
    if (sortBy === key) {
      setSortAsc(!sortAsc);
    } else {
      setSortBy(key);
      setSortAsc(key === 'name');
    }
  };

  const items = data?.items || [];

  const allTags = useMemo(() => {
    const tagSet = new Set<string>();
    items.forEach((g) => {
      extractTags(g.tags).forEach((t) => tagSet.add(t));
    });
    return Array.from(tagSet).sort((a, b) => a.localeCompare(b, 'ru'));
  }, [items]);

  useEffect(() => {
    if (selectedTag && !allTags.includes(selectedTag)) {
      setSelectedTag(null);
    }
  }, [allTags, selectedTag]);

  const summary = useMemo(() => {
    const onlineFree = items.filter((g) => g.status === 'ONLINE' && !g.maintenance && !g.busy).length;
    const busy = items.filter((g) => g.busy).length;
    const offline = items.filter((g) => g.status === 'OFFLINE').length;
    const error = items.filter((g) => g.status === 'ERROR').length;
    const maint = items.filter((g) => g.maintenance).length;
    const hotOrClock = items.filter((g) => g.cpuHot || g.clockBad).length;
    const drift = data?.outdatedCount ?? items.filter((g) => g.hasDrift).length;
    const activeSlots = items.reduce((acc, g) => acc + (g.activeRuns || 0), 0);
    const totalSlots = items.reduce((acc, g) => acc + (g.maxConcurrentRuns || 0), 0);
    const refAgent = items.find((g) => g.defaultAgent)?.defaultAgent || data?.agents.find((a) => a.isDefault)?.version;
    const refK6 = items.find((g) => g.defaultK6)?.defaultK6 || data?.k6s.find((k) => k.isDefault)?.version;

    return {
      total: items.length,
      onlineFree,
      busy,
      offline,
      error,
      issues: offline + error,
      maint,
      hotOrClock,
      drift,
      activeSlots,
      totalSlots,
      refAgent,
      refK6,
    };
  }, [items, data]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = items.filter((g) => {
      if (onlyDrift && !g.hasDrift) return false;
      if (selectedTag && !extractTags(g.tags).includes(selectedTag)) return false;
      if (statusFilter === 'ONLINE' && !(g.status === 'ONLINE' && !g.maintenance && !g.busy)) return false;
      if (statusFilter === 'BUSY' && !g.busy) return false;
      if (statusFilter === 'ISSUES' && g.status !== 'OFFLINE' && g.status !== 'ERROR') return false;
      if (statusFilter === 'MAINT' && !g.maintenance) return false;
      if (q) {
        const tagStr = extractTags(g.tags).join(' ');
        const hay = `${g.name} ${g.host}:${g.sshPort} ${g.agentVersion || ''} ${g.k6Version || ''} ${tagStr}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    list.sort((a, b) => {
      let cmp = 0;
      switch (sortBy) {
        case 'name':
          cmp = a.name.localeCompare(b.name, 'ru');
          break;
        case 'status':
          cmp = a.status.localeCompare(b.status);
          break;
        case 'cpu':
          cmp = (a.cpu ?? -1) - (b.cpu ?? -1);
          break;
        case 'mem':
          cmp = (a.memPct ?? -1) - (b.memPct ?? -1);
          break;
        case 'load':
          cmp = (a.load1 ?? -1) - (b.load1 ?? -1);
          break;
        case 'disk':
          cmp = (a.diskFreeGb ?? -1) - (b.diskFreeGb ?? -1);
          break;
      }
      return sortAsc ? cmp : -cmp;
    });
    return list;
  }, [items, search, statusFilter, onlyDrift, selectedTag, sortBy, sortAsc]);

  if (isLoading && !data) return <Spinner label="Загрузка генераторов…" />;

  const fleetBadgeVariant =
    summary.total === 0
      ? 'neutral'
      : summary.issues > 0
        ? 'warning'
        : summary.onlineFree > 0 || summary.busy > 0
          ? 'success'
          : 'neutral';

  return (
    <div className="space-y-4">
      <PageHeader
        title="Генераторы нагрузки"
        badge={
          <Badge variant={fleetBadgeVariant} dot pulse={summary.busy > 0}>
            {summary.total === 0
              ? 'Пул пуст'
              : `${summary.onlineFree} свободны · ${summary.busy} в работе · ${summary.total} всего`}
          </Badge>
        }
        actions={
          isAdmin ? (
            <React.Fragment>
              <Link to="/tuning">
                <Button variant="outline" size="sm">
                  <Sliders className="h-3.5 w-3.5" />
                  Тюнинг ОС
                </Button>
              </Link>
              <Link to="/deployments">
                <Button variant="outline" size="sm">
                  <Activity className="h-3.5 w-3.5" />
                  Операции
                </Button>
              </Link>
              {summary.drift > 0 ? (
                <Button
                  variant="warning"
                  size="sm"
                  loading={updateAllMut.isPending}
                  onClick={() => updateAllMut.mutate(false)}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Обновить устаревшие ({summary.drift})
                </Button>
              ) : (
                items.length > 0 && (
                  <Button
                    variant="outline"
                    size="sm"
                    loading={updateAllMut.isPending}
                    onClick={() => updateAllMut.mutate(true)}
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    Обновить все
                  </Button>
                )
              )}
              <Button variant="primary" size="sm" onClick={openAddModal}>
                <Plus className="h-3.5 w-3.5" />
                Добавить генератор
              </Button>
            </React.Fragment>
          ) : undefined
        }
      />

      {/* 4-колоночная сводка телеметрии пула */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiTile
          label="В сети / Свободны"
          value={`${summary.onlineFree} / ${summary.total}`}
          meta={`Свободно слотов: ${Math.max(0, summary.totalSlots - summary.activeSlots)} из ${summary.totalSlots}`}
          tone={summary.onlineFree > 0 ? 'success' : 'neutral'}
        />
        <KpiTile
          label="Заняты прогоном"
          value={summary.busy}
          meta={`Активных слотов: ${summary.activeSlots} / ${summary.totalSlots}`}
          tone={summary.busy > 0 ? 'accent' : 'neutral'}
          activePulse={summary.busy > 0}
        />
        <KpiTile
          label="Требуют внимания / Оффлайн"
          value={summary.issues}
          meta={`Оффлайн: ${summary.offline} · Ошибки: ${summary.error}${
            summary.maint > 0 ? ` · Обслуж.: ${summary.maint}` : ''
          }${summary.hotOrClock > 0 ? ` · Перегрев/часы: ${summary.hotOrClock}` : ''}`}
          tone={summary.issues > 0 ? 'danger' : summary.hotOrClock > 0 || summary.maint > 0 ? 'warning' : 'neutral'}
        />
        <KpiTile
          label="Дрейф версий / Тюнинг"
          value={summary.drift}
          meta={`Эталон: агент ${summary.refAgent || '—'} · k6 ${summary.refK6 || '—'}`}
          tone={summary.drift > 0 ? 'warning' : 'neutral'}
          rightSlot={
            isAdmin ? (
              <Link
                to="/tuning"
                className="text-[11px] font-medium text-indigo-600 hover:text-indigo-700 dark:text-indigo-400 dark:hover:text-indigo-300"
              >
                Тюнинг →
              </Link>
            ) : undefined
          }
        />
      </div>

      {/* Однострочная панель фильтров */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-60 sm:w-64">
            <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && search) {
                  e.preventDefault();
                  setSearch('');
                }
              }}
              placeholder="Поиск по имени, IP, версии…"
              className="pl-8 pr-7 h-8 text-xs"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                title="Очистить поиск (Esc)"
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <SegmentedControl<StatusFilter>
            size="xs"
            value={statusFilter}
            onChange={setStatusFilter}
            options={[
              { value: 'ALL', label: 'Все', count: summary.total },
              { value: 'ONLINE', label: 'В сети', count: summary.onlineFree },
              { value: 'BUSY', label: 'Заняты', count: summary.busy },
              { value: 'ISSUES', label: 'Не в сети / Ошибки', count: summary.issues },
              { value: 'MAINT', label: 'Обслуживание', count: summary.maint },
            ]}
          />

          {(search.trim() || statusFilter !== 'ALL' || onlyDrift || selectedTag) && (
            <Button
              variant="ghost"
              size="xs"
              onClick={() => {
                setSearch('');
                setStatusFilter('ALL');
                setOnlyDrift(false);
                setSelectedTag(null);
              }}
            >
              <X className="h-3 w-3" />
              Сбросить фильтры
            </Button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setOnlyDrift((v) => !v)}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium ring-1 ring-inset transition-colors cursor-pointer tabular-nums',
              onlyDrift
                ? 'bg-amber-500/15 text-amber-800 ring-amber-400/60 dark:bg-amber-500/20 dark:text-amber-200 dark:ring-amber-400/40'
                : 'bg-white text-slate-600 ring-slate-200 hover:bg-slate-50 dark:bg-[#111723] dark:text-slate-300 dark:ring-[#243047] dark:hover:bg-[#182032]'
            )}
          >
            <span>Дрейф версий</span>
            <span className="rounded bg-slate-200/70 px-1.5 text-[10px] font-semibold dark:bg-[#1c263a]">
              {summary.drift}
            </span>
          </button>

          {allTags.map((tag) => {
            const active = selectedTag === tag;
            return (
              <button
                key={tag}
                type="button"
                onClick={() => setSelectedTag(active ? null : tag)}
                className={cn(
                  'inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium ring-1 ring-inset transition-colors cursor-pointer',
                  active
                    ? 'bg-indigo-600 text-white ring-indigo-600 dark:bg-indigo-500 dark:ring-indigo-400'
                    : 'bg-white text-slate-600 ring-slate-200 hover:bg-slate-50 dark:bg-[#111723] dark:text-slate-300 dark:ring-[#243047] dark:hover:bg-[#182032]'
                )}
              >
                <Tag className="h-3 w-3 opacity-75" />
                <span>{tag}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Таблица пула генераторов */}
      <Card className="overflow-hidden">
        {filtered.length === 0 ? (
          <EmptyState
            icon={<Server className="h-5 w-5" />}
            title={items.length === 0 ? 'Генераторы не добавлены' : 'По фильтру генераторы не найдены'}
            description={
              items.length === 0
                ? 'Подключите Linux-хост по SSH — платформа автоматически установит агент и k6.'
                : 'Измените поисковый запрос или сбросьте выбранные фильтры статуса и тегов.'
            }
            action={
              items.length === 0 ? (
                isAdmin ? (
                  <Button size="sm" onClick={openAddModal}>
                    <Plus className="h-3.5 w-3.5" />
                    Добавить генератор
                  </Button>
                ) : undefined
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setSearch('');
                    setStatusFilter('ALL');
                    setOnlyDrift(false);
                    setSelectedTag(null);
                  }}
                >
                  Сбросить фильтры
                </Button>
              )
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="border-b border-slate-200 bg-slate-50/80 text-[11px] uppercase tracking-wider text-slate-500 dark:border-[#1e283c] dark:bg-[#0e1420] dark:text-slate-400">
                <tr>
                  <th className="px-4 py-2.5 text-left font-semibold">
                    <button
                      type="button"
                      onClick={() => toggleSort('name')}
                      className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer"
                    >
                      Генератор <ArrowUpDown className="h-3 w-3" />
                    </button>
                  </th>
                  <th className="px-3 py-2.5 text-left font-semibold">
                    <button
                      type="button"
                      onClick={() => toggleSort('status')}
                      className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer"
                    >
                      Статус / Слоты <ArrowUpDown className="h-3 w-3" />
                    </button>
                  </th>
                  <th className="px-3 py-2.5 text-left font-semibold">
                    <button
                      type="button"
                      onClick={() => toggleSort('cpu')}
                      className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer"
                    >
                      CPU / Load <ArrowUpDown className="h-3 w-3" />
                    </button>
                  </th>
                  <th className="px-3 py-2.5 text-left font-semibold">
                    <button
                      type="button"
                      onClick={() => toggleSort('mem')}
                      className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer"
                    >
                      RAM <ArrowUpDown className="h-3 w-3" />
                    </button>
                  </th>
                  <th className="px-3 py-2.5 text-left font-semibold">
                    <button
                      type="button"
                      onClick={() => toggleSort('disk')}
                      className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer"
                    >
                      Сеть / Диск <ArrowUpDown className="h-3 w-3" />
                    </button>
                  </th>
                  <th className="px-3 py-2.5 text-left font-semibold">Агент / k6</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Теги</th>
                  <th className="px-4 py-2.5 text-right font-semibold">Действия</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                {filtered.map((g) => {
                  const st = genStatusMeta(g.status, g.maintenance, g.busy);
                  const cpu = g.cpu != null ? Math.round(g.cpu) : null;
                  const mem = g.memPct != null ? Math.round(g.memPct) : null;
                  const tags = extractTags(g.tags);
                  const runIds = getActiveRunIds(g);
                  const isUpdatingThis = rowUpdateMut.isPending && rowUpdateMut.variables?.id === g.id;
                  const isRestartingThis = rowRestartMut.isPending && rowRestartMut.variables === g.id;
                  const isMaintThis = rowMaintMut.isPending && rowMaintMut.variables?.id === g.id;

                  return (
                    <tr
                      key={g.id}
                      className="hover:bg-slate-50/70 dark:hover:bg-[#151d2c]/70 transition-colors"
                    >
                      <td className="px-4 py-2.5">
                        <Link
                          to={`/generators/${g.id}`}
                          className="font-semibold text-slate-900 hover:text-indigo-600 dark:text-slate-100 dark:hover:text-indigo-400"
                        >
                          {g.name}
                        </Link>
                        <div className="mt-0.5 flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                          <span>
                            {g.host}:{g.sshPort}
                          </span>
                          <button
                            type="button"
                            onClick={() => copyGeneratorHost(g)}
                            title={`Скопировать ${g.host}:${g.sshPort}`}
                            className={cn(
                              'inline-flex items-center gap-0.5 rounded px-1 py-0.5 font-sans text-[10px] font-medium transition-colors cursor-pointer',
                              copiedHostId === g.id
                                ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300'
                                : 'text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-[#1c263a] dark:hover:text-slate-200'
                            )}
                          >
                            {copiedHostId === g.id ? (
                              <>
                                <Check className="h-3 w-3" />
                                <span>Скопировано</span>
                              </>
                            ) : (
                              <Clipboard className="h-3 w-3" />
                            )}
                          </button>
                        </div>
                      </td>

                      <td className="px-3 py-2.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant={st.variant} dot pulse={g.busy}>
                            {st.label}
                          </Badge>
                          {g.busy &&
                            (runIds.length > 0 ? (
                              runIds.map((rid) => (
                                <Link
                                  key={rid}
                                  to={`/runs/${rid}`}
                                  className="inline-flex items-center rounded-md bg-indigo-50 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-indigo-700 ring-1 ring-inset ring-indigo-200 hover:bg-indigo-100 dark:bg-indigo-500/20 dark:text-indigo-200 dark:ring-indigo-400/35 tabular-nums"
                                >
                                  #{rid}
                                </Link>
                              ))
                            ) : (
                              <Link
                                to="/runs"
                                className="inline-flex items-center rounded-md bg-indigo-50 px-1.5 py-0.5 font-mono text-[11px] font-medium text-indigo-700 ring-1 ring-inset ring-indigo-200 hover:bg-indigo-100 dark:bg-indigo-500/20 dark:text-indigo-200 dark:ring-indigo-400/35 tabular-nums"
                              >
                                {g.activeRuns}/{g.maxConcurrentRuns} прогон
                              </Link>
                            ))}
                          {!g.busy && (
                            <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                              {g.activeRuns}/{g.maxConcurrentRuns}
                            </span>
                          )}
                          {g.clockBad && (
                            <Badge variant="danger">Часы {g.clockOffsetMs} мс</Badge>
                          )}
                          {!g.clockBad && g.clockWarn && (
                            <Badge variant="warning">Часы {g.clockOffsetMs} мс</Badge>
                          )}
                        </div>
                        {g.lastHeartbeatAt && (
                          <div className="text-[11px] text-slate-400 dark:text-slate-500 mt-0.5 tabular-nums">
                            HB: {fmtShortDate(g.lastHeartbeatAt)}
                          </div>
                        )}
                      </td>

                      <td className="px-3 py-2.5 w-32">
                        {cpu != null ? (
                          <div className="tabular-nums">
                            <div className="flex items-center justify-between text-xs mb-1">
                              <span
                                className={
                                  g.cpuHot
                                    ? 'font-semibold text-rose-600 dark:text-rose-400'
                                    : 'font-medium text-slate-700 dark:text-slate-200'
                                }
                              >
                                {cpu}%
                              </span>
                              <span className="font-mono text-[11px] text-slate-400 inline-flex items-center gap-0.5">
                                {g.cpuHot && <AlertTriangle className="h-3 w-3 text-rose-500" />}
                                {g.load1 != null ? `L:${g.load1.toFixed(2)}` : ''}
                              </span>
                            </div>
                            <div className="h-1.5 rounded-full bg-slate-100 dark:bg-[#1c263a] overflow-hidden">
                              <div
                                className={cn(
                                  'h-full rounded-full transition-all',
                                  cpu >= 85 ? 'bg-rose-500' : cpu >= 65 ? 'bg-amber-500' : 'bg-emerald-500'
                                )}
                                style={{ width: `${Math.min(100, cpu)}%` }}
                              />
                            </div>
                          </div>
                        ) : (
                          <span className="text-xs text-slate-400">—</span>
                        )}
                      </td>

                      <td className="px-3 py-2.5 w-28">
                        {mem != null ? (
                          <div className="tabular-nums">
                            <div className="flex items-center justify-between text-xs mb-1">
                              <span className="font-medium text-slate-700 dark:text-slate-200">{mem}%</span>
                              {g.sockets != null && (
                                <span className="font-mono text-[10px] text-slate-400" title="Активные сокеты">
                                  {g.sockets} sock
                                </span>
                              )}
                            </div>
                            <div className="h-1.5 rounded-full bg-slate-100 dark:bg-[#1c263a] overflow-hidden">
                              <div
                                className={cn(
                                  'h-full rounded-full transition-all',
                                  mem >= 88 ? 'bg-rose-500' : mem >= 70 ? 'bg-amber-500' : 'bg-indigo-500'
                                )}
                                style={{ width: `${Math.min(100, mem)}%` }}
                              />
                            </div>
                          </div>
                        ) : (
                          <span className="text-xs text-slate-400">—</span>
                        )}
                      </td>

                      <td className="px-3 py-2.5 text-xs font-mono tabular-nums text-slate-600 dark:text-slate-300">
                        <div className="space-y-0.5">
                          {g.netRx || g.netTx ? (
                            <div className="flex items-center gap-1.5 whitespace-nowrap">
                              <Network className="h-3 w-3 text-emerald-500 shrink-0" />
                              <span>↓{g.netRx || '0'}</span>
                              <span className="text-slate-400">↑{g.netTx || '0'}</span>
                            </div>
                          ) : (
                            <div className="text-slate-400">сеть —</div>
                          )}
                          {g.diskFreeGb != null && (
                            <div className="flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400">
                              <HardDrive className="h-3 w-3 shrink-0" />
                              <span>{g.diskFreeGb.toFixed(1)} ГБ</span>
                            </div>
                          )}
                        </div>
                      </td>

                      <td className="px-3 py-2.5 text-xs tabular-nums">
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono text-slate-800 dark:text-slate-200">
                            {g.agentVersion || '—'}
                          </span>
                          {g.agentDrift && <Badge variant="warning">устар.</Badge>}
                        </div>
                        <div className="flex items-center gap-1.5 text-slate-500 dark:text-slate-400 mt-0.5">
                          <span className="font-mono">k6 {g.k6Version || '—'}</span>
                          {g.k6Drift && <Badge variant="warning">устар.</Badge>}
                        </div>
                      </td>

                      <td className="px-3 py-2.5 text-xs">
                        {tags.length > 0 ? (
                          <div className="flex flex-wrap gap-1 max-w-36">
                            {tags.map((t) => (
                              <Badge key={t} variant="neutral" className="px-1.5 py-0 text-[10px]">
                                {t}
                              </Badge>
                            ))}
                          </div>
                        ) : g.installMode || g.arch ? (
                          <div className="flex flex-wrap gap-1">
                            {g.arch && (
                              <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-500 dark:bg-[#1c263a] dark:text-slate-400">
                                {g.arch}
                              </span>
                            )}
                            {g.installMode && (
                              <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-500 dark:bg-[#1c263a] dark:text-slate-400">
                                {g.installMode}
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                      </td>

                      <td className="px-4 py-2.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-1">
                          {isAdmin && (
                            <>
                              <Button
                                variant={g.status === 'ERROR' ? 'primary' : g.hasDrift ? 'warning' : 'outline'}
                                size="xs"
                                disabled={g.busy}
                                loading={isUpdatingThis}
                                title={
                                  g.status === 'ERROR'
                                    ? 'Повторить установку по SSH'
                                    : 'Установить / Обновить агент и k6'
                                }
                                onClick={() => rowUpdateMut.mutate(g)}
                              >
                                {g.status === 'ERROR' ? (
                                  <>
                                    <RotateCcw className="h-3 w-3" />
                                    Установить
                                  </>
                                ) : (
                                  <>
                                    <RefreshCw className="h-3 w-3" />
                                    Обновить
                                  </>
                                )}
                              </Button>
                              <Button
                                variant="ghost"
                                size="xs"
                                disabled={g.busy}
                                loading={isRestartingThis}
                                title="Перезапустить службу агента"
                                onClick={() => rowRestartMut.mutate(g.id)}
                              >
                                Перезапуск
                              </Button>
                              <Button
                                variant={g.maintenance ? 'secondary' : 'ghost'}
                                size="xs"
                                loading={isMaintThis}
                                title={
                                  g.maintenance
                                    ? 'Вывести из режима обслуживания'
                                    : 'Перевести в режим обслуживания'
                                }
                                onClick={() => rowMaintMut.mutate({ id: g.id, on: !g.maintenance })}
                              >
                                <Wrench className="h-3 w-3" />
                                <span className="hidden xl:inline">
                                  {g.maintenance ? 'В строй' : 'Обслуж.'}
                                </span>
                              </Button>
                            </>
                          )}
                          <Link to={`/generators/${g.id}`}>
                            <Button variant="ghost" size="xs" title="Открыть карточку хоста">
                              <ArrowRight className="h-3.5 w-3.5" />
                            </Button>
                          </Link>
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

      {/* Модальное окно добавления генератора */}
      <Modal
        open={addOpen}
        onClose={() => setAddOpen(false)}
        title="Добавить генератор нагрузки"
        maxWidth="max-w-2xl"
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => setAddOpen(false)}>
              Отмена
            </Button>
            {addTab === 'quick' && (
              <Button
                type="submit"
                form="generator-onboarding-form"
                size="sm"
                loading={quickMut.isPending}
                disabled={!qHost.trim() || !qUser.trim() || (qAuthType === 'KEY' && !qKey.trim())}
              >
                Установить по SSH
              </Button>
            )}
            {addTab === 'bulk' && (
              <Button
                type="submit"
                form="generator-onboarding-form"
                size="sm"
                loading={bulkMut.isPending}
                disabled={bulkParsedCount === 0 || !bCredId}
              >
                Запустить массовую установку
              </Button>
            )}
            {addTab === 'advanced' && (
              <Button
                type="submit"
                form="generator-onboarding-form"
                size="sm"
                loading={advMut.isPending}
                disabled={!aHost.trim() || !aCredId}
              >
                Установить генератор
              </Button>
            )}
          </>
        }
      >
        <form id="generator-onboarding-form" onSubmit={handleAddSubmit} className="space-y-4">
          <SegmentedControl<'quick' | 'bulk' | 'advanced'>
            value={addTab}
            onChange={(nextTab) => {
              setAddTab(nextTab);
              setAddFormError(null);
            }}
            className="w-full"
            options={[
              { value: 'quick', label: 'Быстрое добавление' },
              { value: 'bulk', label: 'Массовое добавление' },
              { value: 'advanced', label: 'Расширенная форма' },
            ]}
          />

          {addFormError && (
            <div className="flex items-start justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800 dark:border-rose-500/35 dark:bg-rose-500/10 dark:text-rose-200">
              <div className="flex items-start gap-2 min-w-0">
                <AlertTriangle className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                <span className="break-words">{addFormError}</span>
              </div>
              <button
                type="button"
                onClick={() => setAddFormError(null)}
                className="text-rose-500 hover:text-rose-700 dark:hover:text-rose-200 cursor-pointer shrink-0"
                aria-label="Скрыть ошибку"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {addTab !== 'quick' && (data?.sshCredentials?.length ?? 0) === 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/35 dark:bg-amber-500/10 dark:text-amber-200">
              <span>Нет сохранённых SSH-учёток. Используйте «Быстрое добавление» или создайте учётку в настройках.</span>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => {
                    setAddTab('quick');
                    setAddFormError(null);
                  }}
                >
                  К быстрому вводу
                </Button>
                <Link to="/settings" onClick={() => setAddOpen(false)}>
                  <Button type="button" variant="ghost" size="xs">
                    Настройки →
                  </Button>
                </Link>
              </div>
            </div>
          )}

          {addTab === 'quick' && (
            <div className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    IP или DNS хоста *
                  </label>
                  <Input
                    autoFocus
                    required
                    value={qHost}
                    onChange={(e) => {
                      setQHost(e.target.value);
                      if (addFormError) setAddFormError(null);
                    }}
                    placeholder="10.0.1.25"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">SSH-порт</label>
                  <Input
                    type="number"
                    min={1}
                    max={65535}
                    value={qPort}
                    onChange={(e) => {
                      setQPort(e.target.value);
                      if (addFormError) setAddFormError(null);
                    }}
                  />
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Имя в админке (необязательно)
                  </label>
                  <Input value={qName} onChange={(e) => setQName(e.target.value)} placeholder="По умолчанию = IP" />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Пользователь SSH *
                  </label>
                  <Input
                    required
                    value={qUser}
                    onChange={(e) => {
                      setQUser(e.target.value);
                      if (addFormError) setAddFormError(null);
                    }}
                    placeholder="root / ubuntu"
                  />
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Режим установки на хосте
                  </label>
                  <Select value={qMode} onChange={(e) => setQMode(e.target.value as 'SYSTEM' | 'USER')}>
                    <option value="SYSTEM">Авто (с sudo — системный; нет прав — без sudo в ~/k6-agent)</option>
                    <option value="USER">Сразу без sudo (пользовательский, в ~/k6-agent)</option>
                  </Select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Способ входа
                  </label>
                  <Select
                    value={qAuthType}
                    onChange={(e) => {
                      setQAuthType(e.target.value as 'PASSWORD' | 'KEY');
                      if (addFormError) setAddFormError(null);
                    }}
                  >
                    <option value="PASSWORD">Пароль</option>
                    <option value="KEY">Приватный SSH-ключ</option>
                  </Select>
                </div>
              </div>
              {qMode === 'SYSTEM' ? (
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Пароль sudo (если требуется пароль)
                  </label>
                  <Input
                    type="password"
                    value={qSudo}
                    onChange={(e) => setQSudo(e.target.value)}
                    placeholder="Оставьте пустым — если прав нет, агент встанет без sudo"
                  />
                </div>
              ) : (
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Каталог установки (необязательно)
                  </label>
                  <Input
                    value={qDir}
                    onChange={(e) => setQDir(e.target.value)}
                    placeholder="~/k6-agent (или /data/k6-agent)"
                    className="font-mono text-xs"
                  />
                  <p className="text-[11px] text-emerald-700 dark:text-emerald-400 mt-1">
                    Права root / sudo не нужны: агент и k6 устанавливаются от имени SSH-пользователя с автозапуском.
                  </p>
                </div>
              )}
              {qAuthType === 'PASSWORD' ? (
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Пароль SSH
                  </label>
                  <Input type="password" value={qPassword} onChange={(e) => setQPassword(e.target.value)} />
                </div>
              ) : (
                <div className="space-y-2">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Приватный ключ (PEM / OpenSSH) *
                    </label>
                    <Textarea
                      rows={4}
                      className="font-mono text-xs"
                      value={qKey}
                      onChange={(e) => {
                        setQKey(e.target.value);
                        if (addFormError) setAddFormError(null);
                      }}
                      placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Passphrase ключа
                    </label>
                    <Input
                      type="password"
                      value={qPassphrase}
                      onChange={(e) => setQPassphrase(e.target.value)}
                      placeholder="Если ключ защищён паролем"
                    />
                  </div>
                </div>
              )}
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  WebSocket URL админки для агента
                </label>
                <Input value={qServerUrl} onChange={(e) => setQServerUrl(e.target.value)} className="font-mono text-xs" />
              </div>
              {qMode === 'SYSTEM' && (
                <Switch
                  checked={qTuneOs}
                  onChange={setQTuneOs}
                  label="Применить базовый сетевой тюнинг Linux (ulimit / sysctl)"
                />
              )}
            </div>
          )}

          {addTab === 'bulk' && (
            <div className="space-y-3">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    Список хостов (по одному на строку: <code className="font-mono">host[:port] [имя]</code>) *
                  </label>
                  <Badge variant={bulkParsedCount > 0 ? 'info' : 'neutral'}>
                    Распознано хостов: {bulkParsedCount}
                  </Badge>
                </div>
                <Textarea
                  autoFocus
                  rows={6}
                  className="font-mono text-xs"
                  value={bHosts}
                  onChange={(e) => {
                    setBHosts(e.target.value);
                    if (addFormError) setAddFormError(null);
                  }}
                  onKeyDown={(e) => {
                    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                      e.preventDefault();
                      handleAddSubmit(e);
                    }
                  }}
                  placeholder={'10.0.1.11 gen-01\n10.0.1.12:2222 gen-02\n# комментарий'}
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    SSH-учётка *
                  </label>
                  <Select
                    value={bCredId}
                    onChange={(e) => {
                      setBCredId(e.target.value);
                      if (addFormError) setAddFormError(null);
                    }}
                  >
                    <option value="">— Выберите учётку —</option>
                    {data?.sshCredentials.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({c.username}, {c.authType})
                      </option>
                    ))}
                  </Select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Порт по умолч.
                  </label>
                  <Input
                    type="number"
                    min={1}
                    max={65535}
                    value={bDefaultPort}
                    onChange={(e) => {
                      setBDefaultPort(e.target.value);
                      if (addFormError) setAddFormError(null);
                    }}
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Режим установки
                  </label>
                  <Select value={bMode} onChange={(e) => setBMode(e.target.value as 'SYSTEM' | 'USER')}>
                    <option value="SYSTEM">Авто / SYSTEM (если нет sudo — ставит в ~/k6-agent)</option>
                    <option value="USER">USER (сразу без sudo, в ~/k6-agent)</option>
                  </Select>
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  WebSocket URL админки
                </label>
                <Input value={bServerUrl} onChange={(e) => setBServerUrl(e.target.value)} className="font-mono text-xs" />
              </div>
              {bMode === 'SYSTEM' && (
                <Switch checked={bTuneOs} onChange={setBTuneOs} label="Применить базовый сетевой тюнинг Linux" />
              )}
            </div>
          )}

          {addTab === 'advanced' && (
            <div className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Имя генератора
                  </label>
                  <Input value={aName} onChange={(e) => setAName(e.target.value)} placeholder="gen-01" />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Хост *</label>
                  <Input
                    autoFocus
                    required
                    value={aHost}
                    onChange={(e) => {
                      setAHost(e.target.value);
                      if (addFormError) setAddFormError(null);
                    }}
                    placeholder="10.0.1.15"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">SSH-порт</label>
                  <Input
                    type="number"
                    min={1}
                    max={65535}
                    value={aPort}
                    onChange={(e) => {
                      setAPort(e.target.value);
                      if (addFormError) setAddFormError(null);
                    }}
                  />
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    SSH-учётка *
                  </label>
                  <Select
                    value={aCredId}
                    onChange={(e) => {
                      setACredId(e.target.value);
                      if (addFormError) setAddFormError(null);
                    }}
                  >
                    <option value="">— Выберите учётку —</option>
                    {data?.sshCredentials.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({c.username}, {c.authType})
                      </option>
                    ))}
                  </Select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Режим установки
                  </label>
                  <Select value={aMode} onChange={(e) => setAMode(e.target.value as 'SYSTEM' | 'USER')}>
                    <option value="SYSTEM">Авто / SYSTEM (если нет sudo — ставит в ~/k6-agent)</option>
                    <option value="USER">USER (сразу без sudo)</option>
                  </Select>
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Каталог установки (опц.)
                  </label>
                  <Input
                    value={aDir}
                    onChange={(e) => setADir(e.target.value)}
                    placeholder={aMode === 'USER' ? '~/k6-agent' : '/opt/k6-agent'}
                    className="font-mono text-xs"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Макс. параллельных запусков
                  </label>
                  <Input
                    type="number"
                    min={1}
                    max={16}
                    value={aMaxRuns}
                    onChange={(e) => setAMaxRuns(e.target.value)}
                  />
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Дистрибутив агента
                  </label>
                  <Select value={aAgentId} onChange={(e) => setAAgentId(e.target.value)}>
                    <option value="">По умолчанию для архитектуры</option>
                    {data?.agents.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.version} ({d.arch}) {d.isDefault ? '★' : ''}
                      </option>
                    ))}
                  </Select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Дистрибутив k6
                  </label>
                  <Select value={aK6Id} onChange={(e) => setAK6Id(e.target.value)}>
                    <option value="">По умолчанию (полная сборка xk6: Kafka, SQL, MQTT, SSE)</option>
                    {data?.k6s.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.version}
                        {d.label ? ` · ${d.label}` : d.kind === 'K6' ? ' · базовый' : ''} ({d.arch}){' '}
                        {d.isDefault ? '★ по умолч.' : ''}
                      </option>
                    ))}
                  </Select>
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  WebSocket URL админки
                </label>
                <Input value={aServerUrl} onChange={(e) => setAServerUrl(e.target.value)} className="font-mono text-xs" />
              </div>
              {aMode === 'SYSTEM' && (
                <Switch checked={aTuneOs} onChange={setATuneOs} label="Применить базовый сетевой тюнинг Linux" />
              )}
            </div>
          )}
        </form>
      </Modal>
    </div>
  );
}
