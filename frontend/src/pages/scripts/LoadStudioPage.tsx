import React, {
  startTransition,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Chart as ChartJS,
  CategoryScale,
  Filler,
  Legend,
  LinearScale,
  LineElement,
  PointElement,
  Title,
  Tooltip,
} from 'chart.js';
import { Line } from 'react-chartjs-2';
import { apiFetch, apiUpload } from '@/lib/api';
import { useTheme } from '@/context/ThemeContext';
import {
  buildUnifiedLineOptions,
  createLinearZonesAndStepsPlugin,
  hexToRgba,
  type LinearStepSpan,
  type LinearZoneBand,
  UNIFIED_CHART_COLORS,
} from '@/lib/chartTheme';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  Input,
  KpiTile,
  Modal,
  openModalStack,
  SegmentedControl,
  Select,
  Spinner,
  Switch,
  Textarea,
} from '@/components/ui/primitives';
import { useConfirm } from '@/components/ui/ConfirmContext';
import { useAuth } from '@/context/AuthContext';
import { confirmDiscardIfDirty, requestGuardedNavigate, useUnsavedChangesGuard } from '@/hooks/useUnsavedChangesGuard';
import { MonacoEditor } from '@/components/ui/MonacoEditor';
import { PromqlEditor } from '@/components/ui/PromqlEditor';
import { normalizeSourceId } from '@/components/ui/PromSourceSelect';
import { BatchScheduleModal, type BatchInitialSelection } from '@/components/schedule/BatchScheduleModal';
import {
  BasePushModal,
  type BasePushSectionKey,
  type BasePushSectionsState,
  type BasePushSyncMode,
} from '@/components/load/BasePushModal';
import { FormulaInput } from '@/components/load/FormulaInput';
import {
  type K6Stage,
  StageConstructor,
  parseStepsFromStages,
  stepUnitShort,
} from '@/components/load/StageConstructor';
import {
  buildMergedChartVars,
  expandChartPromqlWithValues,
  expandChartTitleWithValues,
} from '@/lib/promVariables';
import { ScriptHead } from './ScriptHead';
import {
  cn,
  copyToClipboard,
  fmtDurationSec,
  fmtShortDate,
  naturalCompare,
  parseDurationToSec,
  sortProfilesSmart,
} from '@/lib/utils';
import {
  AlertTriangle,
  ArrowDownUp,
  ArrowRight,
  CalendarPlus,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardCopy,
  ClipboardPaste,
  Copy,
  Download,
  ExternalLink,
  Flame,
  Folder,
  FolderOpen,
  FolderPlus,
  KeyRound,
  Layers,
  Maximize2,
  Minimize2,
  Pencil,
  Play,
  Plus,
  Save,
  Search,
  Send,
  Settings2,
  Star,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { toast } from 'sonner';

ChartJS.register(CategoryScale, LinearScale, PointElement, LineElement, Title, Tooltip, Filler, Legend);

const COLORS = UNIFIED_CHART_COLORS;
const EMPTY_STAGES: K6Stage[] = [];
const EMPTY_ARRAY: any[] = [];
const EMPTY_PROFILE_SUMMARY = Object.freeze({
  opsCnt: 0,
  peakRate: 0,
  peakVu: 0,
  maxDurSec: 0,
  warmup: '',
  envCnt: 0,
  gens: 1,
});

const EXECUTORS = [
  { value: 'constant-arrival-rate', short: 'Постоянная оп/с', label: 'constant-arrival-rate — постоянная интенсивность' },
  { value: 'ramping-arrival-rate', short: 'Ступени оп/с', label: 'ramping-arrival-rate — интенсивность по стадиям' },
  { value: 'constant-vus', short: 'Постоянные VU', label: 'constant-vus — постоянное число VU' },
  { value: 'ramping-vus', short: 'Ступени VU', label: 'ramping-vus — VU по стадиям' },
  { value: 'per-vu-iterations', short: 'Итерации / VU', label: 'per-vu-iterations — итерации на VU' },
  { value: 'shared-iterations', short: 'Общие итерации', label: 'shared-iterations — общее число итераций' },
];

const EXAMPLE_IMPORT_JSON = JSON.stringify(
  {
    profiles: [
      {
        name: 'Поиск максимума (5 ступеней)',
        generatorCount: 2,
        operations: [
          {
            name: 'createOrder',
            execFn: 'createOrder',
            enabled: true,
            executor: 'ramping-arrival-rate',
            scenario: {
              startRate: 0,
              timeUnit: '1s',
              preAllocatedVUs: 20,
              maxVUs: 150,
              warmup: { stages: 1 },
              stages: [
                { duration: '2m', target: 30 },
                { duration: '0s', target: 100 },
                { duration: '5m', target: 100 },
                { duration: '0s', target: 120 },
                { duration: '5m', target: 120 },
                { duration: '0s', target: 140 },
                { duration: '5m', target: 140 },
              ],
            },
            slaPercentile: 95,
            slaThresholdMs: 500,
            maxErrorPct: 1.0,
            failureSource: 'HTTP',
          },
        ],
        env: {
          BASE_URL: 'https://stand.example',
          API_TOKEN: '${secret:API_TOKEN}',
        },
        stop: {
          rateEnabled: true,
          minRatePct: 90,
          droppedEnabled: false,
          maxDroppedPct: 1,
          errorsEnabled: true,
          percentileEnabled: true,
          slaMultiplier: 1.5,
          consecutive: 4,
          windowSec: 60,
        },
      },
    ],
  },
  null,
  2
);

function defaultScenarioFor(exec: string): Record<string, any> {
  switch (exec) {
    case 'constant-arrival-rate':
      return { rate: 50, timeUnit: '1s', duration: '5m', preAllocatedVUs: 20, maxVUs: 100 };
    case 'ramping-arrival-rate':
      return {
        startRate: 0,
        timeUnit: '1s',
        preAllocatedVUs: 20,
        maxVUs: 100,
        stages: [
          { duration: '1m', target: 50 },
          { duration: '5m', target: 50 },
        ],
      };
    case 'constant-vus':
      return { vus: 10, duration: '5m' };
    case 'ramping-vus':
      return {
        startVUs: 0,
        stages: [
          { duration: '1m', target: 20 },
          { duration: '5m', target: 20 },
        ],
      };
    case 'per-vu-iterations':
      return { vus: 10, iterations: 20, maxDuration: '10m' };
    case 'shared-iterations':
      return { vus: 10, iterations: 200, maxDuration: '10m' };
    case 'externally-controlled':
      return { vus: 10, maxVUs: 50, duration: '10m' };
    default:
      return {};
  }
}

function allowedKeysForExecutor(exec: string): string[] {
  const tail = ['startTime', 'gracefulStop', 'env', 'tags'];
  switch (exec) {
    case 'constant-arrival-rate':
      return ['warmup', 'rate', 'timeUnit', 'duration', 'preAllocatedVUs', 'maxVUs', ...tail];
    case 'ramping-arrival-rate':
      return ['warmup', 'startRate', 'timeUnit', 'stages', 'preAllocatedVUs', 'maxVUs', ...tail];
    case 'constant-vus':
      return ['warmup', 'vus', 'duration', ...tail];
    case 'ramping-vus':
      return ['warmup', 'startVUs', 'stages', 'gracefulRampDown', ...tail];
    case 'per-vu-iterations':
    case 'shared-iterations':
      return ['vus', 'iterations', 'maxDuration', ...tail];
    case 'externally-controlled':
      return ['vus', 'maxVUs', 'duration', ...tail];
    default:
      return tail;
  }
}

function supportsConstantWarmup(exec: string): boolean {
  return exec === 'constant-arrival-rate' || exec === 'constant-vus';
}

function isRampingExecutor(exec: string): boolean {
  return exec === 'ramping-arrival-rate' || exec === 'ramping-vus';
}

function hasPacingDrawerFields(exec: string): boolean {
  return (
    exec === 'ramping-arrival-rate' ||
    exec === 'ramping-vus' ||
    exec === 'constant-arrival-rate' ||
    exec === 'externally-controlled'
  );
}

function applyWarmupTransitionToOp(
  op: any,
  nextWarmOn: boolean,
  nextWarmDur: string,
  forceGlobalDur = true
): any {
  const ex = op.executor || 'ramping-arrival-rate';
  const sc = { ...(op.scenario || {}) };
  const dur = nextWarmDur.trim() || '2m';

  if (isRampingExecutor(ex)) {
    const stages: K6Stage[] = Array.isArray(sc.stages) ? [...sc.stages] : [];
    const hadWarmStage = Number(sc.warmup?.stages) > 0;
    if (nextWarmOn) {
      const searchStart = hadWarmStage && stages.length > 1 ? 1 : 0;
      let firstMainTarget = ex.includes('arrival') ? 50 : 20;
      for (let i = searchStart; i < stages.length; i++) {
        const tVal = Number(stages[i]?.target) || 0;
        if (tVal > 0) {
          firstMainTarget = tVal;
          break;
        }
      }
      const warmTarget =
        firstMainTarget > 0 && firstMainTarget < 1
          ? Number(firstMainTarget.toFixed(3))
          : Math.max(1, Math.round(firstMainTarget));
      if (hadWarmStage && stages.length > 0) {
        const keepDur = !forceGlobalDur && stages[0]?.duration ? stages[0].duration : dur;
        stages[0] = { duration: keepDur, target: warmTarget };
      } else {
        stages.unshift({ duration: dur, target: warmTarget });
      }
      if (
        stages.length >= 3 &&
        Math.abs((Number(stages[1]?.target) || 0) - warmTarget) < 1e-6 &&
        Math.abs((Number(stages[2]?.target) || 0) - warmTarget) < 1e-6
      ) {
        stages[1] = { ...stages[1], duration: '0s' };
      }
      sc.stages = stages;
      sc.warmup = { stages: 1 };
    } else {
      if (hadWarmStage && stages.length > 1) {
        stages.shift();
      }
      sc.stages = stages;
      delete sc.warmup;
    }
  } else if (supportsConstantWarmup(ex)) {
    if (nextWarmOn) {
      const keepDur = !forceGlobalDur && sc.warmup?.duration ? sc.warmup.duration : dur;
      sc.warmup = { duration: keepDur };
    } else {
      delete sc.warmup;
    }
  } else {
    delete sc.warmup;
  }

  return { ...op, scenario: sc };
}

interface TrajectoryPoint {
  t: number;
  v: number;
}

function sampleTrajectoryLeft(pts: TrajectoryPoint[], tSec: number): number {
  const n = pts.length;
  if (n === 0) return 0;
  const firstT = pts[0].t;
  if (tSec < firstT - 1e-6) return 0;
  if (firstT > 1e-6 && tSec <= firstT + 1e-6) return 0;
  const lastT = pts[n - 1].t;
  if (tSec > lastT + 1e-6) return 0;

  let lo = 0;
  let hi = n;
  const targetMin = tSec - 1e-6;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (pts[mid].t < targetMin) lo = mid + 1;
    else hi = mid;
  }

  if (lo < n && Math.abs(pts[lo].t - tSec) <= 1e-6) {
    return pts[lo].v;
  }

  if (lo > 0 && lo < n) {
    const a = pts[lo - 1];
    const b = pts[lo];
    if (b.t - a.t > 1e-6) {
      return a.v + (b.v - a.v) * ((tSec - a.t) / (b.t - a.t));
    }
  }
  return pts[n - 1].v;
}

function sampleTrajectoryRight(pts: TrajectoryPoint[], tSec: number, globalMaxEndSec: number): number {
  const n = pts.length;
  if (n === 0) return 0;
  if (tSec < pts[0].t - 1e-6) return 0;
  const seriesEnd = pts[n - 1].t;
  if (tSec > seriesEnd + 1e-6) return 0;
  if (Math.abs(tSec - seriesEnd) <= 1e-6 && seriesEnd < globalMaxEndSec - 1e-3) {
    return 0;
  }

  let lo = 0;
  let hi = n;
  const targetMax = tSec + 1e-6;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (pts[mid].t <= targetMax) lo = mid + 1;
    else hi = mid;
  }
  const idx = lo - 1;
  if (idx >= 0 && Math.abs(pts[idx].t - tSec) <= 1e-6) {
    return pts[idx].v;
  }

  if (idx >= 0 && lo < n) {
    const a = pts[idx];
    const b = pts[lo];
    if (b.t - a.t > 1e-6) {
      return a.v + (b.v - a.v) * ((tSec - a.t) / (b.t - a.t));
    }
  }
  return pts[n - 1].v;
}

function extractLinearStepsFromOp(op: any, fallbackWarmDur: string): LinearStepSpan[] {
  const ex = op?.executor || 'ramping-arrival-rate';
  if (!isRampingExecutor(ex)) return [];
  const sc = op?.scenario || {};
  const stages: K6Stage[] = Array.isArray(sc.stages) ? sc.stages : [];
  if (!stages.length) return [];

  const startSec = parseDurationToSec(sc.startTime);
  const warmN = Math.min(Number(sc.warmup?.stages) > 0 ? 1 : 0, stages.length);
  const warmSec = warmN > 0 ? parseDurationToSec(stages[0]?.duration || fallbackWarmDur) : 0;
  const main = stages.slice(warmN);
  let prev =
    warmN > 0
      ? Number(stages[0]?.target) || 0
      : Number(ex.includes('arrival') ? sc.startRate : sc.startVUs) || 0;
  let cur = startSec + warmSec;

  const rawSpans: { fromSec: number; toSec: number }[] = [];
  let i = 0;
  while (i < main.length) {
    const s = main[i];
    const sd = parseDurationToSec(s.duration);
    const st = Number(s.target) || 0;

    if (sd > 0 && st > 0 && Math.abs(st - prev) < 1e-9) {
      rawSpans.push({ fromSec: cur, toSec: cur + sd });
      cur += sd;
      prev = st;
      i += 1;
      continue;
    }
    if (i + 1 < main.length) {
      const n = main[i + 1];
      const nd = parseDurationToSec(n.duration);
      const nt = Number(n.target) || 0;
      if (nd > 0 && nt > 0 && Math.abs(nt - st) < 1e-9) {
        rawSpans.push({ fromSec: cur, toSec: cur + sd + nd });
        cur += sd + nd;
        prev = nt;
        i += 2;
        continue;
      }
    }
    if (sd > 0 && st > 0) {
      rawSpans.push({ fromSec: cur, toSec: cur + sd });
    }
    cur += Math.max(0, sd);
    prev = st;
    i += 1;
  }

  return rawSpans.map((sp, idx) => ({
    stepNo: idx + 1,
    from: sp.fromSec / 60,
    to: sp.toSec / 60,
    label: `С${idx + 1}`,
  }));
}

function buildOpSummary(op: any, globalWarmDur: string) {
  const ex = op.executor || 'ramping-arrival-rate';
  const sc = op.scenario || {};
  const exMeta = EXECUTORS.find((e) => e.value === ex);
  const unit = stepUnitShort(ex, sc.timeUnit);
  let trajectory = '';
  let durSec = 0;

  if (ex === 'constant-arrival-rate') {
    trajectory = `${sc.rate ?? 0} ${unit}`;
    durSec = parseDurationToSec(sc.duration || '5m') + parseDurationToSec(sc.warmup?.duration || '');
  } else if (ex === 'constant-vus' || ex === 'externally-controlled') {
    trajectory = `${sc.vus ?? 0} VU`;
    durSec = parseDurationToSec(sc.duration || '5m') + parseDurationToSec(sc.warmup?.duration || '');
  } else if (ex === 'per-vu-iterations' || ex === 'shared-iterations') {
    trajectory = `${sc.vus ?? 0} VU × ${sc.iterations ?? 0} ит.`;
    durSec = parseDurationToSec(sc.maxDuration || '10m');
  } else if (isRampingExecutor(ex)) {
    const warmCnt = Number(sc.warmup?.stages) > 0 ? 1 : 0;
    const parsed = parseStepsFromStages(
      sc.stages || [],
      Number(ex.includes('arrival') ? sc.startRate : sc.startVUs) || 0,
      warmCnt,
      globalWarmDur
    );
    durSec = (sc.stages || []).reduce((acc: number, s: any) => acc + parseDurationToSec(s.duration), 0);
    if (parsed.steps.length > 0) {
      const targets = parsed.steps.map((s) => s.target);
      trajectory =
        targets.length <= 4
          ? `${targets.join(' → ')} ${unit}`
          : `${targets[0]} → … → ${targets[targets.length - 1]} ${unit} (${targets.length} ступ.)`;
    } else {
      trajectory = `${sc.stages?.length || 0} стадий`;
    }
  }

  return {
    shortExec: exMeta?.short || ex,
    trajectory,
    durText: durSec > 0 ? fmtDurationSec(durSec) : '—',
  };
}

interface TimelineSamplePoint {
  xMin: number;
  sec: number;
  side: 'left' | 'right';
}

function buildTimelineSamplePoints(
  breakpointsSec: Set<number>,
  cliffSec: Set<number>,
  maxDurSec: number
): TimelineSamplePoint[] {
  const sortedSec = Array.from(breakpointsSec).sort((a, b) => a - b);
  const samples: TimelineSamplePoint[] = [];
  for (const sec of sortedSec) {
    const isGlobalEnd = Math.abs(sec - maxDurSec) <= 1e-3;
    if (isGlobalEnd && sec > 0) {
      samples.push({
        xMin: Math.round((sec / 60) * 100000) / 100000,
        sec,
        side: 'left',
      });
    } else if (cliffSec.has(sec) && sec > 0) {
      samples.push({
        xMin: Math.round(((sec - 0.001) / 60) * 100000) / 100000,
        sec,
        side: 'left',
      });
      samples.push({
        xMin: Math.round((sec / 60) * 100000) / 100000,
        sec,
        side: 'right',
      });
    } else {
      samples.push({
        xMin: Math.round((sec / 60) * 100000) / 100000,
        sec,
        side: 'right',
      });
    }
  }
  return samples;
}

function computePeakSumAcrossSamples(
  trajectories: TrajectoryPoint[][],
  samples: TimelineSamplePoint[],
  maxDurSec: number
): number {
  if (trajectories.length === 0 || samples.length === 0) return 0;
  let peak = 0;
  for (let s = 0; s < samples.length; s++) {
    const smp = samples[s];
    let sum = 0;
    for (let i = 0; i < trajectories.length; i++) {
      const pts = trajectories[i];
      sum +=
        smp.side === 'left'
          ? sampleTrajectoryLeft(pts, smp.sec)
          : sampleTrajectoryRight(pts, smp.sec, maxDurSec);
    }
    if (sum > peak) peak = sum;
  }
  return peak;
}

function summarizeProfileData(data: any, activeFnSet?: Set<string> | null) {
  const ops = (data?.operations || data?.ops || []).filter(
    (o: any) =>
      o.enabled !== false &&
      (!activeFnSet || activeFnSet.size === 0 || !o.execFn || activeFnSet.has(String(o.execFn).trim()))
  );
  const gens = Math.max(1, Number(data?.generatorCount) || 1);
  let maxDurSec = 0;
  let warmup = data?.baseWarmupDuration || '';
  const breakpointsSec = new Set<number>([0]);
  const cliffSec = new Set<number>();
  const rateTrajectories: TrajectoryPoint[][] = [];
  const vuTrajectories: TrajectoryPoint[][] = [];

  const addBp = (sec: number, isCliff = false) => {
    if (!Number.isFinite(sec) || sec < 0) return;
    const rounded = Math.round(sec * 1000) / 1000;
    breakpointsSec.add(rounded);
    if (isCliff && rounded > 0) cliffSec.add(rounded);
  };

  ops.forEach((o: any) => {
    const ex = o.executor || 'ramping-arrival-rate';
    const sc = o.scenario || {};
    const startSec = parseDurationToSec(sc.startTime);
    addBp(startSec, startSec > 0);
    if (!warmup) {
      if (sc.warmup?.duration) warmup = sc.warmup.duration;
      else if (sc.warmup?.stages && sc.stages?.[0]?.duration) warmup = sc.stages[0].duration;
    }
    if (ex === 'constant-arrival-rate') {
      const tu = Math.max(1, parseDurationToSec(sc.timeUnit || '1s'));
      const r = (Number(sc.rate) || 0) / tu;
      const pre = (Number(sc.preAllocatedVUs) || 0) * gens;
      const mx = Math.max(pre, (Number(sc.maxVUs || sc.preAllocatedVUs) || 0) * gens);
      const dur = Math.max(0, parseDurationToSec(sc.duration || '5m'));
      const endSec = startSec + dur;
      addBp(endSec, true);
      maxDurSec = Math.max(maxDurSec, endSec);
      rateTrajectories.push([{ t: startSec, v: r }, { t: endSec, v: r }]);
      vuTrajectories.push([{ t: startSec, v: mx }, { t: endSec, v: mx }]);
    } else if (ex === 'ramping-arrival-rate') {
      const tu = Math.max(1, parseDurationToSec(sc.timeUnit || '1s'));
      let curT = startSec;
      const pts: TrajectoryPoint[] = [{ t: curT, v: (Number(sc.startRate) || 0) / tu }];
      (sc.stages || []).forEach((st: any) => {
        const d = parseDurationToSec(st.duration);
        const r = (Number(st.target) || 0) / tu;
        if (d <= 0) {
          addBp(curT, true);
          pts.push({ t: curT, v: r });
        } else {
          curT += d;
          addBp(curT);
          pts.push({ t: curT, v: r });
        }
      });
      addBp(curT, true);
      const pre = (Number(sc.preAllocatedVUs) || 0) * gens;
      const mx = Math.max(pre, (Number(sc.maxVUs || sc.preAllocatedVUs) || 0) * gens);
      maxDurSec = Math.max(maxDurSec, curT);
      rateTrajectories.push(pts);
      vuTrajectories.push([{ t: startSec, v: mx }, { t: curT, v: mx }]);
    } else if (ex === 'ramping-vus') {
      let curT = startSec;
      const pts: TrajectoryPoint[] = [{ t: curT, v: Number(sc.startVUs) || 0 }];
      (sc.stages || []).forEach((st: any) => {
        const d = parseDurationToSec(st.duration);
        const v = Number(st.target) || 0;
        if (d <= 0) {
          addBp(curT, true);
          pts.push({ t: curT, v });
        } else {
          curT += d;
          addBp(curT);
          pts.push({ t: curT, v });
        }
      });
      addBp(curT, true);
      maxDurSec = Math.max(maxDurSec, curT);
      vuTrajectories.push(pts);
    } else if (ex === 'externally-controlled') {
      const rawV = Number(sc.vus) || 0;
      const v = gens > 1 && rawV > 0 ? Math.max(gens, rawV) : rawV;
      const mx = sc.maxVUs != null ? (Number(sc.maxVUs) || 0) * gens : v;
      const opVu = Math.max(v, mx);
      const dur = Math.max(0, parseDurationToSec(sc.duration || sc.maxDuration || '5m'));
      const endSec = startSec + dur;
      addBp(endSec, true);
      maxDurSec = Math.max(maxDurSec, endSec);
      vuTrajectories.push([{ t: startSec, v: opVu }, { t: endSec, v: opVu }]);
    } else {
      const rawV = Number(sc.vus) || 0;
      const v = gens > 1 && rawV > 0 ? Math.max(gens, rawV) : rawV;
      const dur = Math.max(0, parseDurationToSec(sc.duration || sc.maxDuration || '5m'));
      const endSec = startSec + dur;
      addBp(endSec, true);
      maxDurSec = Math.max(maxDurSec, endSec);
      vuTrajectories.push([{ t: startSec, v }, { t: endSec, v }]);
    }
  });

  const samples = buildTimelineSamplePoints(breakpointsSec, cliffSec, maxDurSec);
  const peakRate = computePeakSumAcrossSamples(rateTrajectories, samples, maxDurSec);
  const peakVu = Math.round(computePeakSumAcrossSamples(vuTrajectories, samples, maxDurSec));

  const envCnt = data?.env ? Object.keys(data.env).length : 0;
  return {
    opsCnt: ops.length,
    peakRate: Math.round(peakRate * 10) / 10,
    peakVu,
    maxDurSec,
    warmup,
    envCnt,
    gens,
  };
}

function parseEnvText(text: string): { k: string; v: string }[] {
  const out: { k: string; v: string }[] = [];
  String(text || '')
    .split(/\r?\n/)
    .forEach((line) => {
      const s = line.trim();
      if (!s || s.startsWith('#')) return;
      const eq = s.indexOf('=');
      if (eq > 0) out.push({ k: s.slice(0, eq).trim(), v: s.slice(eq + 1) });
      else out.push({ k: s, v: '' });
    });
  return out;
}

function formatEnvRows(rows: { k: string; v: string }[]): string {
  return rows
    .filter((r) => r.k.trim() !== '')
    .map((r) => `${r.k.trim()}=${r.v}`)
    .join('\n');
}

let nextLoadOpUid = 0;
function mkLoadOpUid(): string {
  return `op-${++nextLoadOpUid}`;
}

function buildOpsLoadFingerprint(ops: any[]): string {
  return JSON.stringify(
    ops.map((o) => {
      const sc = o?.scenario || {};
      return [
        !!o?.enabled,
        o?.execFn || '',
        o?.executor || 'ramping-arrival-rate',
        sc.startTime || '',
        sc.timeUnit || '',
        sc.rate ?? null,
        sc.startRate ?? null,
        sc.duration || '',
        sc.maxDuration || '',
        sc.preAllocatedVUs ?? null,
        sc.maxVUs ?? null,
        sc.vus ?? null,
        sc.startVUs ?? null,
        sc.iterations ?? null,
        sc.warmup ?? null,
        sc.stages ?? null,
      ];
    })
  );
}

function countOpAdvFields(op: any): number {
  const sc = op?.scenario || {};
  const envList: { k: string; v: string }[] = Array.isArray(op?._envRows)
    ? op._envRows
    : Object.entries(sc.env || {}).map(([k, v]) => ({ k, v: String(v ?? '') }));
  const tagsList: { k: string; v: string }[] = Array.isArray(op?._tagsRows)
    ? op._tagsRows
    : Object.entries(sc.tags || {}).map(([k, v]) => ({ k, v: String(v ?? '') }));
  return (
    (sc.startTime ? 1 : 0) +
    (sc.gracefulStop ? 1 : 0) +
    (sc.gracefulRampDown ? 1 : 0) +
    envList.filter((r) => r.k.trim()).length +
    tagsList.filter((r) => r.k.trim()).length
  );
}

interface LoadOperationRowProps {
  op: any;
  idx: number;
  stageKey: string;
  canEdit: boolean;
  collapsed: boolean;
  advOpen: boolean;
  warmupDur: string;
  generatorCount: number;
  hasCopiedScenario: boolean;
  canRemove: boolean;
  onToggleCollapse: (uid: string) => void;
  onToggleAdv: (uid: string) => void;
  onUpdateOp: (idx: number, patch: any) => void;
  onUpdateScenario: (idx: number, patch: any) => void;
  onUpdateScenarioKvRows: (idx: number, kvField: 'env' | 'tags', nextRows: { k: string; v: string }[]) => void;
  onSwitchExecutor: (idx: number, nextEx: string) => void;
  onCopyScenario: (idx: number) => void;
  onPasteScenario: (idx: number) => void;
  onDuplicateOp: (idx: number) => void;
  onRemoveOp: (idx: number) => void;
}

