import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CategoryScale,
  Chart as ChartJS,
  Filler,
  Legend,
  LinearScale,
  LineElement,
  PointElement,
  Title,
  Tooltip,
} from 'chart.js';
import { Line } from 'react-chartjs-2';
import { toast } from 'sonner';
import {
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowLeftRight,
  Calendar,
  Camera,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsDown,
  ChevronsUp,
  Clipboard,
  ClipboardCheck,
  ClipboardList,
  Clock,
  Cpu,
  Download,
  Eraser,
  ExternalLink,
  Eye,
  EyeOff,
  FileCode,
  FileDown,
  FileSpreadsheet,
  FileText,
  Gauge,
  Link2,
  Maximize2,
  Minimize2,
  OctagonX,
  Pause,
  Pencil,
  Play,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Square,
  Star,
  Terminal,
  TrendingUp,
  Upload,
  WrapText,
  X,
  ZoomOut,
} from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { DashboardImportModal } from '@/components/charts/DashboardImportModal';
import {
  type ExportFormat,
  type ExportStudioChartInfo,
  type ExportStudioStepInfo,
  ReportExportStudioModal,
} from '@/components/runs/ReportExportStudioModal';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  Input,
  openModalStack,
  SectionHeading,
  SegmentedControl,
  Select,
  Spinner,
  StatusDot,
  Switch,
  Textarea,
  useOverlayStack,
} from '@/components/ui/primitives';
import { useConfirm } from '@/components/ui/ConfirmContext';
import { useAuth } from '@/context/AuthContext';
import { useTheme } from '@/context/ThemeContext';
import { requestGuardedNavigate, useUnsavedChangesGuard } from '@/hooks/useUnsavedChangesGuard';
import {
  buildUnifiedLineOptions,
  type CategoryStepSpan,
  createCategoryPhasesAndStepsPlugin,
  hexToRgba,
  UNIFIED_CHART_COLORS,
} from '@/lib/chartTheme';
import { conclusionVariant, copyToClipboard, runStatusMeta } from '@/lib/utils';

ChartJS.register(CategoryScale, LinearScale, PointElement, LineElement, Title, Tooltip, Legend, Filler);

const PALETTE = UNIFIED_CHART_COLORS;

const THEAD_CLS = 'bg-slate-50/90 dark:bg-[#151d2c] border-b border-slate-200/90 dark:border-[#232e44]';
const TH_LEFT = 'px-3 py-2 text-left text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400';
const TH_RIGHT = 'px-3 py-2 text-right text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400';
const TBODY_CLS = 'divide-y divide-slate-100 dark:divide-[#1e283c]';

