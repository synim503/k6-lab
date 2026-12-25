import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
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
  openModalStack,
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
import { ScheduleTimeline, toLocalDatetimeValue } from '@/components/schedule/ScheduleTimeline';
import { HostKeyConfirmModal } from '@/components/shared/HostKeyConfirmModal';
import { useConfirm } from '@/components/ui/ConfirmContext';
import { useAuth } from '@/context/AuthContext';
import { cn, fmtClockTime, fmtDateTime, fmtDurationSec, fmtShortDate, groupProfilesByFolder } from '@/lib/utils';
import type { HostKeyPromptState, ScriptScheduleDto, ScriptScheduleProfileDto } from '@/types/domain';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronsDown,
  ChevronsUp,
  Clock,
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
type QuickPlacementMode = 'auto' | 'at_time' | 'front' | 'back';
type QuickTimePresetId = '+5m' | '+15m' | '+1h' | '22:00' | '00:00' | 'after_queue';

const QUICK_PLACEMENT_OPTIONS: { value: QuickPlacementMode; label: string }[] = [
  { value: 'auto', label: 'Авто-окно' },
  { value: 'at_time', label: 'Ко времени' },
  { value: 'front', label: 'В начало' },
  { value: 'back', label: 'В конец' },
];

function buildQuickClockTime(hour: number, minute = 0): string {
  const now = new Date();
  const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
  if (target.getTime() <= now.getTime() + 90_000) {
    target.setDate(target.getDate() + 1);
  }
  return toLocalDatetimeValue(target.getTime());
}

function buildQuickOffsetTime(offsetMin: number): string {
  const target = new Date(Date.now() + offsetMin * 60_000);
  target.setSeconds(0, 0);
  return toLocalDatetimeValue(target.getTime());
}

function fmtCountdown(runAt?: string | null, nowMs: number = Date.now()): string {
  if (!runAt) return 'скоро';
  const diffSec = Math.floor((Date.parse(runAt) - nowMs) / 1000);
  if (Number.isNaN(diffSec) || diffSec <= 5) return 'сейчас';
  if (diffSec < 60) return `через ${diffSec} с`;
  const m = Math.floor(diffSec / 60);
  if (m < 60) return `через ${m} мин`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm > 0 ? `через ${h} ч ${rm} мин` : `через ${h} ч`;
}

const LiveCountdown = React.memo(function LiveCountdown({ runAt }: { runAt?: string | null }) {
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!runAt) return;
    const targetMs = Date.parse(runAt);
    if (!Number.isFinite(targetMs)) return;

    let timerId: number | null = null;
    const scheduleNext = () => {
      if (timerId !== null) window.clearTimeout(timerId);
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        timerId = null;
        return;
      }
      const diffMs = targetMs - Date.now();
      const delay = diffMs <= 90_000 && diffMs > -15_000 ? 1_000 : 15_000;
      timerId = window.setTimeout(() => {
        setTick((n) => (n + 1) & 0xffff);
        scheduleNext();
      }, delay);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        setTick((n) => (n + 1) & 0xffff);
        scheduleNext();
      } else if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    };

    scheduleNext();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      if (timerId !== null) window.clearTimeout(timerId);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [runAt]);

  return <>{fmtCountdown(runAt)}</>;
});

