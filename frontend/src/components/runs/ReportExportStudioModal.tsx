import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  Check,
  ClipboardCheck,
  Clock,
  Download,
  ExternalLink,
  Eye,
  FileCode,
  FileDown,
  FileSpreadsheet,
  FileText,
  Layers,
  Printer,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import { Badge, Button, Input, Modal, Select, Switch } from '@/components/ui/primitives';
import { fmtClockTimeSec } from '@/lib/utils';

export type ExportFormat = 'docx' | 'pdf' | 'html' | 'md';

export interface ExportStudioStepInfo {
  stepNo: number;
  label: string;
  levelPct?: number | null;
  rampStartMs: number;
  holdStartMs: number;
  holdEndMs: number;
}

export interface ExportStudioChartInfo {
  title: string;
  category: string;
}

export interface ExportStudioStateSnapshot {
  customTitle: string;
  sections: Record<string, boolean>;
  excludedCharts: string[];
  chartCategories: string[];
  timeAxis: '' | 'rel' | 'abs';
  warmup: '' | 'include' | 'skip';
  sortBy: '' | 'NONE' | 'MAX' | 'MEAN' | 'LAST';
  sortDir: '' | 'DESC' | 'ASC';
  startMs: number;
  endMs: number;
}

interface ReportExportStudioModalProps {
  open: boolean;
  onClose: () => void;
  runId: number | string;
  isLive: boolean;
  canEdit: boolean;
  defaultTitle: string;
  baseStartMs: number;
  baseEndMs: number;
  warmupSec: number;
  initialStartOffsetSec: number;
  initialEndOffsetSec: number;
  initialFormat?: ExportFormat;
  initialCustomRangeMs?: { fromMs: number; toMs: number } | null;
  zoomedChartRangeMs?: { fromMs: number; toMs: number } | null;
  steps: ExportStudioStepInfo[];
  charts: ExportStudioChartInfo[];
  initialCustomTitle: string;
  initialSections: Record<string, boolean>;
  initialExcludedCharts: string[];
  initialTimeAxis: '' | 'rel' | 'abs';
  initialWarmup: '' | 'include' | 'skip';
  initialSortBy: '' | 'NONE' | 'MAX' | 'MEAN' | 'LAST';
  initialSortDir: '' | 'DESC' | 'ASC';
  exportingFormat: string | null;
  copyingMd: boolean;
  savingDefaults: boolean;
  onDownloadUrl: (url: string, formatLabel: string) => Promise<void>;
  onCopyMarkdownUrl: (url: string) => Promise<void>;
  onApplyWindowToScreen: (startOffsetSec: number, endOffsetSec: number) => void;
  onSaveAsRunDefaults: (snap: {
    customTitle: string;
    sections: Record<string, boolean>;
    excludedCharts: string[];
    timeAxis: '' | 'rel' | 'abs';
    warmup: '' | 'include' | 'skip';
    sortBy: '' | 'NONE' | 'MAX' | 'MEAN' | 'LAST';
    sortDir: '' | 'DESC' | 'ASC';
    startOffsetSec: number;
    endOffsetSec: number;
  }) => Promise<void>;
}

const SECTION_ITEMS: { key: string; label: string; hint: string }[] = [
  { key: 'summary', label: 'Итог и вывод инженера', hint: 'Вердикт, резюме и причины остановки' },
  { key: 'steps', label: 'Ступени и перцентили SLA', hint: 'Сводная матрица и таблицы p50/p90/p95/p99' },
  { key: 'charts', label: 'Графики метрик', hint: 'Встроенные PNG-графики k6 и Prometheus' },
  { key: 'config', label: 'Конфигурация и пороги', hint: 'Скрипт, целевой профиль и правила SLA' },
  { key: 'env', label: 'Переменные запуска', hint: 'Параметры окружения сценария' },
  { key: 'generators', label: 'Генераторы нагрузки', hint: 'Справочная сводка по агентам' },
];

const CATEGORY_ITEMS: { key: string; label: string }[] = [
  { key: 'k6', label: 'Ряды k6' },
  { key: 'steps', label: 'По ступеням' },
  { key: 'custom', label: 'Графики скрипта' },
  { key: 'sla', label: 'SLA Prometheus' },
];