function fmtClock(sec?: number | null): string {
  const s = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r < 10 ? '0' : ''}${r}`;
}

function fmtSignedOffset(sec: number): string {
  const rounded = Math.round(sec || 0);
  if (rounded === 0) return '0 с';
  const sign = rounded > 0 ? '+' : '−';
  const abs = Math.abs(rounded);
  const h = Math.floor(abs / 3600);
  const m = Math.floor((abs % 3600) / 60);
  const s = abs % 60;
  const parts: string[] = [];
  if (h > 0) parts.push(`${h}ч`);
  if (m > 0) parts.push(`${m}м`);
  if (s > 0 || parts.length === 0) parts.push(`${s}с`);
  return sign + parts.join(' ');
}

function fmtHumanWindowRange(startMs: number, endMs: number): string {
  if (!startMs || !endMs) return 'Весь прогон';
  const s = new Date(startMs);
  const e = new Date(endMs);
  const pad = (n: number) => (n < 10 ? `0${n}` : String(n));
  const sameDay = s.toDateString() === e.toDateString();
  const sTime = s.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const eTime = e.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const sDate = `${pad(s.getDate())}.${pad(s.getMonth() + 1)}`;
  const eDate = `${pad(e.getDate())}.${pad(e.getMonth() + 1)}`;
  return sameDay ? `${sDate} ${sTime} — ${eTime}` : `${sDate} ${sTime} — ${eDate} ${eTime}`;
}

function toLocalDatetimeValue(epochMs: number): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return '';
  const d = new Date(epochMs);
  const pad = (n: number) => (n < 10 ? `0${n}` : String(n));
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function fromLocalDatetimeValue(val: string): number | null {
  if (!val) return null;
  const ms = new Date(val).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function fmtSpan(sec?: number | null): string {
  const s = Math.max(0, Math.round(sec || 0));
  if (s < 120) return `${s} с`;
  if (s < 7200) return `${Math.round(s / 60)} мин`;
  return `${(s / 3600).toFixed(1)} ч`;
}

function fmtNum(v: number | null | undefined, decimals = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return Number(v).toFixed(decimals);
}

function fmtTimeOnly(iso?: string | number | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function stampMs(ms?: number | null): string {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (n: number) => (n < 10 ? `0${n}` : `${n}`);
  return `${p(d.getDate())}.${p(d.getMonth() + 1)} ${d.toTimeString().slice(0, 8)}`;
}

function genRunStatusLabel(st?: string) {
  switch (st) {
    case 'PREPARING':
      return { label: 'подготовка', variant: 'default' as const };
    case 'READY':
      return { label: 'готов', variant: 'info' as const };
    case 'RUNNING':
      return { label: 'выполняется', variant: 'info' as const };
    case 'STOPPING':
      return { label: 'останавливается', variant: 'warning' as const };
    case 'EXITED':
      return { label: 'завершён', variant: 'success' as const };
    case 'FAILED':
    case 'LOST':
      return { label: st === 'LOST' ? 'потерян' : 'сбой', variant: 'danger' as const };
    default:
      return { label: st || '—', variant: 'default' as const };
  }
}

function stepStatusMeta(st?: string) {
  switch (st) {
    case 'SUCCESS':
    case 'PASSED':
      return {
        label: 'выдержана',
        variant: 'success' as const,
        cls: 'bg-emerald-50 text-emerald-700 ring-emerald-200 dark:bg-emerald-500/20 dark:text-emerald-300 dark:ring-emerald-400/45',
      };
    case 'FAILED':
      return {
        label: 'не выдержана',
        variant: 'danger' as const,
        cls: 'bg-rose-50 text-rose-700 ring-rose-200 dark:bg-rose-500/20 dark:text-rose-200 dark:ring-rose-400/45',
      };
    case 'UNRELIABLE':
      return {
        label: 'недостоверно',
        variant: 'warning' as const,
        cls: 'bg-amber-50 text-amber-800 ring-amber-200 dark:bg-amber-500/20 dark:text-amber-200 dark:ring-amber-400/45',
      };
    case 'NOT_RUN':
      return {
        label: 'не проводилась',
        variant: 'default' as const,
        cls: 'bg-slate-100 text-slate-600 ring-slate-200 dark:bg-[#242f47] dark:text-slate-300 dark:ring-[#3b4a6b]',
      };
    default:
      return {
        label: st || '—',
        variant: 'default' as const,
        cls: 'bg-slate-100 text-slate-700 ring-slate-200 dark:bg-[#242f47] dark:text-slate-200 dark:ring-[#3b4a6b]',
      };
  }
}

function logLineSignature(l: any): string {
  return `${l?.id ?? ''}|${l?.ts ?? l?.timestamp ?? ''}|${l?.generatorId ?? ''}|${l?.level ?? ''}|${l?.line ?? ''}`;
}

function normalizeLogLevel(l: any): 'ERROR' | 'WARN' | 'INFO' | 'DEBUG' {
  const rawLv = String(l?.level || '').trim().toUpperCase();
  if (rawLv === 'ERROR' || rawLv === 'ERR' || rawLv === 'FATAL' || rawLv === 'PANIC') return 'ERROR';
  if (rawLv === 'WARN' || rawLv === 'WARNING') return 'WARN';
  if (rawLv === 'DEBUG' || rawLv === 'TRACE') return 'DEBUG';
  const line = String(l?.line || '');
  if (line.includes('ERRO') || /\blevel=error\b/i.test(line)) return 'ERROR';
  if (line.includes('WARN[') || /\blevel=warn(?:ing)?\b/i.test(line)) return 'WARN';
  if (line.includes('DEBU[') || /\blevel=debug\b/i.test(line)) return 'DEBUG';
  return 'INFO';
}

const EMPTY_STEPS: any[] = [];

function fmtCompactDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return m > 0 ? `${h}ч ${m}м` : `${h}ч`;
  if (m > 0) return r > 0 && m < 15 ? `${m}м ${r}с` : `${m}м`;
  return `${r}с`;
}

type ChartTimePreset = 'all' | '1m' | '5m' | '15m' | '30m' | '1h' | '3h' | '6h';

type ChartTimeRange =
  | { kind: 'preset'; preset: ChartTimePreset }
  | { kind: 'step'; stepNo: number }
  | { kind: 'custom'; fromMs: number; toMs: number };

const CHART_PRESET_SECONDS: Record<Exclude<ChartTimePreset, 'all'>, number> = {
  '1m': 60,
  '5m': 5 * 60,
  '15m': 15 * 60,
  '30m': 30 * 60,
  '1h': 3600,
  '3h': 3 * 3600,
  '6h': 6 * 3600,
};

const CHART_PRESET_LABELS: Record<ChartTimePreset, string> = {
  all: 'Весь тест',
  '1m': 'Последняя 1 мин',
  '5m': 'Последние 5 мин',
  '15m': 'Последние 15 мин',
  '30m': 'Последние 30 мин',
  '1h': 'Последний 1 ч',
  '3h': 'Последние 3 ч',
  '6h': 'Последние 6 ч',
};

interface ChartSeriesStats {
  last: number | null;
  mean: number | null;
  max: number | null;
}

interface GrafanaChartSeries {
  group: string;
  label: string;
  color: string;
  dashed?: boolean;
  inLegend?: boolean;
  data: (number | null)[];
  stats?: ChartSeriesStats;
}

function calcSeriesStats(arr: (number | null)[], startIdx = 0, endIdxExclusive = arr.length): ChartSeriesStats {
  let n = 0;
  let sum = 0;
  let max: number | null = null;
  let last: number | null = null;
  const limit = Math.min(arr.length, endIdxExclusive);
  for (let i = Math.max(0, startIdx); i < limit; i++) {
    const v = arr[i];
    if (v === null || v === undefined || !Number.isFinite(v)) continue;
    n++;
    sum += v;
    last = v;
    if (max === null || v > max) max = v;
  }
  return { last, mean: n > 0 ? sum / n : null, max };
}

function isSameTimeRange(a: ChartTimeRange, b: ChartTimeRange): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'preset' && b.kind === 'preset') return a.preset === b.preset;
  if (a.kind === 'step' && b.kind === 'step') return a.stepNo === b.stepNo;
  if (a.kind === 'custom' && b.kind === 'custom') return a.fromMs === b.fromMs && a.toMs === b.toMs;
  return false;
}

function pixelToCategoryIndex(chart: ChartJS<'line'>, px: number, count: number): number {
  const xs = chart.scales?.x;
  const area = chart.chartArea;
  if (!xs || !area || count <= 1) return 0;
  const clampedPx = Math.max(area.left, Math.min(area.right, px));
  const raw = xs.getValueForPixel(clampedPx);
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(0, Math.min(count - 1, Math.round(raw)));
  }
  const ratio = (clampedPx - area.left) / Math.max(1, area.right - area.left);
  return Math.max(0, Math.min(count - 1, Math.round(ratio * (count - 1))));
}

const ChartTimeRangeToolbar = React.memo(function ChartTimeRangeToolbar({
  chartTimeRange,
  isZoomed,
  canZoomBack,
  isLive,
  firstDataMs,
  lastDataMs,
  visibleFromMs,
  visibleToMs,
  visiblePointsCount,
  totalPointsCount,
  runSteps,
  onSelectPreset,
  onSelectStep,
  onSelectCustomRange,
  onZoomBack,
  onZoomOut2x,
  onPan,
  onExportRange,
}: {
  chartTimeRange: ChartTimeRange;
  isZoomed: boolean;
  canZoomBack: boolean;
  isLive: boolean;
  firstDataMs: number;
  lastDataMs: number;
  visibleFromMs: number;
  visibleToMs: number;
  visiblePointsCount: number;
  totalPointsCount: number;
  runSteps: any[];
  onSelectPreset: (preset: ChartTimePreset) => void;
  onSelectStep: (stepNo: number) => void;
  onSelectCustomRange: (fromMs: number, toMs: number) => void;
  onZoomBack: () => void;
  onZoomOut2x: () => void;
  onPan: (dir: -1 | 1) => void;
  onExportRange?: (fromMs: number, toMs: number) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [customFromInput, setCustomFromInput] = useState('');
  const [customToInput, setCustomToInput] = useState('');
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    setCustomFromInput(toLocalDatetimeValue(visibleFromMs || firstDataMs));
    setCustomToInput(toLocalDatetimeValue(visibleToMs || lastDataMs));
    const onDoc = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDoc);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [menuOpen, visibleFromMs, visibleToMs, firstDataMs, lastDataMs]);

  const visibleSpanSec =
    visibleFromMs > 0 && visibleToMs >= visibleFromMs ? Math.round((visibleToMs - visibleFromMs) / 1000) : 0;
  const sameDay =
    visibleFromMs > 0 &&
    visibleToMs > 0 &&
    new Date(visibleFromMs).toDateString() === new Date(visibleToMs).toDateString();
  const rangeText =
    visibleFromMs > 0 && visibleToMs > 0
      ? sameDay
        ? `${fmtTimeOnly(visibleFromMs)} — ${fmtTimeOnly(visibleToMs)}`
        : `${stampMs(visibleFromMs)} — ${stampMs(visibleToMs)}`
      : '';

  const quickPresets: { key: ChartTimePreset; shortLabel: string }[] = [
    { key: 'all', shortLabel: 'Весь тест' },
    { key: '5m', shortLabel: 'Последние 5 мин' },
    { key: '15m', shortLabel: '15 мин' },
    { key: '30m', shortLabel: '30 мин' },
    { key: '1h', shortLabel: '1 ч' },
  ];

  const isQuickPreset =
    chartTimeRange.kind === 'preset' && quickPresets.some((p) => p.key === chartTimeRange.preset);

  const extraActiveLabel =
    chartTimeRange.kind === 'step'
      ? `Ступень ${chartTimeRange.stepNo}`
      : chartTimeRange.kind === 'preset' && !isQuickPreset
        ? CHART_PRESET_LABELS[chartTimeRange.preset]
        : chartTimeRange.kind === 'custom'
          ? rangeText || 'Участок'
          : null;

  const validSteps = (runSteps || []).filter((st: any) => {
    const s = new Date(st?.rampStartAt || st?.holdStartAt || 0).getTime();
    if (!Number.isFinite(s) || s <= 0) return false;
    let e: number;
    if (!st?.holdEndAt && isLive) {
      const liveEnd = lastDataMs || Date.now();
      e = liveEnd > s ? liveEnd : Date.now();
    } else {
      e = new Date(st?.holdEndAt || 0).getTime();
    }
    return Number.isFinite(e) && e > s;
  });

  const handleApplyManualRange = () => {
    const fMs = fromLocalDatetimeValue(customFromInput);
    const tMs = fromLocalDatetimeValue(customToInput);
    if (!fMs || !tMs) {
      toast.error('Укажите корректное время начала и окончания диапазона');
      return;
    }
    if (tMs <= fMs) {
      toast.error('Время окончания должно быть позже времени начала');
      return;
    }
    onSelectCustomRange(fMs, tMs);
    setMenuOpen(false);
  };

  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 transition-colors ${
        isZoomed
          ? 'border-indigo-300 dark:border-indigo-500/55 bg-indigo-50/40 dark:bg-indigo-950/25'
          : 'border-slate-200/95 dark:border-[#232e44] bg-white dark:bg-[#111723]'
      }`}
    >
      <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400 min-w-0">
        <span className="inline-flex items-center gap-1.5 font-medium text-slate-700 dark:text-slate-200">
          <Clock className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
          {rangeText ? (
            <span className="font-mono tabular-nums">{rangeText}</span>
          ) : (
            <span>Графики прогона</span>
          )}
        </span>
        {visibleSpanSec > 0 && (
          <Badge variant={isZoomed ? 'info' : 'neutral'}>{fmtCompactDuration(visibleSpanSec)}</Badge>
        )}
        {isLive && chartTimeRange.kind === 'preset' && (
          <span
            className="inline-flex items-center gap-1 text-[11px] text-emerald-700 dark:text-emerald-400"
            title="Окно графиков автоматически сдвигается с поступлением новых точек"
          >
            <StatusDot tone="success" pulse />
            live
          </span>
        )}
        <span className="hidden md:inline text-[11px] text-slate-400 dark:text-slate-500 tabular-nums">
          {isZoomed
            ? `Точек: ${visiblePointsCount} из ${totalPointsCount} · двойной клик или Esc — весь тест`
            : 'Выделите участок мышью на графике для приближения'}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 ml-auto">
        {isZoomed && onExportRange && visibleFromMs > 0 && visibleToMs > visibleFromMs && (
          <button
            type="button"
            onClick={() => onExportRange(visibleFromMs, visibleToMs)}
            title="Открыть Мастер выгрузки отчёта с выбранным на графиках временным участком"
            className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg border border-indigo-400 dark:border-indigo-500/70 bg-indigo-600 text-white text-xs font-semibold hover:bg-indigo-700 dark:hover:bg-indigo-500 shadow-2xs transition-colors cursor-pointer"
          >
            <FileSpreadsheet className="h-3.5 w-3.5 shrink-0" />
            <span>В отчёт за участок</span>
          </button>
        )}

        {isZoomed && (
          <button
            type="button"
            onClick={() => onSelectPreset('all')}
            title="Сбросить приближение и показать весь тест (двойной клик по графику или Esc)"
            className="inline-flex items-center gap-1 h-7 px-2.5 rounded-lg border border-indigo-300 dark:border-indigo-500/50 bg-white dark:bg-[#1b2438] text-xs font-semibold text-indigo-700 dark:text-indigo-200 hover:bg-indigo-50 dark:hover:bg-indigo-900/40 transition-colors cursor-pointer"
          >
            <RotateCcw className="h-3 w-3 shrink-0" />
            <span>Сбросить зум</span>
          </button>
        )}

        {isZoomed && (
          <div className="inline-flex items-center rounded-lg border border-slate-200 dark:border-[#32405f] bg-slate-50 dark:bg-[#1b2438] overflow-hidden">
            <button
              type="button"
              onClick={() => onPan(-1)}
              disabled={visibleFromMs <= firstDataMs + 1000}
              title="Сдвинуть окно назад по времени"
              className="inline-flex items-center justify-center h-7 w-7 text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-700/60 border-r border-slate-200 dark:border-[#32405f] cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={onZoomOut2x}
              title="Отдалить масштаб 2× (Zoom out)"
              className="inline-flex items-center gap-1 h-7 px-2 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-200/70 dark:hover:bg-slate-700/60 border-r border-slate-200 dark:border-[#32405f] cursor-pointer"
            >
              <ZoomOut className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
              <span className="hidden sm:inline">Отдалить</span>
            </button>
            <button
              type="button"
              onClick={() => onPan(1)}
              disabled={visibleToMs >= lastDataMs - 1000}
              title="Сдвинуть окно вперёд по времени"
              className="inline-flex items-center justify-center h-7 w-7 text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-700/60 cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {canZoomBack && (
          <button
            type="button"
            onClick={onZoomBack}
            title="Вернуться к предыдущему масштабу"
            className="inline-flex items-center gap-1 h-7 px-2 rounded-lg border border-slate-200 dark:border-[#32405f] bg-white dark:bg-[#1b2438] text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
          >
            <RotateCcw className="h-3 w-3" />
            <span className="hidden sm:inline">Назад</span>
          </button>
        )}

        {extraActiveLabel && (
          <span className="inline-flex items-center gap-1 h-7 pl-2.5 pr-1.5 rounded-lg bg-indigo-600 text-white text-xs font-medium shadow-2xs">
            <span className="font-mono text-[11px]">{extraActiveLabel}</span>
            <button
              type="button"
              onClick={() => onSelectPreset('all')}
              title="Сбросить на весь тест"
              className="inline-flex items-center justify-center h-4 w-4 rounded hover:bg-indigo-500 cursor-pointer"
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        )}

        <div ref={menuRef} className="relative inline-flex">
          <div className="inline-flex items-center rounded-lg border border-slate-300 dark:border-[#32405f] bg-white dark:bg-[#1b2438] overflow-hidden">
            {quickPresets.map((p) => {
              const active = chartTimeRange.kind === 'preset' && chartTimeRange.preset === p.key;
              return (
                <button
                  key={p.key}
                  type="button"
                  onClick={() => onSelectPreset(p.key)}
                  className={`h-7 px-2.5 text-xs font-medium border-r border-slate-200 dark:border-[#32405f] transition-colors cursor-pointer ${
                    active
                      ? 'bg-indigo-600 text-white'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                  }`}
                >
                  {p.shortLabel}
                </button>
              );
            })}

            <button
              type="button"
              onClick={() => setMenuOpen((v) => !v)}
              aria-expanded={menuOpen}
              aria-haspopup="dialog"
              aria-label="Дополнительные диапазоны времени"
              title="Дополнительные диапазоны времени, ступени и ручной выбор интервала"
              className={`inline-flex items-center gap-1 h-7 px-2 text-xs font-medium cursor-pointer transition-colors ${
                menuOpen
                  ? 'bg-slate-100 dark:bg-slate-800 text-indigo-600 dark:text-indigo-300'
                  : 'text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
              }`}
            >
              <ChevronDown className="h-3.5 w-3.5" />
            </button>
          </div>

          {menuOpen && (
            <div className="absolute right-0 top-full mt-1.5 z-40 w-80 rounded-xl border border-slate-200 dark:border-[#32405f] bg-white dark:bg-[#161d2c] p-3 shadow-xl space-y-3 text-xs">
              <div>
                <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400 mb-1.5">
                  Быстрый выбор диапазона
                </div>
                <div className="grid grid-cols-2 gap-1">
                  {(['all', '1m', '5m', '15m', '30m', '1h', '3h', '6h'] as ChartTimePreset[]).map((pk) => {
                    const active = chartTimeRange.kind === 'preset' && chartTimeRange.preset === pk;
                    return (
                      <button
                        key={pk}
                        type="button"
                        onClick={() => {
                          onSelectPreset(pk);
                          setMenuOpen(false);
                        }}
                        className={`text-left rounded-lg px-2.5 py-1.5 font-medium cursor-pointer transition-colors ${
                          active
                            ? 'bg-indigo-600 text-white'
                            : 'text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                        }`}
                      >
                        {CHART_PRESET_LABELS[pk]}
                      </button>
                    );
                  })}
                </div>
              </div>

              {validSteps.length >= 1 && (
                <div className="border-t border-slate-100 dark:border-[#2a3650] pt-2.5">
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400 mb-1.5">
                    Перейти к ступени нагрузки
                  </div>
                  <div className="flex flex-wrap gap-1 max-h-28 overflow-y-auto">
                    {validSteps.map((stItem: any) => {
                      const active = chartTimeRange.kind === 'step' && chartTimeRange.stepNo === stItem.stepNo;
                      return (
                        <button
                          key={stItem.stepNo}
                          type="button"
                          onClick={() => {
                            onSelectStep(stItem.stepNo);
                            setMenuOpen(false);
                          }}
                          className={`rounded-md px-2 py-1 text-[11px] font-medium border cursor-pointer ${
                            active
                              ? 'border-indigo-600 bg-indigo-600 text-white'
                              : 'border-slate-200 dark:border-[#32405f] bg-slate-50 dark:bg-[#1b2438] text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                          }`}
                        >
                          С{stItem.stepNo}
                          {stItem.levelPct != null ? ` (${fmtNum(stItem.levelPct, 0)}%)` : ''}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="border-t border-slate-100 dark:border-[#2a3650] pt-2.5 space-y-2">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">
                  Точный интервал (От / До)
                </div>
                <div className="space-y-1.5">
                  <div>
                    <label className="block text-[11px] text-slate-500 mb-0.5">От</label>
                    <Input
                      type="datetime-local"
                      step={1}
                      value={customFromInput}
                      onChange={(e) => setCustomFromInput(e.target.value)}
                      className="h-7 text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-500 mb-0.5">До</label>
                    <Input
                      type="datetime-local"
                      step={1}
                      value={customToInput}
                      onChange={(e) => setCustomToInput(e.target.value)}
                      className="h-7 text-xs font-mono"
                    />
                  </div>
                </div>
                <div className="flex items-center justify-end gap-1.5 pt-0.5">
                  {isZoomed && (
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => {
                        onSelectPreset('all');
                        setMenuOpen(false);
                      }}
                    >
                      Весь тест
                    </Button>
                  )}
                  <Button variant="primary" size="xs" onClick={handleApplyManualRange}>
                    Применить диапазон
                  </Button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
});

const GrafanaMetricCard = React.memo(function GrafanaMetricCard({
  title,
  unit,
  decimals = 1,
  labels,
  fullLabels,
  pointTimesMs,
  phases,
  stepSpans,
  totalRunStepsCount = 0,
  series,
  selectable = true,
  selectedOps,
  onToggleOp,
  onResetOps,
  isZoomed = false,
  onSelectTimeRange,
  onResetTimeRange,
}: {
  title: string;
  unit: string;
  decimals?: number;
  labels: string[];
  fullLabels?: string[];
  pointTimesMs: number[];
  phases: string[];
  stepSpans: CategoryStepSpan[];
  totalRunStepsCount?: number;
  series: GrafanaChartSeries[];
  firstColTitle?: string;
  selectable?: boolean;
  selectedOps: Set<string> | null;
  onToggleOp?: (op: string, multi: boolean) => void;
  onResetOps?: () => void;
  isZoomed?: boolean;
  onSelectTimeRange?: (fromMs: number, toMs: number) => void;
  onResetTimeRange?: () => void;
}) {
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === 'dark';

  const chartRef = useRef<ChartJS<'line'> | null>(null);
  const selectionBoxRef = useRef<HTMLDivElement | null>(null);
  const selectionBadgeRef = useRef<HTMLDivElement | null>(null);
  const pointTimesRef = useRef<number[]>(pointTimesMs);
  pointTimesRef.current = pointTimesMs;
  const fullLabelsRef = useRef<string[]>(fullLabels || labels);
  fullLabelsRef.current = fullLabels || labels;

  const dragRef = useRef<{
    active: boolean;
    pointerId: number;
    startX: number;
    curX: number;
    dragging: boolean;
  }>({
    active: false,
    pointerId: -1,
    startX: 0,
    curX: 0,
    dragging: false,
  });

  const hideSelectionOverlay = () => {
    if (selectionBoxRef.current) {
      selectionBoxRef.current.style.display = 'none';
    }
    if (selectionBadgeRef.current) {
      selectionBadgeRef.current.style.display = 'none';
    }
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && dragRef.current.active) {
        e.preventDefault();
        e.stopPropagation();
        dragRef.current.active = false;
        dragRef.current.dragging = false;
        hideSelectionOverlay();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  const pluginDelegateRef = useRef(
    createCategoryPhasesAndStepsPlugin(phases, stepSpans, isDark, totalRunStepsCount >= 1)
  );
  pluginDelegateRef.current = createCategoryPhasesAndStepsPlugin(
    phases,
    stepSpans,
    isDark,
    totalRunStepsCount >= 1
  );

  const stablePlugin = useMemo(
    () => ({
      id: 'k6UnifiedCategoryZonesLive',
      beforeDatasetsDraw(chart: any, args: any, opts: any) {
        (pluginDelegateRef.current.beforeDatasetsDraw as any)?.(chart, args, opts);
      },
      afterDatasetsDraw(chart: any, args: any, opts: any) {
        (pluginDelegateRef.current.afterDatasetsDraw as any)?.(chart, args, opts);
      },
    }),
    []
  );

  const pointRadius = labels.length > 0 && labels.length <= 25 ? 3 : labels.length <= 45 ? 2 : 0;

  const chartOptions = useMemo(
    () =>
      buildUnifiedLineOptions({
        isDark,
        xType: 'category',
        yTitle: unit,
        showBottomLegend: false,
        animate: false,
        pointRadius,
        tooltipTitleCallback: (dataIndex, fallbackTitle) =>
          fullLabelsRef.current[dataIndex] || fallbackTitle,
      }),
    [isDark, unit, pointRadius]
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !onSelectTimeRange || pointTimesRef.current.length < 2) return;
    const chart = chartRef.current;
    const canvas = chart?.canvas;
    const area = chart?.chartArea;
    if (!chart || !canvas || !area) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    if (x < area.left - 4 || x > area.right + 4 || y < area.top - 4 || y > area.bottom + 4) return;
    const clampedX = Math.max(area.left, Math.min(area.right, x));
    dragRef.current = {
      active: true,
      pointerId: e.pointerId,
      startX: clampedX,
      curX: clampedX,
      dragging: false,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current.active) return;
    const chart = chartRef.current;
    const canvas = chart?.canvas;
    const area = chart?.chartArea;
    if (!chart || !canvas || !area) return;
    const rect = canvas.getBoundingClientRect();
    const x = Math.max(area.left, Math.min(area.right, e.clientX - rect.left));
    dragRef.current.curX = x;

    if (!dragRef.current.dragging && Math.abs(x - dragRef.current.startX) >= 6) {
      dragRef.current.dragging = true;
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore pointer capture failures
      }
      try {
        chart.setActiveElements([]);
        chart.tooltip?.setActiveElements([], { x: 0, y: 0 });
        chart.update('none');
      } catch {
        // ignore tooltip clear
      }
    }

    if (!dragRef.current.dragging) return;
    const leftPx = Math.min(dragRef.current.startX, x);
    const rightPx = Math.max(dragRef.current.startX, x);
    const widthPx = Math.max(2, rightPx - leftPx);

    if (selectionBoxRef.current) {
      const box = selectionBoxRef.current;
      box.style.display = 'block';
      box.style.left = `${leftPx}px`;
      box.style.top = `${area.top}px`;
      box.style.width = `${widthPx}px`;
      box.style.height = `${Math.max(0, area.bottom - area.top)}px`;
    }

    const pts = pointTimesRef.current;
    if (selectionBadgeRef.current && pts.length >= 2) {
      const i0 = pixelToCategoryIndex(chart, leftPx, pts.length);
      const i1 = pixelToCategoryIndex(chart, rightPx, pts.length);
      const t0 = pts[Math.min(i0, i1)] || 0;
      const t1 = pts[Math.max(i0, i1)] || 0;
      const spanSec = Math.max(0, Math.round((t1 - t0) / 1000));
      const badge = selectionBadgeRef.current;
      badge.textContent =
        t0 > 0 && t1 > 0
          ? `${fmtTimeOnly(t0)} — ${fmtTimeOnly(t1)} (${fmtCompactDuration(spanSec)})`
          : '';
      badge.style.display = badge.textContent ? 'block' : 'none';
      const centerPx = (leftPx + rightPx) / 2;
      const clampedCenter = Math.max(area.left + 68, Math.min(area.right - 68, centerPx));
      badge.style.left = `${clampedCenter}px`;
      badge.style.top = `${area.top + 8}px`;
    }
  };

  const finishPointerDrag = (e: React.PointerEvent<HTMLDivElement>, commit: boolean) => {
    if (!dragRef.current.active) return;
    const wasDragging = dragRef.current.dragging;
    const startX = dragRef.current.startX;
    const curX = dragRef.current.curX;
    dragRef.current = { active: false, pointerId: -1, startX: 0, curX: 0, dragging: false };
    hideSelectionOverlay();

    if (wasDragging) {
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // ignore
      }
    }

    if (!commit || !wasDragging || !onSelectTimeRange) return;
    const chart = chartRef.current;
    const pts = pointTimesRef.current;
    if (!chart || pts.length < 2) return;

    const leftPx = Math.min(startX, curX);
    const rightPx = Math.max(startX, curX);
    if (rightPx - leftPx < 8) return;

    let i0 = pixelToCategoryIndex(chart, leftPx, pts.length);
    let i1 = pixelToCategoryIndex(chart, rightPx, pts.length);
    if (i0 > i1) {
      const tmp = i0;
      i0 = i1;
      i1 = tmp;
    }
    if (i0 === i1) {
      if (i1 < pts.length - 1) i1++;
      else if (i0 > 0) i0--;
    }
    const t0 = pts[i0] || 0;
    const t1 = pts[i1] || 0;
    if (t0 > 0 && t1 > t0) {
      onSelectTimeRange(t0, t1);
    }
  };

  const fillAlpha = isDark ? 0.14 : 0.10;
  const datasets = useMemo(
    () =>
      series.map((s) => ({
        label: s.label,
        data: s.data,
        borderColor: s.color,
        backgroundColor: s.dashed ? 'transparent' : hexToRgba(s.color, fillAlpha),
        fill: s.dashed ? false : ('origin' as const),
        borderDash: s.dashed ? [5, 4] : [],
        borderWidth: s.dashed ? 1.5 : 2.2,
        tension: 0,
        hidden: selectable && !!selectedOps && !selectedOps.has(s.group),
      })),
    [series, fillAlpha, selectable, selectedOps]
  );

  const chartData = useMemo(() => ({ labels, datasets }), [labels, datasets]);

  const legendSeries = useMemo(
    () => series.filter((s) => (s.inLegend === undefined ? !s.dashed : s.inLegend)),
    [series]
  );

  const statsByLabel = useMemo(() => {
    const map = new Map<string, ChartSeriesStats>();
    for (const s of legendSeries) {
      map.set(s.label, s.stats ?? calcSeriesStats(s.data));
    }
    return map;
  }, [legendSeries]);

  const canBrushZoom = Boolean(onSelectTimeRange && pointTimesMs.length >= 2);

  return (
    <Card className="p-4 flex flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div className="text-xs font-semibold text-slate-800 dark:text-slate-100 flex items-center gap-1.5 min-w-0">
          <Activity className="h-4 w-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
          <span className="truncate" title={title}>
            {title}
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {isZoomed && onResetTimeRange && (
            <button
              type="button"
              onClick={onResetTimeRange}
              title="Сбросить зум на весь тест (двойной клик по графику или Esc)"
              className="inline-flex items-center gap-1 rounded-md border border-indigo-200 dark:border-indigo-500/40 bg-indigo-50/80 dark:bg-indigo-500/15 px-2 py-0.5 text-[11px] font-medium text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-500/25 cursor-pointer"
            >
              <ZoomOut className="h-3 w-3 shrink-0" />
              <span>Сбросить зум</span>
            </button>
          )}
          {unit && <Badge variant="neutral">{unit}</Badge>}
          {selectable && selectedOps && onResetOps && (
            <Button variant="outline" size="xs" onClick={onResetOps}>
              Показать все
            </Button>
          )}
        </div>
      </div>

      <div
        className={`relative h-60 w-full select-none ${canBrushZoom ? 'cursor-crosshair' : ''}`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(e) => finishPointerDrag(e, true)}
        onPointerCancel={(e) => finishPointerDrag(e, false)}
        onDoubleClick={() => {
          if (isZoomed && onResetTimeRange) onResetTimeRange();
        }}
      >
        <Line
          ref={chartRef}
          key={`${title}-${isDark}`}
          plugins={[stablePlugin]}
          data={chartData}
          options={chartOptions}
        />
        <div
          ref={selectionBoxRef}
          style={{ display: 'none' }}
          className="pointer-events-none absolute border-x-2 border-indigo-500 bg-indigo-500/20 dark:border-indigo-400 dark:bg-indigo-400/20"
        />
        <div
          ref={selectionBadgeRef}
          style={{ display: 'none' }}
          className="pointer-events-none absolute -translate-x-1/2 rounded-md bg-slate-900/92 dark:bg-slate-950/95 px-2 py-0.5 text-[10px] font-mono tabular-nums font-medium text-white shadow-md whitespace-nowrap ring-1 ring-indigo-400/50"
        />
      </div>

      {legendSeries.length > 0 && (
        <div className="mt-3 pt-2.5 border-t border-slate-100 dark:border-[#1e283c] flex flex-wrap items-center gap-1.5">
          {legendSeries.map((s) => {
            const st = statsByLabel.get(s.label) || { last: null, mean: null, max: null };
            const off = selectable && !!selectedOps && !selectedOps.has(s.group);
            const highlighted = selectable && !!selectedOps && selectedOps.has(s.group);
            return (
              <button
                key={s.label}
                type="button"
                disabled={!selectable}
                title={
                  selectable
                    ? `${s.label} — клик: изолировать операцию, Ctrl/Cmd+клик: добавить к выбору`
                    : s.label
                }
                onClick={(e) => selectable && onToggleOp?.(s.group, e.ctrlKey || e.metaKey || e.shiftKey)}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] transition-colors ${
                  selectable ? 'cursor-pointer' : 'cursor-default'
                } ${
                  off
                    ? 'opacity-40 border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/40 text-slate-500'
                    : highlighted
                      ? 'border-indigo-500 bg-indigo-50/70 dark:bg-indigo-500/20 text-indigo-950 dark:text-indigo-100 font-semibold'
                      : 'border-slate-200 dark:border-[#243047] bg-slate-50/70 dark:bg-[#151d2c] text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1d273b]'
                }`}
              >
                <span className="h-2.5 w-2.5 rounded-xs shrink-0" style={{ background: s.color }} />
                <span className="font-medium truncate max-w-[140px]">{s.group}</span>
                <span className="font-mono tabular-nums text-[10px] text-slate-500 dark:text-slate-400">
                  {fmtNum(st.last, decimals)} · ср. {fmtNum(st.mean, decimals)} · макс. {fmtNum(st.max, decimals)}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </Card>
  );
});

const LiveIntensityControlCard = React.memo(function LiveIntensityControlCard({
  runId,
  liveCtl,
  activeVus,
  isControlPending,
  isLevelPending,
  onControlAction,
  onApplyLevel,
}: {
  runId: string | undefined;
  liveCtl: any;
  activeVus: number | null;
  isControlPending: boolean;
  isLevelPending: boolean;
  onControlAction: (action: 'pause' | 'resume') => Promise<unknown>;
  onApplyLevel: (payload: number | { levelPct?: number; opRates?: Record<string, number> }) => Promise<unknown>;
}) {
  const [liveLevelInput, setLiveLevelInput] = useState<number>(100);
  const [liveLevelRaw, setLiveLevelRaw] = useState<string>('100');
  const [liveOpInputs, setLiveOpInputs] = useState<Record<string, number | string>>({});
  const [liveOpLastNonZero, setLiveOpLastNonZero] = useState<Record<string, number>>({});
  const [liveOpsOpen, setLiveOpsOpen] = useState<boolean>(true);
  const [opFilter, setOpFilter] = useState<string>('');
  const [appliedFeedback, setAppliedFeedback] = useState<boolean>(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const liveHydratedRef = useRef<string | null>(null);
  const appliedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (appliedTimerRef.current != null) window.clearTimeout(appliedTimerRef.current);
    };
  }, []);

  const triggerAppliedBadge = () => {
    setApplyError(null);
    setAppliedFeedback(true);
    if (appliedTimerRef.current != null) window.clearTimeout(appliedTimerRef.current);
    appliedTimerRef.current = window.setTimeout(() => setAppliedFeedback(false), 2200);
  };

  useEffect(() => {
    if (!liveCtl || !runId) return;
    const opsArr: any[] = Array.isArray(liveCtl.ops) ? liveCtl.ops : [];
    const sig = `${runId}:${liveCtl.levelPct}:${opsArr.map((o) => `${o.name}=${o.currentRatePerSec ?? o.ratePerSec}`).join(',')}`;
    if (liveHydratedRef.current === sig) return;
    liveHydratedRef.current = sig;
    const nextPct = Number(liveCtl.levelPct) || 0;
    setLiveLevelInput(nextPct);
    setLiveLevelRaw(String(nextPct));
    const nextOps: Record<string, number | string> = {};
    const nextNonZero: Record<string, number> = {};
    for (const o of opsArr) {
      const cur = Number(o.currentRatePerSec ?? o.ratePerSec) || 0;
      nextOps[o.name] = cur;
      if (cur > 0) nextNonZero[o.name] = cur;
    }
    setLiveOpInputs(nextOps);
    setLiveOpLastNonZero((prev) => ({ ...prev, ...nextNonZero }));
  }, [runId, liveCtl]);

  const maxPctNum = Number(liveCtl.maxPct) || 200;
  const isLevelDirty = Number(liveLevelInput) !== Number(liveCtl.levelPct);

  const submitLevelPct = async (rawPct: number) => {
    if (isLevelPending) return;
    const clamped = Math.max(0, Math.min(maxPctNum, Math.round(Number(rawPct) || 0)));
    setLiveLevelInput(clamped);
    setLiveLevelRaw(String(clamped));
    setApplyError(null);
    try {
      await onApplyLevel(clamped);
      triggerAppliedBadge();
    } catch (err: any) {
      setApplyError(err?.message || 'Сервер или агент отклонил обновление интенсивности.');
    }
  };

  const submitControlAction = async (action: 'pause' | 'resume') => {
    if (isControlPending) return;
    setApplyError(null);
    try {
      await onControlAction(action);
      triggerAppliedBadge();
    } catch (err: any) {
      setApplyError(err?.message || 'Не удалось выполнить команду управления нагрузкой.');
    }
  };

  return (
    <Card className="p-3.5 sm:p-4 border-l-3 border-l-indigo-500 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100">
            <Gauge className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
            Живое управление интенсивностью
          </span>
          <Badge variant="info" dot pulse>
            сейчас {liveCtl.levelPct}%
          </Badge>
          {appliedFeedback && (
            <Badge variant="success" className="font-semibold">
              <Check className="h-3 w-3" />
              Применено
            </Badge>
          )}
          <span className="text-xs font-mono tabular-nums text-slate-600 dark:text-slate-300">
            план {Number(liveCtl.targetRatePerSec).toFixed(2)} оп/с · {liveCtl.vus} VU
            {activeVus != null ? ` (активно ${activeVus})` : ''} · потолок {liveCtl.maxPct}%
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            variant="outline"
            size="xs"
            loading={isControlPending}
            onClick={() => void submitControlAction('pause')}
          >
            <Pause className="h-3.5 w-3.5 text-amber-600" />
            Пауза
          </Button>
          <Button
            variant="outline"
            size="xs"
            loading={isControlPending}
            onClick={() => void submitControlAction('resume')}
          >
            <Play className="h-3.5 w-3.5 text-emerald-600 fill-emerald-600" />
            Продолжить
          </Button>
        </div>
      </div>

      {applyError && (
        <div
          role="alert"
          className="flex items-start justify-between gap-2 rounded-lg border border-rose-300 dark:border-rose-500/45 bg-rose-50/90 dark:bg-rose-950/35 px-3 py-1.5 text-xs text-rose-800 dark:text-rose-200"
        >
          <div className="flex items-start gap-2 min-w-0">
            <AlertTriangle className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
            <span className="break-words">{applyError}</span>
          </div>
          <button
            type="button"
            onClick={() => setApplyError(null)}
            aria-label="Скрыть ошибку"
            className="rounded p-0.5 text-rose-500 hover:bg-rose-100 dark:hover:bg-rose-900/50 cursor-pointer shrink-0"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2.5">
        <input
          type="range"
          min={0}
          max={maxPctNum}
          step={1}
          value={liveLevelInput}
          onChange={(e) => {
            const nv = Number(e.target.value) || 0;
            setLiveLevelInput(nv);
            setLiveLevelRaw(String(nv));
            if (applyError) setApplyError(null);
          }}
          className="flex-1 min-w-[200px] h-1.5 accent-indigo-600 cursor-pointer"
        />
        <div className="flex items-center gap-1.5">
          <Input
            type="number"
            min={0}
            max={maxPctNum}
            value={liveLevelRaw}
            onChange={(e) => {
              const raw = e.target.value;
              setLiveLevelRaw(raw);
              if (applyError) setApplyError(null);
              if (raw === '') {
                setLiveLevelInput(0);
              } else {
                const parsed = Number(raw);
                if (Number.isFinite(parsed)) {
                  setLiveLevelInput(Math.max(0, Math.min(maxPctNum, parsed)));
                }
              }
            }}
            onBlur={() => {
              setLiveLevelRaw(String(liveLevelInput));
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !isLevelPending && isLevelDirty) {
                e.preventDefault();
                void submitLevelPct(liveLevelInput);
              }
            }}
            aria-label="Целевой уровень интенсивности в процентах"
            className="h-7.5 w-18 font-mono tabular-nums text-xs text-right px-2"
          />
          <span className="text-xs text-slate-500 dark:text-slate-400">%</span>
          <Button
            variant="primary"
            size="xs"
            loading={isLevelPending}
            disabled={!isLevelDirty}
            onClick={() => void submitLevelPct(liveLevelInput)}
          >
            Применить
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1">
        {[-25, -10, -5, 5, 10, 25].map((d) => (
          <button
            key={`d${d}`}
            type="button"
            disabled={isLevelPending}
            onClick={() => {
              const next = Math.max(0, Math.min(maxPctNum, Number(liveCtl.levelPct) + d));
              void submitLevelPct(next);
            }}
            className="rounded-md border border-slate-200 dark:border-[#2d3a54] bg-slate-50 dark:bg-[#151d2c] px-2 py-0.5 text-[11px] font-mono tabular-nums font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1d273b] cursor-pointer disabled:opacity-50"
          >
            {d > 0 ? `+${d}%` : `${d}%`}
          </button>
        ))}
        <span className="mx-1 h-3.5 w-px bg-slate-200 dark:bg-[#243047]" />
        {[50, 100, 150, 200].filter((v) => v <= maxPctNum).map((v) => (
          <button
            key={`a${v}`}
            type="button"
            disabled={isLevelPending}
            onClick={() => {
              void submitLevelPct(v);
            }}
            className={`rounded-md border px-2 py-0.5 text-[11px] font-mono tabular-nums font-medium cursor-pointer disabled:opacity-50 ${
              Number(liveCtl.levelPct) === v
                ? 'border-indigo-600 bg-indigo-600 text-white'
                : 'border-slate-200 dark:border-[#2d3a54] bg-slate-50 dark:bg-[#151d2c] text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1d273b]'
            }`}
          >
            {v}%
          </button>
        ))}
      </div>

      {/* Пометодная регулировка в одном процессе k6 */}
      {Array.isArray(liveCtl.ops) && liveCtl.ops.length > 0 && (() => {
        const opsArr: any[] = liveCtl.ops;
        const maxRate = Number(liveCtl.maxRatePerSec) || (Number(liveCtl.totalRatePerSec) * maxPctNum) / 100;
        const readNumericOpVal = (o: any): number => {
          const raw = liveOpInputs[o.name];
          const fallback = Number(o.currentRatePerSec ?? o.ratePerSec) || 0;
          if (raw === '') return 0;
          if (raw === undefined) return fallback;
          const num = Number(raw);
          return Number.isFinite(num) ? Math.max(0, num) : 0;
        };
        const sumDraft = opsArr.reduce((acc, o) => acc + readNumericOpVal(o), 0);
        const draftPct = Number(liveCtl.totalRatePerSec) > 0 ? (sumDraft / Number(liveCtl.totalRatePerSec)) * 100 : 0;
        const draftVus = sumDraft > 0
          ? Math.max(1, Math.min(Number(liveCtl.maxVus) || 1, Math.round((sumDraft * (Number(liveCtl.pacingMs) || 1000)) / 1000)))
          : 0;
        const overCap = sumDraft > maxRate + 1e-6;
        const dirtyCount = opsArr.reduce((cnt, o) => {
          const cur = Number(o.currentRatePerSec ?? o.ratePerSec) || 0;
          const val = readNumericOpVal(o);
          return cnt + (Math.abs(val - cur) > 1e-4 ? 1 : 0);
        }, 0);
        const hasChanges = dirtyCount > 0;
        const qFilter = opFilter.trim().toLowerCase();
        const visibleOps = qFilter
          ? opsArr.filter((o) => String(o.name || '').toLowerCase().includes(qFilter))
          : opsArr;

        const applyOps = async () => {
          if (isLevelPending || overCap || !hasChanges) return;
          const changed: Record<string, number> = {};
          for (const o of opsArr) {
            const val = readNumericOpVal(o);
            changed[o.name] = Math.round(val * 1000) / 1000;
          }
          setApplyError(null);
          try {
            await onApplyLevel({ opRates: changed });
            triggerAppliedBadge();
          } catch (err: any) {
            setApplyError(err?.message || 'Не удалось применить пометодные значения оп/с.');
          }
        };

        const resetDraft = () => {
          const m: Record<string, number | string> = {};
          for (const o of opsArr) {
            m[o.name] = Number(o.currentRatePerSec ?? o.ratePerSec) || 0;
          }
          setLiveOpInputs(m);
          setApplyError(null);
        };

        const applyBatchEnableAll = () => {
          let rawSum = 0;
          const next: Record<string, number> = {};
          for (const o of opsArr) {
            const base = Number(o.ratePerSec) || 0;
            const curVal = readNumericOpVal(o);
            const restored = curVal > 0 ? curVal : liveOpLastNonZero[o.name] || base || 1;
            next[o.name] = restored;
            rawSum += restored;
          }
          const scale = maxRate > 0 && rawSum > maxRate ? maxRate / rawSum : 1;
          const clampedMap: Record<string, number | string> = {};
          const nonZeroUpdate: Record<string, number> = {};
          for (const o of opsArr) {
            const v = Math.round(next[o.name] * scale * 1000) / 1000;
            clampedMap[o.name] = v;
            if (v > 0) nonZeroUpdate[o.name] = v;
          }
          setLiveOpLastNonZero((prev) => ({ ...prev, ...nonZeroUpdate }));
          setLiveOpInputs(clampedMap);
          setApplyError(null);
        };

        const applyBatchDisableAll = () => {
          const nonZeroSave: Record<string, number> = {};
          const zeroed: Record<string, number | string> = {};
          for (const o of opsArr) {
            const v = readNumericOpVal(o);
            if (v > 0) nonZeroSave[o.name] = v;
            zeroed[o.name] = 0;
          }
          setLiveOpLastNonZero((prev) => ({ ...prev, ...nonZeroSave }));
          setLiveOpInputs(zeroed);
          setApplyError(null);
        };

        const applyBatchPlanPct = (pct: number) => {
          let rawSum = 0;
          const rawMap: Record<string, number> = {};
          for (const o of opsArr) {
            const base = Number(o.ratePerSec) || 0;
            const v = (base * pct) / 100;
            rawMap[o.name] = v;
            rawSum += v;
          }
          const scale = maxRate > 0 && rawSum > maxRate ? maxRate / rawSum : 1;
          const next: Record<string, number | string> = {};
          const nonZeroUpdate: Record<string, number> = {};
          for (const o of opsArr) {
            const v = Math.round(rawMap[o.name] * scale * 1000) / 1000;
            next[o.name] = v;
            if (v > 0) nonZeroUpdate[o.name] = v;
          }
          setLiveOpLastNonZero((prev) => ({ ...prev, ...nonZeroUpdate }));
          setLiveOpInputs(next);
          setApplyError(null);
        };

        const applyBatchMultiplier = (mult: number) => {
          const useBase = sumDraft <= 0;
          let rawSum = 0;
          const rawMap: Record<string, number> = {};
          for (const o of opsArr) {
            const src = useBase ? Number(o.ratePerSec) || 0 : readNumericOpVal(o);
            const v = src * mult;
            rawMap[o.name] = v;
            rawSum += v;
          }
          const scale = maxRate > 0 && rawSum > maxRate ? maxRate / rawSum : 1;
          const next: Record<string, number | string> = {};
          const nonZeroUpdate: Record<string, number> = {};
          for (const o of opsArr) {
            const v = Math.round(rawMap[o.name] * scale * 1000) / 1000;
            next[o.name] = v;
            if (v > 0) nonZeroUpdate[o.name] = v;
          }
          setLiveOpLastNonZero((prev) => ({ ...prev, ...nonZeroUpdate }));
          setLiveOpInputs(next);
          setApplyError(null);
        };

        return (
          <div className="pt-2 border-t border-slate-100 dark:border-[#1e283c] space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                aria-expanded={liveOpsOpen}
                onClick={() => setLiveOpsOpen((v) => !v)}
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-200 hover:text-indigo-600 dark:hover:text-indigo-400 cursor-pointer"
              >
                {liveOpsOpen ? (
                  <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
                )}
                <span className="tabular-nums">По операциям ({opsArr.length})</span>
                <span className="text-[11px] font-normal text-slate-400 dark:text-slate-500">
                  раздельное управление оп/с
                </span>
              </button>
              <div className="flex flex-wrap items-center gap-2">
                {appliedFeedback && (
                  <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                    <Check className="h-3 w-3" />
                    Применено
                  </span>
                )}
                <span
                  className={`text-xs font-mono tabular-nums ${
                    overCap ? 'text-rose-600 dark:text-rose-400 font-semibold' : 'text-slate-600 dark:text-slate-300'
                  }`}
                >
                  Сумма: {sumDraft.toFixed(2)} / {maxRate.toFixed(2)} оп/с ({draftPct.toFixed(0)}% · ~{draftVus}/
                  {liveCtl.maxVus} VU)
                </span>
              </div>
            </div>

            {liveOpsOpen && opsArr.length >= 2 && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                {opsArr.length >= 6 && (
                  <div className="relative flex-1 min-w-[190px] max-w-xs">
                    <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={opFilter}
                      onChange={(e) => setOpFilter(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape' && opFilter) {
                          e.preventDefault();
                          e.stopPropagation();
                          setOpFilter('');
                        }
                      }}
                      placeholder="Фильтр методов…"
                      aria-label="Фильтр методов"
                      className="h-7 w-full rounded-lg border border-slate-200 dark:border-[#2d3a54] bg-white dark:bg-[#0b0f18] pl-7 pr-14 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none"
                    />
                    {qFilter && (
                      <span className="absolute right-6 top-1/2 -translate-y-1/2 text-[10px] font-mono tabular-nums text-slate-400 pointer-events-none">
                        {visibleOps.length}/{opsArr.length}
                      </span>
                    )}
                    {opFilter && (
                      <button
                        type="button"
                        onClick={() => setOpFilter('')}
                        aria-label="Очистить фильтр методов"
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-1 ml-auto">
                  <button
                    type="button"
                    disabled={isLevelPending}
                    onClick={applyBatchEnableAll}
                    title="Включить все отключённые операции (восстановить предыдущие или базовые значения)"
                    className="h-7 px-2 rounded-md border border-slate-200 dark:border-[#2d3a54] bg-white dark:bg-[#151d2c] hover:bg-slate-50 dark:hover:bg-[#1d273b] text-[11px] font-medium text-slate-700 dark:text-slate-200 cursor-pointer disabled:opacity-50"
                  >
                    Вкл. все
                  </button>
                  <button
                    type="button"
                    disabled={isLevelPending || sumDraft <= 0}
                    onClick={applyBatchDisableAll}
                    title="Временно обнулить все операции в черновике (для быстрого включения 1–2 нужных методов)"
                    className="h-7 px-2 rounded-md border border-slate-200 dark:border-[#2d3a54] bg-white dark:bg-[#151d2c] hover:bg-slate-50 dark:hover:bg-[#1d273b] text-[11px] font-medium text-slate-600 dark:text-slate-300 cursor-pointer disabled:opacity-45"
                  >
                    Выкл. все
                  </button>
                  <button
                    type="button"
                    disabled={isLevelPending}
                    onClick={() => applyBatchPlanPct(100)}
                    title="Установить базовый план 100% для всех операций"
                    className="h-7 px-2 rounded-md border border-slate-200 dark:border-[#2d3a54] bg-white dark:bg-[#151d2c] hover:bg-slate-50 dark:hover:bg-[#1d273b] text-[11px] font-medium tabular-nums text-slate-700 dark:text-slate-200 cursor-pointer disabled:opacity-50"
                  >
                    План 100%
                  </button>
                  <button
                    type="button"
                    disabled={isLevelPending}
                    onClick={() => applyBatchMultiplier(0.5)}
                    title="Снизить текущие значения всех операций в 2 раза (×0.5)"
                    className="h-7 px-2 rounded-md border border-slate-200 dark:border-[#2d3a54] bg-white dark:bg-[#151d2c] hover:bg-slate-50 dark:hover:bg-[#1d273b] text-[11px] font-mono font-medium tabular-nums text-slate-700 dark:text-slate-200 cursor-pointer disabled:opacity-50"
                  >
                    ×0.5
                  </button>
                  <button
                    type="button"
                    disabled={isLevelPending}
                    onClick={() => applyBatchMultiplier(1.5)}
                    title="Увеличить текущие значения всех операций в 1.5 раза (с автоограничением по потолку)"
                    className="h-7 px-2 rounded-md border border-slate-200 dark:border-[#2d3a54] bg-white dark:bg-[#151d2c] hover:bg-slate-50 dark:hover:bg-[#1d273b] text-[11px] font-mono font-medium tabular-nums text-slate-700 dark:text-slate-200 cursor-pointer disabled:opacity-50"
                  >
                    ×1.5
                  </button>
                </div>
              </div>
            )}

            {liveOpsOpen && (
              <div className="rounded-lg border border-slate-200 dark:border-[#232e44] bg-slate-50/35 dark:bg-[#0d1320]/70 divide-y divide-slate-100 dark:divide-[#1e283c] max-h-76 overflow-y-auto">
                {visibleOps.length === 0 ? (
                  <div className="px-3 py-4 text-center text-xs text-slate-500 dark:text-slate-400 space-y-1.5">
                    <div>Методы по фильтру «{opFilter.trim()}» не найдены.</div>
                    <button
                      type="button"
                      onClick={() => setOpFilter('')}
                      className="text-indigo-600 dark:text-indigo-400 font-medium hover:underline cursor-pointer"
                    >
                      Сбросить фильтр
                    </button>
                  </div>
                ) : (
                  visibleOps.map((o) => {
                    const base = Number(o.ratePerSec) || 0;
                    const cur = Number(o.currentRatePerSec ?? base) || 0;
                    const rawVal = liveOpInputs[o.name];
                    const val = readNumericOpVal(o);
                    const displayVal = rawVal === '' ? '' : rawVal ?? cur;
                    const pctOfBase = base > 0 ? Math.round((val / base) * 100) : 0;
                    const sharePct = sumDraft > 0 ? (val / sumDraft) * 100 : 0;
                    const shareText =
                      sharePct <= 0
                        ? '0%'
                        : sharePct >= 10
                          ? `${Math.round(sharePct)}%`
                          : `${sharePct.toFixed(1)}%`;
                    const enabled = val > 0;
                    const rowDirty = Math.abs(val - cur) > 1e-4;
                    const sliderMax = Math.max(base * (maxPctNum / 100), Math.min(maxRate, Math.max(val, base * 2)));
                    const stepVal = sliderMax >= 100 ? 1 : sliderMax >= 10 ? 0.5 : 0.1;
                    return (
                      <div
                        key={o.name}
                        className={`flex flex-wrap sm:flex-nowrap items-center gap-2.5 px-2.5 py-1.5 transition-colors ${
                          enabled
                            ? 'bg-white/80 dark:bg-[#111723]/80 hover:bg-slate-50/90 dark:hover:bg-[#151d2c]'
                            : 'bg-slate-100/60 dark:bg-[#0b0f18]/60 opacity-65'
                        }`}
                      >
                        <Switch
                          checked={enabled}
                          onChange={(next) => {
                            if (applyError) setApplyError(null);
                            if (next) {
                              const restore = liveOpLastNonZero[o.name] || base || 1;
                              setLiveOpInputs((p) => ({ ...p, [o.name]: restore }));
                            } else {
                              if (val > 0) setLiveOpLastNonZero((p) => ({ ...p, [o.name]: val }));
                              setLiveOpInputs((p) => ({ ...p, [o.name]: 0 }));
                            }
                          }}
                        />
                        <div className="min-w-[150px] sm:w-52 shrink-0">
                          <div className="flex items-center gap-1.5 min-w-0">
                            {rowDirty && <StatusDot tone="info" className="h-1.5 w-1.5" />}
                            <span
                              className="text-xs font-mono font-semibold text-slate-900 dark:text-slate-100 truncate"
                              title={o.name}
                            >
                              {o.name}
                            </span>
                          </div>
                          <div className="text-[10px] font-mono tabular-nums text-slate-400 dark:text-slate-500">
                            база {base} оп/с{base > 0 ? ` · ${pctOfBase}% ур.` : ''}
                          </div>
                        </div>
                        <input
                          type="range"
                          min={0}
                          max={Number(sliderMax.toFixed(2))}
                          step={stepVal}
                          value={val}
                          onChange={(e) => {
                            if (applyError) setApplyError(null);
                            const nv = Number(e.target.value) || 0;
                            if (nv > 0) setLiveOpLastNonZero((p) => ({ ...p, [o.name]: nv }));
                            setLiveOpInputs((p) => ({ ...p, [o.name]: nv }));
                          }}
                          className="flex-1 min-w-[110px] h-1.5 accent-indigo-600 cursor-pointer"
                        />
                        <div className="flex items-center gap-1.5 shrink-0 ml-auto">
                          <Input
                            type="number"
                            min={0}
                            max={Number(maxRate.toFixed(2))}
                            step={stepVal}
                            value={displayVal}
                            onChange={(e) => {
                              if (applyError) setApplyError(null);
                              const raw = e.target.value;
                              if (raw === '') {
                                setLiveOpInputs((p) => ({ ...p, [o.name]: '' }));
                                return;
                              }
                              const parsed = Number(raw);
                              const nv = Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
                              if (nv > 0) setLiveOpLastNonZero((p) => ({ ...p, [o.name]: nv }));
                              setLiveOpInputs((p) => ({ ...p, [o.name]: nv }));
                            }}
                            onBlur={() => {
                              if (liveOpInputs[o.name] === '') {
                                setLiveOpInputs((p) => ({ ...p, [o.name]: 0 }));
                              }
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && !isLevelPending && !overCap && hasChanges) {
                                e.preventDefault();
                                void applyOps();
                              }
                            }}
                            aria-label={`Интенсивность метода ${o.name}, оп/с`}
                            className="h-7 w-19 font-mono tabular-nums text-xs text-right px-2 bg-white dark:bg-[#0b0f18]"
                          />
                          <span className="text-[11px] text-slate-500 dark:text-slate-400">оп/с</span>
                          <Badge
                            variant={enabled ? 'default' : 'neutral'}
                            className="w-13 justify-center font-mono tabular-nums"
                            title={`Доля в общей интенсивности: ${sharePct.toFixed(1)}% · ${pctOfBase}% от базы (${base} оп/с)`}
                          >
                            {shareText}
                          </Badge>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            )}

            {(hasChanges || overCap) && (
              <div
                className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-1.5 ${
                  overCap
                    ? 'border-rose-300 dark:border-rose-500/45 bg-rose-50/70 dark:bg-rose-950/25'
                    : 'border-indigo-200 dark:border-indigo-500/40 bg-indigo-50/60 dark:bg-indigo-500/10'
                }`}
              >
                <span
                  className={`text-[11px] font-medium tabular-nums ${
                    overCap ? 'text-rose-700 dark:text-rose-300' : 'text-slate-700 dark:text-slate-200'
                  }`}
                >
                  {overCap
                    ? `Превышен потолок ${maxRate.toFixed(2)} оп/с — снизьте одну из операций.`
                    : `Изменено операций: ${dirtyCount} · новая сумма ${sumDraft.toFixed(2)} оп/с (Enter — применить)`}
                </span>
                <div className="flex items-center gap-1.5 ml-auto">
                  <Button variant="ghost" size="xs" disabled={isLevelPending} onClick={resetDraft}>
                    Сбросить
                  </Button>
                  <Button
                    variant="primary"
                    size="xs"
                    loading={isLevelPending}
                    disabled={!hasChanges || overCap}
                    onClick={() => void applyOps()}
                  >
                    Применить
                  </Button>
                </div>
              </div>
            )}
          </div>
        );
      })()}

      <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
        100% = {Number(liveCtl.vusAt100).toFixed(1)} VU (пейсинг {(Number(liveCtl.pacingMs) / 1000).toFixed(1)} с) ·
        каждая смена уровня открывает новую ступень (разгон ~
        {Math.max(5, Math.min(60, Math.ceil(Number(liveCtl.pacingMs) / 1000)))} с, SLA считается отдельно).
      </div>
    </Card>
  );
});

interface ParsedSeriesAccumulator {
  runId: string;
  processedCount: number;
  firstPointRef: any;
  lastTs: number;
  hasData: boolean;
  lastPoint: any;
  firstDataMs: number;
  lastDataMs: number;
  labels: string[];
  pointTimesMs: number[];
  phases: string[];
  vusActual: (number | null)[];
  vusMax: (number | null)[];
  opOrder: string[];
  opSet: Set<string>;
  pctNByOp: Map<string, number>;
  rateActual: Map<string, (number | null)[]>;
  rateTarget: Map<string, (number | null)[]>;
  pctVal: Map<string, (number | null)[]>;
  pctSla: Map<string, (number | null)[]>;
  iterVal: Map<string, (number | null)[]>;
  errVal: Map<string, (number | null)[]>;
  errMax: Map<string, (number | null)[]>;
  dropRate: Map<string, (number | null)[]>;
}

function createEmptySeriesAccumulator(runId: string): ParsedSeriesAccumulator {
  return {
    runId,
    processedCount: 0,
    firstPointRef: null,
    lastTs: 0,
    hasData: false,
    lastPoint: null,
    firstDataMs: 0,
    lastDataMs: 0,
    labels: [],
    pointTimesMs: [],
    phases: [],
    vusActual: [],
    vusMax: [],
    opOrder: [],
    opSet: new Set<string>(),
    pctNByOp: new Map<string, number>(),
    rateActual: new Map(),
    rateTarget: new Map(),
    pctVal: new Map(),
    pctSla: new Map(),
    iterVal: new Map(),
    errVal: new Map(),
    errMax: new Map(),
    dropRate: new Map(),
  };
}

const EMPTY_STRING_ARR: string[] = [];
const EMPTY_NUM_ARR: number[] = [];
const EMPTY_STEP_SPANS: CategoryStepSpan[] = [];
const EMPTY_SERIES_ARR: GrafanaChartSeries[] = [];

interface ParsedSeriesSnapshot {
  hasData: boolean;
  lastPoint: any;
  firstDataMs: number;
  lastDataMs: number;
  labels: string[];
  pointTimesMs: number[];
  phases: string[];
  pointCount: number;
  rateSeries: GrafanaChartSeries[];
  pctSeries: GrafanaChartSeries[];
  iterSeries: GrafanaChartSeries[];
  errSeries: GrafanaChartSeries[];
  vusSeries: GrafanaChartSeries[];
  dropSeries: GrafanaChartSeries[];
}

const EMPTY_PARSED_SERIES: ParsedSeriesSnapshot = {
  hasData: false,
  lastPoint: null,
  firstDataMs: 0,
  lastDataMs: 0,
  labels: EMPTY_STRING_ARR,
  pointTimesMs: EMPTY_NUM_ARR,
  phases: EMPTY_STRING_ARR,
  pointCount: 0,
  rateSeries: EMPTY_SERIES_ARR,
  pctSeries: EMPTY_SERIES_ARR,
  iterSeries: EMPTY_SERIES_ARR,
  errSeries: EMPTY_SERIES_ARR,
  vusSeries: EMPTY_SERIES_ARR,
  dropSeries: EMPTY_SERIES_ARR,
};

function advanceAndSnapshotSeriesAccumulator(
  currentAcc: ParsedSeriesAccumulator,
  metricsPoints: any[],
  runKey: string
): { acc: ParsedSeriesAccumulator; snapshot: ParsedSeriesSnapshot | null } {
  let acc = currentAcc;
  let wasReset = false;
  if (
    acc.runId !== runKey ||
    metricsPoints.length < acc.processedCount ||
    (acc.processedCount > 0 && metricsPoints.length > 0 && metricsPoints[0] !== acc.firstPointRef)
  ) {
    acc = createEmptySeriesAccumulator(runKey);
    wasReset = true;
  }
  if (!wasReset && acc.processedCount === metricsPoints.length) {
    return { acc, snapshot: null };
  }
  if (acc.processedCount === 0 && metricsPoints.length > 0) {
    acc.firstPointRef = metricsPoints[0];
  }

  for (let i = acc.processedCount; i < metricsPoints.length; i++) {
    const m = metricsPoints[i];
    if (!m) continue;
    if (m.ts && m.ts <= acc.lastTs) continue;
    if (m.ts) acc.lastTs = m.ts;
    acc.lastPoint = m;

    const curLen = acc.labels.length;
    if (Array.isArray(m.rows)) {
      for (const r of m.rows) {
        if (r?.op && !acc.opSet.has(r.op)) {
          acc.opSet.add(r.op);
          acc.opOrder.push(r.op);
          acc.rateActual.set(r.op, new Array<number | null>(curLen).fill(null));
          acc.rateTarget.set(r.op, new Array<number | null>(curLen).fill(null));
          acc.pctVal.set(r.op, new Array<number | null>(curLen).fill(null));
          acc.pctSla.set(r.op, new Array<number | null>(curLen).fill(null));
          acc.iterVal.set(r.op, new Array<number | null>(curLen).fill(null));
          acc.errVal.set(r.op, new Array<number | null>(curLen).fill(null));
          acc.errMax.set(r.op, new Array<number | null>(curLen).fill(null));
          acc.dropRate.set(r.op, new Array<number | null>(curLen).fill(null));
        }
      }
    }

    if (m.phase === 'init') {
      const ptMs = Number(m.ts) || 0;
      if (ptMs > 0) {
        if (acc.firstDataMs === 0) acc.firstDataMs = ptMs;
        acc.lastDataMs = ptMs;
      }
      acc.labels.push(stampMs(m.ts));
      acc.phases.push('init');
      acc.pointTimesMs.push(ptMs);
      acc.vusActual.push(null);
      acc.vusMax.push(null);
      for (const op of acc.opOrder) {
        acc.rateActual.get(op)!.push(null);
        acc.rateTarget.get(op)!.push(null);
        acc.pctVal.get(op)!.push(null);
        acc.pctSla.get(op)!.push(null);
        acc.iterVal.get(op)!.push(null);
        acc.errVal.get(op)!.push(null);
        acc.errMax.get(op)!.push(null);
        acc.dropRate.get(op)!.push(null);
      }
      continue;
    }

    acc.hasData = true;
    const ptMs = Number(m.dataTs || m.ts) || 0;
    if (ptMs > 0) {
      if (acc.firstDataMs === 0) acc.firstDataMs = ptMs;
      acc.lastDataMs = ptMs;
    }
    acc.labels.push(stampMs(m.dataTs || m.ts));
    acc.phases.push(m.phase === 'warmup' ? 'warmup' : '');
    acc.pointTimesMs.push(ptMs);
    acc.vusActual.push(m.vus ?? null);
    acc.vusMax.push(m.vusMax ?? null);

    const byOp = new Map<string, any>();
    if (Array.isArray(m.rows)) {
      for (const r of m.rows) {
        if (r?.op) {
          byOp.set(r.op, r);
          if (r.pctN) acc.pctNByOp.set(r.op, r.pctN);
        }
      }
    }

    for (const op of acc.opOrder) {
      const r = byOp.get(op);
      acc.rateActual.get(op)!.push(r?.actual ?? null);
      acc.rateTarget.get(op)!.push(r?.target ?? null);
      acc.pctVal.get(op)!.push(r?.pct ?? null);
      acc.pctSla.get(op)!.push(r?.sla ?? null);
      acc.iterVal.get(op)!.push(r?.iterPct ?? null);
      acc.errVal.get(op)!.push(r?.err ?? null);
      acc.errMax.get(op)!.push(r?.maxErr ?? null);
      acc.dropRate
        .get(op)!
        .push(
          r?.droppedPerSec != null
            ? r.droppedPerSec
            : r?.dropped != null
              ? r.dropped / Math.max(1, m.windowSec || 1)
              : null
        );
    }
  }
  acc.processedCount = metricsPoints.length;

  if (acc.pointTimesMs.length === 0 && !acc.hasData) {
    return { acc, snapshot: EMPTY_PARSED_SERIES };
  }

  const rateSeries: GrafanaChartSeries[] = [];
  const pctSeries: GrafanaChartSeries[] = [];
  const iterSeries: GrafanaChartSeries[] = [];
  const errSeries: GrafanaChartSeries[] = [];
  const dropSeries: GrafanaChartSeries[] = [];

  acc.opOrder.forEach((op, i) => {
    const col = PALETTE[i % PALETTE.length];
    const pN = acc.pctNByOp.get(op) || 95;
    rateSeries.push({ group: op, label: `${op} факт`, color: col, data: acc.rateActual.get(op)!.slice() });
    rateSeries.push({
      group: op,
      label: `${op} план`,
      color: col,
      dashed: true,
      data: acc.rateTarget.get(op)!.slice(),
    });

    pctSeries.push({ group: op, label: `${op} p${pN}`, color: col, data: acc.pctVal.get(op)!.slice() });
    pctSeries.push({
      group: op,
      label: `${op} SLA`,
      color: col,
      dashed: true,
      data: acc.pctSla.get(op)!.slice(),
    });

    iterSeries.push({ group: op, label: `${op} p${pN}`, color: col, data: acc.iterVal.get(op)!.slice() });

    errSeries.push({ group: op, label: op, color: col, data: acc.errVal.get(op)!.slice() });
    errSeries.push({
      group: op,
      label: `${op} порог`,
      color: col,
      dashed: true,
      data: acc.errMax.get(op)!.slice(),
    });

    dropSeries.push({ group: op, label: op, color: col, data: acc.dropRate.get(op)!.slice() });
  });

  const vusSeries: GrafanaChartSeries[] = [
    {
      group: 'Задействовано',
      label: 'Задействовано',
      color: '#6366f1',
      inLegend: true,
      data: acc.vusActual.slice(),
    },
    {
      group: 'Максимум',
      label: 'Максимум',
      color: '#10b981',
      dashed: true,
      inLegend: true,
      data: acc.vusMax.slice(),
    },
  ];

  const labelsCopy = acc.labels.slice();
  const timesCopy = acc.pointTimesMs.slice();
  const phasesCopy = acc.phases.slice();

  return {
    acc,
    snapshot: {
      hasData: acc.hasData,
      lastPoint: acc.lastPoint,
      firstDataMs: acc.firstDataMs,
      lastDataMs: acc.lastDataMs,
      labels: labelsCopy,
      pointTimesMs: timesCopy,
      phases: phasesCopy,
      pointCount: timesCopy.length,
      rateSeries,
      pctSeries,
      iterSeries,
      errSeries,
      vusSeries,
      dropSeries,
    },
  };
}

const EMPTY_VIEW_METRICS = {
  axisLabels: EMPTY_STRING_ARR,
  fullLabels: EMPTY_STRING_ARR,
  pointTimesMs: EMPTY_NUM_ARR,
  phases: EMPTY_STRING_ARR,
  stepSpans: EMPTY_STEP_SPANS,
  rateSeries: EMPTY_SERIES_ARR,
  pctSeries: EMPTY_SERIES_ARR,
  iterSeries: EMPTY_SERIES_ARR,
  errSeries: EMPTY_SERIES_ARR,
  vusSeries: EMPTY_SERIES_ARR,
  dropSeries: EMPTY_SERIES_ARR,
  firstDataMs: 0,
  lastDataMs: 0,
  visibleFromMs: 0,
  visibleToMs: 0,
  visiblePointsCount: 0,
  totalPointsCount: 0,
  isZoomed: false,
};

type RunTab = 'metrics' | 'system' | 'results' | 'logs' | 'params';

function parseTabHash(hash: string): RunTab {
  const h = hash.replace(/^#/, '').trim().toLowerCase();
  if (h === 'params' || h === 'snapshot') return 'params';
  if (h === 'metrics' || h === 'system' || h === 'results' || h === 'logs') return h;
  return 'metrics';
}

function RunDetailPageInner() {
  const { id } = useParams<{ id: string }>();
  const { canEdit } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const confirm = useConfirm();
  const qc = useQueryClient();

  const [tab, setTab] = useState<RunTab>(() => parseTabHash(location.hash));
  const [requeueMenuOpen, setRequeueMenuOpen] = useState(false);
  const requeueRef = useRef<HTMLDivElement>(null);

  // Metrics state
  const [metricRange, setMetricRange] = useState<'window' | 'all'>(() => {
    try {
      return localStorage.getItem('k6lab.metricRange') === 'all' ? 'all' : 'window';
    } catch {
      return 'window';
    }
  });
  const [selectedOps, setSelectedOps] = useState<Set<string> | null>(null);
  const [chartTimeRange, setChartTimeRange] = useState<ChartTimeRange>({ kind: 'preset', preset: 'all' });
  const [chartZoomHistory, setChartZoomHistory] = useState<ChartTimeRange[]>([]);

  // Results & Report Studio state
  const [repCustomTitle, setRepCustomTitle] = useState('');
  const [repSections, setRepSections] = useState<Record<string, boolean>>({
    summary: true,
    config: true,
    env: true,
    steps: true,
    charts: true,
    generators: true,
  });
  const [repExcludedCharts, setRepExcludedCharts] = useState<string[]>([]);
  const [repTimeAxis, setRepTimeAxis] = useState<'' | 'rel' | 'abs'>('');
  const [repWarmup, setRepWarmup] = useState<'' | 'include' | 'skip'>('');
  const [repSortBy, setRepSortBy] = useState<'' | 'NONE' | 'MAX' | 'MEAN' | 'LAST'>('');
  const [repSortDir, setRepSortDir] = useState<'' | 'DESC' | 'ASC'>('');
  const [repStartOffsetSec, setRepStartOffsetSec] = useState<number>(0);
  const [repEndOffsetSec, setRepEndOffsetSec] = useState<number>(0);
  const [draftStartOffsetSec, setDraftStartOffsetSec] = useState<number>(0);
  const [draftEndOffsetSec, setDraftEndOffsetSec] = useState<number>(0);
  const [reportWindowOpen, setReportWindowOpen] = useState<boolean>(false);
  const [conclusion, setConclusion] = useState('');
  const [comment, setComment] = useState('');
  const [savedReportSnap, setSavedReportSnap] = useState('');
  const [savingReportSettings, setSavingReportSettings] = useState(false);
  const [exportStudioOpen, setExportStudioOpen] = useState(false);
  const [exportStudioFormat, setExportStudioFormat] = useState<ExportFormat>('docx');
  const [exportStudioCustomRange, setExportStudioCustomRange] = useState<{ fromMs: number; toMs: number } | null>(null);
  const [exportingFormat, setExportingFormat] = useState<string | null>(null);
  const [headerExportMenuOpen, setHeaderExportMenuOpen] = useState(false);
  const headerExportRef = useRef<HTMLDivElement>(null);
  const [gensExpanded, setGensExpanded] = useState(false);
  const [logFullscreen, setLogFullscreen] = useState(false);
  const [dashboardImportOpen, setDashboardImportOpen] = useState(false);
  const [resultsSubTab, setResultsSubTab] = useState<'summary' | 'charts' | 'generators'>('summary');
  const [editingConclusion, setEditingConclusion] = useState(false);
  const [expandedStepNos, setExpandedStepNos] = useState<number[] | null>(null);
  const [chartCatFilter, setChartCatFilter] = useState<'all' | 'k6' | 'steps' | 'custom' | 'sla'>('all');
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);
  const [refreshingResults, setRefreshingResults] = useState(false);
  const reportInitRunRef = useRef<string | undefined>(undefined);
  const commentTaRef = useRef<HTMLTextAreaElement>(null);

  // Logs state
  const [logLevel, setLogLevel] = useState<'' | 'ERROR' | 'WARN' | 'INFO' | 'DEBUG'>('');
  const [logGenFilter, setLogGenFilter] = useState<string>('');
  const [logSearch, setLogSearch] = useState('');
  const [logPaused, setLogPaused] = useState(false);
  const [logWrap, setLogWrap] = useState(true);
  const [clearedAtKey, setClearedAtKey] = useState<{ key: string; occ: number; afterId: number } | null>(null);
  const [visibleLogLimit, setVisibleLogLimit] = useState<number>(400);
  const logsAccRef = useRef<{ scopeKey: string; lastId: number; lines: any[] }>({
    scopeKey: `${id ?? ''}:`,
    lastId: 0,
    lines: [],
  });
  const logBoxRef = useRef<HTMLPreElement>(null);

  // Live VU control & Markdown / Copy feedback state
  const [vuInput, setVuInput] = useState<number>(10);
  const [vuRawInput, setVuRawInput] = useState<string>('10');
  const [vuAppliedFeedback, setVuAppliedFeedback] = useState<boolean>(false);
  const [vuInlineError, setVuInlineError] = useState<string | null>(null);
  const vuHydratedRunRef = useRef<string | null>(null);
  const [copyingMd, setCopyingMd] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  const [logsCopied, setLogsCopied] = useState(false);
  const [mdCopied, setMdCopied] = useState(false);
  const [k6CfgCopied, setK6CfgCopied] = useState(false);
  const copyFeedbackTimersRef = useRef<Record<string, number>>({});

  useEffect(() => {
    const timers = copyFeedbackTimersRef.current;
    return () => {
      Object.values(timers).forEach((tid) => window.clearTimeout(tid));
    };
  }, []);

  const flashTransientFlag = useCallback((key: string, setter: (v: boolean) => void, durationMs = 2000) => {
    setter(true);
    if (copyFeedbackTimersRef.current[key] != null) {
      window.clearTimeout(copyFeedbackTimersRef.current[key]);
    }
    copyFeedbackTimersRef.current[key] = window.setTimeout(() => {
      setter(false);
    }, durationMs);
  }, []);
  const metricsAccRef = useRef<{ runId: string; lastTs: number; points: any[] }>({
    runId: id || '',
    lastTs: 0,
    points: [],
  });
  const seriesAccRef = useRef<ParsedSeriesAccumulator>(createEmptySeriesAccumulator(id || ''));
  const [parsedSeries, setParsedSeries] = useState<ParsedSeriesSnapshot>(EMPTY_PARSED_SERIES);
  const liveTempNegEndRef = useRef<boolean>(false);
  const prevRunTerminalRef = useRef<boolean>(false);
  const frozenReportTrackRef = useRef<{ minSec: number; maxSec: number } | null>(null);
  const chartTimeRangeRef = useRef<ChartTimeRange>(chartTimeRange);
  chartTimeRangeRef.current = chartTimeRange;

  useEffect(() => {
    logsAccRef.current = { scopeKey: `${id ?? ''}:${logGenFilter}`, lastId: 0, lines: [] };
    setClearedAtKey(null);
    setVisibleLogLimit(400);
  }, [id, logGenFilter]);

  useEffect(() => {
    setVisibleLogLimit(400);
  }, [logLevel, logSearch]);

  useEffect(() => {
    setLightboxIdx(null);
  }, [chartCatFilter, id]);

  useEffect(() => {
    if (metricsAccRef.current.runId !== (id || '')) {
      metricsAccRef.current = { runId: id || '', lastTs: 0, points: [] };
    }
    seriesAccRef.current = createEmptySeriesAccumulator(id || '');
    frozenReportTrackRef.current = null;
    reportInitRunRef.current = undefined;
    vuHydratedRunRef.current = null;
    setChartTimeRange({ kind: 'preset', preset: 'all' });
    setChartZoomHistory([]);
  }, [id]);

  useEffect(() => {
    setTab(parseTabHash(location.hash));
  }, [location.hash]);

  useEffect(() => {
    const onHashChange = () => {
      setTab(parseTabHash(window.location.hash));
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  useEffect(() => {
    if (!requeueMenuOpen && !headerExportMenuOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (requeueRef.current && !requeueRef.current.contains(e.target as Node)) setRequeueMenuOpen(false);
      if (headerExportRef.current && !headerExportRef.current.contains(e.target as Node)) {
        setHeaderExportMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setRequeueMenuOpen(false);
        setHeaderExportMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDoc);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [requeueMenuOpen, headerExportMenuOpen]);

  const closeLogFullscreen = useCallback(() => setLogFullscreen(false), []);
  useOverlayStack(logFullscreen, closeLogFullscreen);

  const switchTab = useCallback(
    (next: RunTab) => {
      setTab(next);
      const hash = `#${next}`;
      if (location.hash !== hash) {
        navigate({ pathname: location.pathname, search: location.search, hash }, { replace: true });
      }
    },
    [location.hash, location.pathname, location.search, navigate]
  );

  const handleCopyDeepLink = useCallback(async () => {
    const url = `${window.location.origin}${window.location.pathname}${window.location.search}#${tab}`;
    const ok = await copyToClipboard(url);
    if (ok) {
      flashTransientFlag('link', setLinkCopied, 2000);
      toast.success('Ссылка на вкладку запуска скопирована');
    } else {
      toast.error('Не удалось скопировать ссылку');
    }
  }, [tab, flashTransientFlag]);

  const { data: detail, isLoading } = useQuery({
    queryKey: ['run', id],
    queryFn: () => apiFetch(`/api/v1/runs/${id}`),
    refetchInterval: (q) => {
      const st = q.state.data?.run?.status;
      return st && ['QUEUED', 'PREPARING', 'RUNNING', 'STOPPING'].includes(st) ? 3000 : false;
    },
    refetchIntervalInBackground: false,
  });

  const includeResultCharts = resultsSubTab === 'charts' || exportStudioOpen;

  const buildResultsApiUrl = (refresh = false, withCharts = includeResultCharts) => {
    const qs = new URLSearchParams();
    if (refresh) qs.set('refresh', 'true');
    qs.set('includeCharts', String(withCharts));
    if (repTimeAxis) qs.set('time', repTimeAxis);
    if (repWarmup) qs.set('warmup', repWarmup);
    if (repSortBy) qs.set('sort', repSortBy);
    if (repSortDir) qs.set('dir', repSortDir);
    const savedCfg = resData?.reportConfig ?? detail?.run?.reportConfig ?? detail?.reportConfig;
    const savedS = Number(savedCfg?.startOffsetSec || 0);
    const savedE = Number(savedCfg?.endOffsetSec || 0);
    if (repStartOffsetSec !== 0 || repEndOffsetSec !== 0 || savedS !== 0 || savedE !== 0) {
      qs.set('fromOffset', String(repStartOffsetSec));
      qs.set('toOffset', String(repEndOffsetSec));
    }
    const s = qs.toString();
    return `/api/v1/runs/${id}/results${s ? `?${s}` : ''}`;
  };

  const detailHasReportConfig = Boolean(detail?.run?.reportConfig || detail?.reportConfig);
  const resultsEnabled =
    !!id &&
    (tab === 'results' || exportStudioOpen) &&
    (!detailHasReportConfig || reportInitRunRef.current === id);

  // Вкладка «Результаты и отчёт» загружается лениво без таймера (и без рендера PNG на вкладке «Сводка»)
  const {
    data: resData,
    error: resError,
    refetch: refetchResults,
    isFetching: fetchingResults,
  } = useQuery<any>({
    queryKey: [
      'run-results',
      id,
      repTimeAxis,
      repWarmup,
      repSortBy,
      repSortDir,
      repStartOffsetSec,
      repEndOffsetSec,
      includeResultCharts,
    ],
    queryFn: () => {
      if (!includeResultCharts) {
        const cachedWithCharts = qc.getQueryData([
          'run-results',
          id,
          repTimeAxis,
          repWarmup,
          repSortBy,
          repSortDir,
          repStartOffsetSec,
          repEndOffsetSec,
          true,
        ]);
        if (cachedWithCharts) return cachedWithCharts;
      }
      return apiFetch(buildResultsApiUrl(false, includeResultCharts));
    },
    enabled: resultsEnabled,
  });

  const allReportCharts: any[] = useMemo(() => resData?.charts || [], [resData?.charts]);
  const excludedSet = useMemo(() => new Set(repExcludedCharts), [repExcludedCharts]);
  const filteredReportCharts = useMemo(
    () =>
      chartCatFilter === 'all'
        ? allReportCharts
        : allReportCharts.filter((c) => (c.category || 'custom') === chartCatFilter),
    [allReportCharts, chartCatFilter]
  );
  const includedChartsCount = useMemo(
    () => allReportCharts.filter((c) => !excludedSet.has(c.title)).length,
    [allReportCharts, excludedSet]
  );

  const closeLightbox = useCallback(() => setLightboxIdx(null), []);
  const isTopLightboxOverlay = useOverlayStack(
    lightboxIdx != null && filteredReportCharts.length > 0,
    closeLightbox
  );

  useEffect(() => {
    if (lightboxIdx == null) return;
    const list = filteredReportCharts;
    if (list.length <= 1) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !isTopLightboxOverlay()) return;
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        setLightboxIdx((prev) => (prev == null ? null : (prev + 1) % list.length));
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setLightboxIdx((prev) => (prev == null ? null : (prev - 1 + list.length) % list.length));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightboxIdx, filteredReportCharts, isTopLightboxOverlay]);

  const makeReportSnap = (
    conc: string,
    comm: string,
    title: string,
    secs: Record<string, boolean>,
    excl: string[],
    tAxis: string,
    wMode: string,
    sBy: string,
    sDir: string,
    sOff = 0,
    eOff = 0
  ) =>
    JSON.stringify({
      conc: conc.trim(),
      comm: comm.replace(/\r\n/g, '\n').trim(),
      title: title.trim(),
      secs: {
        summary: secs.summary !== false,
        config: secs.config !== false,
        env: secs.env !== false,
        steps: secs.steps !== false,
        charts: secs.charts !== false,
        generators: secs.generators !== false,
      },
      excl: [...excl].sort(),
      tAxis,
      wMode,
      sBy,
      sDir,
      sOff: Math.round(sOff || 0),
      eOff: Math.round(eOff || 0),
    });

  const hydrateReportConfigState = useCallback((cfgRaw: any, concRaw: any, commRaw: any) => {
    const cfg = cfgRaw || {};
    const secs = {
      summary: cfg.sections?.summary !== false,
      config: cfg.sections?.config !== false,
      env: cfg.sections?.env !== false,
      steps: cfg.sections?.steps !== false,
      charts: cfg.sections?.charts !== false,
      generators: cfg.sections?.generators !== false,
    };
    const excl = Array.isArray(cfg.excludedCharts) ? cfg.excludedCharts : [];
    const tAxis = (cfg.timeAxis || '') as '' | 'rel' | 'abs';
    const wMode = (cfg.warmup || '') as '' | 'include' | 'skip';
    const sBy = (cfg.sortBy || '') as '' | 'NONE' | 'MAX' | 'MEAN' | 'LAST';
    const sDir = (cfg.sortDir || '') as '' | 'DESC' | 'ASC';
    const sOff = Math.round(Number(cfg.startOffsetSec) || 0);
    const eOff = Math.round(Number(cfg.endOffsetSec) || 0);
    const conc = concRaw || '';
    const comm = commRaw || '';
    const cTitle = cfg.customTitle || '';

    setConclusion(conc);
    setComment(comm);
    setRepCustomTitle(cTitle);
    setRepSections(secs);
    setRepExcludedCharts(excl);
    setRepTimeAxis(tAxis);
    setRepWarmup(wMode);
    setRepSortBy(sBy);
    setRepSortDir(sDir);
    setRepStartOffsetSec(sOff);
    setRepEndOffsetSec(eOff);
    setDraftStartOffsetSec(sOff);
    setDraftEndOffsetSec(eOff);
    setReportWindowOpen(false);
    setEditingConclusion(false);
    setExpandedStepNos(null);
    setSavedReportSnap(makeReportSnap(conc, comm, cTitle, secs, excl, tAxis, wMode, sBy, sDir, sOff, eOff));
  }, []);

  useEffect(() => {
    if (!detail || !id) return;
    const cfg = detail?.run?.reportConfig ?? detail?.reportConfig;
    if (!cfg) return;
    if (reportInitRunRef.current !== id) {
      reportInitRunRef.current = id;
      hydrateReportConfigState(
        cfg,
        detail.conclusion ?? detail.run?.conclusion ?? '',
        detail.conclusionComment ?? detail.run?.conclusionComment ?? ''
      );
    }
  }, [detail, id, hydrateReportConfigState]);

  useEffect(() => {
    if (!resData || !id) return;
    if (reportInitRunRef.current !== id) {
      reportInitRunRef.current = id;
      hydrateReportConfigState(resData.reportConfig, resData.conclusion, resData.conclusionComment);
    }
  }, [resData, id, hydrateReportConfigState]);

  const detailStatus = detail?.run?.status;
  const isRunLiveStatus =
    Boolean(detail?.run?.live) ||
    Boolean(detailStatus && ['QUEUED', 'PREPARING', 'RUNNING', 'STOPPING'].includes(detailStatus));
  const isRunTerminal = Boolean(resData?.terminal) || (Boolean(detail?.run) && !isRunLiveStatus);

  useEffect(() => {
    if (!prevRunTerminalRef.current && isRunTerminal && liveTempNegEndRef.current) {
      liveTempNegEndRef.current = false;
      setRepEndOffsetSec(0);
      setDraftEndOffsetSec(0);
    }
    prevRunTerminalRef.current = isRunTerminal;
  }, [isRunTerminal]);

  const persistedEndOffsetSec = !isRunTerminal && repEndOffsetSec < 0 ? 0 : repEndOffsetSec;

  const currentReportConfigPayload = useMemo(
    () => ({
      customTitle: repCustomTitle.trim(),
      sections: repSections,
      excludedCharts: repExcludedCharts,
      timeAxis: repTimeAxis,
      warmup: repWarmup,
      sortBy: repSortBy,
      sortDir: repSortDir,
      startOffsetSec: repStartOffsetSec,
      endOffsetSec: persistedEndOffsetSec,
    }),
    [
      repCustomTitle,
      repSections,
      repExcludedCharts,
      repTimeAxis,
      repWarmup,
      repSortBy,
      repSortDir,
      repStartOffsetSec,
      persistedEndOffsetSec,
    ]
  );

  const currentReportSnap = useMemo(
    () =>
      makeReportSnap(
        conclusion,
        comment,
        repCustomTitle,
        repSections,
        repExcludedCharts,
        repTimeAxis,
        repWarmup,
        repSortBy,
        repSortDir,
        repStartOffsetSec,
        persistedEndOffsetSec
      ),
    [
      conclusion,
      comment,
      repCustomTitle,
      repSections,
      repExcludedCharts,
      repTimeAxis,
      repWarmup,
      repSortBy,
      repSortDir,
      repStartOffsetSec,
      persistedEndOffsetSec,
    ]
  );

  const isReportDirty = Boolean(
    (isRunTerminal || Boolean(resData?.livePreview)) && savedReportSnap && currentReportSnap !== savedReportSnap
  );
  useUnsavedChangesGuard(canEdit && isReportDirty);

  // Инкрементальная история и живые точки метрик Prometheus (/api/v1/runs/${id}/metrics/history?afterTs=...)
  const { data: metricsPoints = EMPTY_STEPS } = useQuery<any[]>({
    queryKey: ['run-metrics-history', id],
    structuralSharing: false,
    queryFn: async () => {
      if (!id) return EMPTY_STEPS;
      if (
        metricsAccRef.current.runId !== id ||
        (metricsAccRef.current.lastTs === 0 && metricsAccRef.current.points.length === 0)
      ) {
        const cached = qc.getQueryData<any[]>(['run-metrics-history', id]);
        const cachedPoints = Array.isArray(cached) ? cached : [];
        let cachedMaxTs = 0;
        for (const pt of cachedPoints) {
          const ts = Number(pt?.ts) || 0;
          if (ts > cachedMaxTs) cachedMaxTs = ts;
        }
        metricsAccRef.current = { runId: id, lastTs: cachedMaxTs, points: cachedPoints };
      }
      const afterTs = metricsAccRef.current.lastTs;
      const url = `/api/v1/runs/${id}/metrics/history${afterTs > 0 ? `?afterTs=${afterTs}` : ''}`;
      const raw = await apiFetch<any[]>(url);
      if (!Array.isArray(raw) || raw.length === 0) {
        return metricsAccRef.current.points;
      }
      const arr = raw.map((item: any) => (typeof item === 'string' ? JSON.parse(item) : item));
      if (arr.length === 0) {
        return metricsAccRef.current.points;
      }
      let maxTs = metricsAccRef.current.lastTs;
      const prevLen = metricsAccRef.current.points.length;
      let nextPoints: any[] | null = null;
      for (const item of arr) {
        if (!item) continue;
        const ptTs = Number(item.ts) || 0;
        if (ptTs > maxTs) {
          if (!nextPoints) nextPoints = metricsAccRef.current.points.slice();
          nextPoints.push(item);
          maxTs = ptTs;
        } else if (maxTs === 0) {
          if (!nextPoints) nextPoints = metricsAccRef.current.points.slice();
          nextPoints.push(item);
        }
      }
      if (!nextPoints) {
        return metricsAccRef.current.points;
      }
      // Очищаем тяжёлое поле rowsAll у всех точек кроме последней, чтобы не копить сотни МБ в RAM на 12–24ч прогонах
      const clearFrom = Math.max(0, prevLen - 1);
      const clearEnd = nextPoints.length - 1;
      for (let i = clearFrom; i < clearEnd; i++) {
        const pt = nextPoints[i];
        if (pt && 'rowsAll' in pt) {
          delete pt.rowsAll;
        }
      }
      metricsAccRef.current = { runId: id, lastTs: maxTs, points: nextPoints };
      return nextPoints;
    },
    enabled: !!id && (tab === 'metrics' || tab === 'system' || !!detail?.run?.live),
    refetchInterval: detail?.run?.live ? 5000 : false,
    refetchIntervalInBackground: false,
  });

  useEffect(() => {
    if (!id || metricsPoints.length === 0) return;
    if (metricsAccRef.current.runId !== id || metricsAccRef.current.points.length === 0) {
      let maxTs = 0;
      for (const pt of metricsPoints) {
        const ts = Number(pt?.ts) || 0;
        if (ts > maxTs) maxTs = ts;
      }
      metricsAccRef.current = { runId: id, lastTs: maxTs, points: metricsPoints };
    }
  }, [id, metricsPoints]);

  // Логи запуска: инкрементальный tail через afterId на открытой вкладке «Логи» (с лимитом удержания в памяти)
  const { data: logsData } = useQuery<{ lines: any[] }>({
    queryKey: ['run-logs', id, logGenFilter],
    structuralSharing: false,
    queryFn: async () => {
      if (!id) return { lines: [] };
      const scopeKey = `${id}:${logGenFilter}`;
      if (
        logsAccRef.current.scopeKey !== scopeKey ||
        (logsAccRef.current.lastId === 0 && logsAccRef.current.lines.length === 0)
      ) {
        const cached = qc.getQueryData<{ lines?: any[] }>(['run-logs', id, logGenFilter]);
        const cachedLines = Array.isArray(cached?.lines) ? cached.lines : [];
        let cachedMaxId = 0;
        for (const item of cachedLines) {
          const lid = Number(item?.id) || 0;
          if (lid > cachedMaxId) cachedMaxId = lid;
        }
        logsAccRef.current = { scopeKey, lastId: cachedMaxId, lines: cachedLines };
      }
      const afterId = logsAccRef.current.lastId;
      const qs = new URLSearchParams();
      qs.set('limit', '800');
      if (logGenFilter) qs.set('generatorId', logGenFilter);
      if (afterId > 0) qs.set('afterId', String(afterId));
      const res = await apiFetch<{ lines?: any[] }>(`/api/v1/runs/${id}/logs?${qs.toString()}`);
      const incoming = Array.isArray(res?.lines) ? res.lines : [];
      if (incoming.length === 0) {
        return { lines: logsAccRef.current.lines };
      }
      let maxId = afterId;
      let merged: any[];
      if (afterId > 0) {
        const appended: any[] = [];
        for (const item of incoming) {
          if (!item) continue;
          const lid = Number(item.id) || 0;
          if (lid > maxId) {
            appended.push(item);
            maxId = lid;
          } else if (lid === 0) {
            appended.push(item);
          }
        }
        if (appended.length === 0) {
          return { lines: logsAccRef.current.lines };
        }
        merged = logsAccRef.current.lines.concat(appended);
      } else {
        merged = incoming.slice();
        for (const item of merged) {
          const lid = Number(item?.id) || 0;
          if (lid > maxId) maxId = lid;
        }
      }
      if (merged.length > 5000) {
        merged = merged.slice(merged.length - 5000);
      }
      logsAccRef.current = { scopeKey, lastId: maxId, lines: merged };
      return { lines: merged };
    },
    enabled: Boolean(id) && tab === 'logs',
    refetchInterval: detail?.run?.live && !logPaused && tab === 'logs' ? 3000 : false,
    refetchIntervalInBackground: false,
  });

  const rawLinesForScroll = logsData?.lines;
  const lastLogScrollKey =
    Array.isArray(rawLinesForScroll) && rawLinesForScroll.length > 0
      ? `${rawLinesForScroll.length}:${logLineSignature(rawLinesForScroll[rawLinesForScroll.length - 1])}`
      : '0';

  useEffect(() => {
    if (tab === 'logs' && !logPaused && logBoxRef.current) {
      logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
    }
  }, [lastLogScrollKey, tab, logPaused]);

  const stopMut = useMutation({
    mutationFn: () => apiFetch(`/api/v1/runs/${id}/stop`, { method: 'POST' }),
    onSuccess: () => {
      toast.success('Команда мягкой остановки отправлена');
      qc.invalidateQueries({ queryKey: ['run', id] });
      qc.invalidateQueries({ queryKey: ['runs'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
      qc.invalidateQueries({ queryKey: ['script'] });
      qc.invalidateQueries({ queryKey: ['scripts'] });
      qc.invalidateQueries({ queryKey: ['generators'] });
    },
    onError: (err: any) => toast.error(err.message),
  });

  const abortMut = useMutation({
    mutationFn: () => apiFetch(`/api/v1/runs/${id}/abort`, { method: 'POST' }),
    onSuccess: () => {
      toast.warning('Принудительное прерывание отправлено');
      qc.invalidateQueries({ queryKey: ['run', id] });
      qc.invalidateQueries({ queryKey: ['runs'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
      qc.invalidateQueries({ queryKey: ['script'] });
      qc.invalidateQueries({ queryKey: ['scripts'] });
      qc.invalidateQueries({ queryKey: ['generators'] });
    },
    onError: (err: any) => toast.error(err.message),
  });

  const requeueMut = useMutation({
    mutationFn: (position: 'front' | 'back') =>
      apiFetch(`/api/v1/runs/${id}/requeue`, { method: 'POST', body: { position } }),
    onSuccess: (res: any) => {
      qc.invalidateQueries({ queryKey: ['schedule'] });
      qc.invalidateQueries({ queryKey: ['schedule-timeline'] });
      qc.invalidateQueries({ queryKey: ['runs'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
      qc.invalidateQueries({ queryKey: ['script'] });
      toast.success(res?.message || 'Прогон снова добавлен в очередь', {
        action: { label: 'Расписание', onClick: () => void requestGuardedNavigate('/schedule', navigate) },
      });
    },
    onError: (err: any) => toast.error(err.message),
  });

  const baselineMut = useMutation({
    mutationFn: (nextBaseline: boolean) =>
      apiFetch<{ ok: boolean; baseline: boolean }>(`/api/v1/runs/${id}/baseline`, {
        method: 'POST',
        body: { baseline: nextBaseline },
      }),
    onSuccess: (res) => {
      toast.success(res.baseline ? 'Запуск закреплён как эталон (Baseline)' : 'Метка эталона снята');
      qc.invalidateQueries({ queryKey: ['run', id] });
      qc.invalidateQueries({ queryKey: ['runs'] });
      qc.invalidateQueries({ queryKey: ['script'] });
      qc.invalidateQueries({ queryKey: ['script-trends'] });
    },
    onError: (err: any) => toast.error(err.message),
  });

  const liveCtl: any = detail?.run?.liveControl || null;

  const levelMut = useMutation({
    mutationFn: (payload: number | { levelPct?: number; opRates?: Record<string, number> }) =>
      apiFetch(`/api/v1/runs/${id}/level`, {
        method: 'POST',
        body: typeof payload === 'number' ? { levelPct: payload } : payload,
      }),
    onSuccess: (res: any) => {
      toast.success(
        `Уровень ${res.levelPct}% (${res.vus} VU, план ${Number(res.targetRatePerSec).toFixed(2)} оп/с) — ступень ${res.stepNo}`
      );
      qc.invalidateQueries({ queryKey: ['run', id] });
    },
    onError: (err: any) => toast.error(err.message),
  });

  const controlMut = useMutation({
    mutationFn: (payload: { action: 'pause' | 'resume' | 'scale'; vus?: number }) =>
      apiFetch(`/api/v1/runs/${id}/control`, {
        method: 'POST',
        body: payload,
      }),
    onSuccess: (_res, vars) => {
      if (vars.action === 'pause') toast.info('Нагрузка поставлена на паузу');
      else if (vars.action === 'resume') toast.success('Генерация нагрузки возобновлена');
      else if (vars.action === 'scale') toast.success(`Установлено целевое число VU: ${vars.vus}`);
      qc.invalidateQueries({ queryKey: ['run', id] });
    },
    onError: (err: any) => toast.error(err.message),
  });

  const handleLiveControlAction = useCallback(
    (action: 'pause' | 'resume') => {
      return controlMut.mutateAsync({ action });
    },
    [controlMut.mutateAsync]
  );

  const handleApplyLiveLevel = useCallback(
    (payload: number | { levelPct?: number; opRates?: Record<string, number> }) => {
      return levelMut.mutateAsync(payload);
    },
    [levelMut.mutateAsync]
  );

  const isExternallyControlled = useMemo(() => {
    if (!detail) return false;
    if (detail.run?.isExternallyControlled) return true;
    const candidates = [detail.run?.snapshot, detail.snapshot, detail.k6Config];
    for (const c of candidates) {
      if (!c) continue;
      try {
        const serialized = typeof c === 'string' ? c : JSON.stringify(c);
        if (serialized.includes('externally-controlled')) return true;
      } catch {
        // ignore
      }
    }
    return false;
  }, [detail]);

  const saveConclusionMut = useMutation({
    mutationFn: (silent?: boolean) => {
      return apiFetch(`/api/v1/runs/${id}/conclusion`, {
        method: 'POST',
        body: {
          conclusion,
          comment,
          reportConfig: currentReportConfigPayload,
        },
      }).then((res) => ({ res, silent }));
    },
    onSuccess: ({ silent }) => {
      setSavedReportSnap(currentReportSnap);
      qc.invalidateQueries({ queryKey: ['run', id] });
      qc.invalidateQueries({ queryKey: ['runs'] });
      qc.invalidateQueries({ queryKey: ['script'] });
      qc.invalidateQueries({ queryKey: ['script-trends'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
      if (!silent) {
        setEditingConclusion(false);
        toast.success('Вывод инженера и настройки отчёта сохранены');
      }
    },
    onError: (err: any) => toast.error(err.message),
  });

  const readSavedConcAndComm = (): { conc: string; comm: string } => {
    if (savedReportSnap) {
      try {
        const parsed = JSON.parse(savedReportSnap);
        if (parsed && typeof parsed === 'object') {
          return {
            conc: typeof parsed.conc === 'string' ? parsed.conc : conclusion,
            comm: typeof parsed.comm === 'string' ? parsed.comm : comment,
          };
        }
      } catch {
        // ignore parse errors
      }
    }
    return { conc: conclusion, comm: comment };
  };

  const saveReportConfigQuick = async (
    nextSecs: Record<string, boolean>,
    nextExcl: string[],
    nextStartOff = repStartOffsetSec,
    nextEndOff = repEndOffsetSec,
    nextCustomTitle = repCustomTitle
  ) => {
    const safeEndOff = !resData?.terminal && !isRunTerminal && nextEndOff < 0 ? 0 : nextEndOff;
    try {
      await apiFetch(`/api/v1/runs/${id}/report-config`, {
        method: 'POST',
        body: {
          customTitle: nextCustomTitle.trim(),
          sections: nextSecs,
          excludedCharts: nextExcl,
          timeAxis: repTimeAxis,
          warmup: repWarmup,
          sortBy: repSortBy,
          sortDir: repSortDir,
          startOffsetSec: nextStartOff,
          endOffsetSec: safeEndOff,
        },
      });
      const { conc: savedConc, comm: savedComm } = readSavedConcAndComm();
      setSavedReportSnap(
        makeReportSnap(
          savedConc,
          savedComm,
          nextCustomTitle,
          nextSecs,
          nextExcl,
          repTimeAxis,
          repWarmup,
          repSortBy,
          repSortDir,
          nextStartOff,
          safeEndOff
        )
      );
      qc.invalidateQueries({ queryKey: ['run', id] });
    } catch (err: any) {
      toast.error(err.message);
    }
  };

  const clampReportWindowOffsets = (rawStartOff: number, rawEndOff: number): [number, number] => {
    const r = detail?.run;
    const baseStartIso = resData?.reportWindow?.baseStart || r?.plannedStartAt || r?.startedAt;
    const baseEndIso = resData?.reportWindow?.baseEnd || r?.finishedAt;
    const baseStartMs = baseStartIso ? new Date(baseStartIso).getTime() : 0;
    const baseEndMs = baseEndIso ? new Date(baseEndIso).getTime() : Date.now();
    const baseSpanSec = baseStartMs > 0 ? Math.max(15, Math.round((baseEndMs - baseStartMs) / 1000)) : 3600;

    const clamp = (v: number) => Math.max(-604800, Math.min(604800, Math.round(v || 0)));
    let sOff = clamp(rawStartOff);
    let eOff = clamp(rawEndOff);
    if (baseSpanSec + eOff - sOff < 15) {
      eOff = clamp(sOff - baseSpanSec + 15);
      if (baseSpanSec + eOff - sOff < 15) {
        sOff = clamp(baseSpanSec + eOff - 15);
      }
    }
    return [sOff, eOff];
  };

  const updateDraftWindowOffsets = (rawStartOff: number, rawEndOff: number) => {
    const [sOff, eOff] = clampReportWindowOffsets(rawStartOff, rawEndOff);
    setDraftStartOffsetSec(sOff);
    setDraftEndOffsetSec(eOff);
  };

  const resetDraftWindowToApplied = () => {
    setDraftStartOffsetSec(repStartOffsetSec);
    setDraftEndOffsetSec(repEndOffsetSec);
  };

  const commitReportWindowOffsets = (rawStartOff: number, rawEndOff: number) => {
    const [sOff, eOff] = clampReportWindowOffsets(rawStartOff, rawEndOff);
    setRepStartOffsetSec(sOff);
    setRepEndOffsetSec(eOff);
    setDraftStartOffsetSec(sOff);
    setDraftEndOffsetSec(eOff);
    if (!resData?.terminal && !isRunTerminal) {
      liveTempNegEndRef.current = eOff < 0;
      if (eOff < 0) {
        toast.info('Окно применено для живого предпросмотра (постоянное сохранение доступно после завершения теста)');
      }
      return;
    }
    liveTempNegEndRef.current = false;
    if (resData?.terminal && canEdit) {
      void saveReportConfigQuick(repSections, repExcludedCharts, sOff, eOff);
    }
  };

  const applyDraftReportWindow = () => {
    commitReportWindowOffsets(draftStartOffsetSec, draftEndOffsetSec);
  };

  const handleSaveStudioDefaults = async (
    snap: {
      customTitle: string;
      sections: Record<string, boolean>;
      excludedCharts: string[];
      timeAxis: '' | 'rel' | 'abs';
      warmup: '' | 'include' | 'skip';
      sortBy: '' | 'NONE' | 'MAX' | 'MEAN' | 'LAST';
      sortDir: '' | 'DESC' | 'ASC';
      startOffsetSec: number;
      endOffsetSec: number;
    },
    rethrowOnError = false
  ) => {
    const nextTitle = snap.customTitle.trim();
    const nextSections = {
      summary: snap.sections.summary !== false,
      config: snap.sections.config !== false,
      env: snap.sections.env !== false,
      steps: snap.sections.steps !== false,
      charts: snap.sections.charts !== false,
      generators: snap.sections.generators !== false,
    };
    const [sOff, eOff] = clampReportWindowOffsets(snap.startOffsetSec, snap.endOffsetSec);
    const safeEndOff = !resData?.terminal && !isRunTerminal && eOff < 0 ? 0 : eOff;
    setSavingReportSettings(true);
    try {
      await apiFetch(`/api/v1/runs/${id}/report-config`, {
        method: 'POST',
        body: {
          customTitle: nextTitle,
          sections: nextSections,
          excludedCharts: snap.excludedCharts,
          timeAxis: snap.timeAxis,
          warmup: snap.warmup,
          sortBy: snap.sortBy,
          sortDir: snap.sortDir,
          startOffsetSec: sOff,
          endOffsetSec: safeEndOff,
        },
      });
      setRepCustomTitle(nextTitle);
      setRepSections(nextSections);
      setRepExcludedCharts([...snap.excludedCharts]);
      setRepTimeAxis(snap.timeAxis);
      setRepWarmup(snap.warmup);
      setRepSortBy(snap.sortBy);
      setRepSortDir(snap.sortDir);
      setRepStartOffsetSec(sOff);
      setRepEndOffsetSec(eOff);
      setDraftStartOffsetSec(sOff);
      setDraftEndOffsetSec(eOff);
      const { conc: savedConc, comm: savedComm } = readSavedConcAndComm();
      setSavedReportSnap(
        makeReportSnap(
          savedConc,
          savedComm,
          nextTitle,
          nextSections,
          snap.excludedCharts,
          snap.timeAxis,
          snap.warmup,
          snap.sortBy,
          snap.sortDir,
          sOff,
          safeEndOff
        )
      );
      qc.invalidateQueries({ queryKey: ['run', id] });
      toast.success('Настройки отчёта сохранены в карточку запуска');
    } catch (err: any) {
      const msg = err?.message || 'Не удалось сохранить настройки отчёта';
      toast.error(msg);
      if (rethrowOnError) throw new Error(msg);
    } finally {
      setSavingReportSettings(false);
    }
  };

  const handleToggleChartIncluded = (chartTitle: string) => {
    const set = new Set(repExcludedCharts);
    if (set.has(chartTitle)) set.delete(chartTitle);
    else set.add(chartTitle);
    const next = Array.from(set);
    setRepExcludedCharts(next);
    if (canEdit && (resData?.terminal || resData?.livePreview)) {
      saveReportConfigQuick(repSections, next);
    }
  };

  const openExportStudio = (
    fmt: ExportFormat = 'docx',
    customRange: { fromMs: number; toMs: number } | null = null
  ) => {
    setHeaderExportMenuOpen(false);
    setExportStudioFormat(fmt);
    setExportStudioCustomRange(customRange);
    setExportStudioOpen(true);
  };

  const inferFormatLabel = (url: string, explicitLabel?: string): string => {
    if (explicitLabel) return explicitLabel;
    const clean = url.split('?')[0].toLowerCase();
    if (clean.endsWith('.docx')) return 'Word';
    if (clean.endsWith('.pdf')) return 'PDF';
    if (clean.endsWith('.html')) return 'HTML';
    if (clean.endsWith('.md')) return 'Markdown';
    return 'отчёт';
  };

  const handleExportAction = async (
    url: string,
    mode: 'tab' | 'download' | 'preview',
    formatLabel?: string,
    rethrowOnError = false
  ) => {
    if (canEdit && isReportDirty && (resData?.terminal || resData?.livePreview)) {
      try {
        await saveConclusionMut.mutateAsync(true);
      } catch (err: any) {
        if (rethrowOnError) {
          throw new Error(err?.message || 'Не удалось сохранить вывод инженера перед экспортом.');
        }
        return;
      }
    }
    if (mode === 'preview') {
      openExportStudio('docx', null);
      return;
    }
    if (mode === 'tab') {
      window.open(url, '_blank', 'noopener,noreferrer');
      return;
    }
    const label = inferFormatLabel(url, formatLabel);
    if (exportingFormat) return;
    setExportingFormat(label);
    const toastId = toast.loading(`Формируем ${label}-отчёт…`);
    let pendingErrMsg: string | null = null;
    try {
      const res = await fetch(url, {
        credentials: 'same-origin',
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
      });
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      const cleanPath = url.split('?')[0].toLowerCase();
      const isBinaryDoc = cleanPath.endsWith('.pdf') || cleanPath.endsWith('.docx');

      if (res.status === 401 || (res.redirected && res.url.includes('/login'))) {
        window.dispatchEvent(new CustomEvent('k6:unauthorized'));
        pendingErrMsg = 'Сессия истекла, выполните вход повторно';
        toast.error(pendingErrMsg, { id: toastId });
        return;
      }

      if (isBinaryDoc && ct.includes('text/html')) {
        const text = await res.text().catch(() => '');
        if (res.ok || /\/login\b|name=["']username["']|name=["']password["']/i.test(text)) {
          window.dispatchEvent(new CustomEvent('k6:unauthorized'));
          pendingErrMsg = 'Сессия истекла, выполните вход повторно';
          toast.error(pendingErrMsg, { id: toastId });
          return;
        }
        const plain = text
          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        pendingErrMsg = plain ? plain.slice(0, 280) : `Ошибка формирования отчёта (HTTP ${res.status})`;
        toast.error(pendingErrMsg, { id: toastId });
        return;
      }

      if (!res.ok) {
        let errMsg = `Ошибка формирования отчёта (HTTP ${res.status})`;
        const text = await res.text();
        if (ct.includes('application/json')) {
          try {
            const parsed = JSON.parse(text);
            if (parsed?.error) {
              errMsg = parsed.errorId ? `${parsed.error} (${parsed.errorId})` : parsed.error;
            }
          } catch {
            // fallback below
          }
        } else if (text) {
          const plain = text
            .replace(/<style[\s\S]*?<\/style>/gi, ' ')
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          if (plain) {
            errMsg = plain.slice(0, 280);
          }
        }
        pendingErrMsg = errMsg;
        toast.error(errMsg, { id: toastId });
        return;
      }
      const blob = await res.blob();
      const cd = res.headers.get('content-disposition') || '';
      let filename = url.split('?')[0].split('/').pop() || `run-${id}-report`;
      const utf8Match = cd.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
      const asciiMatch = cd.match(/filename\s*=\s*"?([^";]+)"?/i);
      if (utf8Match?.[1]) {
        try {
          filename = decodeURIComponent(utf8Match[1].trim());
        } catch {
          filename = utf8Match[1].trim();
        }
      } else if (asciiMatch?.[1]) {
        filename = asciiMatch[1].trim();
      }
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
      toast.success(`Отчёт «${filename}» скачан`, { id: toastId });
    } catch (err: any) {
      pendingErrMsg = err?.message || 'Не удалось скачать отчёт';
      toast.error(pendingErrMsg, { id: toastId });
    } finally {
      setExportingFormat(null);
    }
    if (rethrowOnError && pendingErrMsg) {
      throw new Error(pendingErrMsg);
    }
  };

  const handleCopyMarkdownByUrl = async (mdUrl: string, rethrowOnError = false) => {
    if (!id) return;
    if (isReportDirty && (resData?.terminal || resData?.livePreview) && canEdit) {
      try {
        await saveConclusionMut.mutateAsync(true);
      } catch (err: any) {
        if (rethrowOnError) {
          throw new Error(err?.message || 'Не удалось сохранить вывод инженера перед копированием.');
        }
        return;
      }
    }
    setCopyingMd(true);
    let copyErrMsg: string | null = null;
    try {
      const md = await apiFetch<string>(mdUrl, {
        headers: { Accept: 'text/markdown, text/plain, */*' },
      });
      const copiedOk = await copyToClipboard(typeof md === 'string' ? md : JSON.stringify(md));
      if (!copiedOk) {
        throw new Error('Не удалось скопировать Markdown-отчёт в буфер обмена');
      }
      flashTransientFlag('md', setMdCopied, 2000);
      toast.success('Markdown-отчёт скопирован для Jira / Confluence');
    } catch (err: any) {
      copyErrMsg = err?.message || 'Не удалось скопировать Markdown-отчёт';
      toast.error(copyErrMsg);
    } finally {
      setCopyingMd(false);
    }
    if (rethrowOnError && copyErrMsg) {
      throw new Error(copyErrMsg);
    }
  };

  const handleCopyMarkdownReport = async () => {
    if (!id) return;
    await handleCopyMarkdownByUrl(buildReportHref(`/api/v1/runs/${id}/report.md`, 'inline=true'));
  };

  const handleDownloadMarkdownReport = async () => {
    if (!id) return;
    await handleExportAction(buildReportHref(`/api/v1/runs/${id}/report.md`), 'download');
  };

  const handleGenerateDraft = async () => {
    if (!resData?.data) return;
    if (comment.trim()) {
      const ok = await confirm({
        title: 'Заменить текущий комментарий черновиком?',
        message: 'Существующий текст вывода инженера будет заменён автоматически собранной сводкой по результатам прогона.',
        confirmText: 'Сформировать заново',
      });
      if (!ok) return;
    }

    const r = detail?.run;
    const snap = detail?.snapshot;
    const steps: any[] = resData.data.steps || [];
    const ms = resData.maxSummary;
    const failedSteps = steps.filter((s) => s.status !== 'SUCCESS' && s.status !== 'NOT_RUN');
    const passedSteps = steps.filter((s) => s.status === 'SUCCESS');

    // Автоподбор итогового вердикта
    if (r?.degraded || !resData.data.prometheusOk) {
      setConclusion('Результат недостоверен');
    } else if (failedSteps.length === 0 && passedSteps.length > 0) {
      setConclusion('Нагрузка выдерживается');
    } else if (r?.stopReason || (ms && ms.confirmedStepNo == null && failedSteps.length > 0)) {
      setConclusion('Деградация');
    } else if (failedSteps.length > 0) {
      setConclusion('Есть нарушения SLA');
    }

    const lines: string[] = [];
    const profPart = r?.loadProfileName ? `, профиль «${r.loadProfileName}»` : '';
    const genCount = snap?.generators?.length || detail?.generators?.length || 1;
    lines.push(
      `Проведён нагрузочный тест сценария «${snap?.script?.name || r?.scriptName || ''}»` +
        `${snap?.script?.versionNumber != null ? ` v${snap.script.versionNumber}` : ''}${profPart} ` +
        `(генераторов: ${genCount}, ступеней: ${steps.length}).`
    );

    if (ms) {
      lines.push(`Итог поиска максимума: ${ms.headline}.${ms.detail ? ` ${ms.detail}` : ''}`);
    } else if (steps.length === 1) {
      const s0 = steps[0];
      lines.push(
        `Стационарная ступень (${fmtNum(s0.levelPct, 1)}% от модели): план ${fmtNum(s0.totalTargetRate, 1)} оп/с, ` +
          `факт ${fmtNum(s0.totalActualRate, 1)} оп/с, макс. ошибки ${fmtNum(s0.maxErrorPct, 2)}%.`
      );
    }

    if (r?.stopReason) {
      lines.push(`Причина досрочной остановки: ${r.stopReason}.`);
    }

    if (failedSteps.length > 0) {
      const breachLines: string[] = [];
      for (const fs of failedSteps.slice(0, 4)) {
        const rs = (fs.reasons || []).join('; ');
        breachLines.push(`• Ступень ${fs.stepNo} (${fmtNum(fs.levelPct, 1)}%): ${rs || fs.status}`);
      }
      lines.push(`Зафиксированные отклонения:\n${breachLines.join('\n')}`);
    } else if (passedSteps.length > 0) {
      lines.push('Нарушений SLA по времени отклика, доле ошибок и кастомным метрикам Prometheus не зафиксировано.');
    }

    const gens: any[] = resData.data.generators || [];
    const hotGen = gens.filter((g) => (g.cpuMax ?? 0) >= 80);
    const dropGen = gens.reduce((acc, g) => acc + (Number(g.dropped) || 0), 0);
    if (r?.degraded) {
      lines.push('Внимание: в ходе теста фиксировалась потеря связи с генераторами нагрузки.');
    } else if (hotGen.length > 0 || dropGen > 0) {
      lines.push(
        `Утилизация генераторов: ${
          hotGen.length > 0
            ? `высокий CPU на ${hotGen.map((g) => `${g.generator} (${fmtNum(g.cpuMax, 0)}%)`).join(', ')}`
            : 'CPU в норме'
        }${dropGen > 0 ? `, накоплено dropped_iterations: ${fmtNum(dropGen, 0)}` : ''}.`
      );
    } else if (gens.length > 0) {
      const maxCpu = Math.max(...gens.map((g) => Number(g.cpuMax) || 0));
      lines.push(`Генераторы нагрузки отработали штатно (пик CPU до ${fmtNum(maxCpu, 0)}%, потерь связи нет).`);
    }

    if (failedSteps.length > 0) {
      lines.push('Рекомендации:\n• Проанализировать узкие места СУБД / сервисов на ступени деградации.\n• Повторить контрольный прогон после оптимизации.');
    }

    setEditingConclusion(true);
    setComment(lines.join('\n\n'));
    toast.success('Черновик вывода сформирован по метрикам прогона');
  };

  const handleManualRefreshResults = async () => {
    setRefreshingResults(true);
    try {
      const fresh = await apiFetch(buildResultsApiUrl(true, includeResultCharts));
      qc.setQueryData(
        [
          'run-results',
          id,
          repTimeAxis,
          repWarmup,
          repSortBy,
          repSortDir,
          repStartOffsetSec,
          repEndOffsetSec,
          includeResultCharts,
        ],
        fresh
      );
      toast.success('Итоги пересчитаны');
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setRefreshingResults(false);
    }
  };

  const handleToggleOp = useCallback((op: string, multi: boolean) => {
    setSelectedOps((prev) => {
      if (multi) {
        if (!prev) return new Set([op]);
        const next = new Set(prev);
        if (next.has(op)) {
          next.delete(op);
          return next.size > 0 ? next : null;
        }
        next.add(op);
        return next;
      }
      if (prev && prev.size === 1 && prev.has(op)) return null;
      return new Set([op]);
    });
  }, []);

  const handleResetOps = useCallback(() => {
    setSelectedOps(null);
  }, []);

  // Инкрементальное построение временных рядов из истории метрик в useEffect (без мутации ref внутри render / useMemo)
  useEffect(() => {
    const runKey = id || '';
    const { acc, snapshot } = advanceAndSnapshotSeriesAccumulator(seriesAccRef.current, metricsPoints, runKey);
    seriesAccRef.current = acc;
    if (snapshot !== null) {
      setParsedSeries(snapshot);
    }
  }, [metricsPoints, id]);

  // Пересчёт только stepSpans при обновлении detail?.steps (без повторного разбора всех точек метрик)
  const computedStepSpans = useMemo<CategoryStepSpan[]>(() => {
    const rawRunSteps: any[] = detail?.steps || EMPTY_STEPS;
    const { pointTimesMs, phases, lastDataMs } = parsedSeries;
    if (rawRunSteps.length === 0 || pointTimesMs.length === 0) return EMPTY_STEP_SPANS;
    const isLive = Boolean(detail?.run?.live);
    const spans: CategoryStepSpan[] = [];
    for (const st of rawRunSteps) {
      const startMs = new Date(st.rampStartAt || st.holdStartAt || 0).getTime();
      if (!Number.isFinite(startMs) || startMs <= 0) continue;
      let endMs: number;
      if (!st.holdEndAt && isLive) {
        const liveEnd = lastDataMs || Date.now();
        endMs = liveEnd > startMs ? liveEnd : Date.now();
      } else {
        endMs = new Date(st.holdEndAt || 0).getTime();
      }
      if (!Number.isFinite(endMs) || endMs <= startMs) continue;
      let fromIdx = -1;
      let toIdx = -1;
      for (let k = 0; k < pointTimesMs.length; k++) {
        if (phases[k] !== '') continue;
        const tMs = pointTimesMs[k];
        if (tMs >= startMs - 1500 && tMs <= endMs + 1500) {
          if (fromIdx < 0) fromIdx = k;
          toIdx = k;
        }
      }
      if (fromIdx >= 0 && toIdx >= fromIdx) {
        spans.push({
          stepNo: st.stepNo,
          fromIdx,
          toIdx,
          label: `С${st.stepNo}`,
        });
      }
    }
    return spans;
  }, [parsedSeries, detail?.steps, detail?.run?.live]);

  const parsedMetrics = useMemo(
    () => ({
      ...parsedSeries,
      stepSpans: computedStepSpans,
      totalStepsCount: (detail?.steps || EMPTY_STEPS).length,
    }),
    [parsedSeries, computedStepSpans, detail?.steps]
  );

  const isChartsTab = tab === 'metrics' || tab === 'system';

  // Выбранный пользователем зум на живых графиках (сохраняется при переходе между всеми 5 вкладками)
  const activeZoomedRangeMs = useMemo<{ fromMs: number; toMs: number } | null>(() => {
    if (chartTimeRange.kind === 'preset' && chartTimeRange.preset === 'all') return null;
    const firstMs = parsedMetrics.firstDataMs;
    const lastMs = parsedMetrics.lastDataMs;
    if (chartTimeRange.kind === 'custom') {
      const lo = Math.min(chartTimeRange.fromMs, chartTimeRange.toMs);
      const hi = Math.max(chartTimeRange.fromMs, chartTimeRange.toMs);
      return hi > lo ? { fromMs: lo, toMs: hi } : null;
    }
    if (chartTimeRange.kind === 'step') {
      const stItem = (detail?.steps || EMPTY_STEPS).find((s: any) => s?.stepNo === chartTimeRange.stepNo);
      if (stItem) {
        const hs = new Date(stItem.rampStartAt || stItem.holdStartAt || 0).getTime();
        const he =
          !stItem.holdEndAt && detail?.run?.live
            ? Math.max(lastMs || 0, Date.now())
            : new Date(stItem.holdEndAt || 0).getTime();
        if (Number.isFinite(hs) && hs > 0 && Number.isFinite(he) && he > hs) {
          return { fromMs: hs, toMs: he };
        }
      }
      return null;
    }
    if (chartTimeRange.kind === 'preset' && chartTimeRange.preset !== 'all' && lastMs > 0) {
      const durMs = CHART_PRESET_SECONDS[chartTimeRange.preset] * 1000;
      const fromMs = Math.max(firstMs || 0, lastMs - durMs);
      return lastMs > fromMs ? { fromMs, toMs: lastMs } : null;
    }
    return null;
  }, [chartTimeRange, parsedMetrics.firstDataMs, parsedMetrics.lastDataMs, detail?.steps, detail?.run?.live]);

  const viewMetrics = useMemo(() => {
    if (!isChartsTab) {
      return EMPTY_VIEW_METRICS;
    }
    const pts = parsedMetrics.pointTimesMs;
    const n = pts.length;
    if (!parsedMetrics.hasData || n === 0) {
      return {
        ...EMPTY_VIEW_METRICS,
        totalPointsCount: n,
      };
    }

    const firstDataMs = parsedMetrics.firstDataMs;
    const lastDataMs = parsedMetrics.lastDataMs;

    let startIdx = 0;
    let endIdx = n - 1;
    let isZoomed = false;

    if (!(chartTimeRange.kind === 'preset' && chartTimeRange.preset === 'all')) {
      isZoomed = true;
      let targetFromMs = firstDataMs;
      let targetToMs = lastDataMs;

      if (chartTimeRange.kind === 'preset' && chartTimeRange.preset !== 'all') {
        const durMs = CHART_PRESET_SECONDS[chartTimeRange.preset] * 1000;
        targetToMs = lastDataMs;
        targetFromMs = lastDataMs - durMs;
      } else if (chartTimeRange.kind === 'step') {
        const stItem = (detail?.steps || EMPTY_STEPS).find((s: any) => s?.stepNo === chartTimeRange.stepNo);
        if (stItem) {
          const hs = new Date(stItem.rampStartAt || stItem.holdStartAt || 0).getTime();
          const he =
            !stItem.holdEndAt && detail?.run?.live
              ? Math.max(lastDataMs || 0, Date.now())
              : new Date(stItem.holdEndAt || 0).getTime();
          if (Number.isFinite(hs) && hs > 0 && Number.isFinite(he) && he > hs) {
            targetFromMs = hs;
            targetToMs = he;
          }
        }
      } else if (chartTimeRange.kind === 'custom') {
        targetFromMs = Math.min(chartTimeRange.fromMs, chartTimeRange.toMs);
        targetToMs = Math.max(chartTimeRange.fromMs, chartTimeRange.toMs);
      }

      let sIdx = -1;
      let eIdx = -1;
      for (let k = 0; k < n; k++) {
        const t = pts[k];
        if (!t) continue;
        if (t >= targetFromMs - 500 && sIdx < 0) sIdx = k;
        if (t <= targetToMs + 500) eIdx = k;
      }

      if (sIdx < 0 || eIdx < sIdx) {
        const mid = (targetFromMs + targetToMs) / 2;
        let nearest = 0;
        let bestDist = Infinity;
        for (let k = 0; k < n; k++) {
          const d = Math.abs((pts[k] || 0) - mid);
          if (d < bestDist) {
            bestDist = d;
            nearest = k;
          }
        }
        sIdx = Math.max(0, nearest - 1);
        eIdx = Math.min(n - 1, nearest + 1);
      }

      if (eIdx === sIdx && n >= 2) {
        if (eIdx < n - 1) eIdx++;
        else if (sIdx > 0) sIdx--;
      }

      startIdx = sIdx;
      endIdx = eIdx;
    }

    const sliceEnd = endIdx + 1;
    const rawVisibleLen = sliceEnd - startIdx;
    const MAX_WINDOW_POINTS = 1000;
    const TARGET_BUCKETS = 450; // 2 + 2 * 450 = 902 точки (~800–1000)

    let visPointTimesMs: number[];
    let visFullLabels: string[];
    let visPhases: string[];
    let visStepSpans: CategoryStepSpan[];
    let mapSeries: (arr: GrafanaChartSeries[]) => GrafanaChartSeries[];

    if (rawVisibleLen <= MAX_WINDOW_POINTS) {
      visPointTimesMs = pts.slice(startIdx, sliceEnd);
      visFullLabels = parsedMetrics.labels.slice(startIdx, sliceEnd);
      visPhases = parsedMetrics.phases.slice(startIdx, sliceEnd);
      visStepSpans = [];
      for (const sp of parsedMetrics.stepSpans) {
        if (sp.toIdx < startIdx || sp.fromIdx > endIdx) continue;
        visStepSpans.push({
          stepNo: sp.stepNo,
          fromIdx: Math.max(0, sp.fromIdx - startIdx),
          toIdx: Math.min(endIdx - startIdx, sp.toIdx - startIdx),
          label: sp.label,
          clippedStart: sp.fromIdx < startIdx,
        });
      }
      mapSeries = (arr: GrafanaChartSeries[]): GrafanaChartSeries[] =>
        arr.map((s) => ({
          ...s,
          data: s.data.slice(startIdx, sliceEnd),
          stats: calcSeriesStats(s.data, startIdx, sliceEnd),
        }));
    } else {
      // Min-max даунсэмплинг до ~902 точек с сохранением экстремумов min/max внутри каждого бакета
      const innerLen = rawVisibleLen - 2;
      const numBuckets = TARGET_BUCKETS;
      const outLen = 2 + 2 * numBuckets;
      const bucketRanges = new Array<[number, number]>(numBuckets);

      visPointTimesMs = new Array<number>(outLen);
      visFullLabels = new Array<string>(outLen);
      visPhases = new Array<string>(outLen);

      visPointTimesMs[0] = pts[startIdx];
      visFullLabels[0] = parsedMetrics.labels[startIdx];
      visPhases[0] = parsedMetrics.phases[startIdx];

      for (let b = 0; b < numBuckets; b++) {
        const bStart = startIdx + 1 + Math.floor((b * innerLen) / numBuckets);
        const bEnd = startIdx + 1 + Math.floor(((b + 1) * innerLen) / numBuckets);
        bucketRanges[b] = [bStart, bEnd];
        const lastInBucket = Math.max(bStart, bEnd - 1);
        const slot0 = 1 + 2 * b;
        const slot1 = slot0 + 1;
        visPointTimesMs[slot0] = pts[bStart];
        visFullLabels[slot0] = parsedMetrics.labels[bStart];
        visPhases[slot0] = parsedMetrics.phases[bStart];
        visPointTimesMs[slot1] = pts[lastInBucket];
        visFullLabels[slot1] = parsedMetrics.labels[lastInBucket];
        visPhases[slot1] = parsedMetrics.phases[lastInBucket];
      }

      visPointTimesMs[outLen - 1] = pts[endIdx];
      visFullLabels[outLen - 1] = parsedMetrics.labels[endIdx];
      visPhases[outLen - 1] = parsedMetrics.phases[endIdx];

      const mapOrigToOut = (origIdx: number, isEnd: boolean): number => {
        if (origIdx <= startIdx) return 0;
        if (origIdx >= endIdx) return outLen - 1;
        const rel = origIdx - (startIdx + 1);
        const b = Math.max(0, Math.min(numBuckets - 1, Math.floor((rel * numBuckets) / innerLen)));
        return isEnd ? 1 + 2 * b + 1 : 1 + 2 * b;
      };

      visStepSpans = [];
      for (const sp of parsedMetrics.stepSpans) {
        if (sp.toIdx < startIdx || sp.fromIdx > endIdx) continue;
        visStepSpans.push({
          stepNo: sp.stepNo,
          fromIdx: mapOrigToOut(Math.max(startIdx, sp.fromIdx), false),
          toIdx: mapOrigToOut(Math.min(endIdx, sp.toIdx), true),
          label: sp.label,
          clippedStart: sp.fromIdx < startIdx,
        });
      }

      mapSeries = (arr: GrafanaChartSeries[]): GrafanaChartSeries[] =>
        arr.map((s) => {
          const src = s.data;
          const out = new Array<number | null>(outLen);
          out[0] = src[startIdx] ?? null;
          for (let b = 0; b < numBuckets; b++) {
            const [bStart, bEnd] = bucketRanges[b];
            let minVal = 0;
            let minIdx = -1;
            let maxVal = 0;
            let maxIdx = -1;
            for (let k = bStart; k < bEnd; k++) {
              const v = src[k];
              if (v === null || v === undefined || !Number.isFinite(v)) continue;
              if (minIdx < 0 || v < minVal) {
                minVal = v;
                minIdx = k;
              }
              if (maxIdx < 0 || v > maxVal) {
                maxVal = v;
                maxIdx = k;
              }
            }
            const slot0 = 1 + 2 * b;
            if (minIdx < 0) {
              out[slot0] = null;
              out[slot0 + 1] = null;
            } else if (minIdx <= maxIdx) {
              out[slot0] = minVal;
              out[slot0 + 1] = maxVal;
            } else {
              out[slot0] = maxVal;
              out[slot0 + 1] = minVal;
            }
          }
          out[outLen - 1] = src[endIdx] ?? null;
          return {
            ...s,
            data: out,
            stats: calcSeriesStats(src, startIdx, sliceEnd),
          };
        });
    }

    const visFromMs = visPointTimesMs[0] || firstDataMs;
    const visToMs = visPointTimesMs[visPointTimesMs.length - 1] || lastDataMs;

    const sameDay =
      visFromMs > 0 &&
      visToMs > 0 &&
      new Date(visFromMs).toDateString() === new Date(visToMs).toDateString();
    const axisLabels = sameDay
      ? visPointTimesMs.map((t, i) => (t > 0 ? new Date(t).toTimeString().slice(0, 8) : visFullLabels[i] || ''))
      : visFullLabels;

    return {
      axisLabels,
      fullLabels: visFullLabels,
      pointTimesMs: visPointTimesMs,
      phases: visPhases,
      stepSpans: visStepSpans,
      rateSeries: mapSeries(parsedMetrics.rateSeries),
      pctSeries: mapSeries(parsedMetrics.pctSeries),
      iterSeries: mapSeries(parsedMetrics.iterSeries),
      errSeries: mapSeries(parsedMetrics.errSeries),
      vusSeries: mapSeries(parsedMetrics.vusSeries),
      dropSeries: mapSeries(parsedMetrics.dropSeries),
      firstDataMs,
      lastDataMs,
      visibleFromMs: visFromMs,
      visibleToMs: visToMs,
      visiblePointsCount: rawVisibleLen,
      totalPointsCount: n,
      isZoomed,
    };
  }, [isChartsTab, parsedMetrics, chartTimeRange, detail?.steps, detail?.run?.live]);

  const viewMetricsRef = useRef(viewMetrics);
  viewMetricsRef.current = viewMetrics;

  const applyNextChartTimeRange = useCallback((next: ChartTimeRange) => {
    const cur = chartTimeRangeRef.current;
    if (isSameTimeRange(cur, next)) return;
    setChartZoomHistory((prev) => [...prev.slice(-11), cur]);
    chartTimeRangeRef.current = next;
    setChartTimeRange(next);
  }, []);

  const handleSelectChartPreset = useCallback(
    (preset: ChartTimePreset) => {
      applyNextChartTimeRange({ kind: 'preset', preset });
    },
    [applyNextChartTimeRange]
  );

  const handleResetChartRange = useCallback(() => {
    applyNextChartTimeRange({ kind: 'preset', preset: 'all' });
  }, [applyNextChartTimeRange]);

  useEffect(() => {
    if (!isChartsTab || !viewMetrics.isZoomed) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (
        openModalStack.length > 0 ||
        exportStudioOpen ||
        dashboardImportOpen ||
        lightboxIdx != null ||
        logFullscreen ||
        headerExportMenuOpen ||
        requeueMenuOpen
      ) {
        return;
      }
      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl) {
        const tag = activeEl.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || activeEl.isContentEditable) {
          return;
        }
      }
      e.preventDefault();
      handleResetChartRange();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    isChartsTab,
    viewMetrics.isZoomed,
    exportStudioOpen,
    dashboardImportOpen,
    lightboxIdx,
    logFullscreen,
    headerExportMenuOpen,
    requeueMenuOpen,
    handleResetChartRange,
  ]);

  const handleSelectChartStep = useCallback(
    (stepNo: number) => {
      applyNextChartTimeRange({ kind: 'step', stepNo });
    },
    [applyNextChartTimeRange]
  );

  const handleChartBrushZoom = useCallback(
    (fromMs: number, toMs: number) => {
      const lo = Math.min(fromMs, toMs);
      const hi = Math.max(fromMs, toMs);
      if (hi <= lo) return;
      applyNextChartTimeRange({ kind: 'custom', fromMs: lo, toMs: hi });
    },
    [applyNextChartTimeRange]
  );

  const handleChartZoomBack = useCallback(() => {
    setChartZoomHistory((prev) => {
      if (prev.length === 0) {
        const allRange: ChartTimeRange = { kind: 'preset', preset: 'all' };
        chartTimeRangeRef.current = allRange;
        setChartTimeRange(allRange);
        return prev;
      }
      const nextHist = prev.slice(0, -1);
      const restored = prev[prev.length - 1];
      chartTimeRangeRef.current = restored;
      setChartTimeRange(restored);
      return nextHist;
    });
  }, []);

  const handleChartZoomOut2x = useCallback(() => {
    const { firstDataMs, lastDataMs, visibleFromMs, visibleToMs } = viewMetricsRef.current;
    if (!firstDataMs || !lastDataMs || lastDataMs <= firstDataMs) {
      applyNextChartTimeRange({ kind: 'preset', preset: 'all' });
      return;
    }
    const span = Math.max(10_000, visibleToMs - visibleFromMs);
    const mid = (visibleFromMs + visibleToMs) / 2;
    const nextFrom = Math.max(firstDataMs, Math.round(mid - span));
    const nextTo = Math.min(lastDataMs, Math.round(mid + span));
    if (nextFrom <= firstDataMs + 2000 && nextTo >= lastDataMs - 2000) {
      applyNextChartTimeRange({ kind: 'preset', preset: 'all' });
    } else {
      applyNextChartTimeRange({ kind: 'custom', fromMs: nextFrom, toMs: nextTo });
    }
  }, [applyNextChartTimeRange]);

  const handleChartPan = useCallback(
    (dir: -1 | 1) => {
      const { firstDataMs, lastDataMs, visibleFromMs, visibleToMs } = viewMetricsRef.current;
      if (!firstDataMs || !lastDataMs || lastDataMs <= firstDataMs) return;
      const span = Math.max(10_000, visibleToMs - visibleFromMs);
      const delta = Math.round(span * 0.5) * dir;
      let nextFrom = visibleFromMs + delta;
      let nextTo = visibleToMs + delta;
      if (nextFrom < firstDataMs) {
        nextFrom = firstDataMs;
        nextTo = Math.min(lastDataMs, firstDataMs + span);
      }
      if (nextTo > lastDataMs) {
        nextTo = lastDataMs;
        nextFrom = Math.max(firstDataMs, lastDataMs - span);
      }
      if (nextFrom === visibleFromMs && nextTo === visibleToMs) return;
      applyNextChartTimeRange({ kind: 'custom', fromMs: nextFrom, toMs: nextTo });
    },
    [applyNextChartTimeRange]
  );

  useEffect(() => {
    if (!id || !detail?.run?.live || !isExternallyControlled) return;
    if (vuHydratedRunRef.current === id) return;
    const genList: any[] = detail.generators || [];
    let hasGenVus = false;
    let genVusSum = 0;
    for (const g of genList) {
      if (g?.vus != null && Number.isFinite(Number(g.vus))) {
        hasGenVus = true;
        genVusSum += Number(g.vus);
      }
    }
    const fromMetric = parsedMetrics.lastPoint?.vus;
    if (hasGenVus) {
      const nextV = Math.max(0, Math.round(genVusSum));
      setVuInput(nextV);
      setVuRawInput(String(nextV));
      vuHydratedRunRef.current = id;
    } else if (fromMetric != null && Number.isFinite(Number(fromMetric))) {
      const nextV = Math.max(0, Math.round(Number(fromMetric)));
      setVuInput(nextV);
      setVuRawInput(String(nextV));
      vuHydratedRunRef.current = id;
    }
  }, [id, detail?.run?.live, detail?.generators, isExternallyControlled, parsedMetrics.lastPoint?.vus]);

  const rawLogLines: any[] = logsData?.lines || [];
  const allLogLines = useMemo<any[]>(() => {
    if (!clearedAtKey) return rawLogLines;
    if (clearedAtKey.afterId > 0) {
      return rawLogLines.filter((l) => (Number(l?.id) || 0) > clearedAtKey.afterId);
    }
    let seen = 0;
    let lastMatchingIdx = -1;
    for (let i = 0; i < rawLogLines.length; i++) {
      if (logLineSignature(rawLogLines[i]) === clearedAtKey.key) {
        seen++;
        lastMatchingIdx = i;
        if (seen === clearedAtKey.occ) {
          return rawLogLines.slice(i + 1);
        }
      }
    }
    if (lastMatchingIdx >= 0) {
      return rawLogLines.slice(lastMatchingIdx + 1);
    }
    return rawLogLines;
  }, [rawLogLines, clearedAtKey]);
  const logCounts = useMemo(() => {
    const c = { all: allLogLines.length, ERROR: 0, WARN: 0, INFO: 0, DEBUG: 0 };
    for (const l of allLogLines) {
      const lv = normalizeLogLevel(l);
      c[lv]++;
    }
    return c;
  }, [allLogLines]);

  const filteredLogs = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    return allLogLines.filter((l) => {
      if (logLevel && normalizeLogLevel(l) !== logLevel) return false;
      if (q && !String(l.line || '').toLowerCase().includes(q)) return false;
      return true;
    });
  }, [allLogLines, logLevel, logSearch]);

  const hiddenEarlierLogsCount = Math.max(0, filteredLogs.length - visibleLogLimit);
  const visibleLogs = useMemo(
    () => (hiddenEarlierLogsCount > 0 ? filteredLogs.slice(hiddenEarlierLogsCount) : filteredLogs),
    [filteredLogs, hiddenEarlierLogsCount]
  );

  if (isLoading || !detail) return <Spinner label="Загрузка запуска…" />;

  const {
    run,
    snapshot,
    generators = [],
    failurePolicyTitle,
    grafanaUrl,
    envRows = [],
    customChecksConfig = [],
    k6Config,
  } = detail;

  const st = runStatusMeta(run.status, run.thresholdsFailed);
  const isTerminal = !run.live && !['QUEUED', 'PREPARING', 'RUNNING', 'STOPPING'].includes(run.status);

  const runningGensCount = generators.filter((g: any) => g.status === 'RUNNING').length;
  const exitedGensCount = generators.filter((g: any) => g.status === 'EXITED').length;
  const offlineGensCount = generators.filter((g: any) => g.offline).length;
  const hotGensCount = generators.filter((g: any) => g.cpuHot).length;
  const failedGensCount = generators.filter((g: any) => g.status === 'FAILED' || g.status === 'LOST').length;

  const buildReportHref = (base: string, extra?: string) => {
    const qs = new URLSearchParams();
    if (extra) {
      for (const pair of extra.split('&')) {
        const [k, v] = pair.split('=');
        if (k) qs.set(k, v ?? 'true');
      }
    }
    if (repTimeAxis) qs.set('time', repTimeAxis);
    if (repWarmup) qs.set('warmup', repWarmup);
    if (repSortBy) qs.set('sort', repSortBy);
    if (repSortDir) qs.set('dir', repSortDir);
    if (repCustomTitle.trim()) qs.set('title', repCustomTitle.trim());
    const activeSecKeys = ['summary', 'config', 'env', 'steps', 'charts', 'generators'].filter(
      (k) => repSections[k] !== false
    );
    if (activeSecKeys.length < 6) {
      qs.set('sections', activeSecKeys.join(','));
    }
    if (repExcludedCharts.length > 0 && !base.endsWith('.md')) {
      qs.set('overrideExcluded', 'true');
      repExcludedCharts.forEach((ch) => {
        if (ch) qs.append('excludeChart', ch);
      });
    }
    const savedCfg = resData?.reportConfig ?? detail?.run?.reportConfig ?? detail?.reportConfig;
    const savedS = Number(savedCfg?.startOffsetSec || 0);
    const savedE = Number(savedCfg?.endOffsetSec || 0);
    const r = detail?.run;
    const bStartIso = resData?.reportWindow?.baseStart || r?.plannedStartAt || r?.startedAt;
    const bEndIso = resData?.reportWindow?.baseEnd || r?.finishedAt;
    const bStartMs = bStartIso ? new Date(bStartIso).getTime() : 0;
    const bEndMs = bEndIso ? new Date(bEndIso).getTime() : 0;
    if (!isRunTerminal && repEndOffsetSec < 0 && bStartMs > 0 && bEndMs > 0) {
      // На выполняющемся тесте фиксируем выбранное окно точными ISO-границами, чтобы конец окна не смещался вперёд с течением времени
      qs.set('startIso', new Date(bStartMs + repStartOffsetSec * 1000).toISOString());
      qs.set('endIso', new Date(bEndMs + repEndOffsetSec * 1000).toISOString());
    } else if (repStartOffsetSec !== 0 || repEndOffsetSec !== 0 || savedS !== 0 || savedE !== 0) {
      qs.set('fromOffset', String(repStartOffsetSec));
      qs.set('toOffset', String(repEndOffsetSec));
    }
    const s = qs.toString();
    return s ? `${base}?${s}` : base;
  };

  const downloadDataUriPng = (dataUri: string, chartTitle: string) => {
    const safe = (chartTitle || 'chart').replace(/[\\/:*?"<>|\r\n]+/g, '_');
    const a = document.createElement('a');
    a.href = dataUri;
    a.download = `run-${run.id}-${safe}.png`;
    a.click();
  };

  // Текст фазы на вкладке «Метрики»
  const lastM = parsedMetrics.lastPoint;
  const useAllRange = metricRange === 'all' && lastM?.rowsAll;
  const currentTableRows: any[] = lastM ? (useAllRange ? lastM.rowsAll : lastM.rows || []) : [];
  const currentCustomChecks: any[] = Array.isArray(lastM?.customChecks) ? lastM.customChecks : [];

  let metricPhaseText = 'Ожидание данных из Prometheus…';
  if (lastM) {
    if (!isTerminal && lastM.phase === 'init') {
      metricPhaseText = `Инициализация скрипта k6: ${lastM.initSec || 0} с`;
    } else {
      const stampStr = stampMs(lastM.dataTs || lastM.ts);
      const lag =
        isTerminal || lastM.lagSec === undefined ? '' : `. Данные на ${stampStr}, задержка метрик ${lastM.lagSec} с`;
      if (isTerminal) {
        metricPhaseText =
          'Тест завершён, ' +
          (useAllRange
            ? `показатели за весь тест (${fmtSpan(lastM.wholeSec)})`
            : `окно расчёта ${lastM.windowSec || 60} с${metricRange === 'all' ? ' (за весь тест данных пока нет)' : ''}`);
      } else {
        metricPhaseText =
          (lastM.phase === 'warmup'
            ? 'Идёт прогрев: ошибки и время ответа пока не оцениваются'
            : lastM.phase
              ? 'Идёт нагрузка, ' +
                (useAllRange
                  ? `показатели за весь тест (${fmtSpan(lastM.wholeSec)})`
                  : `окно расчёта ${lastM.windowSec || 60} с`)
              : 'Ожидание данных') + lag;
      }
    }
  }

  // Живые сводные показатели для Hero-шапки и бейджей вкладок
  const canExportReport = run.status !== 'QUEUED' && !run.initializing;
  const hasLiveRateRows = currentTableRows.length > 0;
  const liveActualRps = currentTableRows.reduce((acc: number, r: any) => acc + (Number(r.actual) || 0), 0);
  const liveTargetRps = currentTableRows.reduce((acc: number, r: any) => acc + (Number(r.target) || 0), 0);
  const liveOpViolations = currentTableRows.filter((r: any) => r.violation).length;
  const liveCustomViolations = currentCustomChecks.filter((c: any) => (c.stepSla || c.autoStop) && c.violation).length;
  const totalLiveViolations = liveOpViolations + liveCustomViolations;
  const activeClusterVus: number | null = generators.some((g: any) => g?.vus != null && Number.isFinite(Number(g.vus)))
    ? generators.reduce((acc: number, g: any) => acc + (Number(g?.vus) || 0), 0)
    : lastM?.vus != null && Number.isFinite(Number(lastM.vus))
      ? Math.round(Number(lastM.vus))
      : null;

  const studioBaseStartIso = resData?.reportWindow?.baseStart || run.plannedStartAt || run.startedAt;
  const studioBaseEndIso = resData?.reportWindow?.baseEnd || run.finishedAt;
  const studioBaseStartMs = studioBaseStartIso
    ? new Date(studioBaseStartIso).getTime()
    : parsedMetrics.firstDataMs || Date.now() - 600_000;
  const studioBaseEndMs = studioBaseEndIso
    ? new Date(studioBaseEndIso).getTime()
    : parsedMetrics.lastDataMs > studioBaseStartMs
      ? parsedMetrics.lastDataMs
      : Date.now();
  const studioWarmupSec = Math.max(0, Number(resData?.warmupSec ?? snapshot?.warmup?.sec ?? 0));
  const studioSteps: ExportStudioStepInfo[] = (Array.isArray(detail?.steps) ? detail.steps : [])
    .map((s: any) => {
      const rampStartMs = s.rampStartAt ? new Date(s.rampStartAt).getTime() : 0;
      const holdStartMs = s.holdStartAt ? new Date(s.holdStartAt).getTime() : rampStartMs;
      const holdEndMs =
        !s.holdEndAt && run.live ? studioBaseEndMs : s.holdEndAt ? new Date(s.holdEndAt).getTime() : 0;
      if (!holdStartMs || !holdEndMs || holdEndMs <= (rampStartMs || holdStartMs)) return null;
      return {
        stepNo: s.stepNo,
        label: s.label || `Ступень ${s.stepNo}`,
        levelPct: s.levelPct,
        rampStartMs: rampStartMs || holdStartMs,
        holdStartMs,
        holdEndMs,
      };
    })
    .filter(Boolean) as ExportStudioStepInfo[];
  const studioCharts: ExportStudioChartInfo[] = allReportCharts.map((c: any) => ({
    title: String(c.title || ''),
    category: String(c.category || 'custom'),
  }));

  const resStepsList: any[] = resData?.data?.steps || [];
  const resExecutedCount = resStepsList.filter((s) => s.status !== 'NOT_RUN').length;
  const resPassedCount = resStepsList.filter((s) => s.status === 'SUCCESS').length;
  const resFailedCount = resStepsList.filter((s) => s.status !== 'NOT_RUN' && s.status !== 'SUCCESS').length;

  const isSlaBreached = Boolean(run.thresholdsFailed || run.degraded || resFailedCount > 0 || totalLiveViolations > 0);
  const heroLeftAccent =
    run.status === 'FAILED'
      ? 'border-l-3 border-l-rose-500'
      : run.status === 'RUNNING' || (run.live && run.status !== 'STOPPING')
        ? 'border-l-3 border-l-emerald-500'
        : isSlaBreached || run.status === 'STOPPING'
          ? 'border-l-3 border-l-amber-500'
          : 'border-l-3 border-l-slate-400 dark:border-l-slate-500';
  const progressBarTone =
    run.status === 'FAILED'
      ? 'bg-rose-500'
      : run.status === 'RUNNING' || (run.live && run.status !== 'STOPPING')
        ? 'bg-emerald-500'
        : isSlaBreached || run.status === 'STOPPING'
          ? 'bg-amber-500'
          : 'bg-slate-400 dark:bg-slate-500';

  return (
    <div className="space-y-3.5">
      {/* Компактная навигационная строка */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
        <nav className="flex items-center gap-1.5">
          <Link to="/runs" className="hover:text-indigo-600 dark:hover:text-indigo-400">
            Запуски
          </Link>
          <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
          {run.scriptId ? (
            <Link to={`/scripts/${run.scriptId}`} className="hover:text-indigo-600 dark:hover:text-indigo-400 font-medium">
              {snapshot?.script?.name || run.scriptName}
            </Link>
          ) : (
            <span>{snapshot?.script?.name || run.scriptName}</span>
          )}
          <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
          <span className="text-slate-700 dark:text-slate-200 font-semibold tabular-nums">Запуск #{run.id}</span>
        </nav>

        {run.scriptId != null && (
          <Link
            to={`/scripts/${run.scriptId}`}
            className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-indigo-600 dark:text-slate-400 dark:hover:text-indigo-300"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Карточка скрипта
          </Link>
        )}
      </div>

      {/* Единая Hero-карточка управления прогоном, телеметрии и быстрого экспорта отчёта */}
      <Card className={`overflow-visible relative border-slate-200 dark:border-[#232e44] bg-white dark:bg-[#111723] ${heroLeftAccent}`}>
        <div className="p-3.5 sm:p-4 space-y-3">
          {/* Верхний ряд: Идентификация прогона, статус и главные действия (включая Экспорт отчёта на любой вкладке) */}
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1.5 min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <Badge
                  variant={run.status === 'RUNNING' ? 'success' : st.variant}
                  dot
                  pulse={Boolean(run.live)}
                  className="text-xs px-2.5 py-0.5 font-semibold"
                >
                  {st.label}
                </Badge>
                <h1 className="text-lg sm:text-xl font-semibold text-slate-900 dark:text-slate-50 tracking-tight tabular-nums">
                  Запуск #{run.id}
                </h1>
                <button
                  type="button"
                  onClick={() => void handleCopyDeepLink()}
                  title={`Скопировать прямую ссылку на текущую вкладку запуска #${run.id}`}
                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer ${
                    linkCopied
                      ? 'border-emerald-300 dark:border-emerald-500/50 bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                      : 'border-slate-200 dark:border-[#243047] bg-slate-50/90 dark:bg-[#151d2c] text-slate-500 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-300 hover:border-slate-300 dark:hover:border-[#32405f]'
                  }`}
                >
                  {linkCopied ? (
                    <>
                      <Check className="h-3 w-3 shrink-0" />
                      <span>Скопировано</span>
                    </>
                  ) : (
                    <>
                      <Link2 className="h-3 w-3 shrink-0" />
                      <span>Ссылка</span>
                    </>
                  )}
                </button>
                {run.baseline && (
                  <Badge variant="warning" className="font-semibold">
                    ★ Эталон
                  </Badge>
                )}
                {run.degraded && <Badge variant="warning">Были потери связи</Badge>}
                {run.thresholdsFailed && <Badge variant="warning">Пороги k6 не выполнены</Badge>}
                {run.live && (
                  <Badge variant="info">
                    {run.initializing
                      ? 'Инициализация скрипта'
                      : run.currentStep != null
                        ? run.currentPhase
                        : 'Подготовка к старту'}
                  </Badge>
                )}
              </div>

              <div className="text-xs text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-x-2 gap-y-1">
                {run.scriptId != null ? (
                  <Link
                    to={`/scripts/${run.scriptId}`}
                    className="font-semibold text-slate-800 dark:text-slate-200 hover:text-indigo-600 dark:hover:text-indigo-400"
                  >
                    {snapshot?.script?.name || run.scriptName}
                  </Link>
                ) : (
                  <strong className="text-slate-800 dark:text-slate-200">
                    {snapshot?.script?.name || run.scriptName}
                  </strong>
                )}
                {snapshot?.script?.versionNumber != null && (
                  <span className="font-mono text-[11px] bg-slate-100 dark:bg-slate-800 px-1.5 py-0.2 rounded">
                    v{snapshot.script.versionNumber}
                  </span>
                )}
                {snapshot?.script?.commit && (
                  <span className="font-mono text-[11px] text-slate-400">
                    ({String(snapshot.script.commit).slice(0, 8)})
                  </span>
                )}
                {run.loadProfileId != null && (
                  <>
                    <span>·</span>
                    <Badge variant="info">{run.loadProfileName || `Профиль #${run.loadProfileId}`}</Badge>
                  </>
                )}
                {run.scheduleId != null && (
                  <>
                    <span>·</span>
                    <span className="inline-flex items-center gap-1">
                      <Calendar className="h-3 w-3" />
                      по расписанию
                    </span>
                  </>
                )}
                {failurePolicyTitle && (
                  <>
                    <span>·</span>
                    <span className="text-slate-400">отказ ген.: {failurePolicyTitle}</span>
                  </>
                )}
                {Array.isArray(run.k6Flags) &&
                  run.k6Flags.map((fl: string) => (
                    <Badge key={fl} variant="warning">
                      {fl}
                    </Badge>
                  ))}
              </div>
            </div>

            {/* Панель действий: Экспорт отчёта (всегда под рукой), Управление запуском, Эталон, Очередь */}
            <div className="flex flex-wrap items-center gap-2">
              {canExportReport && (
                <div ref={headerExportRef} className="relative inline-flex shadow-2xs rounded-lg">
                  <button
                    type="button"
                    onClick={() => openExportStudio('docx', null)}
                    disabled={Boolean(exportingFormat)}
                    title="Открыть единый Мастер выгрузки отчёта (выбор формата, диапазона времени, ступеней, разделов и предпросмотр)"
                    className="inline-flex items-center gap-1.5 h-8 px-3 rounded-l-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold transition-colors cursor-pointer disabled:opacity-60"
                  >
                    {exportingFormat ? (
                      <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <FileSpreadsheet className="h-3.5 w-3.5" />
                    )}
                    <span>{exportingFormat ? `Экспорт ${exportingFormat}…` : 'Экспорт отчёта'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setHeaderExportMenuOpen((v) => !v)}
                    aria-label="Быстрый выбор формата выгрузки"
                    aria-expanded={headerExportMenuOpen}
                    aria-haspopup="menu"
                    title="Быстрое скачивание отчёта в 1 клик (Word, PDF, HTML, Markdown)"
                    className="inline-flex items-center justify-center h-8 px-2 rounded-r-lg bg-indigo-600 hover:bg-indigo-700 border-l border-indigo-500 text-white text-xs cursor-pointer"
                  >
                    <ChevronDown className="h-3.5 w-3.5" />
                  </button>

                  {headerExportMenuOpen && (
                    <div
                      role="menu"
                      className="absolute right-0 top-full mt-1.5 z-40 w-72 rounded-xl border border-slate-200 dark:border-[#32405f] bg-white dark:bg-[#161d2c] py-1.5 shadow-xl text-xs"
                    >
                      <button
                        type="button"
                        onClick={() => openExportStudio('docx', null)}
                        className="w-full flex items-center gap-2.5 px-3 py-2 text-left font-semibold text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50/80 dark:hover:bg-indigo-500/15 cursor-pointer"
                      >
                        <SlidersHorizontal className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
                        <div>
                          <div>Мастер выгрузки и предпросмотр…</div>
                          <div className="text-[11px] font-normal text-slate-500 dark:text-slate-400">
                            Диапазон, ступени, разделы и графики
                          </div>
                        </div>
                      </button>

                      {activeZoomedRangeMs && (
                        <button
                          type="button"
                          onClick={() => openExportStudio('docx', activeZoomedRangeMs)}
                          className="w-full flex items-center gap-2.5 px-3 py-1.5 text-left font-medium text-indigo-800 dark:text-indigo-200 bg-indigo-50/60 dark:bg-indigo-950/40 hover:bg-indigo-100/80 cursor-pointer"
                        >
                          <Sparkles className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
                          <span className="truncate">
                            Отчёт за участок с графиков ({fmtHumanWindowRange(activeZoomedRangeMs.fromMs, activeZoomedRangeMs.toMs)})
                          </span>
                        </button>
                      )}

                      <div className="my-1 border-t border-slate-100 dark:border-[#28344e]" />
                      <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                        Скачать сразу в 1 клик
                      </div>

                      <button
                        type="button"
                        disabled={Boolean(exportingFormat)}
                        onClick={() => {
                          setHeaderExportMenuOpen(false);
                          void handleExportAction(buildReportHref(`/runs/${run.id}/report.docx`), 'download', 'Word');
                        }}
                        className="w-full flex items-center justify-between px-3 py-1.5 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
                      >
                        <span className="inline-flex items-center gap-2 font-medium">
                          <FileSpreadsheet className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                          Word-документ
                        </span>
                        <span className="font-mono text-[11px] text-slate-400">.docx</span>
                      </button>

                      <button
                        type="button"
                        disabled={Boolean(exportingFormat)}
                        onClick={() => {
                          setHeaderExportMenuOpen(false);
                          void handleExportAction(buildReportHref(`/runs/${run.id}/report.pdf`), 'download', 'PDF');
                        }}
                        className="w-full flex items-center justify-between px-3 py-1.5 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
                      >
                        <span className="inline-flex items-center gap-2 font-medium">
                          <FileText className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400" />
                          PDF для рассылки
                        </span>
                        <span className="font-mono text-[11px] text-slate-400">.pdf</span>
                      </button>

                      <button
                        type="button"
                        disabled={Boolean(exportingFormat)}
                        onClick={() => {
                          setHeaderExportMenuOpen(false);
                          void handleExportAction(
                            buildReportHref(`/runs/${run.id}/report.html`, 'download=true'),
                            'download',
                            'HTML'
                          );
                        }}
                        className="w-full flex items-center justify-between px-3 py-1.5 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
                      >
                        <span className="inline-flex items-center gap-2 font-medium">
                          <FileCode className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                          Автономный HTML
                        </span>
                        <span className="font-mono text-[11px] text-slate-400">.html</span>
                      </button>

                      <button
                        type="button"
                        disabled={copyingMd}
                        onClick={() => {
                          setHeaderExportMenuOpen(false);
                          void handleCopyMarkdownReport();
                        }}
                        className="w-full flex items-center justify-between px-3 py-1.5 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
                      >
                        <span className="inline-flex items-center gap-2 font-medium">
                          <ClipboardCheck className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                          Скопировать для Jira / Confluence
                        </span>
                        <span className="font-mono text-[11px] text-slate-400">MD</span>
                      </button>
                    </div>
                  )}
                </div>
              )}

              {run.baselineRunId != null && Number(run.baselineRunId) !== Number(run.id) && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void requestGuardedNavigate(`/runs/compare?ids=${run.baselineRunId},${run.id}`, navigate)}
                  className="border-amber-300 text-amber-900 hover:bg-amber-50 dark:border-amber-500/45 dark:text-amber-200 dark:hover:bg-amber-500/15"
                >
                  <ArrowLeftRight className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
                  Сравнить (#{run.baselineRunId})
                </Button>
              )}

              {isTerminal && canEdit && (
                <Button
                  variant={run.baseline ? 'warning' : 'outline'}
                  size="sm"
                  loading={baselineMut.isPending}
                  onClick={() => baselineMut.mutate(!run.baseline)}
                  title={
                    run.baseline
                      ? 'Снять отметку эталонного прогона'
                      : 'Закрепить этот прогон как эталон (Baseline) для сравнения'
                  }
                >
                  <Star className={`h-3.5 w-3.5 ${run.baseline ? 'fill-current' : 'text-amber-500'}`} />
                  {run.baseline ? 'Эталон' : 'В эталон'}
                </Button>
              )}

              {canEdit && run.scriptId != null && (
                <div ref={requeueRef} className="relative inline-flex">
                  <button
                    type="button"
                    disabled={requeueMut.isPending}
                    onClick={() => requeueMut.mutate('back')}
                    title="Повторно добавить этот прогон в конец очереди расписания"
                    className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-l-lg border border-slate-300 dark:border-[#344262] bg-white dark:bg-[#1e273b] text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-medium cursor-pointer disabled:opacity-50"
                  >
                    <RotateCw className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                    Повторить
                  </button>
                  <button
                    type="button"
                    disabled={requeueMut.isPending}
                    onClick={() => setRequeueMenuOpen((v) => !v)}
                    aria-label="Позиция в очереди"
                    aria-expanded={requeueMenuOpen}
                    aria-haspopup="menu"
                    className="inline-flex items-center justify-center h-8 px-1.5 rounded-r-lg border border-l-0 border-slate-300 dark:border-[#344262] bg-white dark:bg-[#1e273b] text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs cursor-pointer disabled:opacity-50"
                  >
                    <ChevronDown className="h-3.5 w-3.5" />
                  </button>
                  {requeueMenuOpen && (
                    <div
                      role="menu"
                      className="absolute right-0 top-full mt-1 z-30 w-64 rounded-lg border border-slate-200 dark:border-[#32405f] bg-white dark:bg-[#161d2c] py-1 shadow-lg"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setRequeueMenuOpen(false);
                          requeueMut.mutate('front');
                        }}
                        className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                      >
                        <ChevronsUp className="h-3.5 w-3.5 text-indigo-600" />
                        В начало очереди (после текущего)
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setRequeueMenuOpen(false);
                          requeueMut.mutate('back');
                        }}
                        className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                      >
                        <ChevronsDown className="h-3.5 w-3.5 text-indigo-600" />
                        В конец очереди
                      </button>
                      <div className="my-1 border-t border-slate-100 dark:border-[#232e44]" />
                      <button
                        type="button"
                        onClick={() => {
                          setRequeueMenuOpen(false);
                          void requestGuardedNavigate(`/scripts/${run.scriptId}/run?fromRun=${run.id}`, navigate);
                        }}
                        className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-xs font-medium text-indigo-700 hover:bg-indigo-50/70 dark:text-indigo-300 dark:hover:bg-indigo-500/15 cursor-pointer"
                      >
                        <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />
                        <span>Изменить параметры и запустить…</span>
                      </button>
                    </div>
                  )}
                </div>
              )}

              {canEdit && run.canStop && (
                <>
                  <Button
                    variant="warning"
                    size="sm"
                    disabled={run.status === 'STOPPING'}
                    loading={stopMut.isPending}
                    onClick={async () => {
                      const ok = await confirm({
                        title: 'Остановить выполняющийся запуск?',
                        message: `Отправить команду мягкой остановки прогона #${run.id}? Текущие итерации k6 завершатся штатно.`,
                        confirmText: 'Остановить',
                        variant: 'warning',
                      });
                      if (ok) stopMut.mutate();
                    }}
                    title="Мягкая остановка: текущие итерации дорабатывают"
                  >
                    <Square className="h-3.5 w-3.5 fill-current" />
                    Остановить
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    className="border-rose-300 text-rose-700 hover:bg-rose-50 dark:border-rose-500/40 dark:text-rose-300 dark:hover:bg-rose-500/15"
                    loading={abortMut.isPending}
                    onClick={async () => {
                      const ok = await confirm({
                        title: 'Принудительно прервать запуск?',
                        message:
                          'Принудительное прерывание убьёт k6 на всех генераторах, метрики последних секунд могут потеряться. Продолжить?',
                        confirmText: 'Прервать',
                        variant: 'danger',
                      });
                      if (ok) abortMut.mutate();
                    }}
                    title="Принудительно убить процесс k6 на генераторах"
                  >
                    <OctagonX className="h-3.5 w-3.5" />
                    Прервать
                  </Button>
                </>
              )}
            </div>
          </div>

          {/* Нижняя полоса Hero-карточки: Прогресс + Ключевые живые метрики + Раскрывающийся дровер генераторов */}
          <div className="pt-2.5 border-t border-slate-100 dark:border-[#1e283c] flex flex-wrap items-center justify-between gap-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-3 tabular-nums">
              {(run.live || run.status === 'FINISHED') && !run.initializing && (
                <div className="inline-flex items-center gap-1.5">
                  <Clock className="h-3.5 w-3.5 text-slate-400" />
                  <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                    {fmtClock(run.elapsedSec)}
                  </span>
                  {run.live && run.totalSec > 0 && (
                    <span className="font-mono text-slate-500 dark:text-slate-400">
                      / {fmtClock(run.totalSec)} ({run.progressPct || 0}%)
                    </span>
                  )}
                </div>
              )}

              {(run.status === 'RUNNING' || run.status === 'STOPPING' || run.status === 'FINISHED') && (
                <div className="w-28 sm:w-36 h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all ${progressBarTone}`}
                    style={{ width: `${Math.min(100, Math.max(0, run.progressPct || (run.status === 'FINISHED' ? 100 : 0)))}%` }}
                  />
                </div>
              )}

              {hasLiveRateRows && (
                <span className="inline-flex items-center gap-1.5 rounded-md border border-slate-200/80 dark:border-[#243047] bg-slate-50 dark:bg-[#151d2c] px-2 py-0.5 font-mono tabular-nums text-[11px] text-slate-700 dark:text-slate-200">
                  <Activity className="h-3 w-3 text-indigo-600 dark:text-indigo-400" />
                  <span>
                    <b>{fmtNum(liveActualRps, 1)}</b>
                    {liveTargetRps > 0 ? ` / ${fmtNum(liveTargetRps, 1)}` : ''} оп/с
                  </span>
                </span>
              )}

              {activeClusterVus != null && (
                <span className="inline-flex items-center gap-1 rounded-md border border-slate-200/80 dark:border-[#243047] bg-slate-50 dark:bg-[#151d2c] px-2 py-0.5 font-mono tabular-nums text-[11px] text-slate-700 dark:text-slate-200">
                  <b>{activeClusterVus}</b> VU
                </span>
              )}

              {hasLiveRateRows && (
                <Badge variant={totalLiveViolations > 0 ? 'danger' : 'success'}>
                  {totalLiveViolations > 0 ? `Нарушений SLA: ${totalLiveViolations}` : 'SLA в норме'}
                </Badge>
              )}

              {!run.initializing && run.initSec != null && run.initSec >= 15 && (
                <span className="text-[11px] text-slate-400 tabular-nums" title="Шкала запуска и окна итогов отсчитываются от реального начала нагрузки">
                  иниц. {run.initSec} с
                </span>
              )}
            </div>

            {/* Кнопка раскрытия таблицы генераторов внутри Hero-карточки */}
            <button
              type="button"
              onClick={() => setGensExpanded((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-[#243047] bg-slate-50/80 dark:bg-[#151d2c] hover:bg-slate-100 dark:hover:bg-[#1d273b] px-2.5 py-1 text-xs tabular-nums cursor-pointer transition-colors ml-auto"
            >
              <Cpu className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
              <span className="font-semibold text-slate-800 dark:text-slate-200">Генераторы: {generators.length}</span>
              {runningGensCount > 0 && <Badge variant="info">в работе {runningGensCount}</Badge>}
              {runningGensCount === 0 && exitedGensCount > 0 && <Badge variant="success">ок {exitedGensCount}</Badge>}
              {offlineGensCount > 0 && <Badge variant="warning">нет связи {offlineGensCount}</Badge>}
              {hotGensCount > 0 && <Badge variant="danger">CPU &gt;80%: {hotGensCount}</Badge>}
              {failedGensCount > 0 && <Badge variant="danger">сбои {failedGensCount}</Badge>}
              <ChevronDown className={`h-3.5 w-3.5 text-slate-400 transition-transform ${gensExpanded ? 'rotate-180' : ''}`} />
            </button>
          </div>
        </div>

        {/* Встроенная раскрываемая таблица генераторов */}
        {gensExpanded && (
          <div className="overflow-x-auto border-t border-slate-200 dark:border-[#232e44] bg-slate-50/30 dark:bg-[#0d1320] rounded-b-xl">
            <table className="w-full text-xs">
              <thead className={THEAD_CLS}>
                <tr>
                  <th className={`px-3.5 ${TH_LEFT}`}>Генератор</th>
                  <th className={TH_LEFT}>Состояние</th>
                  <th className={TH_LEFT}>CPU</th>
                  <th className={TH_LEFT}>RAM</th>
                  <th className={TH_RIGHT}>VU</th>
                  <th className={TH_RIGHT}>Итерации</th>
                  <th className={TH_RIGHT}>Пропущено</th>
                  <th className={TH_LEFT}>Доля</th>
                  <th className={`px-3.5 ${TH_LEFT}`}>Код выхода</th>
                </tr>
              </thead>
              <tbody className={TBODY_CLS}>
                {generators.map((g: any) => {
                  const gst = genRunStatusLabel(g.status);
                  return (
                    <tr key={g.id} className={g.offline ? 'bg-amber-50/70 dark:bg-amber-950/30' : 'hover:bg-slate-50/70 dark:hover:bg-[#151d2c]/70'}>
                      <td className="px-3.5 py-2">
                        {g.generatorId != null ? (
                          <Link
                            to={`/generators/${g.generatorId}`}
                            className="font-semibold text-indigo-600 dark:text-indigo-400 hover:underline"
                          >
                            {g.generatorName}
                          </Link>
                        ) : (
                          <span className="font-semibold text-slate-800 dark:text-slate-200">{g.generatorName}</span>
                        )}
                        {g.offline && (
                          <Badge variant="warning" className="ml-1.5">
                            нет связи
                          </Badge>
                        )}
                      </td>
                      <td className="px-3 py-2">
                        <Badge variant={gst.variant}>{gst.label}</Badge>
                        {g.k6Status && <span className="text-slate-500 dark:text-slate-400 ml-1.5">{g.k6Status}</span>}
                      </td>
                      <td className="px-3 py-2 tabular-nums">
                        {g.cpu != null ? (
                          <div className="inline-flex items-center gap-1.5">
                            <span className="inline-block w-12 h-1.5 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
                              <i
                                className={`block h-full ${g.cpuHot ? 'bg-rose-500' : 'bg-indigo-600'}`}
                                style={{ width: `${Math.min(100, Math.round(g.cpu))}%` }}
                              />
                            </span>
                            <strong className={g.cpuHot ? 'text-rose-600 dark:text-rose-400' : 'text-slate-800 dark:text-slate-200'}>
                              {Math.round(g.cpu)}%
                            </strong>
                          </div>
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2 tabular-nums">
                        {g.memPct != null ? (
                          <div className="inline-flex items-center gap-1.5">
                            <span className="inline-block w-12 h-1.5 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
                              <i
                                className="block h-full bg-indigo-500"
                                style={{ width: `${Math.min(100, Math.round(g.memPct))}%` }}
                              />
                            </span>
                            <strong className="text-slate-800 dark:text-slate-200">{Math.round(g.memPct)}%</strong>
                          </div>
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">
                        {g.vus != null ? (g.vusMax != null ? `${g.vus} / ${g.vusMax}` : g.vus) : '—'}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">{g.iterations ?? '—'}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">{g.dropped ?? '—'}</td>
                      <td className="px-3 py-2 whitespace-nowrap text-slate-600 dark:text-slate-300 tabular-nums">
                        <code className="bg-slate-100 dark:bg-[#1a2336] px-1 rounded">{g.segment}</code>{' '}
                        {g.weight != null && <span>вес {g.weight}</span>}
                      </td>
                      <td className="px-3.5 py-2 tabular-nums text-slate-700 dark:text-slate-200">
                        <span>{g.exitCode ?? '—'}</span>
                        {g.exitCode === 99 && (
                          <Badge variant="warning" className="ml-1.5">
                            пороги
                          </Badge>
                        )}
                        {g.droppedLogLines > 0 && (
                          <span className="text-slate-400 ml-1">· лог отброшен: {g.droppedLogLines}</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Ошибки запуска / Причина остановки / Живое управление интенсивностью */}
      {run.error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 dark:border-rose-900/60 dark:bg-rose-950/30 px-4 py-2.5 text-sm text-rose-900 dark:text-rose-200">
          {run.error}
        </div>
      )}

      {run.stopReason && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 dark:border-amber-500/40 dark:bg-amber-950/30 px-4 py-2 text-xs text-amber-950 dark:text-amber-200">
          <strong>Причина остановки:</strong> {run.stopReason}
        </div>
      )}

      {run.live && liveCtl && canEdit && (
        <LiveIntensityControlCard
          runId={id}
          liveCtl={liveCtl}
          activeVus={activeClusterVus}
          isControlPending={controlMut.isPending}
          isLevelPending={levelMut.isPending}
          onControlAction={handleLiveControlAction}
          onApplyLevel={handleApplyLiveLevel}
        />
      )}

      {run.live && isExternallyControlled && !liveCtl && canEdit && (() => {
        const hasGenVusMax = generators.some((g: any) => g?.vusMax != null && Number.isFinite(Number(g.vusMax)));
        const clusterVusMax = hasGenVusMax
          ? generators.reduce((acc: number, g: any) => acc + (Number(g?.vusMax) || 0), 0)
          : (lastM?.vusMax ?? null);
        const vuOverMax = clusterVusMax != null && clusterVusMax > 0 && vuInput > Number(clusterVusMax);

        const applyVuControl = async (payload: { action: 'pause' | 'resume' | 'scale'; vus?: number }) => {
          if (controlMut.isPending) return;
          if (payload.action === 'scale' && vuOverMax) {
            setVuInlineError(
              `Указанное число VU (${vuInput}) превышает выделенный пул генераторов (${clusterVusMax} VU).`
            );
            return;
          }
          setVuInlineError(null);
          try {
            await controlMut.mutateAsync(payload);
            flashTransientFlag('vuApplied', setVuAppliedFeedback, 2200);
          } catch (err: any) {
            setVuInlineError(err?.message || 'Не удалось применить команду управления VU.');
          }
        };

        const submitManualVuScale = () => {
          const targetVus = Math.max(0, Math.round(Number(vuInput) || 0));
          setVuInput(targetVus);
          setVuRawInput(String(targetVus));
          void applyVuControl({ action: 'scale', vus: targetVus });
        };

        return (
          <Card className="p-3.5 border-l-3 border-l-indigo-500 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100">
                  <Gauge className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                  Управление нагрузкой (VU)
                </span>
                <Badge variant="info" dot pulse>
                  externally-controlled
                </Badge>
                {vuAppliedFeedback && (
                  <Badge variant="success" className="font-semibold">
                    <Check className="h-3 w-3" />
                    Применено
                  </Badge>
                )}
                {generators.length > 1 && (
                  <Badge variant="neutral">{generators.length} ген. (суммарно)</Badge>
                )}
                {activeClusterVus != null && (
                  <span className="text-xs font-mono tabular-nums text-slate-600 dark:text-slate-300">
                    сейчас: <b className="text-slate-900 dark:text-slate-100">{activeClusterVus}</b>
                    {clusterVusMax != null ? ` / макс. ${clusterVusMax} VU` : ' VU'}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  size="xs"
                  loading={controlMut.isPending}
                  onClick={() => void applyVuControl({ action: 'pause' })}
                >
                  <Pause className="h-3.5 w-3.5 text-amber-600" />
                  Пауза
                </Button>
                <Button
                  variant="outline"
                  size="xs"
                  loading={controlMut.isPending}
                  onClick={() => void applyVuControl({ action: 'resume' })}
                >
                  <Play className="h-3.5 w-3.5 text-emerald-600 fill-emerald-600" />
                  Продолжить
                </Button>

                <div className="h-3.5 w-px bg-slate-200 dark:bg-[#243047] mx-0.5 hidden sm:block" />

                <div className="inline-flex items-center gap-1">
                  {([-50, -10, 10, 50] as const).map((delta) => (
                    <button
                      key={delta}
                      type="button"
                      disabled={controlMut.isPending}
                      onClick={() => {
                        if (vuInlineError) setVuInlineError(null);
                        setVuInput((prev) => {
                          const rawNext = Math.max(0, (Number(prev) || 0) + delta);
                          const clamped =
                            clusterVusMax != null && clusterVusMax > 0
                              ? Math.min(Number(clusterVusMax), rawNext)
                              : rawNext;
                          setVuRawInput(String(clamped));
                          return clamped;
                        });
                      }}
                      className="rounded-md border border-slate-200 dark:border-[#2d3a54] bg-slate-50 dark:bg-[#151d2c] px-2 py-0.5 text-[11px] font-mono tabular-nums font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1d273b] cursor-pointer disabled:opacity-50"
                    >
                      {delta > 0 ? `+${delta}` : delta}
                    </button>
                  ))}
                </div>

                <div className="flex items-center gap-1.5">
                  <Input
                    type="number"
                    min={0}
                    max={clusterVusMax ?? undefined}
                    value={vuRawInput}
                    onChange={(e) => {
                      if (vuInlineError) setVuInlineError(null);
                      const raw = e.target.value;
                      setVuRawInput(raw);
                      if (raw === '') {
                        setVuInput(0);
                      } else {
                        const parsed = Number(raw);
                        if (Number.isFinite(parsed)) {
                          setVuInput(Math.max(0, Math.round(parsed)));
                        }
                      }
                    }}
                    onBlur={() => {
                      setVuRawInput(String(vuInput));
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !controlMut.isPending) {
                        e.preventDefault();
                        submitManualVuScale();
                      }
                    }}
                    aria-label="Целевое число виртуальных пользователей (VU)"
                    className={`h-7.5 w-22 font-mono tabular-nums text-xs text-right px-2 ${
                      vuOverMax ? 'border-rose-400 focus:border-rose-500' : ''
                    }`}
                  />
                  <Button
                    variant="primary"
                    size="xs"
                    loading={controlMut.isPending}
                    disabled={vuOverMax}
                    onClick={submitManualVuScale}
                  >
                    Применить VU
                  </Button>
                </div>
              </div>
            </div>

            {(vuInlineError || vuOverMax) && (
              <div
                role="alert"
                className="flex items-start justify-between gap-2 rounded-lg border border-rose-300 dark:border-rose-500/45 bg-rose-50/90 dark:bg-rose-950/35 px-3 py-1.5 text-xs text-rose-800 dark:text-rose-200"
              >
                <div className="flex items-start gap-2 min-w-0">
                  <AlertTriangle className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                  <span className="break-words tabular-nums">
                    {vuInlineError ||
                      `Число VU (${vuInput}) превышает максимум пула (${clusterVusMax} VU) — снизьте значение перед применением.`}
                  </span>
                </div>
                {vuInlineError && (
                  <button
                    type="button"
                    onClick={() => setVuInlineError(null)}
                    aria-label="Скрыть ошибку"
                    className="rounded p-0.5 text-rose-500 hover:bg-rose-100 dark:hover:bg-rose-900/50 cursor-pointer shrink-0"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            )}

            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              Профиль использует нативный executor k6 <code className="font-mono text-slate-700 dark:text-slate-300">externally-controlled</code> (общий пул VU). Для раздельных ползунков оп/с по каждому методу включайте «Живое управление по методам» при запуске.
            </div>
          </Card>
        );
      })()}

      {/* 5 вкладок с живыми контекстными индикаторами */}
      <div role="tablist" className="flex flex-wrap items-center gap-1 border-b border-slate-200 dark:border-[#26324c]">
        {(
          [
            {
              id: 'metrics',
              label: 'Метрики',
              icon: TrendingUp,
              badge:
                totalLiveViolations > 0
                  ? { text: String(totalLiveViolations), cls: 'bg-rose-600 text-white' }
                  : currentTableRows.length > 0
                    ? { text: String(currentTableRows.length), cls: 'bg-slate-200/80 dark:bg-slate-800 text-slate-600 dark:text-slate-300' }
                    : null,
            },
            {
              id: 'system',
              label: 'Системные метрики',
              icon: Cpu,
              badge:
                activeClusterVus != null
                  ? { text: `${activeClusterVus} VU`, cls: 'bg-slate-200/80 dark:bg-slate-800 text-slate-600 dark:text-slate-300 font-mono' }
                  : null,
            },
            {
              id: 'results',
              label: 'Результаты и отчёт',
              icon: ClipboardList,
              badge:
                repStartOffsetSec !== 0 || repEndOffsetSec !== 0
                  ? { text: 'окно', cls: 'bg-indigo-100 dark:bg-indigo-500/25 text-indigo-700 dark:text-indigo-300' }
                  : resExecutedCount > 0
                    ? {
                        text: `${resPassedCount}/${resExecutedCount}`,
                        cls:
                          resFailedCount > 0
                            ? 'bg-amber-100 dark:bg-amber-500/25 text-amber-800 dark:text-amber-200 font-mono'
                            : 'bg-emerald-100 dark:bg-emerald-500/25 text-emerald-800 dark:text-emerald-200 font-mono',
                      }
                    : null,
            },
            {
              id: 'logs',
              label: 'Логи',
              icon: Terminal,
              badge:
                logCounts.ERROR > 0
                  ? { text: String(logCounts.ERROR), cls: 'bg-rose-600 text-white' }
                  : logCounts.WARN > 0
                    ? { text: String(logCounts.WARN), cls: 'bg-amber-500 text-white' }
                    : null,
            },
            {
              id: 'params',
              label: 'Параметры запуска',
              icon: Camera,
              badge:
                Array.isArray(snapshot?.operations) && snapshot.operations.length > 0
                  ? { text: String(snapshot.operations.length), cls: 'bg-slate-200/80 dark:bg-slate-800 text-slate-600 dark:text-slate-300 font-mono' }
                  : null,
            },
          ] as const
        ).map((t) => {
          const Icon = t.icon;
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => switchTab(t.id)}
              className={`inline-flex items-center gap-1.5 border-b-2 px-3.5 py-2 text-sm font-medium cursor-pointer transition-colors ${
                active
                  ? 'border-indigo-600 text-indigo-600 dark:border-indigo-400 dark:text-indigo-300'
                  : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              <Icon className="h-4 w-4" />
              <span>{t.label}</span>
              {t.badge && (
                <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-none tabular-nums ${t.badge.cls}`}>
                  {t.badge.text}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* ==================== Вкладка 1: Метрики ==================== */}
      {tab === 'metrics' && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">{metricPhaseText}</span>
            <div className="flex flex-wrap items-center gap-2 ml-auto">
              <SegmentedControl<'window' | 'all'>
                size="xs"
                value={metricRange}
                onChange={(rKey) => {
                  setMetricRange(rKey);
                  try {
                    localStorage.setItem('k6lab.metricRange', rKey);
                  } catch {
                    /* ignore */
                  }
                }}
                options={[
                  { value: 'window', label: 'Последняя минута' },
                  { value: 'all', label: 'Весь тест' },
                ]}
              />
              {grafanaUrl && (
                <a href={grafanaUrl} target="_blank" rel="noreferrer">
                  <Button variant="outline" size="xs">
                    <ExternalLink className="h-3.5 w-3.5" />
                    Открыть в Grafana
                  </Button>
                </a>
              )}
            </div>
          </div>

          {!isTerminal && lastM?.autoStopPending && (
            <div className="rounded-xl border border-amber-300 bg-amber-50 dark:border-amber-500/40 dark:bg-amber-950/30 px-3.5 py-2 text-xs text-amber-950 dark:text-amber-200 flex items-center gap-2 tabular-nums">
              <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0" />
              <span>
                {lastM.autoStopPending.stopAfterStep > lastM.autoStopPending.triggerStep ? (
                  <>
                    <strong>Автостоп сработал на ступени {lastM.autoStopPending.triggerStep}</strong> (
                    {lastM.autoStopPending.reason}) — поиск максимума: проходим контрольную ступень{' '}
                    <strong>{lastM.autoStopPending.stopAfterStep}</strong> и останавливаем тест
                    {lastM.autoStopPending.remainingSec != null
                      ? ` (осталось ≈ ${fmtSpan(lastM.autoStopPending.remainingSec)})`
                      : ''}
                    .
                  </>
                ) : (
                  <>
                    <strong>Автостоп сработал на последней ступени {lastM.autoStopPending.triggerStep}</strong> (
                    {lastM.autoStopPending.reason}) — завершаем ступень до конца
                    {lastM.autoStopPending.remainingSec != null
                      ? ` (осталось ≈ ${fmtSpan(lastM.autoStopPending.remainingSec)})`
                      : ''}
                    .
                  </>
                )}
              </span>
            </div>
          )}

          {/* Таблица текущих показателей */}
          <Card className="overflow-hidden">
            {selectedOps && selectedOps.size > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-1.5 border-b border-indigo-100 dark:border-indigo-900/50 bg-indigo-50/70 dark:bg-indigo-950/30 text-xs">
                <span className="text-indigo-900 dark:text-indigo-200 tabular-nums">
                  Фильтр на графиках: <b>{Array.from(selectedOps).join(', ')}</b> ({selectedOps.size})
                </span>
                <button
                  type="button"
                  onClick={handleResetOps}
                  className="text-indigo-700 dark:text-indigo-300 font-semibold hover:underline cursor-pointer"
                >
                  Показать все операции
                </button>
              </div>
            )}
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className={THEAD_CLS}>
                  <tr>
                    <th className={`px-3.5 ${TH_LEFT}`}>Операция</th>
                    <th className={TH_LEFT}>Интенсивность факт / план, оп/с</th>
                    <th className={TH_LEFT}>Время ответа / SLA</th>
                    <th className={TH_LEFT}>Ошибки / порог</th>
                    <th className={TH_LEFT}>Dropped</th>
                    <th className={`px-3.5 ${TH_LEFT}`}>Нарушения</th>
                  </tr>
                </thead>
                <tbody className={TBODY_CLS}>
                  {currentTableRows.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-3.5 py-3 text-slate-400 dark:text-slate-500">
                        Нет данных
                      </td>
                    </tr>
                  ) : (
                    currentTableRows.map((r: any) => {
                      const secs = useAllRange ? lastM?.wholeSec || 0 : lastM?.windowSec || 0;
                      let dropTxt = '—';
                      if (!useAllRange && r.droppedPerSec != null) {
                        const dps = Number(r.droppedPerSec) || 0;
                        const pctPart = r.target > 0 ? ` (${fmtNum((dps / r.target) * 100, 1)} %)` : '';
                        dropTxt = `${fmtNum(dps, 2)} ит/с${pctPart}`;
                      } else if (r.dropped != null) {
                        dropTxt = fmtNum(r.dropped, 0);
                        if (secs > 0) {
                          dropTxt +=
                            (r.target > 0 ? ` · ${fmtNum((r.dropped / (r.target * secs)) * 100, 1)} %` : '') +
                            ` · ${fmtNum(r.dropped / secs, 2)} ит/с`;
                        }
                      }
                      const reasonsTxt = (r.reasons || []).join(', ');
                      const rateRatio = r.target > 0 ? Math.min(100, Math.round((Number(r.actual || 0) / Number(r.target)) * 100)) : 0;
                      const slaRatio = r.sla > 0 ? Math.round((Number(r.pct || 0) / Number(r.sla)) * 100) : 0;
                      const opIsolated = Boolean(selectedOps?.has(r.op));
                      const opDimmed = Boolean(selectedOps && !selectedOps.has(r.op));
                      return (
                        <tr
                          key={r.op}
                          onClick={(e) => handleToggleOp(r.op, e.ctrlKey || e.metaKey || e.shiftKey)}
                          title="Клик — изолировать операцию на графиках, Ctrl/Shift+клик — выбрать несколько"
                          className={`cursor-pointer transition-opacity ${opDimmed ? 'opacity-55' : ''} ${
                            opIsolated
                              ? 'bg-indigo-50/75 dark:bg-indigo-950/35'
                              : r.violation
                                ? 'bg-rose-50/70 dark:bg-rose-950/25'
                                : 'hover:bg-slate-50/70 dark:hover:bg-[#151d2c]/60'
                          }`}
                        >
                          <td className="px-3.5 py-2 font-mono font-semibold text-slate-900 dark:text-slate-100">{r.op}</td>
                          <td className="px-3 py-2 font-mono tabular-nums text-slate-800 dark:text-slate-200">
                            <div>
                              {fmtNum(r.actual, 1)} / {fmtNum(r.target, 1)}
                            </div>
                            {r.target > 0 && (
                              <div className="mt-0.5 w-24 h-1 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                                <div
                                  className="h-full rounded-full bg-indigo-500"
                                  style={{ width: `${rateRatio}%` }}
                                />
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-2 font-mono tabular-nums text-slate-800 dark:text-slate-200">
                            <div>
                              {fmtNum(r.pct, 0)} / {r.sla} мс (p{r.pctN})
                            </div>
                            {r.sla > 0 && (
                              <div className="mt-0.5 w-24 h-1 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                                <div
                                  className={`h-full rounded-full ${
                                    slaRatio > 100 ? 'bg-rose-500' : slaRatio >= 80 ? 'bg-amber-500' : 'bg-emerald-500'
                                  }`}
                                  style={{ width: `${Math.min(100, Math.max(0, slaRatio))}%` }}
                                />
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-2 font-mono tabular-nums text-slate-800 dark:text-slate-200">
                            {fmtNum(r.err, 2)} / {r.maxErr} %
                          </td>
                          <td className="px-3 py-2 font-mono tabular-nums text-slate-700 dark:text-slate-300">{dropTxt}</td>
                          <td className="px-3.5 py-2">
                            {reasonsTxt ? (
                              <span className="font-semibold text-rose-600 dark:text-rose-400">{reasonsTxt}</span>
                            ) : (
                              <Badge variant="success">ОК</Badge>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </Card>

          {/* Живые кастомные проверки Prometheus */}
          {currentCustomChecks.length > 0 && (
            <Card className="overflow-hidden">
              <CardHeader className="py-2">
                <span className="text-xs font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                  <Gauge className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                  Кастомные метрики Prometheus (SLA и Автостоп)
                </span>
              </CardHeader>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className={THEAD_CLS}>
                    <tr>
                      <th className={`px-3.5 ${TH_LEFT}`}>Метрика</th>
                      <th className={TH_LEFT}>Текущее значение</th>
                      <th className={TH_LEFT}>Порог</th>
                      <th className={TH_LEFT}>Серия / хост</th>
                      <th className={TH_LEFT}>Контроль</th>
                      <th className={`px-3.5 ${TH_LEFT}`}>Статус</th>
                    </tr>
                  </thead>
                  <tbody className={TBODY_CLS}>
                    {currentCustomChecks.map((c: any, idx: number) => {
                      const isObs = !c.stepSla && !c.autoStop;
                      const valTxt =
                        c.value == null || !Number.isFinite(c.value)
                          ? 'нет данных'
                          : `${fmtNum(c.value, 1)}${c.unit ? ` ${c.unit}` : ''}`;
                      const role =
                        c.stepSla && c.autoStop
                          ? 'SLA + Автостоп'
                          : c.stepSla
                            ? 'SLA ступени'
                            : c.autoStop
                              ? 'Автостоп'
                              : 'Только наблюдение';
                      return (
                        <tr
                          key={idx}
                          className={
                            !isObs && c.violation
                              ? 'bg-rose-50/70 dark:bg-rose-950/30'
                              : 'hover:bg-slate-50/70 dark:hover:bg-[#151d2c]/60'
                          }
                        >
                          <td className="px-3.5 py-2 font-semibold text-slate-900 dark:text-slate-100">{c.name}</td>
                          <td className="px-3 py-2 font-mono tabular-nums text-slate-800 dark:text-slate-200">{valTxt}</td>
                          <td className="px-3 py-2 font-mono tabular-nums text-slate-700 dark:text-slate-300">
                            {isObs ? '—' : c.thresholdText || `${c.cmp} ${c.threshold}${c.unit ? ` ${c.unit}` : ''}`}
                          </td>
                          <td className="px-3 py-2 text-slate-500 dark:text-slate-400">{c.worstSeries || '—'}</td>
                          <td className="px-3 py-2 text-slate-700 dark:text-slate-300">{role}</td>
                          <td className="px-3.5 py-2">
                            {c.value == null ? (
                              <Badge variant="default">нет данных</Badge>
                            ) : isObs ? (
                              <Badge variant="neutral">наблюдение</Badge>
                            ) : c.violation ? (
                              <Badge variant="danger">{c.reason || 'нарушение'}</Badge>
                            ) : (
                              <Badge variant="success">в норме</Badge>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </Card>
          )}

          {/* Панель диапазона времени (как в Grafana) + 4 живых графика */}
          {parsedMetrics.hasData && (
            <div className="space-y-3">
              <ChartTimeRangeToolbar
                chartTimeRange={chartTimeRange}
                isZoomed={viewMetrics.isZoomed}
                canZoomBack={chartZoomHistory.length > 0}
                isLive={Boolean(run.live)}
                firstDataMs={viewMetrics.firstDataMs}
                lastDataMs={viewMetrics.lastDataMs}
                visibleFromMs={viewMetrics.visibleFromMs}
                visibleToMs={viewMetrics.visibleToMs}
                visiblePointsCount={viewMetrics.visiblePointsCount}
                totalPointsCount={viewMetrics.totalPointsCount}
                runSteps={detail?.steps || EMPTY_STEPS}
                onSelectPreset={handleSelectChartPreset}
                onSelectStep={handleSelectChartStep}
                onSelectCustomRange={handleChartBrushZoom}
                onZoomBack={handleChartZoomBack}
                onZoomOut2x={handleChartZoomOut2x}
                onPan={handleChartPan}
                onExportRange={(fromMs, toMs) => openExportStudio('docx', { fromMs, toMs })}
              />

              <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
                <GrafanaMetricCard
                  title="Интенсивность: факт (сплошная) и план (пунктир)"
                  unit="оп/с"
                  decimals={1}
                  labels={viewMetrics.axisLabels}
                  fullLabels={viewMetrics.fullLabels}
                  pointTimesMs={viewMetrics.pointTimesMs}
                  phases={viewMetrics.phases}
                  stepSpans={viewMetrics.stepSpans}
                  totalRunStepsCount={parsedMetrics.totalStepsCount}
                  series={viewMetrics.rateSeries}
                  selectedOps={selectedOps}
                  onToggleOp={handleToggleOp}
                  onResetOps={handleResetOps}
                  isZoomed={viewMetrics.isZoomed}
                  onSelectTimeRange={handleChartBrushZoom}
                  onResetTimeRange={handleResetChartRange}
                />
                <GrafanaMetricCard
                  title="Время запросов (HTTP): перцентиль SLA и порог"
                  unit="мс"
                  decimals={0}
                  labels={viewMetrics.axisLabels}
                  fullLabels={viewMetrics.fullLabels}
                  pointTimesMs={viewMetrics.pointTimesMs}
                  phases={viewMetrics.phases}
                  stepSpans={viewMetrics.stepSpans}
                  totalRunStepsCount={parsedMetrics.totalStepsCount}
                  series={viewMetrics.pctSeries}
                  selectedOps={selectedOps}
                  onToggleOp={handleToggleOp}
                  onResetOps={handleResetOps}
                  isZoomed={viewMetrics.isZoomed}
                  onSelectTimeRange={handleChartBrushZoom}
                  onResetTimeRange={handleResetChartRange}
                />
                <GrafanaMetricCard
                  title="Время метода целиком (итерация k6) — перцентиль SLA"
                  unit="мс"
                  decimals={0}
                  labels={viewMetrics.axisLabels}
                  fullLabels={viewMetrics.fullLabels}
                  pointTimesMs={viewMetrics.pointTimesMs}
                  phases={viewMetrics.phases}
                  stepSpans={viewMetrics.stepSpans}
                  totalRunStepsCount={parsedMetrics.totalStepsCount}
                  series={viewMetrics.iterSeries}
                  selectedOps={selectedOps}
                  onToggleOp={handleToggleOp}
                  onResetOps={handleResetOps}
                  isZoomed={viewMetrics.isZoomed}
                  onSelectTimeRange={handleChartBrushZoom}
                  onResetTimeRange={handleResetChartRange}
                />
                <GrafanaMetricCard
                  title="Ошибки: факт (сплошная) и порог SLA (пунктир)"
                  unit="%"
                  decimals={2}
                  labels={viewMetrics.axisLabels}
                  fullLabels={viewMetrics.fullLabels}
                  pointTimesMs={viewMetrics.pointTimesMs}
                  phases={viewMetrics.phases}
                  stepSpans={viewMetrics.stepSpans}
                  totalRunStepsCount={parsedMetrics.totalStepsCount}
                  series={viewMetrics.errSeries}
                  selectedOps={selectedOps}
                  onToggleOp={handleToggleOp}
                  onResetOps={handleResetOps}
                  isZoomed={viewMetrics.isZoomed}
                  onSelectTimeRange={handleChartBrushZoom}
                  onResetTimeRange={handleResetChartRange}
                />
              </div>
            </div>
          )}
        </div>
      )}

      {/* ==================== Вкладка 2: Системные метрики ==================== */}
      {tab === 'system' && (
        <div className="space-y-3">
          {!parsedMetrics.hasData ? (
            <Card className="p-8 text-center text-xs text-slate-400">Ожидание данных из Prometheus…</Card>
          ) : (
            <div className="space-y-3">
              <ChartTimeRangeToolbar
                chartTimeRange={chartTimeRange}
                isZoomed={viewMetrics.isZoomed}
                canZoomBack={chartZoomHistory.length > 0}
                isLive={Boolean(run.live)}
                firstDataMs={viewMetrics.firstDataMs}
                lastDataMs={viewMetrics.lastDataMs}
                visibleFromMs={viewMetrics.visibleFromMs}
                visibleToMs={viewMetrics.visibleToMs}
                visiblePointsCount={viewMetrics.visiblePointsCount}
                totalPointsCount={viewMetrics.totalPointsCount}
                runSteps={detail?.steps || EMPTY_STEPS}
                onSelectPreset={handleSelectChartPreset}
                onSelectStep={handleSelectChartStep}
                onSelectCustomRange={handleChartBrushZoom}
                onZoomBack={handleChartZoomBack}
                onZoomOut2x={handleChartZoomOut2x}
                onPan={handleChartPan}
                onExportRange={(fromMs, toMs) => openExportStudio('docx', { fromMs, toMs })}
              />

              <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
                <GrafanaMetricCard
                  title="Виртуальные пользователи (VU): активные и максимум"
                  unit="VU"
                  decimals={0}
                  labels={viewMetrics.axisLabels}
                  fullLabels={viewMetrics.fullLabels}
                  pointTimesMs={viewMetrics.pointTimesMs}
                  phases={viewMetrics.phases}
                  stepSpans={viewMetrics.stepSpans}
                  totalRunStepsCount={parsedMetrics.totalStepsCount}
                  series={viewMetrics.vusSeries}
                  selectable={false}
                  selectedOps={null}
                  isZoomed={viewMetrics.isZoomed}
                  onSelectTimeRange={handleChartBrushZoom}
                  onResetTimeRange={handleResetChartRange}
                />
                <GrafanaMetricCard
                  title="Пропущенные итерации (Dropped iterations)"
                  unit="ит/с"
                  decimals={2}
                  labels={viewMetrics.axisLabels}
                  fullLabels={viewMetrics.fullLabels}
                  pointTimesMs={viewMetrics.pointTimesMs}
                  phases={viewMetrics.phases}
                  stepSpans={viewMetrics.stepSpans}
                  totalRunStepsCount={parsedMetrics.totalStepsCount}
                  series={viewMetrics.dropSeries}
                  selectedOps={selectedOps}
                  onToggleOp={handleToggleOp}
                  onResetOps={handleResetOps}
                  isZoomed={viewMetrics.isZoomed}
                  onSelectTimeRange={handleChartBrushZoom}
                  onResetTimeRange={handleResetChartRange}
                />
              </div>
            </div>
          )}
        </div>
      )}

      {/* ==================== Вкладка 3: Результаты и отчёт (разгруженный вид с подвкладками и аккордеонами) ==================== */}
      {tab === 'results' && (
        <div className="space-y-4">
          {!resData && resError ? (
            <Card className="p-5 border-rose-200 bg-rose-50/70 dark:border-rose-900/60 dark:bg-rose-950/20">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1 text-xs">
                  <div className="flex items-center gap-1.5 font-semibold text-rose-800 dark:text-rose-300">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <span>Не удалось загрузить результаты и отчёт</span>
                  </div>
                  <div className="text-rose-700 dark:text-rose-400 break-words">
                    {(resError as Error)?.message || 'Внутренняя ошибка сервера при расчёте результатов'}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    variant="outline"
                    size="xs"
                    loading={fetchingResults}
                    onClick={() => void refetchResults()}
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    Повторить
                  </Button>
                  {isTerminal && (
                    <Button
                      variant="primary"
                      size="xs"
                      loading={refreshingResults}
                      onClick={handleManualRefreshResults}
                    >
                      Пересчитать итоги
                    </Button>
                  )}
                </div>
              </div>
            </Card>
          ) : !resData ? (
            <Spinner label="Загрузка результатов…" />
          ) : (
            (() => {
              const resultSteps: any[] = resData.data?.steps || [];
              const resultGens: any[] = resData.data?.generators || [];
              const executedSteps = resultSteps.filter((s) => s.status !== 'NOT_RUN');
              const passedSteps = executedSteps.filter((s) => s.status === 'SUCCESS');
              const failedSteps = executedSteps.filter((s) => s.status !== 'SUCCESS');

              const defaultOpenNos: number[] =
                resultSteps.length <= 1
                  ? resultSteps.map((s) => s.stepNo)
                  : failedSteps.length > 0
                    ? [failedSteps[0].stepNo]
                    : resData.maxSummary?.confirmedStepNo != null
                      ? [resData.maxSummary.confirmedStepNo]
                      : resultSteps.length > 0
                        ? [resultSteps[0].stepNo]
                        : [];

              const openStepSet = new Set(expandedStepNos ?? defaultOpenNos);
              const allStepsExpanded =
                resultSteps.length > 0 && resultSteps.every((s) => openStepSet.has(s.stepNo));

              const toggleStepOpen = (stepNo: number) => {
                const next = new Set(openStepSet);
                if (next.has(stepNo)) next.delete(stepNo);
                else next.add(stepNo);
                setExpandedStepNos(Array.from(next));
              };

              const worstErrorPct = executedSteps.reduce((acc, s) => {
                const stepMax = (s.ops || []).reduce(
                  (m: number, o: any) => Math.max(m, Number(o.errorPct) || 0),
                  0
                );
                return Math.max(acc, stepMax);
              }, 0);

              const peakGenCpu = Math.max(
                0,
                ...executedSteps.map((s) => Number(s.genCpuMax) || 0),
                ...resultGens.map((g) => Number(g.cpuMax) || 0)
              );

              const peakActualRps = executedSteps.reduce((acc, s) => {
                const sumAct = (s.ops || []).reduce((a: number, o: any) => a + (Number(o.actualRate) || 0), 0);
                return Math.max(acc, sumAct);
              }, 0);

              const peakTargetRps = executedSteps.reduce((acc, s) => {
                const sumPlan = (s.ops || []).reduce((a: number, o: any) => a + (Number(o.targetRate) || 0), 0);
                return Math.max(acc, sumPlan);
              }, 0);

              const isWindowShifted = repStartOffsetSec !== 0 || repEndOffsetSec !== 0;
              const hasPendingWindowChanges =
                draftStartOffsetSec !== repStartOffsetSec || draftEndOffsetSec !== repEndOffsetSec;
              const isCustomReportSetup = Boolean(
                repCustomTitle.trim() ||
                  Object.values(repSections).some((v) => v === false) ||
                  repExcludedCharts.length > 0 ||
                  isWindowShifted
              );

              const baseStartIso = resData?.reportWindow?.baseStart || run.plannedStartAt || run.startedAt;
              const baseEndIso = resData?.reportWindow?.baseEnd || run.finishedAt;
              const baseStartMs = baseStartIso ? new Date(baseStartIso).getTime() : 0;
              const baseEndMs = baseEndIso ? new Date(baseEndIso).getTime() : Date.now();
              const baseSpanSec = baseStartMs > 0 ? Math.max(15, Math.round((baseEndMs - baseStartMs) / 1000)) : 600;
              const warmSecNum = Math.max(0, Number(resData?.warmupSec || 0));

              const effDraftStartMs = baseStartMs > 0 ? baseStartMs + draftStartOffsetSec * 1000 : 0;
              const effDraftEndMs = baseStartMs > 0 ? baseEndMs + draftEndOffsetSec * 1000 : 0;
              const effDraftDurationSec = Math.max(15, baseSpanSec + draftEndOffsetSec - draftStartOffsetSec);

              const marginSec = Math.max(60, Math.round(baseSpanSec * 0.15));
              const computedTrackMinSec = Math.min(-marginSec, draftStartOffsetSec - 60);
              const computedTrackMaxSec = Math.max(baseSpanSec + marginSec, baseSpanSec + draftEndOffsetSec + 60);
              const trackMinSec = frozenReportTrackRef.current ? frozenReportTrackRef.current.minSec : computedTrackMinSec;
              const trackMaxSec = frozenReportTrackRef.current ? frozenReportTrackRef.current.maxSec : computedTrackMaxSec;
              const trackSpanSec = Math.max(30, trackMaxSec - trackMinSec);
              const sliderStepSec = baseSpanSec <= 300 ? 5 : baseSpanSec <= 1800 ? 15 : baseSpanSec <= 7200 ? 30 : 60;

              const toTrackPct = (posFromStartSec: number) =>
                Math.max(0, Math.min(100, ((posFromStartSec - trackMinSec) / trackSpanSec) * 100));

              const startPosSec = draftStartOffsetSec;
              const endPosSec = baseSpanSec + draftEndOffsetSec;
              const startPct = toTrackPct(startPosSec);
              const endPct = toTrackPct(endPosSec);
              const runZeroPct = toTrackPct(0);
              const runEndPct = toTrackPct(baseSpanSec);
              const warmEndPct = toTrackPct(Math.min(baseSpanSec, warmSecNum));

              const rawRunSteps: any[] = Array.isArray(detail?.steps) ? detail.steps : [];
              const stepPresets = rawRunSteps
                .map((stItem: any) => {
                  const hs = stItem.holdStartAt ? new Date(stItem.holdStartAt).getTime() : 0;
                  const he = stItem.holdEndAt ? new Date(stItem.holdEndAt).getTime() : 0;
                  if (!baseStartMs || !hs || !he || he <= hs) return null;
                  return {
                    stepNo: stItem.stepNo,
                    label: stItem.label || `Ступень ${stItem.stepNo}`,
                    sOff: Math.round((hs - baseStartMs) / 1000),
                    eOff: Math.round((he - baseEndMs) / 1000),
                    holdStartSec: Math.round((hs - baseStartMs) / 1000),
                    holdEndSec: Math.round((he - baseStartMs) / 1000),
                  };
                })
                .filter(Boolean) as {
                stepNo: number;
                label: string;
                sOff: number;
                eOff: number;
                holdStartSec: number;
                holdEndSec: number;
              }[];

              return (
                <>
                  {!resData.terminal && !resData.livePreview && (
                    <div className="rounded-xl border border-slate-200 dark:border-[#232e44] bg-slate-50 dark:bg-[#111723] px-4 py-3 text-xs text-slate-600 dark:text-slate-300">
                      Тест ещё не запущен — предварительные итоги по ступеням появятся сразу после начала нагрузки.
                    </div>
                  )}

                  {/* Единая лаконичная шапка вкладки результатов: подвкладки + онлайн-индикатор + окно + Мастер выгрузки */}
                  {(resData.terminal || resData.livePreview) && (
                    <div className="flex flex-wrap items-center justify-between gap-2.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <SegmentedControl<'summary' | 'charts' | 'generators'>
                          value={resultsSubTab}
                          onChange={setResultsSubTab}
                          options={[
                            {
                              value: 'summary',
                              label: 'Сводка и ступени',
                              count: resultSteps.length > 0 ? resultSteps.length : undefined,
                            },
                            {
                              value: 'charts',
                              label: 'Графики отчёта',
                              count:
                                allReportCharts.length > 0
                                  ? `${includedChartsCount}/${allReportCharts.length}`
                                  : resData.chartsCount != null
                                    ? resData.chartsCount
                                    : undefined,
                            },
                            ...(resData.terminal && resultGens.length > 0
                              ? [
                                  {
                                    value: 'generators' as const,
                                    label: 'Генераторы',
                                    count: resultGens.length,
                                  },
                                ]
                              : []),
                          ]}
                        />

                        {resData.livePreview && (
                          <Badge
                            variant="info"
                            dot
                            pulse
                            title="Тест выполняется: показан актуальный промежуточный срез. Экспорт отчёта уже доступен."
                          >
                            Онлайн-срез
                            {resData.data?.computedAt ? ` · ${fmtTimeOnly(resData.data.computedAt)}` : ''}
                          </Badge>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        {fetchingResults && !refreshingResults && (
                          <span className="text-[11px] text-indigo-600 dark:text-indigo-400 animate-pulse">Обновление…</span>
                        )}

                        {baseStartMs > 0 && (
                          <div className="inline-flex items-center">
                            <button
                              type="button"
                              onClick={() => setReportWindowOpen((v) => !v)}
                              className={`inline-flex items-center gap-1.5 h-8 px-2.5 text-xs font-medium tabular-nums border transition-colors cursor-pointer ${
                                isWindowShifted
                                  ? 'rounded-l-lg border-indigo-400/70 bg-white text-indigo-700 hover:bg-slate-50 dark:border-indigo-500/50 dark:bg-[#151d2c] dark:text-indigo-300'
                                  : reportWindowOpen
                                    ? 'rounded-lg border-indigo-400 bg-white text-indigo-700 dark:border-indigo-500 dark:bg-[#151d2c] dark:text-indigo-200'
                                    : 'rounded-lg border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-200 dark:hover:bg-[#1d273b]'
                              }`}
                              title="Выбрать временной интервал для расчёта таблиц ступеней и графиков на экране"
                            >
                              <Clock className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                              <span>
                                {isWindowShifted
                                  ? fmtHumanWindowRange(
                                      baseStartMs + repStartOffsetSec * 1000,
                                      baseEndMs + repEndOffsetSec * 1000
                                    )
                                  : 'Весь прогон'}
                              </span>
                              {hasPendingWindowChanges && !reportWindowOpen && (
                                <span
                                  className="h-2 w-2 rounded-full bg-amber-500"
                                  title="Есть неприменённые изменения границ — откройте панель и нажмите «Применить границы»"
                                />
                              )}
                            </button>
                            {isWindowShifted && (
                              <button
                                type="button"
                                onClick={() => commitReportWindowOffsets(0, 0)}
                                className="inline-flex items-center justify-center h-8 px-1.5 text-xs border border-l-0 border-indigo-400/70 rounded-r-lg bg-white text-indigo-700 hover:bg-slate-50 dark:border-indigo-500/50 dark:bg-[#151d2c] dark:text-indigo-300 cursor-pointer"
                                title="Сбросить диапазон на весь прогон"
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        )}

                        <Button
                          variant="primary"
                          size="sm"
                          onClick={() => openExportStudio('docx', null)}
                          title="Открыть Мастер выгрузки отчёта с предпросмотром, выбором формата, диапазона и разделов"
                        >
                          <FileSpreadsheet className="h-3.5 w-3.5" />
                          Мастер выгрузки
                          {isCustomReportSetup && (
                            <span
                              className="h-1.5 w-1.5 rounded-full bg-amber-300"
                              title="Применены пользовательские настройки отчёта"
                            />
                          )}
                        </Button>

                        <div className="inline-flex rounded-lg border border-slate-200 dark:border-[#2d3a54] bg-white dark:bg-[#151d2c] overflow-hidden text-xs">
                          <button
                            type="button"
                            disabled={Boolean(exportingFormat)}
                            onClick={() =>
                              void handleExportAction(buildReportHref(`/runs/${run.id}/report.docx`), 'download', 'Word')
                            }
                            className="inline-flex items-center gap-1 h-8 px-2.5 font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-[#1d273b] border-r border-slate-200 dark:border-[#243047] cursor-pointer disabled:opacity-50"
                            title="Быстро скачать документ Word (.docx)"
                          >
                            <Download className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                            Word
                          </button>
                          <button
                            type="button"
                            disabled={Boolean(exportingFormat)}
                            onClick={() =>
                              void handleExportAction(buildReportHref(`/runs/${run.id}/report.pdf`), 'download', 'PDF')
                            }
                            className="inline-flex items-center gap-1 h-8 px-2.5 font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-[#1d273b] border-r border-slate-200 dark:border-[#243047] cursor-pointer disabled:opacity-50"
                            title="Быстро скачать PDF-отчёт (A4 альбомный)"
                          >
                            <FileText className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400" />
                            PDF
                          </button>
                          <button
                            type="button"
                            disabled={Boolean(exportingFormat)}
                            onClick={() =>
                              void handleExportAction(
                                buildReportHref(`/runs/${run.id}/report.html`, 'download=true'),
                                'download',
                                'HTML'
                              )
                            }
                            className="inline-flex items-center gap-1 h-8 px-2.5 font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-[#1d273b] border-r border-slate-200 dark:border-[#243047] cursor-pointer disabled:opacity-50"
                            title="Быстро скачать автономный HTML-файл"
                          >
                            <FileCode className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                            HTML
                          </button>
                          <button
                            type="button"
                            disabled={Boolean(exportingFormat)}
                            onClick={() => void handleDownloadMarkdownReport()}
                            className="inline-flex items-center gap-1 h-8 px-2 font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-[#1d273b] border-r border-slate-200 dark:border-[#243047] cursor-pointer disabled:opacity-50"
                            title="Скачать файл Markdown (.md)"
                          >
                            <FileDown className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                            .md
                          </button>
                          <button
                            type="button"
                            disabled={copyingMd}
                            onClick={() => void handleCopyMarkdownReport()}
                            className={`inline-flex items-center gap-1 h-8 px-2.5 font-medium hover:bg-slate-50 dark:hover:bg-[#1d273b] cursor-pointer disabled:opacity-50 ${
                              mdCopied
                                ? 'text-emerald-700 dark:text-emerald-300'
                                : 'text-slate-700 dark:text-slate-200'
                            }`}
                            title="Скопировать готовый Markdown-отчёт в буфер обмена для Jira / Confluence"
                          >
                            {mdCopied ? (
                              <>
                                <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                                Скопировано
                              </>
                            ) : (
                              <>
                                <ClipboardCheck className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                                Jira
                              </>
                            )}
                          </button>
                        </div>

                        <Button
                          variant="outline"
                          size="icon"
                          loading={refreshingResults}
                          onClick={handleManualRefreshResults}
                          title="Пересчитать итоги и графики из Prometheus"
                        >
                          <RefreshCw className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </div>
                  )}

                  {/* Активный баннер выбранного временного окна (когда панель свёрнута) */}
                  {isWindowShifted && !reportWindowOpen && baseStartMs > 0 && (
                    <div className="rounded-xl border border-slate-200 dark:border-[#232e44] border-l-3 border-l-indigo-500 bg-white dark:bg-[#111723] px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex flex-wrap items-center gap-2 text-slate-800 dark:text-slate-200 tabular-nums">
                        <Clock className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
                        <span>
                          <strong>Выбранный диапазон:</strong>{' '}
                          <span className="font-mono">
                            {fmtHumanWindowRange(
                              baseStartMs + repStartOffsetSec * 1000,
                              baseEndMs + repEndOffsetSec * 1000
                            )}
                          </span>
                          {' · '}
                          <span className="font-medium">
                            {resData?.reportWindow?.durationLabel || fmtSpan(Math.max(15, baseSpanSec + repEndOffsetSec - repStartOffsetSec))}
                          </span>
                        </span>
                        {!resData.terminal && repEndOffsetSec < 0 && (
                          <Badge
                            variant="info"
                            title="Выбранный исторический срез зафиксирован для просмотра и выгрузки отчёта"
                          >
                            фиксированный срез
                          </Badge>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Button variant="outline" size="xs" onClick={() => setReportWindowOpen(true)}>
                          Изменить интервал
                        </Button>
                        <Button variant="ghost" size="xs" onClick={() => commitReportWindowOffsets(0, 0)}>
                          <RotateCcw className="h-3 w-3" />
                          Весь прогон
                        </Button>
                      </div>
                    </div>
                  )}

                  {/* Интерактивная панель сдвига начала и конца для формирования отчёта */}
                  {reportWindowOpen && baseStartMs > 0 && (
                    <Card className="p-3.5 space-y-3 border-l-3 border-l-indigo-500">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                            <Clock className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                            Временной диапазон расчёта таблиц и графиков
                          </span>
                          <Badge variant={draftStartOffsetSec !== 0 || draftEndOffsetSec !== 0 ? 'info' : 'default'}>
                            {fmtHumanWindowRange(effDraftStartMs, effDraftEndMs)} · {fmtSpan(effDraftDurationSec)}
                          </Badge>
                          {hasPendingWindowChanges && (
                            <Badge variant="warning">Нажмите «Применить границы» для пересчёта</Badge>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5">
                          {(draftStartOffsetSec !== 0 || draftEndOffsetSec !== 0) && (
                            <Button variant="ghost" size="xs" onClick={() => updateDraftWindowOffsets(0, 0)}>
                              <RotateCcw className="h-3.5 w-3.5" />
                              Весь прогон
                            </Button>
                          )}
                          <Button variant="ghost" size="xs" onClick={() => setReportWindowOpen(false)}>
                            Свернуть
                          </Button>
                        </div>
                      </div>

                      {!resData.terminal && (
                        <div className="rounded-lg border border-amber-200 dark:border-amber-500/40 bg-amber-50/80 dark:bg-amber-950/30 px-3 py-2 text-[11px] text-amber-900 dark:text-amber-200 flex items-center gap-2">
                          <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                          <span>
                            Пока тест выполняется, окно с отрицательным сдвигом конца (или пресет ступени) действует как{' '}
                            <strong>временный предпросмотр</strong> и не сохраняется в постоянный конфиг отчёта до завершения прогона.
                          </span>
                        </div>
                      )}

                      {/* Визуальная шкала прогона с двумя независимыми ползунками */}
                      <div className="px-2 pt-2 pb-1">
                        <div
                          className="relative h-7 select-none touch-none flex items-center"
                          onPointerDown={(e) => {
                            if ((e.target as HTMLElement).dataset.handle) return;
                            const rect = e.currentTarget.getBoundingClientRect();
                            if (rect.width <= 0) return;
                            const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                            const rawSec = Math.round((trackMinSec + frac * trackSpanSec) / sliderStepSec) * sliderStepSec;
                            const distStart = Math.abs(rawSec - startPosSec);
                            const distEnd = Math.abs(rawSec - endPosSec);
                            if (distStart <= distEnd) {
                              const nextS = Math.min(rawSec, endPosSec - 15);
                              updateDraftWindowOffsets(nextS, draftEndOffsetSec);
                            } else {
                              const nextE = Math.max(rawSec, startPosSec + 15) - baseSpanSec;
                              updateDraftWindowOffsets(draftStartOffsetSec, nextE);
                            }
                          }}
                        >
                          {/* Базовая дорожка (включая поля до старта и после финиша) */}
                          <div className="relative w-full h-2.5 rounded-full bg-slate-200/80 dark:bg-slate-800 overflow-hidden">
                            {/* Естественный интервал самого прогона [0 .. baseSpanSec] */}
                            <div
                              className="absolute top-0 bottom-0 bg-slate-300/70 dark:bg-slate-700/80"
                              style={{ left: `${runZeroPct}%`, width: `${Math.max(0, runEndPct - runZeroPct)}%` }}
                            />
                            {/* Зона прогрева */}
                            {warmSecNum > 0 && (
                              <div
                                className="absolute top-0 bottom-0 bg-amber-300/60 dark:bg-amber-600/40"
                                style={{ left: `${runZeroPct}%`, width: `${Math.max(0, warmEndPct - runZeroPct)}%` }}
                                title={`Прогрев (${fmtSpan(warmSecNum)})`}
                              />
                            )}
                            {/* Границы ступеней */}
                            {stepPresets.map((sp) => (
                              <div
                                key={sp.stepNo}
                                className="absolute top-0 bottom-0 border-l border-slate-500/40 dark:border-slate-400/40"
                                style={{ left: `${toTrackPct(sp.holdStartSec)}%` }}
                              />
                            ))}
                            {/* Выбранное (черновое) окно отчёта */}
                            <div
                              className={`absolute top-0 bottom-0 ${
                                hasPendingWindowChanges
                                  ? 'bg-amber-500/80 dark:bg-amber-400/75'
                                  : 'bg-indigo-500/80 dark:bg-indigo-500/75'
                              }`}
                              style={{ left: `${startPct}%`, width: `${Math.max(0.5, endPct - startPct)}%` }}
                            />
                          </div>

                          {/* Левый ползунок: Начало */}
                          <button
                            type="button"
                            data-handle="start"
                            aria-label="Сдвиг начала отчёта"
                            style={{ left: `${startPct}%` }}
                            onPointerDown={(e) => {
                              e.stopPropagation();
                              const btn = e.currentTarget;
                              const parent = btn.parentElement;
                              if (!parent) return;
                              btn.setPointerCapture(e.pointerId);
                              const fixedMin = trackMinSec;
                              const fixedMax = trackMaxSec;
                              const fixedSpan = trackSpanSec;
                              frozenReportTrackRef.current = { minSec: fixedMin, maxSec: fixedMax };
                              let latestS = draftStartOffsetSec;
                              const onMove = (ev: PointerEvent) => {
                                const rect = parent.getBoundingClientRect();
                                if (rect.width <= 0) return;
                                const frac = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
                                const snapped =
                                  Math.round((fixedMin + frac * fixedSpan) / sliderStepSec) * sliderStepSec;
                                latestS = Math.min(snapped, baseSpanSec + draftEndOffsetSec - 15);
                                setDraftStartOffsetSec(latestS);
                              };
                              const onUp = (ev: PointerEvent) => {
                                frozenReportTrackRef.current = null;
                                btn.releasePointerCapture(ev.pointerId);
                                btn.removeEventListener('pointermove', onMove);
                                btn.removeEventListener('pointerup', onUp);
                                btn.removeEventListener('pointercancel', onUp);
                                updateDraftWindowOffsets(latestS, draftEndOffsetSec);
                              };
                              btn.addEventListener('pointermove', onMove);
                              btn.addEventListener('pointerup', onUp);
                              btn.addEventListener('pointercancel', onUp);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                                e.preventDefault();
                                const delta = (e.key === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? 60 : 15);
                                updateDraftWindowOffsets(draftStartOffsetSec + delta, draftEndOffsetSec);
                              }
                            }}
                            className="absolute -translate-x-1/2 h-5 w-3.5 rounded-md border-2 border-indigo-600 bg-white dark:bg-slate-900 shadow-sm cursor-ew-resize hover:scale-110 transition-transform focus:outline-none focus:ring-2 focus:ring-indigo-400"
                            title={`Начало отчёта: ${fmtTimeOnly(new Date(effDraftStartMs).toISOString())} (${fmtSignedOffset(draftStartOffsetSec)})`}
                          />

                          {/* Правый ползунок: Конец */}
                          <button
                            type="button"
                            data-handle="end"
                            aria-label="Сдвиг конца отчёта"
                            style={{ left: `${endPct}%` }}
                            onPointerDown={(e) => {
                              e.stopPropagation();
                              const btn = e.currentTarget;
                              const parent = btn.parentElement;
                              if (!parent) return;
                              btn.setPointerCapture(e.pointerId);
                              const fixedMin = trackMinSec;
                              const fixedMax = trackMaxSec;
                              const fixedSpan = trackSpanSec;
                              frozenReportTrackRef.current = { minSec: fixedMin, maxSec: fixedMax };
                              let latestE = draftEndOffsetSec;
                              const onMove = (ev: PointerEvent) => {
                                const rect = parent.getBoundingClientRect();
                                if (rect.width <= 0) return;
                                const frac = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
                                const snapped =
                                  Math.round((fixedMin + frac * fixedSpan) / sliderStepSec) * sliderStepSec;
                                const clampedPos = Math.max(snapped, draftStartOffsetSec + 15);
                                latestE = clampedPos - baseSpanSec;
                                setDraftEndOffsetSec(latestE);
                              };
                              const onUp = (ev: PointerEvent) => {
                                frozenReportTrackRef.current = null;
                                btn.releasePointerCapture(ev.pointerId);
                                btn.removeEventListener('pointermove', onMove);
                                btn.removeEventListener('pointerup', onUp);
                                btn.removeEventListener('pointercancel', onUp);
                                updateDraftWindowOffsets(draftStartOffsetSec, latestE);
                              };
                              btn.addEventListener('pointermove', onMove);
                              btn.addEventListener('pointerup', onUp);
                              btn.addEventListener('pointercancel', onUp);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                                e.preventDefault();
                                const delta = (e.key === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? 60 : 15);
                                updateDraftWindowOffsets(draftStartOffsetSec, draftEndOffsetSec + delta);
                              }
                            }}
                            className="absolute -translate-x-1/2 h-5 w-3.5 rounded-md border-2 border-indigo-600 bg-white dark:bg-slate-900 shadow-sm cursor-ew-resize hover:scale-110 transition-transform focus:outline-none focus:ring-2 focus:ring-indigo-400"
                            title={`Конец отчёта: ${fmtTimeOnly(new Date(effDraftEndMs).toISOString())} (${fmtSignedOffset(draftEndOffsetSec)})`}
                          />
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400 mt-1 tabular-nums">
                          <span>Старт теста: {fmtTimeOnly(new Date(baseStartMs).toISOString())}</span>
                          <span className="font-medium text-indigo-700 dark:text-indigo-300">
                            {hasPendingWindowChanges ? (
                              <>
                                Текущий отчёт:{' '}
                                {fmtTimeOnly(new Date(baseStartMs + repStartOffsetSec * 1000).toISOString())} –{' '}
                                {fmtTimeOnly(new Date(baseEndMs + repEndOffsetSec * 1000).toISOString())}
                                {' → '}
                                <strong className="text-amber-700 dark:text-amber-300">
                                  Новое окно: {fmtTimeOnly(new Date(effDraftStartMs).toISOString())} –{' '}
                                  {fmtTimeOnly(new Date(effDraftEndMs).toISOString())} ({fmtSpan(effDraftDurationSec)})
                                </strong>
                              </>
                            ) : (
                              <>
                                Выбрано: {fmtTimeOnly(new Date(effDraftStartMs).toISOString())} –{' '}
                                {fmtTimeOnly(new Date(effDraftEndMs).toISOString())} ({fmtSpan(effDraftDurationSec)})
                              </>
                            )}
                          </span>
                          <span>Финиш теста: {fmtTimeOnly(new Date(baseEndMs).toISOString())}</span>
                        </div>
                      </div>

                      {/* Понятный выбор даты и времени От / До (без технических отрицательных смещений) */}
                      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 pt-2 border-t border-slate-100 dark:border-[#1e283c]">
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between text-xs">
                            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-300">
                              От (начало окна)
                            </span>
                            {draftStartOffsetSec !== 0 ? (
                              <button
                                type="button"
                                onClick={() => updateDraftWindowOffsets(0, draftEndOffsetSec)}
                                className="text-[11px] tabular-nums text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                              >
                                К старту теста ({fmtSignedOffset(draftStartOffsetSec)})
                              </button>
                            ) : (
                              <span className="text-[11px] text-slate-400">от старта теста</span>
                            )}
                          </div>
                          <input
                            type="datetime-local"
                            step={1}
                            value={toLocalDatetimeValue(effDraftStartMs)}
                            onChange={(e) => {
                              const ms = fromLocalDatetimeValue(e.target.value);
                              if (ms != null && baseStartMs > 0) {
                                const nextS = Math.round((ms - baseStartMs) / 1000);
                                updateDraftWindowOffsets(nextS, draftEndOffsetSec);
                              }
                            }}
                            className="h-8 w-full rounded-lg border border-slate-200 dark:border-[#2d3a54] bg-white dark:bg-[#0b0f18] px-2.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
                          />
                          <div className="flex flex-wrap items-center gap-1">
                            {[
                              [-900, '−15м'],
                              [-300, '−5м'],
                              [-60, '−1м'],
                              [60, '+1м'],
                              [300, '+5м'],
                              [900, '+15м'],
                            ].map(([delta, lbl]) => (
                              <button
                                key={String(lbl)}
                                type="button"
                                onClick={() =>
                                  updateDraftWindowOffsets(draftStartOffsetSec + Number(delta), draftEndOffsetSec)
                                }
                                className="px-2 py-0.5 rounded border border-slate-200 dark:border-[#243047] bg-slate-50 dark:bg-[#151d2c] hover:border-indigo-400 text-[11px] font-mono tabular-nums text-slate-700 dark:text-slate-200 cursor-pointer"
                              >
                                {lbl}
                              </button>
                            ))}
                          </div>
                        </div>

                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between text-xs">
                            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-300">
                              До ({resData.terminal ? 'конец окна' : 'верхняя граница среза'})
                            </span>
                            {draftEndOffsetSec !== 0 ? (
                              <button
                                type="button"
                                onClick={() => updateDraftWindowOffsets(draftStartOffsetSec, 0)}
                                className="text-[11px] tabular-nums text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                              >
                                {resData.terminal ? 'К финишу теста' : 'К текущему моменту'}
                              </button>
                            ) : (
                              <span className="text-[11px] text-slate-400">
                                {resData.terminal ? 'до финиша теста' : 'по текущий момент'}
                              </span>
                            )}
                          </div>
                          <input
                            type="datetime-local"
                            step={1}
                            value={toLocalDatetimeValue(effDraftEndMs)}
                            onChange={(e) => {
                              const ms = fromLocalDatetimeValue(e.target.value);
                              if (ms != null && baseEndMs > 0) {
                                const nextE = Math.round((ms - baseEndMs) / 1000);
                                updateDraftWindowOffsets(draftStartOffsetSec, nextE);
                              }
                            }}
                            className="h-8 w-full rounded-lg border border-slate-200 dark:border-[#2d3a54] bg-white dark:bg-[#0b0f18] px-2.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
                          />
                          <div className="flex flex-wrap items-center gap-1">
                            {[
                              [-900, '−15м'],
                              [-300, '−5м'],
                              [-60, '−1м'],
                              [60, '+1м'],
                              [300, '+5м'],
                              [900, '+15м'],
                            ].map(([delta, lbl]) => (
                              <button
                                key={String(lbl)}
                                type="button"
                                onClick={() =>
                                  updateDraftWindowOffsets(draftStartOffsetSec, draftEndOffsetSec + Number(delta))
                                }
                                className="px-2 py-0.5 rounded border border-slate-200 dark:border-[#243047] bg-slate-50 dark:bg-[#151d2c] hover:border-indigo-400 text-[11px] font-mono tabular-nums text-slate-700 dark:text-slate-200 cursor-pointer"
                              >
                                {lbl}
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>

                      {/* Быстрые человеческие пресеты + кнопка «Применить границы» */}
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 dark:border-[#1e283c] text-[11px]">
                        <div className="flex flex-wrap items-center gap-1.5 tabular-nums">
                          <span className="text-slate-500 dark:text-slate-400 mr-1">Быстрый выбор:</span>
                          <button
                            type="button"
                            onClick={() => updateDraftWindowOffsets(0, 0)}
                            className={`px-2.5 py-1 rounded-md border font-medium cursor-pointer ${
                              draftStartOffsetSec === 0 && draftEndOffsetSec === 0
                                ? 'border-indigo-500 bg-indigo-600 text-white'
                                : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-[#243047] dark:bg-[#151d2c] dark:text-slate-200'
                            }`}
                          >
                            Весь прогон
                          </button>

                          {warmSecNum > 0 && (
                            <button
                              type="button"
                              onClick={() => updateDraftWindowOffsets(warmSecNum, 0)}
                              className={`px-2.5 py-1 rounded-md border font-medium cursor-pointer ${
                                draftStartOffsetSec === warmSecNum && draftEndOffsetSec === 0
                                  ? 'border-indigo-500 bg-indigo-600 text-white'
                                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-[#243047] dark:bg-[#151d2c] dark:text-slate-200'
                              }`}
                            >
                              Без прогрева
                            </button>
                          )}

                          {activeZoomedRangeMs && (
                            <button
                              type="button"
                              onClick={() => {
                                const sOff = Math.round((activeZoomedRangeMs.fromMs - baseStartMs) / 1000);
                                const eOff = Math.round((activeZoomedRangeMs.toMs - baseEndMs) / 1000);
                                updateDraftWindowOffsets(sOff, eOff);
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-indigo-400/60 dark:border-indigo-500/50 bg-white dark:bg-[#151d2c] text-indigo-700 dark:text-indigo-300 font-medium hover:border-indigo-500 cursor-pointer"
                            >
                              <Sparkles className="h-3 w-3" />
                              Участок с графиков
                            </button>
                          )}

                          {(
                            [
                              [900, 'Последние 15 мин'],
                              [1800, '30 мин'],
                              [3600, '1 ч'],
                              [10800, '3 ч'],
                            ] as const
                          )
                            .filter(([sec]) => sec < baseSpanSec - 30)
                            .map(([sec, lbl]) => {
                              const targetS = baseSpanSec - sec;
                              const active = Math.abs(draftStartOffsetSec - targetS) <= 2 && draftEndOffsetSec === 0;
                              return (
                                <button
                                  key={sec}
                                  type="button"
                                  onClick={() => updateDraftWindowOffsets(targetS, 0)}
                                  className={`px-2 py-1 rounded-md border font-medium cursor-pointer ${
                                    active
                                      ? 'border-indigo-500 bg-indigo-600 text-white'
                                      : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-[#243047] dark:bg-[#151d2c] dark:text-slate-200'
                                  }`}
                                >
                                  {lbl}
                                </button>
                              );
                            })}

                          <button
                            type="button"
                            onClick={() => updateDraftWindowOffsets(-300, 300)}
                            className={`px-2.5 py-1 rounded-md border font-medium cursor-pointer ${
                              draftStartOffsetSec === -300 && draftEndOffsetSec === 300
                                ? 'border-indigo-500 bg-indigo-600 text-white'
                                : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-[#243047] dark:bg-[#151d2c] dark:text-slate-200'
                            }`}
                            title="Добавить по 5 минут до старта и после финиша теста для отображения фона на графиках"
                          >
                            Фон ±5 мин
                          </button>
                          {stepPresets.length >= 2 &&
                            stepPresets.map((sp) => {
                              const active = draftStartOffsetSec === sp.sOff && draftEndOffsetSec === sp.eOff;
                              return (
                                <button
                                  key={sp.stepNo}
                                  type="button"
                                  onClick={() => updateDraftWindowOffsets(sp.sOff, sp.eOff)}
                                  className={`px-2.5 py-1 rounded-md border font-medium cursor-pointer ${
                                    active
                                      ? 'border-indigo-500 bg-indigo-600 text-white'
                                      : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-[#243047] dark:bg-[#151d2c] dark:text-slate-200'
                                  }`}
                                  title={`Выбрать окно ступени #${sp.stepNo}`}
                                >
                                  Ступень {sp.stepNo}
                                </button>
                              );
                            })}
                        </div>

                        <div className="flex items-center gap-2 ml-auto">
                          {hasPendingWindowChanges && (
                            <Button variant="outline" size="sm" onClick={resetDraftWindowToApplied}>
                              Отменить
                            </Button>
                          )}
                          <Button
                            variant="primary"
                            size="sm"
                            disabled={!hasPendingWindowChanges || fetchingResults}
                            loading={fetchingResults}
                            onClick={applyDraftReportWindow}
                          >
                            <Check className="h-3.5 w-3.5" />
                            {hasPendingWindowChanges ? 'Применить границы' : 'Границы применены'}
                          </Button>
                        </div>
                      </div>
                    </Card>
                  )}

                  {!resData.data ? (
                    <div className="rounded-xl border border-amber-300 bg-amber-50 dark:border-amber-500/40 dark:bg-amber-950/30 px-4 py-3 text-xs text-amber-900 dark:text-amber-200">
                      {resData.livePreview
                        ? 'Данные по ступеням ещё собираются. Нажмите «Обновить» через несколько секунд.'
                        : 'Итоги ещё не рассчитаны (метрики поступают в Prometheus с задержкой). Нажмите кнопку пересчёта через несколько секунд.'}
                    </div>
                  ) : (
                    <>
                      {!resData.data.prometheusOk && resData.data.error && (
                        <div className="rounded-xl border border-rose-200 bg-rose-50 dark:border-rose-900/60 dark:bg-rose-950/30 px-4 py-3 text-xs text-rose-900 dark:text-rose-200">
                          {resData.data.error}
                        </div>
                      )}

                      {/* ==================== Подвкладка 1: СВОДКА И СТУПЕНИ ==================== */}
                      {resultsSubTab === 'summary' && (
                        <div className="space-y-4">
                          {/* 4 ключевые KPI-плитки прогона */}
                          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                            <Card
                              className={`px-4 py-3 flex flex-col justify-between ${
                                failedSteps.length > 0
                                  ? 'border-l-2 border-l-rose-500'
                                  : passedSteps.length > 0
                                    ? 'border-l-2 border-l-emerald-500'
                                    : ''
                              }`}
                            >
                              <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                                Итоговая оценка
                              </div>
                              <div className="mt-1.5 flex items-center gap-2">
                                {conclusion ? (
                                  <Badge variant={conclusionVariant(conclusion)} dot className="text-xs px-2.5 py-0.5">
                                    {conclusion}
                                  </Badge>
                                ) : failedSteps.length === 0 && passedSteps.length > 0 ? (
                                  <Badge variant="success" dot className="text-xs px-2.5 py-0.5">
                                    SLA выполнен
                                  </Badge>
                                ) : failedSteps.length > 0 ? (
                                  <Badge variant="danger" dot className="text-xs px-2.5 py-0.5">
                                    Есть отклонения SLA
                                  </Badge>
                                ) : (
                                  <Badge variant="default" className="text-xs px-2.5 py-0.5">
                                    Без оценки
                                  </Badge>
                                )}
                              </div>
                              <div className="text-xs text-slate-500 dark:text-slate-400 mt-1.5 truncate">
                                {run.stopReason ? `Стоп: ${run.stopReason}` : conclusion ? 'Вердикт инженера' : 'Автооценка по порогам'}
                              </div>
                            </Card>

                            <Card className="px-4 py-3 flex flex-col justify-between border-l-2 border-l-indigo-500">
                              <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                                {resData.maxSummary ? 'Поиск максимума' : 'Интенсивность (пик)'}
                              </div>
                              <div className="mt-1.5 text-base font-semibold text-slate-900 dark:text-slate-50 leading-snug tabular-nums">
                                {resData.maxSummary
                                  ? resData.maxSummary.headline
                                  : `${fmtNum(peakActualRps, 1)} оп/с`}
                              </div>
                              <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 truncate tabular-nums">
                                {resData.maxSummary?.detail || `план до ${fmtNum(peakTargetRps, 1)} оп/с`}
                              </div>
                            </Card>

                            <Card className="px-4 py-3 flex flex-col justify-between">
                              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                                <span>Ступени нагрузки</span>
                                <span className="font-mono tabular-nums normal-case">
                                  {passedSteps.length}/{executedSteps.length || resultSteps.length} ок
                                </span>
                              </div>
                              <div className="mt-1.5 text-base font-semibold text-slate-900 dark:text-slate-50 tabular-nums">
                                {failedSteps.length > 0
                                  ? `Нарушения на ${failedSteps.length} ступ.`
                                  : passedSteps.length > 0
                                    ? 'Все ступени в норме'
                                    : 'Нет завершённых ступеней'}
                              </div>
                              {resultSteps.length > 0 && (
                                <div className="mt-2 flex items-center gap-1">
                                  {resultSteps.map((s: any) => {
                                    const barColor =
                                      s.status === 'SUCCESS'
                                        ? 'bg-emerald-500'
                                        : s.status === 'NOT_RUN'
                                          ? 'bg-slate-300 dark:bg-slate-700'
                                          : 'bg-rose-500';
                                    return (
                                      <button
                                        key={s.stepNo}
                                        type="button"
                                        title={`Ступень ${s.stepNo} (${fmtNum(s.levelPct, 0)}%): ${stepStatusMeta(s.status).label}`}
                                        onClick={() => {
                                          if (!openStepSet.has(s.stepNo)) toggleStepOpen(s.stepNo);
                                          document.getElementById(`step-${s.stepNo}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                                        }}
                                        className={`h-2 flex-1 rounded-full ${barColor} hover:opacity-80 cursor-pointer`}
                                      />
                                    );
                                  })}
                                </div>
                              )}
                            </Card>

                            <Card
                              className={`px-4 py-3 flex flex-col justify-between ${
                                peakGenCpu >= 80 || worstErrorPct > 0 ? 'border-l-2 border-l-amber-500' : ''
                              }`}
                            >
                              <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                                Ошибки и ресурсы
                              </div>
                              <div className="mt-1.5 text-base font-semibold text-slate-900 dark:text-slate-50 font-mono tabular-nums">
                                ош. до {fmtNum(worstErrorPct, 2)}%
                              </div>
                              <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 tabular-nums">
                                CPU генераторов макс.:{' '}
                                <b className={peakGenCpu >= 80 ? 'text-rose-600 dark:text-rose-400' : 'text-slate-700 dark:text-slate-200'}>
                                  {fmtNum(peakGenCpu, 0)}%
                                </b>
                              </div>
                            </Card>
                          </div>

                          {/* Лаконичная карточка «Вывод инженера» (чтение по умолчанию, форма раскрывается по кнопке) */}
                          {(resData.terminal || resData.livePreview) && (
                            <Card className={repSections.summary === false ? 'opacity-65 border-dashed' : ''}>
                              <CardHeader className="py-2.5">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">Вывод инженера</span>
                                  {conclusion && <Badge variant={conclusionVariant(conclusion)}>{conclusion}</Badge>}
                                  {repSections.summary === false && (
                                    <Badge variant="default">скрыто из экспорта</Badge>
                                  )}
                                  {canEdit && isReportDirty && (
                                    <Badge variant="warning" dot>
                                      не сохранено
                                    </Badge>
                                  )}
                                </div>
                                {canEdit && (
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <Button
                                      variant="outline"
                                      size="xs"
                                      onClick={handleGenerateDraft}
                                      title="Автоматически собрать структурированный вывод по ступеням, SLA и генераторам"
                                    >
                                      <Sparkles className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                                      Автовывод
                                    </Button>
                                    <Button
                                      variant={editingConclusion ? 'secondary' : 'outline'}
                                      size="xs"
                                      onClick={() => setEditingConclusion((v) => !v)}
                                    >
                                      <Pencil className="h-3.5 w-3.5" />
                                      {editingConclusion ? 'Свернуть редактор' : 'Редактировать'}
                                    </Button>
                                  </div>
                                )}
                              </CardHeader>

                              <CardBody className="space-y-3">
                                {!editingConclusion ? (
                                  comment.trim() ? (
                                    <div className="text-xs text-slate-800 dark:text-slate-200 whitespace-pre-line leading-relaxed">
                                      {comment}
                                    </div>
                                  ) : (
                                    <div className="text-xs text-slate-400 dark:text-slate-500">
                                      Комментарий инженера пока не заполнен — нажмите «Автовывод» для генерации резюме по метрикам или «Редактировать».
                                    </div>
                                  )
                                ) : (
                                  <div className="space-y-3">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      {(
                                        [
                                          { val: 'Нагрузка выдерживается', dot: 'bg-emerald-500' },
                                          { val: 'Есть нарушения SLA', dot: 'bg-amber-500' },
                                          { val: 'Деградация', dot: 'bg-rose-500' },
                                          { val: 'Результат недостоверен', dot: 'bg-slate-400' },
                                        ] as const
                                      ).map((opt) => {
                                        const selected = conclusion === opt.val;
                                        return (
                                          <button
                                            key={opt.val}
                                            type="button"
                                            onClick={() => setConclusion(selected ? '' : opt.val)}
                                            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                                              selected
                                                ? 'border-indigo-500 bg-indigo-50/80 text-indigo-900 dark:bg-indigo-500/20 dark:text-indigo-100 font-semibold ring-1 ring-indigo-500/40'
                                                : 'border-slate-200 dark:border-[#2d3a54] bg-white dark:bg-[#151d2c] text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-[#1d273b]'
                                            }`}
                                          >
                                            <span className={`h-2 w-2 rounded-full ${opt.dot}`} />
                                            {opt.val}
                                          </button>
                                        );
                                      })}
                                      <Input
                                        value={
                                          [
                                            'Нагрузка выдерживается',
                                            'Есть нарушения SLA',
                                            'Деградация',
                                            'Результат недостоверен',
                                          ].includes(conclusion)
                                            ? ''
                                            : conclusion
                                        }
                                        onChange={(e) => setConclusion(e.target.value)}
                                        placeholder="Или свой вердикт…"
                                        className="h-7 w-44 text-xs"
                                      />
                                    </div>

                                    <Textarea
                                      ref={commentTaRef}
                                      rows={5}
                                      value={comment}
                                      onChange={(e) => setComment(e.target.value)}
                                      onKeyDown={(e) => {
                                        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                                          e.preventDefault();
                                          saveConclusionMut.mutate(false);
                                        }
                                      }}
                                      placeholder="Инженерное резюме: подтверждённый предел RPS, узкие места и рекомендации…"
                                      className="text-xs leading-relaxed"
                                    />

                                    <div className="flex items-center justify-between gap-2">
                                      <span className="text-[11px] text-slate-400">Ctrl+Enter — сохранить</span>
                                      <div className="flex items-center gap-2">
                                        {comment.trim() && (
                                          <Button
                                            variant="ghost"
                                            size="xs"
                                            onClick={() => setComment('')}
                                          >
                                            <Eraser className="h-3.5 w-3.5" />
                                            Очистить
                                          </Button>
                                        )}
                                        <Button
                                          size="sm"
                                          loading={saveConclusionMut.isPending}
                                          onClick={() => saveConclusionMut.mutate(false)}
                                        >
                                          <Check className="h-3.5 w-3.5" />
                                          Сохранить вывод
                                        </Button>
                                      </div>
                                    </div>
                                  </div>
                                )}
                              </CardBody>
                            </Card>
                          )}

                          {/* Сводная таблица и аккордеоны ступеней */}
                          {(resData.terminal || resData.data.prometheusOk) && resultSteps.length > 0 && (
                            <div className="space-y-3">
                              {resultSteps.length > 1 && (
                                <Card className="overflow-hidden">
                                  <CardHeader className="py-2.5">
                                    <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                                      Сводная матрица ступеней
                                    </span>
                                    <span className="text-[11px] text-slate-400">клик по строке — к деталям ступени</span>
                                  </CardHeader>
                                  <div className="overflow-x-auto">
                                    <table className="w-full text-xs">
                                      <thead className={THEAD_CLS}>
                                        <tr>
                                          <th className={`px-3.5 ${TH_LEFT}`}>Ступень</th>
                                          <th className={TH_RIGHT}>Уровень</th>
                                          <th className={TH_LEFT}>Окно</th>
                                          <th className={TH_RIGHT}>План, оп/с</th>
                                          <th className={TH_RIGHT}>Факт, оп/с</th>
                                          <th className={TH_LEFT}>Причины / SLA</th>
                                          <th className={TH_RIGHT}>Ошибки, %</th>
                                          <th className={`px-3.5 ${TH_LEFT}`}>Статус</th>
                                        </tr>
                                      </thead>
                                      <tbody className={TBODY_CLS}>
                                        {resultSteps.map((s: any) => {
                                          const isMax = resData.maxSummary?.confirmedStepNo === s.stepNo;
                                          const planSum = (s.ops || []).reduce(
                                            (a: number, o: any) => a + (o.targetRate || 0),
                                            0
                                          );
                                          const actSum = (s.ops || []).reduce(
                                            (a: number, o: any) => a + (o.actualRate || 0),
                                            0
                                          );
                                          const maxErr = (s.ops || []).reduce(
                                            (a: number, o: any) => Math.max(a, o.errorPct || 0),
                                            0
                                          );
                                          const sm = stepStatusMeta(s.status);
                                          return (
                                            <tr
                                              key={s.stepNo}
                                              onClick={() => {
                                                if (!openStepSet.has(s.stepNo)) toggleStepOpen(s.stepNo);
                                                document
                                                  .getElementById(`step-${s.stepNo}`)
                                                  ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                                              }}
                                              className={`cursor-pointer transition-colors ${
                                                s.status === 'FAILED' || s.status === 'UNRELIABLE'
                                                  ? 'bg-rose-50/50 dark:bg-rose-950/25 hover:bg-rose-50 dark:hover:bg-rose-950/35'
                                                  : isMax
                                                    ? 'bg-emerald-50/60 dark:bg-emerald-950/20 hover:bg-emerald-50 dark:hover:bg-emerald-950/30'
                                                    : 'hover:bg-slate-50/80 dark:hover:bg-[#151d2c]/70'
                                              }`}
                                            >
                                              <td className="px-3.5 py-2 whitespace-nowrap font-semibold text-indigo-600 dark:text-indigo-400 tabular-nums">
                                                Ступень {s.stepNo}
                                                {isMax && (
                                                  <Badge variant="success" className="ml-1.5">
                                                    макс.
                                                  </Badge>
                                                )}
                                              </td>
                                              <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">
                                                {fmtNum(s.levelPct, 1)}%
                                              </td>
                                              <td className="px-3 py-2 font-mono tabular-nums text-slate-600 dark:text-slate-300 whitespace-nowrap">
                                                {s.status === 'NOT_RUN'
                                                  ? '—'
                                                  : `${fmtTimeOnly(s.windowStart)} – ${fmtTimeOnly(s.windowEnd)}`}
                                              </td>
                                              <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">
                                                {fmtNum(planSum, 1)}
                                              </td>
                                              <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">
                                                {fmtNum(actSum, 1)}
                                              </td>
                                              <td className="px-3 py-2 text-slate-600 dark:text-slate-300 max-w-xs truncate" title={s.reasons?.join(' · ')}>
                                                {s.reasons?.length > 0 ? s.reasons.join(' · ') : 'в норме'}
                                              </td>
                                              <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">
                                                {fmtNum(maxErr, 2)}
                                              </td>
                                              <td className="px-3.5 py-2">
                                                <span
                                                  className={`inline-flex rounded-md px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${sm.cls}`}
                                                >
                                                  {sm.label}
                                                </span>
                                              </td>
                                            </tr>
                                          );
                                        })}
                                      </tbody>
                                    </table>
                                  </div>
                                </Card>
                              )}

                              <SectionHeading
                                className="pt-1"
                                title={`Детализация по операциям (${resultSteps.length})`}
                                actions={
                                  resultSteps.length > 1 ? (
                                    <Button
                                      variant="ghost"
                                      size="xs"
                                      onClick={() =>
                                        setExpandedStepNos(
                                          allStepsExpanded ? [] : resultSteps.map((s) => s.stepNo)
                                        )
                                      }
                                    >
                                      {allStepsExpanded ? 'Свернуть все ступени' : 'Развернуть все ступени'}
                                    </Button>
                                  ) : undefined
                                }
                              />

                              <div className="space-y-2.5">
                                {resultSteps.map((s: any) => {
                                  const sm = stepStatusMeta(s.status);
                                  const isOpen = openStepSet.has(s.stepNo);
                                  const actSum = (s.ops || []).reduce(
                                    (a: number, o: any) => a + (o.actualRate || 0),
                                    0
                                  );
                                  const planSum = (s.ops || []).reduce(
                                    (a: number, o: any) => a + (o.targetRate || 0),
                                    0
                                  );
                                  return (
                                    <Card key={s.stepNo} id={`step-${s.stepNo}`} className="overflow-hidden scroll-mt-16">
                                      <button
                                        type="button"
                                        onClick={() => toggleStepOpen(s.stepNo)}
                                        className="w-full flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-left hover:bg-slate-50/80 dark:hover:bg-[#151d2c] transition-colors cursor-pointer"
                                      >
                                        <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100 min-w-0 tabular-nums">
                                          {isOpen ? (
                                            <ChevronDown className="h-4 w-4 text-slate-400 shrink-0" />
                                          ) : (
                                            <ChevronRight className="h-4 w-4 text-slate-400 shrink-0" />
                                          )}
                                          <span>
                                            Ступень {s.stepNo} — {fmtNum(s.levelPct, 1)}%
                                          </span>
                                          <span
                                            className={`inline-flex rounded-md px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${sm.cls}`}
                                          >
                                            {sm.label}
                                          </span>
                                          {!isOpen && s.reasons?.length > 0 && (
                                            <span className="text-xs font-normal text-rose-600 dark:text-rose-400 truncate max-w-md">
                                              · {s.reasons[0]}
                                            </span>
                                          )}
                                        </div>

                                        {s.status !== 'NOT_RUN' && (
                                          <div className="flex flex-wrap items-center gap-2.5 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                                            <span>
                                              {fmtNum(actSum, 1)} / {fmtNum(planSum, 1)} оп/с
                                            </span>
                                            <span>
                                              {fmtTimeOnly(s.windowStart)} – {fmtTimeOnly(s.windowEnd)}
                                            </span>
                                            {s.genCpuMax != null && (
                                              <span className={s.genOverloaded ? 'text-rose-600 dark:text-rose-400 font-semibold' : ''}>
                                                CPU {fmtNum(s.genCpuMax, 0)}%
                                              </span>
                                            )}
                                            {s.windowStart && s.windowEnd && (
                                              <span
                                                role="button"
                                                tabIndex={0}
                                                onClick={(e) => {
                                                  e.stopPropagation();
                                                  const sMs = new Date(s.windowStart).getTime();
                                                  const eMs = new Date(s.windowEnd).getTime();
                                                  if (sMs > 0 && eMs > sMs) {
                                                    openExportStudio('docx', { fromMs: sMs, toMs: eMs });
                                                  }
                                                }}
                                                onKeyDown={(e) => {
                                                  if (e.key === 'Enter' || e.key === ' ') {
                                                    e.preventDefault();
                                                    e.stopPropagation();
                                                    const sMs = new Date(s.windowStart).getTime();
                                                    const eMs = new Date(s.windowEnd).getTime();
                                                    if (sMs > 0 && eMs > sMs) {
                                                      openExportStudio('docx', { fromMs: sMs, toMs: eMs });
                                                    }
                                                  }
                                                }}
                                                title="Выгрузить отчёт за интервал этой ступени"
                                                className="inline-flex items-center gap-1 rounded-md border border-slate-200 dark:border-[#2d3a54] bg-white dark:bg-[#151d2c] px-2 py-0.5 font-sans text-[11px] font-medium text-indigo-700 dark:text-indigo-300 hover:border-indigo-400 cursor-pointer"
                                              >
                                                <FileSpreadsheet className="h-3 w-3" />
                                                Отчёт по ступени
                                              </span>
                                            )}
                                          </div>
                                        )}
                                      </button>

                                      {isOpen && (
                                        <div className="border-t border-slate-100 dark:border-[#1e283c]">
                                          {s.reasons?.length > 0 && (
                                            <ul className="px-4 py-2 bg-rose-50/60 dark:bg-rose-950/30 border-b border-rose-100 dark:border-rose-900/50 text-xs text-rose-800 dark:text-rose-200 list-disc list-inside space-y-0.5">
                                              {s.reasons.map((r: string, idx: number) => (
                                                <li key={idx}>{r}</li>
                                              ))}
                                            </ul>
                                          )}

                                          {s.ops?.length > 0 && (
                                            <div className="overflow-x-auto">
                                              <table className="w-full text-xs">
                                                <thead className={THEAD_CLS}>
                                                  <tr>
                                                    <th className={`px-3.5 ${TH_LEFT}`}>Операция</th>
                                                    <th className={`px-2.5 ${TH_RIGHT}`}>План, оп/с</th>
                                                    <th className={`px-2.5 ${TH_RIGHT}`}>Факт, оп/с</th>
                                                    <th className={`px-2.5 ${TH_RIGHT}`}>Откл., %</th>
                                                    <th className={`px-2.5 ${TH_RIGHT}`}>p50, мс</th>
                                                    <th className={`px-2.5 ${TH_RIGHT}`}>p90, мс</th>
                                                    <th className={`px-2.5 ${TH_RIGHT}`}>p95, мс</th>
                                                    <th className={`px-2.5 ${TH_RIGHT}`}>p99, мс</th>
                                                    <th className={`px-2.5 ${TH_RIGHT}`}>SLA</th>
                                                    <th className={`px-2.5 ${TH_RIGHT}`}>Ошибки, %</th>
                                                    <th className={`px-3.5 ${TH_RIGHT}`}>Dropped</th>
                                                  </tr>
                                                </thead>
                                                <tbody className={TBODY_CLS}>
                                                  {s.ops.map((o: any) => (
                                                    <tr
                                                      key={o.operation}
                                                      className={
                                                        o.ok
                                                          ? 'hover:bg-slate-50/70 dark:hover:bg-[#151d2c]/60'
                                                          : 'bg-rose-50/60 dark:bg-rose-950/25'
                                                      }
                                                    >
                                                      <td className="px-3.5 py-2 font-mono font-semibold text-slate-900 dark:text-slate-100">
                                                        {o.operation}
                                                      </td>
                                                      <td className="px-2.5 py-2 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">
                                                        {fmtNum(o.targetRate, 2)}
                                                      </td>
                                                      <td className="px-2.5 py-2 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">
                                                        {fmtNum(o.actualRate, 2)}
                                                      </td>
                                                      <td className="px-2.5 py-2 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                                                        {fmtNum(o.deviationPct, 1)}
                                                      </td>
                                                      <td className="px-2.5 py-2 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                                                        {fmtNum(o.p50, 0)}
                                                      </td>
                                                      <td
                                                        className={`px-2.5 py-2 text-right font-mono tabular-nums ${
                                                          o.slaPercentile === 90
                                                            ? 'font-bold text-indigo-700 dark:text-indigo-300 bg-indigo-50/50 dark:bg-indigo-500/15'
                                                            : 'text-slate-700 dark:text-slate-300'
                                                        }`}
                                                      >
                                                        {fmtNum(o.p90, 0)}
                                                      </td>
                                                      <td
                                                        className={`px-2.5 py-2 text-right font-mono tabular-nums ${
                                                          o.slaPercentile === 95
                                                            ? 'font-bold text-indigo-700 dark:text-indigo-300 bg-indigo-50/50 dark:bg-indigo-500/15'
                                                            : 'text-slate-700 dark:text-slate-300'
                                                        }`}
                                                      >
                                                        {fmtNum(o.p95, 0)}
                                                      </td>
                                                      <td
                                                        className={`px-2.5 py-2 text-right font-mono tabular-nums ${
                                                          o.slaPercentile === 99
                                                            ? 'font-bold text-indigo-700 dark:text-indigo-300 bg-indigo-50/50 dark:bg-indigo-500/15'
                                                            : 'text-slate-700 dark:text-slate-300'
                                                        }`}
                                                      >
                                                        {fmtNum(o.p99, 0)}
                                                      </td>
                                                      <td className="px-2.5 py-2 text-right font-mono tabular-nums whitespace-nowrap text-slate-700 dark:text-slate-300">
                                                        p{o.slaPercentile} ≤ {Math.round(o.slaMs)}
                                                      </td>
                                                      <td className="px-2.5 py-2 text-right font-mono tabular-nums whitespace-nowrap text-slate-800 dark:text-slate-200">
                                                        {fmtNum(o.errorPct, 2)} / {fmtNum(o.maxErrorPct, 2)}
                                                      </td>
                                                      <td className="px-3.5 py-2 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                                                        {fmtNum(o.dropped, 0)}
                                                      </td>
                                                    </tr>
                                                  ))}
                                                </tbody>
                                              </table>
                                            </div>
                                          )}

                                          {s.customChecks?.length > 0 && (
                                            <div className="overflow-x-auto border-t border-slate-200 dark:border-[#232e44]">
                                              <table className="w-full text-xs">
                                                <thead className={THEAD_CLS}>
                                                  <tr>
                                                    <th className={`px-3.5 ${TH_LEFT}`}>Метрика Prometheus</th>
                                                    <th className={TH_RIGHT}>Факт за ступень</th>
                                                    <th className={TH_RIGHT}>Порог SLA</th>
                                                    <th className={TH_LEFT}>Серия / хост</th>
                                                    <th className={TH_LEFT}>Контроль</th>
                                                    <th className={`px-3.5 ${TH_LEFT}`}>Статус</th>
                                                  </tr>
                                                </thead>
                                                <tbody className={TBODY_CLS}>
                                                  {s.customChecks.map((cm: any, idx: number) => {
                                                    const isObs = !cm.stepSla && !cm.autoStop;
                                                    const aggCode = String(cm.agg || 'WORST').toUpperCase();
                                                    const upper = !cm.cmp || cm.cmp === 'LTE' || cm.cmp === 'LT';
                                                    const aggLabel =
                                                      aggCode === 'AVG'
                                                        ? 'среднее'
                                                        : aggCode === 'P95'
                                                          ? upper
                                                            ? 'p95'
                                                            : 'p5'
                                                          : aggCode === 'LAST'
                                                            ? 'на конец'
                                                            : 'худшее';
                                                    const role =
                                                      cm.stepSla && cm.autoStop
                                                        ? 'SLA + Автостоп'
                                                        : cm.stepSla
                                                          ? 'SLA ступени'
                                                          : cm.autoStop
                                                            ? 'Автостоп'
                                                            : 'Только наблюдение';
                                                    return (
                                                      <tr
                                                        key={idx}
                                                        className={
                                                          !isObs && !cm.ok
                                                            ? 'bg-rose-50/60 dark:bg-rose-950/30'
                                                            : 'hover:bg-slate-50/70 dark:hover:bg-[#151d2c]/60'
                                                        }
                                                      >
                                                        <td className="px-3.5 py-2 font-medium text-slate-900 dark:text-slate-100">
                                                          {cm.name}
                                                        </td>
                                                        <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">
                                                          {cm.value == null ? (
                                                            'нет данных'
                                                          ) : (
                                                            <span className="inline-flex items-center justify-end gap-1.5">
                                                              <span>{`${fmtNum(cm.value, 1)}${cm.unit ? ` ${cm.unit}` : ''}`}</span>
                                                              <span
                                                                className={`font-sans text-[10px] px-1.5 py-0.5 rounded font-medium ${
                                                                  aggCode === 'WORST'
                                                                    ? 'bg-slate-100 text-slate-500 dark:bg-[#1c263a] dark:text-slate-400'
                                                                    : 'bg-indigo-50 text-indigo-700 border border-indigo-200/70 dark:bg-indigo-950/50 dark:text-indigo-300 dark:border-indigo-800/60'
                                                                }`}
                                                              >
                                                                {aggLabel}
                                                              </span>
                                                            </span>
                                                          )}
                                                        </td>
                                                        <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                                                          {isObs
                                                            ? '—'
                                                            : cm.thresholdText || `${cm.cmp || ''} ${cm.threshold ?? ''}`}
                                                        </td>
                                                        <td className="px-3 py-2 text-slate-600 dark:text-slate-400">{cm.worstSeries || '—'}</td>
                                                        <td className="px-3 py-2 text-slate-600 dark:text-slate-300">{role}</td>
                                                        <td className="px-3.5 py-2">
                                                          {cm.dataMissing ? (
                                                            <Badge variant="warning">нет данных</Badge>
                                                          ) : isObs ? (
                                                            <Badge variant="neutral">наблюдение</Badge>
                                                          ) : (
                                                            <Badge variant={cm.ok ? 'success' : 'danger'}>
                                                              {cm.ok ? 'в норме' : 'нарушение'}
                                                            </Badge>
                                                          )}
                                                        </td>
                                                      </tr>
                                                    );
                                                  })}
                                                </tbody>
                                              </table>
                                            </div>
                                          )}
                                        </div>
                                      )}
                                    </Card>
                                  );
                                })}
                              </div>
                            </div>
                          )}
                        </div>
                      )}

                      {/* ==================== Подвкладка 2: ГРАФИКИ ОТЧЁТА ==================== */}
                      {resultsSubTab === 'charts' && (
                        <div className="space-y-3">
                          <div className="flex flex-wrap items-center justify-between gap-2.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <SegmentedControl<'all' | 'k6' | 'steps' | 'custom' | 'sla'>
                                size="xs"
                                value={chartCatFilter}
                                onChange={setChartCatFilter}
                                options={(
                                  [
                                    ['all', 'Все', allReportCharts.length],
                                    [
                                      'k6',
                                      'k6 (ряды)',
                                      allReportCharts.filter((c) => c.category === 'k6').length,
                                    ],
                                    [
                                      'steps',
                                      'По ступеням',
                                      allReportCharts.filter((c) => c.category === 'steps').length,
                                    ],
                                    [
                                      'custom',
                                      'Скрипт',
                                      allReportCharts.filter((c) => (c.category || 'custom') === 'custom').length,
                                    ],
                                    [
                                      'sla',
                                      'SLA Prometheus',
                                      allReportCharts.filter((c) => c.category === 'sla').length,
                                    ],
                                  ] as const
                                )
                                  .filter(([k, , cnt]) => k === 'all' || cnt > 0)
                                  .map(([value, label, count]) => ({ value, label, count }))}
                              />

                              {canEdit && (resData.terminal || resData.livePreview) && filteredReportCharts.length > 0 && (
                                <div className="inline-flex items-center gap-1">
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    onClick={() => {
                                      const visibleTitles = new Set(filteredReportCharts.map((c) => c.title));
                                      const next =
                                        filteredReportCharts.length === allReportCharts.length
                                          ? []
                                          : repExcludedCharts.filter((t) => !visibleTitles.has(t));
                                      setRepExcludedCharts(next);
                                      void saveReportConfigQuick(repSections, next);
                                    }}
                                  >
                                    Выбрать все
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    onClick={() => {
                                      const visibleTitles = filteredReportCharts.map((c) => c.title);
                                      const next =
                                        filteredReportCharts.length === allReportCharts.length
                                          ? visibleTitles
                                          : Array.from(new Set([...repExcludedCharts, ...visibleTitles]));
                                      setRepExcludedCharts(next);
                                      void saveReportConfigQuick(repSections, next);
                                    }}
                                  >
                                    Снять все
                                  </Button>
                                </div>
                              )}
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5">
                              <Select
                                value={repTimeAxis}
                                onChange={(e) => setRepTimeAxis(e.target.value as any)}
                                className="w-auto h-7 text-xs"
                                title="Ось X на временных графиках"
                              >
                                <option value="">Ось X: по умолч.</option>
                                <option value="rel">Минуты от старта</option>
                                <option value="abs">Часы (абс.)</option>
                              </Select>
                              <Select
                                value={repWarmup}
                                onChange={(e) => setRepWarmup(e.target.value as any)}
                                className="w-auto h-7 text-xs"
                                title="Участок прогрева на графиках"
                              >
                                <option value="">Прогрев: по умолч.</option>
                                <option value="include">С начала теста</option>
                                <option value="skip">
                                  Без прогрева
                                  {resData.warmupSec > 0 ? ` (−${Math.round(resData.warmupSec / 6) / 10} мин)` : ''}
                                </option>
                              </Select>
                              <Select
                                value={repSortBy}
                                onChange={(e) => setRepSortBy(e.target.value as any)}
                                className="w-auto h-7 text-xs"
                                title="Сортировка рядов в легенде"
                              >
                                <option value="">Легенда: по умолч.</option>
                                <option value="NONE">Как в запросе</option>
                                <option value="MAX">По Max</option>
                                <option value="MEAN">По Mean</option>
                                <option value="LAST">По Last</option>
                              </Select>
                              {repSortBy && repSortBy !== 'NONE' && (
                                <Select
                                  value={repSortDir || 'DESC'}
                                  onChange={(e) => setRepSortDir(e.target.value as any)}
                                  className="w-auto h-7 text-xs"
                                >
                                  <option value="DESC">↓ убыв.</option>
                                  <option value="ASC">↑ возр.</option>
                                </Select>
                              )}
                              {run.scriptId != null && canEdit && (
                                <Button
                                  variant="outline"
                                  size="xs"
                                  onClick={() => setDashboardImportOpen(true)}
                                  title="Импортировать графики из дашборда Grafana (v1/v2/CRD), VictoriaMetrics, ConfigMap или Perses"
                                >
                                  <Upload className="h-3.5 w-3.5" />
                                  Импорт дашборда
                                </Button>
                              )}
                              {run.scriptId != null && (
                                <Link to={`/scripts/${run.scriptId}/charts`}>
                                  <Button variant="outline" size="xs">
                                    Конструктор графиков →
                                  </Button>
                                </Link>
                              )}
                            </div>
                          </div>

                          {allReportCharts.length === 0 ? (
                            fetchingResults ? (
                              <Spinner label="Построение графиков отчёта…" />
                            ) : (
                              <Card className="p-8 text-center text-xs text-slate-500 dark:text-slate-400 space-y-2.5">
                                <div>Графики отчёта для этого запуска не построены.</div>
                                {run.scriptId != null && canEdit && (
                                  <div>
                                    <Button variant="outline" size="xs" onClick={() => setDashboardImportOpen(true)}>
                                      <Upload className="h-3.5 w-3.5" />
                                      Импортировать дашборд в графики отчёта
                                    </Button>
                                  </div>
                                )}
                              </Card>
                            )
                          ) : (
                            <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
                              {filteredReportCharts.map((ch: any, idx: number) => {
                                const isIncluded = !excludedSet.has(ch.title);
                                const catMeta =
                                  ch.category === 'k6'
                                    ? { label: 'k6', variant: 'info' as const }
                                    : ch.category === 'steps'
                                      ? { label: 'Ступени', variant: 'default' as const }
                                      : ch.category === 'sla'
                                        ? { label: 'SLA', variant: 'warning' as const }
                                        : { label: 'Скрипт', variant: 'success' as const };
                                return (
                                  <Card
                                    key={`${ch.category || 'c'}-${ch.title}-${idx}`}
                                    className={`overflow-hidden transition-opacity ${
                                      !isIncluded ? 'opacity-55 border-dashed' : ''
                                    }`}
                                  >
                                    <CardHeader className="py-2 gap-2">
                                      <div className="flex items-center gap-2 min-w-0">
                                        <Badge variant={catMeta.variant}>{catMeta.label}</Badge>
                                        <span className="font-semibold text-xs text-slate-900 dark:text-slate-100 truncate" title={ch.title}>
                                          {ch.title}
                                        </span>
                                      </div>
                                      <div className="flex items-center gap-1 shrink-0">
                                        {canEdit && (resData.terminal || resData.livePreview) && (
                                          <button
                                            type="button"
                                            onClick={() => handleToggleChartIncluded(ch.title)}
                                            className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium border cursor-pointer ${
                                              isIncluded
                                                ? 'border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 dark:border-emerald-500/40 dark:bg-emerald-500/15 dark:text-emerald-300'
                                                : 'border-slate-200 bg-slate-50 text-slate-500 hover:bg-slate-100 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-400'
                                            }`}
                                          >
                                            {isIncluded ? (
                                              <>
                                                <Eye className="h-3 w-3" />В отчёте
                                              </>
                                            ) : (
                                              <>
                                                <EyeOff className="h-3 w-3" />
                                                Скрыт
                                              </>
                                            )}
                                          </button>
                                        )}
                                        <button
                                          type="button"
                                          onClick={() => downloadDataUriPng(ch.dataUri, ch.title)}
                                          title="Скачать PNG"
                                          className="inline-flex items-center justify-center h-6 w-6 rounded-md border border-slate-200 dark:border-[#2d3a54] bg-slate-50 dark:bg-[#151d2c] text-slate-600 dark:text-slate-300 hover:text-indigo-600 dark:hover:text-indigo-400 cursor-pointer"
                                        >
                                          <Download className="h-3 w-3" />
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => setLightboxIdx(idx)}
                                          title="Развернуть"
                                          className="inline-flex items-center justify-center h-6 w-6 rounded-md border border-slate-200 dark:border-[#2d3a54] bg-slate-50 dark:bg-[#151d2c] text-slate-600 dark:text-slate-300 hover:text-indigo-600 dark:hover:text-indigo-400 cursor-pointer"
                                        >
                                          <Maximize2 className="h-3 w-3" />
                                        </button>
                                      </div>
                                    </CardHeader>
                                    <CardBody className="p-2">
                                      <img
                                        src={ch.dataUri}
                                        alt={ch.title}
                                        onClick={() => setLightboxIdx(idx)}
                                        className="w-full h-auto rounded-lg cursor-zoom-in hover:ring-2 hover:ring-indigo-400/60 transition-shadow"
                                      />
                                    </CardBody>
                                  </Card>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}

                      {/* ==================== Подвкладка 3: ГЕНЕРАТОРЫ (СПРАВОЧНО) ==================== */}
                      {resultsSubTab === 'generators' && resData.terminal && (
                        <Card className="overflow-hidden">
                          <CardHeader className="py-2.5">
                            <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                              Суммарные показатели генераторов за весь тест
                            </span>
                            {repSections.generators === false && (
                              <Badge variant="default">раздел скрыт из экспорта</Badge>
                            )}
                          </CardHeader>
                          <div className="overflow-x-auto">
                            <table className="w-full text-xs">
                              <thead className={THEAD_CLS}>
                                <tr>
                                  <th className={`px-3.5 ${TH_LEFT}`}>Генератор</th>
                                  <th className={TH_LEFT}>Статус</th>
                                  <th className={TH_LEFT}>Код k6</th>
                                  <th className={TH_RIGHT}>CPU макс., %</th>
                                  <th className={TH_RIGHT}>Итераций</th>
                                  <th className={TH_RIGHT}>Dropped</th>
                                  <th className={`px-3.5 ${TH_RIGHT}`}>HTTP-запросов</th>
                                </tr>
                              </thead>
                              <tbody className={TBODY_CLS}>
                                {resultGens.map((g: any, idx: number) => (
                                  <tr key={idx} className="hover:bg-slate-50/70 dark:hover:bg-[#151d2c]/60">
                                    <td className="px-3.5 py-2 font-semibold text-slate-900 dark:text-slate-100">{g.generator}</td>
                                    <td className="px-3 py-2 text-slate-700 dark:text-slate-300">{g.status}</td>
                                    <td className="px-3 py-2 font-mono tabular-nums text-slate-800 dark:text-slate-200">{g.exitCode ?? '—'}</td>
                                    <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">{fmtNum(g.cpuMax, 0)}</td>
                                    <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">{fmtNum(g.iterations, 0)}</td>
                                    <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">{fmtNum(g.dropped, 0)}</td>
                                    <td className="px-3.5 py-2 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">{fmtNum(g.httpReqs, 0)}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </Card>
                      )}
                    </>
                  )}
                </>
              );
            })()
          )}
        </div>
      )}

      {/* ==================== Вкладка 4: Логи ==================== */}
      {tab === 'logs' && logFullscreen && (
        <div
          className="fixed inset-0 z-40 bg-slate-950/70 backdrop-blur-[2px]"
          onClick={() => setLogFullscreen(false)}
        />
      )}
      {tab === 'logs' && (
        <Card
          className={`overflow-hidden ${
            logFullscreen ? 'fixed inset-3 z-50 flex flex-col shadow-2xl border-slate-700' : ''
          }`}
        >
          <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 dark:border-[#26324c] bg-slate-50 dark:bg-[#141c2c] px-3 py-2">
            <div className="flex flex-wrap items-center gap-1">
              {(
                [
                  ['', 'Все', logCounts.all],
                  ['ERROR', 'ERROR', logCounts.ERROR],
                  ['WARN', 'WARN', logCounts.WARN],
                  ['INFO', 'INFO', logCounts.INFO],
                  ['DEBUG', 'DEBUG', logCounts.DEBUG],
                ] as const
              ).map(([lvl, title, cnt]) => (
                <button
                  key={title}
                  type="button"
                  onClick={() => setLogLevel(lvl)}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium cursor-pointer ${
                    logLevel === lvl
                      ? lvl === 'ERROR'
                        ? 'bg-rose-600 text-white'
                        : lvl === 'WARN'
                          ? 'bg-amber-500 text-white'
                          : 'bg-slate-800 text-white'
                      : 'bg-white dark:bg-[#1c263b] border border-slate-200 dark:border-[#32405f] text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <span>{title}</span>
                  <span className="opacity-75 text-[10px] tabular-nums">{cnt}</span>
                </button>
              ))}
            </div>

            {logCounts.ERROR > 0 && logLevel !== 'ERROR' && (
              <button
                type="button"
                onClick={() => setLogLevel('ERROR')}
                className="inline-flex items-center gap-1 rounded-md border border-rose-300 bg-rose-50 dark:border-rose-500/50 dark:bg-rose-950/40 px-2 py-1 text-xs font-semibold tabular-nums text-rose-700 dark:text-rose-300 hover:bg-rose-100 cursor-pointer"
              >
                <AlertTriangle className="h-3 w-3" />
                Только ошибки ({logCounts.ERROR})
              </button>
            )}

            <Select
              value={logGenFilter}
              onChange={(e) => setLogGenFilter(e.target.value)}
              className="h-7 w-44 text-xs"
            >
              <option value="">все генераторы</option>
              {generators
                .filter((g: any) => g.generatorId != null)
                .map((g: any) => (
                  <option key={g.id ?? g.generatorId} value={String(g.generatorId)}>
                    {g.generatorName}
                  </option>
                ))}
            </Select>

            <div className="relative w-56">
              <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <Input
                value={logSearch}
                onChange={(e) => setLogSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && logSearch) {
                    e.preventDefault();
                    e.stopPropagation();
                    setLogSearch('');
                  }
                }}
                placeholder="Поиск по тексту…"
                aria-label="Поиск по тексту лога"
                className="h-7 w-full pl-7 pr-7 text-xs"
              />
              {logSearch && (
                <button
                  type="button"
                  onClick={() => setLogSearch('')}
                  aria-label="Очистить поиск по логам"
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            {(logSearch.trim() !== '' || logLevel !== '' || logGenFilter !== '') && (
              <Badge variant="info" className="tabular-nums">
                Найдено: {filteredLogs.length} из {allLogLines.length}
              </Badge>
            )}

            <div className="ml-auto flex flex-wrap items-center gap-1">
              <Button
                variant={logPaused ? 'warning' : 'outline'}
                size="xs"
                onClick={() => setLogPaused((v) => !v)}
                title="Автопрокрутка к новым строкам"
              >
                {logPaused ? <Play className="h-3 w-3 fill-current" /> : <Pause className="h-3 w-3" />}
                {logPaused ? 'Продолжить' : 'Пауза'}
              </Button>
              <Button
                variant="outline"
                size="xs"
                onClick={() => {
                  if (logBoxRef.current) logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
                }}
                title="Прокрутить в конец"
              >
                <ArrowDown className="h-3.5 w-3.5" />
              </Button>
              <Button
                variant={logWrap ? 'secondary' : 'outline'}
                size="xs"
                onClick={() => setLogWrap((v) => !v)}
                title="Перенос длинных строк"
              >
                <WrapText className="h-3.5 w-3.5" />
              </Button>
              <Button
                variant="outline"
                size="xs"
                disabled={filteredLogs.length === 0}
                onClick={async () => {
                  const txt = filteredLogs.map((l) => l.line).join('\n');
                  const ok = await copyToClipboard(txt);
                  if (ok) {
                    flashTransientFlag('logs', setLogsCopied, 2000);
                    toast.success(`Видимый лог скопирован (${filteredLogs.length} стр.)`);
                  } else {
                    toast.error('Не удалось скопировать лог');
                  }
                }}
                title="Копировать отфильтрованный лог в буфер обмена"
                className={logsCopied ? 'border-emerald-300 dark:border-emerald-500/50 text-emerald-700 dark:text-emerald-300' : ''}
              >
                {logsCopied ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                    <span>Скопировано</span>
                  </>
                ) : (
                  <>
                    <Clipboard className="h-3.5 w-3.5" />
                    <span>Копировать</span>
                  </>
                )}
              </Button>
              <Button
                variant="outline"
                size="xs"
                onClick={() => {
                  const list = logsData?.lines || [];
                  if (list.length === 0) {
                    setClearedAtKey(null);
                    return;
                  }
                  const lastItem = list[list.length - 1];
                  const lastId = Number(lastItem?.id) || 0;
                  const lastSig = logLineSignature(lastItem);
                  let occ = 0;
                  for (const item of list) {
                    if (logLineSignature(item) === lastSig) occ++;
                  }
                  setClearedAtKey({ key: lastSig, occ, afterId: lastId });
                  setVisibleLogLimit(400);
                }}
                title="Очистить буфер на экране (новые строки продолжат поступать)"
              >
                <Eraser className="h-3.5 w-3.5" />
              </Button>
              <a href={`/runs/${run.id}/log.txt`} download>
                <Button variant="outline" size="xs">
                  <Download className="h-3.5 w-3.5" />
                  Скачать
                </Button>
              </a>
              <Button
                variant={logFullscreen ? 'secondary' : 'outline'}
                size="xs"
                onClick={() => setLogFullscreen((v) => !v)}
                title={logFullscreen ? 'Свернуть полноэкранный режим (Esc)' : 'Развернуть лог на весь экран'}
              >
                {logFullscreen ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
              </Button>
            </div>
          </div>

          <pre
            ref={logBoxRef}
            className={`bg-slate-950 text-slate-200 font-mono text-xs p-3 overflow-auto m-0 ${
              logFullscreen ? 'flex-1 h-auto' : 'h-[62vh]'
            } ${
              logWrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre'
            }`}
          >
            {filteredLogs.length === 0 ? (
              allLogLines.length > 0 && (logSearch.trim() !== '' || logLevel !== '') ? (
                <div className="font-sans text-slate-400 space-y-1.5 py-2">
                  <div>По текущему фильтру совпадений не найдено (всего строк в буфере: {allLogLines.length}).</div>
                  <button
                    type="button"
                    onClick={() => {
                      setLogSearch('');
                      setLogLevel('');
                    }}
                    className="text-indigo-400 hover:text-indigo-300 font-medium underline cursor-pointer"
                  >
                    Сбросить фильтры лога
                  </button>
                </div>
              ) : (
                <span className="text-slate-500">Логи пусты</span>
              )
            ) : (
              <>
                {hiddenEarlierLogsCount > 0 && (
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-900/90 px-3 py-1.5 text-[11px] text-slate-300 font-sans whitespace-normal">
                    <span>
                      Скрыто более ранних строк: <b className="text-white">{hiddenEarlierLogsCount}</b> (показаны
                      последние {visibleLogs.length} из {filteredLogs.length})
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        const el = logBoxRef.current;
                        const prevHeight = el?.scrollHeight ?? 0;
                        const prevTop = el?.scrollTop ?? 0;
                        if (detail?.run?.live && !logPaused) {
                          setLogPaused(true);
                        }
                        setVisibleLogLimit((prev) => prev + 400);
                        requestAnimationFrame(() => {
                          if (el) {
                            el.scrollTop = prevTop + Math.max(0, el.scrollHeight - prevHeight);
                          }
                        });
                      }}
                      className="rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-indigo-300 hover:bg-slate-700 hover:text-indigo-200 cursor-pointer"
                    >
                      Показать более ранние строки (+{Math.min(400, hiddenEarlierLogsCount)})
                    </button>
                  </div>
                )}
                {visibleLogs.map((l: any, idx: number) => {
                  const lv = normalizeLogLevel(l);
                  return (
                    <div
                      key={l.id != null ? `id-${l.id}` : `idx-${hiddenEarlierLogsCount + idx}`}
                      style={{ contentVisibility: 'auto' }}
                      className={
                        lv === 'ERROR'
                          ? 'text-rose-400'
                          : lv === 'WARN'
                            ? 'text-amber-300'
                            : lv === 'DEBUG'
                              ? 'text-slate-400'
                              : 'text-slate-200'
                      }
                    >
                      {l.line}
                    </div>
                  );
                })}
              </>
            )}
          </pre>
        </Card>
      )}

      {/* ==================== Вкладка 5: Параметры запуска (#params) ==================== */}
      {tab === 'params' && (
        <div className="space-y-3.5">
          {/* Сводные карточки снимка запуска */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
            <Card className="px-4 py-3">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Сценарий и версия
              </div>
              <div className="mt-1.5 font-semibold text-slate-900 dark:text-slate-100 truncate tabular-nums">
                {snapshot?.script?.name || run.scriptName}
                {snapshot?.script?.versionNumber != null ? ` v${snapshot.script.versionNumber}` : ''}
              </div>
              <div className="text-[11px] text-slate-400 font-mono tabular-nums mt-0.5">
                {snapshot?.script?.entrypoint || 'main.js'}
                {snapshot?.script?.commit ? ` · ${String(snapshot.script.commit).slice(0, 8)}` : ''}
              </div>
            </Card>

            <Card className="px-4 py-3">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Профиль и ступени
              </div>
              <div className="mt-1.5 font-semibold text-slate-900 dark:text-slate-100 truncate tabular-nums">
                {run.loadProfileName || (run.loadProfileId != null ? `Профиль #${run.loadProfileId}` : 'Ручной профиль')}
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                Ступеней: <b className="text-slate-700 dark:text-slate-200">{(snapshot?.steps || []).length}</b>
                {studioWarmupSec > 0 ? ` · прогрев ${fmtSpan(studioWarmupSec)}` : ''}
              </div>
            </Card>

            <Card className="px-4 py-3">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Операции (модель 100%)
              </div>
              <div className="mt-1.5 font-semibold text-slate-900 dark:text-slate-100 font-mono tabular-nums">
                {fmtNum(
                  (snapshot?.operations || []).reduce((a: number, o: any) => a + (Number(o.ratePerSec) || 0), 0),
                  2
                )}{' '}
                оп/с
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                Активных операций: <b className="text-slate-700 dark:text-slate-200">{(snapshot?.operations || []).length}</b>
              </div>
            </Card>

            <Card className="px-4 py-3">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Кластер и контроль SLA
              </div>
              <div className="mt-1.5 font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                Генераторов: {generators.length}
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate tabular-nums">
                PromQL-проверок: <b className="text-slate-700 dark:text-slate-200">{customChecksConfig.length}</b> · переменных:{' '}
                <b className="text-slate-700 dark:text-slate-200">{envRows.length}</b>
              </div>
            </Card>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            <Card className="overflow-hidden">
              <CardHeader className="py-2.5">
                <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">Профиль</span>
              </CardHeader>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className={THEAD_CLS}>
                    <tr>
                      <th className={`px-3.5 ${TH_LEFT}`}>№</th>
                      <th className={TH_LEFT}>Метка</th>
                      <th className={TH_RIGHT}>Уровень, %</th>
                      <th className={`px-3.5 ${TH_RIGHT}`}>Удержание, с</th>
                    </tr>
                  </thead>
                  <tbody className={TBODY_CLS}>
                    {(snapshot?.steps || []).map((s: any) => (
                      <tr key={s.no} className="hover:bg-slate-50/70 dark:hover:bg-[#151d2c]/60">
                        <td className="px-3.5 py-2 font-mono tabular-nums text-slate-700 dark:text-slate-300">{s.no}</td>
                        <td className="px-3 py-2 text-slate-800 dark:text-slate-200">{s.label}</td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">{s.levelPct}</td>
                        <td className="px-3.5 py-2 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">{s.holdSec}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>

            <Card className="overflow-hidden">
              <CardHeader className="py-2.5">
                <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">Операции и SLA</span>
              </CardHeader>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className={THEAD_CLS}>
                    <tr>
                      <th className={`px-3.5 ${TH_LEFT}`}>Операция</th>
                      <th className={TH_LEFT}>Функция</th>
                      <th className={TH_RIGHT}>оп/с</th>
                      <th className={`px-3.5 ${TH_LEFT}`}>SLA</th>
                    </tr>
                  </thead>
                  <tbody className={TBODY_CLS}>
                    {(snapshot?.operations || []).map((o: any) => (
                      <tr key={o.name} className="hover:bg-slate-50/70 dark:hover:bg-[#151d2c]/60">
                        <td className="px-3.5 py-2 font-mono font-semibold text-slate-900 dark:text-slate-100">{o.name}</td>
                        <td className="px-3 py-2">
                          <code className="font-mono text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-[#1a2336] px-1.5 py-0.5 rounded">
                            {o.execFn}
                          </code>
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">
                          {fmtNum(o.ratePerSec, 3)}
                        </td>
                        <td className="px-3.5 py-2 font-mono tabular-nums text-slate-600 dark:text-slate-300">
                          p{o.slaPercentile} ≤ {o.slaThresholdMs} мс · ош. ≤ {o.maxErrorPct}%
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          </div>

          {customChecksConfig.length > 0 && (
            <Card className="overflow-hidden">
              <CardHeader className="py-2.5">
                <span className="text-xs font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                  <Activity className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                  Кастомные метрики Prometheus (SLA и Автостоп)
                </span>
              </CardHeader>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className={THEAD_CLS}>
                    <tr>
                      <th className={`px-3.5 ${TH_LEFT}`}>Метрика</th>
                      <th className={TH_LEFT}>PromQL-запрос</th>
                      <th className={TH_LEFT}>Порог SLA</th>
                      <th className={TH_LEFT}>За ступень</th>
                      <th className={`px-3.5 ${TH_LEFT}`}>Контроль</th>
                    </tr>
                  </thead>
                  <tbody className={TBODY_CLS}>
                    {customChecksConfig.map((cc: any, idx: number) => (
                      <tr key={idx} className="hover:bg-slate-50/70 dark:hover:bg-[#151d2c]/60">
                        <td className="px-3.5 py-2 font-semibold text-slate-900 dark:text-slate-100">{cc.name}</td>
                        <td className="px-3 py-2">
                          <code className="font-mono text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-[#1a2336] px-1.5 py-0.5 rounded">
                            {cc.promql}
                          </code>
                        </td>
                        <td className="px-3 py-2 font-mono tabular-nums text-slate-800 dark:text-slate-200">
                          {!cc.stepSla && !cc.autoStop ? '—' : cc.thresholdText}
                        </td>
                        <td className="px-3 py-2 text-slate-700 dark:text-slate-300">
                          {cc.aggTitle || 'Худшее за ступень'}
                        </td>
                        <td className="px-3.5 py-2">
                          <Badge variant="default">
                            {cc.stepSla && cc.autoStop
                              ? 'SLA + Автостоп'
                              : cc.stepSla
                                ? 'SLA отчёта'
                                : cc.autoStop
                                  ? 'Автостоп'
                                  : 'Только наблюдение'}
                          </Badge>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}

          <Card className="overflow-hidden">
            <CardHeader className="py-2.5">
              <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">Переменные запуска</span>
            </CardHeader>
            {envRows.length === 0 ? (
              <div className="p-3.5 text-xs text-slate-500 dark:text-slate-400">Переменные не заданы.</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className={THEAD_CLS}>
                    <tr>
                      <th className={`px-3.5 ${TH_LEFT}`}>Где задана</th>
                      <th className={TH_LEFT}>Переменная</th>
                      <th className={`px-3.5 ${TH_LEFT}`}>Значение</th>
                    </tr>
                  </thead>
                  <tbody className={TBODY_CLS}>
                    {envRows.map((e: any, idx: number) => (
                      <tr key={idx} className="hover:bg-slate-50/70 dark:hover:bg-[#151d2c]/60">
                        <td className="px-3.5 py-2 text-slate-600 dark:text-slate-400">{e.scope}</td>
                        <td className="px-3 py-2">
                          <code className="font-mono font-semibold text-slate-800 dark:text-slate-100 bg-slate-100 dark:bg-[#1a2336] px-1.5 py-0.5 rounded">
                            {e.name}
                          </code>
                        </td>
                        <td className="px-3.5 py-2 font-mono tabular-nums break-all text-slate-700 dark:text-slate-200">{e.value}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <Card className="overflow-hidden">
            <CardHeader className="py-2.5">
              <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">Конфиг k6</span>
              <Button
                variant="outline"
                size="xs"
                onClick={async () => {
                  const text = typeof k6Config === 'string' ? k6Config : JSON.stringify(k6Config || {}, null, 2);
                  const ok = await copyToClipboard(text);
                  if (ok) {
                    flashTransientFlag('k6cfg', setK6CfgCopied, 2000);
                    toast.success('Конфиг k6 скопирован');
                  } else {
                    toast.error('Не удалось скопировать конфиг k6');
                  }
                }}
                className={k6CfgCopied ? 'border-emerald-300 dark:border-emerald-500/50 text-emerald-700 dark:text-emerald-300' : ''}
              >
                {k6CfgCopied ? (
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
            </CardHeader>
            <pre className="m-0 p-3 text-xs font-mono tabular-nums bg-slate-950 text-slate-200 max-h-96 overflow-auto">
              {typeof k6Config === 'string' ? k6Config : JSON.stringify(k6Config || {}, null, 2)}
            </pre>
          </Card>
        </div>
      )}

      {/* Полноэкранный просмотр графика отчёта (Lightbox) */}
      {lightboxIdx != null && filteredReportCharts[lightboxIdx] && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/90 backdrop-blur-xs flex flex-col items-center justify-center p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setLightboxIdx(null);
          }}
        >
          <div className="w-full max-w-[96vw] flex items-center justify-between gap-3 text-white mb-3">
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-xs font-mono text-slate-400">
                {lightboxIdx + 1} / {filteredReportCharts.length}
              </span>
              <span className="font-semibold text-sm truncate">{filteredReportCharts[lightboxIdx].title}</span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {filteredReportCharts.length > 1 && (
                <>
                  <Button
                    variant="outline"
                    size="xs"
                    className="bg-slate-900/80 border-slate-700 text-slate-200 hover:bg-slate-800"
                    onClick={() =>
                      setLightboxIdx((lightboxIdx - 1 + filteredReportCharts.length) % filteredReportCharts.length)
                    }
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                    Пред.
                  </Button>
                  <Button
                    variant="outline"
                    size="xs"
                    className="bg-slate-900/80 border-slate-700 text-slate-200 hover:bg-slate-800"
                    onClick={() => setLightboxIdx((lightboxIdx + 1) % filteredReportCharts.length)}
                  >
                    След.
                    <ChevronRight className="h-3.5 w-3.5" />
                  </Button>
                </>
              )}
              <Button
                variant="outline"
                size="xs"
                className="bg-slate-900/80 border-slate-700 text-slate-200 hover:bg-slate-800"
                onClick={() =>
                  downloadDataUriPng(
                    filteredReportCharts[lightboxIdx].dataUri,
                    filteredReportCharts[lightboxIdx].title
                  )
                }
              >
                <Download className="h-3.5 w-3.5" />
                PNG
              </Button>
              <button
                type="button"
                onClick={() => setLightboxIdx(null)}
                className="inline-flex items-center justify-center h-7 w-7 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                aria-label="Закрыть"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>
          <img
            src={filteredReportCharts[lightboxIdx].dataUri}
            alt={filteredReportCharts[lightboxIdx].title}
            onClick={() => setLightboxIdx(null)}
            className="max-w-[96vw] max-h-[86vh] rounded-xl shadow-2xl cursor-zoom-out"
          />
        </div>
      )}

      {/* Единый Мастер выгрузки отчёта (формат + диапазон времени + разделы + живой предпросмотр) */}
      <ReportExportStudioModal
        open={exportStudioOpen}
        onClose={() => setExportStudioOpen(false)}
        runId={run.id}
        isLive={Boolean(!isRunTerminal)}
        canEdit={canEdit}
        defaultTitle={resData?.defaultTitle || `${snapshot?.script?.name || run.scriptName} — Запуск #${run.id}`}
        baseStartMs={studioBaseStartMs}
        baseEndMs={studioBaseEndMs}
        warmupSec={studioWarmupSec}
        initialStartOffsetSec={repStartOffsetSec}
        initialEndOffsetSec={repEndOffsetSec}
        initialFormat={exportStudioFormat}
        initialCustomRangeMs={exportStudioCustomRange}
        zoomedChartRangeMs={activeZoomedRangeMs}
        steps={studioSteps}
        charts={studioCharts}
        initialCustomTitle={repCustomTitle}
        initialSections={repSections}
        initialExcludedCharts={repExcludedCharts}
        initialTimeAxis={repTimeAxis}
        initialWarmup={repWarmup}
        initialSortBy={repSortBy}
        initialSortDir={repSortDir}
        exportingFormat={exportingFormat}
        copyingMd={copyingMd}
        savingDefaults={savingReportSettings}
        onDownloadUrl={(url, fmtLabel) => handleExportAction(url, 'download', fmtLabel, true)}
        onCopyMarkdownUrl={(url) => handleCopyMarkdownByUrl(url, true)}
        onApplyWindowToScreen={(sOff, eOff) => {
          commitReportWindowOffsets(sOff, eOff);
          if (tab !== 'results') {
            switchTab('results');
          }
          toast.success('Диапазон применён к экрану результатов');
        }}
        onSaveAsRunDefaults={(snap) => handleSaveStudioDefaults(snap, true)}
      />

      {run.scriptId != null && (
        <DashboardImportModal
          open={dashboardImportOpen}
          onClose={() => setDashboardImportOpen(false)}
          scriptId={run.scriptId}
          onImported={() => {
            void handleManualRefreshResults();
          }}
        />
      )}
    </div>
  );
}

export function RunDetailPage() {
  const { id } = useParams<{ id: string }>();
  return <RunDetailPageInner key={id} />;
}
