import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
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
  AlertTriangle,
  ArrowLeft,
  Check,
  Clipboard,
  Download,
  ExternalLink,
  GitCompare,
  Search,
  Star,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/lib/api';
import { useTheme } from '@/context/ThemeContext';
import { UNIFIED_CHART_COLORS, hexToRgba } from '@/lib/chartTheme';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  Input,
  KpiTile,
  PageHeader,
  SegmentedControl,
  Select,
  Spinner,
} from '@/components/ui/primitives';
import {
  cn,
  conclusionVariant,
  copyToClipboard,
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
    label: 'Пиковый RPS',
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
    label: 'Доля ошибок',
    unit: '%',
    polarity: 'lower',
    kind: 'pct',
  },
  {
    key: 'dropped',
    label: 'Пропущенные итерации (dropped)',
    unit: '',
    polarity: 'lower',
    kind: 'int',
  },
];

const OP_CHART_METRIC_OPTIONS: { value: 'p95Ms' | 'p99Ms' | 'avgRps'; label: string }[] = [
  { value: 'p95Ms', label: 'p95 мс' },
  { value: 'p99Ms', label: 'p99 мс' },
  { value: 'avgRps', label: 'Средний RPS' },
];

const STEP_CHART_MODE_OPTIONS: { value: 'both' | 'rps' | 'p95'; label: string }[] = [
  { value: 'both', label: 'RPS + p95' },
  { value: 'rps', label: 'Только RPS' },
  { value: 'p95', label: 'Только p95' },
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
    return { text: '0.0%', tone: 'neutral' };
  }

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

  if (pct >= 1) {
    return { text: pctStr, tone: 'good' };
  }
  if (pct <= -1) {
    return { text: pctStr, tone: 'bad' };
  }
  return { text: pctStr, tone: 'neutral' };
}

const DeltaPill = React.memo(function DeltaPill({ delta }: { delta: DeltaInfo | null }) {
  if (!delta) return null;
  const cls =
    delta.tone === 'good'
      ? 'bg-emerald-50/90 text-emerald-700 ring-emerald-200/90 dark:bg-emerald-500/15 dark:text-emerald-300 dark:ring-emerald-400/30'
      : delta.tone === 'bad'
        ? 'bg-rose-50/90 text-rose-700 ring-rose-200/90 dark:bg-rose-500/15 dark:text-rose-200 dark:ring-rose-400/30'
        : delta.tone === 'warn'
          ? 'bg-amber-50/90 text-amber-800 ring-amber-200/90 dark:bg-amber-500/15 dark:text-amber-200 dark:ring-amber-400/30'
          : 'bg-slate-100 text-slate-600 ring-slate-200/90 dark:bg-[#1c263a] dark:text-slate-300 dark:ring-[#2e3c59]';

  return (
    <span
      title={delta.tooltip}
      className={cn(
        'inline-flex items-center rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none ring-1 ring-inset tabular-nums whitespace-nowrap',
        cls
      )}
    >
      {delta.text}
    </span>
  );
});

function runShortTitle(r: CompareRunDto): string {
  const v = r.versionNumber != null ? ` · v${r.versionNumber}` : '';
  const p = r.profileName ? ` (${r.profileName})` : '';
  return `#${r.id}${v}${p}`;
}

type OpMatrixFilterMode = 'all' | 'diff' | 'regressed';

interface PrecomputedOpCell {
  runId: number;
  isBase: boolean;
  present: boolean;
  slaOk: boolean | null | undefined;
  avgLabel: 'avg' | 'p50';
  rpsFormatted: string;
  avgMsFormatted: string;
  p95Formatted: string;
  p99Formatted: string;
  errFormatted: string;
  dRps: DeltaInfo | null;
  dAvgMs: DeltaInfo | null;
  dP95: DeltaInfo | null;
  dP99: DeltaInfo | null;
  dErr: DeltaInfo | null;
}

interface PrecomputedOpRow {
  opName: string;
  opNameLower: string;
  slaThresholdMs: number | null | undefined;
  slaPercentile: number | null | undefined;
  isRegressed: boolean;
  isDifferent: boolean;
  cells: PrecomputedOpCell[];
}

