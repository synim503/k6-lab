import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  CalendarClock,
  Check,
  Clock,
  Copy,
  Folder,
  GripVertical,
  Plus,
  RotateCcw,
  Search,
  Server,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/lib/api';
import {
  Badge,
  Button,
  Input,
  Modal,
  SegmentedControl,
  Select,
  StatusDot,
  Switch,
} from '@/components/ui/primitives';
import { cn, fmtClockTime, fmtDurationSec, fmtShortDate, naturalCompare, sortProfilesSmart } from '@/lib/utils';

export interface BatchCatalogProfile {
  id: number;
  name: string;
  folder?: string | null;
  durationSec?: number | null;
  generatorCount?: number | null;
  valid?: boolean;
  opsCount?: number;
}

export interface BatchCatalogScript {
  id: number;
  name: string;
  generatorCount?: number | null;
  baseOk?: boolean;
  baseDurationSec?: number | null;
  profiles?: BatchCatalogProfile[];
}

export interface BatchInitialSelection {
  scriptId: number;
  profileId: number | null;
  repeatCount?: number;
}

interface QueuedBatchEntry {
  uid: string;
  scriptId: number;
  scriptName: string;
  profileId: number | null;
  profileName: string;
  folder: string;
  durationSec: number;
  generatorCount: number;
  repeatCount: number;
  valid: boolean;
}

export interface BatchScheduleModalProps {
  open: boolean;
  onClose: () => void;
  onScheduled?: (res: any) => void;
  defaultScriptId?: number | null;
  initialItems?: BatchInitialSelection[];
  preloadedScripts?: BatchCatalogScript[];
  preloadedGenerators?: any[];
  preloadedQueueItems?: any[];
  preloadedActiveRuns?: any[];
}

type PlacementMode = 'BACK' | 'FRONT' | 'AUTO' | 'AT_TIME';
type GeneratorOverrideMode = 'profile' | 'count' | 'specific';

const PLACEMENT_OPTIONS: { value: PlacementMode; label: string }[] = [
  { value: 'BACK', label: 'В конец' },
  { value: 'FRONT', label: 'В начало' },
  { value: 'AUTO', label: 'Авто-окно' },
  { value: 'AT_TIME', label: 'Ко времени' },
];

const GEN_MODE_OPTIONS: { value: GeneratorOverrideMode; label: string }[] = [
  { value: 'profile', label: 'По профилю' },
  { value: 'count', label: 'Количество' },
  { value: 'specific', label: 'Серверы' },
];

function toLocalInputValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function buildPresetLocalTime(hour: number, minute = 0, forceTomorrow = false): string {
  const now = new Date();
  const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
  if (forceTomorrow || target.getTime() <= now.getTime() + 90_000) {
    target.setDate(target.getDate() + 1);
  }
  return toLocalInputValue(target);
}

function buildRelativeLocalTime(offsetMinutes: number): string {
  const target = new Date(Date.now() + offsetMinutes * 60_000);
  target.setSeconds(0, 0);
  return toLocalInputValue(target);
}

type QuickBatchTimeChip = 'after_queue' | '+10m' | '+60m' | '22:00' | '00:00' | '09:00';

let uidCounter = 1;
function nextUid(): string {
  uidCounter += 1;
  return `bq-${Date.now()}-${uidCounter}`;
}

function makeEntryFromProfile(sc: BatchCatalogScript, p: BatchCatalogProfile): QueuedBatchEntry {
  return {
    uid: nextUid(),
    scriptId: sc.id,
    scriptName: sc.name,
    profileId: p.id,
    profileName: p.name,
    folder: p.folder || '',
    durationSec: p.durationSec && p.durationSec > 0 ? p.durationSec : 1800,
    generatorCount: Math.max(1, p.generatorCount || sc.generatorCount || 1),
    repeatCount: 1,
    valid: p.valid !== false,
  };
}

interface CatalogProfileRowProps {
  profile: BatchCatalogProfile;
  index: number;
  firstOrder: number | null;
  totalRuns: number;
  showFolder: boolean;
  onToggle: (profile: BatchCatalogProfile, index: number, shiftKey: boolean) => void;
}

const CatalogProfileRow = React.memo(function CatalogProfileRow({
  profile: p,
  index: idx,
  firstOrder,
  totalRuns,
  showFolder,
  onToggle,
}: CatalogProfileRowProps) {
  const isAdded = firstOrder !== null;
  const broken = p.valid === false;

  return (
    <div
      onClick={(e) => onToggle(p, idx, e.shiftKey)}
      className={cn(
        'px-3 py-1.5 flex items-center justify-between gap-2 transition-colors select-none',
        broken
          ? 'opacity-50 cursor-not-allowed bg-rose-50/30 dark:bg-rose-950/15'
          : 'cursor-pointer',
        !broken && isAdded
          ? 'bg-indigo-50/80 hover:bg-indigo-100/60 dark:bg-indigo-500/15 dark:hover:bg-indigo-500/25'
          : !broken && 'hover:bg-slate-50 dark:hover:bg-[#161f30]'
      )}
    >
      <div className="flex items-center gap-2 min-w-0">
        <div
          className={cn(
            'h-4.5 min-w-4.5 px-1 rounded flex items-center justify-center border text-[10px] font-mono font-bold shrink-0 tabular-nums',
            isAdded
              ? 'bg-indigo-600 border-indigo-600 text-white dark:bg-indigo-500 dark:border-indigo-400'
              : 'border-slate-300 bg-white dark:border-[#344466] dark:bg-[#0b0f18]'
          )}
        >
          {isAdded
            ? totalRuns > 1
              ? `#${firstOrder}·×${totalRuns}`
              : `#${firstOrder}`
            : ''}
        </div>
        <div className="min-w-0 flex items-center gap-1.5">
          <span className="font-medium text-slate-900 dark:text-slate-100 truncate">{p.name}</span>
          {showFolder && p.folder && (
            <span className="inline-flex items-center gap-0.5 rounded bg-slate-100 dark:bg-[#1e283d] px-1.5 py-0.2 text-[10px] text-slate-500 dark:text-slate-400 shrink-0">
              {p.folder}
            </span>
          )}
          {broken && <Badge variant="danger">Ошибка</Badge>}
        </div>
      </div>

      <div className="flex items-center gap-1.5 shrink-0 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
        {p.generatorCount && p.generatorCount > 1 ? (
          <span className="text-[10px] px-1.5 py-0.2 rounded bg-slate-100 dark:bg-[#1c263a]">
            ×{p.generatorCount}
          </span>
        ) : null}
        <span className="font-mono w-13 text-right">
          {p.durationSec && p.durationSec > 0 ? fmtDurationSec(p.durationSec) : '—'}
        </span>
      </div>
    </div>
  );
});

interface QueueStepRowProps {
  item: QueuedBatchEntry;
  index: number;
  isFirst: boolean;
  isLast: boolean;
  startMs: number | null;
  endMs: number | null;
  orderStart: number;
  orderEnd: number;
  multiScriptInQueue: boolean;
  isDragHighlight: boolean;
  onDragStartIdx: (idx: number) => void;
  onDragOverIdx: (idx: number) => void;
  onDropIdx: (idx: number) => void;
  onDragEndRow: () => void;
  onUpdateRepeat: (uid: string, nextRepeat: number) => void;
  onDuplicate: (idx: number) => void;
  onMove: (idx: number, delta: number) => void;
  onRemove: (uid: string) => void;
}