const LoadOperationRow = React.memo(function LoadOperationRow({
  op,
  idx,
  stageKey,
  canEdit,
  collapsed,
  advOpen,
  warmupDur,
  generatorCount,
  hasCopiedScenario,
  canRemove,
  onToggleCollapse,
  onToggleAdv,
  onUpdateOp,
  onUpdateScenario,
  onUpdateScenarioKvRows,
  onSwitchExecutor,
  onCopyScenario,
  onPasteScenario,
  onDuplicateOp,
  onRemoveOp,
}: LoadOperationRowProps) {
  const opUid = String(op._uid || idx);
  const ex = op.executor || 'ramping-arrival-rate';
  const sc = op.scenario || {};
  const isRamping = isRampingExecutor(ex);
  const isArrival = ex.includes('arrival');
  const hasPacingFields = hasPacingDrawerFields(ex);
  const summary = useMemo(() => buildOpSummary(op, warmupDur), [op, warmupDur]);
  const unit = stepUnitShort(ex, sc.timeUnit);
  const handleStagesChange = useCallback(
    (nextStages: K6Stage[]) => onUpdateScenario(idx, { stages: nextStages }),
    [onUpdateScenario, idx]
  );

  const envList: { k: string; v: string }[] = Array.isArray(op._envRows)
    ? op._envRows
    : Object.entries(sc.env || {}).map(([k, v]) => ({ k, v: String(v ?? '') }));
  const tagsList: { k: string; v: string }[] = Array.isArray(op._tagsRows)
    ? op._tagsRows
    : Object.entries(sc.tags || {}).map(([k, v]) => ({ k, v: String(v ?? '') }));

  const advCount = countOpAdvFields(op);
  const showDrawer = !collapsed || advOpen;
  const showAdvInsideDrawer = advOpen || (!collapsed && !hasPacingFields);

  return (
    <React.Fragment>
      <tr className="group/oprow transition-colors hover:bg-slate-50/70 dark:hover:bg-[#151d2c]/60">
        {/* 1. Вкл + Сценарий (закреплённая колонка при горизонтальном скролле) */}
        <td className="sticky left-0 z-10 bg-white group-hover/oprow:bg-slate-50 dark:bg-[#111723] dark:group-hover/oprow:bg-[#161f30] border-r border-slate-100 dark:border-[#1e283c] px-3 py-2 align-middle transition-colors">
          <div className={cn('flex items-center gap-2 min-w-[230px]', !op.enabled && 'opacity-55')}>
            <button
              type="button"
              onClick={() => onToggleCollapse(opUid)}
              title={collapsed ? 'Развернуть ступени и параметры сценария' : 'Свернуть детали сценария'}
              className="rounded p-1 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 dark:hover:bg-[#1c263a] dark:hover:text-slate-200 cursor-pointer shrink-0"
            >
              {!collapsed ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            </button>
            <Switch checked={!!op.enabled} disabled={!canEdit} onChange={(v) => onUpdateOp(idx, { enabled: v })} />
            <span
              className="h-2 w-2 rounded-full shrink-0"
              style={{ backgroundColor: COLORS[idx % COLORS.length] }}
            />
            <code
              title={`Экспортированная функция: ${op.execFn}()`}
              className="text-[11px] font-mono font-semibold text-indigo-700 dark:text-indigo-300 bg-indigo-50 dark:bg-indigo-500/15 px-1.5 py-0.5 rounded shrink-0 max-w-[130px] truncate"
            >
              {op.execFn}()
            </code>
            <Input
              value={op.name || ''}
              disabled={!canEdit}
              onChange={(e) => onUpdateOp(idx, { name: e.target.value })}
              placeholder="Имя сценария"
              className="h-7.5 w-36 xl:w-44 px-2 text-xs font-medium"
            />
          </div>
        </td>

        {/* 2. Режим k6 */}
        <td className={cn('px-2 py-2 align-middle', !op.enabled && 'opacity-55')}>
          <Select
            value={ex}
            disabled={!canEdit}
            title={EXECUTORS.find((e) => e.value === ex)?.label || ex}
            onChange={(e) => onSwitchExecutor(idx, e.target.value)}
            className="h-7.5 w-40 px-2 py-1 text-xs"
          >
            {EXECUTORS.map((eItem) => (
              <option key={eItem.value} value={eItem.value}>
                {eItem.short}
              </option>
            ))}
            {ex === 'externally-controlled' && (
              <option value="externally-controlled">Живые ползунки (legacy)</option>
            )}
          </Select>
        </td>

        {/* 3. Целевая нагрузка (оп/с · VU) */}
        <td className={cn('px-2 py-2 align-middle', !op.enabled && 'opacity-55')}>
          {ex === 'constant-arrival-rate' ? (
            <FormulaInput
              value={sc.rate ?? 50}
              disabled={!canEdit}
              onChange={(v) => onUpdateScenario(idx, { rate: v })}
              suffix={unit}
              title="Целевая интенсивность (суммарно на кластер)"
              className="w-32"
            />
          ) : isRamping ? (
            <button
              type="button"
              onClick={() => onToggleCollapse(opUid)}
              title="Нажмите, чтобы развернуть или свернуть конструктор ступеней"
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-mono tabular-nums font-medium transition-colors cursor-pointer max-w-[230px]',
                !collapsed
                  ? 'border-indigo-300 bg-indigo-50/70 text-indigo-800 dark:border-indigo-500/40 dark:bg-indigo-500/15 dark:text-indigo-200'
                  : 'border-slate-200 bg-slate-50/80 text-slate-800 hover:border-indigo-300 dark:border-[#2d3a54] dark:bg-[#0b0f18] dark:text-slate-200'
              )}
            >
              <span className="truncate">{summary.trajectory}</span>
              {!collapsed ? (
                <ChevronDown className="h-3 w-3 opacity-70 shrink-0" />
              ) : (
                <ChevronRight className="h-3 w-3 opacity-70 shrink-0" />
              )}
            </button>
          ) : ex === 'per-vu-iterations' || ex === 'shared-iterations' ? (
            <div className="inline-flex items-center gap-1">
              <FormulaInput
                value={sc.vus ?? 10}
                integer
                min={1}
                disabled={!canEdit}
                onChange={(v) => onUpdateScenario(idx, { vus: v })}
                suffix="VU"
                className="w-20"
              />
              <span className="text-slate-400 text-xs">×</span>
              <FormulaInput
                value={sc.iterations ?? 100}
                integer
                min={1}
                disabled={!canEdit}
                onChange={(v) => onUpdateScenario(idx, { iterations: v })}
                suffix="ит"
                className="w-22"
              />
            </div>
          ) : (
            <FormulaInput
              value={sc.vus ?? 10}
              integer
              min={1}
              disabled={!canEdit}
              onChange={(v) => onUpdateScenario(idx, { vus: v })}
              suffix="VU"
              className="w-28"
            />
          )}
        </td>

        {/* 4. Длительность */}
        <td className={cn('px-2 py-2 align-middle', !op.enabled && 'opacity-55')}>
          {ex === 'constant-arrival-rate' || ex === 'constant-vus' || ex === 'externally-controlled' ? (
            <Input
              value={sc.duration ?? '5m'}
              disabled={!canEdit}
              onChange={(e) => onUpdateScenario(idx, { duration: e.target.value })}
              className="h-7.5 w-20 px-2 text-xs font-mono tabular-nums"
            />
          ) : ex === 'per-vu-iterations' || ex === 'shared-iterations' ? (
            <Input
              value={sc.maxDuration ?? '10m'}
              disabled={!canEdit}
              title="Макс. длительность (maxDuration)"
              onChange={(e) => onUpdateScenario(idx, { maxDuration: e.target.value })}
              className="h-7.5 w-20 px-2 text-xs font-mono tabular-nums"
            />
          ) : (
            <div className="inline-flex items-center gap-1.5 font-mono tabular-nums text-xs text-slate-700 dark:text-slate-300">
              <span>{summary.durText}</span>
              {(sc.warmup?.duration || sc.warmup?.stages) && (
                <span title={`Включён прогрев (${sc.warmup?.duration || sc.stages?.[0]?.duration || warmupDur})`}>
                  <Flame className="h-3.5 w-3.5 text-amber-500" />
                </span>
              )}
            </div>
          )}
        </td>

        {/* 5. Порог отклика SLA */}
        <td className={cn('px-2 py-2 align-middle', !op.enabled && 'opacity-55')}>
          <div className="inline-flex items-center gap-1">
            <Select
              value={String(op.slaPercentile || 95)}
              disabled={!canEdit}
              onChange={(e) => onUpdateOp(idx, { slaPercentile: Number(e.target.value) })}
              className="h-7.5 w-16 px-1.5 py-1 text-xs font-mono tabular-nums"
            >
              <option value="90">p90</option>
              <option value="95">p95</option>
              <option value="99">p99</option>
            </Select>
            <FormulaInput
              value={op.slaThresholdMs ?? 1000}
              min={1}
              disabled={!canEdit}
              onChange={(v) => onUpdateOp(idx, { slaThresholdMs: v })}
              suffix="мс"
              title="Максимально допустимое время ответа (мс)"
              className="w-24"
            />
          </div>
        </td>

        {/* 6. Ошибки SLA */}
        <td className={cn('px-2 py-2 align-middle', !op.enabled && 'opacity-55')}>
          <div className="inline-flex items-center gap-1">
            <FormulaInput
              value={op.maxErrorPct ?? 1}
              min={0}
              disabled={!canEdit}
              onChange={(v) => onUpdateOp(idx, { maxErrorPct: v })}
              suffix="%"
              title="Максимально допустимая доля ошибок (%)"
              className="w-20"
            />
            <Select
              value={op.failureSource || 'HTTP'}
              disabled={!canEdit}
              title="Источник расчёта ошибок"
              onChange={(e) => onUpdateOp(idx, { failureSource: e.target.value })}
              className="h-7.5 w-23 px-1.5 py-1 text-xs"
            >
              <option value="HTTP">HTTP</option>
              <option value="CHECKS">check()</option>
            </Select>
          </div>
        </td>

        {/* 7. Действия со строкой */}
        <td className={cn('px-3 py-2 align-middle text-right', !op.enabled && 'opacity-55')}>
          <div className="inline-flex items-center justify-end gap-0.5">
            <button
              type="button"
              onClick={() => onToggleAdv(opUid)}
              title="Тайминги старта и теги сценария k6"
              className={cn(
                'inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium transition-colors cursor-pointer',
                advOpen || advCount > 0
                  ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-200'
                  : 'text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-[#1c263a] dark:hover:text-slate-200'
              )}
            >
              <Settings2 className="h-3.5 w-3.5" />
              {advCount > 0 && <span className="font-mono tabular-nums text-[10px]">{advCount}</span>}
            </button>
            {canEdit && (
              <>
                <button
                  type="button"
                  title="Скопировать сценарий"
                  onClick={() => onCopyScenario(idx)}
                  className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-[#1c263a] dark:hover:text-slate-200 cursor-pointer"
                >
                  <ClipboardCopy className="h-3.5 w-3.5" />
                </button>
                {hasCopiedScenario && (
                  <button
                    type="button"
                    title="Вставить скопированный сценарий"
                    onClick={() => onPasteScenario(idx)}
                    className="rounded-md p-1 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 cursor-pointer"
                  >
                    <ClipboardPaste className="h-3.5 w-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  title="Дублировать сценарий для этой функции"
                  onClick={() => onDuplicateOp(idx)}
                  className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-[#1c263a] dark:hover:text-slate-200 cursor-pointer"
                >
                  <Copy className="h-3.5 w-3.5" />
                </button>
                {canRemove && (
                  <button
                    type="button"
                    title="Удалить дополнительный сценарий"
                    onClick={() => onRemoveOp(idx)}
                    className="rounded-md p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-500/15 dark:hover:text-rose-400 cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </>
            )}
          </div>
        </td>
      </tr>

      {/* Вложенная панель ступеней, пула VU и доп. параметров сценария */}
      {showDrawer && (
        <tr className="bg-slate-50/60 dark:bg-[#0c111c]">
          <td colSpan={7} className="px-4 py-3 space-y-2.5">
            {!collapsed && hasPacingFields && (
              <fieldset disabled={!canEdit} className="space-y-2.5">
                <div className="flex flex-wrap items-center gap-3 text-xs">
                  {ex === 'ramping-arrival-rate' && (
                    <div className="inline-flex items-center gap-1.5">
                      <span className="text-[11px] text-slate-500 dark:text-slate-400">Старт (startRate):</span>
                      <FormulaInput
                        value={sc.startRate ?? 0}
                        onChange={(v) => onUpdateScenario(idx, { startRate: v })}
                        suffix={unit}
                        className="w-28"
                      />
                    </div>
                  )}

                  {isArrival && (
                    <>
                      <div className="inline-flex items-center gap-1.5">
                        <span className="text-[11px] text-slate-500 dark:text-slate-400">Интервал:</span>
                        <Input
                          value={sc.timeUnit ?? '1s'}
                          onChange={(e) => onUpdateScenario(idx, { timeUnit: e.target.value })}
                          className="h-7.5 w-18 px-2 text-xs font-mono tabular-nums"
                        />
                      </div>
                      <div className="inline-flex items-center gap-1.5">
                        <span className="text-[11px] text-slate-500 dark:text-slate-400">preAlloc VU / ген.:</span>
                        <FormulaInput
                          value={sc.preAllocatedVUs ?? 20}
                          integer
                          min={1}
                          onChange={(v) => onUpdateScenario(idx, { preAllocatedVUs: v })}
                          className="w-22"
                        />
                      </div>
                      <div className="inline-flex items-center gap-1.5">
                        <span className="text-[11px] text-slate-500 dark:text-slate-400">maxVUs / ген.:</span>
                        <FormulaInput
                          value={sc.maxVUs ?? 100}
                          integer
                          min={1}
                          onChange={(v) => onUpdateScenario(idx, { maxVUs: v })}
                          className="w-24"
                        />
                      </div>
                      {canEdit && (Number(sc.preAllocatedVUs ?? 20) || 0) > (Number(sc.maxVUs ?? 100) || 0) && (
                        <button
                          type="button"
                          onClick={() =>
                            onUpdateScenario(idx, { maxVUs: Math.max(1, Number(sc.preAllocatedVUs ?? 20) || 20) })
                          }
                          title="В k6 maxVUs не может быть меньше preAllocatedVUs — нажмите, чтобы выровнять"
                          className="inline-flex items-center gap-1 rounded-md border border-rose-300 bg-rose-50 px-2 py-0.5 text-[11px] font-medium text-rose-700 hover:bg-rose-100 dark:border-rose-500/45 dark:bg-rose-500/15 dark:text-rose-200 cursor-pointer"
                        >
                          <AlertTriangle className="h-3 w-3 shrink-0" />
                          <span>maxVUs &lt; preAlloc (выровнять: {sc.preAllocatedVUs ?? 20})</span>
                        </button>
                      )}
                    </>
                  )}

                  {ex === 'ramping-vus' && (
                    <div className="inline-flex items-center gap-1.5">
                      <span className="text-[11px] text-slate-500 dark:text-slate-400">Стартовые VU:</span>
                      <FormulaInput
                        value={sc.startVUs ?? 0}
                        integer
                        min={0}
                        onChange={(v) => onUpdateScenario(idx, { startVUs: v })}
                        suffix="VU"
                        className="w-24"
                      />
                    </div>
                  )}

                  {ex === 'externally-controlled' && (
                    <div className="inline-flex items-center gap-2">
                      <span className="text-[11px] text-slate-500 dark:text-slate-400">maxVUs / ген.:</span>
                      <FormulaInput
                        value={sc.maxVUs ?? 50}
                        integer
                        min={1}
                        onChange={(v) => onUpdateScenario(idx, { maxVUs: v })}
                        suffix="VU"
                        className="w-24"
                      />
                      {generatorCount > 1 && (
                        <span className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                          Потолок на {generatorCount} ген.:{' '}
                          <b className="text-slate-800 dark:text-slate-200">
                            {Math.max(Number(sc.vus ?? 10) || 0, (Number(sc.maxVUs ?? 50) || 0) * generatorCount)}
                          </b>{' '}
                          VU
                        </span>
                      )}
                    </div>
                  )}
                </div>

                {isRamping && (
                  <StageConstructor
                    key={stageKey}
                    executor={ex}
                    timeUnit={sc.timeUnit || '1s'}
                    startVal={Number(isArrival ? sc.startRate : sc.startVUs) || 0}
                    stages={sc.stages || EMPTY_STAGES}
                    warmupStagesCount={Number(sc.warmup?.stages) > 0 ? 1 : 0}
                    globalWarmupDur={warmupDur}
                    onChangeStages={handleStagesChange}
                  />
                )}
              </fieldset>
            )}

            {showAdvInsideDrawer && (
              <fieldset
                disabled={!canEdit}
                className="rounded-xl border border-slate-200/90 bg-white dark:border-[#232e44] dark:bg-[#111723] p-3 space-y-2.5"
              >
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    Тайминги старта и локальные теги сценария ({op.name || op.execFn})
                  </span>
                  {(advOpen || (!collapsed && !hasPacingFields)) && (
                    <button
                      type="button"
                      onClick={() => {
                        if (advOpen) onToggleAdv(opUid);
                        if (!collapsed && !hasPacingFields) onToggleCollapse(opUid);
                      }}
                      className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <div>
                    <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-0.5">
                      Задержка старта (startTime)
                    </label>
                    <Input
                      value={sc.startTime ?? ''}
                      disabled={!canEdit}
                      onChange={(e) => onUpdateScenario(idx, { startTime: e.target.value })}
                      placeholder="0s"
                      className="h-7.5 text-xs font-mono tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-0.5">
                      Ожидание завершения (gracefulStop)
                    </label>
                    <Input
                      value={sc.gracefulStop ?? ''}
                      disabled={!canEdit}
                      onChange={(e) => onUpdateScenario(idx, { gracefulStop: e.target.value })}
                      placeholder="30s"
                      className="h-7.5 text-xs font-mono tabular-nums"
                    />
                  </div>
                  {ex === 'ramping-vus' && (
                    <div>
                      <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-0.5">
                        Плавное снижение VU (gracefulRampDown)
                      </label>
                      <Input
                        value={sc.gracefulRampDown ?? ''}
                        disabled={!canEdit}
                        onChange={(e) => onUpdateScenario(idx, { gracefulRampDown: e.target.value })}
                        placeholder="30s"
                        className="h-7.5 text-xs font-mono tabular-nums"
                      />
                    </div>
                  )}
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-2 border-t border-slate-100 dark:border-[#1e283c]">
                  {(['env', 'tags'] as const).map((kvField) => {
                    const rows = kvField === 'env' ? envList : tagsList;
                    return (
                      <div key={kvField} className="space-y-1.5">
                        <div className="flex items-center justify-between">
                          <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                            {kvField === 'env' ? 'Локальные переменные (env)' : 'Теги метрик (tags)'}
                          </span>
                          {canEdit && (
                            <button
                              type="button"
                              onClick={() => onUpdateScenarioKvRows(idx, kvField, [...rows, { k: '', v: '' }])}
                              className="text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                            >
                              + Добавить
                            </button>
                          )}
                        </div>
                        {rows.map((row, pIdx) => (
                          <div key={pIdx} className="flex items-center gap-1.5">
                            <Input
                              value={row.k}
                              disabled={!canEdit}
                              onChange={(e) => {
                                const nextRows = rows.map((r, rIdx) =>
                                  rIdx === pIdx ? { ...r, k: e.target.value } : r
                                );
                                onUpdateScenarioKvRows(idx, kvField, nextRows);
                              }}
                              placeholder={kvField === 'env' ? 'KEY' : 'tag'}
                              className="h-7.5 w-36 font-mono text-xs"
                            />
                            <Input
                              value={row.v}
                              disabled={!canEdit}
                              onChange={(e) => {
                                const nextRows = rows.map((r, rIdx) =>
                                  rIdx === pIdx ? { ...r, v: e.target.value } : r
                                );
                                onUpdateScenarioKvRows(idx, kvField, nextRows);
                              }}
                              placeholder="значение"
                              className="h-7.5 flex-1 font-mono text-xs"
                            />
                            {canEdit && (
                              <button
                                type="button"
                                onClick={() => {
                                  const nextRows = rows.filter((_, rIdx) => rIdx !== pIdx);
                                  onUpdateScenarioKvRows(idx, kvField, nextRows);
                                }}
                                className="text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 cursor-pointer"
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    );
                  })}
                </div>
              </fieldset>
            )}
          </td>
        </tr>
      )}
    </React.Fragment>
  );
});

interface EnvRowProps {
  row: { k: string; v: string };
  rIdx: number;
  canEdit: boolean;
  onFocusRow: (idx: number) => void;
  onChangeRow: (idx: number, field: 'k' | 'v', val: string) => void;
  onRemoveRow: (idx: number) => void;
}

const EnvRow = React.memo(function EnvRow({
  row,
  rIdx,
  canEdit,
  onFocusRow,
  onChangeRow,
  onRemoveRow,
}: EnvRowProps) {
  return (
    <div className="flex items-center gap-2">
      <Input
        value={row.k}
        data-env-key-input="true"
        disabled={!canEdit}
        onFocus={() => onFocusRow(rIdx)}
        onChange={(e) => onChangeRow(rIdx, 'k', e.target.value)}
        placeholder="BASE_URL"
        className="h-8 w-60 font-mono text-xs"
      />
      <Input
        value={row.v}
        disabled={!canEdit}
        onFocus={() => onFocusRow(rIdx)}
        onChange={(e) => onChangeRow(rIdx, 'v', e.target.value)}
        placeholder="https://... или ${secret:NAME}"
        className="h-8 flex-1 font-mono text-xs"
      />
      {canEdit && (
        <Button variant="ghost" size="icon" onClick={() => onRemoveRow(rIdx)}>
          <X className="h-4 w-4 text-slate-400 hover:text-rose-600 dark:hover:text-rose-400" />
        </Button>
      )}
    </div>
  );
});

interface RuntimeScenarioRowProps {
  idx: number;
  enabled: boolean;
  label: string;
  startTime: string;
  gracefulStop: string;
  tagsRowsProp?: { k: string; v: string }[];
  rawTags?: Record<string, any>;
  canEdit: boolean;
  onUpdateScenario: (idx: number, patch: any) => void;
  onUpdateScenarioKvRows: (
    idx: number,
    kvField: 'env' | 'tags',
    nextRows: { k: string; v: string }[]
  ) => void;
}

const RuntimeScenarioRow = React.memo(function RuntimeScenarioRow({
  idx,
  enabled,
  label,
  startTime,
  gracefulStop,
  tagsRowsProp,
  rawTags,
  canEdit,
  onUpdateScenario,
  onUpdateScenarioKvRows,
}: RuntimeScenarioRowProps) {
  const tagsRows: { k: string; v: string }[] = useMemo(
    () =>
      Array.isArray(tagsRowsProp)
        ? tagsRowsProp
        : Object.entries(rawTags || {}).map(([k, v]) => ({ k, v: String(v ?? '') })),
    [tagsRowsProp, rawTags]
  );

  return (
    <tr className={cn(!enabled && 'opacity-55')}>
      <td className="px-3 py-2 font-medium text-slate-800 dark:text-slate-200">
        <div className="flex items-center gap-2">
          <span
            className="h-2 w-2 rounded-full shrink-0"
            style={{ backgroundColor: COLORS[idx % COLORS.length] }}
          />
          <span>{label}</span>
        </div>
      </td>
      <td className="px-2 py-2">
        <Input
          value={startTime}
          onChange={(e) => onUpdateScenario(idx, { startTime: e.target.value })}
          placeholder="0s"
          className="h-7.5 w-24 px-2 font-mono tabular-nums text-xs"
        />
      </td>
      <td className="px-2 py-2">
        <Input
          value={gracefulStop}
          onChange={(e) => onUpdateScenario(idx, { gracefulStop: e.target.value })}
          placeholder="30s"
          className="h-7.5 w-24 px-2 font-mono tabular-nums text-xs"
        />
      </td>
      <td className="px-3 py-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {tagsRows.map((tr, tIdx) => (
            <div key={tIdx} className="inline-flex items-center gap-1">
              <Input
                value={tr.k}
                onChange={(e) =>
                  onUpdateScenarioKvRows(
                    idx,
                    'tags',
                    tagsRows.map((r, ri) => (ri === tIdx ? { ...r, k: e.target.value } : r))
                  )
                }
                placeholder="tag"
                className="h-7 w-24 px-2 font-mono text-xs"
              />
              <Input
                value={tr.v}
                onChange={(e) =>
                  onUpdateScenarioKvRows(
                    idx,
                    'tags',
                    tagsRows.map((r, ri) => (ri === tIdx ? { ...r, v: e.target.value } : r))
                  )
                }
                placeholder="val"
                className="h-7 w-28 px-2 font-mono text-xs"
              />
              {canEdit && (
                <button
                  type="button"
                  onClick={() =>
                    onUpdateScenarioKvRows(
                      idx,
                      'tags',
                      tagsRows.filter((_, ri) => ri !== tIdx)
                    )
                  }
                  className="text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          ))}
          {canEdit && (
            <Button
              variant="outline"
              size="xs"
              onClick={() =>
                onUpdateScenarioKvRows(idx, 'tags', [...tagsRows, { k: '', v: '' }])
              }
            >
              <Plus className="h-3 w-3" />
              Тег
            </Button>
          )}
        </div>
      </td>
    </tr>
  );
});

function LoadStudioPageInner() {
  const { id } = useParams<{ id: string }>();
  const { canEdit } = useAuth();
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === 'dark';
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const confirm = useConfirm();
  const qc = useQueryClient();

  const profileParam = searchParams.get('profile') || searchParams.get('profileId');

  const { data: loadState, isLoading } = useQuery({
    queryKey: ['script-load', id, profileParam],
    queryFn: ({ signal }) =>
      apiFetch(
        `/api/v1/scripts/${id}/load${profileParam ? `?profile=${encodeURIComponent(profileParam)}` : ''}`,
        { signal }
      ),
  });

  // Editable form state
  const [ops, setOps] = useState<any[]>([]);
  const [generatorCount, setGeneratorCount] = useState<number>(1);
  const [envRows, setEnvRows] = useState<{ k: string; v: string }[]>([]);
  const [envMode, setEnvMode] = useState<'table' | 'raw'>('table');
  const [envRawText, setEnvRawText] = useState('');
  const focusedEnvRowIdxRef = useRef<number | null>(null);
  const [stop, setStop] = useState<any>({});
  const [dataFiles, setDataFiles] = useState<any[]>([]);
  const [profileName, setProfileName] = useState('');
  const [profileFolder, setProfileFolder] = useState('');
  const [warmupOn, setWarmupOn] = useState(false);
  const [warmupDur, setWarmupDur] = useState('2m');
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const hydratedTargetKeyRef = useRef<string>('');
  const [hydratedTargetKey, setHydratedTargetKey] = useState<string>('');

  // Mode switcher (Constructor vs Expert k6 JSON)
  const [studioMode, setStudioMode] = useState<'constructor' | 'expert'>('constructor');

  // Progressive disclosure state for secondary sections
  const [secOpen, setSecOpen] = useState<{
    env: boolean;
    stop: boolean;
    data: boolean;
    runtime: boolean;
  }>({
    env: false,
    stop: false,
    data: false,
    runtime: false,
  });

  // Command bar popovers & Create Profile modal
  const [profilePickerOpen, setProfilePickerOpen] = useState(false);
  const [pickerSearch, setPickerSearch] = useState('');
  const [pickerActiveIdx, setPickerActiveIdx] = useState(0);
  const profilePickerRef = useRef<HTMLDivElement | null>(null);
  const pickerSearchInputRef = useRef<HTMLInputElement | null>(null);
  const pickerListRef = useRef<HTMLDivElement | null>(null);

  const [actionsMenuOpen, setActionsMenuOpen] = useState(false);
  const actionsMenuRef = useRef<HTMLDivElement | null>(null);

  const [createProfileModal, setCreateProfileModal] = useState<{ name: string; folder: string } | null>(null);
  const [launchDirtyModalOpen, setLaunchDirtyModalOpen] = useState(false);

  // Inline save/validation error feedback right below sticky command bar
  const [saveError, setSaveError] = useState<string | null>(null);
  const errorBannerRef = useRef<HTMLDivElement | null>(null);

  // Bulk SLA helper & data archive upload state
  const [bulkSlaOpen, setBulkSlaOpen] = useState(false);
  const [bulkSlaPercentile, setBulkSlaPercentile] = useState<number>(95);
  const [bulkSlaThresholdMs, setBulkSlaThresholdMs] = useState<number>(500);
  const [bulkSlaErrorPct, setBulkSlaErrorPct] = useState<number>(1);
  const [bulkSlaSource, setBulkSlaSource] = useState<string>('HTTP');
  const [uploadingDataZip, setUploadingDataZip] = useState(false);
  const envSectionRef = useRef<HTMLDivElement | null>(null);
  const promSectionRef = useRef<HTMLDivElement | null>(null);

  const reportSaveError = useCallback((msg: string) => {
    const clean = (msg || '').trim() || 'Не удалось сохранить изменения';
    setSaveError(clean);
    toast.error(clean);
    requestAnimationFrame(() => {
      errorBannerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  }, []);

  const invalidateScheduleCatalogCaches = useCallback(() => {
    qc.invalidateQueries({ queryKey: ['schedule-catalog-for-batch'] });
    qc.invalidateQueries({ queryKey: ['schedule'] });
  }, [qc]);

  // Auto-focus Profile Switcher search input immediately when opened
  useEffect(() => {
    if (!profilePickerOpen) return;
    requestAnimationFrame(() => {
      pickerSearchInputRef.current?.focus();
    });
  }, [profilePickerOpen]);

  // Keep active Profile Switcher item scrolled into view during keyboard navigation
  useEffect(() => {
    if (!profilePickerOpen || !pickerListRef.current) return;
    const activeEl = pickerListRef.current.querySelector<HTMLElement>('[data-picker-active="true"]');
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [profilePickerOpen, pickerActiveIdx, pickerSearch]);

  // Close command bar popovers on outside click / Escape (without closing open Modals)
  useEffect(() => {
    if (!profilePickerOpen && !actionsMenuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (profilePickerOpen && profilePickerRef.current && !profilePickerRef.current.contains(target)) {
        setProfilePickerOpen(false);
      }
      if (actionsMenuOpen && actionsMenuRef.current && !actionsMenuRef.current.contains(target)) {
        setActionsMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && openModalStack.length === 0) {
        e.preventDefault();
        e.stopPropagation();
        setProfilePickerOpen(false);
        setActionsMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [profilePickerOpen, actionsMenuOpen]);

  // Scenario clipboard (sessionStorage)
  const [copiedScenario, setCopiedScenario] = useState<{ executor: string; scenario: any } | null>(() => {
    try {
      return JSON.parse(sessionStorage.getItem('k6lab-scenario') || 'null');
    } catch {
      return null;
    }
  });

  // Base push checkboxes & modal state
  const [pushOpts, setPushOpts] = useState<BasePushSectionsState>({
    env: true,
    stop: true,
    sla: false,
    warmup: false,
    data: false,
    generators: false,
  });
  const [basePushModalOpen, setBasePushModalOpen] = useState(false);
  const [basePushInitialSections, setBasePushInitialSections] = useState<BasePushSectionsState>({
    env: true,
    stop: false,
    sla: false,
    warmup: false,
    data: false,
    generators: false,
  });

  // UI controls
  const [collapsedOps, setCollapsedOps] = useState<Record<string, boolean>>({});
  const [advScenarioOpen, setAdvScenarioOpen] = useState<Record<string, boolean>>({});
  const [opSearch, setOpSearch] = useState('');
  const [onlyEnabled, setOnlyEnabled] = useState(false);
  const [chartStacked, setChartStacked] = useState(true);
  const [chartUnitMode, setChartUnitMode] = useState<'rate' | 'vu'>('rate');
  const [profilesModalOpen, setProfilesModalOpen] = useState(false);
  const [batchSchedOpen, setBatchSchedOpen] = useState(false);
  const [batchInitialItems, setBatchInitialItems] = useState<BatchInitialSelection[]>([]);
  const [profSearch, setProfSearch] = useState('');
  const [activeFolderFilter, setActiveFolderFilter] = useState<string>('__all__');
  const [customFolders, setCustomFolders] = useState<string[]>([]);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderInput, setNewFolderInput] = useState('');
  const [moveFolderTarget, setMoveFolderTarget] = useState<string>('');
  const [renameFolderModal, setRenameFolderModal] = useState<{ oldFolder: string; newFolder: string } | null>(null);
  const [selectedProfIds, setSelectedProfIds] = useState<Set<number>>(new Set());
  const [lastClickedProfId, setLastClickedProfId] = useState<number | null>(null);
  const [renameModal, setRenameModal] = useState<{ id: number; name: string; folder: string } | null>(null);

  // Import/export modal
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [importJson, setImportJson] = useState('');
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importDragOver, setImportDragOver] = useState(false);
  const [importSeq, setImportSeq] = useState(false);
  const [importRunAt, setImportRunAt] = useState('');
  const [importCount, setImportCount] = useState<string>('');
  const [importGap, setImportGap] = useState(5);
  const [importShift, setImportShift] = useState(true);
  const [importing, setImporting] = useState(false);

  // Expert k6 JSON config & requirements
  const [editedConfig, setEditedConfig] = useState('');
  const [reqInfo, setReqInfo] = useState<{ maxVus: string; totalDuration: string } | null>(null);
  const [reqLoading, setReqLoading] = useState(false);
  const reqAbortRef = useRef<AbortController | null>(null);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      reqSeqRef.current += 1;
      reqAbortRef.current?.abort();
      reqAbortRef.current = null;
    };
  }, [id, profileParam]);

  const currentTargetKey = `${id ?? ''}:${loadState?.loadedProfileId ?? 'base'}`;
  const isRawConfigDirty =
    hydratedTargetKey === currentTargetKey &&
    !loadState?.loadedProfileId &&
    loadState?.plan != null &&
    editedConfig !== (loadState.plan.configJson || '');
  const isRawConfigDirtyRef = useRef(false);
  isRawConfigDirtyRef.current = isRawConfigDirty;

  const hasUnsavedChanges = dirty || isRawConfigDirty;
  useUnsavedChangesGuard(canEdit && hasUnsavedChanges);

  const shouldValidateExpertJson = studioMode === 'expert' || isRawConfigDirty;
  const deferredEditedConfig = useDeferredValue(shouldValidateExpertJson ? editedConfig : '');

  const validateExpertK6Json = useCallback((rawJson: string): string | null => {
    if (!rawJson.trim()) return null;
    try {
      const parsed = JSON.parse(rawJson);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return 'Конфиг k6 должен быть корневым JSON-объектом { ... }';
      }
      if (!parsed.scenarios || typeof parsed.scenarios !== 'object' || Array.isArray(parsed.scenarios)) {
        return 'В JSON-конфиге отсутствует обязательный объект «scenarios»';
      }
      return null;
    } catch (err: any) {
      return `Синтаксическая ошибка JSON конфига k6: ${err?.message || 'проверьте синтаксис'}`;
    }
  }, []);

  const expertJsonError = useMemo(() => {
    if (!shouldValidateExpertJson) return null;
    return validateExpertK6Json(deferredEditedConfig);
  }, [shouldValidateExpertJson, deferredEditedConfig, validateExpertK6Json]);

  useEffect(() => {
    if (!Array.isArray(loadState?.profiles)) return;
    const validIds = new Set<number>(loadState.profiles.map((p: any) => p.id));
    setSelectedProfIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<number>();
      for (const pid of prev) {
        if (validIds.has(pid)) next.add(pid);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [loadState?.profiles]);

  const hydrateFromServer = useCallback((st: any, preserveEditedConfig = false) => {
    const f = st.form || {};
    const nextOps = (f.ops || []).map((o: any) => {
      const sc =
        o.scenario && Object.keys(o.scenario).length > 0
          ? JSON.parse(JSON.stringify(o.scenario))
          : defaultScenarioFor(o.executor || 'ramping-arrival-rate');
      return {
        ...o,
        _uid: o._uid || mkLoadOpUid(),
        scenario: sc,
        _envRows: Object.entries(sc.env || {}).map(([k, v]) => ({ k, v: String(v ?? '') })),
        _tagsRows: Object.entries(sc.tags || {}).map(([k, v]) => ({ k, v: String(v ?? '') })),
      };
    });
    setOps(nextOps);
    setGeneratorCount(f.generatorCount || st.script?.generatorCount || 1);
    const entries = Object.entries(st.env || {}).map(([k, v]) => ({ k, v: String(v ?? '') }));
    const nextEnvRows = entries.length > 0 ? entries : [{ k: '', v: '' }];
    setEnvRows(nextEnvRows);
    setEnvRawText(formatEnvRows(entries));
    const nextStop = {
      rateEnabled: true,
      minRatePct: 90,
      droppedEnabled: false,
      maxDroppedPct: 1,
      errorsEnabled: true,
      percentileEnabled: true,
      slaMultiplier: 1.5,
      consecutive: 4,
      windowSec: 60,
      extraStepOnMaxSearch: true,
      customChecks: [],
      ...(f.stop || {}),
    };
    setStop(nextStop);
    const nextDataFiles = f.dataFiles || [];
    setDataFiles(nextDataFiles);
    setProfileName(st.loadedProfileName || '');
    setProfileFolder(st.loadedProfileFolder || '');

    if (st.basePushDefaults) {
      const d = st.basePushDefaults;
      const anyDef = Object.values(d).some(Boolean);
      if (anyDef) {
        setPushOpts({
          env: !!d.env,
          stop: !!d.stop,
          sla: !!d.sla,
          warmup: !!d.warmup,
          data: !!d.data,
          generators: !!d.generators,
        });
      }
    }

    const bw = st.baseWarmupDuration || '';
    const firstWarmOp = nextOps.find((o: any) => o.scenario?.warmup);
    if (bw) {
      setWarmupOn(true);
      setWarmupDur(bw);
    } else if (firstWarmOp?.scenario?.warmup?.duration) {
      setWarmupOn(true);
      setWarmupDur(firstWarmOp.scenario.warmup.duration);
    } else if (firstWarmOp?.scenario?.warmup?.stages && firstWarmOp.scenario.stages?.[0]?.duration) {
      setWarmupOn(true);
      setWarmupDur(firstWarmOp.scenario.stages[0].duration);
    } else {
      setWarmupOn(false);
    }

    if (!preserveEditedConfig) {
      setEditedConfig(st.plan?.configJson || '');
    }
    reqSeqRef.current += 1;
    reqAbortRef.current?.abort();
    reqAbortRef.current = null;
    setReqLoading(false);
    setReqInfo(null);
    setSaveError(null);
    dirtyRef.current = false;
    setDirty(false);
    setAdvScenarioOpen({});

    // Auto-expand ramping rows when script has <= 4 operations; collapse others into clean table rows
    const col: Record<string, boolean> = {};
    if (nextOps.length > 4) {
      nextOps.forEach((o: any) => {
        col[o._uid] = true;
      });
    } else {
      nextOps.forEach((o: any) => {
        if (!isRampingExecutor(o.executor || 'ramping-arrival-rate')) {
          col[o._uid] = true;
        }
      });
    }
    setCollapsedOps(col);

    // Progressive disclosure: auto-expand secondary cards that contain configured items
    const hasProm = Array.isArray(nextStop.customChecks) && nextStop.customChecks.some((c: any) => c?.name?.trim() || c?.promql?.trim());
    const hasRuntimeExtras = nextOps.some((o: any) => countOpAdvFields(o) > 0);
    setSecOpen({
      env: entries.length > 0,
      stop: hasProm,
      data: nextDataFiles.length > 0,
      runtime: hasRuntimeExtras,
    });
  }, []);

  useEffect(() => {
    if (!loadState) return;
    const nextTargetKey = `${id ?? ''}:${loadState.loadedProfileId ?? 'base'}`;
    const sameTarget = hydratedTargetKeyRef.current === nextTargetKey;
    if (dirtyRef.current && sameTarget) {
      if (!isRawConfigDirtyRef.current) {
        setEditedConfig(loadState.plan?.configJson || '');
      }
      return;
    }
    hydratedTargetKeyRef.current = nextTargetKey;
    setHydratedTargetKey(nextTargetKey);
    hydrateFromServer(loadState, sameTarget && isRawConfigDirtyRef.current);
  }, [loadState, id, hydrateFromServer]);

  const toggleGlobalWarmup = (nextOn: boolean) => {
    setWarmupOn(nextOn);
    startTransition(() => {
      setOps((prev) => prev.map((o) => applyWarmupTransitionToOp(o, nextOn, warmupDur)));
      setDirty(true);
    });
  };

  const changeGlobalWarmupDur = (nextDur: string) => {
    setWarmupDur(nextDur);
    if (warmupOn) {
      const sec = parseDurationToSec(nextDur);
      if (sec >= 5) {
        setOps((prev) => prev.map((o) => applyWarmupTransitionToOp(o, true, nextDur)));
      }
    }
    setDirty(true);
  };

  const validateWarmupDuration = (): boolean => {
    if (!warmupOn) return true;
    const sec = parseDurationToSec(warmupDur);
    if (sec < 5 || sec > 3600) {
      reportSaveError('Длительность общего прогрева должна быть от 5s до 1h (например 30s, 2m, 5m)');
      return false;
    }
    return true;
  };

  const buildPayloadForm = () => {
    const activeEnvRows = envMode === 'raw' ? parseEnvText(envRawText) : envRows;
    const envObj: Record<string, string> = {};
    activeEnvRows.forEach((r) => {
      if (r.k.trim()) envObj[r.k.trim()] = r.v;
    });

    const preparedOps = ops.map((o) => {
      const { _uid, _envRows, _tagsRows, ...cleanOp } = o;
      void _uid;
      const nextSc = { ...(cleanOp.scenario || {}) };
      if (Array.isArray(_envRows)) {
        const rebuiltEnv: Record<string, string> = {};
        _envRows.forEach((r: { k: string; v: string }) => {
          if (r.k.trim()) rebuiltEnv[r.k.trim()] = r.v;
        });
        if (Object.keys(rebuiltEnv).length > 0) nextSc.env = rebuiltEnv;
        else delete nextSc.env;
      }
      if (Array.isArray(_tagsRows)) {
        const rebuiltTags: Record<string, string> = {};
        _tagsRows.forEach((r: { k: string; v: string }) => {
          if (r.k.trim()) rebuiltTags[r.k.trim()] = r.v;
        });
        if (Object.keys(rebuiltTags).length > 0) nextSc.tags = rebuiltTags;
        else delete nextSc.tags;
      }
      return applyWarmupTransitionToOp({ ...cleanOp, scenario: nextSc }, warmupOn, warmupDur, false);
    });

    return {
      form: {
        ops: preparedOps,
        generatorCount,
        dataFiles,
        stop: {
          ...stop,
          customChecks: (stop.customChecks || []).filter((c: any) => c.name?.trim() || c.promql?.trim()),
        },
      },
      env: envObj,
      baseWarmupDuration: warmupOn ? warmupDur.trim() : '',
    };
  };

  const handleSaveBase = async (): Promise<boolean> => {
    setSaveError(null);
    if (!validateWarmupDuration()) return false;
    setSaving(true);
    try {
      const res = await apiFetch(`/api/v1/scripts/${id}/load`, {
        method: 'POST',
        body: buildPayloadForm(),
      });
      toast.success(res.message || 'Нагрузка сохранена');
      setSaveError(null);
      dirtyRef.current = false;
      isRawConfigDirtyRef.current = false;
      setDirty(false);
      setEditedConfig(res.plan?.configJson || '');
      const baseKey = `${id ?? ''}:base`;
      hydratedTargetKeyRef.current = baseKey;
      setHydratedTargetKey(baseKey);
      qc.setQueryData(['script-load', id, null], res);
      if (profileParam) {
        setSearchParams({});
      }
      invalidateScheduleCatalogCaches();
      qc.invalidateQueries({ queryKey: ['script', id] });
      qc.invalidateQueries({ queryKey: ['scripts'] });
      qc.invalidateQueries({ queryKey: ['script-run-init', id] });
      return true;
    } catch (err: any) {
      reportSaveError(err?.message || 'Не удалось сохранить базовую нагрузку');
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleSaveProfile = async (
    asNew = false,
    overrideMeta?: { name: string; folder: string }
  ): Promise<string | null> => {
    setSaveError(null);
    if (!validateWarmupDuration()) return null;
    let name = (overrideMeta ? overrideMeta.name : profileName).trim();
    const folder = (overrideMeta ? overrideMeta.folder : profileFolder).trim();
    if (!name) {
      reportSaveError('Введите название профиля перед сохранением');
      return null;
    }
    const profilesList: any[] = loadState?.profiles || [];
    const currentPid = loadState?.loadedProfileId ?? null;
    if (asNew) {
      const existingNames = new Set(
        profilesList.map((p: any) => String(p.name || '').trim().toLowerCase())
      );
      const curLoadedName = String(loadState?.loadedProfileName || '').trim();
      if (!overrideMeta && curLoadedName && name.toLowerCase() === curLoadedName.toLowerCase()) {
        let candidate = `${name} (копия)`;
        let seq = 2;
        while (existingNames.has(candidate.toLowerCase())) {
          candidate = `${name} (копия ${seq})`;
          seq++;
        }
        name = candidate;
      }
    }

    const colliding = profilesList.find(
      (p: any) =>
        String(p.name || '').trim().toLowerCase() === name.toLowerCase() &&
        (asNew || currentPid == null || String(p.id) !== String(currentPid))
    );

    let targetProfileId: number | null = asNew ? null : currentPid;
    if (colliding) {
      const ok = await confirm({
        title: 'Профиль с таким именем уже существует',
        message: `Профиль «${colliding.name || name}» уже есть у этого скрипта. Перезаписать его текущими настройками?`,
        confirmText: 'Перезаписать',
        variant: 'warning',
      });
      if (!ok) return null;
      targetProfileId = colliding.id ?? null;
    }

    setSaving(true);
    try {
      const payload = buildPayloadForm();
      const res = await apiFetch(`/api/v1/scripts/${id}/load/profile`, {
        method: 'POST',
        body: {
          profileName: name,
          folder,
          profileId: targetProfileId,
          ...payload,
        },
      });
      toast.success(res.message || (asNew ? 'Новый профиль создан' : 'Профиль сохранён'));
      setSaveError(null);
      setProfileName(name);
      setProfileFolder(folder);
      dirtyRef.current = false;
      isRawConfigDirtyRef.current = false;
      setDirty(false);
      setEditedConfig(res.plan?.configJson || '');
      const pidStr = String(res.savedProfileId);
      const nextKey = `${id ?? ''}:${res.savedProfileId ?? 'base'}`;
      hydratedTargetKeyRef.current = nextKey;
      setHydratedTargetKey(nextKey);
      setSearchParams({ profile: pidStr });
      qc.setQueryData(['script-load', id, pidStr], res);
      qc.invalidateQueries({
        predicate: (q) =>
          Array.isArray(q.queryKey) &&
          q.queryKey[0] === 'script-load' &&
          q.queryKey[1] === id &&
          q.queryKey[2] !== pidStr,
      });
      invalidateScheduleCatalogCaches();
      qc.invalidateQueries({ queryKey: ['script', id] });
      qc.invalidateQueries({ queryKey: ['scripts'] });
      qc.invalidateQueries({ queryKey: ['script-run-init', id] });
      return pidStr;
    } catch (err: any) {
      reportSaveError(err?.message || 'Не удалось сохранить профиль нагрузки');
      return null;
    } finally {
      setSaving(false);
    }
  };

  const handleSaveRawConfig = async (): Promise<boolean> => {
    if (loadState?.loadedProfileId != null) return false;
    setSaveError(null);
    const syncJsonError = validateExpertK6Json(editedConfig);
    if (syncJsonError) {
      reportSaveError(syncJsonError);
      return false;
    }
    setSaving(true);
    try {
      const res = await apiFetch(`/api/v1/scripts/${id}/load/k6-config`, {
        method: 'POST',
        body: { config: editedConfig },
      });
      toast.success(res.message);
      setSaveError(null);
      isRawConfigDirtyRef.current = false;
      setEditedConfig(res.plan?.configJson || '');
      qc.setQueryData(['script-load', id, profileParam], res);
      return true;
    } catch (err: any) {
      reportSaveError(err?.message || 'Не удалось сохранить JSON конфиг k6');
      return false;
    } finally {
      setSaving(false);
    }
  };

  // Ctrl+S / Cmd+S shortcut
  const saveActionRef = useRef<() => void>(() => {});
  saveActionRef.current = () => {
    if (saving || !canEdit) return;
    if (loadState?.loadedProfileId) void handleSaveProfile(false);
    else if ((studioMode === 'expert' || !dirty) && isRawConfigDirty && loadState?.plan?.configJson) {
      void handleSaveRawConfig();
    } else {
      void handleSaveBase();
    }
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || openModalStack.length > 0) return;
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        !e.shiftKey &&
        (e.code === 'KeyS' || e.key.toLowerCase() === 's' || e.key.toLowerCase() === 'ы')
      ) {
        e.preventDefault();
        saveActionRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const openCreateProfileModal = () => {
    setActionsMenuOpen(false);
    setProfilePickerOpen(false);
    const profilesList: any[] = loadState?.profiles || [];
    const existingNames = new Set(profilesList.map((p: any) => String(p.name || '').trim().toLowerCase()));
    const baseName = (profileName || loadState?.loadedProfileName || '').trim();
    let suggested = '';
    if (baseName) {
      suggested = `${baseName} (копия)`;
      let seq = 2;
      while (existingNames.has(suggested.toLowerCase())) {
        suggested = `${baseName} (копия ${seq})`;
        seq++;
      }
    }
    setCreateProfileModal({
      name: suggested,
      folder: (profileFolder || loadState?.loadedProfileFolder || '').trim(),
    });
  };

  const openPushFor = (section?: BasePushSectionKey) => {
    setActionsMenuOpen(false);
    if (section) {
      setBasePushInitialSections({
        sla: section === 'sla',
        env: section === 'env',
        stop: section === 'stop',
        warmup: section === 'warmup',
        data: section === 'data',
        generators: section === 'generators',
      });
    } else {
      const anyChecked = Object.values(pushOpts).some(Boolean);
      setBasePushInitialSections(
        anyChecked
          ? { ...pushOpts }
          : { sla: true, env: true, stop: true, warmup: false, data: false, generators: false }
      );
    }
    setBasePushModalOpen(true);
  };

  const handleSubmitBasePush = async ({
    sections,
    mode,
    targetProfileIds,
  }: {
    sections: BasePushSectionsState;
    mode: BasePushSyncMode;
    targetProfileIds: number[] | null;
  }) => {
    if (!validateWarmupDuration()) return;
    if (!Object.values(sections).some(Boolean)) {
      toast.warning('Отметьте хотя бы один раздел для отправки в профили');
      return;
    }
    setSaving(true);
    try {
      const payload = buildPayloadForm();
      const res = await apiFetch(`/api/v1/scripts/${id}/load/apply-base`, {
        method: 'POST',
        body: {
          ...payload,
          baseOverrideEnv: sections.env,
          baseOverrideStop: sections.stop,
          baseOverrideSla: sections.sla,
          baseOverrideWarmup: sections.warmup,
          baseOverrideData: sections.data,
          baseOverrideGenerators: sections.generators,
          mode,
          targetProfileIds,
        },
      });
      setPushOpts(sections);
      setBasePushModalOpen(false);
      setSaveError(null);
      toast.success(res.message);
      dirtyRef.current = false;
      isRawConfigDirtyRef.current = false;
      setDirty(false);
      setEditedConfig(res.plan?.configJson || '');
      qc.setQueryData(['script-load', id, profileParam], res);
      qc.invalidateQueries({
        predicate: (q) =>
          Array.isArray(q.queryKey) &&
          q.queryKey[0] === 'script-load' &&
          q.queryKey[1] === id &&
          Boolean(q.queryKey[2]),
      });
      qc.invalidateQueries({ queryKey: ['schedule'] });
      qc.invalidateQueries({ queryKey: ['schedule-catalog-for-batch'] });
      qc.invalidateQueries({ queryKey: ['script', id] });
      qc.invalidateQueries({ queryKey: ['scripts'] });
      qc.invalidateQueries({ queryKey: ['script-run-init', id] });
    } catch (err: any) {
      reportSaveError(err?.message || 'Не удалось отправить параметры базового профиля');
    } finally {
      setSaving(false);
    }
  };

  // Memoize load-only projection of ops on deferred inputs so typing into FormulaInput / warmupDur / generatorCount commits at < 8 ms
  const opsRef = useRef(ops);
  opsRef.current = ops;

  const deferredOps = useDeferredValue(ops);
  const deferredGeneratorCount = useDeferredValue(generatorCount);
  const deferredWarmupOn = useDeferredValue(warmupOn);
  const deferredWarmupDur = useDeferredValue(warmupDur);

  const deferredOpsRef = useRef(deferredOps);
  deferredOpsRef.current = deferredOps;
  const opsLoadFingerprint = useMemo(() => buildOpsLoadFingerprint(deferredOps), [deferredOps]);
  const stableLoadOps = useMemo(() => deferredOpsRef.current, [opsLoadFingerprint]);

  // Numeric Piecewise-Linear trajectories & KPI math (decoupled from op.name, chartStacked, chartUnitMode, isDark)
  const numericTrajectories = useMemo(() => {
    const activeEntries: { op: any; origIdx: number }[] = [];
    for (let i = 0; i < stableLoadOps.length; i += 1) {
      if (stableLoadOps[i]?.enabled) {
        activeEntries.push({ op: stableLoadOps[i], origIdx: i });
      }
    }

    let maxDurSec = 0;
    let maxWarmupSec = deferredWarmupOn ? parseDurationToSec(deferredWarmupDur) : 0;
    const gens = Math.max(1, deferredGeneratorCount);

    interface BuiltSeries {
      origIdx: number;
      uid: string;
      fallbackLabel: string;
      color: string;
      kind: 'rate' | 'vu';
      pts: TrajectoryPoint[];
      sampledData: { x: number; y: number }[];
    }

    const rateSeries: BuiltSeries[] = [];
    const vuSeries: BuiltSeries[] = [];
    const rateTrajectories: TrajectoryPoint[][] = [];
    const maxVuTrajectories: TrajectoryPoint[][] = [];
    const preVuTrajectories: TrajectoryPoint[][] = [];
    const breakpointsSec = new Set<number>([0]);
    const cliffSec = new Set<number>();

    const addBreakpoint = (sec: number, isCliff = false) => {
      if (!Number.isFinite(sec) || sec < 0) return;
      const rounded = Math.round(sec * 1000) / 1000;
      breakpointsSec.add(rounded);
      if (isCliff && rounded > 0) {
        cliffSec.add(rounded);
      }
    };

    activeEntries.forEach(({ op: o, origIdx }, idx) => {
      const ex = o.executor || 'ramping-arrival-rate';
      const sc = o.scenario || {};
      const startSec = parseDurationToSec(sc.startTime);
      const color = COLORS[idx % COLORS.length];
      const uid = String(o._uid || origIdx);
      const fallbackLabel = o.execFn || '';
      const pts: TrajectoryPoint[] = [];

      addBreakpoint(startSec, startSec > 0);

      if (ex === 'constant-arrival-rate') {
        const tu = Math.max(1, parseDurationToSec(sc.timeUnit || '1s'));
        const r = (Number(sc.rate) || 0) / tu;
        const mainDur = parseDurationToSec(sc.duration || '5m');
        const endSec = startSec + mainDur;
        const wSec = sc.warmup?.duration ? Math.min(mainDur, parseDurationToSec(sc.warmup.duration)) : 0;
        if (wSec > 0) maxWarmupSec = Math.max(maxWarmupSec, startSec + wSec);
        maxDurSec = Math.max(maxDurSec, endSec);
        const pre = (Number(sc.preAllocatedVUs) || 0) * gens;
        const mx = Math.max(pre, (Number(sc.maxVUs || sc.preAllocatedVUs) || 0) * gens);
        pts.push({ t: startSec, v: r }, { t: endSec, v: r });
        addBreakpoint(endSec, true);
        rateSeries.push({ origIdx, uid, fallbackLabel, color, kind: 'rate', pts, sampledData: [] });
        rateTrajectories.push(pts);
        preVuTrajectories.push([{ t: startSec, v: pre }, { t: endSec, v: pre }]);
        maxVuTrajectories.push([{ t: startSec, v: mx }, { t: endSec, v: mx }]);
      } else if (ex === 'ramping-arrival-rate') {
        const tu = Math.max(1, parseDurationToSec(sc.timeUnit || '1s'));
        let curT = startSec;
        const curR = (Number(sc.startRate) || 0) / tu;
        pts.push({ t: curT, v: curR });
        if (sc.warmup?.stages && sc.stages?.[0]) {
          maxWarmupSec = Math.max(maxWarmupSec, startSec + parseDurationToSec(sc.stages[0].duration));
        }
        (sc.stages || []).forEach((st: any) => {
          const d = parseDurationToSec(st.duration);
          const target = (Number(st.target) || 0) / tu;
          if (d <= 0) {
            addBreakpoint(curT, true);
            pts.push({ t: curT, v: target });
          } else {
            curT += d;
            addBreakpoint(curT);
            pts.push({ t: curT, v: target });
          }
        });
        addBreakpoint(curT, true);
        maxDurSec = Math.max(maxDurSec, curT);
        const pre = (Number(sc.preAllocatedVUs) || 0) * gens;
        const mx = Math.max(pre, (Number(sc.maxVUs || sc.preAllocatedVUs) || 0) * gens);
        rateSeries.push({ origIdx, uid, fallbackLabel, color, kind: 'rate', pts, sampledData: [] });
        rateTrajectories.push(pts);
        preVuTrajectories.push([{ t: startSec, v: pre }, { t: curT, v: pre }]);
        maxVuTrajectories.push([{ t: startSec, v: mx }, { t: curT, v: mx }]);
      } else if (ex === 'ramping-vus') {
        let curT = startSec;
        const startVu = Number(sc.startVUs) || 0;
        pts.push({ t: curT, v: startVu });
        if (sc.warmup?.stages && sc.stages?.[0]) {
          maxWarmupSec = Math.max(maxWarmupSec, startSec + parseDurationToSec(sc.stages[0].duration));
        }
        (sc.stages || []).forEach((st: any) => {
          const d = parseDurationToSec(st.duration);
          const target = Number(st.target) || 0;
          if (d <= 0) {
            addBreakpoint(curT, true);
            pts.push({ t: curT, v: target });
          } else {
            curT += d;
            addBreakpoint(curT);
            pts.push({ t: curT, v: target });
          }
        });
        addBreakpoint(curT, true);
        maxDurSec = Math.max(maxDurSec, curT);
        vuSeries.push({ origIdx, uid, fallbackLabel, color, kind: 'vu', pts, sampledData: [] });
        maxVuTrajectories.push(pts);
      } else {
        const rawV = Number(sc.vus) || 0;
        const v = gens > 1 && rawV > 0 ? Math.max(gens, rawV) : rawV;
        const d = parseDurationToSec(sc.duration || sc.maxDuration || '5m');
        const endSec = startSec + d;
        const wSec = sc.warmup?.duration ? Math.min(d, parseDurationToSec(sc.warmup.duration)) : 0;
        if (wSec > 0) maxWarmupSec = Math.max(maxWarmupSec, startSec + wSec);
        const opMaxV =
          ex === 'externally-controlled'
            ? Math.max(v, sc.maxVUs != null ? (Number(sc.maxVUs) || 0) * gens : v)
            : v;
        maxDurSec = Math.max(maxDurSec, endSec);
        pts.push({ t: startSec, v }, { t: endSec, v });
        addBreakpoint(endSec, true);
        vuSeries.push({ origIdx, uid, fallbackLabel, color, kind: 'vu', pts, sampledData: [] });
        maxVuTrajectories.push([{ t: startSec, v: opMaxV }, { t: endSec, v: opMaxV }]);
      }
    });

    const timelineSamples = buildTimelineSamplePoints(breakpointsSec, cliffSec, maxDurSec);
    const peakRate = computePeakSumAcrossSamples(rateTrajectories, timelineSamples, maxDurSec);
    const totalMaxVus = Math.round(computePeakSumAcrossSamples(maxVuTrajectories, timelineSamples, maxDurSec));
    const totalPreVus = Math.round(computePeakSumAcrossSamples(preVuTrajectories, timelineSamples, maxDurSec));

    const sampleSeriesPoints = (pts: TrajectoryPoint[]) =>
      timelineSamples.map((smp) => ({
        x: smp.xMin,
        y:
          Math.round(
            (smp.side === 'left'
              ? sampleTrajectoryLeft(pts, smp.sec)
              : sampleTrajectoryRight(pts, smp.sec, maxDurSec)) * 100
          ) / 100,
      }));

    for (let i = 0; i < rateSeries.length; i += 1) {
      rateSeries[i].sampledData = sampleSeriesPoints(rateSeries[i].pts);
    }
    for (let i = 0; i < vuSeries.length; i += 1) {
      vuSeries[i].sampledData = sampleSeriesPoints(vuSeries[i].pts);
    }

    let rateStepSpans: LinearStepSpan[] = [];
    let vuStepSpans: LinearStepSpan[] = [];
    for (const { op: o } of activeEntries) {
      const ex = o.executor || 'ramping-arrival-rate';
      if (!isRampingExecutor(ex)) continue;
      const cand = extractLinearStepsFromOp(o, deferredWarmupDur);
      if (ex.includes('arrival')) {
        if (cand.length > rateStepSpans.length) rateStepSpans = cand;
      } else if (cand.length > vuStepSpans.length) {
        vuStepSpans = cand;
      }
    }

    const warmupMin = maxWarmupSec > 0 ? maxWarmupSec / 60 : 0;
    const zones: LinearZoneBand[] =
      warmupMin > 0 ? [{ from: 0, to: warmupMin, kind: 'warmup', label: 'Прогрев' }] : [];

    return {
      activeCount: activeEntries.length,
      peakRate: Math.round(peakRate * 10) / 10,
      maxDurSec,
      totalMaxVus,
      totalPreVus,
      warmupMin,
      zones,
      rateStepSpans,
      vuStepSpans,
      rateSeries,
      vuSeries,
      pointRadius: timelineSamples.length > 28 ? 0 : 2.5,
    };
  }, [stableLoadOps, deferredWarmupOn, deferredWarmupDur, deferredGeneratorCount]);

  // Lightweight dataset styling & live label projection (skips trajectory building on op rename / theme / stack toggle)
  const kpiAndChart = useMemo(() => {
    const { rateSeries, vuSeries, rateStepSpans, vuStepSpans, pointRadius } = numericTrajectories;
    const hasBoth = rateSeries.length > 0 && vuSeries.length > 0;
    const effectiveMode: 'rate' | 'vu' = hasBoth
      ? chartUnitMode
      : rateSeries.length > 0
        ? 'rate'
        : 'vu';
    const targetSeries = effectiveMode === 'rate' ? rateSeries : vuSeries;
    const stepSpans = effectiveMode === 'rate' ? rateStepSpans : vuStepSpans;

    const fillAlpha = chartStacked ? (isDark ? 0.24 : 0.18) : isDark ? 0.14 : 0.10;
    const datasets = targetSeries.map((sr) => {
      const directOp = deferredOps[sr.origIdx];
      const matchedOp =
        directOp && String(directOp._uid || sr.origIdx) === sr.uid
          ? directOp
          : deferredOps.find((x, idx) => String(x?._uid || idx) === sr.uid);
      const label = matchedOp?.name || matchedOp?.execFn || sr.fallbackLabel;
      return {
        label,
        data: sr.sampledData,
        borderColor: sr.color,
        backgroundColor: hexToRgba(sr.color, fillAlpha),
        borderWidth: 2.2,
        fill: chartStacked ? true : 'origin',
        tension: 0,
        pointRadius,
        pointHoverRadius: 4,
      };
    });

    return {
      activeCount: numericTrajectories.activeCount,
      peakRate: numericTrajectories.peakRate,
      maxDurSec: numericTrajectories.maxDurSec,
      totalMaxVus: numericTrajectories.totalMaxVus,
      totalPreVus: numericTrajectories.totalPreVus,
      warmupMin: numericTrajectories.warmupMin,
      zones: numericTrajectories.zones,
      stepSpans,
      hasBothUnits: hasBoth,
      effectiveMode,
      datasets,
    };
  }, [numericTrajectories, deferredOps, chartStacked, chartUnitMode, isDark]);

  const warmupStateRef = useRef({ warmupOn, warmupDur });
  warmupStateRef.current = { warmupOn, warmupDur };
  const copiedScenarioRef = useRef(copiedScenario);
  copiedScenarioRef.current = copiedScenario;

  const updateOp = useCallback((idx: number, patch: any) => {
    setOps((prev) => prev.map((item, i) => (i === idx ? { ...item, ...patch } : item)));
    setDirty(true);
  }, []);

  const updateScenario = useCallback((idx: number, patch: any) => {
    setOps((prev) =>
      prev.map((item, i) => {
        if (i !== idx) return item;
        const nextSc = { ...(item.scenario || {}), ...patch };
        Object.keys(nextSc).forEach((k) => {
          if (nextSc[k] === undefined || nextSc[k] === '') delete nextSc[k];
        });
        return { ...item, scenario: nextSc };
      })
    );
    setDirty(true);
  }, []);

  const updateScenarioKvRows = useCallback(
    (idx: number, kvField: 'env' | 'tags', nextRows: { k: string; v: string }[]) => {
      setOps((prev) =>
        prev.map((item, i) => {
          if (i !== idx) return item;
          const rebuilt: Record<string, string> = {};
          nextRows.forEach((r) => {
            if (r.k.trim()) rebuilt[r.k.trim()] = r.v;
          });
          const nextSc = { ...(item.scenario || {}) };
          if (Object.keys(rebuilt).length > 0) nextSc[kvField] = rebuilt;
          else delete nextSc[kvField];
          const rowProp = kvField === 'env' ? '_envRows' : '_tagsRows';
          return { ...item, scenario: nextSc, [rowProp]: nextRows };
        })
      );
      setDirty(true);
    },
    []
  );

  const switchExecutor = useCallback((idx: number, nextEx: string) => {
    const { warmupOn: wOn, warmupDur: wDur } = warmupStateRef.current;
    const targetUid = opsRef.current[idx]?._uid;
    setOps((prev) =>
      prev.map((item, i) => {
        if (i !== idx) return item;
        const oldSc = item.scenario || {};
        const def = defaultScenarioFor(nextEx);
        const allowed = new Set(allowedKeysForExecutor(nextEx));
        const merged: Record<string, any> = { ...def };
        Object.keys(oldSc).forEach((k) => {
          if (!allowed.has(k)) return;
          if (k === 'warmup') return;
          if (k === 'stages' && (!Array.isArray(oldSc.stages) || oldSc.stages.length === 0)) return;
          if (oldSc[k] !== undefined) merged[k] = oldSc[k];
        });
        return applyWarmupTransitionToOp({ ...item, executor: nextEx, scenario: merged }, wOn, wDur);
      })
    );
    if (isRampingExecutor(nextEx) && targetUid) {
      setCollapsedOps((cp) => ({ ...cp, [targetUid]: false }));
    }
    setDirty(true);
  }, []);

  const toggleCollapseOp = useCallback((uid: string) => {
    setCollapsedOps((p) => ({ ...p, [uid]: !p[uid] }));
  }, []);

  const toggleAdvScenarioOp = useCallback((uid: string) => {
    setAdvScenarioOpen((p) => ({ ...p, [uid]: !p[uid] }));
  }, []);

  const copyOpScenario = useCallback((idx: number) => {
    const op = opsRef.current[idx];
    if (!op) return;
    const clip = {
      executor: op.executor || 'ramping-arrival-rate',
      scenario: JSON.parse(JSON.stringify(op.scenario || {})),
    };
    try {
      sessionStorage.setItem('k6lab-scenario', JSON.stringify(clip));
    } catch {}
    setCopiedScenario(clip);
    toast.success(`Сценарий «${op.name || op.execFn}» скопирован`);
  }, []);

  const pasteOpScenario = useCallback((idx: number) => {
    const clip = copiedScenarioRef.current;
    if (!clip) return;
    const { warmupOn: wOn, warmupDur: wDur } = warmupStateRef.current;
    setOps((prev) =>
      prev.map((op, i) => {
        if (i !== idx) return op;
        const pastedSc = JSON.parse(JSON.stringify(clip.scenario || {}));
        const pasted = applyWarmupTransitionToOp(
          {
            ...op,
            executor: clip.executor,
            scenario: pastedSc,
          },
          wOn,
          wDur
        );
        return {
          ...op,
          executor: pasted.executor,
          scenario: pasted.scenario,
          _envRows: Object.entries(pasted.scenario?.env || {}).map(([k, v]) => ({
            k,
            v: String(v ?? ''),
          })),
          _tagsRows: Object.entries(pasted.scenario?.tags || {}).map(([k, v]) => ({
            k,
            v: String(v ?? ''),
          })),
        };
      })
    );
    setDirty(true);
    toast.success('Настройки сценария вставлены');
  }, []);

  const duplicateOp = useCallback((idx: number) => {
    setOps((prev) => {
      const src = prev[idx];
      if (!src) return prev;
      const taken = new Set(prev.map((o) => String(o.name || '').trim()));
      const baseFn = src.name || src.execFn;
      let n = 2;
      while (taken.has(`${baseFn}_${n}`)) n++;
      const copy = JSON.parse(JSON.stringify(src));
      copy.name = `${baseFn}_${n}`;
      copy._uid = mkLoadOpUid();
      return [...prev.slice(0, idx + 1), copy, ...prev.slice(idx + 1)];
    });
    setDirty(true);
  }, []);

  const removeOp = useCallback((idx: number) => {
    const removedUid = opsRef.current[idx]?._uid;
    setOps((prev) => prev.filter((_, i) => i !== idx));
    if (removedUid) {
      setCollapsedOps((prev) => {
        if (!(removedUid in prev)) return prev;
        const next = { ...prev };
        delete next[removedUid];
        return next;
      });
      setAdvScenarioOpen((prev) => {
        if (!(removedUid in prev)) return prev;
        const next = { ...prev };
        delete next[removedUid];
        return next;
      });
    }
    setDirty(true);
  }, []);

  const handleFocusEnvRow = useCallback((idx: number) => {
    focusedEnvRowIdxRef.current = idx;
  }, []);

  const handleChangeEnvRow = useCallback((rIdx: number, field: 'k' | 'v', val: string) => {
    setEnvRows((prev) =>
      prev.map((it, i) => (i === rIdx ? { ...it, [field]: val } : it))
    );
    setDirty(true);
  }, []);

  const handleRemoveEnvRow = useCallback((rIdx: number) => {
    setEnvRows((prev) => {
      const next = prev.filter((_, i) => i !== rIdx);
      return next.length > 0 ? next : [{ k: '', v: '' }];
    });
    setDirty(true);
  }, []);

  const handleEvaluateRequirements = useCallback(async () => {
    reqAbortRef.current?.abort();
    const controller = new AbortController();
    reqAbortRef.current = controller;
    const seq = ++reqSeqRef.current;
    const activePid = loadState?.loadedProfileId;
    setReqLoading(true);
    try {
      const res = await apiFetch(
        `/api/v1/scripts/${id}/load/requirements${activePid ? `?profile=${activePid}` : ''}`,
        { method: 'POST', signal: controller.signal }
      );
      if (seq !== reqSeqRef.current || controller.signal.aborted) return;
      setReqInfo(res);
    } catch (err: any) {
      if (seq !== reqSeqRef.current || controller.signal.aborted || err?.name === 'AbortError') return;
      toast.error(err?.message || 'Не удалось оценить ресурсы');
    } finally {
      if (seq === reqSeqRef.current) {
        setReqLoading(false);
      }
    }
  }, [id, loadState?.loadedProfileId]);

  const execFnCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    ops.forEach((o) => {
      const fn = String(o.execFn || '');
      counts[fn] = (counts[fn] || 0) + 1;
    });
    return counts;
  }, [ops]);

  // Memoized Chart.js linear zones & steps plugin
  const chartZonesDelegate = useMemo(
    () => createLinearZonesAndStepsPlugin(kpiAndChart.zones, kpiAndChart.stepSpans, isDark),
    [kpiAndChart.zones, kpiAndChart.stepSpans, isDark]
  );
  const chartZonesDelegateRef = useRef(chartZonesDelegate);
  chartZonesDelegateRef.current = chartZonesDelegate;

  const chartZonesPlugins = useMemo(
    () => [
      {
        id: 'k6UnifiedLinearZonesLive',
        beforeDatasetsDraw(chart: any, args: any, opts: any) {
          (chartZonesDelegateRef.current.beforeDatasetsDraw as any)?.(chart, args, opts);
        },
        afterDatasetsDraw(chart: any, args: any, opts: any) {
          (chartZonesDelegateRef.current.afterDatasetsDraw as any)?.(chart, args, opts);
        },
      },
    ],
    []
  );

  const loadChartData = useMemo(() => ({ datasets: kpiAndChart.datasets }), [kpiAndChart.datasets]);

  const loadChartOptions = useMemo(
    () =>
      buildUnifiedLineOptions({
        isDark,
        xType: 'linear',
        xTitle: 'Время, мин',
        yTitle: kpiAndChart.effectiveMode === 'rate' ? 'Интенсивность, оп/с' : 'Виртуальные пользователи (VU)',
        stacked: chartStacked,
        showBottomLegend: true,
        animate: false,
      }),
    [isDark, kpiAndChart.effectiveMode, chartStacked]
  );

  const profilesList: any[] = loadState?.profiles || EMPTY_ARRAY;
  const operationNamesList: any[] = loadState?.operationNames || EMPTY_ARRAY;
  const rawChartVariables: any[] = loadState?.chartVariables || EMPTY_ARRAY;

  const activeFnSet = useMemo(
    () => new Set<string>(operationNamesList.map((n: any) => String(n).trim()).filter(Boolean)),
    [operationNamesList]
  );

  const opsCountFallback = activeFnSet.size;
  const profileSummaryById = useMemo(() => {
    const map = new Map<number, ReturnType<typeof summarizeProfileData>>();
    for (let i = 0; i < profilesList.length; i += 1) {
      const p = profilesList[i];
      if (p && p.id != null) {
        map.set(p.id, summarizeProfileData(p.data, activeFnSet));
      }
    }
    return map;
  }, [profilesList, activeFnSet, opsCountFallback]);

  const { chartVarsMap, chartVarNames } = useMemo(() => {
    const map: Record<string, string> = {};
    rawChartVariables.forEach((cv: any) => {
      if (cv?.name) map[cv.name] = cv.value ?? '';
    });
    return { chartVarsMap: map, chartVarNames: Object.keys(map) };
  }, [rawChartVariables]);

  const sortedProfiles = useMemo(() => sortProfilesSmart<any>(profilesList), [profilesList]);

  const { folderNames, rootProfilesCount, folderCounts } = useMemo(() => {
    const names = Array.from(
      new Set([
        ...sortedProfiles.map((p: any) => (p.folder || '').trim()).filter(Boolean),
        ...customFolders.map((f) => f.trim()).filter(Boolean),
      ])
    ).sort(naturalCompare);
    let rootCnt = 0;
    const counts: Record<string, number> = {};
    for (const fn of names) counts[fn] = 0;
    for (const p of sortedProfiles) {
      const fn = (p.folder || '').trim();
      if (!fn) rootCnt += 1;
      else counts[fn] = (counts[fn] || 0) + 1;
    }
    return { folderNames: names, rootProfilesCount: rootCnt, folderCounts: counts };
  }, [sortedProfiles, customFolders]);

  const filteredProfiles = useMemo(() => {
    if (!profilesModalOpen) return EMPTY_ARRAY;
    const q = profSearch.trim().toLowerCase();
    return sortedProfiles.filter((p: any) => {
      const fn = (p.folder || '').trim();
      if (activeFolderFilter === '__root__' && fn !== '') return false;
      if (activeFolderFilter !== '__all__' && activeFolderFilter !== '__root__' && fn !== activeFolderFilter) {
        return false;
      }
      if (!q) return true;
      return (p.name || '').toLowerCase().includes(q) || fn.toLowerCase().includes(q);
    });
  }, [profilesModalOpen, sortedProfiles, activeFolderFilter, profSearch]);

  const { showBaseInPicker, pickerGroups, pickerFlatItems, pickerFlatIndexMap } = useMemo(() => {
    if (!profilePickerOpen) {
      return {
        showBaseInPicker: true,
        pickerGroups: EMPTY_ARRAY as { folder: string; items: any[] }[],
        pickerFlatItems: EMPTY_ARRAY as { id: number | null }[],
        pickerFlatIndexMap: new Map<string, number>(),
      };
    }
    const pickerQuery = pickerSearch.trim().toLowerCase();
    const showBase = !pickerQuery || 'базовый профиль скрипта base'.includes(pickerQuery);
    const pickerFiltered = sortedProfiles.filter((p: any) => {
      if (!pickerQuery) return true;
      const fn = (p.folder || '').trim();
      return (p.name || '').toLowerCase().includes(pickerQuery) || fn.toLowerCase().includes(pickerQuery);
    });
    const groups: { folder: string; items: any[] }[] = [];
    const rootItems = pickerFiltered.filter((p: any) => !(p.folder || '').trim());
    if (rootItems.length > 0) {
      groups.push({ folder: '', items: rootItems });
    }
    for (const fn of folderNames) {
      const inFolder = pickerFiltered.filter((p: any) => (p.folder || '').trim() === fn);
      if (inFolder.length > 0) {
        groups.push({ folder: fn, items: inFolder });
      }
    }
    const flatItems: { id: number | null }[] = [];
    const flatIdxMap = new Map<string, number>();
    if (showBase) {
      flatIdxMap.set('base', 0);
      flatItems.push({ id: null });
    }
    for (const grp of groups) {
      for (const item of grp.items) {
        flatIdxMap.set(String(item.id), flatItems.length);
        flatItems.push({ id: item.id });
      }
    }
    return {
      showBaseInPicker: showBase,
      pickerGroups: groups,
      pickerFlatItems: flatItems,
      pickerFlatIndexMap: flatIdxMap,
    };
  }, [profilePickerOpen, sortedProfiles, folderNames, pickerSearch]);

  const { envCount, envPreviewKeys } = useMemo(() => {
    const entries = envMode === 'raw' ? parseEnvText(envRawText) : envRows.filter((r) => r.k.trim());
    return {
      envCount: entries.length,
      envPreviewKeys: entries
        .slice(0, 4)
        .map((r) => r.k.trim())
        .join(', '),
    };
  }, [envMode, envRawText, envRows]);

  const totalScenarioAdvCount = useMemo(
    () => ops.reduce((sum, o) => sum + countOpAdvFields(o), 0),
    [ops]
  );

  if (isLoading || !loadState) return <Spinner label="Загрузка конструктора нагрузки…" />;

  const {
    script,
    loadedProfileId,
    loadedProfileName,
    loadedProfileFolder = '',
    profiles = [],
    secretNames = [],
    scriptCharts = [],
    plan,
  } = loadState;

  const hasLocalEnabledOp = ops.some((o: any) => o.enabled !== false);
  const visiblePlanErrors: string[] = (plan?.errors || []).filter(
    (e: string) => !(hasLocalEnabledOp && e.startsWith('Не описана нагрузка'))
  );

  const safePickerIdx =
    pickerFlatItems.length === 0 ? 0 : Math.min(pickerActiveIdx, pickerFlatItems.length - 1);

  // Filtered operations & bulk helpers for 18+ PVV-scale methods
  const opSearchNorm = opSearch.trim().toLowerCase();
  const searchMatchedOpIndices: number[] = [];
  const visibleOpIndices: number[] = [];
  ops.forEach((op, idx) => {
    const matchesQuery =
      !opSearchNorm || `${op.name || ''} ${op.execFn || ''}`.toLowerCase().includes(opSearchNorm);
    if (matchesQuery) {
      searchMatchedOpIndices.push(idx);
      if (!onlyEnabled || op.enabled) {
        visibleOpIndices.push(idx);
      }
    }
  });
  const allMatchedOpsEnabled =
    searchMatchedOpIndices.length > 0 && searchMatchedOpIndices.every((i) => !!ops[i]?.enabled);
  const allMatchedOpsDisabled =
    searchMatchedOpIndices.length > 0 && searchMatchedOpIndices.every((i) => !ops[i]?.enabled);

  const handleBulkToggleOps = (enable: boolean) => {
    if (!canEdit || searchMatchedOpIndices.length === 0) return;
    const targetSet = new Set(searchMatchedOpIndices);
    startTransition(() => {
      setOps((prev) =>
        prev.map((item, idx) => (targetSet.has(idx) ? { ...item, enabled: enable } : item))
      );
      if (!enable && onlyEnabled) {
        setOnlyEnabled(false);
      }
      setDirty(true);
    });
  };

  const handleApplyBulkSla = (onlyActiveTargets: boolean) => {
    if (!canEdit) return;
    const targetSet = new Set(
      searchMatchedOpIndices.filter((i) => (!onlyActiveTargets ? true : !!ops[i]?.enabled))
    );
    if (targetSet.size === 0) {
      toast.warning('Нет подходящих операций для применения SLA');
      return;
    }
    startTransition(() => {
      setOps((prev) =>
        prev.map((item, idx) =>
          targetSet.has(idx)
            ? {
                ...item,
                slaPercentile: bulkSlaPercentile,
                slaThresholdMs: bulkSlaThresholdMs,
                maxErrorPct: bulkSlaErrorPct,
                failureSource: bulkSlaSource,
              }
            : item
        )
      );
      setDirty(true);
    });
    toast.success(`Пороги SLA обновлены для операций: ${targetSet.size}`);
  };

  const enabledOpsErrorLimits = ops
    .filter((o: any) => o.enabled !== false)
    .map((o: any) => Number(o.maxErrorPct ?? 1))
    .filter((v: number) => Number.isFinite(v));
  const errSlaSummary =
    enabledOpsErrorLimits.length === 0
      ? 'из SLA операций'
      : Math.min(...enabledOpsErrorLimits) === Math.max(...enabledOpsErrorLimits)
      ? `≤ ${enabledOpsErrorLimits[0]}% (из SLA)`
      : `${Math.min(...enabledOpsErrorLimits)}–${Math.max(...enabledOpsErrorLimits)}% (из SLA)`;

  const anyExpandedOp = ops.some((o) => !collapsedOps[o._uid] || advScenarioOpen[o._uid]);

  const toggleCollapseAllOps = () => {
    startTransition(() => {
      if (anyExpandedOp) {
        const next: Record<string, boolean> = {};
        ops.forEach((o) => {
          next[o._uid] = true;
        });
        setCollapsedOps(next);
        setAdvScenarioOpen({});
      } else {
        setCollapsedOps({});
      }
    });
  };

  const insertSecretToken = (secName: string) => {
    setSecOpen((p) => ({ ...p, env: true }));
    const token = `\${secret:${secName}}`;
    if (envMode === 'raw') {
      setEnvRawText((prev) => (prev.trim() ? `${prev.trim()}\n${secName}=${token}` : `${secName}=${token}`));
      setDirty(true);
      toast.success(`Добавлена переменная ${secName}`);
      return;
    }
    const focusedIdx = focusedEnvRowIdxRef.current;
    if (focusedIdx !== null && envRows[focusedIdx]) {
      setEnvRows((prev) =>
        prev.map((r, i) =>
          i === focusedIdx ? { k: r.k.trim() ? r.k : secName, v: token } : r
        )
      );
    } else {
      const emptyIdx = envRows.findIndex((r) => !r.k.trim() && !r.v.trim());
      if (emptyIdx >= 0) {
        setEnvRows((prev) =>
          prev.map((r, i) => (i === emptyIdx ? { k: secName, v: token } : r))
        );
      } else {
        setEnvRows((prev) => [...prev, { k: secName, v: token }]);
      }
    }
    setDirty(true);
    toast.success(`Подставлен секрет ${token}`);
  };

  const handleAddEnvVariable = () => {
    const wasOpen = secOpen.env;
    setSecOpen((p) => ({ ...p, env: true }));
    if (envMode === 'raw') {
      const parsed = parseEnvText(envRawText);
      setEnvRows([...parsed, { k: '', v: '' }]);
      setEnvMode('table');
      setDirty(true);
    } else {
      const hasTrailingBlank =
        !wasOpen &&
        envRows.length > 0 &&
        !envRows[envRows.length - 1].k.trim() &&
        !envRows[envRows.length - 1].v.trim();
      if (!hasTrailingBlank) {
        setEnvRows((prev) => [...prev, { k: '', v: '' }]);
        setDirty(true);
      }
    }
    requestAnimationFrame(() => {
      const inputs = envSectionRef.current?.querySelectorAll<HTMLInputElement>('[data-env-key-input="true"]');
      const lastInput = inputs && inputs.length > 0 ? inputs[inputs.length - 1] : null;
      lastInput?.focus();
    });
  };

  const handleImportEnvFile = async (file: File) => {
    setSecOpen((p) => ({ ...p, env: true }));
    try {
      const text = await file.text();
      const imported = parseEnvText(text);
      if (imported.length === 0) {
        toast.warning('В файле не найдено переменных формата KEY=VALUE');
        return;
      }
      const existing = envMode === 'raw' ? parseEnvText(envRawText) : envRows.filter((r) => r.k.trim() !== '');
      const mergedMap = new Map<string, string>();
      existing.forEach((r) => {
        if (r.k.trim()) mergedMap.set(r.k.trim(), r.v);
      });
      imported.forEach((r) => {
        if (r.k.trim()) mergedMap.set(r.k.trim(), r.v);
      });
      const mergedRows = Array.from(mergedMap.entries()).map(([k, v]) => ({ k, v }));
      setEnvRows(mergedRows.length > 0 ? mergedRows : [{ k: '', v: '' }]);
      setEnvRawText(formatEnvRows(mergedRows));
      setDirty(true);
      toast.success(`Загружено переменных из «${file.name}»: ${imported.length}`);
    } catch (err: any) {
      reportSaveError(err?.message || 'Не удалось прочитать файл переменных');
    }
  };

  const handleAddPromCheck = () => {
    setSecOpen((p) => ({ ...p, stop: true }));
    setStop((prev: any) => ({
      ...prev,
      customChecks: [
        ...(prev.customChecks || []),
        {
          name: '',
          promql: '',
          cmp: 'LTE',
          threshold: 80,
          unit: '%',
          agg: 'WORST',
          stepSla: true,
          autoStop: false,
        },
      ],
    }));
    setDirty(true);
    requestAnimationFrame(() => {
      const inputs = promSectionRef.current?.querySelectorAll<HTMLInputElement>('[data-prom-name-input="true"]');
      const lastInput = inputs && inputs.length > 0 ? inputs[inputs.length - 1] : null;
      lastInput?.focus();
    });
  };

  const handleUploadDataArchive = async (file: File) => {
    setSecOpen((p) => ({ ...p, data: true }));
    setUploadingDataZip(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('comment', `Загрузка данных ${file.name}`);
      const upRes = await apiUpload(`/api/v1/scripts/${id}/versions`, fd);
      const freshLoad = await apiFetch(
        `/api/v1/scripts/${id}/load${loadedProfileId ? `?profile=${encodeURIComponent(String(loadedProfileId))}` : ''}`
      );
      const freshFiles: any[] = freshLoad?.form?.dataFiles || [];
      setDataFiles((prev) => {
        const prevMap = new Map(prev.map((df: any) => [df.path, df]));
        return freshFiles.map((nf: any) => {
          const old = prevMap.get(nf.path);
          return old ? { ...nf, mode: old.mode, hasHeader: old.hasHeader, consumed: old.consumed } : nf;
        });
      });
      qc.invalidateQueries({ queryKey: ['script', id] });
      qc.invalidateQueries({ queryKey: ['scripts'] });
      qc.invalidateQueries({ queryKey: ['script-run-init', id] });
      if (!dirtyRef.current) {
        qc.setQueryData(['script-load', id, profileParam], freshLoad);
      }
      toast.success(
        `Загружена версия v${upRes?.version?.number ?? ''} · файлов данных: ${freshFiles.length}`
      );
    } catch (err: any) {
      reportSaveError(err?.message || 'Не удалось загрузить архив тестовых данных');
    } finally {
      setUploadingDataZip(false);
    }
  };

  const allSecondaryOpen = secOpen.env && secOpen.stop && secOpen.data && secOpen.runtime;
  const toggleAllSecondarySections = () => {
    const nextVal = !allSecondaryOpen;
    startTransition(() => {
      setSecOpen({
        env: nextVal,
        stop: nextVal,
        data: nextVal,
        runtime: nextVal,
      });
    });
  };

  const promChecks = stop.customChecks || [];
  const promActiveCount = promChecks.filter((c: any) => c.stepSla !== false || c.autoStop).length;
  const k6StopActiveCount =
    (stop.rateEnabled ? 1 : 0) +
    (stop.droppedEnabled ? 1 : 0) +
    (stop.percentileEnabled ? 1 : 0) +
    (stop.errorsEnabled ? 1 : 0);
  const totalActiveChecks = k6StopActiveCount + promActiveCount;
  const stopEtaSec = Math.max(1, Number(stop.consecutive) || 4) * 15;

  const displayProfileName = (profileName || loadedProfileName || '').trim();
  const displayProfileFolder = (profileFolder || loadedProfileFolder || '').trim();

  const handleSelectProfile = async (targetProfileId: number | null) => {
    setProfilePickerOpen(false);
    const currentId = loadedProfileId ?? null;
    if (currentId !== targetProfileId) {
      const ok = await confirmDiscardIfDirty(canEdit && hasUnsavedChanges, confirm);
      if (!ok) return;
    }
    if (targetProfileId == null) {
      setSearchParams({});
    } else {
      setSearchParams({ profile: String(targetProfileId) });
    }
  };

  const handleDeleteLoadedProfile = async () => {
    if (!loadedProfileId) return;
    setActionsMenuOpen(false);
    const ok = await confirm({
      title: 'Удалить профиль?',
      message: `Профиль «${displayProfileName || loadedProfileName}» будет удалён безвозвратно.`,
    });
    if (!ok) return;
    await apiFetch(`/api/v1/scripts/${id}/load/profile/${loadedProfileId}/delete`, { method: 'POST' });
    setSelectedProfIds((prev) => {
      if (!prev.has(loadedProfileId)) return prev;
      const next = new Set(prev);
      next.delete(loadedProfileId);
      return next;
    });
    setSearchParams({});
    qc.invalidateQueries({ queryKey: ['script-load', id] });
    invalidateScheduleCatalogCaches();
    toast.success('Профиль удалён');
  };

  const handleWriteCurrentToBase = async () => {
    setActionsMenuOpen(false);
    const ok = await confirm({
      title: 'Записать настройки в базовый профиль?',
      message: `Базовая нагрузка скрипта будет перезаписана параметрами из «${displayProfileName || 'текущего профиля'}».`,
      confirmText: 'Перезаписать базовый',
      variant: 'warning',
    });
    if (!ok) return;
    await handleSaveBase();
  };

  const needsInitialBaseSave =
    loadedProfileId == null && !loadState.baseDefined && hasLocalEnabledOp;

  const launchTargetUrl = loadedProfileId
    ? `/scripts/${script.id}/run?profile=${loadedProfileId}`
    : `/scripts/${script.id}/run`;

  const handleLaunchClick = () => {
    if (!canEdit || (!hasUnsavedChanges && !needsInitialBaseSave)) {
      void requestGuardedNavigate(launchTargetUrl, navigate);
      return;
    }
    setLaunchDirtyModalOpen(true);
  };

  const handleConfirmSaveAndLaunch = async () => {
    setLaunchDirtyModalOpen(false);
    if (loadedProfileId) {
      const savedPid = await handleSaveProfile(false);
      if (savedPid) {
        navigate(`/scripts/${script.id}/run?profile=${savedPid}`);
      }
    } else if ((studioMode === 'expert' || !dirty) && isRawConfigDirty && plan?.configJson) {
      const ok = await handleSaveRawConfig();
      if (ok) {
        navigate(`/scripts/${script.id}/run`);
      }
    } else {
      const ok = await handleSaveBase();
      if (ok) {
        navigate(`/scripts/${script.id}/run`);
      }
    }
  };

  const handleDiscardAndLaunch = () => {
    setLaunchDirtyModalOpen(false);
    dirtyRef.current = false;
    isRawConfigDirtyRef.current = false;
    setDirty(false);
    if (loadState?.plan?.configJson != null) {
      setEditedConfig(loadState.plan.configJson);
    }
    navigate(launchTargetUrl);
  };

  const activeInlineJsonError =
    (studioMode === 'expert' || isRawConfigDirty) && expertJsonError ? expertJsonError : null;

  return (
    <div className="space-y-4 pb-10">
      <ScriptHead script={script} rightActions={<React.Fragment />} />

      <datalist id="load-profile-folders-datalist">
        {folderNames.map((fn) => (
          <option key={fn} value={fn} />
        ))}
      </datalist>

      {/* Липкая панель управления профилем (Profile Command Bar — закреплена под topbar h-13 z-40) */}
      <div className="sticky top-14 z-[35] rounded-xl border border-slate-200/95 bg-white/95 dark:border-[#232e44] dark:bg-[#111723]/95 backdrop-blur-md px-3 py-2 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          {/* Левая часть: выбор профиля с группировкой по папкам + индикатор изменений */}
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <div ref={profilePickerRef} className="relative">
              <button
                type="button"
                aria-expanded={profilePickerOpen}
                aria-haspopup="listbox"
                onClick={() => {
                  setActionsMenuOpen(false);
                  setProfilePickerOpen((prev) => {
                    const next = !prev;
                    if (next) {
                      setPickerSearch('');
                      const curKey = loadedProfileId == null ? 'base' : String(loadedProfileId);
                      const sortedIdx =
                        curKey === 'base'
                          ? 0
                          : Math.max(
                              0,
                              1 + sortedProfiles.findIndex((p: any) => String(p.id) === curKey)
                            );
                      setPickerActiveIdx(sortedIdx);
                    }
                    return next;
                  });
                }}
                className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50/80 px-2.5 py-1.5 text-xs font-semibold text-slate-900 hover:bg-slate-100 hover:border-slate-300 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-100 dark:hover:bg-[#1d273b] transition-colors cursor-pointer max-w-full"
              >
                {loadedProfileId == null ? (
                  <Star className="h-3.5 w-3.5 text-amber-500 fill-amber-500 shrink-0" />
                ) : (
                  <Layers className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
                )}
                <span className="truncate max-w-[260px]">
                  {loadedProfileId == null ? (
                    'Базовый профиль'
                  ) : displayProfileFolder ? (
                    <>
                      <span className="font-normal text-slate-500 dark:text-slate-400">
                        {displayProfileFolder} /{' '}
                      </span>
                      {displayProfileName}
                    </>
                  ) : (
                    displayProfileName
                  )}
                </span>
                <Badge variant="neutral">{profiles.length}</Badge>
                <ChevronDown
                  className={cn(
                    'h-3.5 w-3.5 text-slate-400 shrink-0 transition-transform duration-150',
                    profilePickerOpen && 'rotate-180'
                  )}
                />
              </button>

              {profilePickerOpen && (
                <div className="absolute left-0 mt-1.5 w-88 sm:w-96 rounded-xl border border-slate-200 bg-white shadow-xl dark:border-[#2a3650] dark:bg-[#131a28] z-50 overflow-hidden">
                  <div className="p-2 border-b border-slate-100 dark:border-[#1e283c]">
                    <div className="relative">
                      <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <Input
                        ref={pickerSearchInputRef}
                        value={pickerSearch}
                        onChange={(e) => {
                          setPickerSearch(e.target.value);
                          setPickerActiveIdx(0);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'ArrowDown') {
                            e.preventDefault();
                            if (pickerFlatItems.length > 0) {
                              setPickerActiveIdx((prev) => (prev + 1) % pickerFlatItems.length);
                            }
                          } else if (e.key === 'ArrowUp') {
                            e.preventDefault();
                            if (pickerFlatItems.length > 0) {
                              setPickerActiveIdx(
                                (prev) => (prev - 1 + pickerFlatItems.length) % pickerFlatItems.length
                              );
                            }
                          } else if (e.key === 'Enter') {
                            e.preventDefault();
                            const target = pickerFlatItems[safePickerIdx];
                            if (target !== undefined) {
                              void handleSelectProfile(target.id);
                            }
                          } else if (e.key === 'Escape' && openModalStack.length === 0) {
                            e.preventDefault();
                            e.stopPropagation();
                            setProfilePickerOpen(false);
                          }
                        }}
                        placeholder="Быстрый переход (имя + Enter)…"
                        className="h-7.5 pl-8 pr-7 text-xs"
                      />
                      {pickerSearch && (
                        <button
                          type="button"
                          onClick={() => {
                            setPickerSearch('');
                            setPickerActiveIdx(0);
                            pickerSearchInputRef.current?.focus();
                          }}
                          className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  <div
                    ref={pickerListRef}
                    role="listbox"
                    className="max-h-80 overflow-y-auto py-1 divide-y divide-slate-100 dark:divide-[#1e283c]"
                  >
                    {showBaseInPicker && (() => {
                      const flatIdx = pickerFlatIndexMap.get('base') ?? 0;
                      const isHighlighted = flatIdx === safePickerIdx;
                      const isCurBase = loadedProfileId == null;
                      return (
                        <div className="px-1.5 py-1">
                          <button
                            type="button"
                            role="option"
                            aria-selected={isCurBase}
                            data-picker-active={isHighlighted ? 'true' : undefined}
                            onMouseEnter={() => setPickerActiveIdx(flatIdx)}
                            onClick={() => void handleSelectProfile(null)}
                            className={cn(
                              'flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs transition-colors cursor-pointer',
                              isCurBase
                                ? 'bg-indigo-50 text-indigo-900 font-semibold dark:bg-indigo-500/20 dark:text-indigo-100'
                                : isHighlighted
                                  ? 'bg-slate-100 text-slate-900 dark:bg-[#1c263a] dark:text-slate-100'
                                  : 'text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#1a2336]'
                            )}
                          >
                            <span className="inline-flex items-center gap-2 truncate">
                              <Star className="h-3.5 w-3.5 text-amber-500 fill-amber-500 shrink-0" />
                              <span>Базовый профиль скрипта</span>
                            </span>
                            <span className="inline-flex items-center gap-1.5 shrink-0">
                              {isHighlighted && !isCurBase && (
                                <kbd className="rounded border border-slate-200 dark:border-[#2e3c59] px-1 py-0 font-mono text-[10px] text-slate-400">
                                  ↵
                                </kbd>
                              )}
                              {isCurBase && (
                                <Check className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-300 shrink-0" />
                              )}
                            </span>
                          </button>
                        </div>
                      );
                    })()}

                    {pickerGroups.length === 0 && !showBaseInPicker ? (
                      <div className="px-3 py-5 text-center text-xs text-slate-400 dark:text-slate-500">
                        {profiles.length === 0 ? 'Сохранённых профилей пока нет' : 'Профили не найдены'}
                      </div>
                    ) : pickerGroups.length === 0 && profiles.length === 0 ? (
                      <div className="px-3 py-4 text-center text-xs text-slate-400 dark:text-slate-500">
                        Сохранённых профилей пока нет
                      </div>
                    ) : (
                      pickerGroups.length > 0 && (
                        <div className="px-1.5 py-1 space-y-1.5">
                          {pickerGroups.map((grp) => (
                            <div key={grp.folder || '__root__'} className="space-y-0.5">
                              {(grp.folder || folderNames.length > 0) && (
                                <div className="flex items-center gap-1 px-2 pt-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                                  <Folder className="h-3 w-3 text-amber-500/80 shrink-0" />
                                  <span className="truncate">{grp.folder || 'Без папки'}</span>
                                </div>
                              )}
                              {grp.items.map((p: any) => {
                                const isCur = loadedProfileId === p.id;
                                const flatIdx = pickerFlatIndexMap.get(String(p.id)) ?? -1;
                                const isHighlighted = flatIdx === safePickerIdx;
                                const meta = profileSummaryById.get(p.id) ?? EMPTY_PROFILE_SUMMARY;
                                return (
                                  <button
                                    key={p.id}
                                    type="button"
                                    role="option"
                                    aria-selected={isCur}
                                    data-picker-active={isHighlighted ? 'true' : undefined}
                                    onMouseEnter={() => {
                                      if (flatIdx >= 0) {
                                        setPickerActiveIdx((prev) => (prev === flatIdx ? prev : flatIdx));
                                      }
                                    }}
                                    onClick={() => void handleSelectProfile(p.id)}
                                    className={cn(
                                      'flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs transition-colors cursor-pointer',
                                      isCur
                                        ? 'bg-indigo-50 text-indigo-900 font-semibold dark:bg-indigo-500/20 dark:text-indigo-100'
                                        : isHighlighted
                                          ? 'bg-slate-100 text-slate-900 dark:bg-[#1c263a] dark:text-slate-100'
                                          : 'text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#1a2336]'
                                    )}
                                  >
                                    <span className="truncate text-left">{p.name}</span>
                                    <span className="inline-flex items-center gap-1.5 text-[11px] font-mono tabular-nums text-slate-400 dark:text-slate-400 shrink-0">
                                      {meta.peakRate > 0
                                        ? `${meta.peakRate} оп/с`
                                        : meta.peakVu > 0
                                          ? `${meta.peakVu} VU`
                                          : `${meta.opsCnt} оп.`}
                                      {meta.maxDurSec > 0 && <span>· {fmtDurationSec(meta.maxDurSec)}</span>}
                                      {isHighlighted && !isCur && (
                                        <kbd className="rounded border border-slate-200 dark:border-[#2e3c59] px-1 py-0 font-mono text-[10px] text-slate-400">
                                          ↵
                                        </kbd>
                                      )}
                                      {isCur && (
                                        <Check className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-300" />
                                      )}
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          ))}
                        </div>
                      )
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-2 border-t border-slate-100 dark:border-[#1e283c] bg-slate-50/70 dark:bg-[#0f1522] px-2.5 py-2">
                    <button
                      type="button"
                      onClick={() => {
                        setProfilePickerOpen(false);
                        setProfilesModalOpen(true);
                      }}
                      className="text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                    >
                      Все профили и папки ({profiles.length})…
                    </button>
                    {canEdit && (
                      <Button variant="outline" size="xs" onClick={openCreateProfileModal}>
                        <Plus className="h-3 w-3" />
                        Создать
                      </Button>
                    )}
                  </div>
                </div>
              )}
            </div>

            {canEdit && hasUnsavedChanges && (
              <Badge variant="warning" dot title="Есть несохранённые правки (Ctrl+S)">
                Не сохранено
              </Badge>
            )}
          </div>

          {/* Центр: переключатель режимов Конструктор / Эксперт (k6 JSON) */}
          <SegmentedControl<'constructor' | 'expert'>
            size="sm"
            value={studioMode}
            onChange={setStudioMode}
            options={[
              { value: 'constructor', label: 'Конструктор' },
              {
                value: 'expert',
                label: 'Эксперт (k6 JSON)',
                count: plan?.overridePaths?.length ? plan.overridePaths.length : undefined,
              },
            ]}
          />

          {/* Правая часть: + Профиль, компактное меню Действия ▾, Сохранить, Запустить → */}
          <div className="flex flex-wrap items-center gap-1.5">
            {canEdit && (
              <Button
                variant="outline"
                size="sm"
                onClick={openCreateProfileModal}
                title="Сохранить текущие параметры как новый профиль"
              >
                <Plus className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                Профиль
              </Button>
            )}

            <div ref={actionsMenuRef} className="relative">
              <Button
                variant="outline"
                size="sm"
                aria-expanded={actionsMenuOpen}
                aria-haspopup="menu"
                onClick={() => {
                  setProfilePickerOpen(false);
                  setActionsMenuOpen((v) => !v);
                }}
              >
                Действия
                <ChevronDown
                  className={cn(
                    'h-3.5 w-3.5 opacity-70 transition-transform duration-150',
                    actionsMenuOpen && 'rotate-180'
                  )}
                />
              </Button>

              {actionsMenuOpen && (
                <div
                  role="menu"
                  className="absolute right-0 mt-1.5 w-64 rounded-xl border border-slate-200 bg-white py-1 shadow-xl dark:border-[#2a3650] dark:bg-[#131a28] z-50 text-xs"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setActionsMenuOpen(false);
                      setProfilesModalOpen(true);
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#1c263a] cursor-pointer"
                  >
                    <Layers className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                    <span className="tabular-nums">Все профили и папки ({profiles.length})…</span>
                  </button>

                  {canEdit && loadedProfileId != null && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setActionsMenuOpen(false);
                          setRenameModal({
                            id: loadedProfileId,
                            name: displayProfileName || loadedProfileName || '',
                            folder: displayProfileFolder,
                          });
                        }}
                        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#1c263a] cursor-pointer"
                      >
                        <Pencil className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                        <span>Переименовать / папка…</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setActionsMenuOpen(false);
                          void handleSaveProfile(true);
                        }}
                        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#1c263a] cursor-pointer"
                      >
                        <Copy className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                        <span>Дублировать профиль</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => void handleWriteCurrentToBase()}
                        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#1c263a] cursor-pointer"
                      >
                        <Star className="h-3.5 w-3.5 text-amber-500 shrink-0" />
                        <span>Записать в базовый профиль…</span>
                      </button>
                    </>
                  )}

                  {canEdit && loadedProfileId == null && profiles.length > 0 && (
                    <button
                      type="button"
                      onClick={() => openPushFor()}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#1c263a] cursor-pointer"
                    >
                      <Send className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
                      <span className="tabular-nums">Раздать базовый ({profiles.length})…</span>
                    </button>
                  )}

                  {canEdit && (
                    <button
                      type="button"
                      onClick={() => {
                        setActionsMenuOpen(false);
                        const sid = Number(id);
                        setBatchInitialItems(
                          loadedProfileId
                            ? [{ scriptId: sid, profileId: Number(loadedProfileId), repeatCount: 1 }]
                            : []
                        );
                        setBatchSchedOpen(true);
                      }}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#1c263a] cursor-pointer"
                    >
                      <CalendarPlus className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                      <span>Пакетно в расписание…</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => {
                      setActionsMenuOpen(false);
                      setImportModalOpen(true);
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#1c263a] cursor-pointer"
                  >
                    {canEdit ? (
                      <ArrowDownUp className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                    ) : (
                      <Download className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                    )}
                    <span>{canEdit ? 'Импорт / экспорт JSON…' : 'Экспорт профилей JSON…'}</span>
                  </button>

                  {canEdit && loadedProfileId != null && (
                    <>
                      <div className="my-1 border-t border-slate-100 dark:border-[#1e283c]" />
                      <button
                        type="button"
                        onClick={() => void handleDeleteLoadedProfile()}
                        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-500/15 cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5 shrink-0" />
                        <span>Удалить профиль…</span>
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>

            {canEdit && (
              <>
                <Button
                  variant={hasUnsavedChanges ? 'primary' : 'outline'}
                  size="sm"
                  loading={saving}
                  onClick={() => saveActionRef.current()}
                  title="Сохранить изменения (Ctrl+S)"
                >
                  <Save className="h-3.5 w-3.5" />
                  Сохранить
                </Button>
                <Button
                  variant="success"
                  size="sm"
                  loading={saving}
                  onClick={handleLaunchClick}
                  title={
                    hasUnsavedChanges
                      ? 'Есть несохранённые правки — будет предложено сохранить профиль перед запуском'
                      : 'Перейти к запуску профиля'
                  }
                >
                  <Play className="h-3.5 w-3.5 fill-current" />
                  Запустить
                  <ArrowRight className="h-3.5 w-3.5" />
                </Button>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Заметный блок ошибок сохранения, синтаксиса JSON и предупреждений плана сразу под липкой панелью */}
      <div ref={errorBannerRef} className="space-y-2 empty:hidden">
        {saveError && (
          <div
            role="alert"
            className="flex items-start justify-between gap-3 rounded-xl border border-rose-300 bg-rose-50/95 dark:border-rose-500/45 dark:bg-rose-500/12 px-4 py-2.5 text-xs text-rose-900 dark:text-rose-100 shadow-2xs"
          >
            <div className="flex items-start gap-2 min-w-0">
              <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
              <div className="space-y-0.5 min-w-0">
                <div className="font-semibold">Не удалось сохранить конфигурацию</div>
                <div className="text-rose-800 dark:text-rose-200 break-words">{saveError}</div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setSaveError(null)}
              aria-label="Скрыть уведомление об ошибке"
              className="rounded-md p-1 text-rose-500 hover:bg-rose-100 dark:hover:bg-rose-500/20 cursor-pointer shrink-0"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {activeInlineJsonError && activeInlineJsonError !== saveError && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-rose-300 bg-rose-50/95 dark:border-rose-500/45 dark:bg-rose-500/12 px-4 py-2.5 text-xs text-rose-900 dark:text-rose-100 shadow-2xs"
          >
            <div className="flex items-start gap-2 min-w-0">
              <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <div className="font-semibold">Ошибка в JSON-конфиге k6 (режим «Эксперт»)</div>
                <div className="font-mono text-[11.5px] text-rose-800 dark:text-rose-200 break-words">
                  {activeInlineJsonError}
                </div>
              </div>
            </div>
            {studioMode !== 'expert' && (
              <Button variant="outline" size="xs" onClick={() => setStudioMode('expert')}>
                Открыть JSON
              </Button>
            )}
          </div>
        )}

        {visiblePlanErrors.length > 0 && (
          <div
            role="alert"
            className="rounded-xl border border-rose-200 bg-rose-50 dark:border-rose-500/35 dark:bg-rose-500/10 px-4 py-2.5 text-xs text-rose-800 dark:text-rose-200 space-y-1"
          >
            {visiblePlanErrors.map((e: string, i: number) => (
              <div key={i}>• {e}</div>
            ))}
          </div>
        )}

        {plan?.warnings?.length > 0 && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 dark:border-amber-500/35 dark:bg-amber-500/10 px-4 py-2.5 text-xs text-amber-900 dark:text-amber-200 space-y-1">
            {plan.warnings.map((w: string, i: number) => (
              <div key={i} className="flex items-start gap-1.5">
                <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <span>{w}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {studioMode === 'expert' ? (
        /* Режим Эксперт (сырой конфиг k6 JSON и расчёт ресурсов — изолированный z-0 стек под выпадающими меню) */
        <Card id="sec-json" className="relative z-0 isolate">
          <CardHeader>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Расчётный конфиг k6 (JSON)
              </span>
              {plan?.overridePaths?.length > 0 && (
                <Badge variant="warning" dot>
                  Ручных переопределений: {plan.overridePaths.length}
                </Badge>
              )}
              {isRawConfigDirty && (
                <Badge variant="warning" dot>
                  JSON изменён
                </Badge>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {canEdit && (
                <Button
                  variant="outline"
                  size="xs"
                  loading={reqLoading}
                  onClick={() => void handleEvaluateRequirements()}
                >
                  Оценить ресурсы (k6 inspect)
                </Button>
              )}
              {editedConfig && (
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => {
                    void copyToClipboard(editedConfig).then((ok) => {
                      if (ok) toast.success('JSON конфиг скопирован');
                      else toast.error('Не удалось скопировать JSON конфиг');
                    });
                  }}
                >
                  <Copy className="h-3.5 w-3.5" />
                  Копировать
                </Button>
              )}
              {plan?.configJson && (
                <a
                  download
                  href={`/scripts/${script.id}/config.json${loadedProfileId ? `?profile=${loadedProfileId}` : ''}`}
                >
                  <Button type="button" variant="outline" size="xs">
                    <Download className="h-3.5 w-3.5" />
                    config.json
                  </Button>
                </a>
              )}
              {canEdit && !loadedProfileId && plan?.overridePaths?.length > 0 && (
                <Button
                  variant="outline"
                  size="xs"
                  onClick={async () => {
                    try {
                      const res = await apiFetch(`/api/v1/scripts/${id}/load/k6-config/reset`, { method: 'POST' });
                      toast.success(res.message);
                      isRawConfigDirtyRef.current = false;
                      setEditedConfig(res.plan?.configJson || '');
                      qc.setQueryData(['script-load', id, profileParam], res);
                    } catch (err: any) {
                      toast.error(err.message);
                    }
                  }}
                >
                  Сбросить к расчётному
                </Button>
              )}
              {canEdit && plan?.configJson && !loadedProfileId && (
                <Button
                  size="xs"
                  loading={saving}
                  disabled={!!expertJsonError}
                  title={expertJsonError || 'Сохранить переопределения JSON конфига k6'}
                  onClick={() => void handleSaveRawConfig()}
                >
                  <Save className="h-3.5 w-3.5" />
                  Сохранить JSON
                </Button>
              )}
            </div>
          </CardHeader>

          <CardBody className="space-y-3">
            {dirty && (
              <div className="rounded-lg border border-indigo-200 bg-indigo-50/70 dark:border-indigo-500/35 dark:bg-indigo-500/10 px-3 py-2 text-xs text-indigo-900 dark:text-indigo-200 flex items-center justify-between gap-2">
                <span>
                  В конструкторе есть несохранённые правки — сохраните нагрузку, чтобы пересобрать JSON конфиг k6.
                </span>
                <Button
                  size="xs"
                  loading={saving}
                  onClick={() => {
                    if (loadedProfileId) void handleSaveProfile(false);
                    else void handleSaveBase();
                  }}
                >
                  Сохранить и пересобрать
                </Button>
              </div>
            )}

            {loadedProfileId != null && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 dark:border-amber-500/35 dark:bg-amber-950/30 px-3 py-2 text-xs text-amber-900 dark:text-amber-200 flex items-center gap-2">
                <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                <span>
                  Прямое переопределение JSON доступно для <b>базового профиля</b>; для профиля «{displayProfileName}» конфиг открыт в режиме просмотра.
                </span>
              </div>
            )}

            {reqInfo && (
              <div className="rounded-lg border border-slate-200 dark:border-[#232e44] bg-slate-50 dark:bg-[#0d1320] px-3 py-2 text-xs text-slate-700 dark:text-slate-200 flex flex-wrap gap-6 tabular-nums">
                <span>
                  Максимум VU: <b>{reqInfo.maxVus}</b>
                </span>
                <span>
                  Расчётная длительность: <b>{reqInfo.totalDuration}</b>
                </span>
              </div>
            )}

            {!plan?.configJson && !editedConfig ? (
              <div className="rounded-xl border border-dashed border-slate-300 dark:border-[#2d3a54] bg-slate-50/70 dark:bg-[#0d1320] px-4 py-10 text-center text-xs text-slate-500 dark:text-slate-400">
                Сохраните профиль нагрузки, чтобы сгенерировать JSON конфиг k6
              </div>
            ) : (
              <MonacoEditor
                value={editedConfig}
                onChange={setEditedConfig}
                language="json"
                readOnly={!!loadedProfileId || !canEdit || !plan?.configJson}
                height="500px"
                onSaveShortcut={() => {
                  if (!loadedProfileId && canEdit && plan?.configJson) {
                    void handleSaveRawConfig();
                  }
                }}
              />
            )}
          </CardBody>
        </Card>
      ) : (
        /* Режим Конструктор: Первичная рабочая зона + Прогрессивное раскрытие (изолированный z-0 стек) */
        <div className="relative z-0 isolate space-y-4">
          {/* Компактная сводная телеметрия профиля */}
          <div id="sec-chart" className="grid grid-cols-2 lg:grid-cols-4 gap-3 scroll-mt-28">
            <KpiTile
              label="Длительность"
              value={fmtDurationSec(kpiAndChart.maxDurSec)}
              tone={warmupOn ? 'warning' : 'neutral'}
              meta={warmupOn ? `вкл. прогрев ${warmupDur}` : 'без прогрева'}
            />
            <KpiTile
              label="Ступеней"
              value={kpiAndChart.stepSpans.length > 0 ? kpiAndChart.stepSpans.length : 1}
              tone={kpiAndChart.stepSpans.length >= 2 ? 'accent' : 'neutral'}
              meta={`активно ${kpiAndChart.activeCount} из ${ops.length} оп.`}
            />
            <KpiTile
              label="Пик оп/с"
              value={kpiAndChart.peakRate > 0 ? `${kpiAndChart.peakRate}` : '—'}
              tone={kpiAndChart.peakRate > 0 ? 'accent' : 'neutral'}
              meta={
                generatorCount > 1 && kpiAndChart.peakRate > 0
                  ? `≈ ${Math.round((kpiAndChart.peakRate / generatorCount) * 10) / 10} оп/с × ${generatorCount} ген.`
                  : 'суммарно на кластер'
              }
            />
            <KpiTile
              label="Оценка VU"
              value={kpiAndChart.totalMaxVus || '—'}
              tone="neutral"
              meta={
                kpiAndChart.totalPreVus > 0
                  ? `preAlloc: ${kpiAndChart.totalPreVus} · ген.: ${generatorCount}`
                  : `генераторов: ${generatorCount}`
              }
            />
          </div>

          {/* Интерактивный график профиля нагрузки */}
          <Card>
            <CardHeader className="flex-wrap">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  График профиля нагрузки
                </span>
                {kpiAndChart.stepSpans.length >= 2 && (
                  <Badge variant="info">Ступеней: {kpiAndChart.stepSpans.length}</Badge>
                )}
                {kpiAndChart.warmupMin > 0 && (
                  <Badge variant="warning">Прогрев {warmupDur}</Badge>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {/* Быстрое управление прогревом и генераторами прямо над графиком */}
                <div className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200/90 dark:border-[#232e44] bg-slate-50/70 dark:bg-[#0d1320] px-2 py-1 text-xs">
                  <Switch
                    checked={warmupOn}
                    disabled={!canEdit}
                    onChange={toggleGlobalWarmup}
                    label={
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-slate-700 dark:text-slate-300">
                        <Flame className="h-3.5 w-3.5 text-amber-500" />
                        Прогрев
                      </span>
                    }
                  />
                  {warmupOn && (
                    <Input
                      value={warmupDur}
                      disabled={!canEdit}
                      onChange={(e) => changeGlobalWarmupDur(e.target.value)}
                      placeholder="2m"
                      className="h-6.5 w-16 px-1.5 text-xs font-mono tabular-nums"
                    />
                  )}
                </div>

                <div className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200/90 dark:border-[#232e44] bg-slate-50/70 dark:bg-[#0d1320] px-2 py-0.5 text-xs">
                  <span className="text-slate-500 dark:text-slate-400">Ген.:</span>
                  <FormulaInput
                    value={generatorCount}
                    integer
                    min={1}
                    disabled={!canEdit}
                    onChange={(v) => {
                      if (!canEdit) return;
                      setGeneratorCount(Math.max(1, Math.min(200, v)));
                      setDirty(true);
                    }}
                    className="w-15"
                    inputClassName="h-6.5 py-0.5 text-center"
                  />
                </div>

                {kpiAndChart.hasBothUnits && (
                  <SegmentedControl<'rate' | 'vu'>
                    size="xs"
                    value={kpiAndChart.effectiveMode}
                    onChange={setChartUnitMode}
                    options={[
                      { value: 'rate', label: 'оп/с' },
                      { value: 'vu', label: 'VU' },
                    ]}
                  />
                )}

                <SegmentedControl<'stack' | 'lines'>
                  size="xs"
                  value={chartStacked ? 'stack' : 'lines'}
                  onChange={(m) => setChartStacked(m === 'stack')}
                  options={[
                    { value: 'stack', label: 'Стек' },
                    { value: 'lines', label: 'Линии' },
                  ]}
                />
              </div>
            </CardHeader>

            <CardBody className="pt-3">
              <div className="h-56 w-full">
                {kpiAndChart.datasets.length === 0 ? (
                  <div className="h-full flex items-center justify-center text-xs text-slate-400 dark:text-slate-500">
                    Включите хотя бы одну операцию, чтобы построить профиль нагрузки
                  </div>
                ) : (
                  <Line
                    key={`ld-chart-${isDark}`}
                    data={loadChartData}
                    plugins={chartZonesPlugins}
                    options={loadChartOptions}
                  />
                )}
              </div>
            </CardBody>
          </Card>

          {/* Первичная таблица: Операции, ступени и пороги SLA */}
          <Card id="sec-ops" className="scroll-mt-28 overflow-hidden">
            <CardHeader className="flex-wrap">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Операции и пороги SLA
                </span>
                <Badge variant="info">
                  {kpiAndChart.activeCount} / {ops.length}
                </Badge>
                {opSearchNorm && (
                  <span className="text-xs text-slate-400 dark:text-slate-500 tabular-nums">
                    найдено: {visibleOpIndices.length}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {canEdit && ops.length > 1 && (
                  <div className="inline-flex items-center rounded-lg border border-slate-200 dark:border-[#2d3a54] bg-white dark:bg-[#151d2c] overflow-hidden">
                    <button
                      type="button"
                      disabled={allMatchedOpsEnabled}
                      onClick={() => handleBulkToggleOps(true)}
                      title={
                        opSearchNorm
                          ? `Включить отфильтрованные операции (${searchMatchedOpIndices.length})`
                          : `Включить все операции (${ops.length})`
                      }
                      className="px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 hover:text-indigo-600 disabled:opacity-40 disabled:pointer-events-none dark:text-slate-200 dark:hover:bg-[#1d273b] dark:hover:text-indigo-300 cursor-pointer"
                    >
                      Вкл. все
                    </button>
                    <span className="h-4 w-px bg-slate-200 dark:bg-[#2d3a54]" aria-hidden="true" />
                    <button
                      type="button"
                      disabled={allMatchedOpsDisabled}
                      onClick={() => handleBulkToggleOps(false)}
                      title={
                        opSearchNorm
                          ? `Выключить отфильтрованные операции (${searchMatchedOpIndices.length})`
                          : `Выключить все операции (${ops.length})`
                      }
                      className="px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 hover:text-rose-600 disabled:opacity-40 disabled:pointer-events-none dark:text-slate-200 dark:hover:bg-[#1d273b] dark:hover:text-rose-300 cursor-pointer"
                    >
                      Выкл. все
                    </button>
                  </div>
                )}

                {canEdit && ops.length > 1 && (
                  <Button
                    variant={bulkSlaOpen ? 'primary' : 'outline'}
                    size="xs"
                    onClick={() => setBulkSlaOpen((v) => !v)}
                    title="Массово задать пороги отклика и ошибок SLA"
                  >
                    Массовый SLA
                  </Button>
                )}

                {canEdit && loadedProfileId == null && profiles.length > 0 && (
                  <Button variant="outline" size="xs" onClick={() => openPushFor('sla')}>
                    <Send className="h-3 w-3 text-indigo-600 dark:text-indigo-400" />
                    SLA в профили
                  </Button>
                )}

                <SegmentedControl<'all' | 'enabled'>
                  size="xs"
                  value={onlyEnabled ? 'enabled' : 'all'}
                  onChange={(v) => setOnlyEnabled(v === 'enabled')}
                  options={[
                    { value: 'all', label: 'Все', count: ops.length },
                    { value: 'enabled', label: 'Активные', count: kpiAndChart.activeCount },
                  ]}
                />

                <Button variant="outline" size="xs" onClick={toggleCollapseAllOps}>
                  {anyExpandedOp ? (
                    <>
                      <Minimize2 className="h-3.5 w-3.5" />
                      Свернуть ступени
                    </>
                  ) : (
                    <>
                      <Maximize2 className="h-3.5 w-3.5" />
                      Развернуть ступени
                    </>
                  )}
                </Button>

                <div className="relative">
                  <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <Input
                    value={opSearch}
                    onChange={(e) => setOpSearch(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape' && opSearch) {
                        e.preventDefault();
                        e.stopPropagation();
                        setOpSearch('');
                      }
                    }}
                    placeholder="Фильтр операций…"
                    className="h-7.5 w-44 pl-8 pr-7 text-xs"
                  />
                  {opSearch && (
                    <button
                      type="button"
                      onClick={() => setOpSearch('')}
                      title="Очистить фильтр (Esc)"
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>
            </CardHeader>

            {canEdit && bulkSlaOpen && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-indigo-100 bg-indigo-50/55 dark:border-indigo-500/25 dark:bg-indigo-500/10 px-4 py-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-indigo-950 dark:text-indigo-200">
                    Единый SLA:
                  </span>
                  <Select
                    value={String(bulkSlaPercentile)}
                    onChange={(e) => setBulkSlaPercentile(Number(e.target.value))}
                    className="h-7.5 w-16 px-1.5 py-1 text-xs font-mono tabular-nums"
                  >
                    <option value="90">p90</option>
                    <option value="95">p95</option>
                    <option value="99">p99</option>
                  </Select>
                  <FormulaInput
                    value={bulkSlaThresholdMs}
                    min={1}
                    onChange={setBulkSlaThresholdMs}
                    suffix="мс"
                    className="w-24"
                  />
                  <span className="text-slate-400">·</span>
                  <span className="text-slate-600 dark:text-slate-300">ошибки ≤</span>
                  <FormulaInput
                    value={bulkSlaErrorPct}
                    min={0}
                    onChange={setBulkSlaErrorPct}
                    suffix="%"
                    className="w-20"
                  />
                  <Select
                    value={bulkSlaSource}
                    onChange={(e) => setBulkSlaSource(e.target.value)}
                    className="h-7.5 w-24 px-1.5 py-1 text-xs"
                  >
                    <option value="HTTP">HTTP</option>
                    <option value="CHECKS">check()</option>
                  </Select>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    size="xs"
                    className="tabular-nums"
                    onClick={() => handleApplyBulkSla(true)}
                  >
                    К активным ({searchMatchedOpIndices.filter((i) => !!ops[i]?.enabled).length})
                  </Button>
                  <Button
                    variant="outline"
                    size="xs"
                    className="tabular-nums"
                    onClick={() => handleApplyBulkSla(false)}
                  >
                    Ко всем ({searchMatchedOpIndices.length})
                  </Button>
                  <button
                    type="button"
                    onClick={() => setBulkSlaOpen(false)}
                    className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            )}

            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50/90 dark:bg-[#0d1320] text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400 border-b border-slate-200/80 dark:border-[#1e283c]">
                  <tr>
                    <th className="sticky left-0 z-10 bg-slate-50 dark:bg-[#151d2c] border-r border-slate-200/80 dark:border-[#1e283c] px-3 py-2 text-left font-semibold">
                      Сценарий / функция
                    </th>
                    <th className="px-2 py-2 text-left font-semibold">Режим k6</th>
                    <th className="px-2 py-2 text-left font-semibold">Нагрузка</th>
                    <th className="px-2 py-2 text-left font-semibold">Длит.</th>
                    <th className="px-2 py-2 text-left font-semibold">Отклик SLA</th>
                    <th className="px-2 py-2 text-left font-semibold">Ошибки SLA</th>
                    <th className="px-3 py-2 text-right font-semibold">Действия</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                  {visibleOpIndices.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-4 py-7 text-center text-xs text-slate-400 dark:text-slate-500">
                        <div className="space-y-1.5">
                          <div>
                            {opSearchNorm
                              ? `Операции по запросу «${opSearch.trim()}» не найдены`
                              : onlyEnabled
                                ? 'Нет включённых операций в текущем профиле'
                                : 'В скрипте пока нет экспортированных операций'}
                          </div>
                          {(opSearchNorm || onlyEnabled) && (
                            <div className="flex items-center justify-center gap-3">
                              {opSearchNorm && (
                                <button
                                  type="button"
                                  onClick={() => setOpSearch('')}
                                  className="font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                                >
                                  Сбросить поиск
                                </button>
                              )}
                              {onlyEnabled && (
                                <button
                                  type="button"
                                  onClick={() => setOnlyEnabled(false)}
                                  className="font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                                >
                                  Показать все операции ({ops.length})
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      </td>
                    </tr>
                  ) : (
                    visibleOpIndices.map((idx) => {
                      const op = ops[idx];
                      const opIdentity = `${profileParam || 'base'}:${op.exec || op.execFn || idx}:${op._uid || idx}`;
                      const isCollapsed = !!collapsedOps[op._uid];
                      const ex = op.executor || 'ramping-arrival-rate';
                      const effectiveRowWarmupDur =
                        (!isCollapsed && isRampingExecutor(ex)) || op.scenario?.warmup
                          ? deferredWarmupDur
                          : '2m';
                      return (
                        <LoadOperationRow
                          key={opIdentity}
                          stageKey={opIdentity}
                          canEdit={canEdit}
                          op={op}
                          idx={idx}
                          collapsed={isCollapsed}
                          advOpen={!!advScenarioOpen[op._uid]}
                          warmupDur={effectiveRowWarmupDur}
                          generatorCount={ex === 'externally-controlled' ? generatorCount : 1}
                          hasCopiedScenario={!!copiedScenario}
                          canRemove={canEdit && (execFnCounts[String(op.execFn || '')] || 0) > 1}
                          onToggleCollapse={toggleCollapseOp}
                          onToggleAdv={toggleAdvScenarioOp}
                          onUpdateOp={updateOp}
                          onUpdateScenario={updateScenario}
                          onUpdateScenarioKvRows={updateScenarioKvRows}
                          onSwitchExecutor={switchExecutor}
                          onCopyScenario={copyOpScenario}
                          onPasteScenario={pasteOpScenario}
                          onDuplicateOp={duplicateOp}
                          onRemoveOp={removeOp}
                        />
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </Card>

          {/* Вторичные секции конфигурации (прогрессивное раскрытие) */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2 px-1">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                Дополнительная конфигурация профиля
              </span>
              <button
                type="button"
                onClick={toggleAllSecondarySections}
                className="text-xs font-medium text-indigo-600 hover:text-indigo-700 dark:text-indigo-400 dark:hover:text-indigo-300 hover:underline cursor-pointer"
              >
                {allSecondaryOpen ? 'Свернуть все' : 'Развернуть все'}
              </button>
            </div>

            {/* 1. Переменные окружения (ENV) */}
            <Card id="sec-env" className="scroll-mt-28">
              <div
                onClick={() => setSecOpen((p) => ({ ...p, env: !p.env }))}
                className={cn(
                  'flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 cursor-pointer select-none hover:bg-slate-50/70 dark:hover:bg-[#151d2c]/60 transition-colors rounded-xl',
                  secOpen.env && 'rounded-b-none border-b border-slate-100 dark:border-[#1e283c]'
                )}
              >
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  {secOpen.env ? (
                    <ChevronDown className="h-4 w-4 text-slate-400 shrink-0" />
                  ) : (
                    <ChevronRight className="h-4 w-4 text-slate-400 shrink-0" />
                  )}
                  <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Переменные окружения (ENV)
                  </span>
                  <Badge variant={envCount > 0 ? 'info' : 'neutral'}>{envCount}</Badge>
                  {!secOpen.env && envPreviewKeys && (
                    <span className="text-xs font-mono text-slate-400 dark:text-slate-500 truncate max-w-md">
                      {envPreviewKeys}
                      {envCount > 4 ? '…' : ''}
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                  {secOpen.env && (
                    <SegmentedControl<'table' | 'raw'>
                      size="xs"
                      value={envMode}
                      onChange={(nextMode) => {
                        if (nextMode === 'table' && envMode === 'raw') {
                          const parsed = parseEnvText(envRawText);
                          setEnvRows(parsed.length > 0 ? parsed : [{ k: '', v: '' }]);
                        } else if (nextMode === 'raw' && envMode === 'table') {
                          setEnvRawText(formatEnvRows(envRows));
                        }
                        setEnvMode(nextMode);
                      }}
                      options={[
                        { value: 'table', label: 'Таблица' },
                        { value: 'raw', label: '.env текст' },
                      ]}
                    />
                  )}
                  {canEdit && loadedProfileId == null && profiles.length > 0 && (
                    <Button variant="outline" size="xs" onClick={() => openPushFor('env')}>
                      <Send className="h-3 w-3 text-indigo-600 dark:text-indigo-400" />
                      В профили
                    </Button>
                  )}
                  {canEdit && (
                    <Link
                      to="/secrets"
                      className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-500/15"
                    >
                      <KeyRound className="h-3.5 w-3.5" />
                      Секреты
                      <ExternalLink className="h-3 w-3" />
                    </Link>
                  )}
                  {canEdit && (
                    <label
                      title="Импортировать переменные из локального .env файла (секция раскроется автоматически)"
                      className="inline-flex h-7 items-center justify-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 hover:border-slate-300 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-200 dark:hover:bg-[#1d273b] transition-colors cursor-pointer whitespace-nowrap"
                    >
                      <Upload className="h-3 w-3 text-slate-500 dark:text-slate-400" />
                      <span>.env файл</span>
                      <input
                        type="file"
                        accept=".env,.txt,text/plain"
                        className="hidden"
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          e.target.value = '';
                          if (f) void handleImportEnvFile(f);
                        }}
                      />
                    </label>
                  )}
                  {canEdit && (
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={handleAddEnvVariable}
                    >
                      <Plus className="h-3.5 w-3.5" />
                      Добавить переменную
                    </Button>
                  )}
                </div>
              </div>

              {secOpen.env && (
                <CardBody className="space-y-2.5">
                  {canEdit && secretNames.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="text-slate-500 dark:text-slate-400">Подставить секрет:</span>
                      {secretNames.map((sn: string) => (
                        <button
                          key={sn}
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => insertSecretToken(sn)}
                          className="rounded-md border border-slate-200 dark:border-[#2d3a54] bg-slate-50 dark:bg-[#0d1320] px-2 py-0.5 font-mono text-[11px] text-slate-700 dark:text-slate-200 hover:border-indigo-300 hover:text-indigo-600 dark:hover:border-indigo-400 dark:hover:text-indigo-300 cursor-pointer"
                        >
                          {`\${secret:${sn}}`}
                        </button>
                      ))}
                    </div>
                  )}

                  {envMode === 'table' ? (
                    <div ref={envSectionRef} className="space-y-1.5">
                      {envRows.map((row, rIdx) => (
                        <EnvRow
                          key={rIdx}
                          row={row}
                          rIdx={rIdx}
                          canEdit={canEdit}
                          onFocusRow={handleFocusEnvRow}
                          onChangeRow={handleChangeEnvRow}
                          onRemoveRow={handleRemoveEnvRow}
                        />
                      ))}
                    </div>
                  ) : (
                    <Textarea
                      rows={6}
                      disabled={!canEdit}
                      value={envRawText}
                      onChange={(e) => {
                        setEnvRawText(e.target.value);
                        setDirty(true);
                      }}
                      placeholder={'BASE_URL=https://stand.example\nAPI_TOKEN=${secret:API_TOKEN}'}
                      className="font-mono text-xs"
                    />
                  )}
                </CardBody>
              )}
            </Card>

            {/* 2. Проверки Prometheus (SLA и Автостоп) */}
            <Card id="sec-stop" className="scroll-mt-28">
              <div
                onClick={() => setSecOpen((p) => ({ ...p, stop: !p.stop }))}
                className={cn(
                  'flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 cursor-pointer select-none hover:bg-slate-50/70 dark:hover:bg-[#151d2c]/60 transition-colors rounded-xl',
                  secOpen.stop && 'rounded-b-none border-b border-slate-100 dark:border-[#1e283c]'
                )}
              >
                <div className="flex flex-wrap items-center gap-2">
                  {secOpen.stop ? (
                    <ChevronDown className="h-4 w-4 text-slate-400 shrink-0" />
                  ) : (
                    <ChevronRight className="h-4 w-4 text-slate-400 shrink-0" />
                  )}
                  <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Проверки Prometheus и автостоп
                  </span>
                  <Badge variant={totalActiveChecks > 0 ? 'success' : 'neutral'} dot={totalActiveChecks > 0}>
                    {totalActiveChecks} активных
                  </Badge>
                  {promChecks.length > 0 && <Badge variant="info">PromQL · {promChecks.length}</Badge>}
                  <Badge variant="neutral">Реакция ≈ {stopEtaSec} с</Badge>
                </div>

                <div className="flex flex-wrap items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                  {canEdit && loadedProfileId == null && profiles.length > 0 && (
                    <Button variant="outline" size="xs" onClick={() => openPushFor('stop')}>
                      <Send className="h-3 w-3 text-indigo-600 dark:text-indigo-400" />
                      В профили
                    </Button>
                  )}
                  {canEdit && (
                    <Button variant="outline" size="xs" onClick={handleAddPromCheck}>
                      <Plus className="h-3.5 w-3.5" />
                      Добавить проверку Prometheus
                    </Button>
                  )}
                </div>
              </div>

              {secOpen.stop && (
                <CardBody className="space-y-4 text-xs">
                  <fieldset disabled={!canEdit} className="contents">
                    {/* Тайминги оценки и контрольная ступень */}
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 dark:border-[#232e44] bg-slate-50/70 dark:bg-[#0d1320] px-3.5 py-2.5">
                      <Switch
                        checked={stop.extraStepOnMaxSearch !== false}
                        onChange={(v) => {
                          setStop({ ...stop, extraStepOnMaxSearch: v });
                          setDirty(true);
                        }}
                        label={
                          <span className="text-xs font-medium text-slate-800 dark:text-slate-200">
                            +1 контрольная ступень после пробоя SLA при поиске максимума
                          </span>
                        }
                      />

                      <div className="flex flex-wrap items-center gap-3">
                        <div className="inline-flex items-center gap-1.5">
                          <span className="text-slate-500 dark:text-slate-400">Окно оценки:</span>
                          <FormulaInput
                            value={stop.windowSec ?? 60}
                            integer
                            min={15}
                            onChange={(v) => {
                              setStop({ ...stop, windowSec: Math.max(15, v) });
                              setDirty(true);
                            }}
                            suffix="с"
                            className="w-20"
                          />
                        </div>
                        <div className="inline-flex items-center gap-1.5">
                          <span className="text-slate-500 dark:text-slate-400">Подряд (×15 с):</span>
                          <FormulaInput
                            value={stop.consecutive ?? 4}
                            integer
                            min={1}
                            onChange={(v) => {
                              setStop({ ...stop, consecutive: Math.max(1, v) });
                              setDirty(true);
                            }}
                            suffix="раз"
                            className="w-20"
                          />
                        </div>
                      </div>
                    </div>

                    {/* 4 встроенных критерия автостопа k6 */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                      <div
                        className={cn(
                          'rounded-xl border p-3 space-y-2 transition-colors',
                          stop.rateEnabled
                            ? 'border-indigo-300 bg-white dark:border-indigo-500/45 dark:bg-[#151d2c]'
                            : 'border-slate-200 bg-slate-50/70 opacity-65 dark:border-[#232e44] dark:bg-[#0d1320]'
                        )}
                      >
                        <Switch
                          checked={!!stop.rateEnabled}
                          onChange={(v) => {
                            setStop({ ...stop, rateEnabled: v });
                            setDirty(true);
                          }}
                          label={<span className="text-xs font-semibold text-slate-900 dark:text-slate-100">Падение RPS</span>}
                        />
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-slate-500 dark:text-slate-400">Мин. от плана</span>
                          <FormulaInput
                            disabled={!stop.rateEnabled}
                            value={stop.minRatePct ?? 90}
                            min={1}
                            onChange={(v) => {
                              setStop({ ...stop, minRatePct: v });
                              setDirty(true);
                            }}
                            suffix="%"
                            className="w-22"
                          />
                        </div>
                      </div>

                      <div
                        className={cn(
                          'rounded-xl border p-3 space-y-2 transition-colors',
                          stop.droppedEnabled
                            ? 'border-indigo-300 bg-white dark:border-indigo-500/45 dark:bg-[#151d2c]'
                            : 'border-slate-200 bg-slate-50/70 opacity-65 dark:border-[#232e44] dark:bg-[#0d1320]'
                        )}
                      >
                        <Switch
                          checked={!!stop.droppedEnabled}
                          onChange={(v) => {
                            setStop({ ...stop, droppedEnabled: v });
                            setDirty(true);
                          }}
                          label={<span className="text-xs font-semibold text-slate-900 dark:text-slate-100">Дроп итераций</span>}
                        />
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-slate-500 dark:text-slate-400">Макс. за тик</span>
                          <FormulaInput
                            disabled={!stop.droppedEnabled}
                            value={stop.maxDroppedPct ?? 1}
                            min={0}
                            onChange={(v) => {
                              setStop({ ...stop, maxDroppedPct: v });
                              setDirty(true);
                            }}
                            suffix="%"
                            className="w-22"
                          />
                        </div>
                      </div>

                      <div
                        className={cn(
                          'rounded-xl border p-3 space-y-2 transition-colors',
                          stop.percentileEnabled
                            ? 'border-indigo-300 bg-white dark:border-indigo-500/45 dark:bg-[#151d2c]'
                            : 'border-slate-200 bg-slate-50/70 opacity-65 dark:border-[#232e44] dark:bg-[#0d1320]'
                        )}
                      >
                        <Switch
                          checked={!!stop.percentileEnabled}
                          onChange={(v) => {
                            setStop({ ...stop, percentileEnabled: v });
                            setDirty(true);
                          }}
                          label={<span className="text-xs font-semibold text-slate-900 dark:text-slate-100">Деградация отклика</span>}
                        />
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-slate-500 dark:text-slate-400">Множитель SLA</span>
                          <FormulaInput
                            disabled={!stop.percentileEnabled || !canEdit}
                            value={stop.slaMultiplier ?? 1.5}
                            min={1}
                            onChange={(v) => {
                              setStop({ ...stop, slaMultiplier: v });
                              setDirty(true);
                            }}
                            suffix="×"
                            className="w-22"
                          />
                        </div>
                      </div>

                      <div
                        className={cn(
                          'rounded-xl border p-3 space-y-2 transition-colors',
                          stop.errorsEnabled
                            ? 'border-indigo-300 bg-white dark:border-indigo-500/45 dark:bg-[#151d2c]'
                            : 'border-slate-200 bg-slate-50/70 opacity-65 dark:border-[#232e44] dark:bg-[#0d1320]'
                        )}
                      >
                        <Switch
                          checked={!!stop.errorsEnabled}
                          onChange={(v) => {
                            setStop({ ...stop, errorsEnabled: v });
                            setDirty(true);
                          }}
                          label={<span className="text-xs font-semibold text-slate-900 dark:text-slate-100">Превышение ошибок</span>}
                        />
                        <div className="pt-0.5">
                          <span className="inline-flex items-center rounded-md border border-slate-200 dark:border-[#2d3a54] bg-slate-50 dark:bg-[#0b0f18] px-2 py-1 font-mono tabular-nums text-[11px] font-medium text-slate-700 dark:text-slate-200">
                            {errSlaSummary}
                          </span>
                        </div>
                      </div>
                    </div>

                    {/* Кастомные PromQL проверки */}
                    <div className="space-y-2.5 pt-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                          Правила Prometheus (PromQL)
                        </span>
                        {canEdit && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            {scriptCharts.some(
                              (c: any) => Array.isArray(c.queries) && c.queries.some((q: any) => q?.promql?.trim())
                            ) && (
                              <Select
                                value=""
                                onChange={(e) => {
                                  const raw = e.target.value;
                                  if (!raw) return;
                                  const sepIdx = raw.lastIndexOf(':');
                                  const chartId = sepIdx >= 0 ? raw.slice(0, sepIdx) : raw;
                                  const qIdx = sepIdx >= 0 ? Number(raw.slice(sepIdx + 1)) : 0;
                                  const ch = scriptCharts.find((c: any) => String(c.id) === chartId);
                                  if (!ch) return;
                                  const validQueries = (ch.queries || []).filter((q: any) => q?.promql?.trim());
                                  const targetQuery = ch.queries?.[qIdx] || validQueries[0];
                                  if (!targetQuery) return;

                                  const mergedVars = buildMergedChartVars(chartVarsMap, ch.variables);
                                  const { promql: expandedPromql, unresolvedVars } = expandChartPromqlWithValues(
                                    targetQuery.promql || '',
                                    mergedVars
                                  );
                                  const baseTitle = expandChartTitleWithValues(ch.name || '', mergedVars);
                                  let ruleName = baseTitle;
                                  if (validQueries.length > 1) {
                                    const legendClean = expandChartTitleWithValues(targetQuery.legend || '', mergedVars)
                                      .replace(/\{\{\s*[A-Za-z0-9_]+\s*\}\}/g, '')
                                      .replace(/^[\s\-–—:|/]+|[\s\-–—:|/]+$/g, '')
                                      .trim();
                                    ruleName = legendClean
                                      ? `${baseTitle} — ${legendClean}`
                                      : `${baseTitle} (запрос #${qIdx + 1})`;
                                  }

                                  setStop({
                                    ...stop,
                                    customChecks: [
                                      ...(stop.customChecks || []),
                                      {
                                        name: ruleName,
                                        promql: expandedPromql,
                                        sourceId: normalizeSourceId(targetQuery.sourceId),
                                        cmp: 'LTE',
                                        threshold: 80,
                                        unit: ch.unit || '%',
                                        agg: 'WORST',
                                        stepSla: true,
                                        autoStop: false,
                                      },
                                    ],
                                  });
                                  setDirty(true);
                                  if (unresolvedVars.length > 0) {
                                    toast.warning(
                                      `Не заданы значения переменных: ${unresolvedVars.map((v) => `$${v}`).join(', ')} — укажите значения меток в PromQL вручную`
                                    );
                                  }
                                }}
                                className="h-7.5 text-xs w-52 py-1"
                              >
                                <option value="">+ Из графика скрипта…</option>
                                {scriptCharts.map((c: any) => {
                                  const indexedQueries = (c.queries || [])
                                    .map((q: any, idx: number) => ({ q, idx }))
                                    .filter(({ q }: { q: any }) => q?.promql?.trim());
                                  if (indexedQueries.length === 0) return null;
                                  const mergedVars = buildMergedChartVars(chartVarsMap, c.variables);
                                  const resolvedTitle = expandChartTitleWithValues(c.name || '', mergedVars);
                                  if (indexedQueries.length === 1) {
                                    const onlyIdx = indexedQueries[0].idx;
                                    return (
                                      <option key={c.id} value={`${c.id}:${onlyIdx}`}>
                                        {resolvedTitle}
                                      </option>
                                    );
                                  }
                                  return (
                                    <optgroup key={c.id} label={resolvedTitle}>
                                      {indexedQueries.map(({ q, idx }: { q: any; idx: number }) => {
                                        const legendClean = expandChartTitleWithValues(q.legend || '', mergedVars)
                                          .replace(/\{\{\s*[A-Za-z0-9_]+\s*\}\}/g, '')
                                          .replace(/^[\s\-–—:|/]+|[\s\-–—:|/]+$/g, '')
                                          .trim();
                                        const optLabel = legendClean
                                          ? `${resolvedTitle} — ${legendClean}`
                                          : `${resolvedTitle} (запрос #${idx + 1})`;
                                        return (
                                          <option key={`${c.id}:${idx}`} value={`${c.id}:${idx}`}>
                                            {optLabel}
                                          </option>
                                        );
                                      })}
                                    </optgroup>
                                  );
                                })}
                              </Select>
                            )}

                            <Button
                              variant="outline"
                              size="xs"
                              onClick={handleAddPromCheck}
                            >
                              <Plus className="h-3.5 w-3.5" />
                              Правило PromQL
                            </Button>
                          </div>
                        )}
                      </div>

                      {promChecks.length === 0 ? (
                        <div className="rounded-xl border border-dashed border-slate-200 dark:border-[#232e44] bg-slate-50/50 dark:bg-[#0d1320] px-4 py-3 text-center text-xs text-slate-500 dark:text-slate-400">
                          Пользовательские правила PromQL не добавлены
                        </div>
                      ) : (
                        <div ref={promSectionRef} className="space-y-2.5">
                          {promChecks.map((cc: any, cIdx: number) => {
                            const isSla = cc.stepSla !== false;
                            const isAutoStop = !!cc.autoStop;
                            const neitherActive = !isSla && !isAutoStop;
                            return (
                              <div
                                key={cIdx}
                                className="rounded-xl border border-slate-200 dark:border-[#232e44] bg-slate-50/40 dark:bg-[#0d1320] p-3 space-y-2"
                              >
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="font-mono tabular-nums text-[11px] font-semibold text-slate-400">
                                    #{cIdx + 1}
                                  </span>
                                  <Input
                                    value={cc.name || ''}
                                    data-prom-name-input="true"
                                    onChange={(e) => {
                                      const next = [...stop.customChecks];
                                      next[cIdx] = { ...next[cIdx], name: e.target.value };
                                      setStop({ ...stop, customChecks: next });
                                      setDirty(true);
                                    }}
                                    placeholder="Название метрики (например, CPU серверов)"
                                    className="h-7.5 flex-1 min-w-[180px] text-xs font-medium"
                                  />

                                  <Select
                                    value={cc.cmp || 'LTE'}
                                    onChange={(e) => {
                                      const next = [...stop.customChecks];
                                      next[cIdx] = { ...next[cIdx], cmp: e.target.value };
                                      setStop({ ...stop, customChecks: next });
                                      setDirty(true);
                                    }}
                                    className="h-7.5 w-24 px-2 py-1 text-xs font-semibold"
                                  >
                                    <option value="LTE">≤ норма</option>
                                    <option value="LT">&lt; норма</option>
                                    <option value="GTE">≥ норма</option>
                                    <option value="GT">&gt; норма</option>
                                  </Select>

                                  <FormulaInput
                                    value={cc.threshold ?? 80}
                                    onChange={(v) => {
                                      const next = [...stop.customChecks];
                                      next[cIdx] = { ...next[cIdx], threshold: v };
                                      setStop({ ...stop, customChecks: next });
                                      setDirty(true);
                                    }}
                                    title="Пороговое значение"
                                    className="w-24"
                                  />

                                  <Input
                                    value={cc.unit || ''}
                                    onChange={(e) => {
                                      const next = [...stop.customChecks];
                                      next[cIdx] = { ...next[cIdx], unit: e.target.value };
                                      setStop({ ...stop, customChecks: next });
                                      setDirty(true);
                                    }}
                                    placeholder="%, мс"
                                    title="Единица измерения"
                                    className="h-7.5 w-16 px-2 text-xs"
                                  />

                                  <Select
                                    value={(cc.agg || 'WORST').toUpperCase()}
                                    onChange={(e) => {
                                      const next = [...stop.customChecks];
                                      next[cIdx] = { ...next[cIdx], agg: e.target.value };
                                      setStop({ ...stop, customChecks: next });
                                      setDirty(true);
                                    }}
                                    className="h-7.5 w-38 px-2 py-1 text-xs"
                                    title="Агрегация точек за ступень"
                                  >
                                    <option value="WORST">Худшее за ступень</option>
                                    <option value="AVG">Среднее за ступень</option>
                                    <option value="P95">p95 за ступень</option>
                                    <option value="LAST">На конец ступени</option>
                                  </Select>

                                  <label
                                    className={cn(
                                      'inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-xs font-medium cursor-pointer select-none transition-colors',
                                      isSla
                                        ? 'border-emerald-300 bg-emerald-50 text-emerald-900 dark:border-emerald-500/40 dark:bg-emerald-500/15 dark:text-emerald-200'
                                        : 'border-slate-200 bg-white text-slate-500 dark:border-[#2d3a54] dark:bg-[#111723] dark:text-slate-400'
                                    )}
                                  >
                                    <input
                                      type="checkbox"
                                      checked={isSla}
                                      onChange={(e) => {
                                        const next = [...stop.customChecks];
                                        next[cIdx] = { ...next[cIdx], stepSla: e.target.checked };
                                        setStop({ ...stop, customChecks: next });
                                        setDirty(true);
                                      }}
                                      className="accent-emerald-600"
                                    />
                                    SLA
                                  </label>

                                  <label
                                    className={cn(
                                      'inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-xs font-medium cursor-pointer select-none transition-colors',
                                      isAutoStop
                                        ? 'border-rose-300 bg-rose-50 text-rose-900 dark:border-rose-500/40 dark:bg-rose-500/15 dark:text-rose-200'
                                        : 'border-slate-200 bg-white text-slate-500 dark:border-[#2d3a54] dark:bg-[#111723] dark:text-slate-400'
                                    )}
                                  >
                                    <input
                                      type="checkbox"
                                      checked={isAutoStop}
                                      onChange={(e) => {
                                        const next = [...stop.customChecks];
                                        next[cIdx] = { ...next[cIdx], autoStop: e.target.checked };
                                        setStop({ ...stop, customChecks: next });
                                        setDirty(true);
                                      }}
                                      className="accent-rose-600"
                                    />
                                    Автостоп
                                  </label>

                                  {canEdit && (
                                    <Button
                                      variant="ghost"
                                      size="icon"
                                      className="ml-auto shrink-0"
                                      title="Удалить правило"
                                      onClick={() => {
                                        setStop({
                                          ...stop,
                                          customChecks: stop.customChecks.filter((_: any, i: number) => i !== cIdx),
                                        });
                                        setDirty(true);
                                      }}
                                    >
                                      <X className="h-4 w-4 text-rose-500" />
                                    </Button>
                                  )}
                                </div>

                                {neitherActive && (
                                  <div className="text-[11px] text-slate-500 dark:text-slate-400 bg-white/80 dark:bg-[#111723] border border-slate-200 dark:border-[#232e44] rounded-lg px-2.5 py-1">
                                    Только наблюдение: значение фиксируется в прогоне и отчёте без влияния на SLA и автостоп.
                                  </div>
                                )}

                                <PromqlEditor
                                  rows={2}
                                  disabled={!canEdit}
                                  value={cc.promql || ''}
                                  onChange={(val) => {
                                    const next = [...stop.customChecks];
                                    next[cIdx] = { ...next[cIdx], promql: val };
                                    setStop({ ...stop, customChecks: next });
                                    setDirty(true);
                                  }}
                                  scriptId={id}
                                  sourceId={cc.sourceId ?? null}
                                  onSourceChange={
                                    canEdit
                                      ? (sid) => {
                                          const next = [...stop.customChecks];
                                          next[cIdx] = { ...next[cIdx], sourceId: sid };
                                          setStop({ ...stop, customChecks: next });
                                          setDirty(true);
                                        }
                                      : undefined
                                  }
                                  variables={chartVarNames}
                                  varValues={chartVarsMap}
                                  allowMacros={true}
                                  showToolbar={true}
                                  showTestButton={canEdit}
                                  placeholder="100 - (avg by (instance) (rate(node_cpu_seconds_total{mode='idle'}[{range}])) * 100)"
                                />
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </fieldset>
                </CardBody>
              )}
            </Card>

            {/* 3. Тестовые данные / файлы */}
            <Card id="sec-data" className="scroll-mt-28">
              <div
                onClick={() => setSecOpen((p) => ({ ...p, data: !p.data }))}
                className={cn(
                  'flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 cursor-pointer select-none hover:bg-slate-50/70 dark:hover:bg-[#151d2c]/60 transition-colors rounded-xl',
                  secOpen.data && 'rounded-b-none border-b border-slate-100 dark:border-[#1e283c]'
                )}
              >
                <div className="flex items-center gap-2">
                  {secOpen.data ? (
                    <ChevronDown className="h-4 w-4 text-slate-400 shrink-0" />
                  ) : (
                    <ChevronRight className="h-4 w-4 text-slate-400 shrink-0" />
                  )}
                  <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Тестовые данные и файлы
                  </span>
                  <Badge variant={dataFiles.length > 0 ? 'info' : 'neutral'}>{dataFiles.length}</Badge>
                </div>

                {canEdit && (
                  <div className="flex flex-wrap items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                    {loadedProfileId == null && profiles.length > 0 && dataFiles.length > 0 && (
                      <Button variant="outline" size="xs" onClick={() => openPushFor('data')}>
                        <Send className="h-3 w-3 text-indigo-600 dark:text-indigo-400" />
                        В профили
                      </Button>
                    )}
                    <label
                      title="Загрузить ZIP-архив новой версии скрипта с CSV/файлами данных (секция раскроется автоматически)"
                      className={cn(
                        'inline-flex h-7 items-center justify-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 hover:border-slate-300 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-200 dark:hover:bg-[#1d273b] transition-colors cursor-pointer whitespace-nowrap',
                        uploadingDataZip && 'opacity-55 pointer-events-none'
                      )}
                    >
                      <Upload className="h-3 w-3 text-indigo-600 dark:text-indigo-400" />
                      <span>{uploadingDataZip ? 'Загрузка…' : 'Загрузить ZIP'}</span>
                      <input
                        type="file"
                        accept=".zip,application/zip"
                        disabled={uploadingDataZip}
                        className="hidden"
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          e.target.value = '';
                          if (f) void handleUploadDataArchive(f);
                        }}
                      />
                    </label>
                  </div>
                )}
              </div>

              {secOpen.data && (
                <CardBody className={dataFiles.length > 0 ? 'p-0' : ''}>
                  {dataFiles.length === 0 ? (
                    <div className="text-xs text-slate-500 dark:text-slate-400">
                      CSV-файлы данных не подключены к скрипту. Загрузите файлы во вкладке кода скрипта, чтобы настроить нарезку по генераторам.
                    </div>
                  ) : (
                    <fieldset disabled={!canEdit} className="contents">
                      <table className="w-full text-xs">
                        <thead className="bg-slate-50 dark:bg-[#0d1320] text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400 border-b border-slate-100 dark:border-[#1e283c]">
                          <tr>
                            <th className="text-left px-4 py-2 font-semibold">Файл</th>
                            <th className="text-left px-3 py-2 font-semibold">Распределение</th>
                            <th className="text-center px-3 py-2 font-semibold">Заголовок CSV</th>
                            <th className="text-center px-4 py-2 font-semibold">Одноразовый расход</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                          {dataFiles.map((df, dIdx) => (
                            <tr key={df.path} className="hover:bg-slate-50/50 dark:hover:bg-[#151d2c]/40">
                              <td className="px-4 py-2 font-mono text-slate-800 dark:text-slate-200">{df.path}</td>
                              <td className="px-3 py-2">
                                <Select
                                  value={df.mode || 'SHARED'}
                                  onChange={(e) => {
                                    setDataFiles((prev) =>
                                      prev.map((it, i) => (i === dIdx ? { ...it, mode: e.target.value } : it))
                                    );
                                    setDirty(true);
                                  }}
                                  className="h-7.5 w-48 py-1 text-xs"
                                >
                                  <option value="SHARED">Общий (одинаковый на всех)</option>
                                  <option value="SPLIT">Нарезка по генераторам</option>
                                </Select>
                              </td>
                              <td className="px-3 py-2 text-center">
                                <input
                                  type="checkbox"
                                  checked={!!df.hasHeader}
                                  onChange={(e) => {
                                    setDataFiles((prev) =>
                                      prev.map((it, i) => (i === dIdx ? { ...it, hasHeader: e.target.checked } : it))
                                    );
                                    setDirty(true);
                                  }}
                                  className="accent-indigo-600"
                                />
                              </td>
                              <td className="px-4 py-2 text-center">
                                <input
                                  type="checkbox"
                                  checked={!!df.consumed}
                                  onChange={(e) => {
                                    setDataFiles((prev) =>
                                      prev.map((it, i) => (i === dIdx ? { ...it, consumed: e.target.checked } : it))
                                    );
                                    setDirty(true);
                                  }}
                                  className="accent-indigo-600"
                                />
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </fieldset>
                  )}
                </CardBody>
              )}
            </Card>

            {/* 4. Дополнительные параметры запуска и теги */}
            <Card id="sec-runtime" className="scroll-mt-28">
              <div
                onClick={() => setSecOpen((p) => ({ ...p, runtime: !p.runtime }))}
                className={cn(
                  'flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 cursor-pointer select-none hover:bg-slate-50/70 dark:hover:bg-[#151d2c]/60 transition-colors rounded-xl',
                  secOpen.runtime && 'rounded-b-none border-b border-slate-100 dark:border-[#1e283c]'
                )}
              >
                <div className="flex flex-wrap items-center gap-2">
                  {secOpen.runtime ? (
                    <ChevronDown className="h-4 w-4 text-slate-400 shrink-0" />
                  ) : (
                    <ChevronRight className="h-4 w-4 text-slate-400 shrink-0" />
                  )}
                  <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Дополнительные параметры запуска и теги
                  </span>
                  <Badge variant="neutral">Генераторов · {generatorCount}</Badge>
                  {warmupOn && <Badge variant="warning">Прогрев · {warmupDur}</Badge>}
                  {totalScenarioAdvCount > 0 && (
                    <Badge variant="info">Тайминги и теги · {totalScenarioAdvCount}</Badge>
                  )}
                </div>
              </div>

              {secOpen.runtime && (
                <CardBody className="space-y-4 text-xs">
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {/* Генераторы кластера */}
                    <div className="rounded-xl border border-slate-200 dark:border-[#232e44] bg-slate-50/60 dark:bg-[#0d1320] p-3 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-900 dark:text-slate-100">
                          Генераторы нагрузки (кластер)
                        </span>
                        {canEdit && loadedProfileId == null && profiles.length > 0 && (
                          <Button variant="outline" size="xs" onClick={() => openPushFor('generators')}>
                            <Send className="h-3 w-3 text-indigo-600 dark:text-indigo-400" />
                            В профили
                          </Button>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <FormulaInput
                          value={generatorCount}
                          integer
                          min={1}
                          disabled={!canEdit}
                          onChange={(v) => {
                            if (!canEdit) return;
                            setGeneratorCount(Math.max(1, Math.min(200, v)));
                            setDirty(true);
                          }}
                          className="w-24"
                        />
                        <span className="text-slate-500 dark:text-slate-400">
                          Интенсивность (оп/с) делится поровну между генераторами
                        </span>
                      </div>
                    </div>

                    {/* Общий прогрев */}
                    <div className="rounded-xl border border-slate-200 dark:border-[#232e44] bg-slate-50/60 dark:bg-[#0d1320] p-3 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <Switch
                          checked={warmupOn}
                          disabled={!canEdit}
                          onChange={toggleGlobalWarmup}
                          label={
                            <span className="inline-flex items-center gap-1 font-semibold text-xs text-slate-900 dark:text-slate-100">
                              <Flame className="h-3.5 w-3.5 text-amber-500" />
                              Общий прогрев до 1-й ступени
                            </span>
                          }
                        />
                        {canEdit && loadedProfileId == null && profiles.length > 0 && (
                          <Button variant="outline" size="xs" onClick={() => openPushFor('warmup')}>
                            <Send className="h-3 w-3 text-indigo-600 dark:text-indigo-400" />
                            В профили
                          </Button>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Input
                          value={warmupDur}
                          disabled={!warmupOn || !canEdit}
                          onChange={(e) => changeGlobalWarmupDur(e.target.value)}
                          placeholder="2m"
                          className="h-7.5 w-20 px-2 text-xs font-mono tabular-nums"
                        />
                        {canEdit &&
                          ['30s', '1m', '2m', '5m'].map((p) => (
                            <button
                              key={p}
                              type="button"
                              onClick={() => {
                                if (!warmupOn) {
                                  setWarmupDur(p);
                                  setWarmupOn(true);
                                  setOps((prev) => prev.map((o) => applyWarmupTransitionToOp(o, true, p)));
                                  setDirty(true);
                                } else {
                                  changeGlobalWarmupDur(p);
                                }
                              }}
                              className={cn(
                                'rounded-md border px-2 py-1 text-[11px] font-mono tabular-nums cursor-pointer transition-colors',
                                warmupOn && warmupDur === p
                                  ? 'border-amber-400 bg-amber-100 text-amber-900 font-semibold dark:border-amber-400/60 dark:bg-amber-500/20 dark:text-amber-200'
                                  : 'border-slate-200 bg-white text-slate-600 hover:border-amber-300 dark:border-[#2d3a54] dark:bg-[#111723] dark:text-slate-300'
                              )}
                            >
                              {p}
                            </button>
                          ))}
                      </div>
                    </div>
                  </div>

                  {/* Сводная таблица таймингов старта и тегов сценариев k6 */}
                  {ops.length > 0 && (
                    <fieldset disabled={!canEdit} className="space-y-2">
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        Задержки старта и теги метрик по сценариям
                      </div>
                      <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-[#232e44]">
                        <table className="w-full text-xs">
                          <thead className="bg-slate-50 dark:bg-[#0d1320] text-[11px] text-slate-500 dark:text-slate-400 border-b border-slate-100 dark:border-[#1e283c]">
                            <tr>
                              <th className="px-3 py-2 text-left font-semibold">Сценарий</th>
                              <th className="px-2 py-2 text-left font-semibold">startTime</th>
                              <th className="px-2 py-2 text-left font-semibold">gracefulStop</th>
                              <th className="px-3 py-2 text-left font-semibold">Теги метрик (key=value)</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                            {ops.map((op, idx) => {
                              const sc = op.scenario || {};
                              return (
                                <RuntimeScenarioRow
                                  key={op._uid || idx}
                                  idx={idx}
                                  enabled={!!op.enabled}
                                  label={op.name || op.execFn}
                                  startTime={sc.startTime ?? ''}
                                  gracefulStop={sc.gracefulStop ?? ''}
                                  tagsRowsProp={op._tagsRows}
                                  rawTags={sc.tags}
                                  canEdit={canEdit}
                                  onUpdateScenario={updateScenario}
                                  onUpdateScenarioKvRows={updateScenarioKvRows}
                                />
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </fieldset>
                  )}
                </CardBody>
              )}
            </Card>
          </div>
        </div>
      )}

      {/* Модальное окно подтверждения перед запуском при наличии несохранённых правок */}
      {launchDirtyModalOpen && (
        <Modal
          open={launchDirtyModalOpen}
          onClose={() => setLaunchDirtyModalOpen(false)}
          maxWidth="max-w-md"
          title={
            <span className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-amber-500 shrink-0" />
              <span>
                {hasUnsavedChanges
                  ? 'Сохранить изменения перед запуском?'
                  : 'Сохранить базовую нагрузку перед запуском?'}
              </span>
            </span>
          }
          footer={
            <div className="flex flex-wrap items-center justify-end gap-2 w-full">
              <Button variant="outline" size="sm" onClick={() => setLaunchDirtyModalOpen(false)}>
                Отмена
              </Button>
              {hasUnsavedChanges && (loadedProfileId != null || loadState.baseDefined) && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleDiscardAndLaunch}
                  title="Не сохранять текущие правки и перейти к запуску ранее сохранённой версии"
                >
                  Без сохранения
                </Button>
              )}
              <Button
                autoFocus
                variant="success"
                size="sm"
                loading={saving}
                onClick={() => void handleConfirmSaveAndLaunch()}
              >
                <Save className="h-3.5 w-3.5" />
                Сохранить и запустить
              </Button>
            </div>
          }
        >
          <div className="space-y-2 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
            <p>
              {hasUnsavedChanges ? (
                <>
                  В профиле{' '}
                  <b className="text-slate-900 dark:text-slate-100">
                    {loadedProfileId == null ? '«Базовый профиль»' : `«${displayProfileName}»`}
                  </b>{' '}
                  есть несохранённые изменения нагрузки или SLA. Если перейти к запуску без сохранения, будет
                  использована старая сохранённая конфигурация.
                </>
              ) : (
                <>
                  Базовая нагрузка скрипта ещё не была сохранена на сервере. Сохраните текущие параметры, чтобы
                  сгенерировать актуальный план запуска k6.
                </>
              )}
            </p>
          </div>
        </Modal>
      )}

      {/* Модальное окно создания нового профиля */}
      {createProfileModal !== null && (
        <Modal
          open={!!createProfileModal}
          onClose={() => setCreateProfileModal(null)}
          title="Создать профиль нагрузки"
          maxWidth="max-w-sm"
        >
          <form
            className="space-y-3"
            onSubmit={async (e) => {
              e.preventDefault();
              const savedPid = await handleSaveProfile(true, createProfileModal);
              if (savedPid) {
                setCreateProfileModal(null);
              }
            }}
          >
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Название профиля *
              </label>
              <Input
                autoFocus
                required
                value={createProfileModal.name}
                onChange={(e) => setCreateProfileModal({ ...createProfileModal, name: e.target.value })}
                placeholder="Например: Поиск максимума 5 ступеней"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Папка (необязательно)
              </label>
              <Input
                list="load-profile-folders-datalist"
                value={createProfileModal.folder}
                onChange={(e) => setCreateProfileModal({ ...createProfileModal, folder: e.target.value })}
                placeholder="Без папки"
              />
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="outline" size="sm" onClick={() => setCreateProfileModal(null)}>
                Отмена
              </Button>
              <Button type="submit" size="sm" loading={saving}>
                <Save className="h-3.5 w-3.5" />
                Создать и сохранить
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Модальное окно выбора и массового управления профилями и папками */}
      {profilesModalOpen && (
      <Modal
        open={profilesModalOpen}
        onClose={() => setProfilesModalOpen(false)}
        title={`Профили нагрузки (${profiles.length})`}
        maxWidth="max-w-5xl"
      >
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* Левая панель папок профилей */}
          <div className="lg:col-span-3 space-y-2 border-b lg:border-b-0 lg:border-r border-slate-200 dark:border-[#232e44] pb-3 lg:pb-0 lg:pr-3">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Папки
              </span>
              {canEdit && (
                <button
                  type="button"
                  onClick={() => {
                    setCreatingFolder(true);
                    setNewFolderInput('');
                  }}
                  className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-semibold text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 cursor-pointer"
                >
                  <FolderPlus className="h-3.5 w-3.5" />
                  Создать
                </button>
              )}
            </div>

            {creatingFolder && (
              <form
                className="flex items-center gap-1"
                onSubmit={(e) => {
                  e.preventDefault();
                  const nf = newFolderInput.trim();
                  if (!nf) return;
                  if (!customFolders.includes(nf)) {
                    setCustomFolders((prev) => [...prev, nf]);
                  }
                  setActiveFolderFilter(nf);
                  setMoveFolderTarget(nf);
                  setCreatingFolder(false);
                  setNewFolderInput('');
                  toast.success(`Папка «${nf}» создана — переместите или сохраните в неё профили`);
                }}
              >
                <Input
                  autoFocus
                  value={newFolderInput}
                  onChange={(e) => setNewFolderInput(e.target.value)}
                  placeholder="Имя папки…"
                  className="h-7 text-xs flex-1"
                />
                <Button type="submit" size="xs">
                  ОК
                </Button>
                <button
                  type="button"
                  onClick={() => setCreatingFolder(false)}
                  className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </form>
            )}

            <div className="space-y-1 max-h-[48vh] overflow-y-auto">
              <button
                type="button"
                onClick={() => setActiveFolderFilter('__all__')}
                className={cn(
                  'flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer tabular-nums',
                  activeFolderFilter === '__all__'
                    ? 'bg-indigo-600 text-white font-semibold dark:bg-indigo-500'
                    : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-[#1c263a]'
                )}
              >
                <span className="flex items-center gap-1.5 truncate">
                  <Layers className="h-3.5 w-3.5 shrink-0" />
                  Все профили
                </span>
                <span className="text-[11px] opacity-80">{profiles.length}</span>
              </button>

              <button
                type="button"
                onClick={() => setActiveFolderFilter('__root__')}
                className={cn(
                  'flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer tabular-nums',
                  activeFolderFilter === '__root__'
                    ? 'bg-indigo-600 text-white font-semibold dark:bg-indigo-500'
                    : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-[#1c263a]'
                )}
              >
                <span className="flex items-center gap-1.5 truncate">
                  <FolderOpen className="h-3.5 w-3.5 shrink-0" />
                  Без папки
                </span>
                <span className="text-[11px] opacity-80">{rootProfilesCount}</span>
              </button>

              {folderNames.map((fn) => {
                const isSel = activeFolderFilter === fn;
                return (
                  <div
                    key={fn}
                    className={cn(
                      'group flex items-center justify-between rounded-lg px-2.5 py-1.5 text-xs transition-colors',
                      isSel
                        ? 'bg-indigo-600 text-white font-semibold dark:bg-indigo-500'
                        : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-[#1c263a]'
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => setActiveFolderFilter(fn)}
                      className="flex items-center gap-1.5 truncate flex-1 text-left cursor-pointer"
                    >
                      <Folder className={cn('h-3.5 w-3.5 shrink-0', isSel ? 'text-white' : 'text-amber-500')} />
                      <span className="truncate">{fn}</span>
                    </button>
                    <div className="flex items-center gap-1 shrink-0 tabular-nums">
                      {canEdit && (
                        <>
                          <button
                            type="button"
                            title={`Запланировать все профили папки «${fn}»`}
                            onClick={(ev) => {
                              ev.stopPropagation();
                              const sid = Number(id);
                              const inFolder = sortProfilesSmart<any>(
                                profiles.filter((p: any) => (p.folder || '').trim() === fn)
                              );
                              setBatchInitialItems(
                                inFolder.map((p: any) => ({ scriptId: sid, profileId: Number(p.id), repeatCount: 1 }))
                              );
                              setBatchSchedOpen(true);
                            }}
                            className={cn(
                              'opacity-0 group-hover:opacity-100 rounded p-0.5 cursor-pointer',
                              isSel
                                ? 'hover:bg-indigo-500 text-white'
                                : 'hover:bg-slate-200 dark:hover:bg-[#27344f] text-indigo-600 dark:text-indigo-400'
                            )}
                          >
                            <CalendarPlus className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            title="Переименовать или расформировать папку"
                            onClick={(ev) => {
                              ev.stopPropagation();
                              setRenameFolderModal({ oldFolder: fn, newFolder: fn });
                            }}
                            className={cn(
                              'opacity-0 group-hover:opacity-100 rounded p-0.5 cursor-pointer',
                              isSel
                                ? 'hover:bg-indigo-500 text-white'
                                : 'hover:bg-slate-200 dark:hover:bg-[#27344f] text-slate-500 dark:text-slate-300'
                            )}
                          >
                            <Pencil className="h-3 w-3" />
                          </button>
                        </>
                      )}
                      <span className="text-[11px] opacity-80 min-w-[14px] text-right">{folderCounts[fn] || 0}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Правая часть: поиск, массовые операции и карточки профилей */}
          <div className="lg:col-span-9 space-y-3">
            {profiles.length > 0 && (
              <div className="flex flex-wrap items-center gap-2.5">
                <div className="relative flex-1 min-w-[180px]">
                  <Search className="h-4 w-4 text-slate-400 absolute left-3 top-2 pointer-events-none" />
                  <Input
                    autoFocus
                    value={profSearch}
                    onChange={(e) => setProfSearch(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape' && profSearch) {
                        e.preventDefault();
                        e.stopPropagation();
                        setProfSearch('');
                      }
                    }}
                    placeholder="Поиск по названию или папке…"
                    className="pl-9 pr-8 h-8 text-xs"
                  />
                  {profSearch && (
                    <button
                      type="button"
                      onClick={() => setProfSearch('')}
                      title="Очистить поиск (Esc)"
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
                {canEdit && (
                  <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 cursor-pointer select-none tabular-nums">
                    <input
                      type="checkbox"
                      checked={filteredProfiles.length > 0 && filteredProfiles.every((p: any) => selectedProfIds.has(p.id))}
                      onChange={(e) => {
                        const next = new Set(selectedProfIds);
                        filteredProfiles.forEach((p: any) => {
                          if (e.target.checked) next.add(p.id);
                          else next.delete(p.id);
                        });
                        setSelectedProfIds(next);
                      }}
                    />
                    Все видимые ({filteredProfiles.length})
                  </label>
                )}
                {canEdit && selectedProfIds.size === 0 && filteredProfiles.length > 0 && (
                  <Button
                    variant="secondary"
                    size="xs"
                    className="tabular-nums"
                    onClick={() => {
                      const sid = Number(id);
                      const initial =
                        activeFolderFilter !== '__all__' && activeFolderFilter !== '__root__'
                          ? filteredProfiles.map((p: any) => ({ scriptId: sid, profileId: Number(p.id), repeatCount: 1 }))
                          : [];
                      setBatchInitialItems(initial);
                      setBatchSchedOpen(true);
                    }}
                  >
                    <CalendarPlus className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                    {activeFolderFilter !== '__all__' && activeFolderFilter !== '__root__'
                      ? `Запланировать папку (${filteredProfiles.length})`
                      : 'Пакетно в расписание…'}
                  </Button>
                )}

                {canEdit && selectedProfIds.size > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 w-full rounded-xl border border-indigo-200 dark:border-indigo-500/35 bg-indigo-50/60 dark:bg-indigo-500/15 px-3 py-2">
                    <span className="text-xs font-semibold text-indigo-950 dark:text-indigo-100 mr-1 tabular-nums">
                      Выбрано: {selectedProfIds.size}
                    </span>
                    <Button
                      size="xs"
                      className="tabular-nums"
                      onClick={() => {
                        const sid = Number(id);
                        const orderedSelected = sortProfilesSmart<any>(
                          profiles.filter((p: any) => selectedProfIds.has(p.id))
                        );
                        setBatchInitialItems(
                          orderedSelected.map((p: any) => ({ scriptId: sid, profileId: Number(p.id), repeatCount: 1 }))
                        );
                        setBatchSchedOpen(true);
                      }}
                    >
                      <CalendarPlus className="h-3.5 w-3.5" />
                      В расписание ({selectedProfIds.size})
                    </Button>
                    <Input
                      list="load-profile-folders-datalist"
                      value={moveFolderTarget}
                      onChange={(e) => setMoveFolderTarget(e.target.value)}
                      placeholder="Имя папки (пусто = корень)"
                      className="h-7.5 text-xs w-52"
                    />
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={async () => {
                        const ids = Array.from(selectedProfIds);
                        const targetF = moveFolderTarget.trim();
                        await apiFetch(`/api/v1/scripts/${id}/load/profiles/move-folder`, {
                          method: 'POST',
                          body: { ids, folder: targetF },
                        });
                        setSelectedProfIds(new Set());
                        qc.invalidateQueries({ queryKey: ['script-load', id] });
                        invalidateScheduleCatalogCaches();
                        toast.success(
                          targetF
                            ? `Перемещено в папку «${targetF}»: ${ids.length}`
                            : `Убрано из папки: ${ids.length}`
                        );
                      }}
                    >
                      <Folder className="h-3.5 w-3.5 text-amber-500" />
                      В папку
                    </Button>
                    <Button
                      variant="danger"
                      size="xs"
                      className="ml-auto tabular-nums"
                      onClick={async () => {
                        const ids = Array.from(selectedProfIds);
                        const ok = await confirm({
                          title: 'Удалить выбранные профили?',
                          message: `Будет удалено профилей: ${ids.length}`,
                          confirmText: `Удалить (${ids.length})`,
                        });
                        if (!ok) return;
                        await apiFetch(`/api/v1/scripts/${id}/load/profiles/bulk-delete`, {
                          method: 'POST',
                          body: { ids },
                        });
                        setSelectedProfIds(new Set());
                        if (loadedProfileId && ids.includes(loadedProfileId)) {
                          setSearchParams({});
                        }
                        qc.invalidateQueries({ queryKey: ['script-load', id] });
                        invalidateScheduleCatalogCaches();
                        toast.success(`Удалено профилей: ${ids.length}`);
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      Удалить ({selectedProfIds.size})
                    </Button>
                  </div>
                )}
              </div>
            )}

            {/* Базовый профиль */}
            {activeFolderFilter === '__all__' && !profSearch.trim() && (
              <div
                onClick={async () => {
                  if (loadedProfileId != null) {
                    const ok = await confirmDiscardIfDirty(canEdit && hasUnsavedChanges, confirm);
                    if (!ok) return;
                  }
                  setSearchParams({});
                  setProfilesModalOpen(false);
                }}
                className={cn(
                  'flex items-center justify-between rounded-xl border p-3 cursor-pointer transition-colors',
                  loadedProfileId == null
                    ? 'border-indigo-500 bg-indigo-50/50 dark:border-indigo-400 dark:bg-indigo-500/15'
                    : 'border-slate-200 hover:bg-slate-50 dark:border-[#232e44] dark:bg-[#111723] dark:hover:bg-[#151d2c]'
                )}
              >
                <div>
                  <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                    <Star className="h-4 w-4 text-amber-500 fill-amber-500" />
                    Базовый профиль скрипта
                    {loadedProfileId == null && <Badge variant="info">Открыт</Badge>}
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    Основная нагрузка скрипта по умолчанию
                  </div>
                </div>
                {loadedProfileId != null && (
                  <Button variant="outline" size="xs">
                    Открыть
                  </Button>
                )}
              </div>
            )}

            {filteredProfiles.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-200 dark:border-[#232e44] py-8 text-center text-xs text-slate-400 dark:text-slate-500">
                В выбранной папке нет подходящих профилей
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 max-h-[52vh] overflow-y-auto pr-0.5">
                {filteredProfiles.map((p: any) => {
                  const isCur = loadedProfileId === p.id;
                  const isChecked = selectedProfIds.has(p.id);
                  const meta = profileSummaryById.get(p.id) ?? EMPTY_PROFILE_SUMMARY;
                  return (
                    <div
                      key={p.id}
                      className={cn(
                        'rounded-xl border p-3 space-y-2 transition-colors',
                        isCur
                          ? 'border-indigo-500 bg-indigo-50/40 dark:border-indigo-400 dark:bg-indigo-500/15'
                          : 'border-slate-200 bg-white hover:border-slate-300 dark:border-[#232e44] dark:bg-[#111723] dark:hover:border-[#344668]'
                      )}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          {canEdit && (
                            <input
                              type="checkbox"
                              checked={isChecked}
                              onChange={() => {}}
                              onClick={(ev) => {
                                ev.stopPropagation();
                                const next = new Set(selectedProfIds);
                                const targetChecked = !isChecked;
                                if (ev.shiftKey && lastClickedProfId != null) {
                                  const i1 = filteredProfiles.findIndex((x: any) => x.id === lastClickedProfId);
                                  const i2 = filteredProfiles.findIndex((x: any) => x.id === p.id);
                                  if (i1 >= 0 && i2 >= 0) {
                                    for (let k = Math.min(i1, i2); k <= Math.max(i1, i2); k++) {
                                      if (targetChecked) next.add(filteredProfiles[k].id);
                                      else next.delete(filteredProfiles[k].id);
                                    }
                                  }
                                } else {
                                  if (targetChecked) next.add(p.id);
                                  else next.delete(p.id);
                                }
                                setLastClickedProfId(p.id);
                                setSelectedProfIds(next);
                              }}
                            />
                          )}
                          <div className="min-w-0">
                            {p.folder && activeFolderFilter === '__all__' && (
                              <div className="flex items-center gap-1 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                                <Folder className="h-3 w-3 text-amber-500 shrink-0" />
                                <span className="truncate">{p.folder}</span>
                              </div>
                            )}
                            <button
                              type="button"
                              onClick={async () => {
                                if (!isCur) {
                                  const ok = await confirmDiscardIfDirty(canEdit && hasUnsavedChanges, confirm);
                                  if (!ok) return;
                                }
                                setSearchParams({ profile: String(p.id) });
                                setProfilesModalOpen(false);
                              }}
                              className="font-semibold text-sm text-slate-900 dark:text-slate-100 hover:text-indigo-600 dark:hover:text-indigo-400 truncate block text-left cursor-pointer"
                            >
                              {p.name}
                            </button>
                          </div>
                        </div>
                        {isCur && <Badge variant="info">Открыт</Badge>}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-300 tabular-nums">
                        <Badge variant="neutral">{meta.opsCnt} оп.</Badge>
                        {meta.peakRate > 0 && <Badge variant="info">{meta.peakRate} оп/с</Badge>}
                        {meta.peakVu > 0 && <Badge variant="neutral">{meta.peakVu} VU</Badge>}
                        {meta.maxDurSec > 0 && <span>{fmtDurationSec(meta.maxDurSec)}</span>}
                        {meta.warmup && <Badge variant="warning">Прогрев {meta.warmup}</Badge>}
                        {meta.envCnt > 0 && <span>· env: {meta.envCnt}</span>}
                        {meta.gens > 1 && <span>· ген: {meta.gens}</span>}
                      </div>

                      <div className="text-[11px] text-slate-400 dark:text-slate-500 flex flex-wrap items-center gap-1.5 tabular-nums">
                        {p.lastRunAt && (
                          <span className="text-emerald-700 dark:text-emerald-400 font-medium">
                            зап.: {fmtShortDate(p.lastRunAt)} ({p.runCount})
                          </span>
                        )}
                        {p.updatedAt && <span>изм.: {fmtShortDate(p.updatedAt)}</span>}
                        {p.updatedBy && <span>· {p.updatedBy}</span>}
                      </div>

                      <div className="flex items-center gap-1 pt-1.5 border-t border-slate-100 dark:border-[#1e283c]">
                        <Button
                          variant="outline"
                          size="xs"
                          onClick={async () => {
                            if (!isCur) {
                              const ok = await confirmDiscardIfDirty(canEdit && hasUnsavedChanges, confirm);
                              if (!ok) return;
                            }
                            setSearchParams({ profile: String(p.id) });
                            setProfilesModalOpen(false);
                          }}
                        >
                          <FolderOpen className="h-3.5 w-3.5" />
                          Открыть
                        </Button>
                        {canEdit && (
                          <>
                            {isCur && (hasUnsavedChanges || needsInitialBaseSave) ? (
                              <Button
                                variant="outline"
                                size="xs"
                                title="Запустить (с проверкой несохранённых правок)"
                                onClick={() => {
                                  setProfilesModalOpen(false);
                                  handleLaunchClick();
                                }}
                              >
                                <Play className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400 fill-current" />
                              </Button>
                            ) : (
                              <Link to={`/scripts/${script.id}/run?profile=${p.id}`}>
                                <Button variant="outline" size="xs" title="Запустить">
                                  <Play className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400 fill-current" />
                                </Button>
                              </Link>
                            )}
                            <Link to={`/scripts/${script.id}/run?profile=${p.id}#schedule`}>
                              <Button variant="outline" size="xs" title="Запланировать">
                                <CalendarPlus className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                              </Button>
                            </Link>
                            <Button
                              variant="ghost"
                              size="icon"
                              title="Дублировать"
                              onClick={async () => {
                                const res = await apiFetch(`/api/v1/scripts/${id}/load/profile/${p.id}/duplicate`, {
                                  method: 'POST',
                                });
                                qc.invalidateQueries({ queryKey: ['script-load', id] });
                                invalidateScheduleCatalogCaches();
                                toast.success(`Создана копия «${res.profileName}»`);
                              }}
                            >
                              <Copy className="h-3.5 w-3.5" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              title="Переименовать / сменить папку"
                              onClick={() => setRenameModal({ id: p.id, name: p.name, folder: p.folder || '' })}
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="ml-auto"
                              title="Удалить"
                              onClick={async () => {
                                const ok = await confirm({
                                  title: 'Удалить профиль?',
                                  message: `Профиль «${p.name}» будет удалён безвозвратно.`,
                                });
                                if (!ok) return;
                                await apiFetch(`/api/v1/scripts/${id}/load/profile/${p.id}/delete`, { method: 'POST' });
                                setSelectedProfIds((prev) => {
                                  if (!prev.has(p.id)) return prev;
                                  const next = new Set(prev);
                                  next.delete(p.id);
                                  return next;
                                });
                                if (loadedProfileId === p.id) setSearchParams({});
                                qc.invalidateQueries({ queryKey: ['script-load', id] });
                                invalidateScheduleCatalogCaches();
                                toast.success('Профиль удалён');
                              }}
                            >
                              <Trash2 className="h-3.5 w-3.5 text-rose-500" />
                            </Button>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </Modal>
      )}

      {/* Переименование / расформирование папки */}
      {renameFolderModal !== null && (
      <Modal
        open={!!renameFolderModal}
        onClose={() => setRenameFolderModal(null)}
        title="Управление папкой профилей"
        maxWidth="max-w-sm"
      >
        <form
          className="space-y-3"
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              const nf = renameFolderModal.newFolder.trim();
              await apiFetch(`/api/v1/scripts/${id}/load/profiles/rename-folder`, {
                method: 'POST',
                body: { oldFolder: renameFolderModal.oldFolder, newFolder: nf },
              });
              setCustomFolders((prev) =>
                prev.map((f) => (f === renameFolderModal.oldFolder ? nf : f)).filter(Boolean)
              );
              if (activeFolderFilter === renameFolderModal.oldFolder) {
                setActiveFolderFilter(nf || '__all__');
              }
              if (displayProfileFolder === renameFolderModal.oldFolder) {
                setProfileFolder(nf);
              }
              setRenameFolderModal(null);
              qc.invalidateQueries({ queryKey: ['script-load', id] });
              invalidateScheduleCatalogCaches();
              toast.success(nf ? `Папка переименована в «${nf}»` : 'Папка расформирована');
            } catch (err: any) {
              toast.error(err.message);
            }
          }}
        >
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
              Новое имя папки (пусто — убрать папку у профилей)
            </label>
            <Input
              autoFocus
              value={renameFolderModal.newFolder}
              onChange={(e) => setRenameFolderModal({ ...renameFolderModal, newFolder: e.target.value })}
              placeholder="Без папки"
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" size="sm" onClick={() => setRenameFolderModal(null)}>
              Отмена
            </Button>
            <Button type="submit" size="sm">
              Применить
            </Button>
          </div>
        </form>
      </Modal>
      )}

      {/* Переименование профиля и смена папки */}
      {renameModal !== null && (
      <Modal open={!!renameModal} onClose={() => setRenameModal(null)} title="Профиль: имя и папка" maxWidth="max-w-sm">
        <form
          className="space-y-3"
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              const nextName = renameModal.name.trim();
              const nextFolder = renameModal.folder.trim();
              await apiFetch(`/api/v1/scripts/${id}/load/profile/${renameModal.id}/rename`, {
                method: 'POST',
                body: { name: nextName, folder: nextFolder },
              });
              if (loadedProfileId === renameModal.id) {
                setProfileName(nextName);
                setProfileFolder(nextFolder);
              }
              setRenameModal(null);
              qc.invalidateQueries({ queryKey: ['script-load', id] });
              invalidateScheduleCatalogCaches();
              toast.success('Профиль обновлён');
            } catch (err: any) {
              toast.error(err.message);
            }
          }}
        >
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
              Название профиля *
            </label>
            <Input
              autoFocus
              required
              value={renameModal.name}
              onChange={(e) => setRenameModal({ ...renameModal, name: e.target.value })}
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Папка</label>
            <Input
              list="load-profile-folders-datalist"
              value={renameModal.folder}
              onChange={(e) => setRenameModal({ ...renameModal, folder: e.target.value })}
              placeholder="Без папки"
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" size="sm" onClick={() => setRenameModal(null)}>
              Отмена
            </Button>
            <Button type="submit" size="sm">
              Сохранить
            </Button>
          </div>
        </form>
      </Modal>
      )}

      {/* Импорт и экспорт профилей JSON */}
      {importModalOpen && (
      <Modal
        open={importModalOpen}
        onClose={() => setImportModalOpen(false)}
        title={canEdit ? 'Импорт и экспорт профилей (JSON)' : 'Экспорт профилей (JSON)'}
        maxWidth="max-w-2xl"
      >
        <form
          className="space-y-3 text-xs"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!canEdit) return;
            setImporting(true);
            try {
              const fd = new FormData();
              if (importFile) fd.append('file', importFile);
              if (importJson.trim()) fd.append('json', importJson);
              fd.append('scheduleSequential', String(importSeq));
              if (importSeq) {
                if (importRunAt.trim()) {
                  const dt = new Date(importRunAt);
                  if (!Number.isNaN(dt.getTime())) fd.append('runAt', dt.toISOString());
                }
                if (String(importCount).trim() && Number(importCount) > 0) {
                  fd.append('repeatCount', String(importCount).trim());
                }
                fd.append('gapMinutes', String(Math.max(5, importGap)));
                fd.append('shift', String(importShift));
              }
              const res = await apiUpload(`/api/v1/scripts/${id}/load/profiles/import`, fd);
              toast.success(res.message);
              setImportModalOpen(false);
              setImportJson('');
              setImportFile(null);
              qc.invalidateQueries({ queryKey: ['script-load', id] });
              invalidateScheduleCatalogCaches();
              if (res.scheduledCount > 0) void requestGuardedNavigate('/schedule', navigate);
            } catch (err: any) {
              toast.error(err.message);
            } finally {
              setImporting(false);
            }
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 dark:bg-[#0d1320] border border-slate-200 dark:border-[#232e44] p-2.5">
            <span className="text-slate-700 dark:text-slate-300">Скачать сохранённые профили скрипта:</span>
            <div className="flex items-center gap-1.5">
              <a href={`/scripts/${script.id}/load.json`} download>
                <Button type="button" variant="outline" size="xs">
                  <Download className="h-3.5 w-3.5" />
                  Базовая (.json)
                </Button>
              </a>
              <a href={`/scripts/${script.id}/load/profiles.json`} download>
                <Button type="button" variant="outline" size="xs">
                  <Download className="h-3.5 w-3.5" />
                  Все профили (.json)
                </Button>
              </a>
            </div>
          </div>

          {canEdit && (
            <>
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setImportDragOver(true);
                }}
                onDragLeave={() => setImportDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setImportDragOver(false);
                  const f = e.dataTransfer.files?.[0];
                  if (f) setImportFile(f);
                }}
                className={cn(
                  'rounded-xl border-2 border-dashed p-3 text-center transition-colors',
                  importDragOver
                    ? 'border-indigo-500 bg-indigo-50/60 dark:bg-indigo-500/15'
                    : 'border-slate-300 dark:border-[#2d3a54] bg-slate-50/40 dark:bg-[#0d1320] hover:border-indigo-300'
                )}
              >
                <label className="cursor-pointer flex flex-col items-center gap-1">
                  <Upload className="h-5 w-5 text-indigo-600 dark:text-indigo-400" />
                  <span className="font-medium text-slate-700 dark:text-slate-200 tabular-nums">
                    {importFile
                      ? `Выбран файл: ${importFile.name} (${Math.round(importFile.size / 1024)} КБ)`
                      : 'Перетащите JSON-файл профилей сюда или нажмите для выбора'}
                  </span>
                  <input
                    type="file"
                    accept=".json,application/json"
                    onChange={(e) => setImportFile(e.target.files?.[0] || null)}
                    className="hidden"
                  />
                </label>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="font-medium text-slate-700 dark:text-slate-300">Или вставьте JSON</label>
                  <button
                    type="button"
                    onClick={() => setImportJson(EXAMPLE_IMPORT_JSON)}
                    className="text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                  >
                    Вставить пример
                  </button>
                </div>
                <Textarea
                  rows={7}
                  value={importJson}
                  onChange={(e) => setImportJson(e.target.value)}
                  placeholder='{"profiles": [...]}'
                  className="font-mono text-xs"
                />
              </div>

              <div className="rounded-xl border border-slate-200 dark:border-[#232e44] p-3 space-y-2.5 bg-slate-50/60 dark:bg-[#0d1320]">
                <Switch
                  checked={importSeq}
                  onChange={setImportSeq}
                  label={
                    <span className="text-xs font-medium text-slate-800 dark:text-slate-200">
                      Поставить импортированные профили последовательно в расписание
                    </span>
                  }
                />
                {importSeq && (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1">
                    <div>
                      <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-0.5">
                        Старт 1-го прогона
                      </label>
                      <Input
                        type="datetime-local"
                        value={importRunAt}
                        onChange={(e) => setImportRunAt(e.target.value)}
                        className="h-7.5 text-xs tabular-nums"
                      />
                      <span className="text-[10px] text-slate-400">Пусто — ближайшее окно</span>
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-0.5">
                        Повторов каждого
                      </label>
                      <Input
                        type="number"
                        min={1}
                        max={50}
                        value={importCount}
                        onChange={(e) => setImportCount(e.target.value)}
                        placeholder="По 1 разу"
                        className="h-7.5 text-xs tabular-nums"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-0.5">
                        Пауза между прогонами, мин
                      </label>
                      <Input
                        type="number"
                        min={5}
                        max={120}
                        value={importGap}
                        onChange={(e) => setImportGap(Number(e.target.value))}
                        className="h-7.5 text-xs tabular-nums"
                      />
                    </div>
                    <div className="sm:col-span-3">
                      <Switch
                        checked={importShift}
                        onChange={setImportShift}
                        label={
                          <span className="text-xs text-slate-700 dark:text-slate-300">
                            Раздвинуть чужие слоты в расписании при пересечении
                          </span>
                        }
                      />
                    </div>
                  </div>
                )}
              </div>
            </>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button variant="outline" size="sm" onClick={() => setImportModalOpen(false)}>
              {canEdit ? 'Отмена' : 'Закрыть'}
            </Button>
            {canEdit && (
              <Button type="submit" size="sm" loading={importing}>
                <Check className="h-3.5 w-3.5" />
                Импортировать
              </Button>
            )}
          </div>
        </form>
      </Modal>
      )}

      {basePushModalOpen && (
        <BasePushModal
          open={basePushModalOpen}
          onClose={() => setBasePushModalOpen(false)}
          profiles={profiles}
          initialSections={basePushInitialSections}
          baseSummary={{
            envCount,
            customChecksCount: (stop.customChecks || []).filter((c: any) => c.name?.trim() || c.promql?.trim()).length,
          }}
          loading={saving}
          onSubmit={handleSubmitBasePush}
        />
      )}

      {batchSchedOpen && (
        <BatchScheduleModal
          open={batchSchedOpen}
          onClose={() => setBatchSchedOpen(false)}
          defaultScriptId={Number(id)}
          initialItems={batchInitialItems}
          onScheduled={() => {
            setSelectedProfIds(new Set());
            qc.invalidateQueries({ queryKey: ['schedule'] });
            qc.invalidateQueries({ queryKey: ['schedule-catalog-for-batch'] });
          }}
        />
      )}
    </div>
  );
}

export function LoadStudioPage() {
  const { id } = useParams<{ id: string }>();
  return <LoadStudioPageInner key={id} />;
}