const OperationComparisonRow = React.memo(function OperationComparisonRow({ row }: { row: PrecomputedOpRow }) {
  return (
    <tr className="hover:bg-slate-50/70 dark:hover:bg-[#151e30] align-top">
      <td
        className={cn(
          'px-4 py-2.5 sticky left-0 bg-white dark:bg-[#111723] z-10',
          row.isRegressed && 'border-l-2 border-l-rose-500'
        )}
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-semibold text-slate-900 dark:text-slate-100 break-all">
            {row.opName}
          </span>
          {row.isRegressed && <Badge variant="danger">Деградация</Badge>}
        </div>
        {row.slaThresholdMs != null && (
          <div className="mt-0.5 text-[11px] text-slate-400 dark:text-slate-500 tabular-nums">
            SLA: p{row.slaPercentile || 95} ≤ {row.slaThresholdMs} мс
          </div>
        )}
      </td>

      {row.cells.map((cell) => {
        if (!cell.present) {
          return (
            <td
              key={cell.runId}
              className="px-4 py-2.5 text-slate-400 dark:text-slate-500 border-l border-slate-100 dark:border-[#1e283c]"
            >
              Нет в прогоне
            </td>
          );
        }

        return (
          <td
            key={cell.runId}
            className="px-4 py-2.5 border-l border-slate-100 dark:border-[#1e283c] space-y-1 tabular-nums"
          >
            <div className="flex items-center justify-between gap-2 pb-0.5">
              <span className="text-[11px] text-slate-400 dark:text-slate-500">Статус SLA</span>
              {cell.slaOk === false ? (
                <Badge variant="danger" dot>
                  SLA нарушен
                </Badge>
              ) : cell.slaOk === true ? (
                <Badge variant="success" dot>
                  SLA OK
                </Badge>
              ) : (
                <span className="text-slate-400">—</span>
              )}
            </div>

            <div className="flex items-center justify-between gap-2 font-mono">
              <span className="text-[11px] font-sans text-slate-500 dark:text-slate-400">RPS</span>
              <span className="inline-flex items-center gap-1.5 font-semibold text-slate-900 dark:text-slate-100">
                {cell.rpsFormatted} оп/с
                {!cell.isBase && <DeltaPill delta={cell.dRps} />}
              </span>
            </div>

            <div className="flex items-center justify-between gap-2 font-mono">
              <span className="text-[11px] font-sans text-slate-500 dark:text-slate-400">{cell.avgLabel}</span>
              <span className="inline-flex items-center gap-1.5 font-medium text-slate-700 dark:text-slate-300">
                {cell.avgMsFormatted} мс
                {!cell.isBase && <DeltaPill delta={cell.dAvgMs} />}
              </span>
            </div>

            <div className="flex items-center justify-between gap-2 font-mono">
              <span className="text-[11px] font-sans text-slate-500 dark:text-slate-400">p95</span>
              <span className="inline-flex items-center gap-1.5 font-semibold text-slate-900 dark:text-slate-100">
                {cell.p95Formatted} мс
                {!cell.isBase && <DeltaPill delta={cell.dP95} />}
              </span>
            </div>

            <div className="flex items-center justify-between gap-2 font-mono">
              <span className="text-[11px] font-sans text-slate-500 dark:text-slate-400">p99</span>
              <span className="inline-flex items-center gap-1.5 font-semibold text-slate-900 dark:text-slate-100">
                {cell.p99Formatted} мс
                {!cell.isBase && <DeltaPill delta={cell.dP99} />}
              </span>
            </div>

            <div className="flex items-center justify-between gap-2 font-mono">
              <span className="text-[11px] font-sans text-slate-500 dark:text-slate-400">Ошибки</span>
              <span className="inline-flex items-center gap-1.5 font-semibold text-slate-900 dark:text-slate-100">
                {cell.errFormatted}
                {!cell.isBase && <DeltaPill delta={cell.dErr} />}
              </span>
            </div>
          </td>
        );
      })}
    </tr>
  );
});

interface CompareChartsSectionProps {
  allOperationNames: string[];
  allStepsMeta: { stepNo: number; label: string }[];
  opChartMetric: 'p95Ms' | 'p99Ms' | 'avgRps';
  onChangeOpChartMetric: (next: 'p95Ms' | 'p99Ms' | 'avgRps') => void;
  opBarChartData: any;
  opBarChartOptions: ChartOptions<'bar'>;
  stepChartMode: 'both' | 'rps' | 'p95';
  onChangeStepChartMode: (next: 'both' | 'rps' | 'p95') => void;
  stepLineChartData: any;
  stepLineChartOptions: ChartOptions<'line'>;
}