const QueueStepRow = React.memo(function QueueStepRow({
  item,
  index: idx,
  isFirst,
  isLast,
  startMs,
  endMs,
  orderStart,
  orderEnd,
  multiScriptInQueue,
  isDragHighlight,
  onDragStartIdx,
  onDragOverIdx,
  onDropIdx,
  onDragEndRow,
  onUpdateRepeat,
  onDuplicate,
  onMove,
  onRemove,
}: QueueStepRowProps) {
  const orderLabel = orderStart !== orderEnd ? `${orderStart}–${orderEnd}` : String(orderStart);

  return (
    <tr
      draggable
      onDragStart={() => onDragStartIdx(idx)}
      onDragOver={(e) => {
        e.preventDefault();
        onDragOverIdx(idx);
      }}
      onDrop={(e) => {
        e.preventDefault();
        onDropIdx(idx);
      }}
      onDragEnd={onDragEndRow}
      className={cn(
        'transition-colors hover:bg-slate-50/80 dark:hover:bg-[#161f30]',
        isDragHighlight && 'bg-indigo-50/60 dark:bg-indigo-500/15 ring-1 ring-inset ring-indigo-500',
        !item.valid && 'bg-rose-50/60 dark:bg-rose-950/25'
      )}
    >
      <td className="py-2 pl-2.5 pr-2 whitespace-nowrap">
        <div className="flex items-center gap-1.5">
          <span
            className="text-slate-300 hover:text-slate-500 dark:text-slate-600 dark:hover:text-slate-300 cursor-grab active:cursor-grabbing"
            title="Перетащить шаг"
          >
            <GripVertical className="h-3.5 w-3.5" />
          </span>
          <span className="inline-flex items-center justify-center min-w-5 h-4.5 px-1 rounded bg-slate-100 dark:bg-[#1e283d] font-mono text-[10px] font-semibold text-slate-700 dark:text-slate-200 tabular-nums">
            {orderLabel}
          </span>
        </div>
      </td>

      <td className="py-2 px-2 max-w-[210px]">
        <div className="flex items-center gap-1.5 min-w-0">
          {multiScriptInQueue && (
            <span className="px-1.5 py-0.2 rounded bg-indigo-50 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-200 text-[10px] font-medium shrink-0">
              {item.scriptName}
            </span>
          )}
          <span className="font-medium text-slate-900 dark:text-slate-100 truncate">
            {item.profileName}
          </span>
          {!item.valid && <Badge variant="danger">Ошибка</Badge>}
        </div>
        {item.folder && (
          <div className="text-[10px] text-slate-400 dark:text-slate-500 truncate">
            {item.folder}
          </div>
        )}
      </td>

      <td className="py-2 px-2 whitespace-nowrap font-mono text-[11px] text-indigo-700 dark:text-indigo-300 tabular-nums">
        {startMs != null && endMs != null ? `${fmtClockTime(startMs)}–${fmtClockTime(endMs)}` : '—'}
      </td>

      <td className="py-2 px-2 text-right whitespace-nowrap font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
        {fmtDurationSec(item.durationSec)}
      </td>

      <td className="py-2 px-2 text-center whitespace-nowrap">
        <div className="inline-flex items-center rounded-md border border-slate-200 dark:border-[#2d3a54] bg-slate-50 dark:bg-[#0b0f18] tabular-nums">
          <button
            type="button"
            onClick={() => onUpdateRepeat(item.uid, item.repeatCount - 1)}
            disabled={item.repeatCount <= 1}
            className="px-1.5 py-0.5 text-slate-500 hover:text-slate-900 dark:hover:text-white disabled:opacity-30 cursor-pointer"
          >
            −
          </button>
          <span
            className={cn(
              'px-1 text-[11px] font-mono font-semibold',
              item.repeatCount > 1
                ? 'text-indigo-600 dark:text-indigo-400'
                : 'text-slate-600 dark:text-slate-300'
            )}
          >
            {item.repeatCount}×
          </span>
          <button
            type="button"
            onClick={() => onUpdateRepeat(item.uid, item.repeatCount + 1)}
            className="px-1.5 py-0.5 text-slate-500 hover:text-slate-900 dark:hover:text-white cursor-pointer"
          >
            +
          </button>
        </div>
      </td>

      <td className="py-2 pl-2 pr-2.5 text-right whitespace-nowrap">
        <div className="inline-flex items-center gap-1">
          <button
            type="button"
            onClick={() => onDuplicate(idx)}
            title="Дублировать шаг в цепочке"
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border border-slate-200 bg-slate-50 text-[11px] font-medium text-slate-700 hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-200 dark:hover:border-indigo-400/50 dark:hover:bg-indigo-500/20 dark:hover:text-indigo-200 transition-colors cursor-pointer"
          >
            <Copy className="h-3 w-3" />
            <span>Дублировать шаг</span>
          </button>
          <button
            type="button"
            onClick={() => onMove(idx, -1)}
            disabled={isFirst}
            title="Переместить шаг выше"
            className="p-1 rounded text-slate-400 hover:text-slate-700 hover:bg-slate-100 dark:hover:bg-[#1e283d] dark:hover:text-slate-100 disabled:opacity-25 cursor-pointer"
          >
            <ArrowUp className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={() => onMove(idx, 1)}
            disabled={isLast}
            title="Переместить шаг ниже"
            className="p-1 rounded text-slate-400 hover:text-slate-700 hover:bg-slate-100 dark:hover:bg-[#1e283d] dark:hover:text-slate-100 disabled:opacity-25 cursor-pointer"
          >
            <ArrowDown className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={() => onRemove(item.uid)}
            title="Удалить шаг"
            className="p-1 rounded text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/20 dark:hover:text-rose-300 cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </td>
    </tr>
  );
});

