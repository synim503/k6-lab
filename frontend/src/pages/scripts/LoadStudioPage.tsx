import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  Modal,
  openModalStack,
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
  K6Stage,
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
import { fmtDurationSec, fmtShortDate, naturalCompare, parseDurationToSec, sortProfilesSmart } from '@/lib/utils';
import {
  Activity,
  AlertTriangle,
  ArrowDownUp,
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
  Minimize2,
  Maximize2,
  Pencil,
  Play,
  Plus,
  Save,
  Search,
  Send,
  Settings2,
  ShieldAlert,
  Star,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { toast } from 'sonner';

ChartJS.register(CategoryScale, LinearScale, PointElement, LineElement, Title, Tooltip, Filler, Legend);

const COLORS = UNIFIED_CHART_COLORS;

const EXECUTORS = [
  { value: 'constant-arrival-rate', short: 'Постоянная оп/с', label: 'constant-arrival-rate — постоянная интенсивность' },
  { value: 'ramping-arrival-rate', short: 'Стадии оп/с', label: 'ramping-arrival-rate — интенсивность по стадиям' },
  { value: 'constant-vus', short: 'Постоянные VU', label: 'constant-vus — постоянное число VU' },
  { value: 'ramping-vus', short: 'Стадии VU', label: 'ramping-vus — VU по стадиям' },
  { value: 'per-vu-iterations', short: 'Итерации / VU', label: 'per-vu-iterations — итерации на VU' },
  { value: 'shared-iterations', short: 'Общие итерации', label: 'shared-iterations — общее число итераций' },
  { value: 'externally-controlled', short: 'REST API k6', label: 'externally-controlled — через REST API' },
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
      // Если 1-я ступень идёт парой (переход -> полка) на том же уровне warmTarget, обнуляем лишний переход после прогрева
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
  if (!pts.length) return 0;
  if (tSec < pts[0].t - 1e-6) return 0;
  if (pts[0].t > 1e-6 && tSec <= pts[0].t + 1e-6) return 0;
  if (tSec > pts[pts.length - 1].t + 1e-6) return 0;

  for (let i = 0; i < pts.length; i++) {
    if (Math.abs(pts[i].t - tSec) <= 1e-6) {
      return pts[i].v;
    }
  }

  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (b.t - a.t > 1e-6 && tSec > a.t && tSec < b.t) {
      const ratio = (tSec - a.t) / (b.t - a.t);
      return a.v + (b.v - a.v) * ratio;
    }
  }
  return pts[pts.length - 1].v;
}

function sampleTrajectoryRight(pts: TrajectoryPoint[], tSec: number, globalMaxEndSec: number): number {
  if (!pts.length) return 0;
  if (tSec < pts[0].t - 1e-6) return 0;
  const seriesEnd = pts[pts.length - 1].t;
  if (tSec > seriesEnd + 1e-6) return 0;
  if (Math.abs(tSec - seriesEnd) <= 1e-6 && seriesEnd < globalMaxEndSec - 1e-3) {
    return 0;
  }

  let lastMatch = -1;
  for (let i = 0; i < pts.length; i++) {
    if (Math.abs(pts[i].t - tSec) <= 1e-6) {
      lastMatch = i;
    }
  }
  if (lastMatch >= 0) {
    return pts[lastMatch].v;
  }

  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (b.t - a.t > 1e-6 && tSec > a.t && tSec < b.t) {
      const ratio = (tSec - a.t) / (b.t - a.t);
      return a.v + (b.v - a.v) * ratio;
    }
  }
  return pts[pts.length - 1].v;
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
        targets.length <= 5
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
        o?.name || '',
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

interface LoadOperationCardProps {
  op: any;
  idx: number;
  stageKey: string;
  canEdit: boolean;
  collapsed: boolean;
  advOpen: boolean;
  warmupOn: boolean;
  warmupDur: string;
  generatorCount: number;
  hasCopiedScenario: boolean;
  canPushSlaToProfiles: boolean;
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
  onOpenPushSla: () => void;
}