const CompareChartsSection = React.memo(function CompareChartsSection({
  allOperationNames,
  allStepsMeta,
  opChartMetric,
  onChangeOpChartMetric,
  opBarChartData,
  opBarChartOptions,
  stepChartMode,
  onChangeStepChartMode,
  stepLineChartData,
  stepLineChartOptions,
}: CompareChartsSectionProps) {
  return (
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
      <Card>
        <CardHeader>
          <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            Сравнение по операциям сценария
          </span>
          <SegmentedControl<'p95Ms' | 'p99Ms' | 'avgRps'>
            size="xs"
            value={opChartMetric}
            onChange={onChangeOpChartMetric}
            options={OP_CHART_METRIC_OPTIONS}
          />
        </CardHeader>
        <CardBody>
          {allOperationNames.length === 0 ? (
            <EmptyState title="Пооперационные метрики отсутствуют" />
          ) : (
            <div className="h-68">
              <Bar data={opBarChartData} options={opBarChartOptions} />
            </div>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader>
          <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            RPS и p95 по ступеням нагрузки
          </span>
          <SegmentedControl<'both' | 'rps' | 'p95'>
            size="xs"
            value={stepChartMode}
            onChange={onChangeStepChartMode}
            options={STEP_CHART_MODE_OPTIONS}
          />
        </CardHeader>
        <CardBody>
          {allStepsMeta.length === 0 ? (
            <EmptyState
              title="Ступени нагрузки не выделены"
              description="Сравниваемые прогоны выполнялись с постоянным профилем без многоступенчатой лестницы."
            />
          ) : (
            <div className="h-68">
              <Line data={stepLineChartData} options={stepLineChartOptions} />
            </div>
          )}
        </CardBody>
      </Card>
    </div>
  );
});

export function RunsComparePage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === 'dark';

  const baseParamId = useMemo(() => {
    const raw = Number(searchParams.get('base') || '');
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }, [searchParams]);

  const [baselineId, setBaselineId] = useState<number | null>(baseParamId);
  const [opChartMetric, setOpChartMetric] = useState<'p95Ms' | 'p99Ms' | 'avgRps'>('p95Ms');
  const [stepChartMode, setStepChartMode] = useState<'both' | 'rps' | 'p95'>('both');
  const [opFilterMode, setOpFilterMode] = useState<OpMatrixFilterMode>('all');
  const [opSearch, setOpSearch] = useState('');
  const deferredOpSearch = useDeferredValue(opSearch);
  const [copiedMd, setCopiedMd] = useState(false);

  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevBaseParamIdRef = useRef<number | null>(baseParamId);

  if (prevBaseParamIdRef.current !== baseParamId) {
    prevBaseParamIdRef.current = baseParamId;
    if (baseParamId !== baselineId) {
      setBaselineId(baseParamId);
    }
  }

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const idsList = useMemo(() => {
    const raw = (searchParams.get('ids') || '')
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    return Array.from(new Set(raw));
  }, [searchParams]);

  const canonicalIdsKey = useMemo(
    () => [...idsList].sort((a, b) => a - b).join(','),
    [idsList]
  );

  const { data, isLoading, isFetching, error } = useQuery<CompareRunsResponse>({
    queryKey: ['runs-compare', canonicalIdsKey],
    queryFn: async ({ signal }) => {
      const res = await apiFetch(`/api/v1/runs/compare?ids=${canonicalIdsKey}`, { signal });
      if (Array.isArray(res)) return { runs: res as CompareRunDto[] };
      return (res as CompareRunsResponse) || { runs: [] };
    },
    enabled: idsList.length >= 1,
    staleTime: 30_000,
    placeholderData: keepPreviousData,
    refetchIntervalInBackground: false,
  });

  const selectBaseline = useCallback(
    (nextId: number) => {
      setBaselineId(nextId);
      const nextParams = new URLSearchParams(searchParams);
      nextParams.set('base', String(nextId));
      setSearchParams(nextParams, { replace: true });
    },
    [searchParams, setSearchParams]
  );

  const removeRunFromComparison = useCallback(
    (removeId: number) => {
      const nextIds = idsList.filter((x) => x !== removeId);
      if (nextIds.length === 0) return;
      const nextCanonicalKey = [...nextIds].sort((a, b) => a - b).join(',');
      if (data?.runs) {
        qc.setQueryData<CompareRunsResponse>(['runs-compare', nextCanonicalKey], {
          ...data,
          runs: data.runs.filter((r) => r.id !== removeId),
        });
      }
      if (baselineId === removeId) {
        setBaselineId(null);
      }
      const nextParams = new URLSearchParams(searchParams);
      nextParams.set('ids', nextIds.join(','));
      if (Number(nextParams.get('base')) === removeId) {
        nextParams.delete('base');
      }
      setSearchParams(nextParams, { replace: true });
    },
    [idsList, data, qc, baselineId, searchParams, setSearchParams]
  );

  const runs = useMemo<CompareRunDto[]>(() => {
    const raw = data?.runs || [];
    if (raw.length === 0) return raw;
    const orderMap = new Map<number, number>(idsList.map((id, idx) => [id, idx]));
    const matching = raw.filter((r) => orderMap.has(r.id));
    if (matching.length === 0) {
      return isFetching ? raw : [];
    }
    matching.sort((a, b) => (orderMap.get(a.id) ?? 0) - (orderMap.get(b.id) ?? 0));
    return matching;
  }, [data, idsList, isFetching]);

  // Синхронное определение базового прогона (без post-mount useEffect -> setBaselineId, исключает двойную инициализацию Chart.js)
  const defaultBaselineId = useMemo<number | null>(() => {
    if (runs.length === 0) return null;
    if (baseParamId != null && runs.some((r) => r.id === baseParamId)) return baseParamId;
    const pinned = runs.find((r) => r.baseline);
    if (pinned) return pinned.id;
    let earliest = runs[0];
    let earliestTs = earliest.startedAt ? Date.parse(earliest.startedAt) : 0;
    for (let i = 1; i < runs.length; i += 1) {
      const r = runs[i];
      const ts = r.startedAt ? Date.parse(r.startedAt) : 0;
      if (ts && earliestTs && ts !== earliestTs) {
        if (ts < earliestTs) {
          earliest = r;
          earliestTs = ts;
        }
      } else if (r.id < earliest.id) {
        earliest = r;
        earliestTs = ts;
      }
    }
    return earliest.id;
  }, [runs, baseParamId]);

  const effectiveBaselineId = useMemo<number | null>(() => {
    if (runs.length === 0) return null;
    if (baselineId != null && runs.some((r) => r.id === baselineId)) return baselineId;
    return defaultBaselineId;
  }, [runs, baselineId, defaultBaselineId]);

  const baselineRun = useMemo(
    () => (effectiveBaselineId != null ? runs.find((r) => r.id === effectiveBaselineId) : null) || runs[0] || null,
    [runs, effectiveBaselineId]
  );

  const orderedRuns = useMemo(() => {
    if (!baselineRun) return runs;
    return [baselineRun, ...runs.filter((r) => r.id !== baselineRun.id)];
  }, [runs, baselineRun]);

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

  // Предрасчёт всех пооперационных метрик и дельт один раз до фильтрации по deferredOpSearch
  const precomputedOpMatrix = useMemo(() => {
    const rows: PrecomputedOpRow[] = [];
    let regressedCount = 0;
    let diffCount = 0;

    if (!baselineRun) {
      return { rows, regressedCount, diffCount };
    }

    const baseMap = opMapByRun.get(baselineRun.id);
    const hasCandidates = orderedRuns.length > 1;

    for (const opName of allOperationNames) {
      const baseOp = baseMap?.get(opName);
      const baseAvgOrMedMs = baseOp ? ((baseOp as any).avgMs ?? baseOp.p50Ms) : null;
      let sampleOp: CompareOpDto | undefined = baseOp;
      let rowRegressed = !hasCandidates && baseOp?.slaOk === false;
      let rowDifferent = rowRegressed;

      const cells: PrecomputedOpCell[] = orderedRuns.map((r) => {
        const isBase = r.id === baselineRun.id;
        const op = opMapByRun.get(r.id)?.get(opName);
        if (!sampleOp && op) sampleOp = op;

        if (!op) {
          if (!isBase && Boolean(op) !== Boolean(baseOp)) {
            rowDifferent = true;
          }
          return {
            runId: r.id,
            isBase,
            present: false,
            slaOk: undefined,
            avgLabel: 'p50',
            rpsFormatted: '—',
            avgMsFormatted: '—',
            p95Formatted: '—',
            p99Formatted: '—',
            errFormatted: '—',
            dRps: null,
            dAvgMs: null,
            dP95: null,
            dP99: null,
            dErr: null,
          };
        }

        const avgOrMedMs = (op as any).avgMs ?? op.p50Ms;
        const avgLabel: 'avg' | 'p50' = (op as any).avgMs != null ? 'avg' : 'p50';

        const dRps = !isBase ? computeDelta(op.avgRps, baseOp?.avgRps, 'higher', 'rps') : null;
        const dAvgMs = !isBase ? computeDelta(avgOrMedMs, baseAvgOrMedMs, 'lower', 'ms') : null;
        const dP95 = !isBase ? computeDelta(op.p95Ms, baseOp?.p95Ms, 'lower', 'ms') : null;
        const dP99 = !isBase ? computeDelta(op.p99Ms, baseOp?.p99Ms, 'lower', 'ms') : null;
        const dErr = !isBase ? computeDelta(op.errorPct, baseOp?.errorPct, 'lower', 'pct') : null;

        if (!isBase) {
          if (!baseOp) {
            rowDifferent = true;
          }
          const cellRegressed =
            op.slaOk === false ||
            dP95?.tone === 'bad' ||
            dP99?.tone === 'bad' ||
            dRps?.tone === 'bad' ||
            dErr?.tone === 'bad';

          const cellDifferent =
            cellRegressed ||
            op.slaOk !== baseOp?.slaOk ||
            (dRps != null && dRps.tone !== 'neutral') ||
            (dAvgMs != null && dAvgMs.tone !== 'neutral') ||
            (dP95 != null && dP95.tone !== 'neutral') ||
            (dP99 != null && dP99.tone !== 'neutral') ||
            (dErr != null && dErr.tone !== 'neutral');

          if (cellRegressed) rowRegressed = true;
          if (cellDifferent) rowDifferent = true;
        }

        return {
          runId: r.id,
          isBase,
          present: true,
          slaOk: op.slaOk,
          avgLabel,
          rpsFormatted: fmtMetricVal(op.avgRps, 'rps'),
          avgMsFormatted: fmtMetricVal(avgOrMedMs, 'ms'),
          p95Formatted: fmtMetricVal(op.p95Ms, 'ms'),
          p99Formatted: fmtMetricVal(op.p99Ms, 'ms'),
          errFormatted: fmtMetricVal(op.errorPct, 'pct'),
          dRps,
          dAvgMs,
          dP95,
          dP99,
          dErr,
        };
      });

      if (rowRegressed) regressedCount += 1;
      if (rowDifferent) diffCount += 1;

      rows.push({
        opName,
        opNameLower: opName.toLowerCase(),
        slaThresholdMs: sampleOp?.slaThresholdMs,
        slaPercentile: sampleOp?.slaPercentile,
        isRegressed: rowRegressed,
        isDifferent: rowDifferent,
        cells,
      });
    }

    return { rows, regressedCount, diffCount };
  }, [baselineRun, orderedRuns, opMapByRun, allOperationNames]);

  const filteredOpRows = useMemo(() => {
    const q = deferredOpSearch.trim().toLowerCase();
    if (opFilterMode === 'all' && !q) return precomputedOpMatrix.rows;
    return precomputedOpMatrix.rows.filter((row) => {
      if (opFilterMode === 'regressed' && !row.isRegressed) return false;
      if (opFilterMode === 'diff' && !row.isDifferent) return false;
      if (q && !row.opNameLower.includes(q)) return false;
      return true;
    });
  }, [precomputedOpMatrix.rows, opFilterMode, deferredOpSearch]);

  const summaryTelemetry = useMemo(() => {
    if (!baselineRun) return null;
    const candidate = orderedRuns.length > 1 ? orderedRuns[orderedRuns.length - 1] : baselineRun;
    const isSelf = candidate.id === baselineRun.id;
    const dAvgRps = !isSelf ? computeDelta(candidate.avgRps, baselineRun.avgRps, 'higher', 'rps') : null;
    const dP95 = !isSelf ? computeDelta(candidate.p95Ms, baselineRun.p95Ms, 'lower', 'ms') : null;
    const dErr = !isSelf ? computeDelta(candidate.errorPct, baselineRun.errorPct, 'lower', 'pct') : null;

    let regressedOps = 0;
    let improvedOps = 0;
    let slaFailedOps = 0;
    const candIdx = orderedRuns.length - 1;

    for (const row of precomputedOpMatrix.rows) {
      const cCell = row.cells[candIdx];
      if (!cCell?.present) continue;
      if (cCell.slaOk === false) slaFailedOps += 1;
      if (!isSelf && cCell.dP95) {
        if (cCell.dP95.tone === 'bad') regressedOps += 1;
        else if (cCell.dP95.tone === 'good') improvedOps += 1;
      }
    }

    return {
      candidate,
      isSelf,
      dAvgRps,
      dP95,
      dErr,
      regressedOps,
      improvedOps,
      slaFailedOps,
    };
  }, [baselineRun, orderedRuns, precomputedOpMatrix.rows]);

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
            boxWidth: 10,
            boxHeight: 10,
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
  }, [isDark, opChartMetric]);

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
          borderWidth: 2,
          pointRadius: 3,
          pointHoverRadius: 4.5,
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
          pointRadius: 3,
          pointStyle: stepChartMode === 'both' ? 'rectRot' : 'circle',
          pointHoverRadius: 4.5,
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
            boxWidth: 10,
            boxHeight: 10,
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

    lines.push('## 2. Сводная матрица KPI');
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

    if (precomputedOpMatrix.rows.length > 0) {
      lines.push('## 3. Сравнение по операциям (SLA и задержки)');
      lines.push('');
      lines.push('| Операция | Прогон | Средний RPS | p95, мс | p99, мс | Ошибки, % | SLA |');
      lines.push('| :--- | :--- | ---: | ---: | ---: | ---: | :---: |');
      for (const opRow of precomputedOpMatrix.rows) {
        opRow.cells.forEach((cell, idx) => {
          const rpsCell = `${cell.rpsFormatted}${cell.dRps ? ` (${cell.dRps.text})` : ''}`;
          const p95Cell = `${cell.p95Formatted}${cell.dP95 ? ` (${cell.dP95.text})` : ''}`;
          const p99Cell = `${cell.p99Formatted}${cell.dP99 ? ` (${cell.dP99.text})` : ''}`;
          const errCell = `${cell.errFormatted}${cell.dErr ? ` (${cell.dErr.text})` : ''}`;
          const slaCell = cell.present
            ? cell.slaOk === false
              ? 'FAIL'
              : cell.slaOk === true
                ? 'OK'
                : '—'
            : '—';

          lines.push(
            `| ${idx === 0 ? `**${opRow.opName}**` : ''} | #${cell.runId}${cell.isBase ? ' [База]' : ''} | ${rpsCell} | ${p95Cell} | ${p99Cell} | ${errCell} | ${slaCell} |`
          );
        });
      }
      lines.push('');
    }

    return lines.join('\n');
  }, [baselineRun, orderedRuns, precomputedOpMatrix.rows]);

  const handleCopyMarkdown = useCallback(async () => {
    const md = buildMarkdownComparison();
    if (!md) return;
    const ok = await copyToClipboard(md);
    if (ok) {
      setCopiedMd(true);
      toast.success('Markdown-сравнение скопировано в буфер обмена');
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedMd(false), 2400);
    } else {
      toast.error('Не удалось скопировать Markdown-сравнение');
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

  const opFilterOptions = useMemo(
    () => [
      { value: 'all' as OpMatrixFilterMode, label: 'Все', count: allOperationNames.length },
      {
        value: 'diff' as OpMatrixFilterMode,
        label: 'Только деградации / различия',
        count: precomputedOpMatrix.diffCount,
      },
      {
        value: 'regressed' as OpMatrixFilterMode,
        label: 'Только деградации',
        count: precomputedOpMatrix.regressedCount,
      },
    ],
    [allOperationNames.length, precomputedOpMatrix.diffCount, precomputedOpMatrix.regressedCount]
  );

  const breadcrumbsNode = (
    <nav className="inline-flex items-center gap-1.5">
      <Link to="/runs" className="hover:text-slate-900 dark:hover:text-slate-100 transition-colors">
        Запуски
      </Link>
      <span>/</span>
      <span className="text-slate-700 dark:text-slate-300 font-medium">Сравнение прогонов</span>
    </nav>
  );

  if (idsList.length === 0) {
    return (
      <div className="space-y-4">
        <PageHeader
          breadcrumbs={breadcrumbsNode}
          title="Сравнение прогонов"
          actions={
            <Button variant="outline" size="sm" onClick={() => navigate('/runs')}>
              <ArrowLeft className="h-3.5 w-3.5" />
              К списку запусков
            </Button>
          }
        />
        <Card>
          <EmptyState
            icon={<GitCompare className="h-5 w-5" />}
            title="Не выбраны прогоны для сравнения"
            description="Отметьте от 2 до 6 прогонов в журнале запусков и нажмите «Сравнить прогоны»."
          />
        </Card>
      </div>
    );
  }

  if ((isLoading || isFetching) && orderedRuns.length === 0 && !error) {
    return <Spinner label="Загрузка метрик сравниваемых прогонов…" />;
  }

  if (error || orderedRuns.length === 0) {
    return (
      <div className="space-y-4">
        <PageHeader
          breadcrumbs={breadcrumbsNode}
          title="Сравнение прогонов"
          actions={
            <Button variant="outline" size="sm" onClick={() => navigate('/runs')}>
              <ArrowLeft className="h-3.5 w-3.5" />
              К списку запусков
            </Button>
          }
        />
        <Card>
          <EmptyState
            icon={<GitCompare className="h-5 w-5" />}
            title="Не удалось загрузить сравнение прогонов"
            description={(error as any)?.message || 'Проверьте корректность ID прогонов в адресной строке.'}
          />
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <PageHeader
        breadcrumbs={breadcrumbsNode}
        title="Сравнение прогонов"
        badge={<Badge variant="neutral">{orderedRuns.length} прог.</Badge>}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-2.5 py-1 dark:border-[#2d3a54] dark:bg-[#111723]">
              <span className="text-xs font-medium text-slate-500 dark:text-slate-400 whitespace-nowrap">
                База:
              </span>
              <Select
                value={String(baselineRun?.id ?? '')}
                onChange={(e: React.ChangeEvent<HTMLSelectElement>) => selectBaseline(Number(e.target.value))}
                className="h-7 text-xs w-52 border-0 bg-transparent px-1.5 py-0 focus:ring-0"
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

            <Button variant="outline" size="sm" onClick={handleDownloadMarkdown} title="Скачать .md отчёт">
              <Download className="h-3.5 w-3.5" />
              .md
            </Button>
            <Button variant={copiedMd ? 'success' : 'primary'} size="sm" onClick={handleCopyMarkdown}>
              {copiedMd ? <Check className="h-3.5 w-3.5" /> : <Clipboard className="h-3.5 w-3.5" />}
              {copiedMd ? 'Скопировано' : 'Скопировать Markdown'}
            </Button>
          </div>
        }
      />

      {orderedRuns.length === 1 && (
        <div className="rounded-xl border border-amber-300 bg-amber-50/90 px-4 py-2.5 text-xs text-amber-900 dark:border-amber-500/35 dark:bg-amber-500/10 dark:text-amber-200 flex flex-wrap items-center justify-between gap-2">
          <span className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0" />
            <span>
              Выбран только 1 прогон (#{orderedRuns[0].id}). Отметьте в журнале минимум 2 прогона для расчёта дельт и
              регрессий.
            </span>
          </span>
          <Link to="/runs" className="font-semibold text-indigo-700 dark:text-indigo-300 hover:underline">
            К журналу запусков →
          </Link>
        </div>
      )}

      {/* Сводные KPI-плитки по последнему сравниваемому прогону относительно базы */}
      {summaryTelemetry && baselineRun && (
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
          <KpiTile
            label={`Средний RPS (#${summaryTelemetry.candidate.id})`}
            value={`${fmtMetricVal(summaryTelemetry.candidate.avgRps, 'rps')} оп/с`}
            rightSlot={<DeltaPill delta={summaryTelemetry.dAvgRps} />}
            meta={`База #${baselineRun.id}: ${fmtMetricVal(baselineRun.avgRps, 'rps')} · Пик: ${fmtMetricVal(
              summaryTelemetry.candidate.peakRps,
              'rps'
            )}`}
            tone={
              summaryTelemetry.dAvgRps?.tone === 'good'
                ? 'success'
                : summaryTelemetry.dAvgRps?.tone === 'bad'
                  ? 'danger'
                  : 'accent'
            }
          />

          <KpiTile
            label={`Отклик p95 (#${summaryTelemetry.candidate.id})`}
            value={`${fmtMetricVal(summaryTelemetry.candidate.p95Ms, 'ms')} мс`}
            rightSlot={<DeltaPill delta={summaryTelemetry.dP95} />}
            meta={`База #${baselineRun.id}: ${fmtMetricVal(baselineRun.p95Ms, 'ms')} мс · p99: ${fmtMetricVal(
              summaryTelemetry.candidate.p99Ms,
              'ms'
            )} мс`}
            tone={
              summaryTelemetry.dP95?.tone === 'good'
                ? 'success'
                : summaryTelemetry.dP95?.tone === 'bad'
                  ? 'danger'
                  : summaryTelemetry.dP95?.tone === 'warn'
                    ? 'warning'
                    : 'neutral'
            }
          />

          <KpiTile
            label={`Доля ошибок (#${summaryTelemetry.candidate.id})`}
            value={fmtMetricVal(summaryTelemetry.candidate.errorPct, 'pct')}
            rightSlot={<DeltaPill delta={summaryTelemetry.dErr} />}
            meta={`База #${baselineRun.id}: ${fmtMetricVal(baselineRun.errorPct, 'pct')} · Dropped: ${fmtMetricVal(
              summaryTelemetry.candidate.dropped,
              'int'
            )}`}
            tone={
              (summaryTelemetry.candidate.errorPct ?? 0) > 1 || summaryTelemetry.dErr?.tone === 'bad'
                ? 'danger'
                : summaryTelemetry.dErr?.tone === 'good'
                  ? 'success'
                  : 'neutral'
            }
          />

          <KpiTile
            label="Регрессии и SLA операций"
            value={
              summaryTelemetry.regressedOps === 0
                ? '0 регрессий'
                : `${summaryTelemetry.regressedOps} из ${allOperationNames.length} оп.`
            }
            rightSlot={
              <Badge variant={summaryTelemetry.slaFailedOps > 0 ? 'danger' : 'success'} dot>
                {summaryTelemetry.slaFailedOps > 0 ? `SLA fail: ${summaryTelemetry.slaFailedOps}` : 'SLA OK'}
              </Badge>
            }
            meta={`Ускорений p95: ${summaryTelemetry.improvedOps} · #${summaryTelemetry.candidate.id} vs #${baselineRun.id}`}
            tone={
              summaryTelemetry.regressedOps > 0 || summaryTelemetry.slaFailedOps > 0
                ? 'danger'
                : summaryTelemetry.improvedOps > 0
                  ? 'success'
                  : 'neutral'
            }
          />
        </div>
      )}

      {/* 1. Сводная матрица KPI и дельт */}
      <Card className="overflow-hidden">
        <CardHeader>
          <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            Сводная матрица KPI и отклонений
          </span>
          <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-500 dark:text-slate-400">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-emerald-500" /> улучшение
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-rose-500" /> регрессия (&gt; +5% задержки / снижение RPS)
            </span>
          </div>
        </CardHeader>
        <CardBody className="p-0 overflow-x-auto">
          <table className="w-full text-xs border-collapse tabular-nums">
            <thead>
              <tr className="border-b border-slate-200/90 bg-slate-50/90 dark:border-[#1e283c] dark:bg-[#0d1320]">
                <th className="text-left px-4 py-2.5 font-semibold text-slate-600 dark:text-slate-300 min-w-[215px] sticky left-0 bg-slate-50 dark:bg-[#0d1320] z-10">
                  Показатель
                </th>
                {orderedRuns.map((r, idx) => {
                  const isBase = r.id === baselineRun?.id;
                  const st = runStatusMeta(r.status);
                  const color = UNIFIED_CHART_COLORS[idx % UNIFIED_CHART_COLORS.length];
                  return (
                    <th
                      key={r.id}
                      className="text-left px-4 py-2.5 min-w-[200px] align-top border-l border-slate-100 dark:border-[#1e283c]"
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <div className="flex items-center gap-1.5">
                          <span
                            className="h-2 w-2 rounded-full shrink-0"
                            style={{ backgroundColor: color }}
                          />
                          <Link
                            to={`/runs/${r.id}`}
                            className="font-mono text-xs font-bold text-indigo-700 dark:text-indigo-300 hover:underline inline-flex items-center gap-1"
                          >
                            #{r.id}
                            <ExternalLink className="h-3 w-3 opacity-70" />
                          </Link>
                          {r.versionNumber != null && <Badge variant="neutral">v{r.versionNumber}</Badge>}
                        </div>
                        {isBase ? (
                          <Badge variant="info">База</Badge>
                        ) : (
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => selectBaseline(r.id)}
                              className="rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-600 hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-300 dark:hover:border-indigo-500/50 dark:hover:bg-indigo-500/15 dark:hover:text-indigo-200 cursor-pointer transition-colors"
                              title="Сделать этот прогон базовым столбцом сравнения"
                            >
                              Сделать базой
                            </button>
                            {orderedRuns.length > 2 && (
                              <button
                                type="button"
                                onClick={() => removeRunFromComparison(r.id)}
                                title={`Убрать #${r.id} из сравнения`}
                                aria-label={`Убрать прогон #${r.id} из сравнения`}
                                className="rounded-md p-0.5 text-slate-400 hover:bg-slate-200/70 hover:text-rose-600 dark:hover:bg-[#1e283d] dark:hover:text-rose-400 cursor-pointer transition-colors"
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        )}
                      </div>

                      <div
                        className="mt-1 font-medium text-slate-800 dark:text-slate-200 truncate"
                        title={r.scriptName}
                      >
                        {r.scriptName}
                      </div>

                      <div className="mt-1 flex flex-wrap items-center gap-1">
                        {r.baseline && (
                          <Badge variant="warning">
                            <Star className="h-2.5 w-2.5 fill-current" />
                            Эталон
                          </Badge>
                        )}
                        {r.profileName && <Badge variant="neutral">{r.profileName}</Badge>}
                        {r.conclusion ? (
                          <Badge variant={conclusionVariant(r.conclusion)}>{r.conclusion}</Badge>
                        ) : (
                          <Badge variant={st.variant}>{st.label}</Badge>
                        )}
                      </div>

                      <div className="mt-1 text-[11px] font-normal text-slate-400 dark:text-slate-500">
                        {fmtShortDate(r.startedAt)} · {fmtDurationSec(r.durationSec)}
                        {r.generatorCount ? ` · ${r.generatorCount} ген.` : ''}
                      </div>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-[#1a2336]">
              {KPI_ROWS.map((row) => {
                const baseVal = baselineRun ? (baselineRun[row.key] as number | null | undefined) : null;
                return (
                  <tr key={String(row.key)} className="hover:bg-slate-50/70 dark:hover:bg-[#151e30]">
                    <td className="px-4 py-2 font-medium text-slate-700 dark:text-slate-300 sticky left-0 bg-white dark:bg-[#111723] z-10">
                      <div className="flex items-baseline justify-between gap-2">
                        <span>{row.label}</span>
                        {row.unit && <span className="text-[10px] text-slate-400">{row.unit}</span>}
                      </div>
                    </td>
                    {orderedRuns.map((r) => {
                      const isBase = r.id === baselineRun?.id;
                      const val = r[row.key] as number | null | undefined;
                      const formatted = fmtMetricVal(val, row.kind);
                      const delta = !isBase ? computeDelta(val, baseVal, row.polarity, row.kind) : null;
                      return (
                        <td
                          key={r.id}
                          className="px-4 py-2 border-l border-slate-100 dark:border-[#1e283c] font-mono tabular-nums"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[13px] font-semibold text-slate-900 dark:text-slate-100">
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
      <CompareChartsSection
        allOperationNames={allOperationNames}
        allStepsMeta={allStepsMeta}
        opChartMetric={opChartMetric}
        onChangeOpChartMetric={setOpChartMetric}
        opBarChartData={opBarChartData}
        opBarChartOptions={opBarChartOptions}
        stepChartMode={stepChartMode}
        onChangeStepChartMode={setStepChartMode}
        stepLineChartData={stepLineChartData}
        stepLineChartOptions={stepLineChartOptions}
      />

      {/* 3. Детальная пооперационная матрица регрессий */}
      {allOperationNames.length > 0 && (
        <Card className="overflow-hidden">
          <CardHeader className="flex-wrap gap-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Пооперационная матрица регрессий (SLA, RPS, p50, p95, p99, ошибки)
              </span>
              <Badge variant="neutral">
                {filteredOpRows.length === allOperationNames.length
                  ? `${allOperationNames.length} оп.`
                  : `${filteredOpRows.length} из ${allOperationNames.length} оп.`}
              </Badge>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {allOperationNames.length >= 4 && (
                <div className="relative w-48">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-400" />
                  <Input
                    value={opSearch}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) => setOpSearch(e.target.value)}
                    onKeyDown={(e: React.KeyboardEvent<HTMLInputElement>) => {
                      if (e.key === 'Escape' && opSearch) {
                        e.preventDefault();
                        e.stopPropagation();
                        setOpSearch('');
                      }
                    }}
                    placeholder="Фильтр операций…"
                    className="h-7 pl-7 pr-6 text-xs"
                  />
                  {opSearch && (
                    <button
                      type="button"
                      onClick={() => setOpSearch('')}
                      aria-label="Очистить фильтр операций"
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>
              )}

              <SegmentedControl<OpMatrixFilterMode>
                size="xs"
                value={opFilterMode}
                onChange={setOpFilterMode}
                options={opFilterOptions}
              />
            </div>
          </CardHeader>
          <CardBody className="p-0 overflow-x-auto">
            {filteredOpRows.length === 0 ? (
              <EmptyState
                title={
                  opFilterMode === 'regressed'
                    ? 'Деградаций по операциям не обнаружено'
                    : opFilterMode === 'diff'
                      ? 'Значимых различий или деградаций между прогонами нет'
                      : 'Операции по запросу не найдены'
                }
                description={
                  opSearch
                    ? `По фильтру «${opSearch}» нет совпадающих операций в выбранном режиме.`
                    : `Все ${allOperationNames.length} операций укладываются в базовые показатели прогона #${baselineRun?.id}.`
                }
                action={
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() => {
                      setOpFilterMode('all');
                      setOpSearch('');
                    }}
                  >
                    Показать все операции ({allOperationNames.length})
                  </Button>
                }
              />
            ) : (
              <table className="w-full text-xs border-collapse tabular-nums">
                <thead>
                  <tr className="border-b border-slate-200/90 bg-slate-50/90 dark:border-[#1e283c] dark:bg-[#0d1320]">
                    <th className="text-left px-4 py-2.5 font-semibold text-slate-600 dark:text-slate-300 min-w-[190px] sticky left-0 bg-slate-50 dark:bg-[#0d1320] z-10">
                      Операция / порог SLA
                    </th>
                    {orderedRuns.map((r) => {
                      const isBase = r.id === baselineRun?.id;
                      return (
                        <th
                          key={r.id}
                          className="text-left px-4 py-2.5 font-semibold text-slate-700 dark:text-slate-200 min-w-[235px] border-l border-slate-100 dark:border-[#1e283c]"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono">
                              #{r.id}
                              {r.versionNumber != null ? ` · v${r.versionNumber}` : ''}
                              {r.profileName ? ` · ${r.profileName}` : ''}
                            </span>
                            {isBase ? (
                              <Badge variant="info">База</Badge>
                            ) : (
                              <button
                                type="button"
                                onClick={() => selectBaseline(r.id)}
                                className="rounded-md border border-slate-200 bg-white px-2 py-0.5 font-sans text-[11px] font-medium text-slate-600 hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-300 dark:hover:border-indigo-500/50 dark:hover:bg-indigo-500/15 dark:hover:text-indigo-200 cursor-pointer transition-colors"
                                title="Сделать этот прогон базовым столбцом сравнения"
                              >
                                Сделать базой
                              </button>
                            )}
                          </div>
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-[#1a2336]">
                  {filteredOpRows.map((row) => (
                    <OperationComparisonRow key={row.opName} row={row} />
                  ))}
                </tbody>
              </table>
            )}
          </CardBody>
        </Card>
      )}
    </div>
  );
}
