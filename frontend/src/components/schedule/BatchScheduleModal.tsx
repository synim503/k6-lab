import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  CalendarClock,
  Check,
  Clock,
  Folder,
  GripVertical,
  Layers,
  Plus,
  Repeat,
  Search,
  Server,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/lib/api';
import { Badge, Button, Input, Modal, Select, Switch } from '@/components/ui/primitives';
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

let uidCounter = 1;
function nextUid(): string {
  uidCounter += 1;
  return `bq-${Date.now()}-${uidCounter}`;
}

export function BatchScheduleModal({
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
  // Подгружаем актуальное состояние очереди и каталог профилей с длительностями
  const catalogQuery = useQuery({
    queryKey: ['schedule-catalog-for-batch'],
    queryFn: () => apiFetch<any>('/api/v1/schedule'),
    enabled: open,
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
  const [queue, setQueue] = useState<QueuedBatchEntry[]>([]);

  const [placement, setPlacement] = useState<PlacementMode>('BACK');
  const [customRunAt, setCustomRunAt] = useState<string>(() => buildPresetLocalTime(22, 0));
  const [gapMinutes, setGapMinutes] = useState<number>(5);
  const [shiftForward, setShiftForward] = useState<boolean>(true);

  const [showAdvanced, setShowAdvanced] = useState<boolean>(false);
  const [genMode, setGenMode] = useState<'profile' | 'count' | 'specific'>('profile');
  const [genCount, setGenCount] = useState<number>(1);
  const [selectedGenIds, setSelectedGenIds] = useState<number[]>([]);
  const [scalePct, setScalePct] = useState<number>(100);
  const [submitting, setSubmitting] = useState<boolean>(false);

  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);
  const lastClickedProfileIdxRef = useRef<number | null>(null);
  const initializedOpenRef = useRef<boolean>(false);
  const uiResetOpenRef = useRef<boolean>(false);

  // Инициализация при открытии модального окна (не блокирует повторную подстановку initialItems, пока каталог ещё догружается и не все профили найдены в кэше)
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
      setGapMinutes(5);
      setShiftForward(true);
      setGenMode('profile');
      setSelectedGenIds([]);
      setScalePct(100);
      setShowAdvanced(false);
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

  // Если пришли уточнённые длительности с сервера уже после первичной инициализации — обновим их в очереди
  useEffect(() => {
    if (!open || scripts.length === 0) return;
    setQueue((prev) =>
      prev.map((entry) => {
        const sc = scripts.find((s) => Number(s.id) === Number(entry.scriptId));
        if (!sc) return entry;
        if (entry.profileId == null) {
          return {
            ...entry,
            durationSec: sc.baseDurationSec && sc.baseDurationSec > 0 ? sc.baseDurationSec : entry.durationSec,
            valid: sc.baseOk !== false,
          };
        }
        const pr = (sc.profiles || []).find((p) => Number(p.id) === Number(entry.profileId));
        if (!pr) return entry;
        return {
          ...entry,
          profileName: pr.name,
          folder: pr.folder || '',
          durationSec: pr.durationSec && pr.durationSec > 0 ? pr.durationSec : entry.durationSec,
          generatorCount: Math.max(1, pr.generatorCount || sc.generatorCount || 1),
          valid: pr.valid !== false,
        };
      })
    );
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
    const q = search.trim().toLowerCase();
    return sortedScriptProfiles.filter((p) => {
      const f = (p.folder || '').trim();
      if (folderFilter === '__ROOT__' && f !== '') return false;
      if (folderFilter !== '__ALL__' && folderFilter !== '__ROOT__' && f !== folderFilter) return false;
      if (!q) return true;
      return p.name.toLowerCase().includes(q) || f.toLowerCase().includes(q);
    });
  }, [sortedScriptProfiles, folderFilter, search]);

  // Карта позиций уже добавленных профилей для мгновенной подсветки слева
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

  const makeEntryFromProfile = (sc: BatchCatalogScript, p: BatchCatalogProfile): QueuedBatchEntry => ({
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
  });

  const addProfilesBulk = (profilesToAdd: BatchCatalogProfile[]) => {
    if (!currentScript) return;
    const validOnes = profilesToAdd.filter((p) => p.valid !== false);
    if (validOnes.length === 0) {
      toast.error('Среди выбранных профилей нет готовых к запуску');
      return;
    }
    setQueue((prev) => {
      const existingKeys = new Set(prev.map((e) => `${e.scriptId}:${e.profileId ?? 'base'}`));
      const fresh = validOnes.filter((p) => !existingKeys.has(`${currentScript.id}:${p.id}`));
      if (fresh.length === 0) {
        return prev;
      }
      return [...prev, ...fresh.map((p) => makeEntryFromProfile(currentScript, p))];
    });
  };

  const handleToggleProfile = (p: BatchCatalogProfile, idx: number, shiftKey: boolean) => {
    if (!currentScript) return;
    if (p.valid === false) {
      toast.error(`Профиль «${p.name}» содержит ошибки конфигурации`);
      return;
    }

    if (shiftKey && lastClickedProfileIdxRef.current != null && lastClickedProfileIdxRef.current !== idx) {
      const lo = Math.min(lastClickedProfileIdxRef.current, idx);
      const hi = Math.max(lastClickedProfileIdxRef.current, idx);
      const slice = visibleProfiles.slice(lo, hi + 1).filter((item) => item.valid !== false);
      lastClickedProfileIdxRef.current = idx;
      addProfilesBulk(slice);
      return;
    }

    lastClickedProfileIdxRef.current = idx;
    const key = `${currentScript.id}:${p.id}`;
    const exists = queue.some((e) => `${e.scriptId}:${e.profileId ?? 'base'}` === key);
    if (exists) {
      setQueue((prev) => prev.filter((e) => `${e.scriptId}:${e.profileId ?? 'base'}` !== key));
    } else {
      setQueue((prev) => [...prev, makeEntryFromProfile(currentScript, p)]);
    }
  };

  const handleToggleBaseLoad = () => {
    if (!currentScript) return;
    const key = `${currentScript.id}:base`;
    const exists = queue.some((e) => `${e.scriptId}:${e.profileId ?? 'base'}` === key);
    if (exists) {
      setQueue((prev) => prev.filter((e) => `${e.scriptId}:${e.profileId ?? 'base'}` !== key));
    } else {
      setQueue((prev) => [
        ...prev,
        {
          uid: nextUid(),
          scriptId: currentScript.id,
          scriptName: currentScript.name,
          profileId: null,
          profileName: 'Базовая нагрузка скрипта',
          folder: '',
          durationSec: currentScript.baseDurationSec && currentScript.baseDurationSec > 0 ? currentScript.baseDurationSec : 1800,
          generatorCount: Math.max(1, currentScript.generatorCount || 1),
          repeatCount: 1,
          valid: currentScript.baseOk !== false,
        },
      ]);
    }
  };

  const moveItem = (idx: number, delta: number) => {
    setQueue((prev) => {
      const target = idx + delta;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const [moved] = copy.splice(idx, 1);
      copy.splice(target, 0, moved);
      return copy;
    });
  };

  const sortQueueNatural = () => {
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
  };

  const reverseQueue = () => {
    setQueue((prev) => [...prev].reverse());
  };

  const updateRepeat = (uid: string, nextRepeat: number) => {
    const clamped = Math.max(1, Math.min(20, nextRepeat));
    setQueue((prev) => prev.map((it) => (it.uid === uid ? { ...it, repeatCount: clamped } : it)));
  };

  const duplicateEntry = (idx: number) => {
    setQueue((prev) => {
      const src = prev[idx];
      if (!src) return prev;
      const copy = [...prev];
      copy.splice(idx + 1, 0, { ...src, uid: nextUid(), repeatCount: 1 });
      return copy;
    });
  };

  // Расчёт стартового курсора и плановых слотов каждого элемента цепочки
  const timelinePreview = useMemo(() => {
    const nowMs = Date.now();
    const minLeadMs = nowMs + 60_000;
    const pauseMs = Math.max(5, gapMinutes || 5) * 60_000;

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
      const parsedStart = rawStart ? new Date(rawStart).getTime() : NaN;
      const started = Number.isFinite(parsedStart) ? parsedStart : nowMs;
      const rawDur = Number(r.totalSec ?? r.totalDurationSec ?? r.durationSec ?? 600);
      const totalSec = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 600;
      const estEnd = Math.max(nowMs + 30_000, started + totalSec * 1000) + 300_000;
      if (estEnd > activeEndMs) activeEndMs = estEnd;
    }

    if (queuedRuns.length > 0) {
      queuedRuns.sort((a, b) => {
        const ta = a?.queuedAt ? new Date(a.queuedAt).getTime() : NaN;
        const tb = b?.queuedAt ? new Date(b.queuedAt).getTime() : NaN;
        if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
        return (Number(a?.id) || 0) - (Number(b?.id) || 0);
      });
      for (const r of queuedRuns) {
        const plannedMs = r.plannedStartAt ? new Date(r.plannedStartAt).getTime() : NaN;
        const qStart = Number.isFinite(plannedMs) && plannedMs > activeEndMs ? plannedMs : activeEndMs;
        const rawDur = Number(r.totalSec ?? r.totalDurationSec ?? r.durationSec ?? 600);
        const totalSec = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 600;
        activeEndMs = Math.max(nowMs + 30_000, qStart + totalSec * 1000) + 300_000;
      }
    }

    let queueTailMs = activeEndMs;
    for (const it of pendingQueueItems) {
      const runAtMs = it.runAt ? new Date(it.runAt).getTime() : minLeadMs;
      const durSec = Number(it.durationSec || 1800);
      const endWithPause = runAtMs + durSec * 1000 + pauseMs;
      if (endWithPause > queueTailMs) queueTailMs = endWithPause;
    }

    let startMs = minLeadMs;
    let contextHint = '';
    if (placement === 'BACK') {
      startMs = queueTailMs;
      contextHint =
        pendingQueueItems.length > 0
          ? `После ${pendingQueueItems.length} ожидающих в очереди`
          : activeRuns.length > 0
            ? 'Сразу после завершения активного прогона'
            : 'Очередь свободна — старт через ~1 мин';
    } else if (placement === 'FRONT') {
      startMs = activeEndMs;
      contextHint =
        pendingQueueItems.length > 0
          ? `Встанет первым · сдвинет ${pendingQueueItems.length} зап. очереди`
          : 'Встанет первым в очередь';
    } else if (placement === 'AUTO') {
      startMs = activeRuns.length > 0 ? activeEndMs : minLeadMs;
      contextHint = 'Ближайшее свободное окно генераторов';
    } else if (placement === 'AT_TIME') {
      const parsed = customRunAt ? new Date(customRunAt).getTime() : NaN;
      startMs = Number.isFinite(parsed) ? Math.max(minLeadMs, parsed) : minLeadMs;
      contextHint = 'Старт первого профиля зафиксирован ко времени';
    }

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
  }, [queue, gapMinutes, placement, customRunAt, pendingQueueItems, activeRuns]);

  const multiScriptInQueue = useMemo(() => {
    const ids = new Set(queue.map((q) => q.scriptId));
    return ids.size > 1;
  }, [queue]);

  const hasInvalidInQueue = useMemo(() => queue.some((q) => !q.valid), [queue]);

  const handleSubmit = async () => {
    if (queue.length === 0) {
      toast.error('Добавьте хотя бы один профиль в цепочку запуска');
      return;
    }
    if (hasInvalidInQueue) {
      toast.error('Удалите из списка профили с ошибками перед отправкой в расписание');
      return;
    }
    if (placement === 'AT_TIME') {
      const ts = customRunAt ? new Date(customRunAt).getTime() : NaN;
      if (!Number.isFinite(ts) || ts < Date.now() + 30_000) {
        toast.error('Укажите корректное время старта в будущем (минимум через 30 секунд)');
        return;
      }
    }
    if (genMode === 'specific' && selectedGenIds.length === 0) {
      toast.error('Выберите хотя бы один генератор или переключитесь в режим «По профилю»');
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
      toast.error(err?.message || 'Не удалось поставить серию в расписание');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      maxWidth="max-w-6xl"
      title={
        <div className="flex items-center gap-2.5">
          <Layers className="h-4.5 w-4.5 text-indigo-600 dark:text-indigo-400" />
          <span>Пакетное добавление профилей в планировщик</span>
          {timelinePreview.totalRunsCount > 0 && (
            <Badge variant="info">{timelinePreview.totalRunsCount} прог.</Badge>
          )}
        </div>
      }
      footer={
        <div className="flex flex-wrap items-center justify-between gap-3 w-full">
          <div className="text-xs text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-2">
            {timelinePreview.totalRunsCount > 0 ? (
              <>
                <span className="font-medium text-slate-700 dark:text-slate-200">
                  {fmtShortDate(timelinePreview.startMs)} → {fmtShortDate(timelinePreview.finishMs)}
                </span>
                <span>·</span>
                <span>Всего {fmtDurationSec(timelinePreview.totalWallSec)}</span>
                <span className="hidden sm:inline text-slate-400 dark:text-slate-500">
                  ({timelinePreview.contextHint})
                </span>
              </>
            ) : (
              <span>Выберите профили слева (клик, Shift+клик или «+ Всю папку»)</span>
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
              <CalendarClock className="h-4 w-4" />
              {timelinePreview.totalRunsCount > 0
                ? `Поставить в расписание (${timelinePreview.totalRunsCount})`
                : 'Поставить в расписание'}
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-4 text-xs">
        {/* Двухпанельная рабочая область: Каталог профилей слева -> Цепочка запуска справа */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* ЛЕВАЯ КОЛОНКА: выбор скрипта, папок и профилей */}
          <div className="lg:col-span-6 flex flex-col rounded-xl border border-slate-200 dark:border-[#2c3854] bg-slate-50/40 dark:bg-[#111724] overflow-hidden">
            <div className="p-3 border-b border-slate-200/80 dark:border-[#253049] bg-white dark:bg-[#161e2f] space-y-2.5">
              <div className="flex items-center gap-2">
                <div className="flex-1 min-w-0">
                  <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                    Скрипт (можно набирать серию из разных скриптов)
                  </label>
                  <Select
                    value={activeScriptId}
                    onChange={(e) => {
                      setActiveScriptId(e.target.value);
                      setFolderFilter('__ALL__');
                      lastClickedProfileIdxRef.current = null;
                    }}
                    className="h-8 text-xs"
                  >
                    {scripts.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} ({s.profiles?.length || 0} проф.)
                      </option>
                    ))}
                  </Select>
                </div>
              </div>

              {/* Папки скрипта + быстрое добавление папки целиком */}
              {folderStats.folders.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setFolderFilter('__ALL__')}
                    className={cn(
                      'px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer',
                      folderFilter === '__ALL__'
                        ? 'bg-indigo-600 text-white dark:bg-indigo-500'
                        : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-[#222d44] dark:text-slate-300 dark:hover:bg-[#2c3956]'
                    )}
                  >
                    Все ({folderStats.total})
                  </button>
                  {folderStats.rootCount > 0 && (
                    <button
                      type="button"
                      onClick={() => setFolderFilter('__ROOT__')}
                      className={cn(
                        'px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer',
                        folderFilter === '__ROOT__'
                          ? 'bg-indigo-600 text-white dark:bg-indigo-500'
                          : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-[#222d44] dark:text-slate-300 dark:hover:bg-[#2c3956]'
                      )}
                    >
                      Без папки ({folderStats.rootCount})
                    </button>
                  )}
                  {folderStats.folders.map((f) => {
                    const active = folderFilter === f.name;
                    return (
                      <div key={f.name} className="inline-flex items-center rounded-md overflow-hidden border border-slate-200/80 dark:border-[#334263]">
                        <button
                          type="button"
                          onClick={() => setFolderFilter(active ? '__ALL__' : f.name)}
                          className={cn(
                            'inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer',
                            active
                              ? 'bg-indigo-600 text-white dark:bg-indigo-500'
                              : 'bg-white text-slate-700 hover:bg-slate-100 dark:bg-[#1d263a] dark:text-slate-200 dark:hover:bg-[#27334d]'
                          )}
                        >
                          <Folder className="h-3 w-3 opacity-80" />
                          <span className="max-w-32 truncate">{f.name}</span>
                          <span className="opacity-70">({f.count})</span>
                        </button>
                        <button
                          type="button"
                          title={`Добавить все профили папки «${f.name}» в очередь`}
                          onClick={() => {
                            const inFolder = sortedScriptProfiles.filter((p) => (p.folder || '').trim() === f.name);
                            addProfilesBulk(inFolder);
                          }}
                          className="px-1.5 py-1 bg-indigo-50 text-indigo-700 hover:bg-indigo-100 dark:bg-indigo-500/20 dark:text-indigo-200 dark:hover:bg-indigo-500/35 text-[11px] font-semibold border-l border-slate-200/80 dark:border-[#334263] cursor-pointer"
                        >
                          +Все
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Поиск и массовое добавление отфильтрованных */}
              <div className="flex items-center gap-2">
                <div className="relative flex-1">
                  <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <Input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Поиск профиля (поддерживается Shift + клик для диапазона)…"
                    className="h-8 pl-8 pr-7 text-xs"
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
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={visibleProfiles.length === 0}
                  onClick={() => addProfilesBulk(visibleProfiles)}
                  title="Добавить все отображаемые ниже профили по порядку"
                >
                  <Plus className="h-3.5 w-3.5" />
                  {folderFilter !== '__ALL__' && folderFilter !== '__ROOT__'
                    ? `Всю папку (${visibleProfiles.length})`
                    : `Все видимые (${visibleProfiles.length})`}
                </Button>
              </div>
            </div>

            {/* Список профилей скрипта */}
            <div className="flex-1 overflow-y-auto max-h-[340px] min-h-[240px] divide-y divide-slate-200/60 dark:divide-[#222c42]">
              {/* Опция базовой нагрузки скрипта */}
              {currentScript?.baseOk && folderFilter === '__ALL__' && !search.trim() && (
                <div
                  onClick={handleToggleBaseLoad}
                  className={cn(
                    'px-3 py-2 flex items-center justify-between gap-2 cursor-pointer transition-colors select-none',
                    queuedLookup.has(`${currentScript.id}:base`)
                      ? 'bg-indigo-50/80 dark:bg-indigo-500/15'
                      : 'hover:bg-white dark:hover:bg-[#192235]'
                  )}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div
                      className={cn(
                        'h-4.5 w-4.5 rounded flex items-center justify-center border text-[10px] font-bold shrink-0',
                        queuedLookup.has(`${currentScript.id}:base`)
                          ? 'bg-indigo-600 border-indigo-600 text-white dark:bg-indigo-500 dark:border-indigo-400'
                          : 'border-slate-300 bg-white dark:border-[#3c4b6e] dark:bg-[#0d121d]'
                      )}
                    >
                      {queuedLookup.has(`${currentScript.id}:base`) && <Check className="h-3 w-3" />}
                    </div>
                    <div className="min-w-0">
                      <div className="font-medium text-slate-800 dark:text-slate-100 truncate flex items-center gap-1.5">
                        <Sparkles className="h-3.5 w-3.5 text-amber-500 shrink-0" />
                        <span>Базовая нагрузка скрипта</span>
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0 text-[11px] text-slate-500 dark:text-slate-400">
                    {currentScript.baseDurationSec ? (
                      <span className="font-mono">{fmtDurationSec(currentScript.baseDurationSec)}</span>
                    ) : null}
                  </div>
                </div>
              )}

              {visibleProfiles.length === 0 ? (
                <div className="py-12 px-4 text-center text-slate-400 dark:text-slate-500">
                  {sortedScriptProfiles.length === 0
                    ? 'У выбранного скрипта пока нет сохранённых профилей нагрузки'
                    : 'Ничего не найдено по фильтру'}
                </div>
              ) : (
                visibleProfiles.map((p, idx) => {
                  const key = `${currentScript?.id}:${p.id}`;
                  const info = queuedLookup.get(key);
                  const isAdded = Boolean(info);
                  const broken = p.valid === false;

                  return (
                    <div
                      key={p.id}
                      onClick={(e) => handleToggleProfile(p, idx, e.shiftKey)}
                      className={cn(
                        'px-3 py-2 flex items-center justify-between gap-2 transition-colors select-none',
                        broken
                          ? 'opacity-55 cursor-not-allowed bg-rose-50/30 dark:bg-rose-950/15'
                          : 'cursor-pointer',
                        !broken && isAdded
                          ? 'bg-indigo-50/85 hover:bg-indigo-100/70 dark:bg-indigo-500/16 dark:hover:bg-indigo-500/24'
                          : !broken && 'hover:bg-white dark:hover:bg-[#192235]'
                      )}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div
                          className={cn(
                            'h-5 min-w-5 px-1 rounded flex items-center justify-center border text-[10px] font-bold shrink-0 transition-colors',
                            isAdded
                              ? 'bg-indigo-600 border-indigo-600 text-white dark:bg-indigo-500 dark:border-indigo-400'
                              : 'border-slate-300 bg-white dark:border-[#3c4b6e] dark:bg-[#0d121d]'
                          )}
                        >
                          {isAdded ? `#${info!.firstOrder}` : ''}
                        </div>
                        <div className="min-w-0">
                          <div className="font-medium text-slate-900 dark:text-slate-100 truncate flex items-center gap-1.5">
                            <span className="truncate">{p.name}</span>
                            {folderFilter === '__ALL__' && p.folder && (
                              <span className="inline-flex items-center gap-0.5 rounded bg-slate-200/70 dark:bg-[#25314a] px-1.5 py-0.5 text-[10px] font-normal text-slate-600 dark:text-slate-300 shrink-0">
                                <Folder className="h-2.5 w-2.5" />
                                {p.folder}
                              </span>
                            )}
                            {broken && <Badge variant="danger">Ошибка</Badge>}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0 text-[11px] text-slate-500 dark:text-slate-400">
                        {p.generatorCount && p.generatorCount > 1 ? (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-[#202a40]">
                            {p.generatorCount} ген.
                          </span>
                        ) : null}
                        <span className="font-mono w-14 text-right">
                          {p.durationSec && p.durationSec > 0 ? fmtDurationSec(p.durationSec) : '—'}
                        </span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* ПРАВАЯ КОЛОНКА: сформированная цепочка запуска с расчётом времени каждого прогона */}
          <div className="lg:col-span-6 flex flex-col rounded-xl border border-slate-200 dark:border-[#2c3854] bg-slate-50/40 dark:bg-[#111724] overflow-hidden">
            <div className="p-3 border-b border-slate-200/80 dark:border-[#253049] bg-white dark:bg-[#161e2f] space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                  <span>Очередь выполнения серии</span>
                  <Badge variant={queue.length > 0 ? 'info' : 'default'}>
                    {queue.length} эл. / {timelinePreview.totalRunsCount} прог.
                  </Badge>
                </div>
                {queue.length > 0 && (
                  <div className="flex items-center gap-1">
                    {queue.length > 1 && (
                      <>
                        <Button
                          variant="outline"
                          size="xs"
                          onClick={sortQueueNatural}
                          title="Отсортировать по имени и числам (1, 2, 10)"
                        >
                          А→Я
                        </Button>
                        <Button
                          variant="outline"
                          size="xs"
                          onClick={reverseQueue}
                          title="Развернуть порядок запуска в обратную сторону"
                        >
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
                      <Trash2 className="h-3.5 w-3.5" />
                      Очистить
                    </Button>
                  </div>
                )}
              </div>

              {/* Сводка расчётного окна всей серии */}
              <div className="rounded-lg border border-indigo-200/70 bg-indigo-50/60 dark:border-indigo-500/30 dark:bg-indigo-500/10 px-3 py-2 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-indigo-950 dark:text-indigo-100">
                  <Clock className="h-4 w-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
                  {queue.length > 0 ? (
                    <div>
                      <div className="font-semibold">
                        {fmtShortDate(timelinePreview.startMs)} → {fmtShortDate(timelinePreview.finishMs)}
                      </div>
                      <div className="text-[11px] text-indigo-700/80 dark:text-indigo-300/80">
                        {timelinePreview.contextHint}
                      </div>
                    </div>
                  ) : (
                    <span className="text-slate-600 dark:text-slate-300">
                      Добавьте профили слева — здесь сразу появится точный график стартов
                    </span>
                  )}
                </div>
                {queue.length > 0 && (
                  <div className="text-right text-[11px]">
                    <div className="font-semibold text-indigo-950 dark:text-indigo-100">
                      Общее окно: {fmtDurationSec(timelinePreview.totalWallSec)}
                    </div>
                    <div className="text-indigo-700/80 dark:text-indigo-300/80">
                      Чистая нагрузка: {fmtDurationSec(timelinePreview.totalPureSec)}
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Упорядоченный список с Drag-and-Drop и повторителями */}
            <div className="flex-1 overflow-y-auto max-h-[340px] min-h-[240px] divide-y divide-slate-200/60 dark:divide-[#222c42]">
              {queue.length === 0 ? (
                <div className="h-full min-h-[220px] flex flex-col items-center justify-center px-6 text-center text-slate-400 dark:text-slate-500 gap-2">
                  <Layers className="h-8 w-8 opacity-40" />
                  <div className="font-medium text-slate-600 dark:text-slate-300">Серия пока пуста</div>
                  <div className="max-w-xs text-[11px]">
                    Кликайте по профилям слева, удерживайте <kbd className="px-1.5 py-0.5 rounded bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-200">Shift</kbd> для выделения диапазона или нажмите «+Все» на нужной папке
                  </div>
                </div>
              ) : (
                queue.map((item, idx) => {
                  const slot = timelinePreview.byUid.get(item.uid);
                  const orderLabel =
                    slot && slot.orderStart !== slot.orderEnd
                      ? `${slot.orderStart}–${slot.orderEnd}`
                      : String(slot?.orderStart ?? idx + 1);

                  return (
                    <div
                      key={item.uid}
                      draggable
                      onDragStart={() => setDragIdx(idx)}
                      onDragOver={(e) => {
                        e.preventDefault();
                        if (dragOverIdx !== idx) setDragOverIdx(idx);
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        if (dragIdx != null && dragIdx !== idx) {
                          setQueue((prev) => {
                            const copy = [...prev];
                            const [moved] = copy.splice(dragIdx, 1);
                            copy.splice(idx, 0, moved);
                            return copy;
                          });
                        }
                        setDragIdx(null);
                        setDragOverIdx(null);
                      }}
                      onDragEnd={() => {
                        setDragIdx(null);
                        setDragOverIdx(null);
                      }}
                      className={cn(
                        'px-2.5 py-2 flex items-center justify-between gap-2 bg-white/70 dark:bg-[#141b2a] hover:bg-white dark:hover:bg-[#192235] transition-colors',
                        dragOverIdx === idx && dragIdx !== idx && 'ring-2 ring-inset ring-indigo-500 bg-indigo-50/40 dark:bg-indigo-500/15',
                        !item.valid && 'bg-rose-50/60 dark:bg-rose-950/25'
                      )}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-grab active:cursor-grabbing shrink-0"
                          title="Перетащите для смены порядка"
                        >
                          <GripVertical className="h-3.5 w-3.5" />
                        </span>
                        <span className="inline-flex items-center justify-center min-w-6 h-5 px-1.5 rounded bg-slate-200/80 dark:bg-[#25314a] text-[10px] font-bold text-slate-700 dark:text-slate-200 shrink-0">
                          {orderLabel}
                        </span>
                        <div className="min-w-0">
                          <div className="font-medium text-slate-900 dark:text-slate-100 truncate flex items-center gap-1.5">
                            {multiScriptInQueue && (
                              <span className="px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-800 dark:bg-indigo-500/25 dark:text-indigo-200 text-[10px] shrink-0">
                                {item.scriptName}
                              </span>
                            )}
                            <span className="truncate">{item.profileName}</span>
                            {!item.valid && <Badge variant="danger">Не готов</Badge>}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center gap-2">
                            {slot && (
                              <span className="font-mono text-indigo-700 dark:text-indigo-300">
                                {fmtClockTime(slot.startMs)} – {fmtClockTime(slot.endMs)}
                              </span>
                            )}
                            <span>·</span>
                            <span>{fmtDurationSec(item.durationSec)}</span>
                            {item.folder && (
                              <>
                                <span>·</span>
                                <span className="truncate max-w-28">📁 {item.folder}</span>
                              </>
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Управление повторами, позицией и удалением */}
                      <div className="flex items-center gap-1 shrink-0">
                        <div
                          className="inline-flex items-center rounded-md border border-slate-200 dark:border-[#32405f] bg-slate-50 dark:bg-[#0e1420]"
                          title="Сколько раз подряд запустить этот профиль"
                        >
                          <button
                            type="button"
                            onClick={() => updateRepeat(item.uid, item.repeatCount - 1)}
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
                            onClick={() => updateRepeat(item.uid, item.repeatCount + 1)}
                            className="px-1.5 py-0.5 text-slate-500 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                          >
                            +
                          </button>
                        </div>

                        <button
                          type="button"
                          onClick={() => duplicateEntry(idx)}
                          title="Дублировать отдельной строкой (например, чтобы переставить в конец)"
                          className="p-1 rounded text-slate-400 hover:text-indigo-600 hover:bg-slate-100 dark:hover:bg-[#25314a] dark:hover:text-indigo-300 cursor-pointer"
                        >
                          <Repeat className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => moveItem(idx, -1)}
                          disabled={idx === 0}
                          title="Поднять выше"
                          className="p-1 rounded text-slate-400 hover:text-slate-700 hover:bg-slate-100 dark:hover:bg-[#25314a] dark:hover:text-slate-100 disabled:opacity-25 cursor-pointer"
                        >
                          <ArrowUp className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => moveItem(idx, 1)}
                          disabled={idx === queue.length - 1}
                          title="Опустить ниже"
                          className="p-1 rounded text-slate-400 hover:text-slate-700 hover:bg-slate-100 dark:hover:bg-[#25314a] dark:hover:text-slate-100 disabled:opacity-25 cursor-pointer"
                        >
                          <ArrowDown className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setQueue((prev) => prev.filter((x) => x.uid !== item.uid))}
                          title="Убрать из серии"
                          className="p-1 rounded text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/20 dark:hover:text-rose-300 cursor-pointer"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>

        {/* НИЖНЯЯ ПАНЕЛЬ НАСТРОЕК РАЗМЕЩЕНИЯ И ПАУЗ */}
        <div className="rounded-xl border border-slate-200 dark:border-[#2c3854] bg-slate-50/60 dark:bg-[#121927] p-3.5 space-y-3">
          <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-start">
            {/* Режим размещения в очереди */}
            <div className="md:col-span-7 space-y-1.5">
              <label className="block font-semibold text-slate-700 dark:text-slate-200">
                Куда поставить серию
              </label>
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    { id: 'BACK', label: 'В конец очереди', desc: 'После всех ожидающих' },
                    { id: 'FRONT', label: 'В начало очереди', desc: 'Сдвинуть текущую очередь' },
                    { id: 'AUTO', label: 'Авто-окно', desc: 'Первое свободное окно' },
                    { id: 'AT_TIME', label: 'Ко времени…', desc: 'Точный старт 1-го теста' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setPlacement(opt.id)}
                    title={opt.desc}
                    className={cn(
                      'px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer',
                      placement === opt.id
                        ? 'bg-indigo-600 border-indigo-600 text-white dark:bg-indigo-500 dark:border-indigo-400'
                        : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-100 dark:bg-[#1b2437] dark:border-[#364566] dark:text-slate-200 dark:hover:bg-[#243049]'
                    )}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              {placement === 'AT_TIME' && (
                <div className="pt-1.5 flex flex-wrap items-center gap-1.5">
                  <Input
                    type="datetime-local"
                    value={customRunAt}
                    onChange={(e) => setCustomRunAt(e.target.value)}
                    className="h-8 w-48 text-xs font-mono"
                  />
                  <button
                    type="button"
                    onClick={() => setCustomRunAt(buildPresetLocalTime(20, 0))}
                    className="px-2 py-1 rounded bg-slate-200/70 hover:bg-slate-200 dark:bg-[#232f47] dark:hover:bg-[#2d3c5a] text-[11px] cursor-pointer"
                  >
                    20:00
                  </button>
                  <button
                    type="button"
                    onClick={() => setCustomRunAt(buildPresetLocalTime(22, 0))}
                    className="px-2 py-1 rounded bg-slate-200/70 hover:bg-slate-200 dark:bg-[#232f47] dark:hover:bg-[#2d3c5a] text-[11px] cursor-pointer"
                  >
                    22:00
                  </button>
                  <button
                    type="button"
                    onClick={() => setCustomRunAt(buildPresetLocalTime(1, 0))}
                    className="px-2 py-1 rounded bg-slate-200/70 hover:bg-slate-200 dark:bg-[#232f47] dark:hover:bg-[#2d3c5a] text-[11px] cursor-pointer"
                  >
                    Ночью 01:00
                  </button>
                  <button
                    type="button"
                    onClick={() => setCustomRunAt(buildPresetLocalTime(9, 0, true))}
                    className="px-2 py-1 rounded bg-slate-200/70 hover:bg-slate-200 dark:bg-[#232f47] dark:hover:bg-[#2d3c5a] text-[11px] cursor-pointer"
                  >
                    Завтра 09:00
                  </button>
                </div>
              )}
            </div>

            {/* Пауза между прогонами */}
            <div className="md:col-span-5 space-y-1.5">
              <label className="block font-semibold text-slate-700 dark:text-slate-200">
                Пауза между прогонами (мин. 5 мин на остывание)
              </label>
              <div className="flex flex-wrap items-center gap-1.5">
                {[5, 10, 15, 30].map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setGapMinutes(m)}
                    className={cn(
                      'px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer',
                      gapMinutes === m
                        ? 'bg-indigo-600 border-indigo-600 text-white dark:bg-indigo-500 dark:border-indigo-400'
                        : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-100 dark:bg-[#1b2437] dark:border-[#364566] dark:text-slate-200 dark:hover:bg-[#243049]'
                    )}
                  >
                    {m} мин
                  </button>
                ))}
                <Input
                  type="number"
                  min={5}
                  max={1440}
                  value={gapMinutes}
                  onChange={(e) => setGapMinutes(Math.max(5, Number(e.target.value) || 5))}
                  className="h-8 w-20 text-xs font-mono"
                />
              </div>
            </div>
          </div>

          {/* Автосдвиг + кнопка раскрытия расширенных опций (генераторы, масштаб %) */}
          <div className="pt-2 border-t border-slate-200/70 dark:border-[#243049] flex flex-wrap items-center justify-between gap-3">
            <Switch
              checked={shiftForward}
              onChange={setShiftForward}
              label={
                <span className="text-xs text-slate-700 dark:text-slate-300">
                  Автосдвиг очереди (запускать следующий профиль раньше, если предыдущий остановился досрочно)
                </span>
              }
            />

            <button
              type="button"
              onClick={() => setShowAdvanced((v) => !v)}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-indigo-600 hover:text-indigo-700 dark:text-indigo-400 dark:hover:text-indigo-300 cursor-pointer"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              {showAdvanced ? 'Скрыть доп. параметры' : 'Генераторы и масштаб интенсивности…'}
              {(genMode !== 'profile' || scalePct !== 100) && <Badge variant="warning">изменено</Badge>}
            </button>
          </div>

          {showAdvanced && (
            <div className="pt-2.5 border-t border-slate-200/70 dark:border-[#243049] grid grid-cols-1 md:grid-cols-2 gap-4">
              {/* Генераторы */}
              <div className="space-y-2">
                <label className="flex items-center gap-1.5 font-semibold text-slate-700 dark:text-slate-200">
                  <Server className="h-3.5 w-3.5 text-slate-400" />
                  Генераторы для серии
                </label>
                <div className="flex flex-wrap gap-1.5">
                  {(
                    [
                      { id: 'profile', label: 'Как в профиле / скрипте' },
                      { id: 'count', label: 'Задать количество' },
                      { id: 'specific', label: 'Конкретные серверы' },
                    ] as const
                  ).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => setGenMode(m.id)}
                      className={cn(
                        'px-2.5 py-1 rounded-md text-[11px] font-medium border cursor-pointer',
                        genMode === m.id
                          ? 'bg-indigo-600 border-indigo-600 text-white dark:bg-indigo-500 dark:border-indigo-400'
                          : 'bg-white border-slate-300 text-slate-700 dark:bg-[#1b2437] dark:border-[#364566] dark:text-slate-200'
                      )}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
                {genMode === 'count' && (
                  <div className="flex items-center gap-2">
                    <Input
                      type="number"
                      min={1}
                      max={Math.max(1, generators.length || 50)}
                      value={genCount}
                      onChange={(e) => setGenCount(Math.max(1, Number(e.target.value) || 1))}
                      className="h-8 w-24 text-xs font-mono"
                    />
                    <span className="text-[11px] text-slate-500 dark:text-slate-400">
                      генераторов на каждый прогон серии
                    </span>
                  </div>
                )}
                {genMode === 'specific' && (
                  <div className="flex flex-wrap gap-1.5 pt-0.5">
                    {generators.length === 0 ? (
                      <span className="text-slate-400">Нет зарегистрированных генераторов</span>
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
                                : 'bg-white border-slate-300 text-slate-700 dark:bg-[#1b2437] dark:border-[#364566] dark:text-slate-200'
                            )}
                          >
                            <span
                              className={cn(
                                'h-2 w-2 rounded-full',
                                g.status === 'ONLINE' ? 'bg-emerald-400' : 'bg-slate-400'
                              )}
                            />
                            <span>{g.name}</span>
                          </button>
                        );
                      })
                    )}
                  </div>
                )}
              </div>

              {/* Общий масштаб интенсивности */}
              <div className="space-y-2">
                <label className="block font-semibold text-slate-700 dark:text-slate-200">
                  Масштаб интенсивности всех операций (%)
                </label>
                <div className="flex flex-wrap items-center gap-1.5">
                  {[50, 80, 100, 120, 150].map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => setScalePct(p)}
                      className={cn(
                        'px-2.5 py-1 rounded-md text-[11px] font-medium border cursor-pointer',
                        scalePct === p
                          ? 'bg-indigo-600 border-indigo-600 text-white dark:bg-indigo-500 dark:border-indigo-400'
                          : 'bg-white border-slate-300 text-slate-700 dark:bg-[#1b2437] dark:border-[#364566] dark:text-slate-200'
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
                    className="h-8 w-20 text-xs font-mono"
                  />
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  100% — точная интенсивность каждого профиля без изменений. Переменные окружения берутся из каждого профиля индивидуально.
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
