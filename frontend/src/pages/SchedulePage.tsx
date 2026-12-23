import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, apiUpload } from '@/lib/api';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  Input,
  KpiTile,
  Modal,
  PageHeader,
  SegmentedControl,
  Select,
  Spinner,
  StatusDot,
  Switch,
  Textarea,
} from '@/components/ui/primitives';
import { PromqlEditor } from '@/components/ui/PromqlEditor';
import { promSourceName, usePromSources } from '@/components/ui/PromSourceSelect';
import { BatchScheduleModal } from '@/components/schedule/BatchScheduleModal';
import { ScheduleTimeline } from '@/components/schedule/ScheduleTimeline';
import { HostKeyConfirmModal } from '@/components/shared/HostKeyConfirmModal';
import { useConfirm } from '@/components/ui/ConfirmContext';
import { useAuth } from '@/context/AuthContext';
import { cn, fmtDateTime, fmtShortDate, groupProfilesByFolder } from '@/lib/utils';
import type { HostKeyPromptState, ScriptScheduleDto, ScriptScheduleProfileDto } from '@/types/domain';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CalendarClock,
  ChevronDown,
  ChevronsDown,
  ChevronsUp,
  Download,
  FastForward,
  FileUp,
  GripVertical,
  Layers,
  Pause,
  Pencil,
  Pin,
  Play,
  Plus,
  RotateCcw,
  Search,
  Server,
  ShieldAlert,
  Terminal,
  Trash2,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import { toast } from 'sonner';

type MainViewTab = 'queue' | 'timeline' | 'history' | 'guards';
type HistoryStatusFilter = 'all' | 'started' | 'failed';

function fmtCountdown(runAt?: string | null): string {
  if (!runAt) return 'скоро';
  const diffSec = Math.floor((new Date(runAt).getTime() - Date.now()) / 1000);
  if (Number.isNaN(diffSec) || diffSec <= 5) return 'сейчас';
  if (diffSec < 60) return `через ${diffSec} с`;
  const m = Math.floor(diffSec / 60);
  if (m < 60) return `через ${m} мин`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm > 0 ? `через ${h} ч ${rm} мин` : `через ${h} ч`;
}

