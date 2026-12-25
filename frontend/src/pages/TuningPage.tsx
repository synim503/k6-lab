import React, { memo, useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  BookmarkPlus,
  CheckCircle2,
  Cpu,
  Loader2,
  Maximize2,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Search,
  Share2,
  ShieldCheck,
  Sliders,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { cn, fmtDateTime, genStatusMeta } from '@/lib/utils';
import { useConfirm } from '@/components/ui/ConfirmContext';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  Input,
  Modal,
  PageHeader,
  SegmentedControl,
  Select,
  Spinner,
} from '@/components/ui/primitives';

interface TuningFinding {
  severity: 'CRIT' | 'WARN' | 'INFO';
  area: string;
  title: string;
  detail: string;
  key?: string | null;
  current?: string | null;
  recommended?: string | null;
}

interface HostMetricsDto {
  cpus?: number;
  memTotalKb?: number;
  memAvailKb?: number;
  swapTotalKb?: number;
  swapFreeKb?: number;
  kernel?: string;
  iface?: string;
  speedMbit?: number | null;
  thp?: string;
  governor?: string;
  conntrackCount?: number | null;
  conntrackMax?: number | null;
  psiCpu?: number | null;
  psiMem?: number | null;
  sysctl?: Record<string, string>;
  k6?: { pid: number; soft: number; hard: number; fds: number }[];
  windowSec?: number;
  cpuBusyPct?: number | null;
  cpuUserPct?: number | null;
  cpuSystemPct?: number | null;
  cpuSoftirqPct?: number | null;
  cpuStealPct?: number | null;
  cpuIowaitPct?: number | null;
  softnetDropped?: number | null;
  softnetSqueezed?: number | null;
  tcpOutSegsPerSec?: number | null;
  tcpRetransPct?: number | null;
  tcpAttemptFails?: number | null;
  tcpEstabResets?: number | null;
  listenOverflows?: number | null;
  listenDrops?: number | null;
  tcpInUse?: number | null;
  tcpTimeWait?: number | null;
  tcpOrphan?: number | null;
  rxMbit?: number | null;
  txMbit?: number | null;
  nicErrors?: number | null;
  nicDrops?: number | null;
}

interface HostProfileDto {
  id: number;
  generatorId: number;
  generatorName: string;
  startedAt: string;
  finishedAt?: string | null;
  durationSec: number;
  status: string;
  error?: string | null;
  metrics?: HostMetricsDto | null;
  findings?: TuningFinding[] | null;
}

interface HostTuningChangeDto {
  key: string;
  previous?: string;
  requested?: string;
  applied?: string;
  ok?: boolean;
}

interface HostTuningDto {
  id: number;
  generatorId: number;
  generatorName: string;
  appliedAt: string;
  appliedBy: string;
  rolledBackAt?: string | null;
  status: string;
  changes?: HostTuningChangeDto[] | Record<string, any> | null;
  error?: string | null;
}

function normalizeTuningChanges(changes: HostTuningDto['changes']): HostTuningChangeDto[] {
  if (!changes) return [];
  if (Array.isArray(changes)) {
    return changes
      .filter((c): c is HostTuningChangeDto => Boolean(c && typeof c === 'object' && typeof c.key === 'string' && c.key))
      .map((c) => ({
        key: c.key,
        previous: c.previous != null ? String(c.previous) : undefined,
        requested: c.requested != null ? String(c.requested) : undefined,
        applied: c.applied != null ? String(c.applied) : undefined,
        ok: typeof c.ok === 'boolean' ? c.ok : undefined,
      }));
  }
  if (typeof changes === 'object') {
    return Object.entries(changes).map(([k, val]) => {
      if (val && typeof val === 'object') {
        const prev = val.previous ?? val.before;
        const app = val.applied ?? val.after;
        return {
          key: k,
          previous: prev != null ? String(prev) : undefined,
          requested: val.requested != null ? String(val.requested) : undefined,
          applied: app != null ? String(app) : undefined,
          ok: typeof val.ok === 'boolean' ? val.ok : undefined,
        };
      }
      return {
        key: k,
        applied: val != null ? String(val) : undefined,
      };
    });
  }
  return [];
}

interface TuningRow {
  id: number;
  name: string;
  host: string;
  status: string;
  profile?: HostProfileDto | null;
  tuning?: HostTuningDto | null;
  tuned: boolean;
}