function BatchScheduleModalInner({
  open,
  onClose,
  onScheduled,
  defaultScriptId,
  initialItems,
  preloadedScripts,
  preloadedGenerators,
  preloadedQueueItems,
  preloadedActiveRuns,
}: BatchScheduleModalProps) {
  const hasPreloadedSchedule =
    Array.isArray(preloadedScripts) &&
    preloadedScripts.length > 0 &&
    preloadedQueueItems !== undefined &&
    preloadedActiveRuns !== undefined;

  const catalogQuery = useQuery({
    queryKey: ['schedule'],
    queryFn: ({ signal }) => apiFetch<any>('/api/v1/schedule', { signal }),
    enabled: open && !hasPreloadedSchedule,
    staleTime: 10_000,
  });
  const fetchedSchedule = catalogQuery.data;

  const scripts: BatchCatalogScript[] = useMemo(() => {
    const fromApi = fetchedSchedule?.scripts;
    if (Array.isArray(fromApi) && fromApi.length > 0) return fromApi;
    return preloadedScripts || [];
  }, [fetchedSchedule?.scripts, preloadedScripts]);

  const generators: any[] = useMemo(() => {
    const fromApi = fetchedSchedule?.generators;
    if (Array.isArray(fromApi) && fromApi.length > 0) return fromApi;
    return preloadedGenerators || [];
  }, [fetchedSchedule?.generators, preloadedGenerators]);

  const pendingQueueItems: any[] = useMemo(() => {
    const raw = fetchedSchedule?.items ?? preloadedQueueItems ?? [];
    return raw.filter((it: any) => it.pending);
  }, [fetchedSchedule?.items, preloadedQueueItems]);

  const activeRuns: any[] = useMemo(() => {
    return fetchedSchedule?.activeRuns ?? preloadedActiveRuns ?? [];
  }, [fetchedSchedule?.activeRuns, preloadedActiveRuns]);

  const [activeScriptId, setActiveScriptId] = useState<string>('');
  const [folderFilter, setFolderFilter] = useState<string>('__ALL__');
  const [search, setSearch] = useState<string>('');
  const deferredSearch = useDeferredValue(search);
  const [queue, setQueue] = useState<QueuedBatchEntry[]>([]);

  const [placement, setPlacement] = useState<PlacementMode>('BACK');
  const [customRunAt, setCustomRunAt] = useState<string>(() => buildPresetLocalTime(22, 0));
  const [activeTimeChip, setActiveTimeChip] = useState<QuickBatchTimeChip | null>('after_queue');
  const [gapMinutes, setGapMinutes] = useState<number>(5);
  const [shiftForward, setShiftForward] = useState<boolean>(true);

  const [showAdvanced, setShowAdvanced] = useState<boolean>(false);
  const [genMode, setGenMode] = useState<GeneratorOverrideMode>('profile');
  const [genCount, setGenCount] = useState<number>(1);
  const [selectedGenIds, setSelectedGenIds] = useState<number[]>([]);
  const [scalePct, setScalePct] = useState<number>(100);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);
  const dragIdxRef = useRef<number | null>(null);
  const lastClickedProfileIdxRef = useRef<number | null>(null);
  const initializedOpenRef = useRef<boolean>(false);
  const uiResetOpenRef = useRef<boolean>(false);

  useEffect(() => {
    if (!open) {
      initializedOpenRef.current = false;
      uiResetOpenRef.current = false;
      return;
    }
    if (initializedOpenRef.current || scripts.length === 0) {
      return;
    }

    if (!uiResetOpenRef.current) {
      uiResetOpenRef.current = true;
      setFolderFilter('__ALL__');
      setSearch('');
      setPlacement('BACK');
      setActiveTimeChip('after_queue');
      setGapMinutes(5);
      setShiftForward(true);
      setGenMode('profile');
      setSelectedGenIds([]);
      setScalePct(100);
      setShowAdvanced(false);
      setSubmitError(null);
      lastClickedProfileIdxRef.current = null;
    }

    const preferredScript =
      (defaultScriptId != null && scripts.find((s) => Number(s.id) === Number(defaultScriptId))) ||
      scripts.find((s) => (s.profiles?.length || 0) > 0) ||
      scripts[0];

    if (preferredScript) {
      setActiveScriptId(String(preferredScript.id));
      setGenCount(Math.max(1, preferredScript.generatorCount || 1));
    }

    let allInitialFound = true;
    if (initialItems && initialItems.length > 0) {
      const builtQueue: QueuedBatchEntry[] = [];
      for (const init of initialItems) {
        const sc = scripts.find((s) => Number(s.id) === Number(init.scriptId));
        if (!sc) {
          allInitialFound = false;
          continue;
        }
        if (init.profileId == null) {
          builtQueue.push({
            uid: nextUid(),
            scriptId: sc.id,
            scriptName: sc.name,
            profileId: null,
            profileName: 'Базовая нагрузка скрипта',
            folder: '',
            durationSec: sc.baseDurationSec && sc.baseDurationSec > 0 ? sc.baseDurationSec : 1800,
            generatorCount: Math.max(1, sc.generatorCount || 1),
            repeatCount: Math.max(1, init.repeatCount || 1),
            valid: sc.baseOk !== false,
          });
        } else {
          const pr = (sc.profiles || []).find((p) => Number(p.id) === Number(init.profileId));
          if (!pr) {
            allInitialFound = false;
            continue;
          }
          builtQueue.push({
            uid: nextUid(),
            scriptId: sc.id,
            scriptName: sc.name,
            profileId: pr.id,
            profileName: pr.name,
            folder: pr.folder || '',
            durationSec: pr.durationSec && pr.durationSec > 0 ? pr.durationSec : 1800,
            generatorCount: Math.max(1, pr.generatorCount || sc.generatorCount || 1),
            repeatCount: Math.max(1, init.repeatCount || 1),
            valid: pr.valid !== false,
          });
        }
      }
      setQueue(builtQueue);
    } else {
      setQueue([]);
    }

    const defaultScriptFound =
      defaultScriptId == null || scripts.some((s) => Number(s.id) === Number(defaultScriptId));

    if (!catalogQuery.isFetching || (allInitialFound && defaultScriptFound)) {
      initializedOpenRef.current = true;
    }
  }, [open, scripts, catalogQuery.isFetching, defaultScriptId, initialItems]);

  useEffect(() => {
    if (!open || scripts.length === 0) return;
    setQueue((prev) => {
      if (prev.length === 0) return prev;
      let changed = false;
      const next = prev.map((entry) => {
        const sc = scripts.find((s) => Number(s.id) === Number(entry.scriptId));
        if (!sc) return entry;
        if (entry.profileId == null) {
          const nextDur = sc.baseDurationSec && sc.baseDurationSec > 0 ? sc.baseDurationSec : entry.durationSec;
          const nextValid = sc.baseOk !== false;
          if (nextDur === entry.durationSec && nextValid === entry.valid) return entry;
          changed = true;
          return { ...entry, durationSec: nextDur, valid: nextValid };
        }
        const pr = (sc.profiles || []).find((p) => Number(p.id) === Number(entry.profileId));
        if (!pr) return entry;
        const nextName = pr.name;
        const nextFolder = pr.folder || '';
        const nextDur = pr.durationSec && pr.durationSec > 0 ? pr.durationSec : entry.durationSec;
        const nextGen = Math.max(1, pr.generatorCount || sc.generatorCount || 1);
        const nextValid = pr.valid !== false;
        if (
          nextName === entry.profileName &&
          nextFolder === entry.folder &&
          nextDur === entry.durationSec &&
          nextGen === entry.generatorCount &&
          nextValid === entry.valid
        ) {
          return entry;
        }
        changed = true;
        return {
          ...entry,
          profileName: nextName,
          folder: nextFolder,
          durationSec: nextDur,
          generatorCount: nextGen,
          valid: nextValid,
        };
      });
      return changed ? next : prev;
    });
  }, [open, scripts]);

  const currentScript = useMemo(
    () => scripts.find((s) => String(s.id) === String(activeScriptId)) || scripts[0] || null,
    [scripts, activeScriptId]
  );

  const sortedScriptProfiles = useMemo(() => {
    if (!currentScript?.profiles) return [];
    return sortProfilesSmart(currentScript.profiles);
  }, [currentScript]);

  const folderStats = useMemo(() => {
    const counts = new Map<string, number>();
    let rootCount = 0;
    for (const p of sortedScriptProfiles) {
      const f = (p.folder || '').trim();
      if (!f) rootCount += 1;
      else counts.set(f, (counts.get(f) || 0) + 1);
    }
    const folders = Array.from(counts.entries())
      .sort((a, b) => naturalCompare(a[0], b[0]))
      .map(([name, count]) => ({ name, count }));
    return { total: sortedScriptProfiles.length, rootCount, folders };
  }, [sortedScriptProfiles]);

  const visibleProfiles = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    return sortedScriptProfiles.filter((p) => {
      const f = (p.folder || '').trim();
      if (folderFilter === '__ROOT__' && f !== '') return false;
      if (folderFilter !== '__ALL__' && folderFilter !== '__ROOT__' && f !== folderFilter) return false;
      if (!q) return true;
      return p.name.toLowerCase().includes(q) || f.toLowerCase().includes(q);
    });
  }, [sortedScriptProfiles, folderFilter, deferredSearch]);

  const currentScriptRef = useRef<BatchCatalogScript | null>(currentScript);
  currentScriptRef.current = currentScript;
  const visibleProfilesRef = useRef<BatchCatalogProfile[]>(visibleProfiles);
  visibleProfilesRef.current = visibleProfiles;

  const queuedLookup = useMemo(() => {
    const map = new Map<string, { firstOrder: number; totalRuns: number }>();
    let runNumber = 0;
    for (const item of queue) {
      const key = `${item.scriptId}:${item.profileId ?? 'base'}`;
      runNumber += 1;
      const prev = map.get(key);
      if (prev) {
        prev.totalRuns += item.repeatCount;
      } else {
        map.set(key, { firstOrder: runNumber, totalRuns: item.repeatCount });
      }
      if (item.repeatCount > 1) {
        runNumber += item.repeatCount - 1;
      }
    }
    return map;
  }, [queue]);

  const addProfilesBulk = useCallback((profilesToAdd: BatchCatalogProfile[]) => {
    const sc = currentScriptRef.current;
    if (!sc) return;
    const validOnes = profilesToAdd.filter((p) => p.valid !== false);
    if (validOnes.length === 0) {
      toast.error('Нет готовых к запуску профилей');
      return;
    }
    setQueue((prev) => {
      const existingKeys = new Set(prev.map((e) => `${e.scriptId}:${e.profileId ?? 'base'}`));
      const fresh = validOnes.filter((p) => !existingKeys.has(`${sc.id}:${p.id}`));
      if (fresh.length === 0) return prev;
      return [...prev, ...fresh.map((p) => makeEntryFromProfile(sc, p))];
    });
  }, []);

  const handleToggleProfile = useCallback(
    (p: BatchCatalogProfile, idx: number, shiftKey: boolean) => {
      const sc = currentScriptRef.current;
      if (!sc) return;
      if (p.valid === false) {
        toast.error(`Профиль «${p.name}» содержит ошибки конфигурации`);
        return;
      }

      if (shiftKey && lastClickedProfileIdxRef.current != null && lastClickedProfileIdxRef.current !== idx) {
        const lo = Math.min(lastClickedProfileIdxRef.current, idx);
        const hi = Math.max(lastClickedProfileIdxRef.current, idx);
        const slice = visibleProfilesRef.current.slice(lo, hi + 1).filter((item) => item.valid !== false);
        lastClickedProfileIdxRef.current = idx;
        addProfilesBulk(slice);
        return;
      }

      lastClickedProfileIdxRef.current = idx;
      const key = `${sc.id}:${p.id}`;
      setQueue((prev) => {
        const exists = prev.some((e) => `${e.scriptId}:${e.profileId ?? 'base'}` === key);
        if (exists) {
          return prev.filter((e) => `${e.scriptId}:${e.profileId ?? 'base'}` !== key);
        }
        return [...prev, makeEntryFromProfile(sc, p)];
      });
    },
    [addProfilesBulk]
  );

  const handleToggleBaseLoad = useCallback(() => {
    const sc = currentScriptRef.current;
    if (!sc) return;
    const key = `${sc.id}:base`;
    setQueue((prev) => {
      const exists = prev.some((e) => `${e.scriptId}:${e.profileId ?? 'base'}` === key);
      if (exists) {
        return prev.filter((e) => `${e.scriptId}:${e.profileId ?? 'base'}` !== key);
      }
      return [
        ...prev,
        {
          uid: nextUid(),
          scriptId: sc.id,
          scriptName: sc.name,
          profileId: null,
          profileName: 'Базовая нагрузка скрипта',
          folder: '',
          durationSec: sc.baseDurationSec && sc.baseDurationSec > 0 ? sc.baseDurationSec : 1800,
          generatorCount: Math.max(1, sc.generatorCount || 1),
          repeatCount: 1,
          valid: sc.baseOk !== false,
        },
      ];
    });
  }, []);

  const moveItem = useCallback((idx: number, delta: number) => {
    setQueue((prev) => {
      const target = idx + delta;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const [moved] = copy.splice(idx, 1);
      copy.splice(target, 0, moved);
      return copy;
    });
  }, []);

  const sortQueueNatural = useCallback(() => {
    setQueue((prev) =>
      [...prev].sort((a, b) => {
        if (a.scriptId !== b.scriptId) return naturalCompare(a.scriptName, b.scriptName);
        const fa = (a.folder || '').trim();
        const fb = (b.folder || '').trim();
        if (Boolean(fa) !== Boolean(fb)) return fa ? 1 : -1;
        const fc = naturalCompare(fa, fb);
        if (fc !== 0) return fc;
        return naturalCompare(a.profileName, b.profileName);
      })
    );
  }, []);

  const reverseQueue = useCallback(() => {
    setQueue((prev) => [...prev].reverse());
  }, []);

  const updateRepeat = useCallback((uid: string, nextRepeat: number) => {
    const clamped = Math.max(1, Math.min(20, nextRepeat));
    setQueue((prev) => prev.map((it) => (it.uid === uid ? { ...it, repeatCount: clamped } : it)));
  }, []);

  const duplicateEntry = useCallback((idx: number) => {
    setSubmitError(null);
    setQueue((prev) => {
      const src = prev[idx];
      if (!src) return prev;
      const copy = [...prev];
      copy.splice(idx + 1, 0, { ...src, uid: nextUid(), repeatCount: 1 });
      return copy;
    });
  }, []);

  const removeEntry = useCallback((uid: string) => {
    setSubmitError(null);
    setQueue((prev) => prev.filter((x) => x.uid !== uid));
  }, []);

  const handleRowDragStart = useCallback((idx: number) => {
    dragIdxRef.current = idx;
    setDragIdx(idx);
  }, []);

  const handleRowDragOver = useCallback((idx: number) => {
    setDragOverIdx((prev) => (prev === idx ? prev : idx));
  }, []);

  const handleRowDrop = useCallback((targetIdx: number) => {
    const fromIdx = dragIdxRef.current;
    if (fromIdx != null && fromIdx !== targetIdx) {
      setQueue((prev) => {
        if (fromIdx < 0 || fromIdx >= prev.length || targetIdx < 0 || targetIdx >= prev.length) return prev;
        const copy = [...prev];
        const [moved] = copy.splice(fromIdx, 1);
        copy.splice(targetIdx, 0, moved);
        return copy;
      });
    }
    dragIdxRef.current = null;
    setDragIdx(null);
    setDragOverIdx(null);
  }, []);

  const handleRowDragEnd = useCallback(() => {
    dragIdxRef.current = null;
    setDragIdx(null);
    setDragOverIdx(null);
  }, []);

  const applyBatchQuickPreset = useCallback((chip: QuickBatchTimeChip) => {
    setSubmitError(null);
    setActiveTimeChip(chip);
    if (chip === 'after_queue') {
      setPlacement('BACK');
      return;
    }
    setPlacement('AT_TIME');
    if (chip === '+10m') {
      setCustomRunAt(buildRelativeLocalTime(10));
    } else if (chip === '+60m') {
      setCustomRunAt(buildRelativeLocalTime(60));
    } else if (chip === '22:00') {
      setCustomRunAt(buildPresetLocalTime(22, 0));
    } else if (chip === '00:00') {
      setCustomRunAt(buildPresetLocalTime(0, 0));
    } else if (chip === '09:00') {
      setCustomRunAt(buildPresetLocalTime(9, 0, true));
    }
  }, []);

  // Статический расчёт занятости активными и стоящими в очереди прогонами (не зависит от редактирования шагов цепочки)
  const activeOccupancy = useMemo(() => {
    const nowMs = Date.now();
    const minLeadMs = nowMs + 60_000;
    let activeEndMs = minLeadMs;

    const inFlightRuns: any[] = [];
    const queuedRuns: any[] = [];
    for (const r of activeRuns) {
      if (!r) continue;
      if (String(r.status || '').toUpperCase() === 'QUEUED') {
        queuedRuns.push(r);
      } else {
        inFlightRuns.push(r);
      }
    }

    for (const r of inFlightRuns) {
      const rawStart = r.startedAt || r.plannedStartAt;
      const parsedStart = rawStart ? Date.parse(rawStart) : NaN;
      const started = Number.isFinite(parsedStart) ? parsedStart : nowMs;
      const rawDur = Number(r.totalSec ?? r.totalDurationSec ?? r.durationSec ?? 600);
      const totalSec = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 600;
      const estEnd = Math.max(nowMs + 30_000, started + totalSec * 1000) + 300_000;
      if (estEnd > activeEndMs) activeEndMs = estEnd;
    }

    if (queuedRuns.length > 0) {
      queuedRuns.sort((a, b) => {
        const ta = a?.queuedAt ? Date.parse(a.queuedAt) : NaN;
        const tb = b?.queuedAt ? Date.parse(b.queuedAt) : NaN;
        if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
        return (Number(a?.id) || 0) - (Number(b?.id) || 0);
      });
      for (const r of queuedRuns) {
        const plannedMs = r.plannedStartAt ? Date.parse(r.plannedStartAt) : NaN;
        const qStart = Number.isFinite(plannedMs) && plannedMs > activeEndMs ? plannedMs : activeEndMs;
        const rawDur = Number(r.totalSec ?? r.totalDurationSec ?? r.durationSec ?? 600);
        const totalSec = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 600;
        activeEndMs = Math.max(nowMs + 30_000, qStart + totalSec * 1000) + 300_000;
      }
    }

    return { nowMs, minLeadMs, activeEndMs };
  }, [activeRuns]);

  const parsedPendingQueue = useMemo(() => {
    return pendingQueueItems.map((it) => ({
      runAtMs: it.runAt ? Date.parse(it.runAt) : NaN,
      durMs: Number(it.durationSec || 1800) * 1000,
    }));
  }, [pendingQueueItems]);

  const chainStartInfo = useMemo(() => {
    const nowMs = Date.now();
    const minLeadMs = Math.max(activeOccupancy.minLeadMs, nowMs + 60_000);
    const activeEndMs = Math.max(minLeadMs, activeOccupancy.activeEndMs);
    const pauseMs = Math.max(5, gapMinutes || 5) * 60_000;

    let queueTailMs = activeEndMs;
    for (const it of parsedPendingQueue) {
      const runAtMs = Number.isFinite(it.runAtMs) ? it.runAtMs : minLeadMs;
      const endWithPause = runAtMs + it.durMs + pauseMs;
      if (endWithPause > queueTailMs) queueTailMs = endWithPause;
    }

    let startMs = minLeadMs;
    let contextHint = '';
    if (placement === 'BACK') {
      startMs = queueTailMs;
      contextHint =
        parsedPendingQueue.length > 0
          ? `После ${parsedPendingQueue.length} зап. в очереди`
          : activeRuns.length > 0
            ? 'После активного прогона'
            : 'Очередь свободна';
    } else if (placement === 'FRONT') {
      startMs = activeEndMs;
      contextHint =
        parsedPendingQueue.length > 0
          ? `Первым (сдвинет ${parsedPendingQueue.length})`
          : 'Первым в очередь';
    } else if (placement === 'AUTO') {
      startMs = activeRuns.length > 0 ? activeEndMs : minLeadMs;
      contextHint = 'Ближайшее свободное окно';
    } else if (placement === 'AT_TIME') {
      const parsed = customRunAt ? new Date(customRunAt).getTime() : NaN;
      startMs = Number.isFinite(parsed) ? Math.max(minLeadMs, parsed) : minLeadMs;
      contextHint = 'Фиксированный старт';
    }

    return { startMs, pauseMs, contextHint };
  }, [activeOccupancy, parsedPendingQueue, activeRuns.length, gapMinutes, placement, customRunAt]);

  const timelinePreview = useMemo(() => {
    const { startMs, pauseMs, contextHint } = chainStartInfo;
    let cursorMs = startMs;
    let totalPureSec = 0;
    let totalRunsCount = 0;

    const rows = queue.map((entry) => {
      const entryStartMs = cursorMs;
      const reps = Math.max(1, entry.repeatCount);
      const singleDurMs = Math.max(1, entry.durationSec) * 1000;
      let subCursor = entryStartMs;
      for (let r = 0; r < reps; r += 1) {
        totalRunsCount += 1;
        totalPureSec += entry.durationSec;
        subCursor += singleDurMs;
        if (r < reps - 1) {
          subCursor += pauseMs;
        }
      }
      const entryEndMs = subCursor;
      cursorMs = entryEndMs + pauseMs;
      return {
        uid: entry.uid,
        startMs: entryStartMs,
        endMs: entryEndMs,
        orderStart: totalRunsCount - reps + 1,
        orderEnd: totalRunsCount,
      };
    });

    const finishMs = rows.length > 0 ? rows[rows.length - 1].endMs : startMs;
    const totalWallSec = rows.length > 0 ? Math.max(0, Math.round((finishMs - startMs) / 1000)) : 0;

    return {
      startMs,
      finishMs,
      totalPureSec,
      totalWallSec,
      totalRunsCount,
      contextHint,
      byUid: new Map(rows.map((r) => [r.uid, r])),
    };
  }, [queue, chainStartInfo]);

  const multiScriptInQueue = useMemo(() => {
    const ids = new Set(queue.map((q) => q.scriptId));
    return ids.size > 1;
  }, [queue]);

  const hasInvalidInQueue = useMemo(() => queue.some((q) => !q.valid), [queue]);
  const isQueuePaused = Boolean(fetchedSchedule?.paused);

  const handleSubmit = async () => {
    setSubmitError(null);
    if (queue.length === 0) {
      const msg = 'Добавьте хотя бы один профиль в цепочку';
      setSubmitError(msg);
      toast.error(msg);
      return;
    }
    if (hasInvalidInQueue) {
      const msg = 'Удалите профили с ошибками конфигурации из цепочки перед планированием';
      setSubmitError(msg);
      toast.error(msg);
      return;
    }
    if (placement === 'AT_TIME') {
      const ts = customRunAt ? new Date(customRunAt).getTime() : NaN;
      if (!Number.isFinite(ts) || ts < Date.now() + 35_000) {
        const msg = 'Укажите время старта минимум через 35 секунд от текущего момента';
        setSubmitError(msg);
        toast.error(msg);
        return;
      }
    }
    if (genMode === 'specific' && selectedGenIds.length === 0) {
      const msg = 'Выберите хотя бы один генератор в разделе ресурсов или переключитесь в режим «По профилю»';
      setSubmitError(msg);
      toast.error(msg);
      return;
    }

    setSubmitting(true);
    try {
      const body: Record<string, any> = {
        items: queue.map((q) => ({
          scriptId: q.scriptId,
          profileId: q.profileId,
          repeatCount: q.repeatCount,
        })),
        mode: placement,
        firstRunAt: placement === 'AT_TIME' ? new Date(customRunAt).toISOString() : null,
        gapMinutes: Math.max(5, gapMinutes || 5),
        shiftForward,
        intensityScalePct: scalePct !== 100 ? scalePct : null,
        count: genMode === 'count' ? Math.max(1, genCount) : null,
        generatorIds: genMode === 'specific' ? selectedGenIds : null,
      };

      const res = await apiFetch<any>('/api/v1/schedule/batch', {
        method: 'POST',
        body,
      });
      toast.success(res?.message || `Запланировано прогонов: ${timelinePreview.totalRunsCount}`);
      onScheduled?.(res);
      onClose();
    } catch (err: any) {
      const msg = err?.message || 'Не удалось запланировать цепочку';
      setSubmitError(msg);
      toast.error(msg);
    } finally {
      setSubmitting(false);
    }
  };

  const showFolderInCatalog = folderFilter === '__ALL__';

  return (
    <Modal
      open={open}
      onClose={onClose}
      maxWidth="max-w-6xl"
      title={
        <div className="flex items-center gap-2">
          <span>Пакетная цепочка запусков</span>
          {timelinePreview.totalRunsCount > 0 && (
            <Badge variant="info" dot>
              {timelinePreview.totalRunsCount} прог.
            </Badge>
          )}
        </div>
      }
      footer={
        <div className="flex flex-wrap items-center justify-between gap-3 w-full">
          <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums flex flex-wrap items-center gap-2">
            {timelinePreview.totalRunsCount > 0 ? (
              <>
                <span className="font-semibold text-slate-800 dark:text-slate-100">
                  {fmtShortDate(timelinePreview.startMs)} → {fmtShortDate(timelinePreview.finishMs)}
                </span>
                <span>·</span>
                <span>Окно: {fmtDurationSec(timelinePreview.totalWallSec)}</span>
                <span className="text-slate-400 dark:text-slate-500">({timelinePreview.contextHint})</span>
              </>
            ) : (
              <span>Цепочка не сформирована</span>
            )}
          </div>
          <div className="flex items-center gap-2 ml-auto">
            <Button variant="outline" size="sm" onClick={onClose} disabled={submitting}>
              Отмена
            </Button>
            <Button
              size="sm"
              loading={submitting}
              disabled={queue.length === 0 || hasInvalidInQueue}
              onClick={handleSubmit}
            >
              <CalendarClock className="h-3.5 w-3.5" />
              {timelinePreview.totalRunsCount > 0
                ? `Запланировать цепочку (${timelinePreview.totalRunsCount})`
                : 'Запланировать цепочку'}
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-3.5 text-xs">
        {/* Итоговая сводка длительности и финиша цепочки */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 rounded-xl border border-slate-200/95 bg-slate-50/70 dark:border-[#232e44] dark:bg-[#0e1420] px-3.5 py-2.5 tabular-nums">
          <div>
            <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Старт цепочки
            </div>
            <div className="mt-0.5 text-xs font-semibold text-slate-900 dark:text-slate-100">
              {queue.length > 0 ? fmtShortDate(timelinePreview.startMs) : '—'}
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
              {timelinePreview.contextHint}
            </div>
          </div>
          <div>
            <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Расчётный финиш
            </div>
            <div className="mt-0.5 text-xs font-semibold text-slate-900 dark:text-slate-100">
              {queue.length > 0 ? fmtShortDate(timelinePreview.finishMs) : '—'}
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              Буфер: {gapMinutes} мин
            </div>
          </div>
          <div>
            <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Длительность окна
            </div>
            <div className="mt-0.5 text-xs font-semibold text-indigo-700 dark:text-indigo-300">
              {queue.length > 0 ? fmtDurationSec(timelinePreview.totalWallSec) : '0 мин'}
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              Нагрузка: {queue.length > 0 ? fmtDurationSec(timelinePreview.totalPureSec) : '0 мин'}
            </div>
          </div>
          <div>
            <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Состав серии
            </div>
            <div className="mt-0.5 text-xs font-semibold text-slate-900 dark:text-slate-100">
              {timelinePreview.totalRunsCount} прог.
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              Шагов: {queue.length}
            </div>
          </div>
        </div>

        {/* Двухколоночный планировщик: Каталог слева -> Таблица цепочки справа */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-3.5">
          {/* ЛЕВАЯ КОЛОНКА: Каталог */}
          <div className="lg:col-span-5 flex flex-col rounded-xl border border-slate-200/95 dark:border-[#232e44] bg-white dark:bg-[#111723] overflow-hidden">
            <div className="p-2.5 border-b border-slate-200/80 dark:border-[#1e283c] space-y-2">
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 shrink-0">
                  Скрипт
                </span>
                <Select
                  value={activeScriptId}
                  onChange={(e) => {
                    setActiveScriptId(e.target.value);
                    setFolderFilter('__ALL__');
                    lastClickedProfileIdxRef.current = null;
                  }}
                  className="h-8 text-xs flex-1"
                >
                  {scripts.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.profiles?.length || 0})
                    </option>
                  ))}
                </Select>
              </div>

              {folderStats.folders.length > 0 && (
                <div className="flex flex-wrap items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setFolderFilter('__ALL__')}
                    className={cn(
                      'px-2 py-0.5 rounded-md text-[11px] font-medium transition-colors cursor-pointer tabular-nums',
                      folderFilter === '__ALL__'
                        ? 'bg-indigo-600 text-white dark:bg-indigo-500'
                        : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-[#1c263a] dark:text-slate-300 dark:hover:bg-[#25324c]'
                    )}
                  >
                    Все ({folderStats.total})
                  </button>
                  {folderStats.rootCount > 0 && (
                    <button
                      type="button"
                      onClick={() => setFolderFilter('__ROOT__')}
                      className={cn(
                        'px-2 py-0.5 rounded-md text-[11px] font-medium transition-colors cursor-pointer tabular-nums',
                        folderFilter === '__ROOT__'
                          ? 'bg-indigo-600 text-white dark:bg-indigo-500'
                          : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-[#1c263a] dark:text-slate-300 dark:hover:bg-[#25324c]'
                      )}
                    >
                      Корень ({folderStats.rootCount})
                    </button>
                  )}
                  {folderStats.folders.map((f) => {
                    const active = folderFilter === f.name;
                    return (
                      <div
                        key={f.name}
                        className="inline-flex items-center rounded-md overflow-hidden border border-slate-200/90 dark:border-[#2d3a54]"
                      >
                        <button
                          type="button"
                          onClick={() => setFolderFilter(active ? '__ALL__' : f.name)}
                          className={cn(
                            'inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer tabular-nums',
                            active
                              ? 'bg-indigo-600 text-white dark:bg-indigo-500'
                              : 'bg-white text-slate-700 hover:bg-slate-50 dark:bg-[#151d2c] dark:text-slate-200 dark:hover:bg-[#1e283d]'
                          )}
                        >
                          <Folder className="h-2.5 w-2.5 opacity-75" />
                          <span className="max-w-28 truncate">{f.name}</span>
                          <span className="opacity-70">{f.count}</span>
                        </button>
                        <button
                          type="button"
                          title={`Добавить папку «${f.name}»`}
                          onClick={() => {
                            const inFolder = sortedScriptProfiles.filter((p) => (p.folder || '').trim() === f.name);
                            addProfilesBulk(inFolder);
                          }}
                          className="px-1.5 py-0.5 bg-slate-50 text-indigo-700 hover:bg-indigo-50 dark:bg-[#1c263a] dark:text-indigo-300 dark:hover:bg-indigo-500/25 text-[10px] font-semibold border-l border-slate-200/90 dark:border-[#2d3a54] cursor-pointer"
                        >
                          +Все
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="flex items-center gap-1.5">
                <div className="relative flex-1">
                  <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <Input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape' && search) {
                        e.preventDefault();
                        e.stopPropagation();
                        setSearch('');
                      }
                    }}
                    placeholder="Фильтр профилей (Shift+клик — диапазон)…"
                    className="h-7.5 pl-8 pr-7 text-xs"
                  />
                  {search && (
                    <button
                      type="button"
                      title="Очистить фильтр (Esc)"
                      aria-label="Очистить фильтр"
                      onClick={() => setSearch('')}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={visibleProfiles.length === 0}
                  onClick={() => addProfilesBulk(visibleProfiles)}
                >
                  <Plus className="h-3 w-3" />
                  Все ({visibleProfiles.length})
                </Button>
              </div>
            </div>

            {/* Список профилей */}
            <div className="flex-1 overflow-y-auto max-h-[340px] min-h-[240px] divide-y divide-slate-100 dark:divide-[#1e283c]">
              {currentScript?.baseOk && folderFilter === '__ALL__' && !deferredSearch.trim() && (
                <div
                  onClick={handleToggleBaseLoad}
                  className={cn(
                    'px-3 py-2 flex items-center justify-between gap-2 cursor-pointer transition-colors select-none',
                    queuedLookup.has(`${currentScript.id}:base`)
                      ? 'bg-indigo-50/75 dark:bg-indigo-500/15'
                      : 'hover:bg-slate-50 dark:hover:bg-[#161f30]'
                  )}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <div
                      className={cn(
                        'h-4.5 w-4.5 rounded flex items-center justify-center border text-[10px] font-bold shrink-0',
                        queuedLookup.has(`${currentScript.id}:base`)
                          ? 'bg-indigo-600 border-indigo-600 text-white dark:bg-indigo-500 dark:border-indigo-400'
                          : 'border-slate-300 bg-white dark:border-[#344466] dark:bg-[#0b0f18]'
                      )}
                    >
                      {queuedLookup.has(`${currentScript.id}:base`) && <Check className="h-3 w-3" />}
                    </div>
                    <span className="font-medium text-slate-800 dark:text-slate-100 truncate">
                      Базовая нагрузка скрипта
                    </span>
                  </div>
                  {currentScript.baseDurationSec ? (
                    <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums shrink-0">
                      {fmtDurationSec(currentScript.baseDurationSec)}
                    </span>
                  ) : null}
                </div>
              )}

              {visibleProfiles.length === 0 ? (
                <div className="py-10 px-4 text-center text-xs text-slate-400 dark:text-slate-500 space-y-2">
                  <div>
                    {sortedScriptProfiles.length === 0
                      ? 'Профили нагрузки отсутствуют'
                      : 'По текущему фильтру профили не найдены'}
                  </div>
                  {sortedScriptProfiles.length > 0 && (search.trim() || folderFilter !== '__ALL__') && (
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => {
                        setSearch('');
                        setFolderFilter('__ALL__');
                      }}
                    >
                      <RotateCcw className="h-3 w-3" />
                      Сбросить фильтры
                    </Button>
                  )}
                </div>
              ) : (
                visibleProfiles.map((p, idx) => {
                  const info = queuedLookup.get(`${currentScript?.id}:${p.id}`);
                  return (
                    <CatalogProfileRow
                      key={p.id}
                      profile={p}
                      index={idx}
                      firstOrder={info ? info.firstOrder : null}
                      totalRuns={info ? info.totalRuns : 0}
                      showFolder={showFolderInCatalog}
                      onToggle={handleToggleProfile}
                    />
                  );
                })
              )}
            </div>
          </div>

          {/* ПРАВАЯ КОЛОНКА: Таблица шагов цепочки */}
          <div className="lg:col-span-7 flex flex-col rounded-xl border border-slate-200/95 dark:border-[#232e44] bg-white dark:bg-[#111723] overflow-hidden">
            <div className="px-3 py-2.5 border-b border-slate-200/80 dark:border-[#1e283c] flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="font-semibold text-slate-900 dark:text-slate-100">Шаги цепочки</span>
                <Badge variant={queue.length > 0 ? 'info' : 'neutral'}>{queue.length}</Badge>
              </div>
              {queue.length > 0 && (
                <div className="flex items-center gap-1">
                  {queue.length > 1 && (
                    <>
                      <Button variant="outline" size="xs" onClick={sortQueueNatural} title="Естественная сортировка">
                        А→Я
                      </Button>
                      <Button variant="outline" size="xs" onClick={reverseQueue} title="Обратный порядок">
                        <ArrowUpDown className="h-3 w-3" />
                        Реверс
                      </Button>
                    </>
                  )}
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => setQueue([])}
                    className="text-rose-600 hover:text-rose-700 dark:text-rose-400"
                  >
                    <Trash2 className="h-3 w-3" />
                    Очистить
                  </Button>
                </div>
              )}
            </div>

            <div className="flex-1 overflow-y-auto max-h-[340px] min-h-[240px]">
              {queue.length === 0 ? (
                <div className="h-full min-h-[230px] flex flex-col items-center justify-center px-6 text-center text-slate-400 dark:text-slate-500">
                  <div className="text-xs font-medium text-slate-600 dark:text-slate-300">Цепочка пуста</div>
                  <div className="mt-1 text-[11px]">Выберите профили в каталоге слева</div>
                </div>
              ) : (
                <table className="w-full text-xs">
                  <thead className="sticky top-0 z-10 bg-slate-50/95 dark:bg-[#151d2c]/95 text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 border-b border-slate-200/80 dark:border-[#1e283c]">
                    <tr>
                      <th className="py-1.5 pl-2.5 pr-2 text-left w-16">Шаг</th>
                      <th className="py-1.5 px-2 text-left">Профиль</th>
                      <th className="py-1.5 px-2 text-left whitespace-nowrap">Окно</th>
                      <th className="py-1.5 px-2 text-right whitespace-nowrap">Длит.</th>
                      <th className="py-1.5 px-2 text-center whitespace-nowrap">Повтор</th>
                      <th className="py-1.5 pl-2 pr-2.5 text-right w-40">Действия</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                    {queue.map((item, idx) => {
                      const slot = timelinePreview.byUid.get(item.uid);
                      return (
                        <QueueStepRow
                          key={item.uid}
                          item={item}
                          index={idx}
                          isFirst={idx === 0}
                          isLast={idx === queue.length - 1}
                          startMs={slot ? slot.startMs : null}
                          endMs={slot ? slot.endMs : null}
                          orderStart={slot?.orderStart ?? idx + 1}
                          orderEnd={slot?.orderEnd ?? idx + 1}
                          multiScriptInQueue={multiScriptInQueue}
                          isDragHighlight={dragOverIdx === idx && dragIdx !== idx}
                          onDragStartIdx={handleRowDragStart}
                          onDragOverIdx={handleRowDragOver}
                          onDropIdx={handleRowDrop}
                          onDragEndRow={handleRowDragEnd}
                          onUpdateRepeat={updateRepeat}
                          onDuplicate={duplicateEntry}
                          onMove={moveItem}
                          onRemove={removeEntry}
                        />
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>

        {/* Компактная панель размещения, буфера и параметров ресурсов */}
        <div className="rounded-xl border border-slate-200/95 dark:border-[#232e44] bg-slate-50/60 dark:bg-[#111723] p-3 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Старт
              </span>
              <SegmentedControl
                size="xs"
                value={placement}
                onChange={(next) => {
                  setSubmitError(null);
                  setPlacement(next);
                  setActiveTimeChip(next === 'BACK' ? 'after_queue' : null);
                }}
                options={PLACEMENT_OPTIONS}
              />

              {placement === 'AT_TIME' && (
                <Input
                  type="datetime-local"
                  value={customRunAt}
                  onChange={(e) => {
                    setSubmitError(null);
                    setActiveTimeChip(null);
                    setCustomRunAt(e.target.value);
                  }}
                  className="h-7.5 w-44 text-xs font-mono tabular-nums"
                />
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Буфер (мин)
              </span>
              {[5, 10, 15, 30].map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => {
                    setSubmitError(null);
                    setGapMinutes(m);
                  }}
                  className={cn(
                    'px-2 py-1 rounded-md text-xs font-mono font-medium border transition-colors cursor-pointer tabular-nums',
                    gapMinutes === m
                      ? 'bg-indigo-600 border-indigo-600 text-white dark:bg-indigo-500 dark:border-indigo-400'
                      : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50 dark:bg-[#151d2c] dark:border-[#2d3a54] dark:text-slate-200'
                  )}
                >
                  {m}
                </button>
              ))}
              <Input
                type="number"
                min={5}
                max={1440}
                value={gapMinutes}
                onChange={(e) => {
                  setSubmitError(null);
                  setGapMinutes(Math.max(5, Number(e.target.value) || 5));
                }}
                className="h-7.5 w-18 text-xs font-mono tabular-nums"
              />
            </div>
          </div>

          {/* Быстрые пресеты старта в 1 клик (доступны из любого режима) */}
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <span className="inline-flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400 mr-0.5">
              <Clock className="h-3 w-3" />
              Быстрый старт:
            </span>
            {(
              [
                {
                  id: 'after_queue' as const,
                  label:
                    pendingQueueItems.length > 0
                      ? `После очереди (${pendingQueueItems.length})`
                      : 'После очереди',
                },
                { id: '+10m' as const, label: 'Через 10 мин' },
                { id: '+60m' as const, label: '+1 ч' },
                { id: '22:00' as const, label: 'Ночное окно 22:00' },
                { id: '00:00' as const, label: 'Полночь 00:00' },
                { id: '09:00' as const, label: 'Завтра 09:00' },
              ] as const
            ).map((preset) => {
              const isSelected =
                preset.id === 'after_queue'
                  ? placement === 'BACK' && activeTimeChip === 'after_queue'
                  : placement === 'AT_TIME' && activeTimeChip === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => applyBatchQuickPreset(preset.id)}
                  className={cn(
                    'px-2.5 py-1 rounded-md border text-[11px] font-medium tabular-nums transition-colors cursor-pointer',
                    isSelected
                      ? 'border-indigo-600 bg-indigo-600 text-white dark:border-indigo-400 dark:bg-indigo-500'
                      : 'border-slate-200 bg-white text-slate-700 hover:border-indigo-300 hover:bg-indigo-50/60 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-200 dark:hover:border-indigo-400/50 dark:hover:bg-[#1e283d]'
                  )}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>

          <div className="pt-2 border-t border-slate-200/70 dark:border-[#1e283c] flex flex-wrap items-center justify-between gap-3">
            <Switch
              checked={shiftForward}
              onChange={setShiftForward}
              label={<span className="text-xs">Автосдвиг при досрочном завершении предыдущего шага</span>}
            />

            <button
              type="button"
              onClick={() => setShowAdvanced((v) => !v)}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-indigo-600 hover:text-indigo-700 dark:text-indigo-400 dark:hover:text-indigo-300 cursor-pointer"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              {showAdvanced ? 'Скрыть параметры ресурсов' : 'Генераторы и масштаб интенсивности'}
              {(genMode !== 'profile' || scalePct !== 100) && <Badge variant="warning">изменено</Badge>}
            </button>
          </div>

          {showAdvanced && (
            <div className="pt-2.5 border-t border-slate-200/70 dark:border-[#1e283c] grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    <Server className="h-3.5 w-3.5" />
                    Генераторы
                  </span>
                  <SegmentedControl
                    size="xs"
                    value={genMode}
                    onChange={setGenMode}
                    options={GEN_MODE_OPTIONS}
                  />
                </div>
                {genMode === 'count' && (
                  <div className="flex items-center gap-2">
                    <Input
                      type="number"
                      min={1}
                      max={Math.max(1, generators.length || 50)}
                      value={genCount}
                      onChange={(e) => setGenCount(Math.max(1, Number(e.target.value) || 1))}
                      className="h-7.5 w-20 text-xs font-mono tabular-nums"
                    />
                    <span className="text-[11px] text-slate-500 dark:text-slate-400">на каждый запуск</span>
                  </div>
                )}
                {genMode === 'specific' && (
                  <div className="flex flex-wrap gap-1.5">
                    {generators.length === 0 ? (
                      <span className="text-slate-400">Нет доступных генераторов</span>
                    ) : (
                      generators.map((g: any) => {
                        const checked = selectedGenIds.includes(g.id);
                        return (
                          <button
                            key={g.id}
                            type="button"
                            onClick={() =>
                              setSelectedGenIds((prev) =>
                                checked ? prev.filter((x) => x !== g.id) : [...prev, g.id]
                              )
                            }
                            className={cn(
                              'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] border cursor-pointer',
                              checked
                                ? 'bg-indigo-600 border-indigo-600 text-white dark:bg-indigo-500'
                                : 'bg-white border-slate-200 text-slate-700 dark:bg-[#151d2c] dark:border-[#2d3a54] dark:text-slate-200'
                            )}
                          >
                            <StatusDot tone={g.status === 'ONLINE' ? 'success' : 'neutral'} className="h-1.5 w-1.5" />
                            <span>{g.name}</span>
                          </button>
                        );
                      })
                    )}
                  </div>
                )}
              </div>

              <div className="space-y-2">
                <span className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Масштаб интенсивности (%)
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {[50, 80, 100, 120, 150].map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => setScalePct(p)}
                      className={cn(
                        'px-2 py-1 rounded-md text-[11px] font-mono font-medium border cursor-pointer tabular-nums',
                        scalePct === p
                          ? 'bg-indigo-600 border-indigo-600 text-white dark:bg-indigo-500 dark:border-indigo-400'
                          : 'bg-white border-slate-200 text-slate-700 dark:bg-[#151d2c] dark:border-[#2d3a54] dark:text-slate-200'
                      )}
                    >
                      {p}%
                    </button>
                  ))}
                  <Input
                    type="number"
                    min={1}
                    max={1000}
                    value={scalePct}
                    onChange={(e) => setScalePct(Math.max(1, Number(e.target.value) || 100))}
                    className="h-7.5 w-20 text-xs font-mono tabular-nums"
                  />
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Предупреждение, если очередь сейчас на паузе */}
        {isQueuePaused && (
          <div className="rounded-xl border border-amber-300/90 bg-amber-50/90 dark:border-amber-500/35 dark:bg-amber-500/10 px-3.5 py-2 flex items-center gap-2 text-xs text-amber-950 dark:text-amber-100">
            <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0" />
            <span>
              <strong>Очередь расписания на паузе.</strong> Цепочка будет добавлена в расписание, но не запустится
              автоматически, пока очередь не будет возобновлена на странице расписания.
            </span>
          </div>
        )}

        {/* Явное сообщение об ошибке планирования или валидации */}
        {submitError && (
          <div className="rounded-xl border border-rose-300 bg-rose-50/95 dark:border-rose-500/40 dark:bg-rose-500/15 px-3.5 py-2.5 flex items-start justify-between gap-2.5 text-xs text-rose-900 dark:text-rose-100">
            <div className="flex items-start gap-2 min-w-0">
              <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <div className="font-semibold">Не удалось запланировать цепочку</div>
                <div className="text-rose-800 dark:text-rose-200 break-words">{submitError}</div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setSubmitError(null)}
              aria-label="Скрыть ошибку"
              className="rounded p-0.5 text-rose-500 hover:bg-rose-100 hover:text-rose-800 dark:hover:bg-rose-500/20 dark:hover:text-rose-100 cursor-pointer shrink-0"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>
    </Modal>
  );
}

export const BatchScheduleModal = React.memo(function BatchScheduleModal(props: BatchScheduleModalProps) {
  if (!props.open) return null;
  return <BatchScheduleModalInner {...props} />;
});