function fmtTimeOnly(val?: string | number | null): string {
  if (!val) return '—';
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

function downloadJsonFile(filename: string, payload: unknown) {
  const json = JSON.stringify(payload, null, 2);
  const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function todayStamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function SchedulePage() {
  const { isAdmin, canEdit } = useAuth();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const qc = useQueryClient();

  const [viewTab, setViewTab] = useState<MainViewTab>('queue');
  const [historyFilter, setHistoryFilter] = useState<HistoryStatusFilter>('all');
  const [showInlineTimeline, setShowInlineTimeline] = useState(false);
  const [search, setSearch] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [highlightId, setHighlightId] = useState<number | null>(null);
  const [dragScheduleId, setDragScheduleId] = useState<number | null>(null);
  const [dragOverId, setDragOverId] = useState<number | null>(null);

  // Меню Импорт / Экспорт
  const [ioMenuOpen, setIoMenuOpen] = useState(false);
  const ioMenuRef = useRef<HTMLDivElement>(null);

  // Одиночное планирование
  const [quickOpen, setQuickOpen] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchDefaultScriptId, setBatchDefaultScriptId] = useState<number | null>(null);
  const [qmScriptId, setQmScriptId] = useState('');
  const [qmProfileId, setQmProfileId] = useState('');
  const [qmCount, setQmCount] = useState(1);
  const [qmPos, setQmPos] = useState<'auto' | 'front' | 'back'>('auto');

  // Импорт расписания (JSON)
  const [impOpen, setImpOpen] = useState(false);
  const [impJson, setImpJson] = useState('');
  const [impGapMin, setImpGapMin] = useState(5);

  // Импорт профилей нагрузки (JSON)
  const [impProfOpen, setImpProfOpen] = useState(false);
  const [impProfJson, setImpProfJson] = useState('');
  const [impProfSeq, setImpProfSeq] = useState(false);
  const [impProfRepeat, setImpProfRepeat] = useState('');
  const [impProfGap, setImpProfGap] = useState(5);

  // Импорт защит Guards (JSON)
  const [impGuardsOpen, setImpGuardsOpen] = useState(false);
  const [impGuardsJson, setImpGuardsJson] = useState('');
  const [importingGuards, setImportingGuards] = useState(false);

  // Модалка правила Guard
  const [guardModal, setGuardModal] = useState<any | null>(null);
  const guardModalRef = useRef<any | null>(null);
  guardModalRef.current = guardModal;
  const { sources: promSources } = usePromSources();
  const [promTestRes, setPromTestRes] = useState<any | null>(null);
  const [sshTestRes, setSshTestRes] = useState<any | null>(null);
  const [testingGuard, setTestingGuard] = useState(false);
  const [hostKeyPrompt, setHostKeyPrompt] = useState<HostKeyPromptState | null>(null);

  useEffect(() => {
    if (!ioMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (ioMenuRef.current && !ioMenuRef.current.contains(e.target as Node)) {
        setIoMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIoMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [ioMenuOpen]);

  const { data, isLoading } = useQuery({
    queryKey: ['schedule'],
    queryFn: () => apiFetch('/api/v1/schedule'),
    refetchInterval: (query) => {
      const d = query.state.data as any;
      const hasActive =
        (d?.activeRuns?.length || 0) > 0 ||
        (d?.items || []).some((i: any) => i.pending || i.status === 'STARTING');
      return hasActive ? 5000 : 20_000;
    },
    refetchIntervalInBackground: false,
    placeholderData: keepPreviousData,
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['schedule'] });
    qc.invalidateQueries({ queryKey: ['schedule-timeline'] });
    qc.invalidateQueries({ queryKey: ['schedule-timeline-range'] });
    qc.invalidateQueries({ queryKey: ['schedule-catalog-for-batch'] });
    qc.invalidateQueries({ queryKey: ['dashboard'] });
  };

  const actionMut = useMutation({
    mutationFn: ({ url, body }: { url: string; body?: any }) => apiFetch(url, { method: 'POST', body }),
    onSuccess: (res: any) => {
      if (res?.message) toast.success(res.message);
      if (res?.startedRunId) {
        qc.invalidateQueries({ queryKey: ['runs'] });
        qc.invalidateQueries({ queryKey: ['scripts'] });
        qc.invalidateQueries({ queryKey: ['script'] });
        qc.invalidateQueries({ queryKey: ['generators'] });
        toast.success(`Запущен прогон #${res.startedRunId}`, {
          action: { label: 'Открыть', onClick: () => navigate(`/runs/${res.startedRunId}`) },
        });
      }
    },
    onError: (err: any) => {
      toast.error(err.message);
    },
    onSettled: () => {
      refresh();
    },
  });

  const isActionPending = (url: string) => actionMut.isPending && actionMut.variables?.url === url;

  useEffect(() => {
    if (!Array.isArray(data?.items)) return;
    const validIds = new Set<number>(data.items.map((it: any) => it.id));
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<number>();
      for (const sid of prev) {
        if (validIds.has(sid)) next.add(sid);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [data?.items]);

  const items: any[] = data?.items || [];
  const activeRuns: any[] = data?.activeRuns || [];
  const guards: any[] = data?.guards || [];
  const scripts: ScriptScheduleDto[] = data?.scripts || [];
  const sshCredentials: any[] = data?.sshCredentials || [];
  const generators: any[] = data?.generators || [];

  const pendingSorted = useMemo(
    () =>
      items
        .filter((i) => i.pending)
        .slice()
        .sort((a, b) => new Date(a.runAt).getTime() - new Date(b.runAt).getTime()),
    [items]
  );

  const queueOrderById = useMemo(() => {
    const map = new Map<number, number>();
    pendingSorted.forEach((it, idx) => map.set(it.id, idx + 1));
    return map;
  }, [pendingSorted]);

  // Вычисляем серийные повторы подряд идущих одинаковых (scriptId + profileId) записей в очереди
  const repeatSeriesById = useMemo(() => {
    const map = new Map<number, { idx: number; total: number }>();
    let i = 0;
    while (i < pendingSorted.length) {
      const cur = pendingSorted[i];
      const key = `${cur.scriptId}:${cur.profileId ?? 'base'}`;
      let j = i + 1;
      while (
        j < pendingSorted.length &&
        `${pendingSorted[j].scriptId}:${pendingSorted[j].profileId ?? 'base'}` === key
      ) {
        j++;
      }
      const len = j - i;
      if (len > 1) {
        for (let k = 0; k < len; k++) {
          map.set(pendingSorted[i + k].id, { idx: k + 1, total: len });
        }
      }
      i = j;
    }
    return map;
  }, [pendingSorted]);

  const upcomingItems = useMemo(
    () =>
      items
        .filter((i) => i.pending || i.status === 'STARTING')
        .slice()
        .sort((a, b) => {
          if (a.status === 'STARTING' && b.status !== 'STARTING') return -1;
          if (b.status === 'STARTING' && a.status !== 'STARTING') return 1;
          return new Date(a.runAt).getTime() - new Date(b.runAt).getTime();
        }),
    [items]
  );

  const historyItems = useMemo(
    () => items.filter((i) => !i.pending && i.status !== 'STARTING'),
    [items]
  );
  const startedHistoryItems = useMemo(
    () => historyItems.filter((i) => i.status === 'STARTED'),
    [historyItems]
  );
  const otherHistoryItems = useMemo(
    () => historyItems.filter((i) => i.status === 'FAILED' || i.status === 'CANCELLED'),
    [historyItems]
  );
  const historyCount = historyItems.length;

  const enabledGuardsCount = useMemo(() => guards.filter((g) => g.enabled).length, [guards]);
  const warnGuardsCount = useMemo(
    () => guards.filter((g) => g.enabled && g.lastStatus && g.lastStatus !== 'OK').length,
    [guards]
  );

  const totalQueueMin = useMemo(() => {
    if (pendingSorted.length === 0) return 0;
    const sumMin = pendingSorted.reduce(
      (acc, it) => acc + Math.max(1, Math.round((it.durationSec || 300) / 60)),
      0
    );
    return sumMin + Math.max(0, pendingSorted.length - 1) * 5;
  }, [pendingSorted]);

  const queueFinishAt = useMemo(() => {
    if (pendingSorted.length === 0) return null;
    let maxMs = 0;
    for (const it of pendingSorted) {
      const durMin = Math.max(1, Math.round((it.durationSec || 300) / 60));
      const fin = new Date(it.runAt).getTime() + durMin * 60_000;
      if (fin > maxMs) maxMs = fin;
    }
    return maxMs > 0 ? new Date(maxMs).toISOString() : null;
  }, [pendingSorted]);

  const freeGenCount = generators.filter((g) => g.availableForRuns).length;
  const onlineGenCount = generators.filter((g) => g.status === 'ONLINE').length;

  const visibleTableItems = useMemo(() => {
    const base =
      viewTab === 'history'
        ? historyFilter === 'started'
          ? startedHistoryItems
          : historyFilter === 'failed'
            ? otherHistoryItems
            : historyItems
        : upcomingItems;

    const q = search.trim().toLowerCase();
    if (!q) return base;
    return base.filter((it) => {
      const hay = `${it.id} ${it.scriptName} ${it.profileName || ''} ${(it.generatorNames || []).join(' ')} ${
        it.createdBy || ''
      }`.toLowerCase();
      return hay.includes(q);
    });
  }, [viewTab, historyFilter, startedHistoryItems, otherHistoryItems, historyItems, upcomingItems, search]);

  const visibleGuards = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q || viewTab !== 'guards') return guards;
    return guards.filter((g: any) =>
      `${g.name} ${g.promql || ''} ${g.hostSummary || ''}`.toLowerCase().includes(q)
    );
  }, [guards, search, viewTab]);

  const selectedPendingCount = useMemo(
    () => items.filter((i) => i.pending && selectedIds.has(i.id)).length,
    [items, selectedIds]
  );

  const itemsRef = useRef<any[]>(items);
  itemsRef.current = items;

  const handleJumpToRow = useCallback((scheduleId: number) => {
    const target = itemsRef.current.find((i) => i.id === scheduleId);
    if (target && !target.pending && target.status !== 'STARTING') {
      setViewTab('history');
      setHistoryFilter('all');
    } else {
      setViewTab('queue');
    }
    setSearch('');
    setHighlightId(scheduleId);
    setTimeout(() => {
      const el = document.getElementById(`sch-row-${scheduleId}`);
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 60);
  }, []);

  const prevTimelineSnapRef = useRef<{ sig: string; val: any } | null>(null);
  const stableTimeline = useMemo(() => {
    const tl = data?.timeline;
    if (!tl) return null;
    const minuteBucket = Math.floor((tl.nowMs || 0) / 60_000);
    const genSig = (tl.generators || []).map((g: any) => `${g.id}:${g.online ? 1 : 0}:${g.slots}`).join(',');
    const barSig = (tl.bars || [])
      .map(
        (b: any) =>
          `${b.kind}:${b.runId ?? ''}:${b.scheduleId ?? ''}:${b.generatorId ?? ''}:${b.from}:${b.to}:${b.status ?? ''}`
      )
      .join(';');
    const sig = `${minuteBucket}|${genSig}|${barSig}`;
    if (prevTimelineSnapRef.current && prevTimelineSnapRef.current.sig === sig) {
      return prevTimelineSnapRef.current.val;
    }
    prevTimelineSnapRef.current = { sig, val: tl };
    return tl;
  }, [data?.timeline]);

  const runGuardPromqlTest = useCallback(async () => {
    const gm = guardModalRef.current;
    if (!gm || !gm.promql?.trim()) return;
    setPromTestRes(null);
    setTestingGuard(true);
    try {
      const thrVal = Number.isFinite(Number(gm.threshold)) ? Number(gm.threshold) : 0;
      const r = await apiFetch('/api/v1/schedule/guards/test-promql', {
        method: 'POST',
        allowOkFalse: true,
        body: {
          promql: gm.promql,
          cmp: gm.cmp,
          threshold: thrVal,
          unit: gm.unit || '',
          sourceId: gm.promSourceId ? Number(gm.promSourceId) : null,
        },
      });
      setPromTestRes(r);
    } catch (err: any) {
      if (err?.data && typeof err.data === 'object') {
        setPromTestRes(err.data);
      }
      toast.error(err?.message || 'Ошибка проверки PromQL');
    } finally {
      setTestingGuard(false);
    }
  }, []);

  const runGuardSshTest = useCallback(async () => {
    const gm = guardModalRef.current;
    if (!gm) return;
    setSshTestRes(null);
    setTestingGuard(true);
    const tryOpenHostKeyPrompt = (payload: any): boolean => {
      const hk = payload?.hostKey || payload?.hostKeys?.[0];
      if (hk && hk.host && hk.fingerprint) {
        setHostKeyPrompt({
          ...hk,
          host: String(hk.host),
          port: Number(hk.port || gm.sshPort || 22),
          keyType: hk.keyType ?? null,
          fingerprint: String(hk.fingerprint),
          mismatch: Boolean(hk.mismatch),
          expectedFingerprint: hk.expectedFingerprint ?? null,
        });
        return true;
      }
      return false;
    };
    try {
      const r = await apiFetch('/api/v1/schedule/guards/test-ssh', {
        method: 'POST',
        allowOkFalse: true,
        body: {
          sshHost: gm.sshHost,
          sshPort: Number(gm.sshPort || 22),
          sshCredentialId: gm.sshCredentialId ? Number(gm.sshCredentialId) : null,
          useSudo: !!gm.useSudo,
          script: gm.script,
          timeoutSec: Number(gm.timeoutSec || 60),
        },
      });
      setSshTestRes(r);
      if (r && r.ok === false) {
        tryOpenHostKeyPrompt(r);
      }
    } catch (err: any) {
      const errData = err?.data && typeof err.data === 'object' ? err.data : null;
      if (errData) {
        setSshTestRes(errData);
        if (tryOpenHostKeyPrompt(errData)) {
          return;
        }
      }
      toast.error(err?.message || 'Ошибка проверки SSH');
    } finally {
      setTestingGuard(false);
    }
  }, []);

  const handleDropReorder = (targetId: number) => {
    if (!dragScheduleId || dragScheduleId === targetId) {
      setDragScheduleId(null);
      setDragOverId(null);
      return;
    }
    const ids = pendingSorted.map((p) => p.id);
    const fromIdx = ids.indexOf(dragScheduleId);
    const toIdx = ids.indexOf(targetId);
    setDragScheduleId(null);
    setDragOverId(null);
    if (fromIdx < 0 || toIdx < 0) return;
    const reordered = [...ids];
    const [moved] = reordered.splice(fromIdx, 1);
    reordered.splice(toIdx, 0, moved);
    actionMut.mutate({ url: '/api/v1/schedule/reorder', body: { ids: reordered } });
  };

  const openQuickModal = () => {
    const first = scripts[0];
    if (first) {
      setQmScriptId(String(first.id));
      setQmProfileId('');
      setQmCount(first.generatorCount || 1);
    }
    setQuickOpen(true);
  };

  const openNewGuardModal = () => {
    setPromTestRes(null);
    setSshTestRes(null);
    setGuardModal({
      id: null,
      name: '',
      enabled: true,
      promql: '',
      cmp: 'GT',
      threshold: 80,
      unit: '%',
      runWhen: 'BEFORE_START',
      sshHost: generators[0]?.host || '',
      sshPort: 22,
      sshCredentialId: sshCredentials[0]?.id || '',
      useSudo: false,
      script: '',
      timeoutSec: 60,
      cooldownSec: 60,
      blockOnFail: true,
    });
  };

  const handleExportScheduleJson = () => {
    const source = pendingSorted.length > 0 ? pendingSorted : items;
    if (source.length === 0) {
      toast.error('Нет записей расписания для экспорта');
      return;
    }
    const payload = source.map((it) => ({
      script: it.scriptName,
      ...(it.profileName ? { profile: it.profileName } : {}),
      count: it.generatorCount || 1,
      runAt: it.runAt,
      shiftForward: Boolean(it.shiftForward),
      ...(it.intensity && Object.keys(it.intensity).length > 0 ? { intensity: it.intensity } : {}),
      ...(it.env && Object.keys(it.env).length > 0 ? { env: it.env } : {}),
    }));
    downloadJsonFile(`k6-schedule-${todayStamp()}.json`, payload);
    toast.success(`Экспортировано записей: ${payload.length}`);
  };

  const handleExportGuardsJson = () => {
    if (guards.length === 0) {
      toast.error('Нет настроенных защит (Guards) для экспорта');
      return;
    }
    const payload = guards.map((g: any) => ({
      name: g.name,
      enabled: g.enabled !== false,
      promql: g.promql,
      promSourceId: g.promSourceId ?? null,
      cmp: g.cmp,
      threshold: g.threshold,
      unit: g.unit || '',
      runWhen: g.runWhen || 'BEFORE_START',
      sshHost: g.sshHost,
      sshPort: g.sshPort || 22,
      sshCredentialId: g.sshCredentialId ?? null,
      useSudo: Boolean(g.useSudo),
      script: g.script || '',
      timeoutSec: g.timeoutSec ?? 60,
      cooldownSec: g.cooldownSec ?? 60,
      blockOnFail: Boolean(g.blockOnFail),
    }));
    downloadJsonFile(`k6-schedule-guards-${todayStamp()}.json`, payload);
    toast.success(`Экспортировано правил Guards: ${payload.length}`);
  };

  const handleLoadFileIntoState = (file: File | undefined, setter: (text: string) => void) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setter(reader.result);
      }
    };
    reader.readAsText(file);
  };

  if (isLoading || !data) return <Spinner label="Загрузка расписания…" />;

  const { paused, pauseReason } = data;
  const timeline = stableTimeline;
  const selectedScriptObj = scripts.find((s: any) => String(s.id) === qmScriptId);

  const renderScheduleRow = (it: any) => {
    const qPos = queueOrderById.get(it.id);
    const repeatInfo = repeatSeriesById.get(it.id);
    const durMin = Math.max(1, Math.round((it.durationSec || 300) / 60));
    const startMs = new Date(it.runAt).getTime();
    const endIso = !Number.isNaN(startMs) ? new Date(startMs + durMin * 60_000).toISOString() : null;
    const isHighlighted = highlightId === it.id;
    const isFirstPending = qPos === 1;
    const isLastPending = qPos === pendingSorted.length;
    const canDrag = canEdit && it.pending && viewTab === 'queue' && !search.trim();

    const intensityEntries = Object.entries(it.intensity || {}).filter(
      ([, v]) => Number(v) !== 100 && Number.isFinite(Number(v))
    );
    const envKeys = it.env && typeof it.env === 'object' ? Object.keys(it.env) : [];

    return (
      <tr
        key={it.id}
        id={`sch-row-${it.id}`}
        draggable={canDrag}
        onDragStart={() => {
          if (canDrag) setDragScheduleId(it.id);
        }}
        onDragOver={(e) => {
          if (canDrag && dragScheduleId && dragScheduleId !== it.id) {
            e.preventDefault();
            setDragOverId(it.id);
          }
        }}
        onDragLeave={() => {
          if (dragOverId === it.id) setDragOverId(null);
        }}
        onDrop={(e) => {
          e.preventDefault();
          handleDropReorder(it.id);
        }}
        onDragEnd={() => {
          setDragScheduleId(null);
          setDragOverId(null);
        }}
        className={cn(
          'transition-colors',
          isHighlighted
            ? 'bg-amber-50/90 dark:bg-amber-500/15'
            : dragOverId === it.id
              ? 'bg-indigo-50/80 dark:bg-indigo-500/15 ring-1 ring-inset ring-indigo-500'
              : it.pending || it.status === 'STARTING'
                ? 'bg-white hover:bg-slate-50/80 dark:bg-[#111723] dark:hover:bg-[#161f30]'
                : 'bg-slate-50/30 text-slate-600 hover:bg-slate-50/80 dark:bg-[#0e1420] dark:text-slate-300 dark:hover:bg-[#151d2c]'
        )}
      >
        {/* 1. Чекбокс + Позиция / ID + Ручка перетаскивания */}
        <td className="px-3 py-2.5 whitespace-nowrap align-top tabular-nums">
          <div className="flex items-center gap-1.5">
            {canDrag ? (
              <span
                title="Перетащите для смены позиции в очереди"
                className="text-slate-300 hover:text-slate-500 dark:text-slate-600 dark:hover:text-slate-300 cursor-grab active:cursor-grabbing"
              >
                <GripVertical className="h-3.5 w-3.5" />
              </span>
            ) : (
              <span className="w-3.5" />
            )}
            {canEdit && (
              <input
                type="checkbox"
                checked={selectedIds.has(it.id)}
                onChange={(e) => {
                  const next = new Set(selectedIds);
                  if (e.target.checked) next.add(it.id);
                  else next.delete(it.id);
                  setSelectedIds(next);
                }}
                className="rounded border-slate-300 dark:border-[#334263] accent-indigo-600 cursor-pointer"
              />
            )}
            {qPos != null ? (
              <span className="inline-flex h-5 min-w-[26px] items-center justify-center rounded-md bg-indigo-600 dark:bg-indigo-500 px-1.5 font-mono text-[11px] font-semibold text-white">
                #{qPos}
              </span>
            ) : (
              <span className="font-mono text-xs text-slate-400 dark:text-slate-500">#{it.id}</span>
            )}
          </div>
        </td>

        {/* 2. Время старта */}
        <td className="px-3 py-2.5 whitespace-nowrap align-top tabular-nums">
          <div
            className={cn(
              'text-xs font-semibold',
              it.pending ? 'text-slate-900 dark:text-slate-100' : 'text-slate-700 dark:text-slate-300'
            )}
          >
            {fmtShortDate(it.runAt)}
          </div>
          {it.pending ? (
            <div className="mt-0.5 text-[11px] font-medium text-indigo-600 dark:text-indigo-400">
              {fmtCountdown(it.runAt)}
            </div>
          ) : it.finishedAt ? (
            <div className="mt-0.5 text-[11px] text-slate-400 dark:text-slate-500">
              финиш: {fmtShortDate(it.finishedAt)}
            </div>
          ) : null}
        </td>

        {/* 3. Длительность / Окно */}
        <td className="px-3 py-2.5 whitespace-nowrap align-top tabular-nums">
          <span className="inline-flex items-center rounded-md border border-slate-200/90 bg-slate-50 px-1.5 py-0.5 font-mono text-[11px] font-medium text-slate-700 dark:border-[#2a3650] dark:bg-[#151d2c] dark:text-slate-200">
            ~{durMin} мин
          </span>
          {endIso && (
            <div className="mt-0.5 font-mono text-[11px] text-slate-400 dark:text-slate-500">
              {fmtTimeOnly(it.runAt)} → {fmtTimeOnly(endIso)}
            </div>
          )}
        </td>

        {/* 4. Скрипт и профиль */}
        <td className="px-3 py-2.5 align-top">
          <div className="flex flex-col items-start gap-1">
            <Link
              to={`/scripts/${it.scriptId}`}
              className={cn(
                'text-xs font-semibold hover:text-indigo-600 dark:hover:text-indigo-400 transition-colors',
                it.pending ? 'text-slate-900 dark:text-slate-100' : 'text-slate-700 dark:text-slate-200'
              )}
            >
              {it.scriptName}
            </Link>
            {it.profileName ? (
              <Link
                to={
                  it.profileId
                    ? `/scripts/${it.scriptId}/load?profile=${it.profileId}`
                    : `/scripts/${it.scriptId}/load`
                }
                className="inline-flex items-center gap-1 rounded-md border border-slate-200/90 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:border-indigo-300 hover:text-indigo-700 dark:border-[#2a3650] dark:bg-[#151d2c] dark:text-slate-200 dark:hover:border-indigo-400"
              >
                <Layers className="h-3 w-3 text-indigo-500 dark:text-indigo-400 shrink-0" />
                {it.profileName}
              </Link>
            ) : (
              <span className="text-[11px] text-slate-400 dark:text-slate-500">Базовая нагрузка</span>
            )}
          </div>
        </td>

        {/* 5. Генераторы и переопределения */}
        <td className="px-3 py-2.5 align-top text-xs">
          <div className="flex flex-wrap items-center gap-1.5 tabular-nums">
            <span className="inline-flex items-center gap-1 rounded-md border border-slate-200/90 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 dark:border-[#2a3650] dark:bg-[#151d2c] dark:text-slate-200">
              <Server className="h-3 w-3 text-slate-400 shrink-0" />
              {it.generatorNames?.length > 0
                ? it.generatorNames.join(', ')
                : `Свободные ×${it.generatorCount || 1}`}
            </span>

            {intensityEntries.length > 0 && (
              <span
                title={intensityEntries.map(([k, v]) => `${k}: ${v}%`).join(', ')}
                className="inline-flex items-center gap-0.5 rounded-md border border-amber-200 bg-amber-50 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-800 dark:border-amber-500/35 dark:bg-amber-500/15 dark:text-amber-200"
              >
                <Zap className="h-2.5 w-2.5" />
                {intensityEntries.length === 1
                  ? `${intensityEntries[0][1]}%`
                  : `×${intensityEntries.length}`}
              </span>
            )}

            {envKeys.length > 0 && (
              <span
                title={`Переменные окружения: ${envKeys.join(', ')}`}
                className="rounded-md border border-indigo-200 bg-indigo-50/70 px-1.5 py-0.5 font-mono text-[10px] font-medium text-indigo-700 dark:border-indigo-400/35 dark:bg-indigo-500/15 dark:text-indigo-200"
              >
                env:{envKeys.length}
              </span>
            )}
          </div>
          {it.createdBy && (
            <div className="text-[11px] text-slate-400 dark:text-slate-500 mt-0.5">{it.createdBy}</div>
          )}
        </td>

        {/* 6. Повтор / Цепочка */}
        <td className="px-3 py-2.5 whitespace-nowrap align-top tabular-nums">
          <div className="flex flex-col items-start gap-1">
            {it.pending ? (
              canEdit ? (
                <button
                  type="button"
                  onClick={() =>
                    actionMut.mutate({
                      url: `/api/v1/schedule/${it.id}/shift`,
                      body: { shiftForward: !it.shiftForward },
                    })
                  }
                  title={
                    it.shiftForward
                      ? 'Автосдвиг в цепочке включён (нажмите, чтобы закрепить точное время)'
                      : 'Время закреплено (нажмите, чтобы включить автосдвиг)'
                  }
                  className={cn(
                    'inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer ring-1 ring-inset',
                    it.shiftForward
                      ? 'bg-indigo-50 text-indigo-700 ring-indigo-200/80 hover:bg-indigo-100 dark:bg-indigo-500/15 dark:text-indigo-200 dark:ring-indigo-400/35'
                      : 'bg-slate-100 text-slate-600 ring-slate-200/80 hover:bg-slate-200 dark:bg-[#1c263a] dark:text-slate-300 dark:ring-[#2e3c59]'
                  )}
                >
                  {it.shiftForward ? <FastForward className="h-3 w-3" /> : <Pin className="h-3 w-3" />}
                  {it.shiftForward ? 'Автосдвиг' : 'Закреплён'}
                </button>
              ) : (
                <Badge variant={it.shiftForward ? 'info' : 'neutral'}>
                  {it.shiftForward ? 'Автосдвиг' : 'Закреплён'}
                </Badge>
              )
            ) : (
              <span className="text-[11px] text-slate-400 dark:text-slate-500">
                {it.shiftForward ? 'Автосдвиг' : 'По времени'}
              </span>
            )}

            {repeatInfo && (
              <span className="font-mono text-[10px] font-medium text-slate-500 dark:text-slate-400">
                Серия {repeatInfo.idx}/{repeatInfo.total}
              </span>
            )}
          </div>
        </td>

        {/* 7. Статус */}
        <td className="px-3 py-2.5 align-top">
          <div className="space-y-1">
            {it.status === 'PENDING' && (
              <Badge variant="info" dot>
                В очереди
              </Badge>
            )}
            {it.status === 'STARTING' && (
              <Badge variant="warning" dot pulse>
                Запускается
              </Badge>
            )}
            {it.status === 'STARTED' && (
              <Link to={`/runs/${it.runId}`} className="inline-block">
                <Badge variant="success" dot className="hover:brightness-95">
                  Прогон #{it.runId} →
                </Badge>
              </Link>
            )}
            {it.status === 'FAILED' && (
              <Badge variant="danger" dot>
                Не запущен
              </Badge>
            )}
            {it.status === 'CANCELLED' && (
              <Badge variant="neutral" dot>
                Отменён
              </Badge>
            )}

            {it.error && (
              <div
                title={it.error}
                className="flex items-start gap-1 max-w-[240px] rounded-md border border-rose-200 bg-rose-50/80 dark:border-rose-500/35 dark:bg-rose-500/10 px-2 py-1 text-[11px] text-rose-800 dark:text-rose-200 leading-tight"
              >
                <AlertTriangle className="h-3 w-3 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                <span className="line-clamp-2">{it.error}</span>
              </div>
            )}
          </div>
        </td>

        {/* 8. Действия */}
        <td className="px-3.5 py-2.5 text-right whitespace-nowrap align-top">
          {!canEdit ? (
            <span className="text-xs text-slate-400">—</span>
          ) : it.pending ? (
            <div className="inline-flex items-center gap-1">
              <Button
                variant="outline"
                size="xs"
                loading={isActionPending(`/api/v1/schedule/${it.id}/start-now`)}
                title="Запустить немедленно"
                onClick={() => actionMut.mutate({ url: `/api/v1/schedule/${it.id}/start-now` })}
                className="border-emerald-300 text-emerald-700 hover:bg-emerald-50 dark:border-emerald-500/40 dark:text-emerald-300 dark:hover:bg-emerald-500/15"
              >
                <Play className="h-3 w-3 fill-current" />
                Старт
              </Button>

              <div className="inline-flex items-center rounded-lg border border-slate-200 bg-white dark:border-[#2d3a54] dark:bg-[#151d2c] overflow-hidden">
                <button
                  type="button"
                  disabled={isFirstPending}
                  title="В начало очереди"
                  onClick={() =>
                    actionMut.mutate({ url: `/api/v1/schedule/${it.id}/move`, body: { position: 'front' } })
                  }
                  className="p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-[#1e283d] dark:hover:text-white disabled:opacity-30 disabled:pointer-events-none border-r border-slate-200/80 dark:border-[#2d3a54] cursor-pointer"
                >
                  <ChevronsUp className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  disabled={isFirstPending}
                  title="Выше"
                  onClick={() =>
                    actionMut.mutate({ url: `/api/v1/schedule/${it.id}/move`, body: { position: 'up' } })
                  }
                  className="p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-[#1e283d] dark:hover:text-white disabled:opacity-30 disabled:pointer-events-none border-r border-slate-200/80 dark:border-[#2d3a54] cursor-pointer"
                >
                  <ArrowUp className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  disabled={isLastPending}
                  title="Ниже"
                  onClick={() =>
                    actionMut.mutate({ url: `/api/v1/schedule/${it.id}/move`, body: { position: 'down' } })
                  }
                  className="p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-[#1e283d] dark:hover:text-white disabled:opacity-30 disabled:pointer-events-none border-r border-slate-200/80 dark:border-[#2d3a54] cursor-pointer"
                >
                  <ArrowDown className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  disabled={isLastPending}
                  title="В конец очереди"
                  onClick={() =>
                    actionMut.mutate({ url: `/api/v1/schedule/${it.id}/move`, body: { position: 'back' } })
                  }
                  className="p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-[#1e283d] dark:hover:text-white disabled:opacity-30 disabled:pointer-events-none cursor-pointer"
                >
                  <ChevronsDown className="h-3.5 w-3.5" />
                </button>
              </div>

              <button
                type="button"
                title="Отменить запуск"
                onClick={() => actionMut.mutate({ url: `/api/v1/schedule/${it.id}/cancel` })}
                className="rounded-lg border border-transparent p-1.5 text-slate-400 hover:border-rose-200 hover:bg-rose-50 hover:text-rose-600 dark:hover:border-rose-500/40 dark:hover:bg-rose-500/15 dark:hover:text-rose-300 transition-colors cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          ) : (
            <div className="inline-flex items-center rounded-lg border border-slate-200 bg-white dark:border-[#2d3a54] dark:bg-[#151d2c] overflow-hidden">
              <button
                type="button"
                title="Поставить первым в очередь"
                onClick={() =>
                  actionMut.mutate({ url: `/api/v1/schedule/${it.id}/requeue`, body: { position: 'front' } })
                }
                className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-slate-700 hover:bg-indigo-50 hover:text-indigo-700 dark:text-slate-200 dark:hover:bg-indigo-500/20 dark:hover:text-indigo-200 border-r border-slate-200 dark:border-[#2d3a54] cursor-pointer"
              >
                <ChevronsUp className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                В начало
              </button>
              <button
                type="button"
                title="Поставить в конец очереди"
                onClick={() =>
                  actionMut.mutate({ url: `/api/v1/schedule/${it.id}/requeue`, body: { position: 'back' } })
                }
                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-[#1e283d] cursor-pointer"
              >
                <RotateCcw className="h-3 w-3 text-slate-500 dark:text-slate-400" />
                Повторить
              </button>
            </div>
          )}
        </td>
      </tr>
    );
  };

  return (
    <div className="space-y-4">
      {/* Шапка страницы */}
      <PageHeader
        title="Расписание и очередь"
        badge={
          <span
            className={cn(
              'inline-flex items-center gap-1.5 rounded-md px-2.5 py-0.5 text-xs font-medium ring-1 ring-inset',
              paused
                ? 'bg-amber-50/90 text-amber-800 ring-amber-200/90 dark:bg-amber-500/15 dark:text-amber-200 dark:ring-amber-400/35'
                : 'bg-emerald-50/90 text-emerald-700 ring-emerald-200/90 dark:bg-emerald-500/15 dark:text-emerald-300 dark:ring-emerald-400/35'
            )}
          >
            <StatusDot
              tone={paused ? 'warning' : 'success'}
              pulse={!paused && (activeRuns.length > 0 || pendingSorted.length > 0)}
            />
            {paused ? 'На паузе' : 'Очередь активна'}
          </span>
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {canEdit && (
              <>
                <Button size="sm" disabled={scripts.length === 0} onClick={openQuickModal}>
                  <Plus className="h-3.5 w-3.5" />
                  Запланировать запуск
                </Button>

                <Button
                  variant="secondary"
                  size="sm"
                  disabled={scripts.length === 0}
                  onClick={() => {
                    setBatchDefaultScriptId(null);
                    setBatchOpen(true);
                  }}
                >
                  <Layers className="h-3.5 w-3.5" />
                  Пакетная цепочка
                </Button>

                {paused ? (
                  <Button
                    variant="success"
                    size="sm"
                    loading={isActionPending('/api/v1/schedule/resume')}
                    onClick={() => actionMut.mutate({ url: '/api/v1/schedule/resume' })}
                  >
                    <Play className="h-3.5 w-3.5 fill-current" />
                    Возобновить
                  </Button>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    loading={isActionPending('/api/v1/schedule/pause')}
                    onClick={() => actionMut.mutate({ url: '/api/v1/schedule/pause' })}
                  >
                    <Pause className="h-3.5 w-3.5" />
                    Пауза
                  </Button>
                )}
              </>
            )}

            {/* Компактное меню Импорт / Экспорт */}
            <div ref={ioMenuRef} className="relative">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setIoMenuOpen((v) => !v)}
                aria-expanded={ioMenuOpen}
              >
                Импорт / Экспорт
                <ChevronDown className={cn('h-3.5 w-3.5 transition-transform', ioMenuOpen && 'rotate-180')} />
              </Button>

              {ioMenuOpen && (
                <div className="absolute right-0 mt-1.5 z-30 w-64 rounded-xl border border-slate-200 bg-white py-1.5 shadow-lg dark:border-[#2a3650] dark:bg-[#131a28] text-xs">
                  <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                    Расписание и профили
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setIoMenuOpen(false);
                      handleExportScheduleJson();
                    }}
                    className="w-full px-3 py-1.5 text-left flex items-center gap-2 text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#1c263a] cursor-pointer"
                  >
                    <Download className="h-3.5 w-3.5 text-slate-400" />
                    Экспорт расписания (JSON)
                  </button>
                  {canEdit && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setIoMenuOpen(false);
                          setImpOpen(true);
                        }}
                        className="w-full px-3 py-1.5 text-left flex items-center gap-2 text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#1c263a] cursor-pointer"
                      >
                        <Upload className="h-3.5 w-3.5 text-slate-400" />
                        Импорт расписания (JSON)
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setIoMenuOpen(false);
                          setImpProfOpen(true);
                        }}
                        className="w-full px-3 py-1.5 text-left flex items-center gap-2 text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#1c263a] cursor-pointer"
                      >
                        <Layers className="h-3.5 w-3.5 text-slate-400" />
                        Импорт профилей нагрузки
                      </button>
                    </>
                  )}

                  <div className="my-1 border-t border-slate-100 dark:border-[#222d43]" />
                  <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                    Предстартовые защиты (Guards)
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setIoMenuOpen(false);
                      handleExportGuardsJson();
                    }}
                    className="w-full px-3 py-1.5 text-left flex items-center gap-2 text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#1c263a] cursor-pointer"
                  >
                    <Download className="h-3.5 w-3.5 text-slate-400" />
                    Экспорт правил Guards (JSON)
                  </button>
                  {isAdmin && (
                    <button
                      type="button"
                      onClick={() => {
                        setIoMenuOpen(false);
                        setImpGuardsOpen(true);
                      }}
                      className="w-full px-3 py-1.5 text-left flex items-center gap-2 text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#1c263a] cursor-pointer"
                    >
                      <FileUp className="h-3.5 w-3.5 text-slate-400" />
                      Импорт правил Guards (JSON)
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        }
      />

      {/* Баннер паузы очереди */}
      {paused && (
        <div className="rounded-xl border border-amber-300/90 bg-amber-50/90 dark:border-amber-500/35 dark:bg-amber-500/10 px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-950 dark:text-amber-100">
          <div className="space-y-0.5">
            <div>
              <strong>Очередь на паузе.</strong> Запланированные записи ожидают возобновления.{' '}
              {activeRuns.length > 0 && (
                <span>
                  Активный прогон (
                  {activeRuns.map((r: any, idx: number) => (
                    <React.Fragment key={r.id}>
                      {idx > 0 && ', '}
                      <Link to={`/runs/${r.id}`} className="underline font-semibold">
                        #{r.id}
                      </Link>
                    </React.Fragment>
                  ))}
                  ) завершится штатно.
                </span>
              )}
            </div>
            {pauseReason && (
              <div className="font-medium text-rose-700 dark:text-rose-300">Причина: {pauseReason}</div>
            )}
          </div>
          {canEdit && (
            <Button
              variant="success"
              size="xs"
              loading={isActionPending('/api/v1/schedule/resume')}
              onClick={() => actionMut.mutate({ url: '/api/v1/schedule/resume' })}
            >
              <Play className="h-3 w-3 fill-current" />
              Снять с паузы
            </Button>
          )}
        </div>
      )}

      {/* Компактная полоса KPI */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiTile
          label="В очереди / Ожидают"
          tone={pendingSorted.length > 0 ? 'accent' : 'neutral'}
          onClick={() => setViewTab('queue')}
          className="cursor-pointer hover:border-indigo-300 dark:hover:border-indigo-500/50"
          rightSlot={
            <Link
              to="/generators"
              onClick={(e) => e.stopPropagation()}
              className="text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:underline tabular-nums"
            >
              {freeGenCount}/{onlineGenCount} ген.
            </Link>
          }
          value={
            <span className="inline-flex items-baseline gap-2">
              <span>{pendingSorted.length}</span>
              {pendingSorted.length > 0 && (
                <span className="text-xs font-normal text-slate-500 dark:text-slate-400">
                  ~{totalQueueMin} мин
                </span>
              )}
            </span>
          }
          meta={
            pendingSorted.length > 0 && queueFinishAt
              ? `Финиш окна: ${fmtDateTime(queueFinishAt)}`
              : 'Ожидающих записей нет'
          }
        />

        <KpiTile
          label="Выполняется сейчас"
          tone={activeRuns.length > 0 ? 'success' : 'neutral'}
          activePulse={activeRuns.length > 0}
          value={activeRuns.length}
          meta={
            activeRuns.length > 0 ? (
              <span className="truncate block">
                {activeRuns.map((r: any, idx: number) => (
                  <React.Fragment key={r.id}>
                    {idx > 0 && ', '}
                    <Link
                      to={`/runs/${r.id}`}
                      className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium"
                    >
                      #{r.id} {r.scriptName}
                    </Link>
                  </React.Fragment>
                ))}
              </span>
            ) : (
              `Свободно генераторов: ${freeGenCount} из ${generators.length}`
            )
          }
        />

        <KpiTile
          label="Ближайший старт"
          tone={
            paused && pendingSorted.length > 0
              ? 'warning'
              : pendingSorted.length > 0
                ? 'accent'
                : 'neutral'
          }
          rightSlot={
            paused && pendingSorted.length > 0 ? (
              <Badge variant="warning" dot>
                Пауза
              </Badge>
            ) : undefined
          }
          value={pendingSorted.length > 0 ? fmtCountdown(pendingSorted[0].runAt) : '—'}
          meta={
            pendingSorted.length > 0 ? (
              <span className="truncate block">
                {fmtShortDate(pendingSorted[0].runAt)} · {pendingSorted[0].scriptName}
              </span>
            ) : (
              'Запланированных запусков нет'
            )
          }
        />

        <KpiTile
          label="Предстартовые защиты (Guards)"
          tone={warnGuardsCount > 0 ? 'warning' : enabledGuardsCount > 0 ? 'success' : 'neutral'}
          onClick={() => setViewTab('guards')}
          className="cursor-pointer hover:border-indigo-300 dark:hover:border-indigo-500/50"
          value={`${enabledGuardsCount} / ${guards.length}`}
          meta={
            guards.length === 0
              ? 'Правила не настроены'
              : warnGuardsCount > 0
                ? `Требуют внимания: ${warnGuardsCount}`
                : `Активно проверок: ${enabledGuardsCount}`
          }
        />
      </div>

      {/* Единая панель переключения режимов и фильтрации */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <SegmentedControl<MainViewTab>
          value={viewTab}
          onChange={(next) => {
            setViewTab(next);
            setSelectedIds(new Set());
          }}
          options={[
            { value: 'queue', label: 'Предстоящие и очередь', count: upcomingItems.length },
            { value: 'timeline', label: 'Таймлайн (Гант)' },
            { value: 'history', label: 'История', count: historyCount },
            {
              value: 'guards',
              label: 'Предстартовые защиты (Guards)',
              count: guards.length > 0 ? enabledGuardsCount : 0,
            },
          ]}
        />

        <div className="flex flex-wrap items-center gap-2">
          {viewTab === 'history' && (
            <SegmentedControl<HistoryStatusFilter>
              size="xs"
              value={historyFilter}
              onChange={setHistoryFilter}
              options={[
                { value: 'all', label: 'Все', count: historyItems.length },
                { value: 'started', label: 'Запущены', count: startedHistoryItems.length },
                { value: 'failed', label: 'Ошибки / Отмены', count: otherHistoryItems.length },
              ]}
            />
          )}

          {viewTab === 'queue' && (
            <Button
              variant={showInlineTimeline ? 'secondary' : 'outline'}
              size="xs"
              onClick={() => setShowInlineTimeline((v) => !v)}
            >
              {showInlineTimeline ? 'Скрыть Гант' : 'Гант над таблицей'}
            </Button>
          )}

          {viewTab !== 'timeline' && (
            <div className="relative w-56">
              <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={
                  viewTab === 'guards'
                    ? 'Поиск правила или PromQL…'
                    : 'Скрипт, профиль, генератор…'
                }
                className="pl-8 pr-7 h-8 text-xs"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )}

          {viewTab === 'queue' && canEdit && pendingSorted.length > 0 && (
            <Button
              variant="outline"
              size="xs"
              className="border-rose-200 text-rose-700 hover:bg-rose-50 dark:border-rose-500/35 dark:text-rose-300 dark:hover:bg-rose-500/15"
              onClick={async () => {
                const ok = await confirm({
                  title: 'Отменить все ожидающие запуски?',
                  message: `Все ожидающие записи в очереди (${pendingSorted.length}) будут отменены.`,
                  confirmText: 'Отменить все',
                });
                if (ok) actionMut.mutate({ url: '/api/v1/schedule/cancel-all-pending' });
              }}
            >
              Отменить очередь ({pendingSorted.length})
            </Button>
          )}

          {viewTab === 'history' && canEdit && historyCount > 0 && (
            <Button
              variant="outline"
              size="xs"
              onClick={async () => {
                const ok = await confirm({
                  title: 'Очистить историю расписания?',
                  message: `Будет удалено записей истории: ${historyCount}. Ожидающие в очереди запуски сохранятся.`,
                  confirmText: 'Очистить',
                });
                if (ok) actionMut.mutate({ url: '/api/v1/schedule/clear-history' });
              }}
            >
              Очистить историю ({historyCount})
            </Button>
          )}

          {viewTab === 'guards' && isAdmin && (
            <Button size="xs" onClick={openNewGuardModal}>
              <Plus className="h-3.5 w-3.5" />
              Добавить защиту
            </Button>
          )}
        </div>
      </div>

      {/* РЕЖИМ: ТАЙМЛАЙН (либо закреплённый над таблицей очереди) */}
      {(viewTab === 'timeline' || (viewTab === 'queue' && showInlineTimeline)) && (
        <Card className="p-4">
          <ScheduleTimeline
            initialData={timeline}
            defaultHours={12}
            onJumpToScheduleRow={handleJumpToRow}
          />
        </Card>
      )}

      {/* РЕЖИМ: ТАБЛИЦА ОЧЕРЕДИ ИЛИ ИСТОРИИ */}
      {(viewTab === 'queue' || viewTab === 'history') && (
        <Card className="overflow-hidden">
          {canEdit && selectedIds.size > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 bg-indigo-50/80 dark:bg-indigo-500/15 border-b border-indigo-200/70 dark:border-indigo-500/30 px-4 py-2 text-xs">
              <span className="font-semibold text-indigo-950 dark:text-indigo-100 tabular-nums">
                Выбрано: {selectedIds.size}
                {selectedPendingCount > 0 && ` (в очереди: ${selectedPendingCount})`}
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() =>
                    actionMut.mutate({
                      url: '/api/v1/schedule/bulk-requeue',
                      body: { ids: Array.from(selectedIds), position: 'front' },
                    })
                  }
                >
                  <ChevronsUp className="h-3.5 w-3.5" />
                  В начало
                </Button>
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() =>
                    actionMut.mutate({
                      url: '/api/v1/schedule/bulk-requeue',
                      body: { ids: Array.from(selectedIds), position: 'back' },
                    })
                  }
                >
                  <ChevronsDown className="h-3.5 w-3.5" />
                  В конец
                </Button>
                {selectedPendingCount > 0 && (
                  <Button
                    variant="danger"
                    size="xs"
                    onClick={() => {
                      actionMut.mutate({
                        url: '/api/v1/schedule/bulk-cancel',
                        body: { ids: Array.from(selectedIds) },
                      });
                      setSelectedIds(new Set());
                    }}
                  >
                    <X className="h-3.5 w-3.5" />
                    Отменить ({selectedPendingCount})
                  </Button>
                )}
                <Button variant="ghost" size="xs" onClick={() => setSelectedIds(new Set())}>
                  Сбросить
                </Button>
              </div>
            </div>
          )}

          {visibleTableItems.length === 0 ? (
            <EmptyState
              icon={<CalendarClock className="h-5 w-5" />}
              title={
                search.trim()
                  ? 'Записей по поисковому запросу нет'
                  : viewTab === 'queue'
                    ? 'Очередь запусков пуста'
                    : 'История расписания пуста'
              }
              description={
                !search.trim() && viewTab === 'queue'
                  ? 'Добавьте одиночный запуск или сформируйте пакетную цепочку профилей.'
                  : undefined
              }
              action={
                !search.trim() && viewTab === 'queue' && canEdit ? (
                  <div className="flex flex-wrap justify-center gap-2">
                    <Button size="sm" disabled={scripts.length === 0} onClick={openQuickModal}>
                      <Plus className="h-3.5 w-3.5" />
                      Запланировать запуск
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={scripts.length === 0}
                      onClick={() => {
                        setBatchDefaultScriptId(null);
                        setBatchOpen(true);
                      }}
                    >
                      <Layers className="h-3.5 w-3.5" />
                      Пакетная цепочка
                    </Button>
                  </div>
                ) : undefined
              }
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-slate-50/90 dark:bg-[#151d2c] text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400 border-b border-slate-200/90 dark:border-[#222d43]">
                  <tr>
                    <th className="w-24 px-3 py-2.5 text-left font-semibold">
                      <div className="flex items-center gap-1.5 pl-5">
                        {canEdit && (
                          <input
                            type="checkbox"
                            checked={
                              visibleTableItems.length > 0 &&
                              visibleTableItems.every((i: any) => selectedIds.has(i.id))
                            }
                            onChange={(e) => {
                              const next = new Set(selectedIds);
                              visibleTableItems.forEach((i: any) => {
                                if (e.target.checked) next.add(i.id);
                                else next.delete(i.id);
                              });
                              setSelectedIds(next);
                            }}
                            className="rounded border-slate-300 dark:border-[#334263] accent-indigo-600 cursor-pointer"
                          />
                        )}
                        <span>№</span>
                      </div>
                    </th>
                    <th className="px-3 py-2.5 text-left font-semibold whitespace-nowrap">Время старта</th>
                    <th className="px-3 py-2.5 text-left font-semibold whitespace-nowrap">Длительность / Окно</th>
                    <th className="px-3 py-2.5 text-left font-semibold">Скрипт и профиль</th>
                    <th className="px-3 py-2.5 text-left font-semibold">Генераторы</th>
                    <th className="px-3 py-2.5 text-left font-semibold whitespace-nowrap">Повтор / Цепочка</th>
                    <th className="px-3 py-2.5 text-left font-semibold">Статус</th>
                    <th className="px-3.5 py-2.5 text-right font-semibold">Действия</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                  {visibleTableItems.map(renderScheduleRow)}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {/* РЕЖИМ: ПРЕДСТАРТОВЫЕ ЗАЩИТЫ (GUARDS) */}
      {viewTab === 'guards' && (
        <Card>
          <CardHeader>
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
              <ShieldAlert className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
              <span>Проверки метрик Prometheus и SSH-действия</span>
              <Badge variant={enabledGuardsCount > 0 ? 'success' : 'neutral'} dot={enabledGuardsCount > 0}>
                {enabledGuardsCount} актив. / {guards.length}
              </Badge>
            </div>
            <div className="flex items-center gap-1.5">
              {guards.length > 0 && (
                <Button variant="outline" size="xs" onClick={handleExportGuardsJson}>
                  <Download className="h-3 w-3" />
                  Экспорт JSON
                </Button>
              )}
              {isAdmin && (
                <Button variant="outline" size="xs" onClick={() => setImpGuardsOpen(true)}>
                  <FileUp className="h-3 w-3" />
                  Импорт JSON
                </Button>
              )}
            </div>
          </CardHeader>
          <CardBody className="p-0">
            {visibleGuards.length === 0 ? (
              <EmptyState
                icon={<ShieldAlert className="h-5 w-5" />}
                title={
                  search.trim()
                    ? 'Правила по запросу не найдены'
                    : 'Предстартовые защиты (Guards) не настроены'
                }
                description={
                  !search.trim()
                    ? 'Добавьте проверку PromQL и SSH-скрипт для контроля инфраструктуры до или после запуска.'
                    : undefined
                }
                action={
                  !search.trim() && isAdmin ? (
                    <Button size="sm" onClick={openNewGuardModal}>
                      <Plus className="h-3.5 w-3.5" />
                      Добавить защиту
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                {visibleGuards.map((g: any) => (
                  <div
                    key={g.id}
                    className="p-4 flex flex-wrap items-center justify-between gap-3 hover:bg-slate-50/50 dark:hover:bg-[#151d2c]/60 transition-colors"
                  >
                    <div className="space-y-1.5 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <Switch
                          checked={g.enabled}
                          disabled={!isAdmin}
                          onChange={(v) =>
                            actionMut.mutate({ url: `/api/v1/schedule/guards/${g.id}/toggle`, body: { enabled: v } })
                          }
                        />
                        <span className="font-semibold text-sm text-slate-900 dark:text-slate-100">{g.name}</span>
                        <Badge variant="neutral">{g.runWhenTitle}</Badge>
                        <Badge variant="info">{g.thresholdText}</Badge>
                        {g.promSourceId && (
                          <Badge variant="neutral" title="Источник Prometheus">
                            Prometheus: {promSourceName(promSources, g.promSourceId)}
                          </Badge>
                        )}
                        {g.lastStatusTitle && (
                          <Badge variant={g.lastStatus === 'OK' ? 'success' : 'warning'} dot>
                            {g.lastStatusTitle}
                          </Badge>
                        )}
                        {g.lastValueText && (
                          <span className="font-mono text-xs text-slate-600 dark:text-slate-300 tabular-nums">
                            факт: {g.lastValueText}
                          </span>
                        )}
                      </div>
                      <div className="text-xs font-mono text-slate-600 dark:text-slate-300 truncate max-w-3xl rounded bg-slate-50 dark:bg-[#0b0f18] border border-slate-200/80 dark:border-[#222d43] px-2 py-1">
                        {g.promql}
                      </div>
                      <div className="text-[11px] text-slate-400 dark:text-slate-500 tabular-nums">
                        SSH: {g.hostSummary}
                        {g.lastCheckedAt && ` · проверено ${fmtShortDate(g.lastCheckedAt)}`}
                      </div>
                    </div>

                    {isAdmin && (
                      <div className="flex items-center gap-1.5">
                        <Button
                          variant="outline"
                          size="xs"
                          loading={isActionPending(`/api/v1/schedule/guards/${g.id}/check`)}
                          onClick={() => actionMut.mutate({ url: `/api/v1/schedule/guards/${g.id}/check` })}
                        >
                          Проверить
                        </Button>
                        <Button
                          variant="outline"
                          size="xs"
                          loading={isActionPending(`/api/v1/schedule/guards/${g.id}/run-ssh`)}
                          onClick={() => actionMut.mutate({ url: `/api/v1/schedule/guards/${g.id}/run-ssh` })}
                        >
                          <Terminal className="h-3.5 w-3.5" />
                          SSH
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          title="Редактировать правило"
                          onClick={() => {
                            setPromTestRes(null);
                            setSshTestRes(null);
                            setGuardModal({ ...g });
                          }}
                        >
                          <Pencil className="h-4 w-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          title="Удалить правило"
                          loading={isActionPending(`/api/v1/schedule/guards/${g.id}/delete`)}
                          onClick={async () => {
                            const ok = await confirm({
                              title: 'Удалить автопроверку?',
                              message: `Удалить правило «${g.name}»?`,
                            });
                            if (ok) actionMut.mutate({ url: `/api/v1/schedule/guards/${g.id}/delete` });
                          }}
                        >
                          <Trash2 className="h-4 w-4 text-rose-500" />
                        </Button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </CardBody>
        </Card>
      )}

      {/* Одиночная постановка в расписание */}
      <Modal open={quickOpen} onClose={() => setQuickOpen(false)} title="Запланировать запуск">
        <form
          className="space-y-3 text-xs"
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              await apiFetch(`/api/v1/scripts/${qmScriptId}/schedule`, {
                method: 'POST',
                body: {
                  profileId: qmProfileId ? Number(qmProfileId) : null,
                  queuePosition: qmPos === 'auto' ? null : qmPos,
                  count: qmCount,
                  shift: true,
                },
              });
              setQuickOpen(false);
              refresh();
              toast.success('Запуск добавлен в расписание');
            } catch (err: any) {
              toast.error(err.message);
            }
          }}
        >
          <div>
            <label className="block font-medium text-slate-700 dark:text-slate-200 mb-1">Скрипт *</label>
            <Select
              required
              value={qmScriptId}
              onChange={(e) => {
                const nextId = e.target.value;
                setQmScriptId(nextId);
                setQmProfileId('');
                const found = scripts.find((s: any) => String(s.id) === nextId);
                if (found?.generatorCount) setQmCount(found.generatorCount);
              }}
            >
              {scripts.map((s: any) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </Select>
          </div>
          {(selectedScriptObj?.profiles?.length ?? 0) > 0 && (
            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-200 mb-1">Профиль нагрузки</label>
              <Select
                value={qmProfileId}
                onChange={(e) => {
                  const nextPid = e.target.value;
                  setQmProfileId(nextPid);
                  if (nextPid) {
                    const prof = (selectedScriptObj?.profiles || []).find(
                      (p: ScriptScheduleProfileDto) => String(p.id) === nextPid
                    );
                    if (prof?.generatorCount && prof.generatorCount > 0) {
                      setQmCount(prof.generatorCount);
                    } else if (selectedScriptObj?.generatorCount) {
                      setQmCount(selectedScriptObj.generatorCount);
                    }
                  } else if (selectedScriptObj?.generatorCount) {
                    setQmCount(selectedScriptObj.generatorCount);
                  }
                }}
              >
                <option value="">Базовая нагрузка скрипта</option>
                {groupProfilesByFolder<ScriptScheduleProfileDto>(selectedScriptObj?.profiles || []).map((grp) =>
                  grp.folder ? (
                    <optgroup key={grp.folder} label={grp.folder}>
                      {grp.items.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                          {p.generatorCount && p.generatorCount > 1 ? ` (${p.generatorCount} ген.)` : ''}
                        </option>
                      ))}
                    </optgroup>
                  ) : (
                    grp.items.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                        {p.generatorCount && p.generatorCount > 1 ? ` (${p.generatorCount} ген.)` : ''}
                      </option>
                    ))
                  )
                )}
              </Select>
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-200 mb-1">Генераторов</label>
              <Input
                type="number"
                min={1}
                value={qmCount}
                onChange={(e) => setQmCount(Number(e.target.value))}
                className="tabular-nums"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-200 mb-1">Размещение</label>
              <Select value={qmPos} onChange={(e) => setQmPos(e.target.value as any)}>
                <option value="auto">Ближайшее авто-окно</option>
                <option value="front">В начало очереди</option>
                <option value="back">В конец очереди</option>
              </Select>
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2 flex-wrap items-center">
            <button
              type="button"
              onClick={() => {
                setQuickOpen(false);
                setBatchDefaultScriptId(qmScriptId ? Number(qmScriptId) : null);
                setBatchOpen(true);
              }}
              className="text-indigo-600 dark:text-indigo-400 hover:underline mr-auto cursor-pointer font-medium"
            >
              Пакетная цепочка →
            </button>
            <Button variant="outline" size="sm" onClick={() => setQuickOpen(false)}>
              Отмена
            </Button>
            <Button type="submit" size="sm">
              Запланировать
            </Button>
          </div>
        </form>
      </Modal>

      {/* Импорт расписания (JSON) */}
      <Modal
        open={impOpen}
        onClose={() => setImpOpen(false)}
        title="Импорт расписания (JSON)"
        maxWidth="max-w-xl"
      >
        <form
          className="space-y-3 text-xs"
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              const fd = new FormData();
              fd.append('json', impJson);
              fd.append('gapMinutes', String(impGapMin));
              const res = await apiUpload('/api/v1/schedule/import', fd);
              toast.success(res.message);
              setImpOpen(false);
              setImpJson('');
              refresh();
            } catch (err: any) {
              toast.error(err.message);
            }
          }}
        >
          <div className="flex items-center justify-between">
            <span className="font-medium text-slate-700 dark:text-slate-200">Массив запусков JSON</span>
            <label className="inline-flex items-center gap-1 text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer font-medium">
              <FileUp className="h-3.5 w-3.5" />
              <span>Загрузить .json</span>
              <input
                type="file"
                accept=".json,application/json"
                className="hidden"
                onChange={(e) => {
                  handleLoadFileIntoState(e.target.files?.[0], setImpJson);
                  e.target.value = '';
                }}
              />
            </label>
          </div>
          <Textarea
            rows={8}
            required
            value={impJson}
            onChange={(e) => setImpJson(e.target.value)}
            placeholder='[{"script": "my-script", "profile": "Max", "count": 2}]'
            className="font-mono text-xs"
          />
          <div>
            <label className="block font-medium text-slate-700 dark:text-slate-200 mb-1">
              Буфер между запусками (мин)
            </label>
            <Input
              type="number"
              min={1}
              value={impGapMin}
              onChange={(e) => setImpGapMin(Number(e.target.value) || 5)}
              className="w-32 tabular-nums"
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" size="sm" onClick={() => setImpOpen(false)}>
              Отмена
            </Button>
            <Button type="submit" size="sm">
              Импортировать
            </Button>
          </div>
        </form>
      </Modal>

      {/* Импорт профилей нагрузки (JSON) */}
      <Modal
        open={impProfOpen}
        onClose={() => setImpProfOpen(false)}
        title="Импорт профилей нагрузки (JSON)"
        maxWidth="max-w-xl"
      >
        <form
          className="space-y-3 text-xs"
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              const fd = new FormData();
              fd.append('json', impProfJson);
              fd.append('scheduleSequential', String(impProfSeq));
              if (impProfSeq && String(impProfRepeat).trim() && Number(impProfRepeat) > 0) {
                fd.append('repeatCount', String(impProfRepeat).trim());
              }
              fd.append('gapMinutes', String(impProfGap));
              const res = await apiUpload('/api/v1/schedule/import-profiles', fd);
              toast.success(res.message);
              setImpProfOpen(false);
              setImpProfJson('');
              setImpProfRepeat('');
              qc.invalidateQueries({ queryKey: ['script-load'] });
              qc.invalidateQueries({ queryKey: ['script'] });
              qc.invalidateQueries({ queryKey: ['scripts'] });
              qc.invalidateQueries({ queryKey: ['script-run-init'] });
              refresh();
            } catch (err: any) {
              toast.error(err.message);
            }
          }}
        >
          <div className="flex items-center justify-between">
            <span className="font-medium text-slate-700 dark:text-slate-200">Описания профилей JSON</span>
            <label className="inline-flex items-center gap-1 text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer font-medium">
              <FileUp className="h-3.5 w-3.5" />
              <span>Загрузить .json</span>
              <input
                type="file"
                accept=".json,application/json"
                className="hidden"
                onChange={(e) => {
                  handleLoadFileIntoState(e.target.files?.[0], setImpProfJson);
                  e.target.value = '';
                }}
              />
            </label>
          </div>
          <Textarea
            rows={8}
            required
            value={impProfJson}
            onChange={(e) => setImpProfJson(e.target.value)}
            placeholder='[{"script": "my-script", "name": "100% Max", "folder": "Регресс"}]'
            className="font-mono text-xs"
          />
          <Switch
            checked={impProfSeq}
            onChange={setImpProfSeq}
            label={<span className="text-xs">Поставить импортированные профили последовательно в очередь</span>}
          />
          {impProfSeq && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-200 mb-1">
                  Повторов каждого профиля
                </label>
                <Input
                  type="number"
                  min={1}
                  max={50}
                  value={impProfRepeat}
                  onChange={(e) => setImpProfRepeat(e.target.value)}
                  placeholder="1"
                  className="tabular-nums"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-200 mb-1">
                  Буфер между запусками (мин)
                </label>
                <Input
                  type="number"
                  min={5}
                  value={impProfGap}
                  onChange={(e) => setImpProfGap(Number(e.target.value) || 5)}
                  className="tabular-nums"
                />
              </div>
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="outline" size="sm" onClick={() => setImpProfOpen(false)}>
              Отмена
            </Button>
            <Button type="submit" size="sm">
              Импортировать профили
            </Button>
          </div>
        </form>
      </Modal>

      {/* Импорт защит Guards (JSON) */}
      <Modal
        open={impGuardsOpen}
        onClose={() => setImpGuardsOpen(false)}
        title="Импорт правил Guards (JSON)"
        maxWidth="max-w-xl"
      >
        <form
          className="space-y-3 text-xs"
          onSubmit={async (e) => {
            e.preventDefault();
            let parsed: any;
            try {
              parsed = JSON.parse(impGuardsJson);
            } catch {
              toast.error('Некорректный формат JSON');
              return;
            }
            const list = Array.isArray(parsed) ? parsed : [parsed];
            if (list.length === 0) {
              toast.error('JSON не содержит правил Guards');
              return;
            }
            setImportingGuards(true);
            try {
              let created = 0;
              const fallbackCredId = sshCredentials[0]?.id ? Number(sshCredentials[0].id) : 0;
              for (const raw of list) {
                if (!raw || !raw.name || !raw.promql) continue;
                await apiFetch('/api/v1/schedule/guards', {
                  method: 'POST',
                  body: {
                    id: null,
                    name: String(raw.name),
                    enabled: raw.enabled !== false,
                    promql: String(raw.promql),
                    promSourceId: raw.promSourceId ? Number(raw.promSourceId) : null,
                    cmp: raw.cmp || 'GT',
                    threshold: Number.isFinite(Number(raw.threshold)) ? Number(raw.threshold) : 80,
                    unit: raw.unit ?? '%',
                    runWhen: raw.runWhen || 'BEFORE_START',
                    sshHost: raw.sshHost || generators[0]?.host || '127.0.0.1:22',
                    sshPort: Number(raw.sshPort || 22),
                    sshCredentialId: raw.sshCredentialId ? Number(raw.sshCredentialId) : fallbackCredId,
                    useSudo: Boolean(raw.useSudo),
                    script: String(raw.script || 'echo ok'),
                    timeoutSec: Number(raw.timeoutSec || 60),
                    cooldownSec: Number(raw.cooldownSec ?? 60),
                    blockOnFail: raw.blockOnFail !== false,
                  },
                });
                created += 1;
              }
              if (created === 0) {
                toast.error('Не найдено валидных правил с полями name и promql');
                return;
              }
              toast.success(`Импортировано правил Guards: ${created}`);
              setImpGuardsOpen(false);
              setImpGuardsJson('');
              setViewTab('guards');
              refresh();
            } catch (err: any) {
              toast.error(err?.message || 'Ошибка импорта правил Guards');
            } finally {
              setImportingGuards(false);
            }
          }}
        >
          <div className="flex items-center justify-between">
            <span className="font-medium text-slate-700 dark:text-slate-200">Массив правил Guards JSON</span>
            <label className="inline-flex items-center gap-1 text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer font-medium">
              <FileUp className="h-3.5 w-3.5" />
              <span>Загрузить .json</span>
              <input
                type="file"
                accept=".json,application/json"
                className="hidden"
                onChange={(e) => {
                  handleLoadFileIntoState(e.target.files?.[0], setImpGuardsJson);
                  e.target.value = '';
                }}
              />
            </label>
          </div>
          <Textarea
            rows={8}
            required
            value={impGuardsJson}
            onChange={(e) => setImpGuardsJson(e.target.value)}
            placeholder='[{"name": "Диск генератора", "promql": "...", "cmp": "GT", "threshold": 85, "unit": "%"}]'
            className="font-mono text-xs"
          />
          <div className="flex justify-end gap-2">
            <Button variant="outline" size="sm" onClick={() => setImpGuardsOpen(false)} disabled={importingGuards}>
              Отмена
            </Button>
            <Button type="submit" size="sm" loading={importingGuards}>
              Импортировать
            </Button>
          </div>
        </form>
      </Modal>

      {/* Модалка правила Guard с редактором PromQL */}
      <Modal
        open={!!guardModal}
        onClose={() => setGuardModal(null)}
        title={guardModal?.id ? 'Редактировать защиту (Guard)' : 'Новая предстартовая защита (Guard)'}
        maxWidth="max-w-2xl"
      >
        {guardModal && (
          <form
            className="space-y-3 text-xs"
            onSubmit={async (e) => {
              e.preventDefault();
              if (!guardModal.promql?.trim()) {
                toast.error('Введите выражение PromQL');
                return;
              }
              try {
                await apiFetch('/api/v1/schedule/guards', {
                  method: 'POST',
                  body: {
                    ...guardModal,
                    sshCredentialId: Number(guardModal.sshCredentialId),
                  },
                });
                setGuardModal(null);
                refresh();
                toast.success('Правило сохранено');
              } catch (err: any) {
                toast.error(err.message);
              }
            }}
          >
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-200 mb-1">Название *</label>
                <Input
                  required
                  value={guardModal.name}
                  onChange={(e) => setGuardModal({ ...guardModal, name: e.target.value })}
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-200 mb-1">Этап проверки</label>
                <Select
                  value={guardModal.runWhen}
                  onChange={(e) => setGuardModal({ ...guardModal, runWhen: e.target.value })}
                >
                  <option value="BEFORE_START">Перед стартом теста</option>
                  <option value="AFTER_RUN">После завершения теста</option>
                  <option value="BOTH">До и после теста</option>
                </Select>
              </div>
            </div>

            <div>
              <div className="flex justify-between mb-1">
                <label className="font-medium text-slate-700 dark:text-slate-200">PromQL запрос *</label>
                <button
                  type="button"
                  disabled={testingGuard || !guardModal.promql?.trim()}
                  onClick={() => void runGuardPromqlTest()}
                  className="text-indigo-600 dark:text-indigo-400 hover:underline disabled:opacity-40 cursor-pointer"
                >
                  Проверить с порогом Guard
                </button>
              </div>
              <PromqlEditor
                rows={2}
                value={guardModal.promql || ''}
                onChange={(val) => setGuardModal({ ...guardModal, promql: val })}
                sourceId={guardModal.promSourceId ?? null}
                onSourceChange={(sid) => {
                  setPromTestRes(null);
                  setGuardModal({ ...guardModal, promSourceId: sid });
                }}
                allowMacros={false}
                showToolbar={true}
                showTestButton={true}
                placeholder='100 * (1 - node_filesystem_avail_bytes{mountpoint="/"} / node_filesystem_size_bytes{mountpoint="/"})'
              />
              {promTestRes && (
                <div
                  className={cn(
                    'mt-1.5 rounded-lg border p-2 text-[11px]',
                    promTestRes.ok
                      ? 'border-slate-200 bg-slate-50 text-slate-800 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-200'
                      : 'border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-500/35 dark:bg-rose-500/15 dark:text-rose-200'
                  )}
                >
                  {promTestRes.ok ? (
                    promTestRes.message
                  ) : (
                    <span>{promTestRes.error || promTestRes.message || 'Ошибка проверки PromQL'}</span>
                  )}
                </div>
              )}
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-200 mb-1">Условие</label>
                <Select value={guardModal.cmp} onChange={(e) => setGuardModal({ ...guardModal, cmp: e.target.value })}>
                  <option value="GT">&gt; (выше)</option>
                  <option value="GTE">≥ (не ниже)</option>
                  <option value="LT">&lt; (ниже)</option>
                  <option value="LTE">≤ (не выше)</option>
                </Select>
              </div>
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-200 mb-1">Порог</label>
                <Input
                  type="number"
                  step="any"
                  value={guardModal.threshold}
                  onChange={(e) => setGuardModal({ ...guardModal, threshold: Number(e.target.value) })}
                  className="tabular-nums"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-200 mb-1">Ед. изм.</label>
                <Input
                  value={guardModal.unit}
                  onChange={(e) => setGuardModal({ ...guardModal, unit: e.target.value })}
                />
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div className="col-span-2">
                <label className="block font-medium text-slate-700 dark:text-slate-200 mb-1">
                  SSH хосты (через запятую) *
                </label>
                <Input
                  required
                  value={guardModal.sshHost}
                  onChange={(e) => setGuardModal({ ...guardModal, sshHost: e.target.value })}
                  placeholder="10.0.0.10:22, 10.0.0.11:22"
                />
                {generators.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1 mt-1">
                    <span className="text-[10px] text-slate-400">Генераторы:</span>
                    {generators.slice(0, 6).map((g: any) => (
                      <button
                        key={g.id}
                        type="button"
                        onClick={() => {
                          const addr = `${g.host}:${g.sshPort || 22}`;
                          const tokens = String(guardModal.sshHost || '')
                            .split(',')
                            .map((s) => s.trim())
                            .filter(Boolean);
                          const alreadyHas = tokens.some((tok) => {
                            if (tok === addr || tok === g.host) return true;
                            if (tok.startsWith('[') && tok.includes(']:')) {
                              return tok.slice(0, tok.lastIndexOf(':')).trim() === g.host;
                            }
                            const firstColon = tok.indexOf(':');
                            const lastColon = tok.lastIndexOf(':');
                            const tokHost =
                              firstColon > 0 && firstColon === lastColon ? tok.slice(0, firstColon).trim() : tok;
                            return tokHost === g.host;
                          });
                          if (!alreadyHas) {
                            setGuardModal({
                              ...guardModal,
                              sshHost: tokens.length > 0 ? `${tokens.join(', ')}, ${addr}` : addr,
                            });
                          }
                        }}
                        className="rounded border border-slate-200 bg-white dark:border-[#2d3a54] dark:bg-[#151d2c] px-1.5 py-0 text-[10px] text-slate-600 dark:text-slate-300 hover:border-indigo-300 hover:text-indigo-700 dark:hover:border-indigo-400 cursor-pointer"
                      >
                        + {g.name}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-200 mb-1">SSH-учётка *</label>
                <Select
                  required
                  value={guardModal.sshCredentialId}
                  onChange={(e) => setGuardModal({ ...guardModal, sshCredentialId: e.target.value })}
                >
                  <option value="">— выберите —</option>
                  {sshCredentials.map((c: any) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </Select>
              </div>
            </div>

            <div>
              <div className="flex justify-between mb-1">
                <label className="font-medium text-slate-700 dark:text-slate-200">
                  SSH-скрипт при срабатывании порога *
                </label>
                <button
                  type="button"
                  disabled={testingGuard}
                  onClick={() => void runGuardSshTest()}
                  className="text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                >
                  Тест SSH
                </button>
              </div>
              <Textarea
                rows={4}
                required
                value={guardModal.script}
                onChange={(e) => setGuardModal({ ...guardModal, script: e.target.value })}
                className="font-mono text-xs"
              />
              {sshTestRes && (
                <div className="mt-1.5 space-y-1.5">
                  {(sshTestRes.error || sshTestRes.message) && (
                    <div
                      className={cn(
                        'rounded-lg border px-2.5 py-1.5 text-[11px]',
                        sshTestRes.ok
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-500/35 dark:bg-emerald-500/15 dark:text-emerald-200'
                          : 'border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-500/35 dark:bg-rose-500/15 dark:text-rose-200'
                      )}
                    >
                      {sshTestRes.ok ? sshTestRes.message : sshTestRes.error || sshTestRes.message}
                      {sshTestRes.exitCode != null && ` (код выхода: ${sshTestRes.exitCode})`}
                    </div>
                  )}
                  {(sshTestRes.stdout || sshTestRes.stderr) && (
                    <pre className="rounded bg-slate-900 text-slate-100 p-2 text-[11px] max-h-36 overflow-auto whitespace-pre-wrap">
                      {[sshTestRes.stdout, sshTestRes.stderr].filter(Boolean).join('\n')}
                    </pre>
                  )}
                </div>
              )}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-200 mb-1">Таймаут SSH (сек)</label>
                <Input
                  type="number"
                  min={5}
                  value={guardModal.timeoutSec ?? 60}
                  onChange={(e) => setGuardModal({ ...guardModal, timeoutSec: Number(e.target.value) || 60 })}
                  className="tabular-nums"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-200 mb-1">Кулдаун SSH (сек)</label>
                <Input
                  type="number"
                  min={0}
                  value={guardModal.cooldownSec ?? 60}
                  onChange={(e) => setGuardModal({ ...guardModal, cooldownSec: Number(e.target.value) || 0 })}
                  className="tabular-nums"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-4">
              <Switch
                checked={guardModal.enabled !== false}
                onChange={(v) => setGuardModal({ ...guardModal, enabled: v })}
                label={<span className="text-xs">Правило активно</span>}
              />
              <Switch
                checked={!!guardModal.useSudo}
                onChange={(v) => setGuardModal({ ...guardModal, useSudo: v })}
                label={<span className="text-xs">Через sudo</span>}
              />
              <Switch
                checked={!!guardModal.blockOnFail}
                onChange={(v) => setGuardModal({ ...guardModal, blockOnFail: v })}
                label={<span className="text-xs">Блокировать старт при ошибке</span>}
              />
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <Button variant="outline" size="sm" onClick={() => setGuardModal(null)}>
                Отмена
              </Button>
              <Button type="submit" size="sm">
                Сохранить правило
              </Button>
            </div>
          </form>
        )}
      </Modal>

      <HostKeyConfirmModal
        prompt={hostKeyPrompt}
        onClose={() => setHostKeyPrompt(null)}
        onUpdatePrompt={(next) => setHostKeyPrompt(next)}
        onConfirmed={() => {
          toast.success('SSH-ключ хоста подтверждён — повторяем проверку SSH…');
          void runGuardSshTest();
        }}
      />

      {/* Пакетная цепочка запусков */}
      <BatchScheduleModal
        open={batchOpen}
        onClose={() => setBatchOpen(false)}
        defaultScriptId={batchDefaultScriptId}
        preloadedScripts={scripts}
        preloadedGenerators={generators}
        preloadedQueueItems={items}
        preloadedActiveRuns={activeRuns}
        onScheduled={() => {
          refresh();
          qc.invalidateQueries({ queryKey: ['schedule-catalog-for-batch'] });
        }}
      />
    </div>
  );
}