const FORMAT_CARDS: {
  id: ExportFormat;
  title: string;
  ext: string;
  desc: string;
  accent: string;
  icon: React.ComponentType<{ className?: string }>;
}[] = [
  {
    id: 'docx',
    title: 'Word',
    ext: '.docx',
    desc: 'Таблицы и PNG',
    accent: 'text-blue-600 dark:text-blue-400',
    icon: FileSpreadsheet,
  },
  {
    id: 'pdf',
    title: 'PDF',
    ext: '.pdf',
    desc: 'Альбомный A4',
    accent: 'text-rose-600 dark:text-rose-400',
    icon: FileText,
  },
  {
    id: 'html',
    title: 'HTML',
    ext: '.html',
    desc: 'Автономный файл',
    accent: 'text-indigo-600 dark:text-indigo-400',
    icon: FileCode,
  },
  {
    id: 'md',
    title: 'Markdown',
    ext: '.md',
    desc: 'Jira / Confluence',
    accent: 'text-emerald-600 dark:text-emerald-400',
    icon: FileDown,
  },
];

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function toDatetimeLocal(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function fromDatetimeLocal(raw: string): number | null {
  if (!raw) return null;
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function fmtHumanRange(startMs: number, endMs: number): string {
  if (!startMs || !endMs) return 'Весь прогон';
  const s = new Date(startMs);
  const e = new Date(endMs);
  const sameDay =
    s.getFullYear() === e.getFullYear() &&
    s.getMonth() === e.getMonth() &&
    s.getDate() === e.getDate();
  const sTime = fmtClockTimeSec(startMs);
  const eTime = fmtClockTimeSec(endMs);
  const sDate = `${pad2(s.getDate())}.${pad2(s.getMonth() + 1)}`;
  const eDate = `${pad2(e.getDate())}.${pad2(e.getMonth() + 1)}`;
  return sameDay ? `${sDate} ${sTime} — ${eTime}` : `${sDate} ${sTime} — ${eDate} ${eTime}`;
}

function fmtHumanSpan(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s} с`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return m > 0 ? `${h} ч ${m} мин` : `${h} ч`;
  return r > 0 && m < 10 ? `${m} мин ${r} с` : `${m} мин`;
}

function buildSortedKey(items: string[]): string {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0];
  return [...items].sort().join('\u0001');
}

function ReportExportStudioModalInner({
  open,
  onClose,
  runId,
  isLive,
  canEdit,
  defaultTitle,
  baseStartMs,
  baseEndMs,
  warmupSec,
  initialStartOffsetSec,
  initialEndOffsetSec,
  initialFormat = 'docx',
  initialCustomRangeMs,
  zoomedChartRangeMs,
  steps,
  charts,
  initialCustomTitle,
  initialSections,
  initialExcludedCharts,
  initialTimeAxis,
  initialWarmup,
  initialSortBy,
  initialSortDir,
  exportingFormat,
  copyingMd,
  savingDefaults,
  onDownloadUrl,
  onCopyMarkdownUrl,
  onApplyWindowToScreen,
  onSaveAsRunDefaults,
}: ReportExportStudioModalProps) {
  const effBaseStart = baseStartMs > 0 ? baseStartMs : Date.now() - 600_000;
  const effBaseEnd = baseEndMs > effBaseStart ? baseEndMs : effBaseStart + 60_000;
  const baseSpanSec = Math.max(15, Math.round((effBaseEnd - effBaseStart) / 1000));

  const [format, setFormat] = useState<ExportFormat>(initialFormat);
  const [title, setTitle] = useState(initialCustomTitle);
  const [sections, setSections] = useState<Record<string, boolean>>({ ...initialSections });
  const [excludedCharts, setExcludedCharts] = useState<string[]>([...initialExcludedCharts]);
  const [selectedCategories, setSelectedCategories] = useState<string[]>([]);
  const [chartSearch, setChartSearch] = useState('');
  const [chartsListOpen, setChartsListOpen] = useState(false);
  const [timeAxis, setTimeAxis] = useState<'' | 'rel' | 'abs'>(initialTimeAxis);
  const [warmup, setWarmup] = useState<'' | 'include' | 'skip'>(initialWarmup);
  const [sortBy, setSortBy] = useState<'' | 'NONE' | 'MAX' | 'MEAN' | 'LAST'>(initialSortBy);
  const [sortDir, setSortDir] = useState<'' | 'DESC' | 'ASC'>(initialSortDir);
  const [stepHoldOnly, setStepHoldOnly] = useState<boolean>(true);
  const [activeRangeTag, setActiveRangeTag] = useState<string>('initial');

  const [startMs, setStartMs] = useState<number>(effBaseStart + initialStartOffsetSec * 1000);
  const [endMs, setEndMs] = useState<number>(effBaseEnd + initialEndOffsetSec * 1000);

  const [previewSrc, setPreviewSrc] = useState<string>('');
  const [previewLoading, setPreviewLoading] = useState<boolean>(false);
  const [appliedPreviewSig, setAppliedPreviewSig] = useState<string>('');
  const [mdPreviewText, setMdPreviewText] = useState<string>('');
  const [exportError, setExportError] = useState<string | null>(null);
  const [mdCopiedFeedback, setMdCopiedFeedback] = useState<boolean>(false);
  const [defaultsSavedFeedback, setDefaultsSavedFeedback] = useState<boolean>(false);
  const mdCopyTimerRef = useRef<number | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const mdAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      mdAbortRef.current?.abort();
      if (mdCopyTimerRef.current != null) window.clearTimeout(mdCopyTimerRef.current);
      if (saveTimerRef.current != null) window.clearTimeout(saveTimerRef.current);
    };
  }, []);

  const setClampedRange = (rawStartMs: number, rawEndMs: number, tag = 'custom') => {
    const minAllowed = effBaseStart - 7 * 86400 * 1000;
    const maxAllowed = effBaseEnd + 7 * 86400 * 1000;
    let s = Math.max(minAllowed, Math.min(maxAllowed, Math.round(rawStartMs / 1000) * 1000));
    let e = Math.max(minAllowed, Math.min(maxAllowed, Math.round(rawEndMs / 1000) * 1000));
    if (e - s < 15_000) {
      e = Math.min(maxAllowed, s + 15_000);
      if (e - s < 15_000) s = Math.max(minAllowed, e - 15_000);
    }
    setStartMs(s);
    setEndMs(e);
    setActiveRangeTag(tag);
  };

  useEffect(() => {
    if (!open) return;
    setFormat(initialFormat);
    setTitle(initialCustomTitle);
    setSections({
      summary: initialSections.summary !== false,
      config: initialSections.config !== false,
      env: initialSections.env !== false,
      steps: initialSections.steps !== false,
      charts: initialSections.charts !== false,
      generators: initialSections.generators !== false,
    });
    setExcludedCharts([...initialExcludedCharts]);
    setSelectedCategories([]);
    setChartSearch('');
    setTimeAxis(initialTimeAxis);
    setWarmup(initialWarmup);
    setSortBy(initialSortBy);
    setSortDir(initialSortDir);

    let initS = effBaseStart + initialStartOffsetSec * 1000;
    let initE = effBaseEnd + initialEndOffsetSec * 1000;
    let initTag = initialStartOffsetSec === 0 && initialEndOffsetSec === 0 ? 'full' : 'saved';
    if (initialCustomRangeMs && initialCustomRangeMs.toMs > initialCustomRangeMs.fromMs) {
      initS = initialCustomRangeMs.fromMs;
      initE = initialCustomRangeMs.toMs;
      initTag = 'zoom';
    }
    if (initE - initS < 15_000) initE = initS + 15_000;
    setStartMs(initS);
    setEndMs(initE);
    setActiveRangeTag(initTag);
    mdAbortRef.current?.abort();
    const normalizedSections = {
      summary: initialSections.summary !== false,
      config: initialSections.config !== false,
      env: initialSections.env !== false,
      steps: initialSections.steps !== false,
      charts: initialSections.charts !== false,
      generators: initialSections.generators !== false,
    };
    if (initialFormat === 'html') {
      const firstUrl = buildExportUrlFor('html', {
        customTitle: initialCustomTitle,
        sections: normalizedSections,
        excludedCharts: initialExcludedCharts,
        chartCategories: [],
        timeAxis: initialTimeAxis,
        warmup: initialWarmup,
        sortBy: initialSortBy,
        sortDir: initialSortDir,
        startMs: initS,
        endMs: initE,
      });
      setPreviewSrc(firstUrl);
      setPreviewLoading(true);
      setAppliedPreviewSig(
        JSON.stringify({
          t: initialCustomTitle.trim(),
          sec: normalizedSections,
          ex: buildSortedKey(initialExcludedCharts),
          cat: '',
          ta: initialTimeAxis,
          w: initialWarmup,
          sb: initialSortBy,
          sd: initialSortDir,
          s: Math.round(initS / 1000),
          e: Math.round(initE / 1000),
        })
      );
    } else {
      setPreviewSrc('');
      setPreviewLoading(false);
      setAppliedPreviewSig('');
    }
    setMdPreviewText('');
    setExportError(null);
    setMdCopiedFeedback(false);
    setDefaultsSavedFeedback(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const startOffsetSec = Math.round((startMs - effBaseStart) / 1000);
  const endOffsetSec = Math.round((endMs - effBaseEnd) / 1000);
  const windowDurationSec = Math.max(15, Math.round((endMs - startMs) / 1000));
  const isFullRange = Math.abs(startOffsetSec) <= 1 && Math.abs(endOffsetSec) <= 1;

  function buildExportUrlFor(
    targetFmt: ExportFormat,
    snap: ExportStudioStateSnapshot,
    extraParams?: Record<string, string>
  ): string {
    const qs = new URLSearchParams();
    if (extraParams) {
      Object.entries(extraParams).forEach(([k, v]) => qs.set(k, v));
    }
    const sOff = Math.round((snap.startMs - effBaseStart) / 1000);
    const eOff = Math.round((snap.endMs - effBaseEnd) / 1000);
    if (isLive && eOff < 0) {
      qs.set('startIso', new Date(snap.startMs).toISOString());
      qs.set('endIso', new Date(snap.endMs).toISOString());
    } else if (sOff !== 0 || eOff !== 0 || initialStartOffsetSec !== 0 || initialEndOffsetSec !== 0) {
      qs.set('fromOffset', String(sOff));
      qs.set('toOffset', String(eOff));
    }

    if (snap.customTitle.trim() !== initialCustomTitle.trim()) {
      qs.set('title', snap.customTitle.trim());
    }
    const activeSecs = SECTION_ITEMS.map((i) => i.key).filter((k) => snap.sections[k] !== false);
    qs.set('sections', activeSecs.join(','));

    if (targetFmt !== 'md') {
      if (snap.timeAxis) qs.set('time', snap.timeAxis);
      if (snap.warmup) qs.set('warmup', snap.warmup);
      if (snap.sortBy) qs.set('sort', snap.sortBy);
      if (snap.sortDir) qs.set('dir', snap.sortDir);
      qs.set('overrideExcluded', 'true');
      snap.excludedCharts.forEach((ch) => {
        if (ch) qs.append('excludeChart', ch);
      });
      snap.chartCategories.forEach((cat) => {
        if (cat) qs.append('chartCategory', cat);
      });
    }

    const base =
      targetFmt === 'md' ? `/api/v1/runs/${runId}/report.md` : `/runs/${runId}/report.${targetFmt}`;
    const q = qs.toString();
    return q ? `${base}?${q}` : base;
  }

  const currentSnap: ExportStudioStateSnapshot = {
    customTitle: title,
    sections,
    excludedCharts,
    chartCategories: selectedCategories,
    timeAxis,
    warmup,
    sortBy,
    sortDir,
    startMs,
    endMs,
  };

  const sortedExcludedKey = useMemo(() => buildSortedKey(excludedCharts), [excludedCharts]);
  const sortedCategoriesKey = useMemo(() => buildSortedKey(selectedCategories), [selectedCategories]);

  const currentPreviewSig = useMemo(
    () =>
      JSON.stringify({
        t: title.trim(),
        sec: sections,
        ex: sortedExcludedKey,
        cat: sortedCategoriesKey,
        ta: timeAxis,
        w: warmup,
        sb: sortBy,
        sd: sortDir,
        s: Math.round(startMs / 1000),
        e: Math.round(endMs / 1000),
      }),
    [title, sections, sortedExcludedKey, sortedCategoriesKey, timeAxis, warmup, sortBy, sortDir, startMs, endMs]
  );

  const previewStale = Boolean(appliedPreviewSig && currentPreviewSig !== appliedPreviewSig);

  const refreshPreview = async () => {
    if (format === 'md') {
      mdAbortRef.current?.abort();
      const ctrl = new AbortController();
      mdAbortRef.current = ctrl;
      setAppliedPreviewSig(currentPreviewSig);
      setPreviewLoading(true);
      try {
        const res = await fetch(buildExportUrlFor('md', currentSnap, { inline: 'true' }), {
          credentials: 'same-origin',
          headers: { Accept: 'text/markdown, text/plain, */*' },
          signal: ctrl.signal,
        });
        if (ctrl.signal.aborted) return;
        const txt = await res.text();
        if (ctrl.signal.aborted) return;
        if (!res.ok) {
          let errMsg = `Не удалось загрузить предпросмотр Markdown (HTTP ${res.status}).`;
          try {
            const parsed = JSON.parse(txt);
            if (parsed?.error) errMsg = String(parsed.error);
          } catch {
            if (txt.trim()) errMsg = txt.trim().slice(0, 280);
          }
          setMdPreviewText(errMsg);
        } else {
          setMdPreviewText(txt);
        }
      } catch (err: any) {
        if (ctrl.signal.aborted || err?.name === 'AbortError') return;
        setMdPreviewText('Не удалось загрузить предпросмотр Markdown.');
      } finally {
        if (mdAbortRef.current === ctrl) {
          setPreviewLoading(false);
        }
      }
      return;
    }
    mdAbortRef.current?.abort();
    if (format !== 'html') {
      setFormat('html');
      return;
    }
    setAppliedPreviewSig(currentPreviewSig);
    const nextUrl = buildExportUrlFor('html', currentSnap, { _pv: String(Date.now()) });
    setPreviewLoading(true);
    setPreviewSrc(nextUrl);
  };

  useEffect(() => {
    if (!open) return;
    if (format !== 'md') {
      mdAbortRef.current?.abort();
    }
    if (format === 'md' && !mdPreviewText) {
      void refreshPreview();
    } else if (format === 'html' && (!previewSrc || previewStale)) {
      void refreshPreview();
    } else if (format !== 'md' && format !== 'html') {
      setPreviewLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [format, open]);

  const recentPresets = useMemo(() => {
    const candidates: { tag: string; label: string; sec: number }[] = [
      { tag: 'last_5m', label: 'Последние 5 мин', sec: 300 },
      { tag: 'last_15m', label: '15 мин', sec: 900 },
      { tag: 'last_30m', label: '30 мин', sec: 1800 },
      { tag: 'last_1h', label: '1 ч', sec: 3600 },
      { tag: 'last_3h', label: '3 ч', sec: 10800 },
      { tag: 'last_6h', label: '6 ч', sec: 21600 },
    ];
    return candidates.filter((c) => c.sec < baseSpanSec - 30);
  }, [baseSpanSec]);

  const excludedSet = useMemo(() => new Set(excludedCharts), [excludedCharts]);
  const visibleChartsForChecklist = useMemo(() => {
    const q = chartSearch.trim().toLowerCase();
    return charts.filter((c) => {
      if (selectedCategories.length > 0 && !selectedCategories.includes(c.category || 'custom')) {
        return false;
      }
      if (q && !c.title.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [charts, selectedCategories, chartSearch]);

  const effectiveIncludedChartsCount = useMemo(() => {
    if (sections.charts === false) return 0;
    return charts.filter((c) => {
      if (selectedCategories.length > 0 && !selectedCategories.includes(c.category || 'custom')) return false;
      return !excludedSet.has(c.title);
    }).length;
  }, [charts, sections.charts, selectedCategories, excludedSet]);

  const stepBounds = useMemo(() => {
    const map = new Map<number, { stepS: number; stepE: number }>();
    for (const st of steps) {
      const stepS =
        stepHoldOnly && st.holdStartMs > 0
          ? st.holdStartMs
          : st.rampStartMs || st.holdStartMs;
      const rawStepE = st.holdEndMs > stepS ? st.holdEndMs : effBaseEnd;
      const stepE = isLive && rawStepE > effBaseEnd ? effBaseEnd : rawStepE;
      map.set(st.stepNo, { stepS, stepE });
    }
    return map;
  }, [steps, stepHoldOnly, effBaseEnd, isLive]);

  const coveredStepNos = useMemo(() => {
    const set = new Set<number>();
    if (sections.steps === false) return set;
    for (const st of steps) {
      const bounds = stepBounds.get(st.stepNo);
      if (!bounds) continue;
      const { stepS, stepE } = bounds;
      const dur = Math.max(0, stepE - stepS);
      const overlap = Math.min(stepE, endMs) - Math.max(stepS, startMs);
      const minOverlap = Math.min(5_000, Math.max(1_000, Math.round(dur * 0.25)));
      if (overlap >= minOverlap) {
        set.add(st.stepNo);
      }
    }
    return set;
  }, [steps, sections.steps, stepBounds, startMs, endMs]);

  const effectiveIncludedStepsCount = sections.steps === false ? 0 : coveredStepNos.size;
  const effectiveIncludedChartsForFormat =
    format === 'md' || sections.charts === false ? 0 : effectiveIncludedChartsCount;
  const visibleActiveSectionsCount = useMemo(
    () =>
      SECTION_ITEMS.filter((s) => !(format === 'md' && s.key === 'charts') && sections[s.key] !== false).length,
    [format, sections]
  );
  const isZeroStepsAndCharts =
    effectiveIncludedStepsCount === 0 && effectiveIncludedChartsForFormat === 0;

  const handleSelectAllSteps = () => {
    setSections((prev) => ({ ...prev, steps: true }));
    if (steps.length > 0 && coveredStepNos.size < steps.length) {
      let minS = effBaseStart;
      let maxE = effBaseEnd;
      for (const { stepS, stepE } of stepBounds.values()) {
        if (stepS > 0 && stepS < minS) minS = stepS;
        if (stepE > maxE) maxE = stepE;
      }
      setClampedRange(minS, maxE, 'full');
    }
  };

  const handleClearAllSteps = () => {
    setSections((prev) => ({ ...prev, steps: false }));
  };

  const handleSelectVisibleCharts = () => {
    setSections((prev) => (prev.charts === false ? { ...prev, charts: true } : prev));
    if (visibleChartsForChecklist.length === charts.length) {
      setExcludedCharts([]);
      return;
    }
    const visibleTitles = new Set(visibleChartsForChecklist.map((c) => c.title));
    setExcludedCharts((prev) => prev.filter((t) => !visibleTitles.has(t)));
  };

  const handleClearVisibleCharts = () => {
    if (visibleChartsForChecklist.length === charts.length) {
      setExcludedCharts(charts.map((c) => c.title));
      return;
    }
    const visibleTitles = visibleChartsForChecklist.map((c) => c.title);
    setExcludedCharts((prev) => Array.from(new Set([...prev, ...visibleTitles])));
  };

  const handleRestoreStepsAndCharts = () => {
    setSections((prev) => ({
      ...prev,
      summary: prev.summary === false && visibleActiveSectionsCount === 0 ? true : prev.summary,
      steps: true,
      charts: true,
    }));
    setExcludedCharts([]);
    setSelectedCategories([]);
    if (steps.length > 0 && coveredStepNos.size === 0) {
      setClampedRange(effBaseStart, effBaseEnd, 'full');
    }
  };

  // Позиции на мини-шкале времени прогона
  const marginMs = Math.max(60_000, Math.round((effBaseEnd - effBaseStart) * 0.08));
  const trackMinMs = Math.min(effBaseStart - marginMs, startMs - 30_000);
  const trackMaxMs = Math.max(effBaseEnd + marginMs, endMs + 30_000);
  const trackSpanMs = Math.max(30_000, trackMaxMs - trackMinMs);
  const pctOfMs = (ms: number) => Math.max(0, Math.min(100, ((ms - trackMinMs) / trackSpanMs) * 100));

  const activeFormatMeta = FORMAT_CARDS.find((f) => f.id === format) || FORMAT_CARDS[0];

  const handlePrimaryDownload = async () => {
    if (visibleActiveSectionsCount === 0) {
      setExportError('Выберите хотя бы один раздел отчёта перед скачиванием.');
      return;
    }
    setExportError(null);
    try {
      if (format === 'html') {
        await onDownloadUrl(buildExportUrlFor('html', currentSnap, { download: 'true' }), 'HTML');
      } else if (format === 'md') {
        await onDownloadUrl(buildExportUrlFor('md', currentSnap), 'Markdown');
      } else if (format === 'pdf') {
        await onDownloadUrl(buildExportUrlFor('pdf', currentSnap), 'PDF');
      } else {
        await onDownloadUrl(buildExportUrlFor('docx', currentSnap), 'Word');
      }
    } catch (err: any) {
      setExportError(err?.message || 'Не удалось сформировать или скачать отчёт.');
    }
  };

  const handleCopyMarkdown = async () => {
    if (visibleActiveSectionsCount === 0) {
      setExportError('Выберите хотя бы один раздел отчёта перед копированием.');
      return;
    }
    setExportError(null);
    try {
      await onCopyMarkdownUrl(buildExportUrlFor('md', currentSnap, { inline: 'true' }));
      setMdCopiedFeedback(true);
      if (mdCopyTimerRef.current != null) window.clearTimeout(mdCopyTimerRef.current);
      mdCopyTimerRef.current = window.setTimeout(() => setMdCopiedFeedback(false), 2200);
    } catch (err: any) {
      setExportError(err?.message || 'Не удалось скопировать Markdown-отчёт.');
    }
  };

  const handleSaveDefaults = async () => {
    setExportError(null);
    try {
      await onSaveAsRunDefaults({
        customTitle: title.trim(),
        sections,
        excludedCharts,
        timeAxis,
        warmup,
        sortBy,
        sortDir,
        startOffsetSec,
        endOffsetSec: isLive && endOffsetSec < 0 ? 0 : endOffsetSec,
      });
      setDefaultsSavedFeedback(true);
      if (saveTimerRef.current != null) window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => setDefaultsSavedFeedback(false), 2200);
    } catch (err: any) {
      setExportError(err?.message || 'Не удалось сохранить настройки отчёта по умолчанию.');
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      maxWidth="max-w-7xl"
      title={
        <div className="flex flex-wrap items-center gap-2">
          <FileSpreadsheet className="h-4 w-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
          <span className="tabular-nums">Мастер выгрузки отчёта · Запуск #{runId}</span>
          {isLive && (
            <Badge variant="info" dot pulse className="font-medium">
              онлайн-срез
            </Badge>
          )}
        </div>
      }
      footer={
        <div className="w-full space-y-2">
          {exportError && (
            <div
              role="alert"
              className="flex items-start justify-between gap-2 rounded-lg border border-rose-300 dark:border-rose-500/50 bg-rose-50 dark:bg-rose-950/45 px-3 py-2 text-xs text-rose-800 dark:text-rose-200"
            >
              <div className="flex items-start gap-2 min-w-0">
                <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                <span className="break-words">{exportError}</span>
              </div>
              <button
                type="button"
                onClick={() => setExportError(null)}
                aria-label="Скрыть сообщение об ошибке"
                className="rounded p-0.5 text-rose-500 hover:bg-rose-100 dark:hover:bg-rose-900/50 cursor-pointer shrink-0"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          <div className="w-full flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  onApplyWindowToScreen(startOffsetSec, endOffsetSec);
                }}
                title="Применить выбранный временной диапазон к таблицам ступеней и графикам на экране результатов"
              >
                <Clock className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                Применить окно к экрану
              </Button>

              {canEdit && (
                <Button
                  variant="outline"
                  size="sm"
                  loading={savingDefaults}
                  onClick={() => void handleSaveDefaults()}
                  title="Сохранить заголовок, состав разделов, скрытые графики и границы в карточку этого запуска"
                >
                  {defaultsSavedFeedback ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                      Сохранено
                    </>
                  ) : (
                    <>
                      <Save className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                      Сохранить по умолчанию
                    </>
                  )}
                </Button>
              )}

              {isZeroStepsAndCharts && (
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-700 dark:text-amber-300 tabular-nums">
                  <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                  <span>0 ступеней и 0 графиков</span>
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2 ml-auto">
              <Button variant="ghost" size="sm" onClick={onClose}>
                Закрыть
              </Button>

              {format === 'md' && (
                <Button
                  variant="outline"
                  size="sm"
                  loading={copyingMd}
                  disabled={visibleActiveSectionsCount === 0}
                  onClick={() => void handleCopyMarkdown()}
                >
                  {mdCopiedFeedback ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                      Скопировано
                    </>
                  ) : (
                    <>
                      <ClipboardCheck className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                      Скопировать в буфер
                    </>
                  )}
                </Button>
              )}

              <Button
                variant="primary"
                size="md"
                loading={Boolean(exportingFormat)}
                disabled={visibleActiveSectionsCount === 0}
                title={
                  visibleActiveSectionsCount === 0
                    ? 'Выберите хотя бы один раздел в шаге «3. Состав и ступени»'
                    : undefined
                }
                onClick={() => void handlePrimaryDownload()}
                className="px-5 font-semibold shadow-sm"
              >
                <Download className="h-4 w-4" />
                {exportingFormat
                  ? `Формируем ${exportingFormat}…`
                  : `Скачать ${activeFormatMeta.title} (${activeFormatMeta.ext})`}
              </Button>
            </div>
          </div>
        </div>
      }
    >
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3.5 items-start text-xs">
        {/* ==================== ЛЕВАЯ КОЛОНКА: КОНСТРУКТОР ОТЧЁТА ==================== */}
        <div className="lg:col-span-5 space-y-2.5 max-h-[68vh] overflow-y-auto pr-1">
          {/* ШАГ 1: ФОРМАТ И ЗАГОЛОВОК */}
          <div className="rounded-xl border border-slate-200 dark:border-[#243047] bg-slate-50/50 dark:bg-[#131a28] p-2.5 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-300 flex items-center gap-1.5">
                <span className="inline-flex h-4 w-4 items-center justify-center rounded bg-slate-200/90 dark:bg-[#1e283d] text-[10px] font-bold text-slate-700 dark:text-slate-200 tabular-nums">
                  1
                </span>
                Формат
              </span>
              <span className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                {activeFormatMeta.title} ({activeFormatMeta.ext})
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
              {FORMAT_CARDS.map((f) => {
                const Icon = f.icon;
                const active = format === f.id;
                return (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => {
                      setExportError(null);
                      setFormat(f.id);
                    }}
                    className={`flex flex-col gap-0.5 rounded-lg border px-2.5 py-1.5 text-left transition-colors cursor-pointer ${
                      active
                        ? 'border-indigo-500 bg-white dark:bg-[#1b2538] ring-1 ring-indigo-500/40'
                        : 'border-slate-200 dark:border-[#243047] bg-white dark:bg-[#0e1420] hover:border-slate-300 dark:hover:border-[#354668]'
                    }`}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <Icon className={`h-3.5 w-3.5 shrink-0 ${f.accent}`} />
                      <span className="font-semibold text-slate-900 dark:text-slate-100 truncate">{f.title}</span>
                    </div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400 truncate">{f.desc}</div>
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-2">
              <Input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void refreshPreview();
                  }
                }}
                placeholder={defaultTitle}
                aria-label="Заголовок отчёта"
                className="h-7.5 text-xs bg-white dark:bg-[#0e1420]"
              />
              {title.trim() && (
                <button
                  type="button"
                  onClick={() => setTitle('')}
                  className="text-[11px] text-slate-500 hover:text-indigo-600 dark:text-slate-400 dark:hover:text-indigo-400 whitespace-nowrap cursor-pointer"
                >
                  Сброс
                </button>
              )}
            </div>
          </div>

          {/* ШАГ 2: ВРЕМЕННОЙ ДИАПАЗОН */}
          <div className="rounded-xl border border-slate-200 dark:border-[#243047] bg-slate-50/50 dark:bg-[#131a28] p-2.5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-300 flex items-center gap-1.5">
                <span className="inline-flex h-4 w-4 items-center justify-center rounded bg-slate-200/90 dark:bg-[#1e283d] text-[10px] font-bold text-slate-700 dark:text-slate-200 tabular-nums">
                  2
                </span>
                Временное окно
              </span>
              <Badge variant={isFullRange ? 'default' : 'info'} className="tabular-nums">
                {isFullRange ? `Весь тест · ${fmtHumanSpan(windowDurationSec)}` : fmtHumanSpan(windowDurationSec)}
              </Badge>
            </div>

            {/* Наглядная мини-шкала прогона */}
            <div className="rounded-lg border border-slate-200 dark:border-[#243047] bg-white dark:bg-[#0e1420] px-2.5 py-1.5 space-y-1">
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-mono font-semibold text-slate-800 dark:text-slate-100 tabular-nums">
                  {fmtHumanRange(startMs, endMs)}
                </span>
                {!isFullRange && (
                  <button
                    type="button"
                    onClick={() => setClampedRange(effBaseStart, effBaseEnd, 'full')}
                    className="inline-flex items-center gap-1 text-[11px] text-slate-500 hover:text-indigo-600 dark:text-slate-400 dark:hover:text-indigo-400 cursor-pointer"
                  >
                    <RotateCcw className="h-3 w-3" />
                    Весь прогон
                  </button>
                )}
              </div>
              <div className="relative h-2 w-full rounded-full bg-slate-200/80 dark:bg-slate-800 overflow-hidden">
                <div
                  className="absolute top-0 bottom-0 bg-slate-300/80 dark:bg-slate-700"
                  style={{
                    left: `${pctOfMs(effBaseStart)}%`,
                    width: `${Math.max(0.5, pctOfMs(effBaseEnd) - pctOfMs(effBaseStart))}%`,
                  }}
                />
                {warmupSec > 0 && (
                  <div
                    className="absolute top-0 bottom-0 bg-amber-400/55"
                    style={{
                      left: `${pctOfMs(effBaseStart)}%`,
                      width: `${Math.max(0.5, pctOfMs(Math.min(effBaseEnd, effBaseStart + warmupSec * 1000)) - pctOfMs(effBaseStart))}%`,
                    }}
                    title={`Прогрев (${fmtHumanSpan(warmupSec)})`}
                  />
                )}
                {steps.map((st) => (
                  <div
                    key={st.stepNo}
                    className="absolute top-0 bottom-0 border-l border-slate-500/45"
                    style={{ left: `${pctOfMs(st.holdStartMs || st.rampStartMs)}%` }}
                  />
                ))}
                <div
                  className="absolute top-0 bottom-0 bg-indigo-600 dark:bg-indigo-500 rounded-full transition-all"
                  style={{
                    left: `${pctOfMs(startMs)}%`,
                    width: `${Math.max(1, pctOfMs(endMs) - pctOfMs(startMs))}%`,
                  }}
                />
              </div>
            </div>

            {/* Быстрые пресеты в 1 клик */}
            <div className="flex flex-wrap items-center gap-1">
              <button
                type="button"
                onClick={() => setClampedRange(effBaseStart, effBaseEnd, 'full')}
                className={`px-2 py-0.5 rounded-md border text-[11px] font-medium cursor-pointer transition-colors ${
                  activeRangeTag === 'full' || isFullRange
                    ? 'border-indigo-500 bg-indigo-600 text-white'
                    : 'border-slate-200 dark:border-[#243047] bg-white dark:bg-[#0e1420] text-slate-700 dark:text-slate-200 hover:border-indigo-400'
                }`}
              >
                Весь прогон
              </button>

              {warmupSec > 0 && warmupSec < baseSpanSec - 15 && (
                <button
                  type="button"
                  onClick={() => setClampedRange(effBaseStart + warmupSec * 1000, effBaseEnd, 'skip_warmup')}
                  className={`px-2 py-0.5 rounded-md border text-[11px] font-medium cursor-pointer transition-colors ${
                    activeRangeTag === 'skip_warmup'
                      ? 'border-indigo-500 bg-indigo-600 text-white'
                      : 'border-slate-200 dark:border-[#243047] bg-white dark:bg-[#0e1420] text-slate-700 dark:text-slate-200 hover:border-indigo-400'
                  }`}
                >
                  Без прогрева
                </button>
              )}

              {zoomedChartRangeMs && zoomedChartRangeMs.toMs > zoomedChartRangeMs.fromMs && (
                <button
                  type="button"
                  onClick={() =>
                    setClampedRange(zoomedChartRangeMs.fromMs, zoomedChartRangeMs.toMs, 'zoom')
                  }
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-medium tabular-nums cursor-pointer transition-colors ${
                    activeRangeTag === 'zoom'
                      ? 'border-indigo-500 bg-indigo-600 text-white'
                      : 'border-indigo-400/60 dark:border-indigo-500/50 bg-white dark:bg-[#0e1420] text-indigo-700 dark:text-indigo-300 hover:border-indigo-500'
                  }`}
                >
                  <Sparkles className="h-3 w-3 shrink-0" />
                  <span>Участок ({fmtHumanRange(zoomedChartRangeMs.fromMs, zoomedChartRangeMs.toMs)})</span>
                </button>
              )}

              {recentPresets.map((p) => (
                <button
                  key={p.tag}
                  type="button"
                  onClick={() => setClampedRange(effBaseEnd - p.sec * 1000, effBaseEnd, p.tag)}
                  className={`px-2 py-0.5 rounded-md border text-[11px] font-medium tabular-nums cursor-pointer transition-colors ${
                    activeRangeTag === p.tag
                      ? 'border-indigo-500 bg-indigo-600 text-white'
                      : 'border-slate-200 dark:border-[#243047] bg-white dark:bg-[#0e1420] text-slate-700 dark:text-slate-200 hover:border-indigo-400'
                  }`}
                >
                  {p.label}
                </button>
              ))}

              <button
                type="button"
                onClick={() => setClampedRange(effBaseStart - 300_000, effBaseEnd + 300_000, 'padding_5m')}
                className={`px-2 py-0.5 rounded-md border text-[11px] font-medium tabular-nums cursor-pointer transition-colors ${
                  activeRangeTag === 'padding_5m'
                    ? 'border-indigo-500 bg-indigo-600 text-white'
                    : 'border-slate-200 dark:border-[#243047] bg-white dark:bg-[#0e1420] text-slate-700 dark:text-slate-200 hover:border-indigo-400'
                }`}
                title="Добавить 5 минут до старта и 5 минут после окончания прогона для отображения фона"
              >
                Фон ±5 мин
              </button>
            </div>

            {/* Выбор по ступеням нагрузки */}
            {steps.length > 0 && (
              <div className="pt-1.5 border-t border-slate-200/80 dark:border-[#243047] space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-slate-600 dark:text-slate-300 flex items-center gap-1 tabular-nums">
                    <Layers className="h-3 w-3 text-indigo-500" />
                    <span>
                      Ступени ({effectiveIncludedStepsCount}/{steps.length}):
                    </span>
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="inline-flex items-center gap-1.5 text-[11px]">
                      <button
                        type="button"
                        onClick={handleSelectAllSteps}
                        className="text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer font-medium"
                      >
                        Выбрать все
                      </button>
                      <span className="text-slate-300 dark:text-slate-600">·</span>
                      <button
                        type="button"
                        onClick={handleClearAllSteps}
                        className="text-slate-500 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 hover:underline cursor-pointer"
                      >
                        Снять все
                      </button>
                    </div>
                    <Switch
                      checked={stepHoldOnly}
                      onChange={(next) => {
                        setStepHoldOnly(next);
                        if (activeRangeTag.startsWith('step:')) {
                          const no = Number(activeRangeTag.slice(5));
                          const st = steps.find((x) => x.stepNo === no);
                          if (st) {
                            const s = next && st.holdStartMs > 0 ? st.holdStartMs : st.rampStartMs || st.holdStartMs;
                            const e = st.holdEndMs > s ? Math.min(st.holdEndMs, effBaseEnd) : effBaseEnd;
                            setClampedRange(s, e, `step:${no}`);
                          }
                        }
                      }}
                      label={<span className="text-[11px]">Только плато</span>}
                    />
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  {steps.map((st) => {
                    const tag = `step:${st.stepNo}`;
                    const exactSingle = activeRangeTag === tag && sections.steps !== false;
                    const covered = coveredStepNos.has(st.stepNo);
                    const bounds = stepBounds.get(st.stepNo);
                    const stepS = bounds?.stepS ?? (st.rampStartMs || st.holdStartMs);
                    const stepE = bounds?.stepE ?? effBaseEnd;
                    const stepDurSec = Math.max(0, Math.round((stepE - stepS) / 1000));
                    return (
                      <button
                        key={st.stepNo}
                        type="button"
                        title={`${st.label}: ${fmtHumanRange(stepS, stepE)} (${fmtHumanSpan(stepDurSec)}) · Клик — одна ступень, Shift+клик — расширить диапазон`}
                        onClick={(e) => {
                          setSections((prev) => (prev.steps === false ? { ...prev, steps: true } : prev));
                          if ((e.shiftKey || e.ctrlKey || e.metaKey) && sections.steps !== false && coveredStepNos.size > 0) {
                            setClampedRange(Math.min(startMs, stepS), Math.max(endMs, stepE), 'steps_range');
                          } else {
                            setClampedRange(stepS, stepE, tag);
                          }
                        }}
                        className={`px-2 py-0.5 rounded-md border text-[11px] font-medium tabular-nums cursor-pointer transition-colors ${
                          exactSingle
                            ? 'border-indigo-500 bg-indigo-600 text-white'
                            : covered
                              ? 'border-indigo-400/70 dark:border-indigo-500/50 bg-indigo-50/80 dark:bg-indigo-500/20 text-indigo-800 dark:text-indigo-200'
                              : 'border-slate-200 dark:border-[#243047] bg-white dark:bg-[#0e1420] text-slate-600 dark:text-slate-400 hover:border-indigo-400'
                        }`}
                      >
                        С{st.stepNo}
                        {st.levelPct != null ? ` ${Math.round(st.levelPct)}%` : ''}
                        {stepDurSec > 0 ? ` · ${fmtHumanSpan(stepDurSec)}` : ''}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Точные поля От / До с кнопками быстрой подстройки */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1.5 border-t border-slate-200/80 dark:border-[#243047]">
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="font-medium text-slate-600 dark:text-slate-300">От</span>
                  {startOffsetSec !== 0 && (
                    <button
                      type="button"
                      onClick={() => setClampedRange(effBaseStart, endMs, 'custom')}
                      className="text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                    >
                      К старту
                    </button>
                  )}
                </div>
                <input
                  type="datetime-local"
                  step={1}
                  value={toDatetimeLocal(startMs)}
                  onChange={(e) => {
                    const ms = fromDatetimeLocal(e.target.value);
                    if (ms != null) setClampedRange(ms, endMs, 'custom');
                  }}
                  className="h-7.5 w-full rounded-lg border border-slate-200 dark:border-[#243047] bg-white dark:bg-[#0e1420] px-2 text-[11px] font-mono tabular-nums text-slate-900 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
                <div className="flex items-center gap-1">
                  {([-300, -60, 60, 300] as const).map((d) => (
                    <button
                      key={d}
                      type="button"
                      onClick={() => setClampedRange(startMs + d * 1000, endMs, 'custom')}
                      className="flex-1 py-0.5 rounded border border-slate-200 dark:border-[#243047] bg-white dark:bg-[#0e1420] hover:border-indigo-400 text-[10px] font-mono tabular-nums cursor-pointer"
                    >
                      {d > 0 ? `+${d / 60}м` : `−${Math.abs(d) / 60}м`}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="font-medium text-slate-600 dark:text-slate-300">
                    До ({isLive ? 'срез' : 'конец'})
                  </span>
                  {endOffsetSec !== 0 && (
                    <button
                      type="button"
                      onClick={() => setClampedRange(startMs, effBaseEnd, 'custom')}
                      className="text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                    >
                      {isLive ? 'К текущему' : 'К финишу'}
                    </button>
                  )}
                </div>
                <input
                  type="datetime-local"
                  step={1}
                  value={toDatetimeLocal(endMs)}
                  onChange={(e) => {
                    const ms = fromDatetimeLocal(e.target.value);
                    if (ms != null) setClampedRange(startMs, ms, 'custom');
                  }}
                  className="h-7.5 w-full rounded-lg border border-slate-200 dark:border-[#243047] bg-white dark:bg-[#0e1420] px-2 text-[11px] font-mono tabular-nums text-slate-900 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
                <div className="flex items-center gap-1">
                  {([-300, -60, 60, 300] as const).map((d) => (
                    <button
                      key={d}
                      type="button"
                      onClick={() => setClampedRange(startMs, endMs + d * 1000, 'custom')}
                      className="flex-1 py-0.5 rounded border border-slate-200 dark:border-[#243047] bg-white dark:bg-[#0e1420] hover:border-indigo-400 text-[10px] font-mono tabular-nums cursor-pointer"
                    >
                      {d > 0 ? `+${d / 60}м` : `−${Math.abs(d) / 60}м`}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>

          {/* ШАГ 3: РАЗДЕЛЫ И ГРАФИКИ */}
          <div className="rounded-xl border border-slate-200 dark:border-[#243047] bg-slate-50/50 dark:bg-[#131a28] p-2.5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-300 flex items-center gap-1.5">
                <span className="inline-flex h-4 w-4 items-center justify-center rounded bg-slate-200/90 dark:bg-[#1e283d] text-[10px] font-bold text-slate-700 dark:text-slate-200 tabular-nums">
                  3
                </span>
                Состав и ступени
              </span>
              <div className="flex items-center gap-1.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => {
                    const next: Record<string, boolean> = {};
                    SECTION_ITEMS.forEach((s) => {
                      next[s.key] = true;
                    });
                    setSections(next);
                  }}
                  className="text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer font-medium"
                >
                  Выбрать все
                </button>
                <span className="text-slate-300 dark:text-slate-600">·</span>
                <button
                  type="button"
                  onClick={() => {
                    const next: Record<string, boolean> = {};
                    SECTION_ITEMS.forEach((s) => {
                      next[s.key] = s.key === 'summary' || s.key === 'steps';
                    });
                    setSections(next);
                  }}
                  className="text-slate-600 dark:text-slate-300 hover:text-indigo-600 dark:hover:text-indigo-400 hover:underline cursor-pointer"
                >
                  Только сводка
                </button>
                <span className="text-slate-300 dark:text-slate-600">·</span>
                <button
                  type="button"
                  onClick={() => {
                    const next: Record<string, boolean> = {};
                    SECTION_ITEMS.forEach((s) => {
                      next[s.key] = false;
                    });
                    setSections(next);
                  }}
                  className="text-slate-500 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 hover:underline cursor-pointer"
                >
                  Снять все
                </button>
              </div>
            </div>

            {isZeroStepsAndCharts && (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 dark:border-amber-500/50 bg-amber-50/90 dark:bg-amber-950/40 px-2.5 py-2 text-[11px] text-amber-900 dark:text-amber-200"
              >
                <div className="flex items-start gap-1.5 min-w-0 flex-1">
                  <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                  <span>
                    {visibleActiveSectionsCount === 0
                      ? 'Не выбран ни один раздел отчёта — включите хотя бы один раздел перед выгрузкой.'
                      : 'Выбрано 0 ступеней и 0 графиков: в отчёт не попадут таблицы SLA по ступеням и графики метрик.'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={handleRestoreStepsAndCharts}
                  className="rounded-md border border-amber-400 dark:border-amber-500/60 bg-white dark:bg-[#182032] px-2 py-0.5 text-[11px] font-semibold text-amber-900 dark:text-amber-200 hover:bg-amber-100/70 dark:hover:bg-amber-900/40 cursor-pointer shrink-0"
                >
                  Включить ступени и графики
                </button>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1">
              {SECTION_ITEMS.map((sec) => {
                if (format === 'md' && sec.key === 'charts') return null;
                const checked = sections[sec.key] !== false;
                return (
                  <label
                    key={sec.key}
                    title={sec.hint}
                    className={`flex items-center gap-2 rounded-lg border px-2 py-1 text-[11px] cursor-pointer transition-colors ${
                      checked
                        ? 'border-indigo-500/60 dark:border-indigo-400/50 bg-white dark:bg-[#1b2538] text-slate-900 dark:text-slate-100 font-medium'
                        : 'border-slate-200 dark:border-[#243047] bg-slate-100/60 dark:bg-[#0e1420] text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setSections((prev) => ({
                          ...prev,
                          [sec.key]: prev[sec.key] === false,
                        }))
                      }
                      className="accent-indigo-600"
                    />
                    <span className="truncate tabular-nums">
                      {sec.key === 'charts' && charts.length > 0
                        ? `Графики (${effectiveIncludedChartsCount}/${charts.length})`
                        : sec.key === 'steps' && steps.length > 0
                          ? `Ступени и SLA (${effectiveIncludedStepsCount}/${steps.length})`
                          : sec.label}
                    </span>
                  </label>
                );
              })}
            </div>

            {format !== 'md' && sections.charts !== false && (
              <div className="pt-1.5 border-t border-slate-200/80 dark:border-[#243047] space-y-2">
                {/* Фильтр категорий графиков */}
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
                    <span className="text-slate-600 dark:text-slate-300 font-medium flex items-center gap-1">
                      <BarChart3 className="h-3 w-3 text-indigo-500" />
                      Графики отчёта:
                    </span>
                    {charts.length > 0 && (
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={handleSelectVisibleCharts}
                          className="text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer font-medium"
                        >
                          Выбрать все
                        </button>
                        <span className="text-slate-300 dark:text-slate-600">·</span>
                        <button
                          type="button"
                          onClick={handleClearVisibleCharts}
                          className="text-slate-500 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 hover:underline cursor-pointer"
                        >
                          Снять все
                        </button>
                        <span className="text-slate-300 dark:text-slate-600">·</span>
                        <button
                          type="button"
                          onClick={() => setChartsListOpen((v) => !v)}
                          className="text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer font-medium tabular-nums"
                        >
                          {chartsListOpen ? 'Свернуть' : `Поштучно (${effectiveIncludedChartsCount}/${charts.length})`}
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setSelectedCategories([])}
                      className={`px-2 py-0.5 rounded-md border text-[11px] font-medium cursor-pointer ${
                        selectedCategories.length === 0
                          ? 'border-indigo-500 bg-indigo-600 text-white'
                          : 'border-slate-200 dark:border-[#243047] bg-white dark:bg-[#0e1420] text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      Все
                    </button>
                    {CATEGORY_ITEMS.map((cat) => {
                      const active = selectedCategories.includes(cat.key);
                      return (
                        <button
                          key={cat.key}
                          type="button"
                          onClick={() =>
                            setSelectedCategories((prev) =>
                              prev.includes(cat.key) ? prev.filter((x) => x !== cat.key) : [...prev, cat.key]
                            )
                          }
                          className={`px-2 py-0.5 rounded-md border text-[11px] font-medium cursor-pointer ${
                            active
                              ? 'border-indigo-500 bg-indigo-600 text-white'
                              : 'border-slate-200 dark:border-[#243047] bg-white dark:bg-[#0e1420] text-slate-600 dark:text-slate-300'
                          }`}
                        >
                          {cat.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Поштучный выбор графиков */}
                {chartsListOpen && charts.length > 0 && (
                  <div className="rounded-lg border border-slate-200 dark:border-[#243047] bg-white dark:bg-[#0e1420] p-2 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <div className="relative flex-1 min-w-[160px]">
                        <Search className="h-3 w-3 text-slate-400 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <input
                          type="text"
                          value={chartSearch}
                          onChange={(e) => setChartSearch(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape' && chartSearch) {
                              e.preventDefault();
                              e.stopPropagation();
                              setChartSearch('');
                            }
                          }}
                          placeholder="Фильтр по названию графика…"
                          className="h-7 w-full rounded-md border border-slate-200 dark:border-[#243047] bg-slate-50 dark:bg-[#0a0e16] pl-6 pr-6 text-[11px] text-slate-900 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
                        />
                        {chartSearch && (
                          <button
                            type="button"
                            onClick={() => setChartSearch('')}
                            aria-label="Очистить фильтр графиков"
                            className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={handleSelectVisibleCharts}
                        className="px-2 py-1 rounded border border-slate-200 dark:border-[#243047] text-[10px] font-medium hover:border-indigo-400 cursor-pointer"
                      >
                        Выбрать все
                      </button>
                      <button
                        type="button"
                        onClick={handleClearVisibleCharts}
                        className="px-2 py-1 rounded border border-slate-200 dark:border-[#243047] text-[10px] font-medium hover:border-indigo-400 cursor-pointer"
                      >
                        Снять все
                      </button>
                    </div>
                    {visibleChartsForChecklist.length === 0 ? (
                      <div className="py-3 text-center text-[11px] text-slate-400">
                        Графики по фильтру не найдены
                      </div>
                    ) : (
                      <div className="max-h-32 overflow-y-auto divide-y divide-slate-100 dark:divide-[#1e283c]">
                        {visibleChartsForChecklist.map((ch) => {
                          const inc = !excludedSet.has(ch.title);
                          return (
                            <label
                              key={ch.title}
                              className="flex items-center gap-2 py-1 px-1 hover:bg-slate-50 dark:hover:bg-[#182235] cursor-pointer text-[11px]"
                            >
                              <input
                                type="checkbox"
                                checked={inc}
                                onChange={() =>
                                  setExcludedCharts((prev) =>
                                    prev.includes(ch.title)
                                      ? prev.filter((t) => t !== ch.title)
                                      : [...prev, ch.title]
                                  )
                                }
                                className="accent-indigo-600"
                              />
                              <span className="truncate flex-1" title={ch.title}>
                                {ch.title}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                {/* Ось времени, прогрев и сортировка легенды */}
                <div className="grid grid-cols-3 gap-1.5">
                  <div>
                    <label className="block text-[10px] text-slate-500 dark:text-slate-400 mb-0.5">Ось времени</label>
                    <Select
                      value={timeAxis}
                      onChange={(e) => setTimeAxis(e.target.value as any)}
                      className="h-7 text-[11px] px-2 py-0.5"
                    >
                      <option value="">По умолч.</option>
                      <option value="abs">Часы ЧЧ:ММ</option>
                      <option value="rel">Минуты от 0</option>
                    </Select>
                  </div>
                  <div>
                    <label className="block text-[10px] text-slate-500 dark:text-slate-400 mb-0.5">Прогрев</label>
                    <Select
                      value={warmup}
                      onChange={(e) => setWarmup(e.target.value as any)}
                      className="h-7 text-[11px] px-2 py-0.5"
                    >
                      <option value="">По умолч.</option>
                      <option value="skip">Скрыть</option>
                      <option value="include">Показать</option>
                    </Select>
                  </div>
                  <div>
                    <label className="block text-[10px] text-slate-500 dark:text-slate-400 mb-0.5">Легенда серий</label>
                    <Select
                      value={sortBy ? `${sortBy}:${sortDir || 'DESC'}` : ''}
                      onChange={(e) => {
                        const v = e.target.value;
                        if (!v) {
                          setSortBy('');
                          setSortDir('');
                        } else {
                          const [sb, sd] = v.split(':');
                          setSortBy(sb as any);
                          setSortDir((sd || 'DESC') as any);
                        }
                      }}
                      className="h-7 text-[11px] px-2 py-0.5"
                    >
                      <option value="">По умолч.</option>
                      <option value="MAX:DESC">Пик ↓</option>
                      <option value="MEAN:DESC">Среднее ↓</option>
                      <option value="LAST:DESC">Последнее ↓</option>
                      <option value="NONE:DESC">Без сорт.</option>
                    </Select>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* ==================== ПРАВАЯ КОЛОНКА: ЖИВОЙ ПРЕДПРОСМОТР ==================== */}
        <div className="lg:col-span-7 flex flex-col rounded-xl border border-slate-200 dark:border-[#243047] bg-slate-50/70 dark:bg-[#131a28] overflow-hidden h-[68vh]">
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b border-slate-200 dark:border-[#243047] bg-white dark:bg-[#131a28]">
            <div className="flex items-center gap-2 min-w-0">
              <Eye className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-700 dark:text-slate-200">
                Предпросмотр
              </span>
              <span className="hidden sm:inline font-mono text-[11px] text-slate-400 dark:text-slate-500 tabular-nums truncate">
                {fmtHumanRange(startMs, endMs)}
              </span>
              {previewStale && (
                <Badge variant="warning">изменено</Badge>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                variant={previewStale ? 'primary' : 'outline'}
                size="xs"
                loading={previewLoading}
                onClick={() => void refreshPreview()}
              >
                <RefreshCw className="h-3 w-3" />
                {previewStale ? 'Обновить предпросмотр' : 'Обновить'}
              </Button>
              {format === 'html' && (
                <Button
                  variant="outline"
                  size="xs"
                  disabled={!previewSrc}
                  onClick={() => {
                    const frame = document.getElementById('export-studio-preview-frame') as HTMLIFrameElement | null;
                    frame?.contentWindow?.print();
                  }}
                >
                  <Printer className="h-3 w-3" />
                  Печать
                </Button>
              )}
              {format !== 'md' && (
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => window.open(buildExportUrlFor('html', currentSnap), '_blank', 'noopener')}
                >
                  <ExternalLink className="h-3 w-3" />В новой вкладке
                </Button>
              )}
            </div>
          </div>

          <div className="relative flex-1 bg-slate-100 dark:bg-[#0b0f18] overflow-hidden">
            {previewLoading && (format === 'html' || format === 'md') && (
              <div className="absolute inset-0 z-10 flex items-center justify-center bg-white/75 dark:bg-slate-950/75 backdrop-blur-[1px]">
                <div className="inline-flex items-center gap-2 rounded-xl border border-slate-200 dark:border-[#243047] bg-white dark:bg-[#131a28] px-4 py-2.5 text-xs font-medium text-slate-800 dark:text-slate-200 shadow-md">
                  <RefreshCw className="h-4 w-4 animate-spin text-indigo-600 dark:text-indigo-400" />
                  Формируем предпросмотр отчёта…
                </div>
              </div>
            )}

            {format === 'md' ? (
              <pre className="h-full w-full overflow-auto p-4 m-0 font-mono text-xs leading-relaxed text-slate-800 dark:text-slate-200 bg-white dark:bg-[#0e1420] whitespace-pre-wrap tabular-nums">
                {mdPreviewText || 'Загрузка Markdown-отчёта…'}
              </pre>
            ) : format === 'html' ? (
              <iframe
                id="export-studio-preview-frame"
                title="Предпросмотр отчёта"
                src={previewSrc || 'about:blank'}
                onLoad={() => setPreviewLoading(false)}
                className="w-full h-full border-0 bg-white"
              />
            ) : (
              <div className="h-full w-full flex flex-col items-center justify-center gap-3 p-6 text-center">
                <div className="rounded-full bg-indigo-50 dark:bg-indigo-500/15 p-3 text-indigo-600 dark:text-indigo-400">
                  <Eye className="h-6 w-6" />
                </div>
                <div className="max-w-md space-y-1">
                  <div className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                    Готово к скачиванию {activeFormatMeta.title} ({activeFormatMeta.ext})
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                    Интерактивный HTML-предпросмотр с рендерингом PNG-графиков загружается только при выборе формата{' '}
                    <b>HTML</b>, чтобы не нагружать сервер лишней генерацией изображений перед выгрузкой документа.
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                  <Button variant="outline" size="sm" onClick={() => setFormat('html')}>
                    <Eye className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                    Открыть HTML-предпросмотр
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => window.open(buildExportUrlFor('html', currentSnap), '_blank', 'noopener')}
                  >
                    <ExternalLink className="h-3.5 w-3.5" />В новой вкладке
                  </Button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
}

export const ReportExportStudioModal = React.memo(function ReportExportStudioModal(
  props: ReportExportStudioModalProps
) {
  if (!props.open) return null;
  return <ReportExportStudioModalInner {...props} />;
});