interface OptProfileDto {
  id: number;
  name: string;
  description: string;
  settings: Record<string, string>;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

interface TuningIndexResponse {
  rows: TuningRow[];
  optProfiles: OptProfileDto[];
  history: HostTuningDto[];
  allKeys: string[];
  keyDescriptions?: Record<string, string>;
}

type MainViewTab = 'hosts' | 'profiles' | 'history';
type InspectorTab = 'findings' | 'changes' | 'sysctl';

function fmtNum(v?: number | null, digits = 1): string {
  if (v == null || !Number.isFinite(v)) return '—';
  return Number.isInteger(v) ? String(v) : v.toFixed(digits);
}

function SysctlDiffPill({
  prev,
  next,
  ok = true,
  requested,
}: {
  prev?: string | null;
  next?: string | null;
  ok?: boolean;
  requested?: string | null;
}) {
  const prevLabel = prev != null && prev !== '' ? prev : '?';
  const nextLabel = next != null && next !== '' ? next : '?';
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5 font-mono text-[11px] tabular-nums">
      <span
        title="Было (исходное значение)"
        className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-600 ring-1 ring-inset ring-slate-200/80 dark:bg-[#182134] dark:text-slate-300 dark:ring-[#2a3650]"
      >
        {prevLabel}
      </span>
      <span className="text-slate-400 select-none">→</span>
      <span
        title={ok === false ? 'Ошибка применения параметра' : 'Стало (целевое значение)'}
        className={cn(
          'rounded px-1.5 py-0.5 font-semibold ring-1 ring-inset',
          ok === false
            ? 'bg-rose-50 text-rose-700 ring-rose-200 dark:bg-rose-500/15 dark:text-rose-300 dark:ring-rose-500/35'
            : 'bg-emerald-50 text-emerald-700 ring-emerald-200/90 dark:bg-emerald-500/15 dark:text-emerald-300 dark:ring-emerald-400/30'
        )}
      >
        {nextLabel}
      </span>
      {ok === false && requested && requested !== nextLabel && (
        <span className="text-[10px] text-rose-600 dark:text-rose-400">(запрошено: {requested})</span>
      )}
    </span>
  );
}

interface TuningHostRowProps {
  r: TuningRow;
  isSelected: boolean;
  isInspected: boolean;
  onSelectHost: (id: number) => void;
  onToggleSelect: (id: number) => void;
}

const TuningHostRow = memo(function TuningHostRow({
  r,
  isSelected,
  isInspected,
  onSelectHost,
  onToggleSelect,
}: TuningHostRowProps) {
  const gst = genStatusMeta(r.status);
  const findings = Array.isArray(r.profile?.findings) ? r.profile!.findings! : [];
  let critCount = 0;
  let warnCount = 0;
  for (const f of findings) {
    if (f.severity === 'CRIT') critCount++;
    else if (f.severity === 'WARN') warnCount++;
  }

  return (
    <tr
      onClick={() => onSelectHost(r.id)}
      className={cn(
        'cv-row cursor-pointer transition-colors',
        isInspected
          ? 'bg-indigo-50/60 dark:bg-indigo-500/12'
          : 'hover:bg-slate-50/70 dark:hover:bg-[#151d2c]/70'
      )}
    >
      <td className="px-3.5 py-2.5" onClick={(e) => e.stopPropagation()}>
        <input
          type="checkbox"
          checked={isSelected}
          onChange={() => onToggleSelect(r.id)}
          className="rounded border-slate-300"
        />
      </td>
      <td className="px-3 py-2.5">
        <div className="font-semibold text-slate-900 dark:text-slate-100">{r.name}</div>
        <div className="text-xs font-mono text-slate-500 dark:text-slate-400">{r.host}</div>
      </td>
      <td className="px-3 py-2.5">
        <Badge variant={gst.variant} dot>
          {gst.label}
        </Badge>
      </td>
      <td className="px-3 py-2.5 text-xs">
        {r.profile ? (
          <div>
            <Badge
              variant={
                r.profile.status === 'DONE'
                  ? 'success'
                  : r.profile.status === 'RUNNING'
                    ? 'info'
                    : 'danger'
              }
              dot={r.profile.status === 'RUNNING'}
              pulse={r.profile.status === 'RUNNING'}
            >
              {r.profile.status}
            </Badge>
            <div className="text-[11px] text-slate-400 mt-0.5 tabular-nums">
              {fmtDateTime(r.profile.startedAt)}
            </div>
          </div>
        ) : (
          <span className="text-slate-400">Нет замера</span>
        )}
      </td>
      <td className="px-3 py-2.5 text-xs">
        {findings.length > 0 ? (
          <div className="flex flex-wrap gap-1">
            {critCount > 0 && <Badge variant="danger">CRIT {critCount}</Badge>}
            {warnCount > 0 && <Badge variant="warning">WARN {warnCount}</Badge>}
            {critCount === 0 && warnCount === 0 && <Badge variant="info">INFO {findings.length}</Badge>}
          </div>
        ) : r.profile?.status === 'DONE' ? (
          <span className="text-emerald-600 dark:text-emerald-400 font-medium">Оптимально</span>
        ) : (
          <span className="text-slate-400">—</span>
        )}
      </td>
      <td className="px-3.5 py-2.5 text-xs">
        {r.tuned ? (
          <div>
            <Badge variant="success" dot>
              Применён
            </Badge>
            <div className="text-[11px] text-slate-400 mt-0.5 tabular-nums">
              {fmtDateTime(r.tuning?.appliedAt)}
            </div>
          </div>
        ) : r.tuning?.status === 'ROLLED_BACK' ? (
          <Badge variant="neutral">Откачен</Badge>
        ) : (
          <span className="text-slate-400">Нет</span>
        )}
      </td>
    </tr>
  );
});

interface OpFeedbackState {
  tone: 'success' | 'warning' | 'danger';
  title: string;
  messages: string[];
}

export function TuningPage(): React.ReactElement {
  const qc = useQueryClient();
  const confirm = useConfirm();

  const [viewTab, setViewTab] = useState<MainViewTab>('hosts');
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [hostSearch, setHostSearch] = useState('');
  const deferredHostSearch = useDeferredValue(hostSearch);
  const [historySearch, setHistorySearch] = useState('');
  const deferredHistorySearch = useDeferredValue(historySearch);
  const [expandedHistoryIds, setExpandedHistoryIds] = useState<Record<number, boolean>>({});
  const [seconds, setSeconds] = useState('30');
  const [refHostId, setRefHostId] = useState('');
  const [opFeedback, setOpFeedback] = useState<OpFeedbackState | null>(null);

  // Side inspector & full modal state
  const [activeHostId, setActiveHostId] = useState<number | null>(null);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('findings');
  const [sysctlFilter, setSysctlFilter] = useState('');
  const deferredSysctlFilter = useDeferredValue(sysctlFilter);
  const [modalSysctlFilter, setModalSysctlFilter] = useState('');
  const deferredModalSysctlFilter = useDeferredValue(modalSysctlFilter);
  const [inspectModalRowId, setInspectModalRowId] = useState<number | null>(null);

  // Unified Create / Edit Optimization Profile modal
  const [optEditorOpen, setOptEditorOpen] = useState(false);
  const [editingOptId, setEditingOptId] = useState<number | null>(null);
  const [profName, setProfName] = useState('');
  const [profDesc, setProfDesc] = useState('');
  const [profSettingsRows, setProfSettingsRows] = useState<{ k: string; v: string }[]>([]);
  const [newParamKey, setNewParamKey] = useState('');
  const [newParamVal, setNewParamVal] = useState('');

  const { data, isLoading } = useQuery<TuningIndexResponse>({
    queryKey: ['tuning'],
    queryFn: ({ signal }) => apiFetch('/api/v1/tuning', { signal }),
    refetchInterval: (q) => {
      if (q.state.status === 'error') return false;
      const list = q.state.data?.rows || [];
      const hasActive = list.some((r) => {
        const pSt = String(r.profile?.status || '').toUpperCase();
        const tSt = String(r.tuning?.status || '').toUpperCase();
        return (
          ['RUNNING', 'PENDING', 'WAITING_HOST_KEY'].includes(pSt) ||
          ['RUNNING', 'PENDING', 'WAITING_HOST_KEY'].includes(tSt)
        );
      });
      return hasActive ? 5000 : false;
    },
    refetchIntervalInBackground: false,
  });

  const rows = data?.rows || [];

  const rowById = useMemo(() => new Map(rows.map((r) => [r.id, r])), [rows]);
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  useEffect(() => {
    if (!Array.isArray(data?.rows)) return;
    setSelectedIds((prev) => {
      if (prev.length === 0) return prev;
      const next = prev.filter((id) => rowById.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [data?.rows, rowById]);

  useEffect(() => {
    if (rows.length === 0) {
      setActiveHostId(null);
      return;
    }
    if (activeHostId == null || !rowById.has(activeHostId)) {
      const preferred = rows.find((r) => r.profile || r.tuning) || rows[0];
      setActiveHostId(preferred.id);
    }
  }, [rows, rowById, activeHostId]);

  const activeHost = useMemo(
    () => (activeHostId != null ? rowById.get(activeHostId) ?? null : null),
    [rowById, activeHostId]
  );

  const inspectModalRow = useMemo(
    () => (inspectModalRowId != null ? rowById.get(inspectModalRowId) ?? null : null),
    [rowById, inspectModalRowId]
  );

  const allKeys = data?.allKeys || [];
  const keyDesc = data?.keyDescriptions || {};

  const profiledRows = useMemo(() => rows.filter((r) => r.profile?.status === 'DONE'), [rows]);
  const tunedCount = useMemo(() => rows.filter((r) => r.tuned).length, [rows]);

  useEffect(() => {
    if (!refHostId && profiledRows.length > 0) {
      const withRecs = profiledRows.find((r) =>
        (r.profile?.findings || []).some((f) => f.key && f.recommended)
      );
      setRefHostId(String((withRecs || profiledRows[0]).id));
    }
  }, [profiledRows, refHostId]);

  const filteredRows = useMemo(() => {
    const q = deferredHostSearch.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) => `${r.name} ${r.host}`.toLowerCase().includes(q));
  }, [rows, deferredHostSearch]);

  const targetIds = useMemo(
    () => (selectedIds.length > 0 ? selectedIds : (deferredHostSearch.trim() ? filteredRows : rows).map((r) => r.id)),
    [selectedIds, deferredHostSearch, filteredRows, rows]
  );

  const refRow = useMemo(
    () => (refHostId ? rowById.get(Number(refHostId)) ?? undefined : undefined),
    [rowById, refHostId]
  );

  const refSettingsFindings = useMemo(
    () => (refRow?.profile?.findings || []).filter((f) => f.key && f.recommended),
    [refRow?.profile?.findings]
  );

  const freeOptKeys = useMemo(() => {
    const usedOptKeys = new Set(profSettingsRows.map((r) => r.k));
    return allKeys.filter((k) => !usedOptKeys.has(k));
  }, [allKeys, profSettingsRows]);

  const activeFindings = useMemo(
    () => (Array.isArray(activeHost?.profile?.findings) ? activeHost!.profile!.findings! : []),
    [activeHost?.profile?.findings]
  );

  const activeChanges = useMemo(
    () => normalizeTuningChanges(activeHost?.tuning?.changes),
    [activeHost?.tuning?.changes]
  );

  const activeSysctlEntries = useMemo(() => {
    const entries = Object.entries(activeHost?.profile?.metrics?.sysctl || {});
    const q = deferredSysctlFilter.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(([k, v]) => `${k} ${v}`.toLowerCase().includes(q));
  }, [activeHost?.profile?.metrics?.sysctl, deferredSysctlFilter]);

  const modalSysctlData = useMemo(() => {
    const raw = inspectModalRow?.profile?.metrics?.sysctl;
    if (!raw) return { totalCount: 0, entries: [] as [string, string][] };
    const allEntries = Object.entries(raw);
    const mq = deferredModalSysctlFilter.trim().toLowerCase();
    const entries = mq
      ? allEntries.filter(([k, v]) => `${k} ${v}`.toLowerCase().includes(mq))
      : allEntries;
    return { totalCount: allEntries.length, entries };
  }, [inspectModalRow?.profile?.metrics?.sysctl, deferredModalSysctlFilter]);

  const activeRunningHosts = useMemo(
    () =>
      rows.filter((r) => {
        const pSt = String(r.profile?.status || '').toUpperCase();
        const tSt = String(r.tuning?.status || '').toUpperCase();
        return (
          ['RUNNING', 'PENDING', 'WAITING_HOST_KEY'].includes(pSt) ||
          ['RUNNING', 'PENDING', 'WAITING_HOST_KEY'].includes(tSt)
        );
      }),
    [rows]
  );

  const filteredHistory = useMemo(() => {
    const hist = data?.history || [];
    const q = deferredHistorySearch.trim().toLowerCase();
    if (!q) return hist;
    return hist.filter((h) => {
      const chKeys = normalizeTuningChanges(h.changes)
        .map((c) => `${c.key} ${c.previous || ''} ${c.applied || ''}`)
        .join(' ');
      return `${h.generatorName} ${h.status} ${h.appliedBy} ${h.error || ''} ${chKeys}`.toLowerCase().includes(q);
    });
  }, [data?.history, deferredHistorySearch]);

  const showProfileMessages = (res: { messages?: string[] }, requestedCount: number, fallback: string) => {
    const msgs = res.messages || [];
    if (msgs.length > 0) {
      const joined = msgs.join(' · ');
      if (requestedCount > 0 && msgs.length >= requestedCount) {
        setOpFeedback({ tone: 'danger', title: 'Не удалось запустить профилирование', messages: msgs });
        toast.error(joined);
      } else {
        setOpFeedback({ tone: 'warning', title: 'Профилирование запущено частично', messages: msgs });
        toast.warning(joined);
      }
    } else {
      setOpFeedback({ tone: 'success', title: fallback, messages: [] });
      toast.success(fallback);
    }
    qc.invalidateQueries({ queryKey: ['tuning'] });
  };

  const showMessages = (res: { messages?: string[] }, fallback: string) => {
    const msgs = res.messages || [];
    if (msgs.length > 0) {
      const joined = msgs.join(' · ');
      const errorRe = /(ошибка|не применилось|нет профиля|занят|не задана)/i;
      const warnRe = /(частично|нечего откатывать|рекомендаций по настройкам нет)/i;
      let errCount = 0;
      let warnCount = 0;
      for (const m of msgs) {
        if (errorRe.test(m)) {
          errCount += 1;
        } else if (warnRe.test(m)) {
          warnCount += 1;
        } else {
          const partialMatch = m.match(/применено параметров:\s*(\d+)\s*из\s*(\d+)/i);
          if (partialMatch && Number(partialMatch[1]) < Number(partialMatch[2])) {
            warnCount += 1;
          }
        }
      }
      if (errCount === msgs.length) {
        setOpFeedback({ tone: 'danger', title: 'Операция тюнинга завершилась с ошибкой', messages: msgs });
        toast.error(joined);
      } else if (errCount > 0 || warnCount > 0) {
        setOpFeedback({ tone: 'warning', title: fallback, messages: msgs });
        toast.warning(joined);
      } else {
        setOpFeedback({ tone: 'success', title: fallback, messages: msgs });
        toast.success(joined);
      }
    } else {
      setOpFeedback({ tone: 'success', title: fallback, messages: [] });
      toast.success(fallback);
    }
    qc.invalidateQueries({ queryKey: ['tuning'] });
  };

  const handleMutationError = (title: string, e: Error) => {
    setOpFeedback({ tone: 'danger', title, messages: [e.message] });
    toast.error(e.message);
  };

  const profileMut = useMutation({
    mutationFn: (ids: number[]) =>
      apiFetch<{ messages: string[] }>('/api/v1/tuning/profile', {
        method: 'POST',
        body: {
          generatorIds: ids,
          seconds: Math.max(10, Math.min(300, Number(seconds) || 30)),
        },
      }),
    onMutate: () => setOpFeedback(null),
    onSuccess: (res, ids) => showProfileMessages(res, ids.length, 'Профилирование запущено'),
    onError: (e: Error) => handleMutationError('Ошибка запуска профилирования', e),
  });

  const applyMut = useMutation({
    mutationFn: (ids: number[]) =>
      apiFetch<{ messages: string[] }>('/api/v1/tuning/apply', {
        method: 'POST',
        body: { generatorIds: ids },
      }),
    onMutate: () => setOpFeedback(null),
    onSuccess: (res) => showMessages(res, 'Рекомендации применены'),
    onError: (e: Error) => handleMutationError('Ошибка применения параметров sysctl', e),
  });

  const rolloutMut = useMutation({
    mutationFn: ({ sourceId, ids }: { sourceId: number; ids: number[] }) =>
      apiFetch<{ messages: string[] }>('/api/v1/tuning/rollout', {
        method: 'POST',
        body: { sourceId, generatorIds: ids },
      }),
    onMutate: () => setOpFeedback(null),
    onSuccess: (res) => showMessages(res, 'Настройки эталона раскатаны'),
    onError: (e: Error) => handleMutationError('Ошибка раскатки эталонных настроек', e),
  });

  const rollbackMut = useMutation({
    mutationFn: (ids: number[]) =>
      apiFetch<{ messages: string[] }>('/api/v1/tuning/rollback', {
        method: 'POST',
        body: { generatorIds: ids },
      }),
    onMutate: () => setOpFeedback(null),
    onSuccess: (res) => showMessages(res, 'Тюнинг откачен'),
    onError: (e: Error) => handleMutationError('Ошибка отката параметров ядра', e),
  });

  const rollbackAllMut = useMutation({
    mutationFn: () => apiFetch<{ messages: string[] }>('/api/v1/tuning/rollback-all', { method: 'POST' }),
    onMutate: () => setOpFeedback(null),
    onSuccess: (res) => showMessages(res, 'Тюнинг откачен на всех хостах'),
    onError: (e: Error) => handleMutationError('Ошибка массового отката тюнинга', e),
  });

  const saveOptMut = useMutation({
    mutationFn: () => {
      const settingsObj: Record<string, string> = {};
      profSettingsRows.forEach((r) => {
        if (r.k.trim() && r.v.trim()) settingsObj[r.k.trim()] = r.v.trim();
      });
      const url = editingOptId ? `/api/v1/tuning/profiles/${editingOptId}` : '/api/v1/tuning/profiles';
      return apiFetch(url, {
        method: 'POST',
        body: {
          name: profName.trim(),
          description: profDesc.trim(),
          settings: settingsObj,
        },
      });
    },
    onSuccess: () => {
      toast.success(editingOptId ? 'Профиль оптимизации обновлён' : 'Профиль оптимизации создан');
      setOptEditorOpen(false);
      qc.invalidateQueries({ queryKey: ['tuning'] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const applyOptMut = useMutation({
    mutationFn: ({ id, ids }: { id: number; ids: number[] }) =>
      apiFetch<{ messages: string[] }>(`/api/v1/tuning/profiles/${id}/apply`, {
        method: 'POST',
        body: { generatorIds: ids },
      }),
    onMutate: () => setOpFeedback(null),
    onSuccess: (res) => showMessages(res, 'Профиль оптимизации применён'),
    onError: (e: Error) => handleMutationError('Ошибка применения профиля оптимизации', e),
  });

  const deleteOptMut = useMutation({
    mutationFn: (id: number) => apiFetch(`/api/v1/tuning/profiles/${id}/delete`, { method: 'POST' }),
    onSuccess: () => {
      toast.success('Профиль удалён');
      qc.invalidateQueries({ queryKey: ['tuning'] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const handleSelectHost = useCallback((id: number) => {
    setActiveHostId(id);
  }, []);

  const toggleOne = useCallback((id: number) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }, []);

  const openOptCreatorFromHost = (hostRow?: TuningRow | null) => {
    setEditingOptId(null);
    const src = hostRow || profiledRows[0];
    const settings: { k: string; v: string }[] = [];
    if (src?.profile?.findings) {
      src.profile.findings.forEach((f) => {
        if (f.key && f.recommended) {
          settings.push({ k: f.key, v: f.recommended });
        }
      });
    }
    if (settings.length === 0) {
      settings.push(
        { k: 'net.ipv4.ip_local_port_range', v: '10240 65535' },
        { k: 'net.ipv4.tcp_tw_reuse', v: '1' },
        { k: 'net.core.somaxconn', v: '65535' }
      );
    }
    setProfName(src ? `Профиль ${src.name}` : 'High-RPS Linux');
    setProfDesc(src ? `Рекомендации по итогам профилирования ${src.host}` : '');
    setProfSettingsRows(settings);
    setNewParamKey('');
    setNewParamVal('');
    setOptEditorOpen(true);
  };

  const openOptEditor = (op: OptProfileDto) => {
    setEditingOptId(op.id);
    setProfName(op.name);
    setProfDesc(op.description || '');
    setProfSettingsRows(Object.entries(op.settings || {}).map(([k, v]) => ({ k, v })));
    setNewParamKey('');
    setNewParamVal('');
    setOptEditorOpen(true);
  };

  if (isLoading && !data) return <Spinner label="Загрузка тюнинга хостов…" />;

  const allSelected = filteredRows.length > 0 && filteredRows.every((r) => selectedIdSet.has(r.id));

  const describeHostIds = (ids: number[]): string[] => {
    const out: string[] = [];
    for (const id of ids) {
      const r = rowById.get(id);
      if (r) out.push(`${r.name} (${r.host})`);
    }
    return out;
  };

  const handleRollbackAll = async () => {
    const tunedHosts = rows.filter((r) => r.tuned).map((r) => `${r.name} (${r.host})`);
    const ok = await confirm({
      title: 'Откатить тюнинг на всех серверах?',
      message: 'Исходные значения sysctl и параметров ядра будут возвращены на всех генераторах с активным тюнингом.',
      items: tunedHosts.length > 0 ? tunedHosts : undefined,
      confirmText: 'Откатить везде',
      variant: 'warning',
    });
    if (ok) rollbackAllMut.mutate();
  };

  const anyKernelMutPending =
    profileMut.isPending ||
    applyMut.isPending ||
    rolloutMut.isPending ||
    rollbackMut.isPending ||
    rollbackAllMut.isPending ||
    applyOptMut.isPending;

  return (
    <div className="space-y-4">
      <PageHeader
        breadcrumbs={
          <div className="inline-flex items-center gap-1.5">
            <Link to="/generators" className="hover:text-slate-900 dark:hover:text-slate-100">
              Генераторы
            </Link>
            <span>/</span>
            <span className="text-slate-800 dark:text-slate-200 font-medium">Тюнинг ОС генераторов</span>
          </div>
        }
        title="Тюнинг ОС генераторов"
        badge={
          <Badge variant={tunedCount > 0 ? 'success' : 'neutral'} dot={tunedCount > 0}>
            Оптимизировано: {tunedCount} / {rows.length}
          </Badge>
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => openOptCreatorFromHost(activeHost || refRow)}>
              <BookmarkPlus className="h-3.5 w-3.5" />
              Новый профиль sysctl
            </Button>
            {tunedCount > 0 && (
              <Button
                variant="outline"
                size="sm"
                loading={rollbackAllMut.isPending}
                onClick={handleRollbackAll}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Откатить на всех
              </Button>
            )}
            <Link to="/generators">
              <Button variant="ghost" size="sm">
                <ArrowLeft className="h-3.5 w-3.5" />
                К генераторам
              </Button>
            </Link>
          </div>
        }
      />

      {/* Компактная строка безопасности sudo / белого списка */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200/90 bg-slate-50/80 px-3.5 py-2 text-xs text-slate-600 dark:border-[#232e44] dark:bg-[#111723] dark:text-slate-300">
        <div className="flex items-center gap-2 min-w-0">
          <ShieldCheck className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
          <span>
            Параметры ядра (<code className="font-mono">sysctl</code>, THP, CPU governor) применяются через{' '}
            <code className="font-mono">sudo</code> строго по белому списку с сохранением исходных значений для атомарного отката.
          </span>
        </div>
        <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums shrink-0">
          Белый список: {allKeys.length} парам.
        </span>
      </div>

      {/* Живой индикатор прогресса и результатов операций ядра / SSH */}
      {(anyKernelMutPending || activeRunningHosts.length > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-indigo-200 bg-indigo-50/85 px-3.5 py-2.5 text-xs text-indigo-950 dark:border-indigo-500/35 dark:bg-indigo-500/12 dark:text-indigo-100">
          <div className="flex items-center gap-2 min-w-0">
            <Loader2 className="h-4 w-4 animate-spin text-indigo-600 dark:text-indigo-400 shrink-0" />
            <span className="font-medium">
              {anyKernelMutPending
                ? 'Выполняется SSH-операция профилирования / настройки параметров ядра…'
                : `Активный замер или тюнинг ОС на хостах (${activeRunningHosts.length}): ${activeRunningHosts
                    .map((h) => h.name)
                    .join(', ')}`}
            </span>
          </div>
          <span className="font-mono text-[11px] text-indigo-700 dark:text-indigo-300">Автообновление 5 с</span>
        </div>
      )}

      {opFeedback && (
        <div
          className={cn(
            'flex items-start justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-xs',
            opFeedback.tone === 'danger'
              ? 'border-rose-200 bg-rose-50 text-rose-900 dark:border-rose-500/35 dark:bg-rose-500/10 dark:text-rose-100'
              : opFeedback.tone === 'warning'
                ? 'border-amber-200 bg-amber-50/90 text-amber-950 dark:border-amber-500/35 dark:bg-amber-500/10 dark:text-amber-100'
                : 'border-emerald-200 bg-emerald-50/90 text-emerald-950 dark:border-emerald-500/35 dark:bg-emerald-500/10 dark:text-emerald-100'
          )}
        >
          <div className="flex items-start gap-2 min-w-0">
            {opFeedback.tone === 'success' ? (
              <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
            ) : (
              <AlertTriangle
                className={cn(
                  'h-4 w-4 shrink-0 mt-0.5',
                  opFeedback.tone === 'danger'
                    ? 'text-rose-600 dark:text-rose-400'
                    : 'text-amber-600 dark:text-amber-400'
                )}
              />
            )}
            <div className="min-w-0 space-y-1">
              <div className="font-semibold">{opFeedback.title}</div>
              {opFeedback.messages.length > 0 && (
                <ul className="space-y-0.5 font-mono text-[11px] opacity-90">
                  {opFeedback.messages.map((m, idx) => (
                    <li key={idx} className="break-words">
                      • {m}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={() => setOpFeedback(null)}
            className="opacity-65 hover:opacity-100 cursor-pointer shrink-0"
            aria-label="Скрыть уведомление"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Верхняя панель переключения представлений и групповых операций */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <SegmentedControl<MainViewTab>
          size="xs"
          value={viewTab}
          onChange={setViewTab}
          options={[
            { value: 'hosts', label: 'Хосты и инспектор', count: rows.length },
            { value: 'profiles', label: 'Профили и эталон', count: data?.optProfiles?.length ?? 0 },
            { value: 'history', label: 'История изменений', count: data?.history?.length ?? 0 },
          ]}
        />

        {viewTab === 'history' ? (
          <div className="flex items-center gap-2">
            {historySearch.trim() && (
              <Button variant="ghost" size="xs" onClick={() => setHistorySearch('')}>
                <X className="h-3 w-3" />
                Сбросить
              </Button>
            )}
            <div className="relative w-64">
              <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <Input
                value={historySearch}
                onChange={(e) => setHistorySearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && historySearch) {
                    e.preventDefault();
                    setHistorySearch('');
                  }
                }}
                placeholder="Поиск по хосту, параметру…"
                className="pl-8 pr-7 h-8 text-xs"
              />
              {historySearch && (
                <button
                  type="button"
                  onClick={() => setHistorySearch('')}
                  title="Очистить поиск (Esc)"
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
              <span>
                Выбрано: <strong className="text-slate-900 dark:text-slate-100">{selectedIds.length}</strong>
              </span>
              {selectedIds.length > 0 && (
                <button
                  type="button"
                  onClick={() => setSelectedIds([])}
                  className="text-[11px] text-indigo-600 hover:underline dark:text-indigo-400 cursor-pointer"
                >
                  Сбросить
                </button>
              )}
            </span>

            <div className="inline-flex items-center gap-1">
              <Input
                type="number"
                min={10}
                max={300}
                value={seconds}
                onChange={(e) => setSeconds(e.target.value)}
                title="Длительность окна профилирования, сек"
                className="w-16 h-8 text-xs font-mono tabular-nums px-2"
              />
              <span className="text-xs text-slate-400">с</span>
            </div>

            <Button
              size="sm"
              disabled={targetIds.length === 0}
              loading={profileMut.isPending}
              onClick={() => {
                if (targetIds.length > 0) profileMut.mutate(targetIds);
              }}
            >
              <Activity className="h-3.5 w-3.5" />
              {selectedIds.length > 0
                ? `Профилировать (${selectedIds.length})`
                : hostSearch.trim()
                  ? `Профилировать (${targetIds.length})`
                  : 'Профилировать все'}
            </Button>

            <Button
              variant="success"
              size="sm"
              disabled={selectedIds.length === 0}
              loading={applyMut.isPending}
              title={
                selectedIds.length === 0
                  ? 'Отметьте генераторы в таблице слева для применения рекомендаций sysctl'
                  : 'Применить рекомендованные параметры ядра на выбранных хостах'
              }
              onClick={async () => {
                const ok = await confirm({
                  title: 'Применить рекомендации sysctl?',
                  message: `Рекомендованные параметры ядра Linux будут применены через sudo на выбранных генераторах (${selectedIds.length}) с сохранением исходных значений для отката.`,
                  items: describeHostIds(selectedIds),
                  confirmText: 'Применить sysctl',
                  variant: 'warning',
                });
                if (ok) applyMut.mutate(selectedIds);
              }}
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              Применить
            </Button>

            <Button
              variant="outline"
              size="sm"
              disabled={selectedIds.length === 0}
              loading={rollbackMut.isPending}
              title={
                selectedIds.length === 0
                  ? 'Отметьте генераторы в таблице слева для отката тюнинга'
                  : 'Восстановить исходные значения sysctl на выбранных хостах'
              }
              onClick={async () => {
                const ok = await confirm({
                  title: 'Откатить тюнинг на выбранных хостах?',
                  message: `Исходные параметры sysctl будут восстановлены на выбранных генераторах (${selectedIds.length}).`,
                  items: describeHostIds(selectedIds),
                  confirmText: 'Откатить тюнинг',
                  variant: 'warning',
                });
                if (ok) rollbackMut.mutate(selectedIds);
              }}
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Откатить
            </Button>

            <div className="relative w-52">
              <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <Input
                value={hostSearch}
                onChange={(e) => setHostSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && hostSearch) {
                    e.preventDefault();
                    setHostSearch('');
                  }
                }}
                placeholder="Поиск хоста…"
                className="pl-8 pr-7 h-8 text-xs"
              />
              {hostSearch && (
                <button
                  type="button"
                  onClick={() => setHostSearch('')}
                  title="Очистить поиск (Esc)"
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* ВКЛАДКА 1: Master-Detail (Таблица хостов + Инспектор sysctl / ulimit) */}
      {viewTab === 'hosts' && (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
          <Card className="xl:col-span-7 overflow-hidden">
            {filteredRows.length === 0 ? (
              <EmptyState
                icon={<Sliders className="h-5 w-5" />}
                title={rows.length === 0 ? 'Нет генераторов для тюнинга' : 'По запросу хосты не найдены'}
                description={
                  rows.length === 0
                    ? 'Подключите генераторы нагрузки по SSH, чтобы профилировать и оптимизировать параметры ОС.'
                    : 'Измените поисковый запрос или сбросьте фильтр хостов.'
                }
                action={
                  rows.length === 0 ? (
                    <Link to="/generators">
                      <Button variant="outline" size="sm">
                        К генераторам
                      </Button>
                    </Link>
                  ) : (
                    <Button variant="outline" size="sm" onClick={() => setHostSearch('')}>
                      Сбросить фильтр
                    </Button>
                  )
                }
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="border-b border-slate-200 bg-slate-50/80 text-[11px] uppercase tracking-wider text-slate-500 dark:border-[#1e283c] dark:bg-[#0e1420] dark:text-slate-400">
                    <tr>
                      <th className="px-3.5 py-2.5 w-9 text-left">
                        <input
                          type="checkbox"
                          checked={allSelected}
                          onChange={() => {
                            if (allSelected) {
                              const visSet = new Set(filteredRows.map((r) => r.id));
                              setSelectedIds((prev) => prev.filter((id) => !visSet.has(id)));
                            } else {
                              const next = new Set(selectedIdSet);
                              filteredRows.forEach((r) => next.add(r.id));
                              setSelectedIds(Array.from(next));
                            }
                          }}
                          className="rounded border-slate-300"
                        />
                      </th>
                      <th className="px-3 py-2.5 text-left font-semibold">Генератор</th>
                      <th className="px-3 py-2.5 text-left font-semibold">Статус</th>
                      <th className="px-3 py-2.5 text-left font-semibold">Замер ОС</th>
                      <th className="px-3 py-2.5 text-left font-semibold">Узкие места</th>
                      <th className="px-3.5 py-2.5 text-left font-semibold">Тюнинг</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                    {filteredRows.map((r) => (
                      <TuningHostRow
                        key={r.id}
                        r={r}
                        isSelected={selectedIdSet.has(r.id)}
                        isInspected={activeHost?.id === r.id}
                        onSelectHost={handleSelectHost}
                        onToggleSelect={toggleOne}
                      />
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          {/* Правая панель: Инспектор параметров ядра, sysctl и ulimit */}
          <Card className="xl:col-span-5">
            {!activeHost ? (
              <EmptyState
                icon={<Sliders className="h-5 w-5" />}
                title="Выберите генератор"
                description="Нажмите на строку хоста слева для просмотра метрик ядра, ulimit и параметров sysctl."
              />
            ) : (
              <React.Fragment>
                <CardHeader className="flex-wrap">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <Link
                        to={`/generators/${activeHost.id}`}
                        className="font-semibold text-sm text-slate-900 hover:text-indigo-600 dark:text-slate-100 dark:hover:text-indigo-400 truncate"
                      >
                        {activeHost.name}
                      </Link>
                      {activeHost.tuned && (
                        <Badge variant="success" dot>
                          Тюнинг активен
                        </Badge>
                      )}
                    </div>
                    <div className="font-mono text-xs text-slate-500 dark:text-slate-400">{activeHost.host}</div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      variant="outline"
                      size="xs"
                      loading={profileMut.isPending}
                      onClick={() => profileMut.mutate([activeHost.id])}
                    >
                      <Activity className="h-3 w-3" />
                      Замер
                    </Button>
                    {activeFindings.some((f) => f.key && f.recommended) && (
                      <Button
                        variant="success"
                        size="xs"
                        loading={applyMut.isPending}
                        onClick={async () => {
                          const ok = await confirm({
                            title: `Применить рекомендации на «${activeHost.name}»?`,
                            message: 'Параметры sysctl будут обновлены с сохранением снимка для отката.',
                            confirmText: 'Применить',
                            variant: 'warning',
                          });
                          if (ok) applyMut.mutate([activeHost.id]);
                        }}
                      >
                        Применить
                      </Button>
                    )}
                    {activeHost.tuned && (
                      <Button
                        variant="outline"
                        size="xs"
                        loading={rollbackMut.isPending}
                        onClick={async () => {
                          const ok = await confirm({
                            title: `Откатить тюнинг на «${activeHost.name}»?`,
                            message: 'Исходные значения sysctl будут восстановлены.',
                            confirmText: 'Откатить',
                            variant: 'warning',
                          });
                          if (ok) rollbackMut.mutate([activeHost.id]);
                        }}
                      >
                        Откат
                      </Button>
                    )}
                    {(activeHost.profile || activeHost.tuning) && (
                      <Button
                        variant="ghost"
                        size="xs"
                        title="Открыть широкий отчёт"
                        onClick={() => setInspectModalRowId(activeHost.id)}
                      >
                        <Maximize2 className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </div>
                </CardHeader>

                <CardBody className="space-y-3 text-xs">
                  {activeHost.profile?.error && (
                    <div className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-rose-800 dark:border-rose-500/35 dark:bg-rose-500/10 dark:text-rose-200">
                      <AlertTriangle className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                      <div className="min-w-0 break-words">
                        <span className="font-semibold">Ошибка замера ОС: </span>
                        <span>{activeHost.profile.error}</span>
                      </div>
                    </div>
                  )}
                  {activeHost.tuning?.error && (
                    <div className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-rose-800 dark:border-rose-500/35 dark:bg-rose-500/10 dark:text-rose-200">
                      <AlertTriangle className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                      <div className="min-w-0 break-words">
                        <span className="font-semibold">Ошибка применения тюнинга: </span>
                        <span>{activeHost.tuning.error}</span>
                      </div>
                    </div>
                  )}
                  {activeHost.profile?.metrics &&
                    (() => {
                      const m = activeHost.profile!.metrics!;
                      return (
                        <div className="space-y-2.5">
                          <div className="grid grid-cols-2 gap-2">
                            <div className="rounded-lg border border-slate-200/90 bg-slate-50/70 px-3 py-2 dark:border-[#232e44] dark:bg-[#0e1420]">
                              <div className="text-[10px] uppercase tracking-wider text-slate-400">CPU / Governor</div>
                              <div className="font-semibold text-slate-900 dark:text-slate-100 tabular-nums mt-0.5">
                                {m.cpus || '?'} ядер · busy {fmtNum(m.cpuBusyPct)}%
                              </div>
                              <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400 truncate">
                                gov: {m.governor || '?'} · sirq {fmtNum(m.cpuSoftirqPct)}%
                              </div>
                            </div>

                            <div className="rounded-lg border border-slate-200/90 bg-slate-50/70 px-3 py-2 dark:border-[#232e44] dark:bg-[#0e1420]">
                              <div className="text-[10px] uppercase tracking-wider text-slate-400">RAM / THP</div>
                              <div className="font-semibold text-slate-900 dark:text-slate-100 tabular-nums mt-0.5">
                                {m.memTotalKb ? `${(m.memTotalKb / 1048576).toFixed(1)} ГБ` : '—'} (своб.{' '}
                                {m.memAvailKb ? `${(m.memAvailKb / 1048576).toFixed(1)}` : '—'})
                              </div>
                              <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                                THP: {m.thp || '?'}
                              </div>
                            </div>

                            <div className="rounded-lg border border-slate-200/90 bg-slate-50/70 px-3 py-2 dark:border-[#232e44] dark:bg-[#0e1420]">
                              <div className="text-[10px] uppercase tracking-wider text-slate-400">
                                Сеть ({m.iface || 'NIC'})
                              </div>
                              <div className="font-semibold text-slate-900 dark:text-slate-100 tabular-nums mt-0.5">
                                ↓{fmtNum(m.rxMbit)} / ↑{fmtNum(m.txMbit)} Мбит/с
                              </div>
                              <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                                drops: {m.nicDrops ?? 0} · softnet: {m.softnetDropped ?? 0}
                              </div>
                            </div>

                            <div className="rounded-lg border border-slate-200/90 bg-slate-50/70 px-3 py-2 dark:border-[#232e44] dark:bg-[#0e1420]">
                              <div className="text-[10px] uppercase tracking-wider text-slate-400">TCP / Conntrack</div>
                              <div className="font-semibold text-slate-900 dark:text-slate-100 tabular-nums mt-0.5">
                                inUse {m.tcpInUse ?? '—'} · TW {m.tcpTimeWait ?? '—'}
                              </div>
                              <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                                retrans {fmtNum(m.tcpRetransPct, 2)}%
                                {m.conntrackMax != null ? ` · ct ${m.conntrackCount ?? 0}/${m.conntrackMax}` : ''}
                              </div>
                            </div>
                          </div>

                          {m.k6 && m.k6.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-slate-200/90 bg-slate-50/70 px-2.5 py-1.5 dark:border-[#232e44] dark:bg-[#0e1420]">
                              <Cpu className="h-3.5 w-3.5 text-indigo-500 shrink-0" />
                              <span className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
                                Процессы k6:
                              </span>
                              {m.k6.map((proc) => (
                                <span
                                  key={proc.pid}
                                  className="rounded bg-white px-2 py-0.5 font-mono text-[11px] text-slate-800 ring-1 ring-inset ring-slate-200 dark:bg-[#151d2c] dark:text-slate-200 dark:ring-[#2a3650] tabular-nums"
                                >
                                  PID {proc.pid}: FD {proc.fds} · ulimit {proc.soft}/{proc.hard}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })()}

                  <SegmentedControl<InspectorTab>
                    size="xs"
                    value={inspectorTab}
                    onChange={setInspectorTab}
                    className="w-full"
                    options={[
                      { value: 'findings', label: 'Рекомендации', count: activeFindings.length },
                      { value: 'changes', label: 'Тюнинг / Откат', count: activeChanges.length },
                      {
                        value: 'sysctl',
                        label: 'Снимок sysctl',
                        count: Object.keys(activeHost.profile?.metrics?.sysctl || {}).length,
                      },
                    ]}
                  />

                  {inspectorTab === 'findings' && (
                    <div className="space-y-2 max-h-80 overflow-y-auto pr-0.5">
                      {activeFindings.length === 0 ? (
                        <div className="py-6 text-center text-slate-400">
                          {activeHost.profile?.status === 'DONE'
                            ? 'Узких мест ядра и сетевого стека не обнаружено.'
                            : 'Запустите профилирование хоста для анализа параметров sysctl и ulimit.'}
                        </div>
                      ) : (
                        activeFindings.map((f, i) => (
                          <div
                            key={i}
                            className="rounded-lg border border-slate-200 p-2.5 space-y-1 dark:border-[#232e44]"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-semibold text-slate-900 dark:text-slate-100">{f.title}</span>
                              <Badge
                                variant={
                                  f.severity === 'CRIT' ? 'danger' : f.severity === 'WARN' ? 'warning' : 'info'
                                }
                              >
                                {f.severity} · {f.area}
                              </Badge>
                            </div>
                            <p className="text-slate-600 dark:text-slate-400 leading-relaxed">{f.detail}</p>
                            {f.key && (
                              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-slate-50 px-2.5 py-1.5 font-mono text-[11px] text-slate-800 dark:bg-[#0b0f18] dark:text-slate-200">
                                <span className="font-semibold" title={keyDesc[f.key] || undefined}>
                                  {f.key}
                                </span>
                                <SysctlDiffPill prev={f.current} next={f.recommended} />
                              </div>
                            )}
                          </div>
                        ))
                      )}
                    </div>
                  )}

                  {inspectorTab === 'changes' && (
                    <div className="max-h-80 overflow-y-auto">
                      {activeChanges.length === 0 ? (
                        <div className="py-6 text-center text-slate-400">
                          Активных или сохранённых изменений sysctl на этом хосте нет.
                        </div>
                      ) : (
                        <div className="rounded-lg border border-slate-200 divide-y divide-slate-100 overflow-hidden dark:border-[#232e44] dark:divide-[#1e283c]">
                          {activeChanges.map((c) => {
                            const rawNext = c.applied != null && c.applied !== '' ? c.applied : c.requested;
                            return (
                              <div
                                key={c.key}
                                className={cn(
                                  'px-2.5 py-1.5 flex flex-wrap items-center justify-between gap-2 font-mono text-[11px]',
                                  c.ok === false
                                    ? 'bg-rose-50/70 text-rose-700 dark:bg-rose-500/10 dark:text-rose-300'
                                    : 'text-slate-700 dark:text-slate-200'
                                )}
                              >
                                <span className="font-semibold" title={keyDesc[c.key] || undefined}>
                                  {c.key}
                                </span>
                                <SysctlDiffPill
                                  prev={c.previous}
                                  next={rawNext}
                                  ok={c.ok !== false}
                                  requested={c.requested}
                                />
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  {inspectorTab === 'sysctl' && (
                    <div className="space-y-2">
                      <div className="relative">
                        <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <Input
                          value={sysctlFilter}
                          onChange={(e) => setSysctlFilter(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape' && sysctlFilter) {
                              e.preventDefault();
                              setSysctlFilter('');
                            }
                          }}
                          placeholder="Фильтр по ключу или значению sysctl…"
                          className="pl-8 pr-7 h-7 text-xs font-mono"
                        />
                        {sysctlFilter && (
                          <button
                            type="button"
                            onClick={() => setSysctlFilter('')}
                            title="Очистить фильтр (Esc)"
                            className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                      {activeSysctlEntries.length === 0 ? (
                        <div className="py-5 text-center space-y-2 text-slate-400">
                          <div>
                            {activeHost.profile?.metrics?.sysctl
                              ? `Ключи по запросу «${sysctlFilter}» не найдены`
                              : 'Снимок sysctl появится после профилирования хоста'}
                          </div>
                          {activeHost.profile?.metrics?.sysctl && sysctlFilter.trim() && (
                            <Button variant="outline" size="xs" onClick={() => setSysctlFilter('')}>
                              Сбросить фильтр
                            </Button>
                          )}
                        </div>
                      ) : (
                        <div className="max-h-72 overflow-y-auto rounded-lg border border-slate-200 divide-y divide-slate-100 dark:border-[#232e44] dark:divide-[#1e283c]">
                          {activeSysctlEntries.map(([k, v]) => (
                            <div
                              key={k}
                              className="cv-row px-2.5 py-1.5 flex items-center justify-between gap-2 font-mono text-[11px]"
                            >
                              <span className="text-slate-600 dark:text-slate-300 truncate">{k}</span>
                              <span className="font-semibold text-slate-900 dark:text-slate-100 tabular-nums shrink-0">
                                {v}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </CardBody>
              </React.Fragment>
            )}
          </Card>
        </div>
      )}

      {/* ВКЛАДКА 2: Эталонная настройка кластера + Сохранённые профили sysctl */}
      {viewTab === 'profiles' && (
        <div className="space-y-4">
          {profiledRows.length > 0 && (
            <Card>
              <CardHeader className="flex-wrap">
                <div className="flex flex-wrap items-center gap-2">
                  <Sparkles className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                  <span className="font-semibold text-sm text-slate-900 dark:text-slate-100">
                    Эталонная настройка кластера
                  </span>
                  <Select
                    value={refHostId}
                    onChange={(e) => setRefHostId(e.target.value)}
                    className="h-7 text-xs w-56"
                  >
                    {profiledRows.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name} ({r.host})
                      </option>
                    ))}
                  </Select>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {refSettingsFindings.length > 0 && (
                    <Button variant="outline" size="xs" onClick={() => openOptCreatorFromHost(refRow)}>
                      <BookmarkPlus className="h-3.5 w-3.5" />
                      Сохранить как профиль
                    </Button>
                  )}
                  <Button
                    size="xs"
                    disabled={!refHostId || targetIds.length === 0}
                    loading={rolloutMut.isPending}
                    onClick={async () => {
                      if (targetIds.length === 0) return;
                      const targetLabel =
                        selectedIds.length > 0
                          ? `выбранных хостах (${selectedIds.length})`
                          : hostSearch.trim()
                            ? `найденных хостах (${targetIds.length})`
                            : `всех хостах кластера (${targetIds.length})`;
                      const ok = await confirm({
                        title: 'Раскатать эталонные настройки sysctl?',
                        message: `Параметры ядра Linux с хоста «${refRow?.name || refHostId}» будут применены на ${targetLabel}.`,
                        items: describeHostIds(targetIds),
                        confirmText: 'Раскатать настройки',
                        variant: 'warning',
                      });
                      if (ok) {
                        rolloutMut.mutate({
                          sourceId: Number(refHostId),
                          ids: targetIds,
                        });
                      }
                    }}
                  >
                    <Share2 className="h-3.5 w-3.5" />
                    {selectedIds.length > 0
                      ? `Раскатать на выбранные (${selectedIds.length})`
                      : hostSearch.trim()
                        ? `Раскатать на найденные (${targetIds.length})`
                        : `Раскатать на все хосты (${targetIds.length})`}
                  </Button>
                </div>
              </CardHeader>
              {refSettingsFindings.length > 0 ? (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="border-b border-slate-200 bg-slate-50/80 text-[11px] uppercase tracking-wider text-slate-500 dark:border-[#1e283c] dark:bg-[#0e1420] dark:text-slate-400">
                      <tr>
                        <th className="text-left px-4 py-2 font-semibold">Параметр ядра</th>
                        <th className="text-left px-3 py-2 font-semibold">Сейчас → Будет</th>
                        <th className="text-left px-4 py-2 font-semibold">Назначение</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                      {refSettingsFindings.map((f, idx) => (
                        <tr key={idx}>
                          <td className="px-4 py-2 font-mono font-semibold text-slate-800 dark:text-slate-100">
                            {f.key}
                          </td>
                          <td className="px-3 py-2 whitespace-nowrap">
                            <SysctlDiffPill prev={f.current} next={f.recommended} />
                          </td>
                          <td className="px-4 py-2 text-slate-600 dark:text-slate-300">{f.title}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <CardBody className="py-3 text-xs text-slate-500 dark:text-slate-400">
                  На выбранном эталонном хосте узких мест sysctl не обнаружено.
                </CardBody>
              )}
            </Card>
          )}

          <Card className="overflow-hidden">
            <CardHeader>
              <span className="font-semibold text-sm text-slate-900 dark:text-slate-100">
                Сохранённые профили sysctl ({data?.optProfiles?.length ?? 0})
              </span>
              <Button variant="outline" size="xs" onClick={() => openOptCreatorFromHost(activeHost || refRow)}>
                <Plus className="h-3.5 w-3.5" />
                Создать профиль
              </Button>
            </CardHeader>
            {(data?.optProfiles?.length ?? 0) === 0 ? (
              <EmptyState
                icon={<BookmarkPlus className="h-5 w-5" />}
                title="Нет сохранённых профилей"
                description="Сохраните набор параметров sysctl, THP и governor для повторной раскатки на новые генераторы."
                action={
                  <Button size="sm" onClick={() => openOptCreatorFromHost(activeHost || refRow)}>
                    <Plus className="h-3.5 w-3.5" />
                    Создать первый профиль
                  </Button>
                }
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="border-b border-slate-200 bg-slate-50/80 text-[11px] uppercase tracking-wider text-slate-500 dark:border-[#1e283c] dark:bg-[#0e1420] dark:text-slate-400">
                    <tr>
                      <th className="px-4 py-2 text-left font-semibold">Профиль</th>
                      <th className="px-3 py-2 text-left font-semibold">Параметры ядра</th>
                      <th className="px-3 py-2 text-left font-semibold">Автор</th>
                      <th className="px-4 py-2 text-right font-semibold">Действия</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                    {data!.optProfiles.map((op) => {
                      const entries = Object.entries(op.settings || {});
                      return (
                        <tr key={op.id} className="hover:bg-slate-50/70 dark:hover:bg-[#151d2c]/70">
                          <td className="px-4 py-2.5">
                            <div className="font-semibold text-slate-900 dark:text-slate-100">{op.name}</div>
                            {op.description && (
                              <div className="text-xs text-slate-500 dark:text-slate-400">{op.description}</div>
                            )}
                          </td>
                          <td className="px-3 py-2.5 text-xs">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge variant="info">{entries.length} парам.</Badge>
                              {entries.slice(0, 3).map(([k, v]) => (
                                <span
                                  key={k}
                                  className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-700 dark:bg-[#1c263a] dark:text-slate-300"
                                >
                                  {k}={v}
                                </span>
                              ))}
                              {entries.length > 3 && (
                                <span className="text-[11px] text-slate-400">+{entries.length - 3}</span>
                              )}
                            </div>
                          </td>
                          <td className="px-3 py-2.5 text-xs text-slate-500 dark:text-slate-400">{op.createdBy}</td>
                          <td className="px-4 py-2.5 text-right whitespace-nowrap space-x-1.5">
                            <Button variant="outline" size="xs" onClick={() => openOptEditor(op)}>
                              <Pencil className="h-3 w-3" />
                              Править
                            </Button>
                            <Button
                              variant="secondary"
                              size="xs"
                              disabled={targetIds.length === 0}
                              loading={applyOptMut.isPending && applyOptMut.variables?.id === op.id}
                              onClick={async () => {
                                if (targetIds.length === 0) return;
                                const targetLabel =
                                  selectedIds.length > 0
                                    ? `выбранные хосты (${selectedIds.length})`
                                    : hostSearch.trim()
                                      ? `найденные хосты (${targetIds.length})`
                                      : `все хосты кластера (${targetIds.length})`;
                                const ok = await confirm({
                                  title: 'Раскатать профиль оптимизации?',
                                  message: `Профиль «${op.name}» (${entries.length} парам. sysctl) будет применён на ${targetLabel}.`,
                                  items: describeHostIds(targetIds),
                                  confirmText: 'Раскатать профиль',
                                  variant: 'warning',
                                });
                                if (ok) {
                                  applyOptMut.mutate({
                                    id: op.id,
                                    ids: targetIds,
                                  });
                                }
                              }}
                            >
                              <Play className="h-3 w-3" />
                              {selectedIds.length > 0
                                ? `Раскатать (${selectedIds.length})`
                                : hostSearch.trim()
                                  ? `Раскатать (${targetIds.length})`
                                  : 'Раскатать на все'}
                            </Button>
                            <Button
                              variant="ghost"
                              size="xs"
                              loading={deleteOptMut.isPending && deleteOptMut.variables === op.id}
                              onClick={async () => {
                                const ok = await confirm({
                                  title: 'Удалить профиль оптимизации',
                                  message: `Удалить сохранённый профиль «${op.name}»?`,
                                  confirmText: 'Удалить',
                                });
                                if (ok) deleteOptMut.mutate(op.id);
                              }}
                            >
                              <Trash2 className="h-3.5 w-3.5 text-rose-500" />
                            </Button>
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
      )}

      {/* ВКЛАДКА 3: История изменений тюнинга */}
      {viewTab === 'history' && (
        <Card className="overflow-hidden">
          {filteredHistory.length === 0 ? (
            <EmptyState
              icon={<RotateCcw className="h-5 w-5" />}
              title={
                (data?.history?.length ?? 0) === 0
                  ? 'История изменений пуста'
                  : 'По фильтру записи истории не найдены'
              }
              description={
                (data?.history?.length ?? 0) === 0
                  ? 'Здесь фиксируются все применения и откаты параметров sysctl с диффом «было → стало».'
                  : 'Измените поисковый запрос по имени хоста или ключу sysctl.'
              }
              action={
                (data?.history?.length ?? 0) > 0 && historySearch.trim() ? (
                  <Button variant="outline" size="sm" onClick={() => setHistorySearch('')}>
                    Сбросить фильтр
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-b border-slate-200 bg-slate-50/80 text-[11px] uppercase tracking-wider text-slate-500 dark:border-[#1e283c] dark:bg-[#0e1420] dark:text-slate-400">
                  <tr>
                    <th className="px-4 py-2.5 text-left font-semibold">Время</th>
                    <th className="px-3 py-2.5 text-left font-semibold">Генератор</th>
                    <th className="px-3 py-2.5 text-left font-semibold">Статус</th>
                    <th className="px-3 py-2.5 text-left font-semibold">Изменённые параметры (было → стало)</th>
                    <th className="px-4 py-2.5 text-left font-semibold">Инициатор / Примечание</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                  {filteredHistory.map((h) => {
                    const chList = normalizeTuningChanges(h.changes);
                    const isExpanded = Boolean(expandedHistoryIds[h.id]);
                    const shownChanges = isExpanded ? chList : chList.slice(0, 6);
                    return (
                      <tr key={h.id} className="cv-row text-xs align-top hover:bg-slate-50/70 dark:hover:bg-[#151d2c]/70">
                        <td className="px-4 py-2.5 text-slate-500 dark:text-slate-400 whitespace-nowrap tabular-nums">
                          {fmtDateTime(h.appliedAt)}
                        </td>
                        <td className="px-3 py-2.5 font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap">
                          {h.generatorName}
                        </td>
                        <td className="px-3 py-2.5">
                          <Badge
                            variant={
                              h.status === 'APPLIED' ? 'success' : h.status === 'FAILED' ? 'danger' : 'neutral'
                            }
                            dot
                          >
                            {h.status}
                          </Badge>
                        </td>
                        <td className="px-3 py-2.5 font-mono text-[11px] text-slate-700 dark:text-slate-300 max-w-2xl">
                          {chList.length > 0 ? (
                            <div className="space-y-1">
                              <div className="flex flex-wrap gap-1.5">
                                {shownChanges.map((c) => {
                                  const rawNext = c.applied != null && c.applied !== '' ? c.applied : c.requested;
                                  return (
                                    <div
                                      key={c.key}
                                      className="inline-flex flex-wrap items-center gap-1.5 rounded-md border border-slate-200/90 bg-slate-50/60 px-2 py-1 dark:border-[#232e44] dark:bg-[#0e1420]"
                                    >
                                      <span className="font-semibold text-slate-800 dark:text-slate-100">
                                        {c.key}:
                                      </span>
                                      <SysctlDiffPill
                                        prev={c.previous}
                                        next={rawNext}
                                        ok={c.ok !== false}
                                        requested={c.requested}
                                      />
                                    </div>
                                  );
                                })}
                              </div>
                              {chList.length > 6 && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setExpandedHistoryIds((prev) => ({ ...prev, [h.id]: !isExpanded }))
                                  }
                                  className="font-sans text-[11px] font-medium text-indigo-600 hover:underline dark:text-indigo-400 cursor-pointer"
                                >
                                  {isExpanded ? 'Свернуть список' : `Показать ещё +${chList.length - 6} парам.`}
                                </button>
                              )}
                            </div>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="px-4 py-2.5 text-slate-600 dark:text-slate-400">
                          <div>{h.appliedBy}</div>
                          {h.error && <div className="text-rose-600 dark:text-rose-400 mt-0.5">{h.error}</div>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {/* Полный модальный отчёт профилирования хоста */}
      {inspectModalRow && (
        <Modal
          open={true}
          onClose={() => {
            setInspectModalRowId(null);
            setModalSysctlFilter('');
          }}
          title={`Профиль ОС генератора — ${inspectModalRow.name} (${inspectModalRow.host})`}
          maxWidth="max-w-4xl"
        >
          <div className="space-y-4 text-xs">
            {inspectModalRow.profile?.error && (
              <div className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-rose-800 dark:border-rose-500/35 dark:bg-rose-500/10 dark:text-rose-200">
                <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                <div>
                  <span className="font-semibold">Ошибка замера ОС: </span>
                  <span>{inspectModalRow.profile.error}</span>
                </div>
              </div>
            )}
            {inspectModalRow.tuning?.error && (
              <div className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-rose-800 dark:border-rose-500/35 dark:bg-rose-500/10 dark:text-rose-200">
                <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                <div>
                  <span className="font-semibold">Ошибка применения тюнинга: </span>
                  <span>{inspectModalRow.tuning.error}</span>
                </div>
              </div>
            )}
            {inspectModalRow.profile?.metrics &&
              (() => {
                const m = inspectModalRow.profile!.metrics!;
                return (
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5">
                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 space-y-0.5 dark:border-[#232e44] dark:bg-[#0e1420]">
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">CPU и ядро</div>
                      <div className="font-bold text-sm text-slate-900 dark:text-slate-100 tabular-nums">
                        {m.cpus || '?'} ядер · busy {fmtNum(m.cpuBusyPct)}%
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                        usr {fmtNum(m.cpuUserPct)}% · sys {fmtNum(m.cpuSystemPct)}% · sirq {fmtNum(m.cpuSoftirqPct)}%
                      </div>
                      <div className="text-[10px] font-mono text-slate-400 truncate">
                        {m.kernel || ''} · gov: {m.governor || '?'}
                      </div>
                    </div>

                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 space-y-0.5 dark:border-[#232e44] dark:bg-[#0e1420]">
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">Память и THP</div>
                      <div className="font-bold text-sm text-slate-900 dark:text-slate-100 tabular-nums">
                        {m.memTotalKb ? `${(m.memTotalKb / 1048576).toFixed(1)} ГБ` : '—'}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                        свободно: {m.memAvailKb ? `${(m.memAvailKb / 1048576).toFixed(1)} ГБ` : '—'}
                      </div>
                      <div className="text-[10px] font-mono text-slate-400">THP: {m.thp || '?'}</div>
                    </div>

                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 space-y-0.5 dark:border-[#232e44] dark:bg-[#0e1420]">
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">Сеть ({m.iface || 'NIC'})</div>
                      <div className="font-bold text-sm text-slate-900 dark:text-slate-100 tabular-nums">
                        ↓ {fmtNum(m.rxMbit)} / ↑ {fmtNum(m.txMbit)} Мбит/с
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                        линк: {m.speedMbit ? `${m.speedMbit} Мбит/с` : '—'} · drops: {m.nicDrops ?? 0}
                      </div>
                      <div className="text-[10px] font-mono text-slate-400 tabular-nums">
                        softnet drop: {m.softnetDropped ?? 0}
                      </div>
                    </div>

                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 space-y-0.5 dark:border-[#232e44] dark:bg-[#0e1420]">
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">Стек TCP и сокеты</div>
                      <div className="font-bold text-sm text-slate-900 dark:text-slate-100 tabular-nums">
                        inUse: {m.tcpInUse ?? '—'} · TW: {m.tcpTimeWait ?? '—'}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                        retrans: {fmtNum(m.tcpRetransPct, 2)}% · out: {fmtNum(m.tcpOutSegsPerSec, 0)}/с
                      </div>
                      {m.conntrackMax != null && (
                        <div className="text-[10px] font-mono text-slate-400 tabular-nums">
                          conntrack: {m.conntrackCount ?? 0} / {m.conntrackMax}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })()}

            {inspectModalRow.profile?.metrics?.k6 && inspectModalRow.profile.metrics.k6.length > 0 && (
              <div className="rounded-xl border border-slate-200 p-3 space-y-1.5 dark:border-[#232e44]">
                <div className="font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                  <Cpu className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                  Процессы k6 в окне измерения
                </div>
                <div className="flex flex-wrap gap-2">
                  {inspectModalRow.profile.metrics.k6.map((proc) => (
                    <span
                      key={proc.pid}
                      className="rounded-lg bg-slate-100 px-2.5 py-1 font-mono text-[11px] text-slate-700 dark:bg-[#1c263a] dark:text-slate-200 tabular-nums"
                    >
                      PID {proc.pid}: открыто FD <b>{proc.fds}</b> (ulimit {proc.soft} / {proc.hard})
                    </span>
                  ))}
                </div>
              </div>
            )}

            {Array.isArray(inspectModalRow.profile?.findings) && inspectModalRow.profile!.findings!.length > 0 && (
              <div className="space-y-2">
                <div className="font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  Рекомендации и узкие места
                </div>
                {inspectModalRow.profile!.findings!.map((f, i) => (
                  <div key={i} className="rounded-xl border border-slate-200 p-3 space-y-1 dark:border-[#232e44]">
                    <div className="flex items-center justify-between gap-2">
                      <div className="font-semibold text-slate-900 dark:text-slate-100">{f.title}</div>
                      <Badge
                        variant={
                          f.severity === 'CRIT' ? 'danger' : f.severity === 'WARN' ? 'warning' : 'info'
                        }
                      >
                        {f.severity} · {f.area}
                      </Badge>
                    </div>
                    <p className="text-slate-600 dark:text-slate-300">{f.detail}</p>
                    {f.key && (
                      <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] bg-slate-50 rounded-md px-2.5 py-1.5 text-slate-800 dark:bg-[#0b0f18] dark:text-slate-200">
                        <span className="font-semibold">{f.key}</span>
                        <SysctlDiffPill prev={f.current} next={f.recommended} />
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {modalSysctlData.totalCount > 0 && (
              <details className="rounded-xl border border-slate-200 overflow-hidden dark:border-[#232e44]">
                <summary className="px-3 py-2 bg-slate-50 font-semibold text-slate-700 cursor-pointer dark:bg-[#0e1420] dark:text-slate-200">
                  Текущие значения sysctl на хосте ({modalSysctlData.totalCount})
                </summary>
                <div className="p-2 border-b border-slate-100 dark:border-[#1e283c] bg-white dark:bg-[#111723]">
                  <div className="relative">
                    <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <Input
                      value={modalSysctlFilter}
                      onChange={(e) => setModalSysctlFilter(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape' && modalSysctlFilter) {
                          e.preventDefault();
                          e.stopPropagation();
                          setModalSysctlFilter('');
                        }
                      }}
                      placeholder="Фильтр по ключу или значению sysctl…"
                      className="pl-8 pr-7 h-7 text-xs font-mono"
                    />
                    {modalSysctlFilter && (
                      <button
                        type="button"
                        onClick={() => setModalSysctlFilter('')}
                        title="Очистить фильтр (Esc)"
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>
                {modalSysctlData.entries.length === 0 ? (
                  <div className="py-4 text-center space-y-2 text-slate-400">
                    <div>Ключи по запросу «{modalSysctlFilter}» не найдены</div>
                    <Button variant="outline" size="xs" onClick={() => setModalSysctlFilter('')}>
                      Сбросить фильтр
                    </Button>
                  </div>
                ) : (
                  <div className="max-h-56 overflow-y-auto divide-y divide-slate-100 dark:divide-[#1e283c]">
                    {modalSysctlData.entries.map(([k, v]) => (
                      <div
                        key={k}
                        className="cv-row px-3 py-1.5 flex items-center justify-between font-mono text-[11px]"
                      >
                        <span className="text-slate-700 dark:text-slate-300">{k}</span>
                        <span className="text-slate-900 dark:text-slate-100 font-semibold tabular-nums">{v}</span>
                      </div>
                    ))}
                  </div>
                )}
              </details>
            )}

            {inspectModalRow.tuning?.changes &&
              (() => {
                const inspectChanges = normalizeTuningChanges(inspectModalRow.tuning.changes);
                return (
                  <div>
                    <div className="font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400 mb-1.5">
                      Применённый тюнинг (с исходными значениями для отката)
                    </div>
                    {inspectChanges.length > 0 ? (
                      <div className="rounded-xl border border-slate-200 divide-y divide-slate-100 overflow-hidden dark:border-[#232e44] dark:divide-[#1e283c]">
                        {inspectChanges.map((c) => {
                          const rawNext = c.applied != null && c.applied !== '' ? c.applied : c.requested;
                          return (
                            <div
                              key={c.key}
                              className={cn(
                                'px-3 py-1.5 flex flex-wrap items-center justify-between gap-2 font-mono text-[11px]',
                                c.ok === false
                                  ? 'bg-rose-50/70 text-rose-700 dark:bg-rose-500/10 dark:text-rose-300'
                                  : 'text-slate-700 dark:text-slate-200'
                              )}
                            >
                              <b>{c.key}</b>
                              <SysctlDiffPill
                                prev={c.previous}
                                next={rawNext}
                                ok={c.ok !== false}
                                requested={c.requested}
                              />
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <pre className="rounded-xl bg-[#0b0f18] text-slate-100 p-3 font-mono text-xs overflow-x-auto">
                        {JSON.stringify(inspectModalRow.tuning.changes, null, 2)}
                      </pre>
                    )}
                  </div>
                );
              })()}
          </div>
        </Modal>
      )}

      {/* Конструктор / редактор профиля оптимизации ОС */}
      {optEditorOpen && (
        <Modal
          open={true}
          onClose={() => setOptEditorOpen(false)}
          title={
            editingOptId
              ? `Редактирование профиля оптимизации #${editingOptId}`
              : 'Новый профиль оптимизации ОС'
          }
          maxWidth="max-w-3xl"
          footer={
            <>
              <Button variant="outline" size="sm" onClick={() => setOptEditorOpen(false)}>
                Отмена
              </Button>
              <Button
                type="submit"
                form="opt-profile-editor-form"
                size="sm"
                disabled={!profName.trim() || profSettingsRows.length === 0}
                loading={saveOptMut.isPending}
              >
                {editingOptId ? 'Сохранить изменения' : 'Создать профиль'}
              </Button>
            </>
          }
        >
          <form
            id="opt-profile-editor-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!profName.trim() || profSettingsRows.length === 0 || saveOptMut.isPending) return;
              saveOptMut.mutate();
            }}
            className="space-y-3.5 text-xs"
          >
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Название профиля *</label>
                <Input
                  value={profName}
                  onChange={(e) => setProfName(e.target.value)}
                  placeholder="High-RPS 10Gbps Linux"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Описание</label>
                <Input
                  value={profDesc}
                  onChange={(e) => setProfDesc(e.target.value)}
                  placeholder="Оптимальные буферы TCP и порты для генераторов"
                />
              </div>
            </div>

            {!editingOptId && profiledRows.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 dark:border-[#232e44] dark:bg-[#0e1420]">
                <span className="text-slate-600 dark:text-slate-300">Заполнить из рекомендаций хоста:</span>
                <Select
                  value=""
                  onChange={(e) => {
                    const hr = rowById.get(Number(e.target.value));
                    if (!hr) return;
                    const recs = (hr.profile?.findings || [])
                      .filter((f) => f.key && f.recommended)
                      .map((f) => ({ k: f.key!, v: f.recommended! }));
                    if (recs.length > 0) {
                      setProfSettingsRows(recs);
                      toast.info(`Загружено рекомендаций: ${recs.length}`);
                    } else {
                      toast.info('На этом хосте нет рекомендаций sysctl');
                    }
                  }}
                  className="h-7 text-xs w-56"
                >
                  <option value="">— выбрать хост —</option>
                  {profiledRows.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name} ({r.host})
                    </option>
                  ))}
                </Select>
              </div>
            )}

            <div className="space-y-2 max-h-72 overflow-y-auto rounded-xl border border-slate-200 p-2.5 bg-slate-50/50 dark:border-[#232e44] dark:bg-[#0e1420]">
              {profSettingsRows.map((row, idx) => (
                <div
                  key={row.k}
                  className="flex flex-wrap items-center gap-2 rounded-lg bg-white border border-slate-200 px-2.5 py-1.5 dark:bg-[#131a28] dark:border-[#243047]"
                >
                  <div className="min-w-[210px] flex-1">
                    <div className="font-mono font-semibold text-slate-800 dark:text-slate-100">{row.k}</div>
                    {keyDesc[row.k] && <div className="text-[10px] text-slate-400">{keyDesc[row.k]}</div>}
                  </div>

                  {row.k === 'sys.thp' ? (
                    <Select
                      value={row.v}
                      onChange={(e) =>
                        setProfSettingsRows((prev) =>
                          prev.map((it, i) => (i === idx ? { ...it, v: e.target.value } : it))
                        )
                      }
                      className="h-7 w-40 font-mono text-xs"
                    >
                      <option value="never">never</option>
                      <option value="madvise">madvise</option>
                      <option value="always">always</option>
                    </Select>
                  ) : row.k === 'sys.cpu_governor' ? (
                    <Select
                      value={row.v}
                      onChange={(e) =>
                        setProfSettingsRows((prev) =>
                          prev.map((it, i) => (i === idx ? { ...it, v: e.target.value } : it))
                        )
                      }
                      className="h-7 w-40 font-mono text-xs"
                    >
                      <option value="performance">performance</option>
                      <option value="schedutil">schedutil</option>
                      <option value="ondemand">ondemand</option>
                      <option value="powersave">powersave</option>
                    </Select>
                  ) : (
                    <Input
                      value={row.v}
                      onChange={(e) =>
                        setProfSettingsRows((prev) =>
                          prev.map((it, i) => (i === idx ? { ...it, v: e.target.value } : it))
                        )
                      }
                      placeholder="Значение (например 65535)"
                      className="h-7 w-48 font-mono text-xs"
                    />
                  )}

                  <button
                    type="button"
                    onClick={() => setProfSettingsRows((prev) => prev.filter((_, i) => i !== idx))}
                    className="text-slate-400 hover:text-rose-600 cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>

            {freeOptKeys.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Select
                  value={newParamKey}
                  onChange={(e) => {
                    const k = e.target.value;
                    setNewParamKey(k);
                    if (k === 'sys.thp') setNewParamVal('never');
                    else if (k === 'sys.cpu_governor') setNewParamVal('performance');
                    else if (k === 'net.ipv4.ip_local_port_range') setNewParamVal('10240 65535');
                    else if (k === 'net.ipv4.tcp_tw_reuse') setNewParamVal('1');
                    else setNewParamVal('');
                  }}
                  className="h-8 flex-1 text-xs font-mono"
                >
                  <option value="">+ Добавить параметр ядра из белого списка…</option>
                  {freeOptKeys.map((k) => (
                    <option key={k} value={k}>
                      {k} {keyDesc[k] ? `— ${keyDesc[k]}` : ''}
                    </option>
                  ))}
                </Select>
                {newParamKey && (
                  <>
                    <Input
                      value={newParamVal}
                      onChange={(e) => setNewParamVal(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          if (!newParamKey || !newParamVal.trim()) return;
                          setProfSettingsRows((prev) => [...prev, { k: newParamKey, v: newParamVal.trim() }]);
                          setNewParamKey('');
                          setNewParamVal('');
                        }
                      }}
                      placeholder="Значение"
                      className="h-8 w-40 font-mono text-xs"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        if (!newParamKey || !newParamVal.trim()) return;
                        setProfSettingsRows((prev) => [...prev, { k: newParamKey, v: newParamVal.trim() }]);
                        setNewParamKey('');
                        setNewParamVal('');
                      }}
                    >
                      <Plus className="h-3.5 w-3.5" />
                      Добавить
                    </Button>
                  </>
                )}
              </div>
            )}
          </form>
        </Modal>
      )}
    </div>
  );
}