const LoadOperationCard = React.memo(function LoadOperationCard({
  op,
  idx,
  stageKey,
  canEdit,
  collapsed,
  advOpen,
  warmupDur,
  generatorCount,
  hasCopiedScenario,
  canPushSlaToProfiles,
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
  onOpenPushSla,
}: LoadOperationCardProps) {
  const opUid = String(op._uid || idx);
  const ex = op.executor || 'ramping-arrival-rate';
  const sc = op.scenario || {};
  const isRamping = isRampingExecutor(ex);
  const isArrival = ex.includes('arrival');
  const summary = useMemo(() => (collapsed ? buildOpSummary(op, warmupDur) : null), [collapsed, op, warmupDur]);

  const envList: { k: string; v: string }[] = Array.isArray(op._envRows)
    ? op._envRows
    : Object.entries(sc.env || {}).map(([k, v]) => ({ k, v: String(v ?? '') }));
  const tagsList: { k: string; v: string }[] = Array.isArray(op._tagsRows)
    ? op._tagsRows
    : Object.entries(sc.tags || {}).map(([k, v]) => ({ k, v: String(v ?? '') }));

  const advCount =
    (sc.startTime ? 1 : 0) +
    (sc.gracefulStop ? 1 : 0) +
    (sc.gracefulRampDown ? 1 : 0) +
    envList.filter((r) => r.k.trim()).length +
    tagsList.filter((r) => r.k.trim()).length;

  return (
    <Card className={`overflow-hidden ${!op.enabled ? 'opacity-65' : ''}`}>
      <div className="flex flex-wrap items-center gap-2 bg-slate-50/80 px-3.5 py-2.5 border-b border-slate-100">
        <button
          type="button"
          onClick={() => onToggleCollapse(opUid)}
          className="rounded p-1 text-slate-500 hover:bg-slate-200/60 cursor-pointer"
        >
          {collapsed ? <ChevronRight className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
        </button>
        <Switch checked={!!op.enabled} disabled={!canEdit} onChange={(v) => onUpdateOp(idx, { enabled: v })} />
        <span
          className="h-2.5 w-2.5 rounded-full shrink-0"
          style={{ backgroundColor: COLORS[idx % COLORS.length] }}
        />
        <code className="text-xs font-semibold text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded">
          {op.execFn}()
        </code>
        <Input
          value={op.name || ''}
          disabled={!canEdit}
          onChange={(e) => onUpdateOp(idx, { name: e.target.value })}
          placeholder="Название сценария"
          className="h-8 w-44 text-xs font-medium bg-white"
        />
        {!collapsed ? (
          <Select
            value={ex}
            disabled={!canEdit}
            onChange={(e) => onSwitchExecutor(idx, e.target.value)}
            className="h-8 text-xs w-72 bg-white"
          >
            {EXECUTORS.map((eItem) => (
              <option key={eItem.value} value={eItem.value}>
                {eItem.label}
              </option>
            ))}
          </Select>
        ) : (
          summary && (
            <div
              onClick={() => onToggleCollapse(opUid)}
              className="flex flex-wrap items-center gap-1.5 text-[11px] cursor-pointer"
            >
              <Badge variant="neutral">{summary.shortExec}</Badge>
              <span className="rounded-md bg-white border border-slate-200 px-2 py-0.5 font-mono font-semibold text-slate-800">
                {summary.trajectory}
              </span>
              <span className="text-slate-500">⏱ {summary.durText}</span>
              {(sc.warmup?.duration || sc.warmup?.stages) && (
                <Badge variant="warning">
                  🔥 {sc.warmup?.duration || sc.stages?.[0]?.duration || warmupDur}
                </Badge>
              )}
              <span className="text-slate-400">
                SLA p{op.slaPercentile || 95} ≤ {op.slaThresholdMs ?? 1000}мс · ош. ≤ {op.maxErrorPct ?? 1}%
              </span>
            </div>
          )
        )}

        {canEdit && (
          <div className="ml-auto flex items-center gap-1">
            <Button
              variant="ghost"
              size="xs"
              title="Скопировать настройки сценария в буфер"
              onClick={() => onCopyScenario(idx)}
            >
              <ClipboardCopy className="h-3.5 w-3.5" />
            </Button>
            {hasCopiedScenario && (
              <Button
                variant="ghost"
                size="xs"
                title="Вставить скопированный сценарий"
                onClick={() => onPasteScenario(idx)}
              >
                <ClipboardPaste className="h-3.5 w-3.5 text-indigo-600" />
              </Button>
            )}
            <Button
              variant="ghost"
              size="xs"
              title="Добавить ещё один сценарий для этой функции"
              onClick={() => onDuplicateOp(idx)}
            >
              <Copy className="h-3.5 w-3.5" />
              Дублировать
            </Button>
            {canRemove && (
              <Button variant="ghost" size="icon" onClick={() => onRemoveOp(idx)}>
                <Trash2 className="h-3.5 w-3.5 text-rose-500" />
              </Button>
            )}
          </div>
        )}
      </div>

      {!collapsed && (
        <CardBody className="space-y-3 text-xs">
          <fieldset disabled={!canEdit} className="contents">
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
            {ex === 'constant-arrival-rate' && (
              <>
                <div>
                  <label className="block text-slate-500 mb-1">Интенсивность (rate, всего на кластер)</label>
                  <FormulaInput
                    value={sc.rate ?? 50}
                    onChange={(v) => onUpdateScenario(idx, { rate: v })}
                    className="w-full"
                  />
                </div>
                <div>
                  <label className="block text-slate-500 mb-1">Интервал (timeUnit)</label>
                  <Input
                    value={sc.timeUnit ?? '1s'}
                    onChange={(e) => onUpdateScenario(idx, { timeUnit: e.target.value })}
                    className="h-7 text-xs font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-500 mb-1">Длительность</label>
                  <Input
                    value={sc.duration ?? '5m'}
                    onChange={(e) => onUpdateScenario(idx, { duration: e.target.value })}
                    className="h-7 text-xs font-mono"
                  />
                </div>
              </>
            )}

            {ex === 'ramping-arrival-rate' && (
              <>
                <div>
                  <label className="block text-slate-500 mb-1">Старт (startRate, всего на кластер)</label>
                  <FormulaInput
                    value={sc.startRate ?? 0}
                    onChange={(v) => onUpdateScenario(idx, { startRate: v })}
                    className="w-full"
                  />
                </div>
                <div>
                  <label className="block text-slate-500 mb-1">Интервал (timeUnit)</label>
                  <Input
                    value={sc.timeUnit ?? '1s'}
                    onChange={(e) => onUpdateScenario(idx, { timeUnit: e.target.value })}
                    className="h-7 text-xs font-mono"
                  />
                </div>
              </>
            )}

            {isArrival && (
              <>
                <div>
                  <label className="block text-slate-500 mb-1">preAllocatedVUs / ген.</label>
                  <FormulaInput
                    value={sc.preAllocatedVUs ?? 20}
                    integer
                    min={1}
                    onChange={(v) => onUpdateScenario(idx, { preAllocatedVUs: v })}
                    className="w-full"
                  />
                </div>
                <div>
                  <label className="block text-slate-500 mb-1">maxVUs / ген.</label>
                  <FormulaInput
                    value={sc.maxVUs ?? 100}
                    integer
                    min={1}
                    onChange={(v) => onUpdateScenario(idx, { maxVUs: v })}
                    className="w-full"
                  />
                </div>
              </>
            )}

            {(ex === 'constant-vus' ||
              ex === 'per-vu-iterations' ||
              ex === 'shared-iterations' ||
              ex === 'externally-controlled') && (
              <div>
                <label className="block text-slate-500 mb-1">VU (всего на кластер)</label>
                <FormulaInput
                  value={sc.vus ?? 10}
                  integer
                  min={1}
                  onChange={(v) => onUpdateScenario(idx, { vus: v })}
                  className="w-full"
                />
              </div>
            )}

            {ex === 'externally-controlled' && (
              <div>
                <label className="block text-slate-500 mb-1">Максимум VU (maxVUs / ген.)</label>
                <FormulaInput
                  value={sc.maxVUs ?? 50}
                  integer
                  min={1}
                  onChange={(v) => onUpdateScenario(idx, { maxVUs: v })}
                  className="w-full"
                />
                {generatorCount > 1 && (
                  <p className="mt-1 text-[11px] text-slate-400">
                    Суммарный потолок на {generatorCount} ген.:{' '}
                    <b>{Math.max(Number(sc.vus ?? 10) || 0, (Number(sc.maxVUs ?? 50) || 0) * generatorCount)}</b> VU
                  </p>
                )}
              </div>
            )}

            {ex === 'ramping-vus' && (
              <div>
                <label className="block text-slate-500 mb-1">Стартовые VU (startVUs)</label>
                <FormulaInput
                  value={sc.startVUs ?? 0}
                  integer
                  min={0}
                  onChange={(v) => onUpdateScenario(idx, { startVUs: v })}
                  className="w-full"
                />
              </div>
            )}

            {(ex === 'constant-vus' || ex === 'externally-controlled') && (
              <div>
                <label className="block text-slate-500 mb-1">Длительность</label>
                <Input
                  value={sc.duration ?? '5m'}
                  onChange={(e) => onUpdateScenario(idx, { duration: e.target.value })}
                  className="h-7 text-xs font-mono"
                />
              </div>
            )}

            {(ex === 'per-vu-iterations' || ex === 'shared-iterations') && (
              <>
                <div>
                  <label className="block text-slate-500 mb-1">Итераций</label>
                  <FormulaInput
                    value={sc.iterations ?? 100}
                    integer
                    min={1}
                    onChange={(v) => onUpdateScenario(idx, { iterations: v })}
                    className="w-full"
                  />
                </div>
                <div>
                  <label className="block text-slate-500 mb-1">Макс. длительность</label>
                  <Input
                    value={sc.maxDuration ?? '10m'}
                    onChange={(e) => onUpdateScenario(idx, { maxDuration: e.target.value })}
                    className="h-7 text-xs font-mono"
                  />
                </div>
              </>
            )}
          </div>

          {isRamping && (
            <StageConstructor
              key={stageKey}
              executor={ex}
              timeUnit={sc.timeUnit || '1s'}
              startVal={Number(isArrival ? sc.startRate : sc.startVUs) || 0}
              stages={sc.stages || []}
              warmupStagesCount={Number(sc.warmup?.stages) > 0 ? 1 : 0}
              globalWarmupDur={warmupDur}
              onChangeStages={(nextStages) => onUpdateScenario(idx, { stages: nextStages })}
            />
          )}

          </fieldset>

          <div className="flex flex-wrap items-center gap-3 pt-2 border-t border-slate-100">
            <span className="text-slate-500 font-medium">SLA операции:</span>
            <div className="flex items-center gap-1.5">
              <Select
                value={String(op.slaPercentile || 95)}
                disabled={!canEdit}
                onChange={(e) => onUpdateOp(idx, { slaPercentile: Number(e.target.value) })}
                className="h-7 w-20 text-xs"
              >
                <option value="90">p90</option>
                <option value="95">p95</option>
                <option value="99">p99</option>
              </Select>
              <span>≤</span>
              <FormulaInput
                value={op.slaThresholdMs ?? 1000}
                min={1}
                disabled={!canEdit}
                onChange={(v) => onUpdateOp(idx, { slaThresholdMs: v })}
                className="w-24"
              />
              <span className="text-slate-500">мс</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="text-slate-500">Ошибки ≤</span>
              <FormulaInput
                value={op.maxErrorPct ?? 1}
                min={0}
                disabled={!canEdit}
                onChange={(v) => onUpdateOp(idx, { maxErrorPct: v })}
                className="w-20"
              />
              <span className="text-slate-500">%</span>
            </div>
            <Select
              value={op.failureSource || 'HTTP'}
              disabled={!canEdit}
              onChange={(e) => onUpdateOp(idx, { failureSource: e.target.value })}
              className="h-7 w-40 text-xs"
            >
              <option value="HTTP">Ошибки HTTP</option>
              <option value="CHECKS">Провалы check()</option>
            </Select>
            {canPushSlaToProfiles && (
              <button
                type="button"
                onClick={onOpenPushSla}
                title="Разослать SLA операций во все или выбранные профили"
                className="inline-flex items-center gap-1 rounded-md border border-indigo-200 dark:border-indigo-500/40 bg-indigo-50/70 dark:bg-indigo-500/15 px-2 py-1 text-[11px] font-medium text-indigo-700 dark:text-indigo-200 hover:bg-indigo-100 dark:hover:bg-indigo-500/25 cursor-pointer"
              >
                <Send className="h-3 w-3" />
                В профили…
              </button>
            )}

            <button
              type="button"
              onClick={() => onToggleAdv(opUid)}
              className="ml-auto inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100 cursor-pointer"
            >
              <Settings2 className="h-3.5 w-3.5 text-slate-500" />
              Доп. параметры k6
              {advCount > 0 && <Badge variant="info">{advCount}</Badge>}
            </button>
          </div>

          {advOpen && (
            <fieldset disabled={!canEdit} className="rounded-xl border border-slate-200 bg-slate-50/60 p-3 space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <div>
                  <label className="block text-[11px] text-slate-500 mb-0.5">
                    Задержка старта (startTime)
                  </label>
                  <Input
                    value={sc.startTime ?? ''}
                    disabled={!canEdit}
                    onChange={(e) => onUpdateScenario(idx, { startTime: e.target.value })}
                    placeholder="0s (сразу)"
                    className="h-7 text-xs font-mono bg-white"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-500 mb-0.5">
                    Ожидание завершения (gracefulStop)
                  </label>
                  <Input
                    value={sc.gracefulStop ?? ''}
                    disabled={!canEdit}
                    onChange={(e) => onUpdateScenario(idx, { gracefulStop: e.target.value })}
                    placeholder="30s"
                    className="h-7 text-xs font-mono bg-white"
                  />
                </div>
                {ex === 'ramping-vus' && (
                  <div>
                    <label className="block text-[11px] text-slate-500 mb-0.5">
                      Плавное снижение VU (gracefulRampDown)
                    </label>
                    <Input
                      value={sc.gracefulRampDown ?? ''}
                      disabled={!canEdit}
                      onChange={(e) => onUpdateScenario(idx, { gracefulRampDown: e.target.value })}
                      placeholder="30s"
                      className="h-7 text-xs font-mono bg-white"
                    />
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1 border-t border-slate-200/70">
                {(['env', 'tags'] as const).map((kvField) => {
                  const rows = kvField === 'env' ? envList : tagsList;
                  return (
                    <div key={kvField} className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] font-semibold text-slate-600">
                          {kvField === 'env'
                            ? 'Локальные переменные сценария (env)'
                            : 'Теги метрик сценария (tags)'}
                        </span>
                        {canEdit && (
                          <button
                            type="button"
                            onClick={() => {
                              onUpdateScenarioKvRows(idx, kvField, [...rows, { k: '', v: '' }]);
                            }}
                            className="text-[11px] font-medium text-indigo-600 hover:underline cursor-pointer"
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
                            className="h-7 w-36 font-mono text-xs bg-white"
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
                            className="h-7 flex-1 font-mono text-xs bg-white"
                          />
                          {canEdit && (
                            <button
                              type="button"
                              onClick={() => {
                                const nextRows = rows.filter((_, rIdx) => rIdx !== pIdx);
                                onUpdateScenarioKvRows(idx, kvField, nextRows);
                              }}
                              className="text-slate-400 hover:text-rose-600 cursor-pointer"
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
        </CardBody>
      )}
    </Card>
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

  const profileParam = searchParams.get('profile');

  const { data: loadState, isLoading } = useQuery({
    queryKey: ['script-load', id, profileParam],
    queryFn: () =>
      apiFetch(`/api/v1/scripts/${id}/load${profileParam ? `?profile=${encodeURIComponent(profileParam)}` : ''}`),
  });

  // Editable form state
  const [ops, setOps] = useState<any[]>([]);
  const [generatorCount, setGeneratorCount] = useState<number>(1);
  const [envRows, setEnvRows] = useState<{ k: string; v: string }[]>([]);
  const [envMode, setEnvMode] = useState<'table' | 'raw'>('table');
  const [envRawText, setEnvRawText] = useState('');
  const [focusedEnvRowIdx, setFocusedEnvRowIdx] = useState<number | null>(null);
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

  const invalidateScheduleCatalogCaches = useCallback(() => {
    qc.invalidateQueries({ queryKey: ['schedule-catalog-for-batch'] });
    qc.invalidateQueries({ queryKey: ['schedule'] });
  }, [qc]);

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

  // Advanced k6 JSON config & requirements
  const [advOpen, setAdvOpen] = useState(false);
  const [editedConfig, setEditedConfig] = useState('');
  const [reqInfo, setReqInfo] = useState<{ maxVus: string; totalDuration: string } | null>(null);
  const [reqLoading, setReqLoading] = useState(false);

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
    setStop({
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
    });
    setDataFiles(f.dataFiles || []);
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
    setReqInfo(null);
    dirtyRef.current = false;
    setDirty(false);
    setAdvScenarioOpen({});
    if (nextOps.length > 4) {
      const col: Record<string, boolean> = {};
      nextOps.forEach((o: any) => {
        col[o._uid] = true;
      });
      setCollapsedOps(col);
    } else {
      setCollapsedOps({});
    }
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
    setOps((prev) => prev.map((o) => applyWarmupTransitionToOp(o, nextOn, warmupDur)));
    setDirty(true);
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
      toast.error('Длительность общего прогрева должна быть от 5s до 1h (например 30s, 2m, 5m)');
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
    if (!validateWarmupDuration()) return false;
    setSaving(true);
    try {
      const res = await apiFetch(`/api/v1/scripts/${id}/load`, {
        method: 'POST',
        body: buildPayloadForm(),
      });
      toast.success(res.message || 'Нагрузка сохранена');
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
      qc.invalidateQueries({ queryKey: ['run'] });
      qc.invalidateQueries({ queryKey: ['run-results'] });
      qc.invalidateQueries({ queryKey: ['run-metrics-history'] });
      return true;
    } catch (err: any) {
      toast.error(err.message);
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleSaveProfile = async (asNew = false): Promise<string | null> => {
    if (!validateWarmupDuration()) return null;
    let name = profileName.trim();
    if (!name) {
      toast.error('Введите название профиля');
      return null;
    }
    const profilesList: any[] = loadState?.profiles || [];
    const currentPid = loadState?.loadedProfileId ?? null;
    if (asNew) {
      const existingNames = new Set(
        profilesList.map((p: any) => String(p.name || '').trim().toLowerCase())
      );
      const curLoadedName = String(loadState?.loadedProfileName || '').trim();
      if (curLoadedName && name.toLowerCase() === curLoadedName.toLowerCase()) {
        let candidate = `${name} (копия)`;
        let seq = 2;
        while (existingNames.has(candidate.toLowerCase())) {
          candidate = `${name} (копия ${seq})`;
          seq++;
        }
        name = candidate;
        setProfileName(name);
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
          folder: profileFolder.trim(),
          profileId: targetProfileId,
          ...payload,
        },
      });
      toast.success(res.message || (asNew ? 'Новый профиль создан' : 'Профиль сохранён'));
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
      qc.invalidateQueries({ queryKey: ['run'] });
      qc.invalidateQueries({ queryKey: ['run-results'] });
      qc.invalidateQueries({ queryKey: ['run-metrics-history'] });
      return pidStr;
    } catch (err: any) {
      toast.error(err.message);
      return null;
    } finally {
      setSaving(false);
    }
  };

  const handleSaveRawConfig = async () => {
    if (loadState?.loadedProfileId != null) return;
    try {
      const res = await apiFetch(`/api/v1/scripts/${id}/load/k6-config`, {
        method: 'POST',
        body: { config: editedConfig },
      });
      toast.success(res.message);
      isRawConfigDirtyRef.current = false;
      setEditedConfig(res.plan?.configJson || '');
      qc.setQueryData(['script-load', id, profileParam], res);
    } catch (err: any) {
      toast.error(err.message);
    }
  };

  // Ctrl+S / Cmd+S shortcut
  const saveActionRef = useRef<() => void>(() => {});
  saveActionRef.current = () => {
    if (saving || !canEdit) return;
    if (loadState?.loadedProfileId) void handleSaveProfile();
    else if (!dirty && isRawConfigDirty && loadState?.plan?.configJson) void handleSaveRawConfig();
    else void handleSaveBase();
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || openModalStack.length > 0) return;
      if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === 's' || e.key === 'ы' || e.key === 'Ы')) {
        e.preventDefault();
        saveActionRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const openPushFor = (section?: BasePushSectionKey) => {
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
      qc.invalidateQueries({ queryKey: ['run'] });
      qc.invalidateQueries({ queryKey: ['run-results'] });
      qc.invalidateQueries({ queryKey: ['run-metrics-history'] });
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };

  // Memoize load-only projection of ops so editing SLA / env / tags / profileName does not recompute Chart.js
  const opsRef = useRef(ops);
  opsRef.current = ops;
  const opsLoadFingerprint = useMemo(() => buildOpsLoadFingerprint(ops), [ops]);
  const stableLoadOps = useMemo(() => opsRef.current, [opsLoadFingerprint]);

  // Accurate Piecewise-Linear Live Chart & KPI computation (with concurrent cluster peaks across timelineSamples)
  const kpiAndChart = useMemo(() => {
    const active = stableLoadOps.filter((o) => o.enabled);
    let maxDurSec = 0;
    let maxWarmupSec = warmupOn ? parseDurationToSec(warmupDur) : 0;
    const gens = Math.max(1, generatorCount);

    interface BuiltSeries {
      name: string;
      color: string;
      kind: 'rate' | 'vu';
      pts: TrajectoryPoint[];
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

    active.forEach((o, idx) => {
      const ex = o.executor || 'ramping-arrival-rate';
      const sc = o.scenario || {};
      const startSec = parseDurationToSec(sc.startTime);
      const color = COLORS[idx % COLORS.length];
      const label = o.name || o.execFn;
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
        rateSeries.push({ name: label, color, kind: 'rate', pts });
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
        rateSeries.push({ name: label, color, kind: 'rate', pts });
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
        vuSeries.push({ name: label, color, kind: 'vu', pts });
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
        vuSeries.push({ name: label, color, kind: 'vu', pts });
        maxVuTrajectories.push([{ t: startSec, v: opMaxV }, { t: endSec, v: opMaxV }]);
      }
    });

    const hasBoth = rateSeries.length > 0 && vuSeries.length > 0;
    const effectiveMode: 'rate' | 'vu' = hasBoth
      ? chartUnitMode
      : rateSeries.length > 0
      ? 'rate'
      : 'vu';
    const targetSeries = effectiveMode === 'rate' ? rateSeries : vuSeries;

    const timelineSamples = buildTimelineSamplePoints(breakpointsSec, cliffSec, maxDurSec);
    const peakRate = computePeakSumAcrossSamples(rateTrajectories, timelineSamples, maxDurSec);
    const totalMaxVus = Math.round(computePeakSumAcrossSamples(maxVuTrajectories, timelineSamples, maxDurSec));
    const totalPreVus = Math.round(computePeakSumAcrossSamples(preVuTrajectories, timelineSamples, maxDurSec));

    const fillAlpha = chartStacked ? (isDark ? 0.24 : 0.18) : isDark ? 0.14 : 0.10;
    const datasets = targetSeries.map((sr) => ({
      label: sr.name,
      data: timelineSamples.map((smp) => ({
        x: smp.xMin,
        y:
          Math.round(
            (smp.side === 'left'
              ? sampleTrajectoryLeft(sr.pts, smp.sec)
              : sampleTrajectoryRight(sr.pts, smp.sec, maxDurSec)) * 100
          ) / 100,
      })),
      borderColor: sr.color,
      backgroundColor: hexToRgba(sr.color, fillAlpha),
      borderWidth: 2.2,
      fill: chartStacked ? true : 'origin',
      tension: 0,
      pointRadius: timelineSamples.length > 28 ? 0 : 2.5,
      pointHoverRadius: 4,
    }));

    // Разметка ступеней: выбираем операцию с наибольшим числом ступеней для активной шкалы
    let stepSpans: LinearStepSpan[] = [];
    for (const o of active) {
      const ex = o.executor || 'ramping-arrival-rate';
      if (!isRampingExecutor(ex)) continue;
      const matchesMode = effectiveMode === 'rate' ? ex.includes('arrival') : !ex.includes('arrival');
      if (!matchesMode) continue;
      const cand = extractLinearStepsFromOp(o, warmupDur);
      if (cand.length > stepSpans.length) {
        stepSpans = cand;
      }
    }

    const warmupMin = maxWarmupSec > 0 ? maxWarmupSec / 60 : 0;
    const zones: LinearZoneBand[] =
      warmupMin > 0 ? [{ from: 0, to: warmupMin, kind: 'warmup', label: 'Прогрев' }] : [];

    return {
      activeCount: active.length,
      peakRate: Math.round(peakRate * 10) / 10,
      maxDurSec,
      totalMaxVus,
      totalPreVus,
      warmupMin,
      zones,
      stepSpans,
      hasBothUnits: hasBoth,
      effectiveMode,
      datasets,
    };
  }, [stableLoadOps, chartStacked, chartUnitMode, warmupOn, warmupDur, generatorCount, isDark]);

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

  const openPushSla = useCallback(() => {
    setBasePushInitialSections({
      sla: true,
      env: false,
      stop: false,
      warmup: false,
      data: false,
      generators: false,
    });
    setBasePushModalOpen(true);
  }, []);

  const execFnCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    ops.forEach((o) => {
      const fn = String(o.execFn || '');
      counts[fn] = (counts[fn] || 0) + 1;
    });
    return counts;
  }, [ops]);

  // Единый стабильный плагин зон прогрева и разметки ступеней (С1, С2, С3...) через ref без пересоздания canvas
  const chartZonesDelegateRef = useRef(
    createLinearZonesAndStepsPlugin(kpiAndChart.zones, kpiAndChart.stepSpans, isDark)
  );
  chartZonesDelegateRef.current = createLinearZonesAndStepsPlugin(
    kpiAndChart.zones,
    kpiAndChart.stepSpans,
    isDark
  );

  const chartZonesPlugin = useMemo(
    () => ({
      id: 'k6UnifiedLinearZonesLive',
      beforeDatasetsDraw(chart: any, args: any, opts: any) {
        (chartZonesDelegateRef.current.beforeDatasetsDraw as any)?.(chart, args, opts);
      },
      afterDatasetsDraw(chart: any, args: any, opts: any) {
        (chartZonesDelegateRef.current.afterDatasetsDraw as any)?.(chart, args, opts);
      },
    }),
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

  if (isLoading || !loadState) return <Spinner label="Загрузка конструктора нагрузки…" />;

  const {
    script,
    loadedProfileId,
    loadedProfileName,
    loadedProfileFolder = '',
    profiles = [],
    secretNames = [],
    scriptCharts = [],
    chartVariables = [],
    operationNames = [],
    plan,
  } = loadState;

  const activeFnSet = new Set<string>((operationNames || []).map((n: any) => String(n).trim()).filter(Boolean));
  const hasLocalEnabledOp = ops.some((o: any) => o.enabled !== false);
  const visiblePlanErrors: string[] = (plan?.errors || []).filter(
    (e: string) => !(hasLocalEnabledOp && e.startsWith('Не описана нагрузка'))
  );

  const chartVarsMap: Record<string, string> = {};
  (chartVariables || []).forEach((cv: any) => {
    if (cv?.name) chartVarsMap[cv.name] = cv.value ?? '';
  });

  const sortedProfiles = sortProfilesSmart<any>(profiles);
  const folderNames = Array.from(
    new Set(
      [
        ...sortedProfiles.map((p: any) => (p.folder || '').trim()).filter(Boolean),
        ...customFolders.map((f) => f.trim()).filter(Boolean),
      ]
    )
  ).sort(naturalCompare);

  const rootProfilesCount = sortedProfiles.filter((p: any) => !(p.folder || '').trim()).length;
  const folderCounts: Record<string, number> = {};
  for (const fn of folderNames) folderCounts[fn] = 0;
  for (const p of sortedProfiles) {
    const fn = (p.folder || '').trim();
    if (fn) folderCounts[fn] = (folderCounts[fn] || 0) + 1;
  }

  const filteredProfiles = sortedProfiles.filter((p: any) => {
    const fn = (p.folder || '').trim();
    if (activeFolderFilter === '__root__' && fn !== '') return false;
    if (activeFolderFilter !== '__all__' && activeFolderFilter !== '__root__' && fn !== activeFolderFilter) {
      return false;
    }
    const q = profSearch.trim().toLowerCase();
    if (!q) return true;
    return (p.name || '').toLowerCase().includes(q) || fn.toLowerCase().includes(q);
  });

  const enabledOpsErrorLimits = ops
    .filter((o: any) => o.enabled !== false)
    .map((o: any) => Number(o.maxErrorPct ?? 1))
    .filter((v: number) => Number.isFinite(v));
  const errSlaSummary =
    enabledOpsErrorLimits.length === 0
      ? 'из SLA операций'
      : Math.min(...enabledOpsErrorLimits) === Math.max(...enabledOpsErrorLimits)
      ? `порог из SLA: ≤ ${enabledOpsErrorLimits[0]}%`
      : `пороги из SLA: ${Math.min(...enabledOpsErrorLimits)}–${Math.max(...enabledOpsErrorLimits)}%`;

  const anyExpandedOp = ops.some((o) => o.enabled && !collapsedOps[o._uid]);

  const toggleCollapseAllOps = () => {
    if (anyExpandedOp) {
      const next: Record<string, boolean> = {};
      ops.forEach((o) => {
        next[o._uid] = true;
      });
      setCollapsedOps(next);
    } else {
      setCollapsedOps({});
    }
  };

  const insertSecretToken = (secName: string) => {
    const token = `\${secret:${secName}}`;
    if (envMode === 'raw') {
      setEnvRawText((prev) => (prev.trim() ? `${prev.trim()}\n${secName}=${token}` : `${secName}=${token}`));
      setDirty(true);
      toast.success(`Добавлена переменная ${secName}`);
      return;
    }
    if (focusedEnvRowIdx !== null && envRows[focusedEnvRowIdx]) {
      setEnvRows((prev) =>
        prev.map((r, i) =>
          i === focusedEnvRowIdx ? { k: r.k.trim() ? r.k : secName, v: token } : r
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

  const envCount =
    envMode === 'raw' ? parseEnvText(envRawText).length : envRows.filter((r) => r.k.trim()).length;

  const stopEtaSec = Math.max(1, Number(stop.consecutive) || 4) * 15;

  const handleLaunchClick = async () => {
    const targetUrl = loadedProfileId
      ? `/scripts/${script.id}/run?profile=${loadedProfileId}`
      : `/scripts/${script.id}/run`;
    if (!dirty) {
      void requestGuardedNavigate(targetUrl, navigate);
      return;
    }
    const saveFirst = await confirm({
      title: 'Сохранить изменения перед запуском?',
      message:
        'В конструкторе нагрузки есть несохранённые правки. Сохранить их сейчас, чтобы запуск прошёл с актуальными параметрами?',
      confirmText: 'Сохранить и перейти к запуску',
      variant: 'primary',
    });
    if (!saveFirst) return;
    if (loadedProfileId || profileName.trim()) {
      const savedPid = await handleSaveProfile();
      if (savedPid) {
        navigate(`/scripts/${script.id}/run?profile=${savedPid}`);
      }
    } else {
      const ok = await handleSaveBase();
      if (ok) {
        navigate(`/scripts/${script.id}/run`);
      }
    }
  };

  return (
    <div className="space-y-4 pb-20">
      <ScriptHead
        script={script}
        rightActions={
          canEdit ? (
            <Button variant="success" size="sm" loading={saving} onClick={handleLaunchClick}>
              <Play className="h-3.5 w-3.5 fill-current" />
              {loadedProfileName ? 'Запустить профиль' : 'Запустить'}
            </Button>
          ) : undefined
        }
      />

      {visiblePlanErrors.length > 0 && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-800 space-y-1">
          {visiblePlanErrors.map((e: string, i: number) => (
            <div key={i}>• {e}</div>
          ))}
        </div>
      )}

      {plan?.warnings?.length > 0 && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-900 space-y-1">
          {plan.warnings.map((w: string, i: number) => (
            <div key={i} className="flex items-start gap-1.5">
              <AlertTriangle className="h-3.5 w-3.5 text-amber-600 shrink-0 mt-0.5" />
              <span>{w}</span>
            </div>
          ))}
        </div>
      )}

      {/* Верхняя панель профилей нагрузки + быстрые якоря */}
      <Card className="p-3 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setProfilesModalOpen(true)}
              className="inline-flex items-center gap-2 rounded-xl border border-slate-300 bg-slate-50 px-3 py-1.5 text-sm font-semibold text-slate-800 hover:bg-slate-100 cursor-pointer"
            >
              <Layers className="h-4 w-4 text-indigo-600" />
              <span>
                {loadedProfileName
                  ? loadedProfileFolder
                    ? `${loadedProfileFolder} / ${loadedProfileName}`
                    : `Профиль: ${loadedProfileName}`
                  : '★ Базовый профиль скрипта'}
              </span>
              <Badge variant="info">{profiles.length}</Badge>
              <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
            </button>

            {canEdit && (
              <div className="flex flex-wrap items-center gap-1.5">
                <Input
                  value={profileName}
                  onChange={(e) => {
                    setProfileName(e.target.value);
                    setDirty(true);
                  }}
                  placeholder="Название профиля…"
                  className="h-8 text-xs w-48"
                />
                <Input
                  list="load-profile-folders-datalist"
                  value={profileFolder}
                  onChange={(e) => {
                    setProfileFolder(e.target.value);
                    setDirty(true);
                  }}
                  placeholder="Папка (необяз.)"
                  title="Папка профиля (можно выбрать существующую или ввести новую)"
                  className="h-8 text-xs w-40"
                />
                <datalist id="load-profile-folders-datalist">
                  {folderNames.map((fn) => (
                    <option key={fn} value={fn} />
                  ))}
                </datalist>
                <Button variant="outline" size="sm" loading={saving} onClick={() => void handleSaveProfile(false)}>
                  <Save className="h-3.5 w-3.5 text-emerald-600" />
                  Сохранить профиль
                </Button>
                {loadedProfileId != null && (
                  <Button
                    variant="outline"
                    size="sm"
                    loading={saving}
                    onClick={() => void handleSaveProfile(true)}
                    title="Создать новый профиль с текущими настройками, не перезаписывая открытый профиль"
                  >
                    <Plus className="h-3.5 w-3.5 text-indigo-600" />
                    Сохранить как новый
                  </Button>
                )}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5 text-xs text-slate-600">
              <span>Генераторов:</span>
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
                className="w-20"
              />
              {canEdit && loadedProfileId == null && profiles.length > 0 && (
                <button
                  type="button"
                  title="Отправить число генераторов во все или выбранные профили"
                  onClick={() => openPushFor('generators')}
                  className="inline-flex items-center gap-1 rounded-md border border-indigo-200 dark:border-indigo-500/40 bg-indigo-50/70 dark:bg-indigo-500/15 px-2 py-1 text-[11px] font-medium text-indigo-700 dark:text-indigo-200 hover:bg-indigo-100 dark:hover:bg-indigo-500/25 cursor-pointer"
                >
                  <Send className="h-3 w-3" />
                  В профили
                </button>
              )}
            </div>
            <Button variant="outline" size="sm" onClick={() => setImportModalOpen(true)}>
              {canEdit ? <ArrowDownUp className="h-3.5 w-3.5" /> : <Download className="h-3.5 w-3.5" />}
              {canEdit ? 'Импорт / экспорт' : 'Экспорт JSON'}
            </Button>
          </div>
        </div>

        {/* Навигация по разделам */}
        <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-slate-100 text-xs">
          {[
            { href: '#sec-chart', label: 'Профиль нагрузки' },
            { href: '#sec-ops', label: `Операции (${kpiAndChart.activeCount}/${ops.length})` },
            { href: '#sec-env', label: `Переменные (${envCount})` },
            { href: '#sec-stop', label: `Автостоп и SLA (${(stop.customChecks || []).length})` },
            ...(dataFiles.length > 0 ? [{ href: '#sec-data', label: `CSV данные (${dataFiles.length})` }] : []),
            { href: '#sec-json', label: 'Итоговый JSON k6' },
          ].map((nav) => (
            <a
              key={nav.href}
              href={nav.href}
              className="rounded-lg bg-slate-100/80 px-2.5 py-1 font-medium text-slate-600 hover:bg-indigo-50 hover:text-indigo-700 transition-colors"
            >
              {nav.label}
            </a>
          ))}
          {canEdit && hasUnsavedChanges && (
            <span className="ml-auto inline-flex items-center gap-1 rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800">
              ● Есть несохранённые правки (Ctrl+S)
            </span>
          )}
        </div>
      </Card>

      {/* Быстрая адресная отправка разделов базового профиля во все или выбранные профили */}
      {canEdit && loadedProfileId == null && profiles.length > 0 && (
        <Card className="p-3 bg-indigo-50/40 dark:bg-indigo-500/10 border-indigo-200/70 dark:border-indigo-500/30">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="info">
                <Send className="h-3 w-3" />
                Базовый профиль → в профили ({profiles.length})
              </Badge>
              <span className="text-slate-600 dark:text-slate-300">
                Отправьте нужный раздел во все или выбранные профили (с добавлением/перезаписью или полной заменой):
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button variant="outline" size="xs" onClick={() => openPushFor('sla')}>
                SLA операций
              </Button>
              <Button variant="outline" size="xs" onClick={() => openPushFor('env')}>
                Переменные
              </Button>
              <Button variant="outline" size="xs" onClick={() => openPushFor('stop')}>
                Автостоп и PromQL
              </Button>
              <Button size="xs" onClick={() => openPushFor()}>
                <Send className="h-3.5 w-3.5" />
                Настроить отправку…
              </Button>
            </div>
          </div>
        </Card>
      )}

      {/* Живой график + KPI + Общий прогрев */}
      <div id="sec-chart" className="grid grid-cols-1 lg:grid-cols-12 gap-4 scroll-mt-4">
        <Card className="lg:col-span-8 p-4 flex flex-col">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <div className="text-xs font-semibold text-slate-800 flex flex-wrap items-center gap-1.5">
              <Activity className="h-4 w-4 text-indigo-600" />
              Визуальный профиль нагрузки
              {kpiAndChart.stepSpans.length >= 2 && (
                <Badge variant="info">Ступеней: {kpiAndChart.stepSpans.length}</Badge>
              )}
              {kpiAndChart.warmupMin > 0 && (
                <Badge variant="warning">Прогрев {warmupDur}</Badge>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              {kpiAndChart.hasBothUnits && (
                <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setChartUnitMode('rate')}
                    className={`rounded-md px-2 py-0.5 font-semibold cursor-pointer ${
                      kpiAndChart.effectiveMode === 'rate' ? 'bg-indigo-600 text-white' : 'text-slate-600'
                    }`}
                  >
                    оп/с
                  </button>
                  <button
                    type="button"
                    onClick={() => setChartUnitMode('vu')}
                    className={`rounded-md px-2 py-0.5 font-semibold cursor-pointer ${
                      kpiAndChart.effectiveMode === 'vu' ? 'bg-indigo-600 text-white' : 'text-slate-600'
                    }`}
                  >
                    VU
                  </button>
                </div>
              )}
              <Button variant="outline" size="xs" onClick={() => setChartStacked((v) => !v)}>
                {chartStacked ? 'Суммарно (стек)' : 'Отдельные линии'}
              </Button>
            </div>
          </div>
          <div className="h-60 w-full">
            {kpiAndChart.datasets.length === 0 ? (
              <div className="h-full flex items-center justify-center text-xs text-slate-400">
                Включите хотя бы одну операцию, чтобы увидеть кривую нагрузки
              </div>
            ) : (
              <Line
                key={`ld-chart-${isDark}`}
                data={loadChartData}
                plugins={[chartZonesPlugin]}
                options={loadChartOptions}
              />
            )}
          </div>
        </Card>

        <div className="lg:col-span-4 space-y-3">
          <div className="grid grid-cols-2 gap-2.5">
            <Card className="p-3">
              <div className="text-[11px] text-slate-500">Активные операции</div>
              <div className="text-lg font-bold text-slate-900 mt-0.5">
                {kpiAndChart.activeCount} / {ops.length}
              </div>
              {generatorCount > 1 && (
                <div className="text-[11px] text-indigo-600 mt-0.5">на {generatorCount} генераторах</div>
              )}
            </Card>
            <Card className="p-3">
              <div className="text-[11px] text-slate-500">
                {kpiAndChart.peakRate > 0 ? 'Пик интенсивности (всего на кластер)' : 'Пик нагрузки (VU)'}
              </div>
              <div className="text-lg font-bold text-slate-900 mt-0.5">
                {kpiAndChart.peakRate > 0
                  ? `${kpiAndChart.peakRate} оп/с`
                  : kpiAndChart.totalMaxVus > 0
                  ? `${kpiAndChart.totalMaxVus} VU`
                  : '—'}
              </div>
              {generatorCount > 1 && kpiAndChart.peakRate > 0 && (
                <div className="text-[11px] text-slate-500 mt-0.5">
                  ≈ {Math.round((kpiAndChart.peakRate / generatorCount) * 10) / 10} оп/с на ген.
                </div>
              )}
            </Card>
            <Card className="p-3">
              <div className="text-[11px] text-slate-500">Общая длительность</div>
              <div className="text-lg font-bold text-slate-900 mt-0.5">{fmtDurationSec(kpiAndChart.maxDurSec)}</div>
              {warmupOn && <div className="text-[11px] text-amber-700 mt-0.5">вкл. прогрев {warmupDur}</div>}
            </Card>
            <Card className="p-3">
              <div className="text-[11px] text-slate-500">Пул VU (всего)</div>
              <div className="text-lg font-bold text-slate-900 mt-0.5">{kpiAndChart.totalMaxVus || '—'}</div>
              {kpiAndChart.totalPreVus > 0 && (
                <div className="text-[11px] text-slate-500 mt-0.5">preAlloc: {kpiAndChart.totalPreVus}</div>
              )}
            </Card>
          </div>

          <Card className="p-3.5 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <Switch
                checked={warmupOn}
                disabled={!canEdit}
                onChange={toggleGlobalWarmup}
                label={
                  <span className="inline-flex items-center gap-1 font-semibold text-xs">
                    <Flame className="h-3.5 w-3.5 text-amber-500" />
                    Общий прогрев
                  </span>
                }
              />
              <div className="flex items-center gap-1.5">
                <Input
                  value={warmupDur}
                  disabled={!warmupOn || !canEdit}
                  onChange={(e) => changeGlobalWarmupDur(e.target.value)}
                  placeholder="2m"
                  className="h-7 w-20 text-xs font-mono"
                />
                {canEdit && loadedProfileId == null && profiles.length > 0 && (
                  <button
                    type="button"
                    title="Отправить настройку общего прогрева во все или выбранные профили"
                    onClick={() => openPushFor('warmup')}
                    className="inline-flex items-center gap-1 rounded-md border border-indigo-200 dark:border-indigo-500/40 bg-indigo-50/70 dark:bg-indigo-500/15 px-2 py-1 text-[11px] font-medium text-indigo-700 dark:text-indigo-200 hover:bg-indigo-100 dark:hover:bg-indigo-500/25 cursor-pointer"
                  >
                    <Send className="h-3 w-3" />
                    В профили
                  </button>
                )}
              </div>
            </div>
            {canEdit && (
              <div className="flex items-center gap-1.5">
                {['30s', '1m', '2m', '5m'].map((p) => (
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
                    className={`rounded-md border px-2 py-0.5 text-[11px] font-mono cursor-pointer ${
                      warmupOn && warmupDur === p
                        ? 'border-amber-400 bg-amber-100 text-amber-900 font-semibold'
                        : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-amber-50 hover:border-amber-300'
                    }`}
                  >
                    {p}
                  </button>
                ))}
              </div>
            )}
            <p className="text-[11px] text-slate-500 leading-snug">
              Плавно выводит нагрузку с 0 до интенсивности 1-й ступени за указанную длительность. Ошибки и время ответа на прогреве не портят итоги и SLA ступеней.
            </p>
          </Card>
        </div>
      </div>

      {/* Раздел 1: Операции и сценарии */}
      <div id="sec-ops" className="space-y-2.5 scroll-mt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-bold text-slate-900">Операции и сценарии ({ops.length})</h2>
          <div className="flex flex-wrap items-center gap-2">
            {canEdit && loadedProfileId == null && profiles.length > 0 && (
              <Button variant="secondary" size="xs" onClick={() => openPushFor('sla')}>
                <Send className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                Отправить SLA в профили ({profiles.length})
              </Button>
            )}
            <div className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setOnlyEnabled(false)}
                className={`rounded-md px-2.5 py-1 font-medium cursor-pointer ${
                  !onlyEnabled ? 'bg-indigo-600 text-white' : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                Все ({ops.length})
              </button>
              <button
                type="button"
                onClick={() => setOnlyEnabled(true)}
                className={`rounded-md px-2.5 py-1 font-medium cursor-pointer ${
                  onlyEnabled ? 'bg-indigo-600 text-white' : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                Вкл. ({kpiAndChart.activeCount})
              </button>
            </div>
            <Button variant="outline" size="xs" onClick={toggleCollapseAllOps}>
              {anyExpandedOp ? (
                <>
                  <Minimize2 className="h-3.5 w-3.5" />
                  Свернуть все
                </>
              ) : (
                <>
                  <Maximize2 className="h-3.5 w-3.5" />
                  Развернуть все
                </>
              )}
            </Button>
            <Input
              value={opSearch}
              onChange={(e) => setOpSearch(e.target.value)}
              placeholder="Фильтр операций…"
              className="h-8 w-48 text-xs"
            />
          </div>
        </div>

        <div className="space-y-2.5">
          {ops.map((op, idx) => {
            if (onlyEnabled && !op.enabled) return null;
            if (
              opSearch.trim() &&
              !`${op.name} ${op.execFn}`.toLowerCase().includes(opSearch.trim().toLowerCase())
            ) {
              return null;
            }
            const opIdentity = `${profileParam || 'base'}:${op.exec || op.execFn || idx}:${op._uid || idx}`;
            return (
              <LoadOperationCard
                key={opIdentity}
                stageKey={opIdentity}
                canEdit={canEdit}
                op={op}
                idx={idx}
                collapsed={!!collapsedOps[op._uid]}
                advOpen={!!advScenarioOpen[op._uid]}
                warmupOn={warmupOn}
                warmupDur={warmupDur}
                generatorCount={generatorCount}
                hasCopiedScenario={!!copiedScenario}
                canPushSlaToProfiles={canEdit && loadedProfileId == null && profiles.length > 0}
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
                onOpenPushSla={openPushSla}
              />
            );
          })}
        </div>
      </div>

      {/* Раздел 2: Переменные окружения и секреты */}
      <Card id="sec-env" className="scroll-mt-4">
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-sm">Переменные окружения и секреты ({envCount})</span>
            <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-xs">
              <button
                type="button"
                onClick={() => {
                  if (envMode === 'raw') {
                    const parsed = parseEnvText(envRawText);
                    setEnvRows(parsed.length > 0 ? parsed : [{ k: '', v: '' }]);
                    setEnvMode('table');
                  }
                }}
                className={`rounded-md px-2.5 py-0.5 font-medium cursor-pointer ${
                  envMode === 'table' ? 'bg-indigo-600 text-white' : 'text-slate-600'
                }`}
              >
                Таблица
              </button>
              <button
                type="button"
                onClick={() => {
                  if (envMode === 'table') {
                    setEnvRawText(formatEnvRows(envRows));
                    setEnvMode('raw');
                  }
                }}
                className={`rounded-md px-2.5 py-0.5 font-medium cursor-pointer ${
                  envMode === 'raw' ? 'bg-indigo-600 text-white' : 'text-slate-600'
                }`}
              >
                .env Текст
              </button>
            </div>
          </div>

          {canEdit && (
            <div className="flex flex-wrap items-center gap-2">
              {loadedProfileId == null && profiles.length > 0 && (
                <Button variant="secondary" size="xs" onClick={() => openPushFor('env')}>
                  <Send className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                  Отправить в профили ({profiles.length})
                </Button>
              )}
              <Link to="/secrets" className="text-xs text-indigo-600 hover:underline inline-flex items-center gap-1">
                <KeyRound className="h-3.5 w-3.5" />
                Хранилище секретов
                <ExternalLink className="h-3 w-3" />
              </Link>
              {envMode === 'table' && (
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => {
                    setEnvRows((prev) => [...prev, { k: '', v: '' }]);
                    setDirty(true);
                  }}
                >
                  <Plus className="h-3.5 w-3.5" />
                  Переменная
                </Button>
              )}
            </div>
          )}
        </CardHeader>
        <CardBody className="space-y-2.5">
          {canEdit && secretNames.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="text-slate-500">
                Секреты (клик подставит в выбранное поле или добавит строку):
              </span>
              {secretNames.map((sn: string) => (
                <button
                  key={sn}
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => insertSecretToken(sn)}
                  className="rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-[11px] text-slate-700 hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700 cursor-pointer"
                >
                  {`\${secret:${sn}}`}
                </button>
              ))}
            </div>
          )}

          {envMode === 'table' ? (
            <div className="space-y-2">
              {envRows.map((row, rIdx) => (
                <div key={rIdx} className="flex items-center gap-2">
                  <Input
                    value={row.k}
                    disabled={!canEdit}
                    onFocus={() => setFocusedEnvRowIdx(rIdx)}
                    onChange={(e) => {
                      setEnvRows((prev) => prev.map((it, i) => (i === rIdx ? { ...it, k: e.target.value } : it)));
                      setDirty(true);
                    }}
                    placeholder="BASE_URL"
                    className="h-8 w-64 font-mono text-xs"
                  />
                  <Input
                    value={row.v}
                    disabled={!canEdit}
                    onFocus={() => setFocusedEnvRowIdx(rIdx)}
                    onChange={(e) => {
                      setEnvRows((prev) => prev.map((it, i) => (i === rIdx ? { ...it, v: e.target.value } : it)));
                      setDirty(true);
                    }}
                    placeholder="https://... или ${secret:NAME}"
                    className="h-8 flex-1 font-mono text-xs"
                  />
                  {canEdit && (
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => {
                        setEnvRows((prev) => {
                          const next = prev.filter((_, i) => i !== rIdx);
                          return next.length > 0 ? next : [{ k: '', v: '' }];
                        });
                        setDirty(true);
                      }}
                    >
                      <X className="h-4 w-4 text-slate-400 hover:text-rose-600" />
                    </Button>
                  )}
                </div>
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
      </Card>

      {/* Раздел 3: Автостоп и кастомные проверки Prometheus */}
      <Card id="sec-stop" className="scroll-mt-4 border-slate-300/90 shadow-xs">
        <CardHeader className="bg-slate-50/80 border-b border-slate-200">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-indigo-600 text-white shadow-2xs">
              <ShieldAlert className="h-4 w-4" />
            </div>
            <div>
              <div className="font-bold text-sm text-slate-900">Автостоп и метрики SLA Prometheus</div>
              <div className="text-[11px] text-slate-600">
                Серверная защита прогона по метрикам k6 и целевой инфраструктуры
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {canEdit && loadedProfileId == null && profiles.length > 0 && (
              <Button variant="secondary" size="xs" onClick={() => openPushFor('stop')}>
                <Send className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                Отправить в профили ({profiles.length})
              </Button>
            )}
            <Badge variant="info">
              Реакция ≈ {stopEtaSec} с ({stop.consecutive ?? 4} × 15 с)
            </Badge>
          </div>
        </CardHeader>

        <CardBody className="space-y-5 text-xs">
          <fieldset disabled={!canEdit} className="contents">
          {/* Общие параметры срабатывания ВСЕГО автостопа (включая +1 контрольную ступень) */}
          <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-indigo-200/80 bg-indigo-50/45 px-4 py-3">
            <div className="space-y-0.5 min-w-[240px] flex-1">
              <Switch
                checked={stop.extraStepOnMaxSearch !== false}
                onChange={(v) => {
                  setStop({ ...stop, extraStepOnMaxSearch: v });
                  setDirty(true);
                }}
                label={
                  <span className="text-xs font-bold text-slate-900">
                    +1 контрольная ступень при срабатывании автостопа
                  </span>
                }
              />
              <p className="text-[11px] text-slate-600 pl-10">
                Действует для <b>всех</b> критериев ниже и PromQL-правил: на ступенчатом тесте после пробоя ступени N проходит ещё ступень N+1 для фиксации деградации и останавливает прогон.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5">
                <span className="font-medium text-slate-700">Окно оценки:</span>
                <FormulaInput
                  value={stop.windowSec ?? 60}
                  integer
                  min={15}
                  onChange={(v) => {
                    setStop({ ...stop, windowSec: Math.max(15, v) });
                    setDirty(true);
                  }}
                  suffix="с"
                  className="w-24"
                />
              </div>
              <div className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5">
                <span className="font-medium text-slate-700">Проверок подряд:</span>
                <FormulaInput
                  value={stop.consecutive ?? 4}
                  integer
                  min={1}
                  onChange={(v) => {
                    setStop({ ...stop, consecutive: Math.max(1, v) });
                    setDirty(true);
                  }}
                  suffix="раз"
                  className="w-24"
                />
              </div>
            </div>
          </div>

          {/* 4 карточки встроенных критериев k6 с чётким контрастом включено/выключено */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
            {/* 1. Падение интенсивности */}
            <div
              className={`rounded-xl border p-3.5 space-y-2.5 transition-colors ${
                stop.rateEnabled
                  ? 'border-indigo-300 bg-white shadow-2xs ring-1 ring-indigo-500/10'
                  : 'border-slate-200 bg-slate-50/80 opacity-70'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <Switch
                  checked={!!stop.rateEnabled}
                  onChange={(v) => {
                    setStop({ ...stop, rateEnabled: v });
                    setDirty(true);
                  }}
                  label={<span className="text-xs font-bold text-slate-900">Падение интенсивности</span>}
                />
              </div>
              <div className="flex items-center justify-between gap-2 pt-0.5">
                <span className="text-slate-600 font-medium">Мин. от плана:</span>
                <FormulaInput
                  disabled={!stop.rateEnabled}
                  value={stop.minRatePct ?? 90}
                  min={1}
                  onChange={(v) => {
                    setStop({ ...stop, minRatePct: v });
                    setDirty(true);
                  }}
                  suffix="%"
                  className="w-24"
                />
              </div>
              <div className="text-[11px] text-slate-500 leading-snug">
                Остановка, если фактический RPS не дотягивает до целевого плана.
              </div>
            </div>

            {/* 2. Дроп операций в моменте */}
            <div
              className={`rounded-xl border p-3.5 space-y-2.5 transition-colors ${
                stop.droppedEnabled
                  ? 'border-indigo-300 bg-white shadow-2xs ring-1 ring-indigo-500/10'
                  : 'border-slate-200 bg-slate-50/80 opacity-70'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <Switch
                  checked={!!stop.droppedEnabled}
                  onChange={(v) => {
                    setStop({ ...stop, droppedEnabled: v });
                    setDirty(true);
                  }}
                  label={<span className="text-xs font-bold text-slate-900">Дроп операций в моменте</span>}
                />
              </div>
              <div className="flex items-center justify-between gap-2 pt-0.5">
                <span className="text-slate-600 font-medium">Макс. доля сейчас:</span>
                <FormulaInput
                  disabled={!stop.droppedEnabled}
                  value={stop.maxDroppedPct ?? 1}
                  min={0}
                  onChange={(v) => {
                    setStop({ ...stop, maxDroppedPct: v });
                    setDirty(true);
                  }}
                  suffix="%"
                  className="w-24"
                />
              </div>
              <div className="text-[11px] text-slate-500 leading-snug">
                Смотрит мгновенную скорость пропусков k6 за текущий 15с тик, а не сумму с начала теста.
              </div>
            </div>

            {/* 3. Превышение времени ответа */}
            <div
              className={`rounded-xl border p-3.5 space-y-2.5 transition-colors ${
                stop.percentileEnabled
                  ? 'border-indigo-300 bg-white shadow-2xs ring-1 ring-indigo-500/10'
                  : 'border-slate-200 bg-slate-50/80 opacity-70'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <Switch
                  checked={!!stop.percentileEnabled}
                  onChange={(v) => {
                    setStop({ ...stop, percentileEnabled: v });
                    setDirty(true);
                  }}
                  label={<span className="text-xs font-bold text-slate-900">Деградация времени ответа</span>}
                />
              </div>
              <div className="flex items-center justify-between gap-2 pt-0.5">
                <span className="text-slate-600 font-medium">Множитель к SLA:</span>
                <FormulaInput
                  disabled={!stop.percentileEnabled || !canEdit}
                  value={stop.slaMultiplier ?? 1.5}
                  min={1}
                  onChange={(v) => {
                    setStop({ ...stop, slaMultiplier: v });
                    setDirty(true);
                  }}
                  suffix="×"
                  className="w-24"
                />
              </div>
              <div className="text-[11px] text-slate-500 leading-snug">
                Сравнивает перцентиль операции с её порогом SLA × множитель.
              </div>
            </div>

            {/* 4. Превышение % ошибок */}
            <div
              className={`rounded-xl border p-3.5 space-y-2.5 transition-colors ${
                stop.errorsEnabled
                  ? 'border-indigo-300 bg-white shadow-2xs ring-1 ring-indigo-500/10'
                  : 'border-slate-200 bg-slate-50/80 opacity-70'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <Switch
                  checked={!!stop.errorsEnabled}
                  onChange={(v) => {
                    setStop({ ...stop, errorsEnabled: v });
                    setDirty(true);
                  }}
                  label={<span className="text-xs font-bold text-slate-900">Превышение % ошибок</span>}
                />
              </div>
              <div className="pt-0.5">
                <span className="inline-flex items-center rounded-md border border-slate-200 bg-slate-50 px-2 py-1 font-mono text-[11px] font-semibold text-slate-800">
                  {errSlaSummary}
                </span>
              </div>
              <div className="text-[11px] text-slate-500 leading-snug">
                Индивидуальный порог ошибок задаётся в блоке SLA каждой операции выше.
              </div>
            </div>
          </div>

          {/* Кастомные PromQL проверки */}
          <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="font-bold text-sm text-slate-900">
                  Инфраструктурные и прикладные метрики Prometheus
                </div>
              </div>
              {canEdit && (
              <div className="flex flex-wrap items-center gap-1.5">
                {scriptCharts.some((c: any) => Array.isArray(c.queries) && c.queries.some((q: any) => q?.promql?.trim())) && (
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
                    className="h-8 text-xs w-56 bg-white"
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
                  variant="primary"
                  size="xs"
                  onClick={() => {
                    setStop({
                      ...stop,
                      customChecks: [
                        ...(stop.customChecks || []),
                        { name: '', promql: '', cmp: 'LTE', threshold: 80, unit: '%', agg: 'WORST', stepSla: true, autoStop: false },
                      ],
                    });
                    setDirty(true);
                  }}
                >
                  <Plus className="h-3.5 w-3.5" />
                  Своё правило PromQL
                </Button>
              </div>
              )}
            </div>

            {(!stop.customChecks || stop.customChecks.length === 0) ? (
              <div className="rounded-xl border border-dashed border-slate-300 bg-white/80 px-4 py-4 text-center text-xs text-slate-500">
                Правила Prometheus не заданы.
              </div>
            ) : (
              <div className="space-y-3">
                {(stop.customChecks || []).map((cc: any, cIdx: number) => {
                  const isSla = cc.stepSla !== false;
                  const isAutoStop = !!cc.autoStop;
                  const neitherActive = !isSla && !isAutoStop;
                  return (
                    <div
                      key={cIdx}
                      className="rounded-xl border border-slate-300/90 bg-white p-3.5 shadow-2xs space-y-2.5"
                    >
                      <div className="flex flex-wrap items-end gap-2.5">
                        <div className="flex-1 min-w-[200px]">
                          <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                            Название правила #{cIdx + 1}
                          </label>
                          <Input
                            value={cc.name || ''}
                            onChange={(e) => {
                              const next = [...stop.customChecks];
                              next[cIdx] = { ...next[cIdx], name: e.target.value };
                              setStop({ ...stop, customChecks: next });
                              setDirty(true);
                            }}
                            placeholder="Например: Утилизация CPU серверов"
                            className="h-8 text-xs font-medium bg-white"
                          />
                        </div>

                        <div className="w-24">
                          <label className="block text-[11px] font-semibold text-slate-600 mb-1">Норма</label>
                          <Select
                            value={cc.cmp || 'LTE'}
                            onChange={(e) => {
                              const next = [...stop.customChecks];
                              next[cIdx] = { ...next[cIdx], cmp: e.target.value };
                              setStop({ ...stop, customChecks: next });
                              setDirty(true);
                            }}
                            className="h-8 text-xs font-semibold bg-white"
                          >
                            <option value="LTE">≤ (не выше)</option>
                            <option value="LT">&lt; (строго ниже)</option>
                            <option value="GTE">≥ (не ниже)</option>
                            <option value="GT">&gt; (строго выше)</option>
                          </Select>
                        </div>

                        <div className="w-28">
                          <label className="block text-[11px] font-semibold text-slate-600 mb-1">Порог</label>
                          <FormulaInput
                            value={cc.threshold ?? 80}
                            onChange={(v) => {
                              const next = [...stop.customChecks];
                              next[cIdx] = { ...next[cIdx], threshold: v };
                              setStop({ ...stop, customChecks: next });
                              setDirty(true);
                            }}
                            className="w-full"
                          />
                        </div>

                        <div className="w-20">
                          <label className="block text-[11px] font-semibold text-slate-600 mb-1">Ед. изм.</label>
                          <Input
                            value={cc.unit || ''}
                            onChange={(e) => {
                              const next = [...stop.customChecks];
                              next[cIdx] = { ...next[cIdx], unit: e.target.value };
                              setStop({ ...stop, customChecks: next });
                              setDirty(true);
                            }}
                            placeholder="%, мс…"
                            className="h-8 text-xs bg-white"
                          />
                        </div>

                        <div className="w-44">
                          <label className="block text-[11px] font-semibold text-slate-600 mb-1">За ступень</label>
                          <Select
                            value={(cc.agg || 'WORST').toUpperCase()}
                            onChange={(e) => {
                              const next = [...stop.customChecks];
                              next[cIdx] = { ...next[cIdx], agg: e.target.value };
                              setStop({ ...stop, customChecks: next });
                              setDirty(true);
                            }}
                            className="h-8 text-xs font-medium bg-white"
                            title="Как агрегировать точки метрики на полке удержания ступени"
                          >
                            <option value="WORST">Худшее за ступень</option>
                            <option value="AVG">Среднее за ступень</option>
                            <option value="P95">95-й перцентиль (p95)</option>
                            <option value="LAST">На конец ступени</option>
                          </Select>
                        </div>

                        <div className="flex items-center gap-2 pb-0.5">
                          <label
                            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-semibold cursor-pointer select-none transition-colors ${
                              isSla
                                ? 'border-emerald-300 bg-emerald-50 text-emerald-900'
                                : 'border-slate-200 bg-slate-50 text-slate-500'
                            }`}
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
                            SLA ступени
                          </label>

                          <label
                            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-semibold cursor-pointer select-none transition-colors ${
                              isAutoStop
                                ? 'border-rose-300 bg-rose-50 text-rose-900'
                                : 'border-slate-200 bg-slate-50 text-slate-500'
                            }`}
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
                        </div>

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
                        <div className="text-[11px] text-slate-600 dark:text-slate-300 bg-slate-100/80 dark:bg-[#1b2438] border border-slate-200 dark:border-[#31405e] rounded-lg px-2.5 py-1">
                          Режим «Только наблюдение»: метрика не влияет на SLA ступени и автостоп, фактическое значение выводится справочно в прогоне и отчёте.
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
                        variables={Object.keys(chartVarsMap)}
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
      </Card>

      {/* Раздел 4: Тестовые данные CSV */}
      {dataFiles.length > 0 && (
        <Card id="sec-data" className="scroll-mt-4">
          <CardHeader>
            <span className="font-semibold text-sm">Тестовые данные ({dataFiles.length})</span>
            {canEdit && loadedProfileId == null && profiles.length > 0 && (
              <Button variant="secondary" size="xs" onClick={() => openPushFor('data')}>
                <Send className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                Отправить в профили ({profiles.length})
              </Button>
            )}
          </CardHeader>
          <CardBody className="p-0">
            <fieldset disabled={!canEdit} className="contents">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 text-slate-500 border-b border-slate-100">
                <tr>
                  <th className="text-left px-4 py-2">Файл</th>
                  <th className="text-left px-3 py-2">Режим деления</th>
                  <th className="text-center px-3 py-2">Заголовок</th>
                  <th className="text-center px-4 py-2">Расходуется</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {dataFiles.map((df, dIdx) => (
                  <tr key={df.path}>
                    <td className="px-4 py-2 font-mono">{df.path}</td>
                    <td className="px-3 py-2">
                      <Select
                        value={df.mode || 'SHARED'}
                        onChange={(e) => {
                          setDataFiles((prev) =>
                            prev.map((it, i) => (i === dIdx ? { ...it, mode: e.target.value } : it))
                          );
                          setDirty(true);
                        }}
                        className="h-7 w-44 text-xs"
                      >
                        <option value="SHARED">Общий (на всех одинаковый)</option>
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
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </fieldset>
          </CardBody>
        </Card>
      )}

      {/* Раздел 5: Итоговый конфиг k6 и расчёт ресурсов */}
      <Card id="sec-json" className="scroll-mt-4">
        <div
          onClick={() => setAdvOpen((v) => !v)}
          className="flex items-center justify-between px-4 py-3 cursor-pointer hover:bg-slate-50/70"
        >
          <div className="flex items-center gap-2 font-semibold text-sm text-slate-800">
            {advOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
            Итоговый конфиг k6 и требования к ресурсам
            {plan?.overridePaths?.length > 0 && (
              <Badge variant="warning">ручных правок: {plan.overridePaths.length}</Badge>
            )}
          </div>
        </div>
        {advOpen && (
          <CardBody className="border-t border-slate-100 space-y-3">
            {loadedProfileId != null && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 dark:border-amber-500/40 dark:bg-amber-950/30 px-3 py-2 text-xs text-amber-900 dark:text-amber-200 flex items-center gap-2">
                <AlertTriangle className="h-3.5 w-3.5 text-amber-600 shrink-0" />
                <span>
                  Ручные переопределения сырого JSON k6 действуют только для <b>базовой нагрузки скрипта</b> и отключены при открытом профиле «{loadedProfileName}».
                </span>
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                {canEdit && plan?.configJson && (
                  <Button
                    size="xs"
                    disabled={loadedProfileId != null}
                    title={
                      loadedProfileId != null
                        ? 'Переключитесь на базовый профиль, чтобы редактировать сырой JSON k6'
                        : undefined
                    }
                    onClick={() => void handleSaveRawConfig()}
                  >
                    Сохранить правки JSON
                  </Button>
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
                {editedConfig && (
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() => {
                      navigator.clipboard?.writeText(editedConfig);
                      toast.success('JSON конфиг скопирован');
                    }}
                  >
                    <Copy className="h-3.5 w-3.5" />
                    Копировать JSON
                  </Button>
                )}
                {plan?.configJson && (
                  <a
                    download
                    href={`/scripts/${script.id}/config.json${
                      loadedProfileId ? `?profile=${loadedProfileId}` : ''
                    }`}
                  >
                    <Button type="button" variant="outline" size="xs">
                      <Download className="h-3.5 w-3.5" />
                      Скачать config.json
                    </Button>
                  </a>
                )}
              </div>

              {canEdit && (
                <Button
                  variant="outline"
                  size="xs"
                  loading={reqLoading}
                  onClick={async () => {
                    setReqLoading(true);
                    try {
                      const res = await apiFetch(
                        `/api/v1/scripts/${id}/load/requirements${loadedProfileId ? `?profile=${loadedProfileId}` : ''}`,
                        { method: 'POST' }
                      );
                      setReqInfo(res);
                    } catch (err: any) {
                      toast.error(err.message);
                    } finally {
                      setReqLoading(false);
                    }
                  }}
                >
                  Рассчитать (k6 inspect --execution-requirements)
                </Button>
              )}
            </div>

            {reqInfo && (
              <div className="rounded-lg bg-slate-100 px-3 py-2 text-xs text-slate-700 flex gap-6">
                <span>
                  Максимум VU: <b>{reqInfo.maxVus}</b>
                </span>
                <span>
                  Общая длительность: <b>{reqInfo.totalDuration}</b>
                </span>
              </div>
            )}

            {!plan?.configJson && !editedConfig ? (
              <div className="rounded-xl border border-dashed border-slate-300 dark:border-[#32405f] bg-slate-50/70 dark:bg-[#101624] px-4 py-8 text-center text-xs text-slate-500 dark:text-slate-400">
                Сохраните нагрузку, чтобы увидеть расчётный JSON конфиг k6
              </div>
            ) : (
              <MonacoEditor
                value={editedConfig}
                onChange={setEditedConfig}
                language="json"
                readOnly={!!loadedProfileId || !canEdit || !plan?.configJson}
                height="340px"
                onSaveShortcut={() => {
                  if (!loadedProfileId && canEdit && plan?.configJson) {
                    void handleSaveRawConfig();
                  }
                }}
              />
            )}
          </CardBody>
        )}
      </Card>

      {/* Липкая нижняя панель сохранения */}
      {canEdit && (
        <div className="fixed bottom-0 left-0 right-0 z-30 border-t border-slate-200 dark:border-[#2c3955] bg-white/95 dark:bg-[#141a27]/95 backdrop-blur-xs px-4 py-2.5 shadow-lg">
          <div className="mx-auto max-w-[1600px] flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {loadedProfileId ? (
                <>
                  <Button variant="primary" size="sm" loading={saving} onClick={() => void handleSaveProfile(false)}>
                    <Save className="h-4 w-4" />
                    Сохранить профиль «{profileName || loadedProfileName}»
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    loading={saving}
                    onClick={() => void handleSaveProfile(true)}
                    title="Создать новый профиль с текущими настройками, не перезаписывая открытый профиль"
                  >
                    <Plus className="h-4 w-4 text-indigo-600" />
                    Сохранить как новый
                  </Button>
                  <Button variant="outline" size="sm" loading={saving} onClick={() => void handleSaveBase()}>
                    Записать в базовую нагрузку
                  </Button>
                </>
              ) : (
                <Button variant="primary" size="sm" loading={saving} onClick={() => void handleSaveBase()}>
                  <Save className="h-4 w-4" />
                  {profiles.length > 0 ? 'Сохранить базовую нагрузку' : 'Сохранить нагрузку'}
                </Button>
              )}
              <span className="text-xs text-slate-400 hidden sm:inline">
                {hasUnsavedChanges ? 'Есть несохранённые изменения · Ctrl+S' : 'Все изменения сохранены'}
              </span>
            </div>
            <Link to={`/scripts/${script.id}`}>
              <Button variant="ghost" size="sm">
                К скрипту
              </Button>
            </Link>
          </div>
        </div>
      )}

      {/* Модальное окно выбора и массового управления профилями и папками */}
      <Modal
        open={profilesModalOpen}
        onClose={() => setProfilesModalOpen(false)}
        title={`Профили нагрузки (${profiles.length})`}
        maxWidth="max-w-5xl"
      >
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* Левая панель папок профилей */}
          <div className="lg:col-span-3 space-y-2 border-b lg:border-b-0 lg:border-r border-slate-200 pb-3 lg:pb-0 lg:pr-3">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">Папки</span>
              {canEdit && (
                <button
                  type="button"
                  onClick={() => {
                    setCreatingFolder(true);
                    setNewFolderInput('');
                  }}
                  className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-semibold text-indigo-600 hover:bg-indigo-50 cursor-pointer"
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
                  className="p-1 text-slate-400 hover:text-slate-600 cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </form>
            )}

            <div className="space-y-1 max-h-[48vh] overflow-y-auto">
              <button
                type="button"
                onClick={() => setActiveFolderFilter('__all__')}
                className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                  activeFolderFilter === '__all__'
                    ? 'bg-indigo-600 text-white font-semibold'
                    : 'text-slate-700 hover:bg-slate-100'
                }`}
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
                className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                  activeFolderFilter === '__root__'
                    ? 'bg-indigo-600 text-white font-semibold'
                    : 'text-slate-700 hover:bg-slate-100'
                }`}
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
                    className={`group flex items-center justify-between rounded-lg px-2.5 py-1.5 text-xs transition-colors ${
                      isSel ? 'bg-indigo-600 text-white font-semibold' : 'text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setActiveFolderFilter(fn)}
                      className="flex items-center gap-1.5 truncate flex-1 text-left cursor-pointer"
                    >
                      <Folder className={`h-3.5 w-3.5 shrink-0 ${isSel ? 'text-white' : 'text-amber-500'}`} />
                      <span className="truncate">{fn}</span>
                    </button>
                    <div className="flex items-center gap-1 shrink-0">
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
                            className={`opacity-0 group-hover:opacity-100 rounded p-0.5 cursor-pointer ${
                              isSel ? 'hover:bg-indigo-500 text-white' : 'hover:bg-slate-200 text-indigo-600'
                            }`}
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
                            className={`opacity-0 group-hover:opacity-100 rounded p-0.5 cursor-pointer ${
                              isSel ? 'hover:bg-indigo-500 text-white' : 'hover:bg-slate-200 text-slate-500'
                            }`}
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

          {/* Правая часть: поиск, массовые операции и карточки профилей (умная сортировка) */}
          <div className="lg:col-span-9 space-y-3">
            {profiles.length > 0 && (
              <div className="flex flex-wrap items-center gap-2.5">
                <div className="relative flex-1 min-w-[180px]">
                  <Search className="h-4 w-4 text-slate-400 absolute left-3 top-2" />
                  <Input
                    value={profSearch}
                    onChange={(e) => setProfSearch(e.target.value)}
                    placeholder="Поиск по названию или папке (умная сортировка 1, 2, 10)…"
                    className="pl-9 h-8 text-xs"
                  />
                </div>
                {canEdit && (
                  <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer select-none">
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
                  <div className="flex flex-wrap items-center gap-1.5 w-full rounded-xl border border-indigo-200 bg-indigo-50/60 px-3 py-2">
                    <span className="text-xs font-semibold text-indigo-950 mr-1">
                      Выбрано: {selectedProfIds.size}
                    </span>
                    <Button
                      size="xs"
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
                      placeholder="Имя папки (пусто = без папки)"
                      className="h-7 text-xs w-52 bg-white"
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
                      className="ml-auto"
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
                className={`flex items-center justify-between rounded-xl border p-3 cursor-pointer transition-colors ${
                  loadedProfileId == null ? 'border-indigo-500 bg-indigo-50/50' : 'border-slate-200 hover:bg-slate-50'
                }`}
              >
                <div>
                  <div className="text-sm font-semibold text-slate-900 flex items-center gap-1.5">
                    <Star className="h-4 w-4 text-amber-500 fill-amber-500" />
                    Базовый профиль скрипта
                    {loadedProfileId == null && <Badge variant="info">Открыт</Badge>}
                  </div>
                  <div className="text-xs text-slate-500">Основная нагрузка скрипта по умолчанию</div>
                </div>
                {loadedProfileId != null && (
                  <Button variant="outline" size="xs">
                    Открыть
                  </Button>
                )}
              </div>
            )}

            {filteredProfiles.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-200 py-8 text-center text-xs text-slate-400">
                В выбранной папке нет подходящих профилей
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 max-h-[52vh] overflow-y-auto pr-0.5">
                {filteredProfiles.map((p: any) => {
                  const isCur = loadedProfileId === p.id;
                  const isChecked = selectedProfIds.has(p.id);
                  const meta = summarizeProfileData(p.data, activeFnSet);
                  return (
                    <div
                      key={p.id}
                      className={`rounded-xl border p-3 space-y-2 transition-colors ${
                        isCur ? 'border-indigo-500 bg-indigo-50/40' : 'border-slate-200 bg-white hover:border-slate-300'
                      }`}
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
                              <div className="flex items-center gap-1 text-[10px] font-medium text-amber-700">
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
                              className="font-semibold text-sm text-slate-900 hover:text-indigo-600 truncate block text-left cursor-pointer"
                            >
                              {p.name}
                            </button>
                          </div>
                        </div>
                        {isCur && <Badge variant="info">Открыт</Badge>}
                      </div>

                      {/* Метрики профиля */}
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-600">
                        <Badge variant="neutral">{meta.opsCnt} оп.</Badge>
                        {meta.peakRate > 0 && <Badge variant="info">{meta.peakRate} оп/с</Badge>}
                        {meta.peakVu > 0 && <Badge variant="neutral">{meta.peakVu} VU</Badge>}
                        {meta.maxDurSec > 0 && <span>⏱ {fmtDurationSec(meta.maxDurSec)}</span>}
                        {meta.warmup && <Badge variant="warning">🔥 {meta.warmup}</Badge>}
                        {meta.envCnt > 0 && <span>· env: {meta.envCnt}</span>}
                        {meta.gens > 1 && <span>· ген: {meta.gens}</span>}
                      </div>

                      <div className="text-[11px] text-slate-400 flex flex-wrap items-center gap-1.5">
                        {p.lastRunAt && (
                          <span className="text-emerald-700 font-medium">
                            ▶ зап.: {fmtShortDate(p.lastRunAt)} ({p.runCount})
                          </span>
                        )}
                        {p.updatedAt && <span>изм.: {fmtShortDate(p.updatedAt)}</span>}
                        {p.updatedBy && <span>· {p.updatedBy}</span>}
                      </div>

                      <div className="flex items-center gap-1 pt-1 border-t border-slate-100">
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
                            <Link to={`/scripts/${script.id}/run?profile=${p.id}`}>
                              <Button variant="outline" size="xs" title="Запустить">
                                <Play className="h-3.5 w-3.5 text-emerald-600 fill-emerald-600" />
                              </Button>
                            </Link>
                            <Link to={`/scripts/${script.id}/run?profile=${p.id}#schedule`}>
                              <Button variant="outline" size="xs" title="Запланировать">
                                <CalendarPlus className="h-3.5 w-3.5 text-indigo-600" />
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

      {/* Переименование / расформирование папки */}
      <Modal
        open={!!renameFolderModal}
        onClose={() => setRenameFolderModal(null)}
        title="Управление папкой профилей"
        maxWidth="max-w-sm"
      >
        {renameFolderModal && (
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
                setRenameFolderModal(null);
                qc.invalidateQueries({ queryKey: ['script-load', id] });
                invalidateScheduleCatalogCaches();
                toast.success(nf ? `Папка переименована в «${nf}»` : 'Папка расформирована (профили перенесены в корень)');
              } catch (err: any) {
                toast.error(err.message);
              }
            }}
          >
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Новое имя папки (оставьте пустым, чтобы убрать папку у профилей)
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
        )}
      </Modal>

      {/* Переименование профиля и смена папки */}
      <Modal open={!!renameModal} onClose={() => setRenameModal(null)} title="Профиль: имя и папка" maxWidth="max-w-sm">
        {renameModal && (
          <form
            className="space-y-3"
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await apiFetch(`/api/v1/scripts/${id}/load/profile/${renameModal.id}/rename`, {
                  method: 'POST',
                  body: { name: renameModal.name.trim(), folder: renameModal.folder.trim() },
                });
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
              <label className="block text-xs font-medium text-slate-700 mb-1">Название профиля *</label>
              <Input
                autoFocus
                required
                value={renameModal.name}
                onChange={(e) => setRenameModal({ ...renameModal, name: e.target.value })}
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Папка</label>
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
        )}
      </Modal>

      {/* Импорт и экспорт профилей JSON */}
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
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 border border-slate-200 p-2.5">
            <span>Скачать все сохранённые профили этого скрипта в JSON:</span>
            <div className="flex items-center gap-1.5">
              <a href={`/scripts/${script.id}/load.json`} download>
                <Button type="button" variant="outline" size="xs">
                  <Download className="h-3.5 w-3.5" />
                  Базовая нагрузка (.json)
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
                className={`rounded-xl border-2 border-dashed p-3 text-center transition-colors ${
                  importDragOver
                    ? 'border-indigo-500 bg-indigo-50/60'
                    : 'border-slate-300 bg-slate-50/40 hover:border-indigo-300'
                }`}
              >
                <label className="cursor-pointer flex flex-col items-center gap-1">
                  <Upload className="h-5 w-5 text-indigo-600" />
                  <span className="font-medium text-slate-700">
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
                  <label className="font-medium text-slate-700">Или вставьте JSON-текст</label>
                  <button
                    type="button"
                    onClick={() => setImportJson(EXAMPLE_IMPORT_JSON)}
                    className="text-indigo-600 hover:underline cursor-pointer"
                  >
                    Вставить полный пример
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

              <div className="rounded-xl border border-slate-200 p-3 space-y-2.5 bg-slate-50/60">
                <Switch
                  checked={importSeq}
                  onChange={setImportSeq}
                  label={
                    <span className="text-xs font-medium">
                      Сразу поставить импортированные профили последовательно в расписание
                    </span>
                  }
                />
                {importSeq && (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1">
                    <div>
                      <label className="block text-[11px] text-slate-600 mb-0.5">Старт 1-го прогона</label>
                      <Input
                        type="datetime-local"
                        value={importRunAt}
                        onChange={(e) => setImportRunAt(e.target.value)}
                        className="h-7 text-xs bg-white"
                      />
                      <span className="text-[10px] text-slate-400">Пусто — ближайшее окно</span>
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-600 mb-0.5">Сколько раз повторить</label>
                      <Input
                        type="number"
                        min={1}
                        max={50}
                        value={importCount}
                        onChange={(e) => setImportCount(e.target.value)}
                        placeholder="По 1 разу каждый"
                        className="h-7 text-xs bg-white"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-600 mb-0.5">Пауза между прогонами, мин</label>
                      <Input
                        type="number"
                        min={5}
                        max={120}
                        value={importGap}
                        onChange={(e) => setImportGap(Number(e.target.value))}
                        className="h-7 text-xs bg-white"
                      />
                    </div>
                    <div className="sm:col-span-3">
                      <Switch
                        checked={importShift}
                        onChange={setImportShift}
                        label={
                          <span className="text-xs text-slate-700">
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

      <BasePushModal
        open={basePushModalOpen}
        onClose={() => setBasePushModalOpen(false)}
        profiles={profiles}
        initialSections={basePushInitialSections}
        baseSummary={{
          envCount: (envMode === 'raw' ? parseEnvText(envRawText) : envRows).filter((r) => r.k.trim()).length,
          customChecksCount: (stop.customChecks || []).filter((c: any) => c.name?.trim() || c.promql?.trim()).length,
        }}
        loading={saving}
        onSubmit={handleSubmitBasePush}
      />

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
    </div>
  );
}

export function LoadStudioPage() {
  const { id } = useParams<{ id: string }>();
  return <LoadStudioPageInner key={id} />;
}
