import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  BarElement,
  CategoryScale,
  Chart as ChartJS,
  Legend,
  LinearScale,
  LineElement,
  PointElement,
  Tooltip,
  type ChartOptions,
} from 'chart.js';
import { Bar, Line } from 'react-chartjs-2';
import {
  ArrowLeft,
  BarChart3,
  Check,
  Clipboard,
  Download,
  ExternalLink,
  GitCompare,
  Layers,
  Star,
  TrendingUp,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/lib/api';
import { useTheme } from '@/context/ThemeContext';
import { UNIFIED_CHART_COLORS, hexToRgba } from '@/lib/chartTheme';
import { Badge, Button, Card, CardBody, CardHeader, EmptyState, Select, Spinner } from '@/components/ui/primitives';
import {
  cn,
  conclusionVariant,
  fmtDurationSec,
  fmtShortDate,
  naturalCompare,
  runStatusMeta,
} from '@/lib/utils';
import type { CompareOpDto, CompareRunDto, CompareRunsResponse, CompareStepDto } from '@/types/domain';

ChartJS.register(CategoryScale, LinearScale, BarElement, PointElement, LineElement, Tooltip, Legend);

type Polarity = 'higher' | 'lower';
type MetricKind = 'rps' | 'ms' | 'pct' | 'int';

interface KpiRowSpec {
  key: keyof CompareRunDto;
  label: string;
  unit: string;
  polarity: Polarity;
  kind: MetricKind;
}

const KPI_ROWS: KpiRowSpec[] = [
  {
    key: 'maxOkRps',
    label: 'Подтверждённый максимум (maxOkRps)',
    unit: 'оп/с',
    polarity: 'higher',
    kind: 'rps',
  },
  {
    key: 'avgRps',
    label: 'Средний RPS',
    unit: 'оп/с',
    polarity: 'higher',
    kind: 'rps',
  },
  {
    key: 'peakRps',
    label: 'Пик RPS',
    unit: 'оп/с',
    polarity: 'higher',
    kind: 'rps',
  },
  {
    key: 'p50Ms',
    label: 'Медиана p50',
    unit: 'мс',
    polarity: 'lower',
    kind: 'ms',
  },
  {
    key: 'p90Ms',
    label: 'Перцентиль p90',
    unit: 'мс',
    polarity: 'lower',
    kind: 'ms',
  },
  {
    key: 'p95Ms',
    label: 'Перцентиль p95',
    unit: 'мс',
    polarity: 'lower',
    kind: 'ms',
  },
  {
    key: 'p99Ms',
    label: 'Перцентиль p99',
    unit: 'мс',
    polarity: 'lower',
    kind: 'ms',
  },
  {
    key: 'errorPct',
    label: '% ошибок',
    unit: '%',
    polarity: 'lower',
    kind: 'pct',
  },
  {
    key: 'dropped',
    label: 'Dropped iterations',
    unit: '',
    polarity: 'lower',
    kind: 'int',
  },
];

function fmtMetricVal(val: number | null | undefined, kind: MetricKind): string {
  if (val == null || Number.isNaN(Number(val))) return '—';
  const n = Number(val);
  if (kind === 'int') return Math.round(n).toLocaleString('ru-RU');
  if (kind === 'pct') return `${n.toFixed(2)}%`;
  if (kind === 'rps') return n >= 100 ? n.toFixed(1) : n.toFixed(2);
  return n >= 100 ? n.toFixed(1) : n.toFixed(2);
}

interface DeltaInfo {
  text: string;
  tone: 'good' | 'bad' | 'warn' | 'neutral';
  tooltip?: string;
}

function computeDelta(
  cur: number | null | undefined,
  base: number | null | undefined,
  polarity: Polarity,
  kind: MetricKind
): DeltaInfo | null {
  if (cur == null || base == null || Number.isNaN(Number(cur)) || Number.isNaN(Number(base))) {
    return null;
  }
  const c = Number(cur);
  const b = Number(base);
  const diff = c - b;

  if (Math.abs(diff) < 1e-6) {
    return { text: '0%', tone: 'neutral' };
  }

  // Особый случай, когда базовое значение равно 0 (например, 0% ошибок или 0 dropped)
  if (Math.abs(b) < 1e-6) {
    if (kind === 'pct') {
      const sign = diff > 0 ? '+' : '';
      return {
        text: `${sign}${diff.toFixed(2)} п.п.`,
        tone: polarity === 'lower' ? (diff > 0.05 ? 'bad' : 'neutral') : diff > 0 ? 'good' : 'bad',
      };
    }
    if (kind === 'int') {
      const sign = diff > 0 ? '+' : '';
      return {
        text: `${sign}${Math.round(diff)}`,
        tone: polarity === 'lower' ? (diff > 0 ? 'bad' : 'good') : diff > 0 ? 'good' : 'bad',
      };
    }
    return {
      text: diff > 0 ? '+∞' : '—',
      tone: polarity === 'higher' ? (diff > 0 ? 'good' : 'bad') : diff > 0 ? 'bad' : 'good',
    };
  }

  const pct = (diff / Math.abs(b)) * 100;
  const sign = pct > 0 ? '+' : '';
  const pctStr = `${sign}${pct.toFixed(1)}%`;

  if (polarity === 'lower') {
    // Для задержек и ошибок: отрицательная дельта = ускорение/улучшение (зелёный), > +5% = регрессия (красный)
    if (pct <= -1) {
      return {
        text: pctStr,
        tone: 'good',
        tooltip: kind === 'pct' ? `${diff > 0 ? '+' : ''}${diff.toFixed(2)} п.п.` : undefined,
      };
    }
    if (pct > 5) {
      return {
        text: pctStr,
        tone: 'bad',
        tooltip: kind === 'pct' ? `+${diff.toFixed(2)} п.п.` : undefined,
      };
    }
    if (pct > 1.5) {
      return { text: pctStr, tone: 'warn' };
    }
    return { text: pctStr, tone: 'neutral' };
  }

  // Для RPS / maxOkRps: положительная дельта = рост производительности (зелёный), отрицательная = деградация (красный)
  if (pct >= 1) {
    return { text: pctStr, tone: 'good' };
  }
  if (pct <= -1) {
    return { text: pctStr, tone: 'bad' };
  }
  return { text: pctStr, tone: 'neutral' };
}

function DeltaPill({ delta }: { delta: DeltaInfo | null }) {
  if (!delta) return null;
  const cls =
    delta.tone === 'good'
      ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-500/30'
      : delta.tone === 'bad'
        ? 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-500/30'
        : delta.tone === 'warn'
          ? 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-500/30'
          : 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700';

  return (
    <span
      title={delta.tooltip}
      className={cn(
        'inline-flex items-center rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none whitespace-nowrap',
        cls
      )}
    >
      {delta.text}
    </span>
  );
}

function runShortTitle(r: CompareRunDto): string {
  const v = r.versionNumber != null ? ` · v${r.versionNumber}` : '';
  const p = r.profileName ? ` (${r.profileName})` : '';
  return `#${r.id}${v}${p}`;
}

export function RunsComparePage() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === 'dark';

  const [baselineId, setBaselineId] = useState<number | null>(null);
  const [opChartMetric, setOpChartMetric] = useState<'p95Ms' | 'p99Ms' | 'avgRps'>('p95Ms');
  const [stepChartMode, setStepChartMode] = useState<'both' | 'rps' | 'p95'>('both');
  const [copiedMd, setCopiedMd] = useState(false);

  const idsList = useMemo(() => {
    const raw = (searchParams.get('ids') || '')
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    return Array.from(new Set(raw));
  }, [searchParams]);

  const { data, isLoading, error } = useQuery<CompareRunsResponse>({
    queryKey: ['runs-compare', idsList.join(',')],
    queryFn: async () => {
      const res = await apiFetch(`/api/v1/runs/compare?ids=${idsList.join(',')}`);
      if (Array.isArray(res)) return { runs: res as CompareRunDto[] };
      return (res as CompareRunsResponse) || { runs: [] };
    },
    enabled: idsList.length >= 1,
    refetchIntervalInBackground: false,
  });

  const runs = useMemo<CompareRunDto[]>(() => data?.runs || [], [data]);

  // Автовыбор базового прогона: сначала помеченный ★ Эталон, иначе самый ранний прогон
  useEffect(() => {
    if (runs.length === 0) return;
    setBaselineId((prev) => {
      if (prev != null && runs.some((r) => r.id === prev)) return prev;
      const pinned = runs.find((r) => r.baseline);
      if (pinned) return pinned.id;
      const earliest = [...runs].sort((a, b) => {
        const ta = a.startedAt ? new Date(a.startedAt).getTime() : 0;
        const tb = b.startedAt ? new Date(b.startedAt).getTime() : 0;
        if (ta && tb && ta !== tb) return ta - tb;
        return a.id - b.id;
      })[0];
      return earliest ? earliest.id : runs[0].id;
    });
  }, [runs]);

  const baselineRun = useMemo(
    () => runs.find((r) => r.id === baselineId) || runs[0] || null,
    [runs, baselineId]
  );

  // Упорядочиваем колонки так, чтобы выбранный Базовый прогон шёл первой колонкой для удобного чтения дельт слева направо
  const orderedRuns = useMemo(() => {
    if (!baselineRun) return runs;
    return [baselineRun, ...runs.filter((r) => r.id !== baselineRun.id)];
  }, [runs, baselineRun]);

  // Все уникальные операции по всем сравниваемым прогонам
  const allOperationNames = useMemo(() => {
    const names = new Set<string>();
    for (const r of orderedRuns) {
      for (const op of r.operations || []) {
        if (op?.name) names.add(op.name);
      }
    }
    return Array.from(names).sort(naturalCompare);
  }, [orderedRuns]);

  const opMapByRun = useMemo(() => {
    const outer = new Map<number, Map<string, CompareOpDto>>();
    for (const r of orderedRuns) {
      const m = new Map<string, CompareOpDto>();
      for (const op of r.operations || []) {
        if (op?.name) m.set(op.name, op);
      }
      outer.set(r.id, m);
    }
    return outer;
  }, [orderedRuns]);

  // Ступени нагрузки по всем сравниваемым прогонам
  const allStepsMeta = useMemo(() => {
    const byNo = new Map<number, string>();
    for (const r of orderedRuns) {
      for (const st of r.steps || []) {
        if (st?.stepNo != null && !byNo.has(st.stepNo)) {
          byNo.set(
            st.stepNo,
            st.label || (st.levelPct != null ? `С${st.stepNo} (${st.levelPct}%)` : `С${st.stepNo}`)
          );
        }
      }
    }
    return Array.from(byNo.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([stepNo, label]) => ({ stepNo, label }));
  }, [orderedRuns]);

  const stepMapByRun = useMemo(() => {
    const outer = new Map<number, Map<number, CompareStepDto>>();
    for (const r of orderedRuns) {
      const m = new Map<number, CompareStepDto>();
      for (const st of r.steps || []) {
        if (st?.stepNo != null) m.set(st.stepNo, st);
      }
      outer.set(r.id, m);
    }
    return outer;
  }, [orderedRuns]);

  // Данные графика №1: Операции (Grouped Bar Chart)
  const opBarChartData = useMemo(() => {
    return {
      labels: allOperationNames,
      datasets: orderedRuns.map((r, idx) => {
        const color = UNIFIED_CHART_COLORS[idx % UNIFIED_CHART_COLORS.length];
        const opMap = opMapByRun.get(r.id);
        return {
          label: `${runShortTitle(r)}${r.id === baselineRun?.id ? ' [База]' : ''}`,
          data: allOperationNames.map((opName) => {
            const op = opMap?.get(opName);
            const v = op?.[opChartMetric];
            return v != null ? Number(v) : null;
          }),
          backgroundColor: hexToRgba(color, isDark ? 0.75 : 0.82),
          borderColor: color,
          borderWidth: 1,
          borderRadius: 4,
        };
      }),
    };
  }, [allOperationNames, orderedRuns, opMapByRun, opChartMetric, baselineRun, isDark]);

  const opBarChartOptions = useMemo<ChartOptions<'bar'>>(() => {
    const tickColor = isDark ? '#9fb0c9' : '#64748b';
    const gridColor = isDark ? 'rgba(148, 163, 184, 0.12)' : 'rgba(226, 232, 240, 0.85)';
    const yLabel =
      opChartMetric === 'avgRps'
        ? 'Средний RPS, оп/с'
        : opChartMetric === 'p99Ms'
          ? 'p99 отклика, мс'
          : 'p95 отклика, мс';
    return {
      animation: { duration: 180 },
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      scales: {
        x: {
          grid: { color: gridColor },
          ticks: { color: tickColor, font: { size: 11 } },
        },
        y: {
          beginAtZero: true,
          grid: { color: gridColor },
          ticks: { color: tickColor, font: { size: 11 } },
          title: { display: true, text: yLabel, color: tickColor, font: { size: 11, weight: 500 } },
        },
      },
      plugins: {
        legend: {
          display: true,
          position: 'bottom',
          labels: {
            color: isDark ? '#e2e8f0' : '#334155',
            boxWidth: 12,
            boxHeight: 12,
            padding: 14,
            font: { size: 11, weight: 500 },
          },
        },
        tooltip: {
          backgroundColor: isDark ? 'rgba(10, 14, 22, 0.96)' : 'rgba(15, 23, 42, 0.94)',
          titleColor: '#f8fafc',
          bodyColor: '#e2e8f0',
          padding: 10,
          cornerRadius: 8,
        },
      },
    };
  }, [isDark, opChartMetric]);

  // Данные графика №2: Фактический RPS и p95 по ступеням нагрузки
  const stepLineChartData = useMemo(() => {
    const labels = allStepsMeta.map((s) => s.label);
    const datasets: any[] = [];

    orderedRuns.forEach((r, idx) => {
      const color = UNIFIED_CHART_COLORS[idx % UNIFIED_CHART_COLORS.length];
      const stMap = stepMapByRun.get(r.id);
      const short = `${runShortTitle(r)}${r.id === baselineRun?.id ? ' [База]' : ''}`;

      if (stepChartMode === 'both' || stepChartMode === 'rps') {
        datasets.push({
          label: `${short} · Факт. RPS`,
          data: allStepsMeta.map((s) => {
            const v = stMap?.get(s.stepNo)?.actualRps;
            return v != null ? Number(v) : null;
          }),
          borderColor: color,
          backgroundColor: hexToRgba(color, 0.14),
          borderWidth: 2.2,
          pointRadius: 3.5,
          pointHoverRadius: 5,
          tension: 0.15,
          yAxisID: 'y',
        });
      }

      if (stepChartMode === 'both' || stepChartMode === 'p95') {
        datasets.push({
          label: `${short} · p95 (мс)`,
          data: allStepsMeta.map((s) => {
            const v = stMap?.get(s.stepNo)?.worstP95Ms;
            return v != null ? Number(v) : null;
          }),
          borderColor: color,
          backgroundColor: hexToRgba(color, 0.08),
          borderDash: stepChartMode === 'both' ? [5, 4] : undefined,
          borderWidth: 2,
          pointRadius: 3.5,
          pointStyle: stepChartMode === 'both' ? 'rectRot' : 'circle',
          pointHoverRadius: 5,
          tension: 0.15,
          yAxisID: stepChartMode === 'both' ? 'y1' : 'y',
        });
      }
    });

    return { labels, datasets };
  }, [allStepsMeta, orderedRuns, stepMapByRun, stepChartMode, baselineRun]);

  const stepLineChartOptions = useMemo<ChartOptions<'line'>>(() => {
    const tickColor = isDark ? '#9fb0c9' : '#64748b';
    const gridColor = isDark ? 'rgba(148, 163, 184, 0.12)' : 'rgba(226, 232, 240, 0.85)';
    return {
      animation: { duration: 180 },
      responsive: true,
      maintainAspectRatio: false,
      spanGaps: true,
      interaction: { mode: 'index', intersect: false },
      scales: {
        x: {
          grid: { color: gridColor },
          ticks: { color: tickColor, font: { size: 11 } },
          title: { display: true, text: 'Ступени нагрузки', color: tickColor, font: { size: 11, weight: 500 } },
        },
        y: {
          type: 'linear',
          position: 'left',
          beginAtZero: true,
          grid: { color: gridColor },
          ticks: { color: tickColor, font: { size: 11 } },
          title: {
            display: true,
            text: stepChartMode === 'p95' ? 'Худший p95, мс' : 'Фактический RPS, оп/с',
            color: tickColor,
            font: { size: 11, weight: 500 },
          },
        },
        ...(stepChartMode === 'both'
          ? {
              y1: {
                type: 'linear' as const,
                position: 'right' as const,
                beginAtZero: true,
                grid: { drawOnChartArea: false },
                ticks: { color: tickColor, font: { size: 11 } },
                title: {
                  display: true,
                  text: 'Худший p95, мс (пунктир)',
                  color: tickColor,
                  font: { size: 11, weight: 500 },
                },
              },
            }
          : {}),
      },
      plugins: {
        legend: {
          display: true,
          position: 'bottom',
          labels: {
            color: isDark ? '#e2e8f0' : '#334155',
            boxWidth: 12,
            boxHeight: 12,
            padding: 12,
            font: { size: 11, weight: 500 },
          },
        },
        tooltip: {
          backgroundColor: isDark ? 'rgba(10, 14, 22, 0.96)' : 'rgba(15, 23, 42, 0.94)',
          titleColor: '#f8fafc',
          bodyColor: '#e2e8f0',
          padding: 10,
          cornerRadius: 8,
        },
      },
    };
  }, [isDark, stepChartMode]);

  const buildMarkdownComparison = useCallback((): string => {
    if (!baselineRun || orderedRuns.length === 0) return '';
    const lines: string[] = [];
    lines.push(`# Сравнение нагрузочных прогонов (${orderedRuns.map((r) => `#${r.id}`).join(' vs ')})`);
    lines.push('');
    lines.push(
      `- **Базовый прогон (Baseline):** #${baselineRun.id} — ${baselineRun.scriptName}${
        baselineRun.versionNumber != null ? ` (v${baselineRun.versionNumber})` : ''
      }${baselineRun.profileName ? `, профиль «${baselineRun.profileName}»` : ''}`
    );
    lines.push(`- **Сформировано:** ${new Date().toLocaleString('ru-RU')}`);
    lines.push('');

    // 1. Паспорт прогонов
    lines.push('## 1. Паспорт сравниваемых прогонов');
    lines.push('');
    lines.push('| Прогон | Скрипт / Версия | Профиль | Генераторов | Длительность | Вердикт |');
    lines.push('| :--- | :--- | :--- | :---: | :---: | :--- |');
    for (const r of orderedRuns) {
      const isBase = r.id === baselineRun.id;
      const tag = `${isBase ? '**[База]** ' : ''}${r.baseline ? '★ ' : ''}#${r.id}`;
      const ver = `${r.scriptName}${r.versionNumber != null ? ` · v${r.versionNumber}` : ''}`;
      lines.push(
        `| ${tag} | ${ver} | ${r.profileName || 'Базовый'} | ${r.generatorCount ?? '—'} | ${fmtDurationSec(
          r.durationSec
        )} | ${r.conclusion || r.status} |`
      );
    }
    lines.push('');

    // 2. Сводная матрица KPI и дельт
    lines.push('## 2. Сводная матрица KPI (Executive Delta Matrix)');
    lines.push('');
    const colHeaders = orderedRuns.map((r) =>
      r.id === baselineRun.id
        ? `#${r.id}${r.versionNumber != null ? ` (v${r.versionNumber})` : ''} [База]`
        : `#${r.id}${r.versionNumber != null ? ` (v${r.versionNumber})` : ''}`
    );
    lines.push(`| Метрика | ${colHeaders.join(' | ')} |`);
    lines.push(`| :--- | ${orderedRuns.map(() => '---:').join(' | ')} |`);

    for (const row of KPI_ROWS) {
      const baseVal = baselineRun[row.key] as number | null | undefined;
      const cells = orderedRuns.map((r) => {
        const curVal = r[row.key] as number | null | undefined;
        const formatted = fmtMetricVal(curVal, row.kind);
        const unitSuffix = formatted !== '—' && row.unit && row.kind !== 'pct' ? ` ${row.unit}` : '';
        if (r.id === baselineRun.id) return `${formatted}${unitSuffix}`;
        const d = computeDelta(curVal, baseVal, row.polarity, row.kind);
        return d ? `${formatted}${unitSuffix} (${d.text})` : `${formatted}${unitSuffix}`;
      });
      lines.push(`| **${row.label}** | ${cells.join(' | ')} |`);
    }
    lines.push('');

    // 3. Пооперационное сравнение
    if (allOperationNames.length > 0) {
      lines.push('## 3. Сравнение по операциям (SLA и задержки)');
      lines.push('');
      lines.push('| Операция | Прогон | Средний RPS | p95, мс | p99, мс | Ошибки, % | SLA |');
      lines.push('| :--- | :--- | ---: | ---: | ---: | ---: | :---: |');
      for (const opName of allOperationNames) {
        const baseOp = opMapByRun.get(baselineRun.id)?.get(opName);
        orderedRuns.forEach((r, idx) => {
          const op = opMapByRun.get(r.id)?.get(opName);
          const isBase = r.id === baselineRun.id;
          const dRps = !isBase ? computeDelta(op?.avgRps, baseOp?.avgRps, 'higher', 'rps') : null;
          const dP95 = !isBase ? computeDelta(op?.p95Ms, baseOp?.p95Ms, 'lower', 'ms') : null;
          const dP99 = !isBase ? computeDelta(op?.p99Ms, baseOp?.p99Ms, 'lower', 'ms') : null;
          const dErr = !isBase ? computeDelta(op?.errorPct, baseOp?.errorPct, 'lower', 'pct') : null;

          const rpsCell = `${fmtMetricVal(op?.avgRps, 'rps')}${dRps ? ` (${dRps.text})` : ''}`;
          const p95Cell = `${fmtMetricVal(op?.p95Ms, 'ms')}${dP95 ? ` (${dP95.text})` : ''}`;
          const p99Cell = `${fmtMetricVal(op?.p99Ms, 'ms')}${dP99 ? ` (${dP99.text})` : ''}`;
          const errCell = `${fmtMetricVal(op?.errorPct, 'pct')}${dErr ? ` (${dErr.text})` : ''}`;
          const slaCell = op ? (op.slaOk === false ? 'FAIL' : op.slaOk === true ? 'OK' : '—') : '—';

          lines.push(
            `| ${idx === 0 ? `**${opName}**` : ''} | #${r.id}${isBase ? ' [База]' : ''} | ${rpsCell} | ${p95Cell} | ${p99Cell} | ${errCell} | ${slaCell} |`
          );
        });
      }
      lines.push('');
    }

    return lines.join('\n');
  }, [baselineRun, orderedRuns, allOperationNames, opMapByRun]);

  const handleCopyMarkdown = useCallback(async () => {
    const md = buildMarkdownComparison();
    if (!md) return;
    try {
      await navigator.clipboard.writeText(md);
      setCopiedMd(true);
      toast.success('Markdown-сравнение скопировано для Jira / Confluence / PR');
      setTimeout(() => setCopiedMd(false), 2200);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = md;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      setCopiedMd(true);
      toast.success('Markdown-сравнение скопировано');
      setTimeout(() => setCopiedMd(false), 2200);
    }
  }, [buildMarkdownComparison]);

  const handleDownloadMarkdown = useCallback(() => {
    const md = buildMarkdownComparison();
    if (!md) return;
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `runs-compare-${orderedRuns.map((r) => r.id).join('-')}.md`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, [buildMarkdownComparison, orderedRuns]);

  if (idsList.length === 0) {
    return (
      <div className="space-y-4">
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => navigate('/runs')}>
            <ArrowLeft className="h-3.5 w-3.5" />
            К списку запусков
          </Button>
        </div>
        <Card>
          <EmptyState
            icon={<GitCompare className="h-6 w-6" />}
            title="Не выбраны прогоны для сравнения"
            description="Отметьте от 2 до 6 прогонов галочками в списке запусков или на странице скрипта и нажмите «Сравнить прогоны»."
          />
        </Card>
      </div>
    );
  }

  if (isLoading) {
    return <Spinner label="Загрузка метрик сравниваемых прогонов…" />;
  }

  if (error || orderedRuns.length === 0) {
    return (
      <div className="space-y-4">
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => navigate('/runs')}>
            <ArrowLeft className="h-3.5 w-3.5" />
            К списку запусков
          </Button>
        </div>
        <Card>
          <EmptyState
            icon={<GitCompare className="h-6 w-6" />}
            title="Не удалось загрузить сравнение прогонов"
            description={(error as any)?.message || 'Проверьте корректность ID прогонов в адресной строке.'}
          />
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Шапка студии сравнения */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="xs" onClick={() => navigate(-1)}>
              <ArrowLeft className="h-3.5 w-3.5" />
              Назад
            </Button>
            <span className="text-xs text-slate-400">/</span>
            <Link to="/runs" className="text-xs text-indigo-600 hover:underline">
              Все запуски
            </Link>
          </div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
            <GitCompare className="h-5 w-5 text-indigo-600 dark:text-indigo-400" />
            Сравнение прогонов ({orderedRuns.length})
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Дельта-анализ пропускной способности, перцентилей отклика p50–p99, ошибок и выполнения SLA относительно базового прогона
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5">
            <span className="text-xs font-medium text-slate-600 dark:text-slate-300 whitespace-nowrap">
              Базовый (Baseline):
            </span>
            <Select
              value={String(baselineRun?.id ?? '')}
              onChange={(e) => setBaselineId(Number(e.target.value))}
              className="h-7 text-xs w-56"
            >
              {runs.map((r) => (
                <option key={r.id} value={r.id}>
                  #{r.id}
                  {r.baseline ? ' ★ Эталон' : ''}
                  {r.versionNumber != null ? ` · v${r.versionNumber}` : ''}
                  {r.profileName ? ` · ${r.profileName}` : ''}
                </option>
              ))}
            </Select>
          </div>

          <Button variant="outline" size="sm" onClick={handleDownloadMarkdown} title="Скачать .md файл сравнения">
            <Download className="h-3.5 w-3.5" />
            .md
          </Button>
          <Button variant="primary" size="sm" onClick={handleCopyMarkdown}>
            {copiedMd ? <Check className="h-3.5 w-3.5" /> : <Clipboard className="h-3.5 w-3.5" />}
            Скопировать Markdown-сравнение
          </Button>
        </div>
      </div>

      {/* 1. Сводная матрица KPI (Executive KPI Delta Matrix) */}
      <Card>
        <CardHeader>
          <div className="flex items-center gap-2 font-semibold text-sm text-slate-900 dark:text-slate-100">
            <TrendingUp className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
            Сводная матрица KPI и отклонений (Executive Delta Matrix)
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-full bg-emerald-500" /> улучшение
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-full bg-rose-500" /> регрессия (&gt; +5% задержки / падение RPS)
            </span>
          </div>
        </CardHeader>
        <CardBody className="p-0 overflow-x-auto">
          <table className="w-full text-xs border-collapse">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900/60">
                <th className="text-left px-4 py-3 font-semibold text-slate-700 dark:text-slate-300 min-w-[220px] sticky left-0 bg-slate-50 dark:bg-slate-900 z-10">
                  Показатель
                </th>
                {orderedRuns.map((r, idx) => {
                  const isBase = r.id === baselineRun?.id;
                  const st = runStatusMeta(r.status);
                  const color = UNIFIED_CHART_COLORS[idx % UNIFIED_CHART_COLORS.length];
                  return (
                    <th
                      key={r.id}
                      className={cn(
                        'text-left px-4 py-3 min-w-[205px] align-top border-l border-slate-100 dark:border-slate-800',
                        isBase && 'bg-indigo-50/60 dark:bg-indigo-950/25'
                      )}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <div className="flex items-center gap-1.5">
                          <span
                            className="h-2.5 w-2.5 rounded-full shrink-0"
                            style={{ backgroundColor: color }}
                          />
                          <Link
                            to={`/runs/${r.id}`}
                            className="font-mono text-sm font-bold text-indigo-700 dark:text-indigo-300 hover:underline inline-flex items-center gap-1"
                          >
                            #{r.id}
                            <ExternalLink className="h-3 w-3 opacity-70" />
                          </Link>
                          {r.versionNumber != null && (
                            <Badge variant="default">v{r.versionNumber}</Badge>
                          )}
                        </div>
                        {isBase ? (
                          <Badge variant="purple">База</Badge>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setBaselineId(r.id)}
                            className="text-[10px] font-normal text-slate-400 hover:text-indigo-600 cursor-pointer"
                            title="Сделать этот прогон базовым столбцом сравнения"
                          >
                            сделать базой
                          </button>
                        )}
                      </div>

                      <div className="mt-1 font-medium text-slate-800 dark:text-slate-200 truncate" title={r.scriptName}>
                        {r.scriptName}
                      </div>

                      <div className="mt-1 flex flex-wrap items-center gap-1">
                        {r.baseline && (
                          <span className="inline-flex items-center gap-0.5 rounded border border-amber-300 dark:border-amber-500/40 bg-amber-50 dark:bg-amber-950/40 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-200">
                            <Star className="h-2.5 w-2.5 fill-current" />
                            Эталон
                          </span>
                        )}
                        {r.profileName && <Badge variant="info">{r.profileName}</Badge>}
                        {r.conclusion ? (
                          <Badge variant={conclusionVariant(r.conclusion)}>{r.conclusion}</Badge>
                        ) : (
                          <Badge variant={st.variant}>{st.label}</Badge>
                        )}
                      </div>

                      <div className="mt-1 text-[11px] font-normal text-slate-400">
                        {fmtShortDate(r.startedAt)} · ⏱ {fmtDurationSec(r.durationSec)}
                        {r.generatorCount ? ` · ${r.generatorCount} ген.` : ''}
                      </div>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {KPI_ROWS.map((row) => {
                const baseVal = baselineRun ? (baselineRun[row.key] as number | null | undefined) : null;
                return (
                  <tr key={String(row.key)} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                    <td className="px-4 py-2.5 font-medium text-slate-700 dark:text-slate-300 sticky left-0 bg-white dark:bg-slate-900 z-10">
                      <div>{row.label}</div>
                      {row.unit && <div className="text-[10px] text-slate-400">ед. изм.: {row.unit}</div>}
                    </td>
                    {orderedRuns.map((r) => {
                      const isBase = r.id === baselineRun?.id;
                      const val = r[row.key] as number | null | undefined;
                      const formatted = fmtMetricVal(val, row.kind);
                      const delta = !isBase ? computeDelta(val, baseVal, row.polarity, row.kind) : null;
                      return (
                        <td
                          key={r.id}
                          className={cn(
                            'px-4 py-2.5 border-l border-slate-100 dark:border-slate-800 font-mono',
                            isBase && 'bg-indigo-50/30 dark:bg-indigo-950/15'
                          )}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                              {formatted}
                              {formatted !== '—' && row.unit && row.kind !== 'pct' && (
                                <span className="ml-1 text-[11px] font-normal text-slate-400">{row.unit}</span>
                              )}
                            </span>
                            {!isBase && <DeltaPill delta={delta} />}
                          </div>
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </CardBody>
      </Card>

      {/* 2. Графики наложения (По операциям + По ступеням нагрузки) */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
        <Card>
          <CardHeader>
            <div className="flex items-center gap-2 font-semibold text-sm text-slate-900 dark:text-slate-100">
              <BarChart3 className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
              Сравнение по операциям сценария
            </div>
            <div className="flex items-center gap-1">
              {(
                [
                  { id: 'p95Ms', label: 'p95 мс' },
                  { id: 'p99Ms', label: 'p99 мс' },
                  { id: 'avgRps', label: 'Средний RPS' },
                ] as const
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setOpChartMetric(m.id)}
                  className={cn(
                    'rounded-lg px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer',
                    opChartMetric === m.id
                      ? 'bg-indigo-600 text-white'
                      : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200'
                  )}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </CardHeader>
          <CardBody>
            {allOperationNames.length === 0 ? (
              <EmptyState title="Пооперационные метрики отсутствуют" />
            ) : (
              <div className="h-72">
                <Bar data={opBarChartData} options={opBarChartOptions} />
              </div>
            )}
          </CardBody>
        </Card>

        <Card>
          <CardHeader>
            <div className="flex items-center gap-2 font-semibold text-sm text-slate-900 dark:text-slate-100">
              <Layers className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
              Фактический RPS и p95 по ступеням нагрузки
            </div>
            <div className="flex items-center gap-1">
              {(
                [
                  { id: 'both', label: 'RPS + p95' },
                  { id: 'rps', label: 'Только RPS' },
                  { id: 'p95', label: 'Только p95' },
                ] as const
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setStepChartMode(m.id)}
                  className={cn(
                    'rounded-lg px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer',
                    stepChartMode === m.id
                      ? 'bg-indigo-600 text-white'
                      : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200'
                  )}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </CardHeader>
          <CardBody>
            {allStepsMeta.length === 0 ? (
              <EmptyState
                title="Ступени нагрузки не выделены"
                description="Сравниваемые прогоны выполнялись с постоянным профилем без многоступенчатой лестницы."
              />
            ) : (
              <div className="h-72">
                <Line data={stepLineChartData} options={stepLineChartOptions} />
              </div>
            )}
          </CardBody>
        </Card>
      </div>

      {/* 3. Детальная пооперационная таблица SLA и перцентилей */}
      {allOperationNames.length > 0 && (
        <Card>
          <CardHeader>
            <div className="font-semibold text-sm text-slate-900 dark:text-slate-100">
              Детальное сравнение по операциям (SLA, RPS, p95, p99, % ошибок)
            </div>
            <span className="text-xs text-slate-500">операций: {allOperationNames.length}</span>
          </CardHeader>
          <CardBody className="p-0 overflow-x-auto">
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900/60">
                  <th className="text-left px-4 py-2.5 font-semibold text-slate-700 dark:text-slate-300 min-w-[190px] sticky left-0 bg-slate-50 dark:bg-slate-900 z-10">
                    Операция / SLA
                  </th>
                  {orderedRuns.map((r) => {
                    const isBase = r.id === baselineRun?.id;
                    return (
                      <th
                        key={r.id}
                        className={cn(
                          'text-left px-4 py-2.5 font-semibold text-slate-700 dark:text-slate-200 min-w-[240px] border-l border-slate-100 dark:border-slate-800',
                          isBase && 'bg-indigo-50/60 dark:bg-indigo-950/25'
                        )}
                      >
                        #{r.id}
                        {r.versionNumber != null ? ` · v${r.versionNumber}` : ''}
                        {r.profileName ? ` · ${r.profileName}` : ''}
                        {isBase ? ' [База]' : ''}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {allOperationNames.map((opName) => {
                  const baseOp = baselineRun ? opMapByRun.get(baselineRun.id)?.get(opName) : undefined;
                  const sampleOp =
                    baseOp ||
                    orderedRuns.map((r) => opMapByRun.get(r.id)?.get(opName)).find(Boolean);

                  return (
                    <tr key={opName} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40 align-top">
                      <td className="px-4 py-3 sticky left-0 bg-white dark:bg-slate-900 z-10">
                        <div className="font-semibold text-slate-900 dark:text-slate-100 break-all">
                          {opName}
                        </div>
                        {sampleOp?.slaThresholdMs != null && (
                          <div className="mt-0.5 text-[11px] text-slate-400">
                            Порог: p{sampleOp.slaPercentile || 95} ≤ {sampleOp.slaThresholdMs} мс
                          </div>
                        )}
                      </td>

                      {orderedRuns.map((r) => {
                        const isBase = r.id === baselineRun?.id;
                        const op = opMapByRun.get(r.id)?.get(opName);
                        if (!op) {
                          return (
                            <td
                              key={r.id}
                              className={cn(
                                'px-4 py-3 text-slate-400 border-l border-slate-100 dark:border-slate-800',
                                isBase && 'bg-indigo-50/30 dark:bg-indigo-950/15'
                              )}
                            >
                              Нет в прогоне
                            </td>
                          );
                        }

                        const dRps = !isBase ? computeDelta(op.avgRps, baseOp?.avgRps, 'higher', 'rps') : null;
                        const dP95 = !isBase ? computeDelta(op.p95Ms, baseOp?.p95Ms, 'lower', 'ms') : null;
                        const dP99 = !isBase ? computeDelta(op.p99Ms, baseOp?.p99Ms, 'lower', 'ms') : null;
                        const dErr = !isBase ? computeDelta(op.errorPct, baseOp?.errorPct, 'lower', 'pct') : null;

                        return (
                          <td
                            key={r.id}
                            className={cn(
                              'px-4 py-3 border-l border-slate-100 dark:border-slate-800 space-y-1.5',
                              isBase && 'bg-indigo-50/30 dark:bg-indigo-950/15'
                            )}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[11px] text-slate-500">SLA:</span>
                              {op.slaOk === false ? (
                                <Badge variant="danger">SLA нарушен</Badge>
                              ) : op.slaOk === true ? (
                                <Badge variant="success">SLA OK</Badge>
                              ) : (
                                <span className="text-slate-400">—</span>
                              )}
                            </div>

                            <div className="flex items-center justify-between gap-2 font-mono">
                              <span className="text-[11px] font-sans text-slate-500">RPS:</span>
                              <span className="inline-flex items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-100">
                                {fmtMetricVal(op.avgRps, 'rps')} оп/с
                                {!isBase && <DeltaPill delta={dRps} />}
                              </span>
                            </div>

                            <div className="flex items-center justify-between gap-2 font-mono">
                              <span className="text-[11px] font-sans text-slate-500">p95:</span>
                              <span className="inline-flex items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-100">
                                {fmtMetricVal(op.p95Ms, 'ms')} мс
                                {!isBase && <DeltaPill delta={dP95} />}
                              </span>
                            </div>

                            <div className="flex items-center justify-between gap-2 font-mono">
                              <span className="text-[11px] font-sans text-slate-500">p99:</span>
                              <span className="inline-flex items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-100">
                                {fmtMetricVal(op.p99Ms, 'ms')} мс
                                {!isBase && <DeltaPill delta={dP99} />}
                              </span>
                            </div>

                            <div className="flex items-center justify-between gap-2 font-mono">
                              <span className="text-[11px] font-sans text-slate-500">Ошибки:</span>
                              <span className="inline-flex items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-100">
                                {fmtMetricVal(op.errorPct, 'pct')}
                                {!isBase && <DeltaPill delta={dErr} />}
                              </span>
                            </div>

                            {(op.p50Ms != null || op.p90Ms != null) && (
                              <div className="pt-0.5 text-[10px] font-mono text-slate-400">
                                p50: {fmtMetricVal(op.p50Ms, 'ms')} мс · p90: {fmtMetricVal(op.p90Ms, 'ms')} мс
                              </div>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </CardBody>
        </Card>
      )}
    </div>
  );
}