function fmtTimeOnly(val?: string | number | null): string {
  return fmtClockTime(val);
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

interface ScheduleTableRowProps {
  item: any;
  qPos: number | undefined;
  repeatIdx: number | undefined;
  repeatTotal: number | undefined;
  isSelected: boolean;
  isHighlighted: boolean;
  isDragOver: boolean;
  isFirstPending: boolean;
  isLastPending: boolean;
  canEdit: boolean;
  canDrag: boolean;
  canAcceptDrop: boolean;
  isStartingNow: boolean;
  isActionBusy: boolean;
  onToggleSelect: (id: number, checked: boolean) => void;
  onDragStartRow: (id: number) => void;
  onDragOverRow: (id: number) => void;
  onDragLeaveRow: (id: number) => void;
  onDropRow: (id: number) => void;
  onDragEndRow: () => void;
  onRunAction: (url: string, body?: any) => void;
  onOpenQuickPrefill: (item: any) => void;
}

const ScheduleTableRow = React.memo(function ScheduleTableRow({
  item: it,
  qPos,
  repeatIdx,
  repeatTotal,
  isSelected,
  isHighlighted,
  isDragOver,
  isFirstPending,
  isLastPending,
  canEdit,
  canDrag,
  canAcceptDrop,
  isStartingNow,
  isActionBusy,
  onToggleSelect,
  onDragStartRow,
  onDragOverRow,
  onDragLeaveRow,
  onDropRow,
  onDragEndRow,
  onRunAction,
  onOpenQuickPrefill,
}: ScheduleTableRowProps) {
  const durMin = Math.max(1, Math.round((it.durationSec || 300) / 60));
  const startMs = Date.parse(it.runAt);
  const endMs = Number.isFinite(startMs) ? startMs + durMin * 60_000 : null;

  const intensityEntries = Object.entries(it.intensity || {}).filter(
    ([, v]) => Number(v) !== 100 && Number.isFinite(Number(v))
  );
  const envKeys = it.env && typeof it.env === 'object' ? Object.keys(it.env) : [];

  return (
    <tr
      id={`sch-row-${it.id}`}
      draggable={canDrag}
      onDragStart={() => {
        if (canDrag) onDragStartRow(it.id);
      }}
      onDragOver={(e) => {
        if (canAcceptDrop) {
          e.preventDefault();
          onDragOverRow(it.id);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        onDragLeaveRow(it.id);
      }}
      onDrop={(e) => {
        e.preventDefault();
        onDropRow(it.id);
      }}
      onDragEnd={onDragEndRow}
      className={cn(
        'transition-colors',
        isHighlighted
          ? 'bg-amber-50/90 dark:bg-amber-500/15'
          : isDragOver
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
              checked={isSelected}
              onChange={(e) => onToggleSelect(it.id, e.target.checked)}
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
            <LiveCountdown runAt={it.runAt} />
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
        {endMs != null && (
          <div className="mt-0.5 font-mono text-[11px] text-slate-400 dark:text-slate-500">
            {fmtTimeOnly(it.runAt)} → {fmtTimeOnly(endMs)}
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
                  onRunAction(`/api/v1/schedule/${it.id}/shift`, { shiftForward: !it.shiftForward })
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

          {repeatIdx != null && repeatTotal != null && (
            <span className="font-mono text-[10px] font-medium text-slate-500 dark:text-slate-400">
              Серия {repeatIdx}/{repeatTotal}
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
              loading={isStartingNow}
              title="Запустить немедленно"
              onClick={() => onRunAction(`/api/v1/schedule/${it.id}/start-now`)}
              className="border-emerald-300 text-emerald-700 hover:bg-emerald-50 dark:border-emerald-500/40 dark:text-emerald-300 dark:hover:bg-emerald-500/15"
            >
              <Play className="h-3 w-3 fill-current" />
              Старт
            </Button>

            <div className="inline-flex items-center rounded-lg border border-slate-200 bg-white dark:border-[#2d3a54] dark:bg-[#151d2c] overflow-hidden">
              <button
                type="button"
                disabled={isFirstPending || isActionBusy}
                title="В начало очереди"
                onClick={() => onRunAction(`/api/v1/schedule/${it.id}/move`, { position: 'front' })}
                className="p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-[#1e283d] dark:hover:text-white disabled:opacity-30 disabled:pointer-events-none border-r border-slate-200/80 dark:border-[#2d3a54] cursor-pointer"
              >
                <ChevronsUp className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                disabled={isFirstPending || isActionBusy}
                title="Выше"
                onClick={() => onRunAction(`/api/v1/schedule/${it.id}/move`, { position: 'up' })}
                className="p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-[#1e283d] dark:hover:text-white disabled:opacity-30 disabled:pointer-events-none border-r border-slate-200/80 dark:border-[#2d3a54] cursor-pointer"
              >
                <ArrowUp className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                disabled={isLastPending || isActionBusy}
                title="Ниже"
                onClick={() => onRunAction(`/api/v1/schedule/${it.id}/move`, { position: 'down' })}
                className="p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-[#1e283d] dark:hover:text-white disabled:opacity-30 disabled:pointer-events-none border-r border-slate-200/80 dark:border-[#2d3a54] cursor-pointer"
              >
                <ArrowDown className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                disabled={isLastPending || isActionBusy}
                title="В конец очереди"
                onClick={() => onRunAction(`/api/v1/schedule/${it.id}/move`, { position: 'back' })}
                className="p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-[#1e283d] dark:hover:text-white disabled:opacity-30 disabled:pointer-events-none cursor-pointer"
              >
                <ChevronsDown className="h-3.5 w-3.5" />
              </button>
            </div>

            <button
              type="button"
              title="Запланировать ещё по этому образцу (выбор времени)"
              onClick={() => onOpenQuickPrefill(it)}
              className="rounded-lg border border-transparent p-1.5 text-slate-400 hover:border-indigo-200 hover:bg-indigo-50 hover:text-indigo-600 dark:hover:border-indigo-500/40 dark:hover:bg-indigo-500/15 dark:hover:text-indigo-300 transition-colors cursor-pointer"
            >
              <CalendarClock className="h-4 w-4" />
            </button>

            <button
              type="button"
              disabled={isActionBusy}
              title="Отменить запуск"
              onClick={() => onRunAction(`/api/v1/schedule/${it.id}/cancel`)}
              className="rounded-lg border border-transparent p-1.5 text-slate-400 hover:border-rose-200 hover:bg-rose-50 hover:text-rose-600 dark:hover:border-rose-500/40 dark:hover:bg-rose-500/15 dark:hover:text-rose-300 disabled:opacity-40 transition-colors cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        ) : (
          <div className="inline-flex items-center gap-1">
            <div className="inline-flex items-center rounded-lg border border-slate-200 bg-white dark:border-[#2d3a54] dark:bg-[#151d2c] overflow-hidden">
              <button
                type="button"
                disabled={isActionBusy}
                title="Поставить первым в очередь"
                onClick={() => onRunAction(`/api/v1/schedule/${it.id}/requeue`, { position: 'front' })}
                className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-slate-700 hover:bg-indigo-50 hover:text-indigo-700 dark:text-slate-200 dark:hover:bg-indigo-500/20 dark:hover:text-indigo-200 border-r border-slate-200 dark:border-[#2d3a54] disabled:opacity-40 cursor-pointer"
              >
                <ChevronsUp className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                В начало
              </button>
              <button
                type="button"
                disabled={isActionBusy}
                title="Поставить в конец очереди"
                onClick={() => onRunAction(`/api/v1/schedule/${it.id}/requeue`, { position: 'back' })}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-[#1e283d] disabled:opacity-40 cursor-pointer"
              >
                <RotateCcw className="h-3 w-3 text-slate-500 dark:text-slate-400" />
                Повторить
              </button>
            </div>
            <button
              type="button"
              title="Запланировать на выбранное время"
              onClick={() => onOpenQuickPrefill(it)}
              className="rounded-lg border border-slate-200 bg-white dark:border-[#2d3a54] dark:bg-[#151d2c] p-1.5 text-slate-500 hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700 dark:text-slate-300 dark:hover:border-indigo-400/50 dark:hover:bg-indigo-500/20 dark:hover:text-indigo-200 transition-colors cursor-pointer"
            >
              <CalendarClock className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </td>
    </tr>
  );
});

export function SchedulePage() {
  const { isAdmin, canEdit } = useAuth();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const qc = useQueryClient();

  const [viewTab, setViewTab] = useState<MainViewTab>('queue');
  const [historyFilter, setHistoryFilter] = useState<HistoryStatusFilter>('all');
  const [showInlineTimeline, setShowInlineTimeline] = useState(false);
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [highlightId, setHighlightId] = useState<number | null>(null);
  const [dragScheduleId, setDragScheduleId] = useState<number | null>(null);
  const [dragOverId, setDragOverId] = useState<number | null>(null);
  const dragScheduleIdRef = useRef<number | null>(null);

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
  const [qmPos, setQmPos] = useState<QuickPlacementMode>('auto');
  const [qmRunAt, setQmRunAt] = useState<string>(() => buildQuickOffsetTime(15));
  const [qmPreset, setQmPreset] = useState<QuickTimePresetId | null>(null);
  const [qmShift, setQmShift] = useState(true);
  const [qmSubmitting, setQmSubmitting] = useState(false);
  const [qmError, setQmError] = useState<string | null>(null);

  // Импорт расписания (JSON)
  const [impOpen, setImpOpen] = useState(false);
  const [impJson, setImpJson] = useState('');
  const [impGapMin, setImpGapMin] = useState(5);
  const [importingSchedule, setImportingSchedule] = useState(false);

  // Импорт профилей нагрузки (JSON)
  const [impProfOpen, setImpProfOpen] = useState(false);
  const [impProfJson, setImpProfJson] = useState('');
  const [impProfSeq, setImpProfSeq] = useState(false);
  const [impProfRepeat, setImpProfRepeat] = useState('');
  const [impProfGap, setImpProfGap] = useState(5);
  const [importingProfiles, setImportingProfiles] = useState(false);

  // Импорт защит Guards (JSON)
  const [impGuardsOpen, setImpGuardsOpen] = useState(false);
  const [impGuardsJson, setImpGuardsJson] = useState('');
  const [importingGuards, setImportingGuards] = useState(false);

  // Модалка правила Guard
  const [guardModal, setGuardModal] = useState<any | null>(null);
  const guardModalRef = useRef<any | null>(null);
  guardModalRef.current = guardModal;
  const { sources: promSources } = usePromSources(viewTab === 'guards' || Boolean(guardModal));
  const [promTestRes, setPromTestRes] = useState<any | null>(null);
  const [sshTestRes, setSshTestRes] = useState<any | null>(null);
  const [testingGuard, setTestingGuard] = useState(false);
  const [savingGuard, setSavingGuard] = useState(false);
  const [guardSaveError, setGuardSaveError] = useState<string | null>(null);
  const [guardFeedbackById, setGuardFeedbackById] = useState<
    Record<number, { ok: boolean; message: string }>
  >({});
  const [hostKeyPrompt, setHostKeyPrompt] = useState<HostKeyPromptState | null>(null);

  useEffect(() => {
    if (!ioMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (ioMenuRef.current && !ioMenuRef.current.contains(e.target as Node)) {
        setIoMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && openModalStack.length === 0) {
        e.preventDefault();
        e.stopImmediatePropagation();
        setIoMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [ioMenuOpen]);

  const { data, isLoading } = useQuery<any>({
    queryKey: ['schedule'],
    queryFn: ({ signal }) => apiFetch('/api/v1/schedule', { signal }),
    refetchInterval: (query) => {
      const d = query.state.data as any;
      if ((d?.activeRuns?.length ?? 0) > 0) return 5_000;
      if (!d?.paused && Array.isArray(d?.items)) {
        const soonLimit = Date.now() + 120_000;
        const hasImminent = d.items.some((i: any) => {
          if (i?.status === 'STARTING') return true;
          if (!i?.pending || i?.enabled === false) return false;
          const rawRunAt = i.nextRunAt ?? i.runAt;
          const ts = rawRunAt ? Date.parse(rawRunAt) : NaN;
          return Number.isFinite(ts) && ts <= soonLimit;
        });
        if (hasImminent) return 5_000;
      }
      return 20_000;
    },
    refetchIntervalInBackground: false,
    placeholderData: keepPreviousData,
  });

  const refresh = useCallback(() => {
    qc.invalidateQueries({ queryKey: ['schedule'] });
    qc.invalidateQueries({ queryKey: ['schedule-timeline'] });
    qc.invalidateQueries({ queryKey: ['schedule-timeline-range'] });
    qc.invalidateQueries({ queryKey: ['dashboard'] });
  }, [qc]);

  const actionMut = useMutation({
    mutationFn: ({ url, body }: { url: string; body?: any; guardId?: number }) =>
      apiFetch(url, { method: 'POST', body }),
    onSuccess: (res: any, vars) => {
      if (vars.guardId != null) {
        if (res?.message) {
          setGuardFeedbackById((prev) => ({
            ...prev,
            [vars.guardId!]: { ok: true, message: String(res.message) },
          }));
        } else {
          setGuardFeedbackById((prev) => {
            if (!(vars.guardId! in prev)) return prev;
            const next = { ...prev };
            delete next[vars.guardId!];
            return next;
          });
        }
      }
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
    onError: (err: any, vars) => {
      const msg = err?.message || 'Ошибка выполнения операции';
      if (vars.guardId != null) {
        setGuardFeedbackById((prev) => ({
          ...prev,
          [vars.guardId!]: { ok: false, message: msg },
        }));
      }
      toast.error(msg);
    },
    onSettled: () => {
      refresh();
    },
  });

  const actionMutate = actionMut.mutate;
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

  const items = useMemo(() => {
    const raw: any[] = data?.items || [];
    return raw.map((it) => ({
      ...it,
      _searchHaystack: `${it.id} ${it.scriptName || ''} ${it.profileName || ''} ${(it.generatorNames || []).join(' ')} ${
        it.createdBy || ''
      }`.toLowerCase(),
    }));
  }, [data?.items]);

  const activeRuns: any[] = data?.activeRuns || [];
  const guards = useMemo(() => {
    const raw: any[] = data?.guards || [];
    return raw.map((g) => ({
      ...g,
      _searchHaystack: `${g.name || ''} ${g.promql || ''} ${g.hostSummary || ''}`.toLowerCase(),
    }));
  }, [data?.guards]);

  const scripts: ScriptScheduleDto[] = data?.scripts || [];
  const sshCredentials: any[] = data?.sshCredentials || [];
  const generators: any[] = data?.generators || [];

  const scriptsRef = useRef<ScriptScheduleDto[]>(scripts);
  scriptsRef.current = scripts;

  const pendingSorted = useMemo(
    () =>
      items
        .filter((i) => i.pending)
        .slice()
        .sort((a, b) => Date.parse(a.runAt) - Date.parse(b.runAt)),
    [items]
  );

  const pendingSortedRef = useRef<any[]>(pendingSorted);
  pendingSortedRef.current = pendingSorted;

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
          return Date.parse(a.runAt) - Date.parse(b.runAt);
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
      const fin = Date.parse(it.runAt) + durMin * 60_000;
      if (fin > maxMs) maxMs = fin;
    }
    return maxMs > 0 ? new Date(maxMs).toISOString() : null;
  }, [pendingSorted]);

  const freeGenCount = useMemo(() => generators.filter((g) => g.availableForRuns).length, [generators]);
  const onlineGenCount = useMemo(() => generators.filter((g) => g.status === 'ONLINE').length, [generators]);

  const visibleTableItems = useMemo(() => {
    const base =
      viewTab === 'history'
        ? historyFilter === 'started'
          ? startedHistoryItems
          : historyFilter === 'failed'
            ? otherHistoryItems
            : historyItems
        : upcomingItems;

    const q = deferredSearch.trim().toLowerCase();
    if (!q) return base;
    return base.filter((it) => it._searchHaystack.includes(q));
  }, [viewTab, historyFilter, startedHistoryItems, otherHistoryItems, historyItems, upcomingItems, deferredSearch]);

  const visibleGuards = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    if (!q || viewTab !== 'guards') return guards;
    return guards.filter((g: any) => g._searchHaystack.includes(q));
  }, [guards, deferredSearch, viewTab]);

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

  // Квантование b.to активных прогонов по 15-секундным корзинам, чтобы 5-секундный опрос не сбрасывал мемоизацию Ганта без структурных изменений
  const prevTimelineSnapRef = useRef<{ sig: string; val: any } | null>(null);
  const stableTimeline = useMemo(() => {
    const tl = data?.timeline;
    if (!tl) return null;
    const minuteBucket = Math.floor((tl.nowMs || 0) / 60_000);
    const genSig = (tl.generators || []).map((g: any) => `${g.id}:${g.online ? 1 : 0}:${g.slots}`).join(',');
    const quantizedBars = (tl.bars || []).map((b: any) => {
      if (b.kind === 'run' && !b.historical) {
        const qTo = typeof b.to === 'number' ? Math.ceil(b.to / 15_000) * 15_000 : b.to;
        const qBusyTo = typeof b.busyTo === 'number' ? Math.ceil(b.busyTo / 15_000) * 15_000 : b.busyTo;
        return qTo === b.to && qBusyTo === b.busyTo ? b : { ...b, to: qTo, busyTo: qBusyTo };
      }
      return b;
    });
    const barSig = quantizedBars
      .map(
        (b: any) =>
          `${b.kind}:${b.runId ?? ''}:${b.scheduleId ?? ''}:${b.generatorId ?? ''}:${b.from}:${b.to}:${b.busyTo ?? ''}:${b.status ?? ''}`
      )
      .join(';');
    const sig = `${minuteBucket}|${genSig}|${barSig}`;
    if (prevTimelineSnapRef.current && prevTimelineSnapRef.current.sig === sig) {
      return prevTimelineSnapRef.current.val;
    }
    const nextVal = { ...tl, bars: quantizedBars };
    prevTimelineSnapRef.current = { sig, val: nextVal };
    return nextVal;
  }, [data?.timeline]);

  const runGuardPromqlTest = useCallback(async () => {
    const gm = guardModalRef.current;
    if (!gm || !gm.promql?.trim()) return;
    setPromTestRes(null);
    setTestingGuard(true);
    try {
      const parsedThr = Number(String(gm.threshold ?? '').trim().replace(',', '.'));
      const thrVal = Number.isFinite(parsedThr) ? parsedThr : 0;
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

  const handleToggleSelectRow = useCallback((id: number, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const handleDragStartRow = useCallback((id: number) => {
    dragScheduleIdRef.current = id;
    setDragScheduleId(id);
  }, []);

  const handleDragOverRow = useCallback((id: number) => {
    const curDrag = dragScheduleIdRef.current;
    if (curDrag && curDrag !== id) {
      setDragOverId((prev) => (prev === id ? prev : id));
    }
  }, []);

  const handleDragLeaveRow = useCallback((id: number) => {
    setDragOverId((prev) => (prev === id ? null : prev));
  }, []);

  const handleDropReorder = useCallback(
    (targetId: number) => {
      const fromId = dragScheduleIdRef.current;
      dragScheduleIdRef.current = null;
      setDragScheduleId(null);
      setDragOverId(null);
      if (!fromId || fromId === targetId) return;

      const ids = pendingSortedRef.current.map((p) => p.id);
      const fromIdx = ids.indexOf(fromId);
      const toIdx = ids.indexOf(targetId);
      if (fromIdx < 0 || toIdx < 0) return;

      const reordered = [...ids];
      const [moved] = reordered.splice(fromIdx, 1);
      reordered.splice(toIdx, 0, moved);
      actionMutate({ url: '/api/v1/schedule/reorder', body: { ids: reordered } });
    },
    [actionMutate]
  );

  const handleDragEndRow = useCallback(() => {
    dragScheduleIdRef.current = null;
    setDragScheduleId(null);
    setDragOverId(null);
  }, []);

  const handleRunRowAction = useCallback(
    (url: string, body?: any) => {
      actionMutate({ url, body });
    },
    [actionMutate]
  );

  const openQuickModal = useCallback(
    (prefill?: {
      scriptId?: number;
      profileId?: number | null;
      count?: number;
      shift?: boolean;
    }) => {
      setIoMenuOpen(false);
      setQmError(null);
      const curScripts = scriptsRef.current;
      const targetScript =
        (prefill?.scriptId != null && curScripts.find((s) => Number(s.id) === Number(prefill.scriptId))) ||
        curScripts[0];
      if (targetScript) {
        setQmScriptId(String(targetScript.id));
        const nextProfId = prefill?.profileId != null ? String(prefill.profileId) : '';
        setQmProfileId(nextProfId);
        const matchedProf = nextProfId
          ? (targetScript.profiles || []).find((p) => String(p.id) === nextProfId)
          : null;
        setQmCount(
          Math.max(
            1,
            prefill?.count || matchedProf?.generatorCount || targetScript.generatorCount || 1
          )
        );
      }
      setQmPos('auto');
      setQmRunAt(buildQuickOffsetTime(15));
      setQmPreset(null);
      setQmShift(prefill?.shift ?? true);
      setQuickOpen(true);
    },
    []
  );

  const handleOpenQuickFromRow = useCallback(
    (it: any) => {
      openQuickModal({
        scriptId: it.scriptId,
        profileId: it.profileId ?? null,
        count: it.generatorCount || 1,
        shift: Boolean(it.shiftForward),
      });
    },
    [openQuickModal]
  );

  const applyQuickTimePreset = (preset: QuickTimePresetId) => {
    setQmError(null);
    setQmPreset(preset);
    setQmPos('at_time');
    if (preset === '+5m') {
      setQmRunAt(buildQuickOffsetTime(5));
    } else if (preset === '+15m') {
      setQmRunAt(buildQuickOffsetTime(15));
    } else if (preset === '+1h') {
      setQmRunAt(buildQuickOffsetTime(60));
    } else if (preset === '22:00') {
      setQmRunAt(buildQuickClockTime(22, 0));
    } else if (preset === '00:00') {
      setQmRunAt(buildQuickClockTime(0, 0));
    } else if (preset === 'after_queue') {
      const tailMs = queueFinishAt ? Date.parse(queueFinishAt) : NaN;
      const targetMs = Number.isFinite(tailMs)
        ? Math.max(Date.now() + 5 * 60_000, tailMs + 5 * 60_000)
        : Date.now() + 10 * 60_000;
      const aligned = new Date(targetMs);
      aligned.setSeconds(0, 0);
      setQmRunAt(toLocalDatetimeValue(aligned.getTime()));
    }
  };

  const resetActiveFilters = () => {
    setSearch('');
    if (viewTab === 'history') {
      setHistoryFilter('all');
    }
  };

  const openNewGuardModal = () => {
    setIoMenuOpen(false);
    setPromTestRes(null);
    setSshTestRes(null);
    setGuardSaveError(null);
    setGuardModal({
      id: null,
      name: '',
      enabled: true,
      promql: '',
      promSourceId: null,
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

  const selectedScriptObj = useMemo(
    () => (quickOpen ? scripts.find((s: any) => String(s.id) === qmScriptId) : undefined),
    [quickOpen, scripts, qmScriptId]
  );

  const quickGroupedProfiles = useMemo(
    () =>
      quickOpen && selectedScriptObj?.profiles?.length
        ? groupProfilesByFolder<ScriptScheduleProfileDto>(selectedScriptObj.profiles)
        : [],
    [quickOpen, selectedScriptObj]
  );

  if (isLoading || !data) return <Spinner label="Загрузка расписания…" />;

  const { paused, pauseReason } = data;
  const timeline = stableTimeline;
  const selectedQuickProfileObj =
    quickOpen && qmProfileId
      ? (selectedScriptObj?.profiles || []).find((p) => String(p.id) === qmProfileId) || null
      : null;
  const quickEstimatedDurationSec =
    (selectedQuickProfileObj?.durationSec && selectedQuickProfileObj.durationSec > 0
      ? selectedQuickProfileObj.durationSec
      : selectedScriptObj?.baseDurationSec && selectedScriptObj.baseDurationSec > 0
        ? selectedScriptObj.baseDurationSec
        : 0) || 0;
  const quickTargetInvalid = quickOpen
    ? qmProfileId
      ? selectedQuickProfileObj?.valid === false
      : selectedScriptObj?.baseOk === false
    : false;

  const hasSearchFilter = Boolean(search.trim());
  const hasActiveFilters = hasSearchFilter || (viewTab === 'history' && historyFilter !== 'all');
  const isQueueFilteredEmpty =
    viewTab === 'queue' && upcomingItems.length > 0 && visibleTableItems.length === 0 && Boolean(deferredSearch.trim());
  const isHistoryFilteredEmpty =
    viewTab === 'history' &&
    historyItems.length > 0 &&
    visibleTableItems.length === 0 &&
    (Boolean(deferredSearch.trim()) || historyFilter !== 'all');
  const isGuardsFilteredEmpty =
    viewTab === 'guards' && guards.length > 0 && visibleGuards.length === 0 && Boolean(deferredSearch.trim());
  const isBefore22Now = quickOpen ? new Date().getHours() < 22 : false;
  const canDragQueue = canEdit && viewTab === 'queue' && !deferredSearch.trim();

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
                <Button size="sm" disabled={scripts.length === 0} onClick={() => openQuickModal()}>
                  <Plus className="h-3.5 w-3.5" />
                  Запланировать запуск
                </Button>

                <Button
                  variant="secondary"
                  size="sm"
                  disabled={scripts.length === 0}
                  onClick={() => {
                    setIoMenuOpen(false);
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
                    onClick={() => actionMutate({ url: '/api/v1/schedule/resume' })}
                  >
                    <Play className="h-3.5 w-3.5 fill-current" />
                    Возобновить очередь
                  </Button>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    loading={isActionPending('/api/v1/schedule/pause')}
                    onClick={() => actionMutate({ url: '/api/v1/schedule/pause' })}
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
                aria-haspopup="menu"
                aria-expanded={ioMenuOpen}
              >
                Импорт / Экспорт
                <ChevronDown className={cn('h-3.5 w-3.5 transition-transform', ioMenuOpen && 'rotate-180')} />
              </Button>

              {ioMenuOpen && (
                <div
                  role="menu"
                  className="absolute right-0 mt-1.5 z-30 w-64 rounded-xl border border-slate-200 bg-white py-1.5 shadow-lg dark:border-[#2a3650] dark:bg-[#131a28] text-xs"
                >
                  <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                    Расписание и профили
                  </div>
                  <button
                    type="button"
                    role="menuitem"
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
                        role="menuitem"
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
                        role="menuitem"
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
                    role="menuitem"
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
                      role="menuitem"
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
          value={pendingSorted.length > 0 ? <LiveCountdown runAt={pendingSorted[0].runAt} /> : '—'}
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
            setIoMenuOpen(false);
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
            <div className="flex items-center gap-1.5">
              <div className="relative w-56">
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
                    title="Очистить поиск (Esc)"
                    aria-label="Очистить поиск"
                    onClick={() => setSearch('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
              {hasActiveFilters && (
                <Button variant="ghost" size="xs" onClick={resetActiveFilters} title="Сбросить поиск и фильтры">
                  <RotateCcw className="h-3 w-3" />
                  Сбросить фильтры
                </Button>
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
                if (ok) actionMutate({ url: '/api/v1/schedule/cancel-all-pending' });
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
                if (ok) actionMutate({ url: '/api/v1/schedule/clear-history' });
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

      {/* ВЫСОКОСИГНАЛЬНЫЙ БАННЕР ПАУЗЫ ПРЯМО НАД ТАБЛИЦЕЙ ОЧЕРЕДИ (И РАБОЧЕЙ ОБЛАСТЬЮ) */}
      {paused && (
        <div
          role="alert"
          className="rounded-xl border border-amber-300 bg-amber-50/95 dark:border-amber-500/40 dark:bg-amber-500/12 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-950 dark:text-amber-100 shadow-2xs"
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
            <div className="space-y-0.5 tabular-nums">
              <div>
                <strong className="font-semibold">Очередь запусков на паузе — автоматический старт приостановлен.</strong>{' '}
                {pendingSorted.length > 0 ? (
                  <span>
                    В очереди ожидают <strong>{pendingSorted.length}</strong> зап. (ближайший слот:{' '}
                    <strong>{fmtShortDate(pendingSorted[0].runAt)}</strong> · {pendingSorted[0].scriptName}) — тесты не
                    начнутся, пока очередь не возобновлена.
                  </span>
                ) : (
                  <span>Запланированные тесты не будут запускаться автоматически до снятия паузы.</span>
                )}{' '}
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
                <div className="font-medium text-rose-700 dark:text-rose-300">Причина паузы: {pauseReason}</div>
              )}
            </div>
          </div>
          {canEdit && (
            <Button
              variant="success"
              size="sm"
              loading={isActionPending('/api/v1/schedule/resume')}
              onClick={() => actionMutate({ url: '/api/v1/schedule/resume' })}
              className="shrink-0"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              Возобновить очередь
            </Button>
          )}
        </div>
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
                    actionMutate({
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
                    actionMutate({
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
                      actionMutate({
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
                isQueueFilteredEmpty || isHistoryFilteredEmpty
                  ? hasSearchFilter
                    ? 'Записей по поисковому запросу не найдено'
                    : 'Нет записей истории с выбранным статусом'
                  : viewTab === 'queue'
                    ? 'Очередь запусков пуста'
                    : 'История расписания пуста'
              }
              description={
                isQueueFilteredEmpty
                  ? `По запросу «${search.trim()}» совпадений нет (всего в очереди: ${upcomingItems.length}).`
                  : isHistoryFilteredEmpty
                    ? `Скрыто текущими фильтрами записей истории: ${historyItems.length}.`
                    : viewTab === 'queue'
                      ? 'Добавьте одиночный запуск или сформируйте пакетную цепочку профилей.'
                      : undefined
              }
              action={
                isQueueFilteredEmpty || isHistoryFilteredEmpty ? (
                  <Button variant="outline" size="sm" onClick={resetActiveFilters}>
                    <RotateCcw className="h-3.5 w-3.5" />
                    Сбросить фильтры
                  </Button>
                ) : viewTab === 'queue' && canEdit ? (
                  <div className="flex flex-wrap justify-center gap-2">
                    <Button size="sm" disabled={scripts.length === 0} onClick={() => openQuickModal()}>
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
                  {visibleTableItems.map((it) => {
                    const qPos = queueOrderById.get(it.id);
                    const repeatInfo = repeatSeriesById.get(it.id);
                    const rowCanDrag = canDragQueue && Boolean(it.pending);
                    return (
                      <ScheduleTableRow
                        key={it.id}
                        item={it}
                        qPos={qPos}
                        repeatIdx={repeatInfo?.idx}
                        repeatTotal={repeatInfo?.total}
                        isSelected={selectedIds.has(it.id)}
                        isHighlighted={highlightId === it.id}
                        isDragOver={dragOverId === it.id}
                        isFirstPending={qPos === 1}
                        isLastPending={qPos === pendingSorted.length}
                        canEdit={canEdit}
                        canDrag={rowCanDrag}
                        canAcceptDrop={rowCanDrag && dragScheduleId !== null && dragScheduleId !== it.id}
                        isStartingNow={isActionPending(`/api/v1/schedule/${it.id}/start-now`)}
                        isActionBusy={actionMut.isPending}
                        onToggleSelect={handleToggleSelectRow}
                        onDragStartRow={handleDragStartRow}
                        onDragOverRow={handleDragOverRow}
                        onDragLeaveRow={handleDragLeaveRow}
                        onDropRow={handleDropReorder}
                        onDragEndRow={handleDragEndRow}
                        onRunAction={handleRunRowAction}
                        onOpenQuickPrefill={handleOpenQuickFromRow}
                      />
                    );
                  })}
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
                  isGuardsFilteredEmpty
                    ? 'Правила по запросу не найдены'
                    : 'Предстартовые защиты (Guards) не настроены'
                }
                description={
                  isGuardsFilteredEmpty
                    ? `По запросу «${search.trim()}» совпадений нет (всего правил: ${guards.length}).`
                    : 'Добавьте проверку PromQL и SSH-скрипт для контроля инфраструктуры до или после запуска.'
                }
                action={
                  isGuardsFilteredEmpty ? (
                    <Button variant="outline" size="sm" onClick={resetActiveFilters}>
                      <RotateCcw className="h-3.5 w-3.5" />
                      Сбросить фильтры
                    </Button>
                  ) : isAdmin ? (
                    <Button size="sm" onClick={openNewGuardModal}>
                      <Plus className="h-3.5 w-3.5" />
                      Добавить защиту
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                {visibleGuards.map((g: any) => {
                  const liveFeedback = guardFeedbackById[g.id];
                  const hasWarnStatus = Boolean(g.lastStatus && g.lastStatus !== 'OK');
                  return (
                    <div
                      key={g.id}
                      className="p-4 flex flex-wrap items-start justify-between gap-3 hover:bg-slate-50/50 dark:hover:bg-[#151d2c]/60 transition-colors"
                    >
                      <div className="space-y-1.5 min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Switch
                            checked={g.enabled}
                            disabled={!isAdmin}
                            onChange={(v) =>
                              actionMutate({
                                url: `/api/v1/schedule/guards/${g.id}/toggle`,
                                body: { enabled: v },
                                guardId: g.id,
                              })
                            }
                          />
                          <span className="font-semibold text-sm text-slate-900 dark:text-slate-100">{g.name}</span>
                          <Badge variant="neutral">{g.runWhenTitle}</Badge>
                          <Badge variant="info" className="font-mono tabular-nums">
                            {g.thresholdText}
                          </Badge>
                          {g.blockOnFail && <Badge variant="danger">Блокирует старт</Badge>}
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
                            <span className="inline-flex items-center rounded-md border border-slate-200 bg-white dark:border-[#2a3650] dark:bg-[#151d2c] px-2 py-0.5 font-mono text-xs font-medium text-slate-700 dark:text-slate-200 tabular-nums">
                              факт: {g.lastValueText}
                            </span>
                          )}
                        </div>
                        <div className="text-xs font-mono text-slate-600 dark:text-slate-300 truncate max-w-3xl rounded bg-slate-50 dark:bg-[#0b0f18] border border-slate-200/80 dark:border-[#222d43] px-2 py-1">
                          {g.promql}
                        </div>
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-400 dark:text-slate-500 tabular-nums">
                          <span>SSH: {g.hostSummary}</span>
                          {g.lastCheckedAt && <span>· проверено {fmtShortDate(g.lastCheckedAt)}</span>}
                          {g.lastSeries && (
                            <span className="font-mono text-slate-500 dark:text-slate-400 truncate max-w-md">
                              · серия: {g.lastSeries}
                            </span>
                          )}
                        </div>
                        {(liveFeedback || (g.lastOutput && hasWarnStatus)) && (
                          <div
                            className={cn(
                              'mt-1 rounded-lg border px-2.5 py-1.5 text-[11px] font-mono tabular-nums whitespace-pre-wrap break-words max-w-3xl',
                              liveFeedback && !liveFeedback.ok
                                ? 'border-rose-200 bg-rose-50/90 text-rose-800 dark:border-rose-500/35 dark:bg-rose-500/12 dark:text-rose-200'
                                : hasWarnStatus
                                  ? 'border-amber-200 bg-amber-50/85 text-amber-900 dark:border-amber-500/35 dark:bg-amber-500/12 dark:text-amber-200'
                                  : 'border-emerald-200 bg-emerald-50/85 text-emerald-800 dark:border-emerald-500/35 dark:bg-emerald-500/12 dark:text-emerald-200'
                            )}
                          >
                            {liveFeedback ? liveFeedback.message : g.lastOutput}
                          </div>
                        )}
                      </div>

                      {isAdmin && (
                        <div className="flex items-center gap-1.5 shrink-0">
                          <Button
                            variant="outline"
                            size="xs"
                            loading={isActionPending(`/api/v1/schedule/guards/${g.id}/check`)}
                            onClick={() =>
                              actionMutate({ url: `/api/v1/schedule/guards/${g.id}/check`, guardId: g.id })
                            }
                          >
                            Проверить
                          </Button>
                          <Button
                            variant="outline"
                            size="xs"
                            loading={isActionPending(`/api/v1/schedule/guards/${g.id}/run-ssh`)}
                            onClick={() =>
                              actionMutate({ url: `/api/v1/schedule/guards/${g.id}/run-ssh`, guardId: g.id })
                            }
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
                              setGuardSaveError(null);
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
                              if (ok) {
                                actionMutate({ url: `/api/v1/schedule/guards/${g.id}/delete`, guardId: g.id });
                              }
                            }}
                          >
                            <Trash2 className="h-4 w-4 text-rose-500" />
                          </Button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </CardBody>
        </Card>
      )}

      {/* Одиночная постановка в расписание */}
      {quickOpen && (
        <Modal
          open={quickOpen}
          onClose={() => !qmSubmitting && setQuickOpen(false)}
          title="Запланировать запуск"
          maxWidth="max-w-xl"
        >
          <form
            className="space-y-3.5 text-xs"
            onSubmit={async (e) => {
              e.preventDefault();
              setQmError(null);
              if (!qmScriptId) {
                setQmError('Выберите скрипт для планирования');
                return;
              }
              if (quickTargetInvalid) {
                const msg = qmProfileId
                  ? 'Выбранный профиль нагрузки содержит ошибки конфигурации — исправьте его или выберите другой'
                  : 'Базовая нагрузка скрипта не описана — выберите готовый профиль нагрузки';
                setQmError(msg);
                toast.error(msg);
                return;
              }
              let runAtIso: string | null = null;
              if (qmPos === 'at_time') {
                const ts = qmRunAt ? new Date(qmRunAt).getTime() : NaN;
                if (!Number.isFinite(ts) || ts < Date.now() + 35_000) {
                  const msg = 'Время старта должно быть минимум через 35 секунд от текущего момента';
                  setQmError(msg);
                  toast.error(msg);
                  return;
                }
                runAtIso = new Date(ts).toISOString();
              }
              setQmSubmitting(true);
              try {
                const res = await apiFetch(`/api/v1/scripts/${qmScriptId}/schedule`, {
                  method: 'POST',
                  body: {
                    profileId: qmProfileId ? Number(qmProfileId) : null,
                    runAt: qmPos === 'at_time' ? runAtIso : null,
                    queuePosition: qmPos === 'front' || qmPos === 'back' ? qmPos : null,
                    count: Math.max(1, Number(qmCount) || 1),
                    shift: qmShift,
                  },
                });
                setQuickOpen(false);
                refresh();
                toast.success(res?.message || 'Запуск добавлен в расписание');
              } catch (err: any) {
                const msg = err?.message || 'Не удалось запланировать запуск';
                setQmError(msg);
                toast.error(msg);
              } finally {
                setQmSubmitting(false);
              }
            }}
          >
            {paused && (
              <div className="rounded-lg border border-amber-300/90 bg-amber-50/90 dark:border-amber-500/35 dark:bg-amber-500/12 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-amber-950 dark:text-amber-100">
                <div className="flex items-center gap-2">
                  <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                  <span>
                    <strong>Очередь на паузе.</strong> Запланированный тест будет ждать возобновления очереди.
                  </span>
                </div>
                {canEdit && (
                  <button
                    type="button"
                    disabled={isActionPending('/api/v1/schedule/resume')}
                    onClick={() => actionMutate({ url: '/api/v1/schedule/resume' })}
                    className="font-semibold text-emerald-700 dark:text-emerald-300 hover:underline cursor-pointer shrink-0"
                  >
                    Возобновить очередь
                  </button>
                )}
              </div>
            )}

            <div>
              <div className="flex items-center justify-between gap-2 mb-1">
                <label className="font-medium text-slate-700 dark:text-slate-200">Скрипт *</label>
                {qmScriptId && (
                  <Link
                    to={`/scripts/${qmScriptId}/run${qmProfileId ? `?profile=${qmProfileId}` : ''}#schedule`}
                    onClick={() => setQuickOpen(false)}
                    className="text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:underline"
                  >
                    Расширенные параметры и Гант →
                  </Link>
                )}
              </div>
              <Select
                required
                value={qmScriptId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setQmError(null);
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
                    setQmError(null);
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
                  <option value="">
                    {selectedScriptObj?.baseOk === false
                      ? 'Базовая нагрузка скрипта (не задана)'
                      : 'Базовая нагрузка скрипта'}
                  </option>
                  {quickGroupedProfiles.map((grp) =>
                    grp.folder ? (
                      <optgroup key={grp.folder} label={grp.folder}>
                        {grp.items.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                            {p.durationSec && p.durationSec > 0
                              ? ` · ~${Math.max(1, Math.round(p.durationSec / 60))} мин`
                              : ''}
                            {p.generatorCount && p.generatorCount > 1 ? ` (${p.generatorCount} ген.)` : ''}
                            {p.valid === false ? ' [ошибка]' : ''}
                          </option>
                        ))}
                      </optgroup>
                    ) : (
                      grp.items.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                          {p.durationSec && p.durationSec > 0
                            ? ` · ~${Math.max(1, Math.round(p.durationSec / 60))} мин`
                            : ''}
                          {p.generatorCount && p.generatorCount > 1 ? ` (${p.generatorCount} ген.)` : ''}
                          {p.valid === false ? ' [ошибка]' : ''}
                        </option>
                      ))
                    )
                  )}
                </Select>
              </div>
            )}

            {/* Блок выбора времени старта и быстрых чипов в 1 клик */}
            <div className="rounded-xl border border-slate-200/95 bg-slate-50/70 dark:border-[#232e44] dark:bg-[#0e1420] p-3 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-slate-700 dark:text-slate-200">Размещение и время старта</span>
                <SegmentedControl<QuickPlacementMode>
                  size="xs"
                  value={qmPos}
                  onChange={(next) => {
                    setQmError(null);
                    setQmPos(next);
                    if (next !== 'at_time') setQmPreset(null);
                  }}
                  options={QUICK_PLACEMENT_OPTIONS}
                />
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <div className="relative">
                  <Input
                    type="datetime-local"
                    value={qmRunAt}
                    onChange={(e) => {
                      setQmError(null);
                      setQmPreset(null);
                      setQmPos('at_time');
                      setQmRunAt(e.target.value);
                    }}
                    className={cn(
                      'h-8 w-44 text-xs font-mono tabular-nums',
                      qmPos !== 'at_time' && 'opacity-75'
                    )}
                  />
                </div>
                {(
                  [
                    { id: '+5m' as const, label: 'Через 5 мин' },
                    { id: '+15m' as const, label: '+15 мин' },
                    { id: '+1h' as const, label: '+1 ч' },
                    {
                      id: '22:00' as const,
                      label: isBefore22Now ? 'Сегодня 22:00' : 'Ночное 22:00',
                    },
                    { id: '00:00' as const, label: 'Сегодня 00:00 (ночное окно)' },
                    ...(pendingSorted.length > 0 && queueFinishAt
                      ? [{ id: 'after_queue' as const, label: 'После очереди' }]
                      : []),
                  ] as { id: QuickTimePresetId; label: string }[]
                ).map((chip) => {
                  const active = qmPos === 'at_time' && qmPreset === chip.id;
                  return (
                    <button
                      key={chip.id}
                      type="button"
                      onClick={() => applyQuickTimePreset(chip.id)}
                      className={cn(
                        'px-2.5 py-1 rounded-md border text-[11px] font-medium tabular-nums transition-colors cursor-pointer',
                        active
                          ? 'border-indigo-600 bg-indigo-600 text-white dark:border-indigo-400 dark:bg-indigo-500'
                          : 'border-slate-200 bg-white text-slate-700 hover:border-indigo-300 hover:bg-indigo-50/70 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-200 dark:hover:border-indigo-400/50 dark:hover:bg-[#1e283d]'
                      )}
                    >
                      {chip.label}
                    </button>
                  );
                })}
              </div>

              <div className="flex items-center gap-1.5 text-[11px] text-indigo-700 dark:text-indigo-300 font-medium tabular-nums">
                <Clock className="h-3 w-3 shrink-0" />
                {qmPos === 'auto' ? (
                  <span>
                    Ближайшее свободное окно на {qmCount} ген. подберётся автоматически
                    {quickEstimatedDurationSec > 0 ? ` (~${fmtDurationSec(quickEstimatedDurationSec)})` : ''}.
                  </span>
                ) : qmPos === 'front' ? (
                  <span>
                    Встанет первым в очередь сразу после активного прогона
                    {pendingSorted.length > 0 ? ` (сдвинет ${pendingSorted.length} зап.)` : ''}.
                  </span>
                ) : qmPos === 'back' ? (
                  <span>
                    Встанет в конец очереди
                    {pendingSorted.length > 0 && queueFinishAt
                      ? ` (после ${fmtShortDate(queueFinishAt)})`
                      : ' (очередь сейчас свободна)'}
                    .
                  </span>
                ) : (
                  <span>
                    {(() => {
                      const ts = qmRunAt ? new Date(qmRunAt).getTime() : NaN;
                      if (!Number.isFinite(ts)) return 'Укажите дату и время старта';
                      if (quickEstimatedDurationSec > 0) {
                        const endMs = ts + quickEstimatedDurationSec * 1000;
                        return `Окно запуска: ${fmtShortDate(ts)} → ~${fmtTimeOnly(endMs)} (~${fmtDurationSec(quickEstimatedDurationSec)})`;
                      }
                      return `Назначенное время старта: ${fmtShortDate(ts)}`;
                    })()}
                  </span>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
              <div className="sm:col-span-4">
                <label className="block font-medium text-slate-700 dark:text-slate-200 mb-1">Генераторов</label>
                <Input
                  type="number"
                  min={1}
                  max={Math.max(1, generators.length || 50)}
                  value={qmCount}
                  onChange={(e) => {
                    setQmError(null);
                    setQmCount(Math.max(1, Number(e.target.value) || 1));
                  }}
                  className="tabular-nums"
                />
              </div>
              <div className="sm:col-span-8 pb-1">
                <Switch
                  checked={qmShift}
                  onChange={setQmShift}
                  label={<span className="text-xs">Автосдвиг раньше при досрочном освобождении генераторов</span>}
                />
              </div>
            </div>

            {qmError && (
              <div className="rounded-lg border border-rose-300 bg-rose-50/90 dark:border-rose-500/40 dark:bg-rose-500/15 px-3 py-2 flex items-start gap-2 text-rose-800 dark:text-rose-200">
                <AlertTriangle className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                <span>{qmError}</span>
              </div>
            )}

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
              <Button variant="outline" size="sm" onClick={() => setQuickOpen(false)} disabled={qmSubmitting}>
                Отмена
              </Button>
              <Button type="submit" size="sm" loading={qmSubmitting} disabled={quickTargetInvalid}>
                Запланировать
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Импорт расписания (JSON) */}
      {impOpen && (
        <Modal
          open={impOpen}
          onClose={() => !importingSchedule && setImpOpen(false)}
          title="Импорт расписания (JSON)"
          maxWidth="max-w-xl"
        >
          <form
            className="space-y-3 text-xs"
            onSubmit={async (e) => {
              e.preventDefault();
              setImportingSchedule(true);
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
              } finally {
                setImportingSchedule(false);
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
              <Button variant="outline" size="sm" onClick={() => setImpOpen(false)} disabled={importingSchedule}>
                Отмена
              </Button>
              <Button type="submit" size="sm" loading={importingSchedule}>
                Импортировать
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Импорт профилей нагрузки (JSON) */}
      {impProfOpen && (
        <Modal
          open={impProfOpen}
          onClose={() => !importingProfiles && setImpProfOpen(false)}
          title="Импорт профилей нагрузки (JSON)"
          maxWidth="max-w-xl"
        >
          <form
            className="space-y-3 text-xs"
            onSubmit={async (e) => {
              e.preventDefault();
              setImportingProfiles(true);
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
              } finally {
                setImportingProfiles(false);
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
              <Button variant="outline" size="sm" onClick={() => setImpProfOpen(false)} disabled={importingProfiles}>
                Отмена
              </Button>
              <Button type="submit" size="sm" loading={importingProfiles}>
                Импортировать профили
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Импорт защит Guards (JSON) */}
      {impGuardsOpen && (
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
      )}

      {/* Модалка правила Guard с редактором PromQL */}
      {guardModal && (
        <Modal
          open={!!guardModal}
          onClose={() => {
            if (!savingGuard) {
              setGuardSaveError(null);
              setGuardModal(null);
            }
          }}
          title={guardModal?.id ? 'Редактировать защиту (Guard)' : 'Новая предстартовая защита (Guard)'}
          maxWidth="max-w-2xl"
        >
          <form
            className="space-y-3 text-xs"
            onSubmit={async (e) => {
              e.preventDefault();
              setGuardSaveError(null);
              if (!String(guardModal.name || '').trim()) {
                const msg = 'Укажите название правила защиты';
                setGuardSaveError(msg);
                toast.error(msg);
                return;
              }
              if (!guardModal.promql?.trim()) {
                const msg = 'Введите выражение PromQL';
                setGuardSaveError(msg);
                toast.error(msg);
                return;
              }
              const parsedThr = Number(String(guardModal.threshold ?? '').trim().replace(',', '.'));
              if (!Number.isFinite(parsedThr)) {
                const msg = 'Порог срабатывания должен быть корректным числом';
                setGuardSaveError(msg);
                toast.error(msg);
                return;
              }
              if (!String(guardModal.sshHost || '').trim()) {
                const msg = 'Укажите хотя бы один SSH-хост';
                setGuardSaveError(msg);
                toast.error(msg);
                return;
              }
              if (!guardModal.sshCredentialId) {
                const msg = 'Выберите SSH-учётную запись';
                setGuardSaveError(msg);
                toast.error(msg);
                return;
              }
              if (!String(guardModal.script || '').trim()) {
                const msg = 'Укажите SSH-скрипт для выполнения при срабатывании порога';
                setGuardSaveError(msg);
                toast.error(msg);
                return;
              }

              setSavingGuard(true);
              try {
                await apiFetch('/api/v1/schedule/guards', {
                  method: 'POST',
                  body: {
                    ...guardModal,
                    name: String(guardModal.name).trim(),
                    threshold: parsedThr,
                    sshHost: String(guardModal.sshHost).trim(),
                    sshCredentialId: Number(guardModal.sshCredentialId),
                  },
                });
                setGuardSaveError(null);
                setGuardModal(null);
                refresh();
                toast.success('Правило сохранено');
              } catch (err: any) {
                const msg = err?.message || 'Не удалось сохранить правило защиты';
                setGuardSaveError(msg);
                toast.error(msg);
              } finally {
                setSavingGuard(false);
              }
            }}
          >
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-200 mb-1">Название *</label>
                <Input
                  required
                  value={guardModal.name}
                  onChange={(e) => {
                    setGuardSaveError(null);
                    setGuardModal({ ...guardModal, name: e.target.value });
                  }}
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
                  className="text-indigo-600 dark:text-indigo-400 hover:underline disabled:opacity-40 cursor-pointer font-medium"
                >
                  {testingGuard ? 'Проверка…' : 'Проверить с порогом Guard'}
                </button>
              </div>
              <PromqlEditor
                rows={2}
                value={guardModal.promql || ''}
                onChange={(val) => {
                  setGuardSaveError(null);
                  setGuardModal({ ...guardModal, promql: val });
                }}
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
                    'mt-1.5 rounded-lg border p-2.5 text-[11px] space-y-1.5 tabular-nums',
                    !promTestRes.ok
                      ? 'border-rose-200 bg-rose-50 text-rose-800 dark:border-rose-500/35 dark:bg-rose-500/15 dark:text-rose-200'
                      : promTestRes.triggered
                        ? 'border-amber-200 bg-amber-50/90 text-amber-950 dark:border-amber-500/35 dark:bg-amber-500/12 dark:text-amber-100'
                        : 'border-emerald-200 bg-emerald-50/85 text-emerald-950 dark:border-emerald-500/35 dark:bg-emerald-500/12 dark:text-emerald-100'
                  )}
                >
                  {promTestRes.ok ? (
                    <>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {promTestRes.triggered ? (
                            <Badge variant="warning" dot>
                              Порог превышен (сработает)
                            </Badge>
                          ) : (
                            <Badge variant="success">
                              <CheckCircle2 className="h-3 w-3" />В норме (OK)
                            </Badge>
                          )}
                          {promTestRes.formattedValue != null && (
                            <span className="font-mono font-semibold text-xs">
                              Факт: {promTestRes.formattedValue}
                            </span>
                          )}
                          {promTestRes.thresholdText && (
                            <span className="font-mono text-slate-600 dark:text-slate-300">
                              (порог: {promTestRes.thresholdText})
                            </span>
                          )}
                        </div>
                      </div>
                      {promTestRes.message && <div>{promTestRes.message}</div>}
                      {Array.isArray(promTestRes.samples) && promTestRes.samples.length > 0 && (
                        <div className="rounded border border-slate-200/80 bg-white/80 dark:border-[#2a3650] dark:bg-[#0b0f18]/80 divide-y divide-slate-100 dark:divide-[#1e283c] max-h-28 overflow-y-auto">
                          {promTestRes.samples.slice(0, 6).map((sp: any, sIdx: number) => (
                            <div
                              key={sIdx}
                              className="px-2 py-1 flex items-center justify-between gap-2 font-mono text-[11px] tabular-nums"
                            >
                              <span className="truncate text-slate-600 dark:text-slate-300">
                                {sp.series || 'value'}
                              </span>
                              <span
                                className={cn(
                                  'font-semibold shrink-0',
                                  sp.triggered
                                    ? 'text-amber-700 dark:text-amber-300'
                                    : 'text-emerald-700 dark:text-emerald-300'
                                )}
                              >
                                {sp.formattedValue ?? sp.value}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="flex items-start gap-1.5">
                      <AlertTriangle className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                      <span>{promTestRes.error || promTestRes.message || 'Ошибка проверки PromQL'}</span>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-200 mb-1">Условие</label>
                <Select
                  value={guardModal.cmp}
                  onChange={(e) => {
                    setPromTestRes(null);
                    setGuardModal({ ...guardModal, cmp: e.target.value });
                  }}
                >
                  <option value="GT">&gt; (выше)</option>
                  <option value="GTE">≥ (не ниже)</option>
                  <option value="LT">&lt; (ниже)</option>
                  <option value="LTE">≤ (не выше)</option>
                </Select>
              </div>
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-200 mb-1">Порог</label>
                <Input
                  type="text"
                  inputMode="decimal"
                  required
                  value={guardModal.threshold ?? ''}
                  onChange={(e) => {
                    setGuardSaveError(null);
                    setGuardModal({ ...guardModal, threshold: e.target.value });
                  }}
                  className="font-mono tabular-nums"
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
                  onChange={(e) => {
                    setGuardSaveError(null);
                    setGuardModal({ ...guardModal, sshHost: e.target.value });
                  }}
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
                            setGuardSaveError(null);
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
                  onChange={(e) => {
                    setGuardSaveError(null);
                    setGuardModal({ ...guardModal, sshCredentialId: e.target.value });
                  }}
                >
                  <option value="">— выберите —</option>
                  {sshCredentials.map((c: any) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </Select>
                {sshCredentials.length === 0 && (
                  <Link
                    to="/admin/ssh-credentials"
                    onClick={() => setGuardModal(null)}
                    className="mt-1 inline-block text-[10px] font-medium text-indigo-600 dark:text-indigo-400 hover:underline"
                  >
                    + Создать SSH-учётку
                  </Link>
                )}
              </div>
            </div>

            <div>
              <div className="flex justify-between mb-1">
                <label className="font-medium text-slate-700 dark:text-slate-200">
                  SSH-скрипт при срабатывании порога *
                </label>
                <button
                  type="button"
                  disabled={
                    testingGuard ||
                    !String(guardModal.sshHost || '').trim() ||
                    !guardModal.sshCredentialId ||
                    !String(guardModal.script || '').trim()
                  }
                  title={
                    !String(guardModal.sshHost || '').trim() ||
                    !guardModal.sshCredentialId ||
                    !String(guardModal.script || '').trim()
                      ? 'Заполните SSH-хост, учётку и скрипт для теста'
                      : 'Проверить выполнение SSH-скрипта'
                  }
                  onClick={() => void runGuardSshTest()}
                  className="text-indigo-600 dark:text-indigo-400 hover:underline disabled:opacity-40 cursor-pointer font-medium"
                >
                  {testingGuard ? 'Проверка…' : 'Тест SSH'}
                </button>
              </div>
              <Textarea
                rows={4}
                required
                value={guardModal.script}
                onChange={(e) => {
                  setGuardSaveError(null);
                  setGuardModal({ ...guardModal, script: e.target.value });
                }}
                className="font-mono text-xs"
              />
              {sshTestRes && (
                <div className="mt-1.5 space-y-1.5 tabular-nums">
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
                      {sshTestRes.durationMs != null && ` · ${sshTestRes.durationMs} мс`}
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

            {guardSaveError && (
              <div className="rounded-lg border border-rose-300 bg-rose-50/90 dark:border-rose-500/40 dark:bg-rose-500/15 px-3 py-2 flex items-start gap-2 text-rose-800 dark:text-rose-200">
                <AlertTriangle className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                <span>{guardSaveError}</span>
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <Button variant="outline" size="sm" onClick={() => setGuardModal(null)} disabled={savingGuard}>
                Отмена
              </Button>
              <Button type="submit" size="sm" loading={savingGuard}>
                Сохранить правило
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {hostKeyPrompt && (
        <HostKeyConfirmModal
          prompt={hostKeyPrompt}
          onClose={() => setHostKeyPrompt(null)}
          onUpdatePrompt={(next) => setHostKeyPrompt(next)}
          onConfirmed={() => {
            toast.success('SSH-ключ хоста подтверждён — повторяем проверку SSH…');
            void runGuardSshTest();
          }}
        />
      )}

      {/* Пакетная цепочка запусков */}
      {batchOpen && (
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
          }}
        />
      )}
    </div>
  );
}
