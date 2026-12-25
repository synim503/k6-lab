import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Badge, Button, Input, SegmentedControl, Select } from '@/components/ui/primitives';
import { FormulaInput, calcExpr } from './FormulaInput';
import { cn, fmtDurationSec, parseDurationToSec } from '@/lib/utils';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Flame,
  Plus,
  TrendingUp,
  Wand2,
  X,
} from 'lucide-react';

export interface K6Stage {
  duration: string;
  target: number;
}

export interface LoadStep {
  target: number;
  hold: string;
  ramp: string;
}

export const STAGE_PRESETS: { label: string; short: string; fn: (base: number) => K6Stage[] }[] = [
  {
    label: 'Поиск максимума: 5 ступеней скачком (0s)',
    short: '5 ступ. скачком (0s)',
    fn: (base) => {
      const b = Math.max(1, base || 100);
      const out: K6Stage[] = [];
      [1, 1.2, 1.4, 1.6, 1.8].forEach((k) => {
        const t = Math.round(b * k);
        out.push({ duration: '0s', target: t }, { duration: '5m', target: t });
      });
      return out;
    },
  },
  {
    label: 'Поиск максимума: 5 ступеней плавно (30s)',
    short: '5 ступ. плавно (30s)',
    fn: (base) => {
      const b = Math.max(1, base || 40);
      const out: K6Stage[] = [];
      [1, 1.2, 1.4, 1.6, 1.8].forEach((k, idx) => {
        const t = Math.round(b * k);
        out.push({ duration: idx === 0 ? '1m' : '30s', target: t }, { duration: '3m', target: t });
      });
      return out;
    },
  },
  {
    label: '3 ступени (100 / 120 / 140%)',
    short: '3 ступ. (100/120/140%)',
    fn: (base) => {
      const b = Math.max(1, base || 50);
      return [
        { duration: '1m', target: b },
        { duration: '3m', target: b },
        { duration: '30s', target: Math.round(b * 1.2) },
        { duration: '3m', target: Math.round(b * 1.2) },
        { duration: '30s', target: Math.round(b * 1.4) },
        { duration: '3m', target: Math.round(b * 1.4) },
      ];
    },
  },
  {
    label: 'Разгон 1m + полка 5m',
    short: 'Разгон 1m + полка 5m',
    fn: (base) => {
      const b = Math.max(1, base || 50);
      return [
        { duration: '1m', target: b },
        { duration: '5m', target: b },
      ];
    },
  },
  {
    label: 'Пиковый всплеск (Spike ×3)',
    short: 'Пик (Spike ×3)',
    fn: (base) => {
      const b = Math.max(1, base || 30);
      return [
        { duration: '1m', target: b },
        { duration: '2m', target: b },
        { duration: '30s', target: b * 3 },
        { duration: '2m', target: b * 3 },
        { duration: '30s', target: b },
        { duration: '2m', target: b },
      ];
    },
  },
];

const RAMP_QUICK_CHIPS = ['0s', '15s', '30s', '1m'] as const;
const HOLD_QUICK_CHIPS = ['3m', '5m', '10m'] as const;
const K6_DURATION_RE = /^(?:(?:\d+(?:\.\d+)?\s*(?:ms|s|m|h)\s*)+|\d+)$/i;

export function stepUnitShort(executor: string, timeUnit?: string): string {
  if (!executor.includes('arrival')) return 'VU';
  const tu = String(timeUnit || '1s').trim();
  return !tu || tu === '1s' ? 'оп/с' : `оп/${tu}`;
}

function isMalformedK6Duration(val?: string | null): boolean {
  const s = String(val ?? '').trim();
  if (!s) return false;
  return !K6_DURATION_RE.test(s);
}

export function parseStepsFromStages(
  stages: K6Stage[],
  startVal: number,
  warmStagesCount: number,
  fallbackWarmDur = '2m'
): { exact: boolean; warm: K6Stage | null; steps: LoadStep[] } {
  const list = stages || [];
  const warmN = Math.min(warmStagesCount || 0, list.length);
  const warm =
    warmN > 0
      ? { duration: list[0].duration || fallbackWarmDur, target: Number(list[0].target) || 0 }
      : null;
  const main = list.slice(warmN);
  let prev = warm ? warm.target : Number(startVal) || 0;
  const steps: LoadStep[] = [];
  let exact = true;
  let i = 0;

  while (i < main.length) {
    const s = main[i];
    const sd = parseDurationToSec(s.duration);
    const st = Number(s.target) || 0;
    if (sd > 0 && st >= 0 && (st > 0 || steps.length > 0) && Math.abs(st - prev) < 1e-9) {
      steps.push({ target: st, hold: s.duration, ramp: '0s' });
      prev = st;
      i += 1;
      continue;
    }
    if (i + 1 < main.length) {
      const n = main[i + 1];
      const nd = parseDurationToSec(n.duration);
      const nt = Number(n.target) || 0;
      if (nd > 0 && nt >= 0 && Math.abs(nt - st) < 1e-9) {
        steps.push({ target: nt, hold: n.duration, ramp: s.duration || '0s' });
        prev = nt;
        i += 2;
        continue;
      }
    }
    exact = false;
    if (sd > 0 && st >= 0) {
      steps.push({ target: st, hold: s.duration, ramp: '0s' });
    }
    prev = st;
    i += 1;
  }

  return { exact: exact && steps.length > 0, warm, steps };
}

export function stepsToStages(warm: K6Stage | null, steps: LoadStep[], fallbackWarmDur = '2m'): K6Stage[] {
  const out: K6Stage[] = [];
  const firstStepTarget = Number(steps?.[0]?.target) || 0;
  if (warm) {
    const wt = firstStepTarget > 0 ? firstStepTarget : Number(warm.target) || 0;
    out.push({ duration: warm.duration || fallbackWarmDur, target: wt });
  }
  (steps || []).forEach((st, idx) => {
    const hold = String(st.hold ?? '').trim();
    const ramp = idx === 0 && warm ? '0s' : String(st.ramp || '').trim() || '0s';
    const tg = Number(st.target) || 0;
    out.push({ duration: ramp, target: tg }, { duration: hold || '0s', target: tg });
  });
  return out;
}

interface StageStepRowProps {
  step: LoadStep;
  sIdx: number;
  isLast: boolean;
  hasWarm: boolean;
  baseStepTarget: number;
  unit: string;
  onUpdateStep: (idx: number, patch: Partial<LoadStep>) => void;
  onMoveStep: (idx: number, delta: -1 | 1) => void;
  onRemoveStep: (idx: number) => void;
  onDuplicateStep?: (idx: number) => void;
  onCellKeyDown: (e: React.KeyboardEvent<HTMLInputElement>, idx: number, col: 0 | 1 | 2) => void;
}

const StageStepRow = React.memo(function StageStepRow({
  step,
  sIdx,
  isLast,
  hasWarm,
  baseStepTarget,
  unit,
  onUpdateStep,
  onMoveStep,
  onRemoveStep,
  onCellKeyDown,
}: StageStepRowProps) {
  const pct =
    baseStepTarget > 0 && step.target >= 0
      ? Math.round((step.target / baseStepTarget) * 1000) / 10
      : null;

  const isFirstWithWarm = sIdx === 0 && hasWarm;

  const handleTargetKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => onCellKeyDown(e, sIdx, 0),
    [onCellKeyDown, sIdx]
  );
  const handleRampKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => onCellKeyDown(e, sIdx, 1),
    [onCellKeyDown, sIdx]
  );
  const handleHoldKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => onCellKeyDown(e, sIdx, 2),
    [onCellKeyDown, sIdx]
  );
  const handleTargetChange = useCallback(
    (v: number) => onUpdateStep(sIdx, { target: v }),
    [onUpdateStep, sIdx]
  );

  return (
    <tr className="hover:bg-slate-50/60 dark:hover:bg-[#151d2c]/60">
      <td className="px-2.5 py-1 font-mono tabular-nums text-[11px] font-semibold text-slate-500 dark:text-slate-400">
        #{sIdx + 1}
      </td>
      <td className="px-2 py-1">
        <FormulaInput
          value={step.target}
          dataStepCell={`${sIdx}:0`}
          ariaLabel={`Ступень ${sIdx + 1}: целевой уровень`}
          onKeyDown={handleTargetKeyDown}
          onChange={handleTargetChange}
          suffix={unit}
          className="w-32"
        />
      </td>
      <td className="px-2 py-1">
        <span
          title="Доля от 1-й ступени"
          className={cn(
            'inline-flex rounded px-1.5 py-0.5 text-[11px] font-mono tabular-nums font-medium',
            sIdx === 0
              ? 'bg-slate-100 text-slate-600 dark:bg-[#1c263a] dark:text-slate-300'
              : 'bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300'
          )}
        >
          {pct !== null ? `${Number.isInteger(pct) ? pct : pct.toFixed(1)}%` : '—'}
        </span>
      </td>
      <td className="px-2 py-1">
        <Input
          value={isFirstWithWarm ? '0s' : step.ramp}
          disabled={isFirstWithWarm}
          data-step-cell={`${sIdx}:1`}
          aria-label={`Ступень ${sIdx + 1}: переход`}
          onKeyDown={handleRampKeyDown}
          onChange={(e) => onUpdateStep(sIdx, { ramp: e.target.value })}
          placeholder="0s"
          title={
            isFirstWithWarm
              ? 'Выход на 1-ю ступень выполняется стадией прогрева'
              : 'Длительность выхода на ступень (0s — скачком, 30s — плавно; стрелки ↑↓ / Enter — переход между ступенями)'
          }
          className={cn(
            'h-7.5 w-20 px-2 text-xs font-mono tabular-nums',
            !isFirstWithWarm &&
              isMalformedK6Duration(step.ramp) &&
              'border-rose-400 bg-rose-50/40 dark:border-rose-500/70 dark:bg-rose-950/30'
          )}
        />
      </td>
      <td className="px-2 py-1">
        <Input
          value={step.hold}
          data-step-cell={`${sIdx}:2`}
          aria-label={`Ступень ${sIdx + 1}: полка`}
          onKeyDown={handleHoldKeyDown}
          onChange={(e) => onUpdateStep(sIdx, { hold: e.target.value })}
          onBlur={() => {
            if (!String(step.hold ?? '').trim()) {
              onUpdateStep(sIdx, { hold: '1m' });
            }
          }}
          placeholder="5m"
          title="Длительность полки удержания (3m, 5m, 10m; стрелки ↑↓ / Enter — переход между ступенями)"
          className={cn(
            'h-7.5 w-20 px-2 text-xs font-mono tabular-nums',
            (isMalformedK6Duration(step.hold) ||
              (String(step.hold ?? '').trim() !== '' && parseDurationToSec(step.hold) <= 0)) &&
              'border-rose-400 bg-rose-50/40 dark:border-rose-500/70 dark:bg-rose-950/30'
          )}
        />
      </td>
      <td className="px-2 py-1 text-right">
        <div className="inline-flex items-center justify-end gap-0.5">
          <button
            type="button"
            disabled={sIdx === 0}
            title="Выше"
            onClick={() => onMoveStep(sIdx, -1)}
            className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-[#1c263a] dark:hover:text-slate-200 disabled:opacity-30 cursor-pointer"
          >
            <ArrowUp className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={isLast}
            title="Ниже"
            onClick={() => onMoveStep(sIdx, 1)}
            className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-[#1c263a] dark:hover:text-slate-200 disabled:opacity-30 cursor-pointer"
          >
            <ArrowDown className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="Удалить ступень"
            onClick={() => onRemoveStep(sIdx)}
            className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-500/15 dark:hover:text-rose-400 cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </td>
    </tr>
  );
});

interface StageRawRowProps {
  stage: K6Stage;
  sIdx: number;
  isLast: boolean;
  isWarmRow: boolean;
  canMoveUp: boolean;
  warmDisplayTarget: number;
  unit: string;
  onUpdateStage: (idx: number, patch: Partial<K6Stage>) => void;
  onDuplicateStage: (idx: number) => void;
  onMoveStage: (idx: number, delta: -1 | 1) => void;
  onRemoveStage: (idx: number) => void;
  onCellKeyDown: (e: React.KeyboardEvent<HTMLInputElement>, idx: number, col: 0 | 1) => void;
}

const StageRawRow = React.memo(function StageRawRow({
  stage,
  sIdx,
  isLast,
  isWarmRow,
  canMoveUp,
  warmDisplayTarget,
  unit,
  onUpdateStage,
  onDuplicateStage,
  onMoveStage,
  onRemoveStage,
  onCellKeyDown,
}: StageRawRowProps) {
  const handleDurKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => onCellKeyDown(e, sIdx, 0),
    [onCellKeyDown, sIdx]
  );
  const handleTargetKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => onCellKeyDown(e, sIdx, 1),
    [onCellKeyDown, sIdx]
  );
  const handleTargetChange = useCallback(
    (v: number) => onUpdateStage(sIdx, { target: v }),
    [onUpdateStage, sIdx]
  );

  return (
    <div
      className={cn(
        'flex items-center gap-1.5 rounded-lg border px-2 py-1',
        isWarmRow
          ? 'border-amber-300 bg-amber-50/70 dark:border-amber-500/35 dark:bg-amber-500/10'
          : 'border-slate-200 bg-slate-50/50 dark:border-[#232e44] dark:bg-[#0d1320]'
      )}
    >
      <span className="inline-flex items-center gap-0.5 text-[11px] font-mono tabular-nums font-semibold text-slate-500 dark:text-slate-400 w-8 shrink-0">
        {isWarmRow && <Flame className="h-3 w-3 text-amber-500 shrink-0" />}
        #{sIdx + 1}
      </span>
      <Input
        value={stage.duration ?? '1m'}
        data-raw-cell={`${sIdx}:0`}
        onKeyDown={handleDurKeyDown}
        onChange={(e) => onUpdateStage(sIdx, { duration: e.target.value })}
        placeholder="5m"
        title="Длительность стадии (0s, 30s, 5m; ↑↓ / Enter — навигация)"
        className={cn(
          'h-7.5 w-20 px-2 text-xs font-mono tabular-nums',
          isMalformedK6Duration(stage.duration) &&
            'border-rose-400 bg-rose-50/40 dark:border-rose-500/70 dark:bg-rose-950/30'
        )}
      />
      {isWarmRow ? (
        <span
          className="flex-1 min-w-[90px] rounded border border-amber-200 dark:border-amber-500/30 bg-white/80 dark:bg-[#111723] px-2 py-1 font-mono tabular-nums text-xs text-amber-900 dark:text-amber-200"
          title="Прогрев плавно выводит нагрузку на уровень 1-й основной стадии"
        >
          → {warmDisplayTarget} {unit}
        </span>
      ) : (
        <FormulaInput
          value={stage.target ?? 0}
          dataRawCell={`${sIdx}:1`}
          onKeyDown={handleTargetKeyDown}
          onChange={handleTargetChange}
          suffix={unit}
          className="flex-1 min-w-[90px]"
        />
      )}

      {!isWarmRow && (
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            title="Вставить копию ниже"
            onClick={() => onDuplicateStage(sIdx)}
            className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-indigo-600 dark:hover:bg-[#1c263a] dark:hover:text-indigo-400 cursor-pointer"
          >
            <Plus className="h-3 w-3" />
          </button>
          <button
            type="button"
            disabled={!canMoveUp}
            title="Выше"
            onClick={() => onMoveStage(sIdx, -1)}
            className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-[#1c263a] dark:hover:text-slate-200 disabled:opacity-30 cursor-pointer"
          >
            <ArrowUp className="h-3 w-3" />
          </button>
          <button
            type="button"
            disabled={isLast}
            title="Ниже"
            onClick={() => onMoveStage(sIdx, 1)}
            className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-[#1c263a] dark:hover:text-slate-200 disabled:opacity-30 cursor-pointer"
          >
            <ArrowDown className="h-3 w-3" />
          </button>
          <button
            type="button"
            title="Удалить стадию"
            onClick={() => onRemoveStage(sIdx)}
            className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-500/15 dark:hover:text-rose-400 cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
});

interface StageConstructorProps {
  executor: string;
  timeUnit?: string;
  startVal: number;
  stages: K6Stage[];
  warmupStagesCount: number;
  globalWarmupDur: string;
  onChangeStages: (stages: K6Stage[]) => void;
}

export const StageConstructor = React.memo(function StageConstructor({
  executor,
  timeUnit = '1s',
  startVal,
  stages,
  warmupStagesCount,
  globalWarmupDur,
  onChangeStages,
}: StageConstructorProps) {
  const unit = stepUnitShort(executor, timeUnit);
  const isRate = executor.includes('arrival');

  const parsed = useMemo(
    () => parseStepsFromStages(stages, startVal, warmupStagesCount, globalWarmupDur),
    [stages, startVal, warmupStagesCount, globalWarmupDur]
  );

  const [mode, setMode] = useState<'steps' | 'raw'>(() => (parsed.exact ? 'steps' : 'raw'));
  const [localSteps, setLocalSteps] = useState<LoadStep[]>(() => parsed.steps);
  const lastEmittedStagesRef = useRef<K6Stage[] | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [ladderOpen, setLadderOpen] = useState(false);
  const [ladStart, setLadStart] = useState<number>(
    parsed.steps[0]?.target || (isRate ? 100 : 20)
  );
  const [ladInc, setLadInc] = useState<number>(20);
  const [ladKind, setLadKind] = useState<'pct' | 'abs'>('pct');
  const [ladCnt, setLadCnt] = useState<number>(5);
  const [ladHold, setLadHold] = useState<string>('5m');
  const [ladRamp, setLadRamp] = useState<string>('0s');

  const latestRef = useRef({
    localSteps,
    warm: parsed.warm,
    stages,
    warmupStagesCount,
    globalWarmupDur,
    isRate,
    onChangeStages,
  });
  latestRef.current = {
    localSteps,
    warm: parsed.warm,
    stages,
    warmupStagesCount,
    globalWarmupDur,
    isRate,
    onChangeStages,
  };

  useEffect(() => {
    if (stages === lastEmittedStagesRef.current) {
      return;
    }
    setLocalSteps(parsed.steps);
    setMode(parsed.exact || stages.length <= warmupStagesCount ? 'steps' : 'raw');
  }, [stages, parsed.exact, parsed.steps, warmupStagesCount]);

  const emitRawStages = useCallback((nextStages: K6Stage[]) => {
    lastEmittedStagesRef.current = nextStages;
    latestRef.current.onChangeStages(nextStages);
  }, []);

  const totalSec = useMemo(
    () => (stages || []).reduce((acc, s) => acc + parseDurationToSec(s.duration), 0),
    [stages]
  );

  const hasMalformedDuration = useMemo(() => {
    if (mode === 'steps') {
      if (parsed.warm && isMalformedK6Duration(parsed.warm.duration)) return true;
      return localSteps.some((st) => isMalformedK6Duration(st.ramp) || isMalformedK6Duration(st.hold));
    }
    return (stages || []).some((st) => isMalformedK6Duration(st.duration));
  }, [mode, parsed.warm, localSteps, stages]);

  const focusCell = useCallback((kind: 'step' | 'raw', row: number, col: number) => {
    requestAnimationFrame(() => {
      const el = containerRef.current?.querySelector<HTMLInputElement>(
        `[data-${kind}-cell="${row}:${col}"]:not(:disabled)`
      );
      if (el) {
        el.focus();
        el.select();
      }
    });
  }, []);

  const commitSteps = useCallback((warm: K6Stage | null, nextSteps: LoadStep[]) => {
    setLocalSteps(nextSteps);
    const { globalWarmupDur: gWarmDur, onChangeStages: emit } = latestRef.current;
    const emitted = stepsToStages(warm, nextSteps, gWarmDur);
    lastEmittedStagesRef.current = emitted;
    emit(emitted);
  }, []);

  const ladderPreview = useMemo(() => {
    const cnt = Math.max(1, Math.min(20, Math.round(ladCnt) || 5));
    const st = Math.max(0.01, Number(ladStart) || (isRate ? 100 : 20));
    const inc = Number(ladInc) || 0;
    const vals: number[] = [];
    for (let i = 0; i < cnt; i++) {
      const v = ladKind === 'pct' ? st * (1 + (inc / 100) * i) : Math.max(0.01, st + inc * i);
      vals.push(v >= 10 ? Math.round(v) : Math.round(v * 100) / 100);
    }
    const perStepSec = parseDurationToSec(ladRamp || '0s') + parseDurationToSec(ladHold || '5m');
    const sumSec = perStepSec * cnt + (parsed.warm ? parseDurationToSec(parsed.warm.duration) : 0);
    return { vals, sumSec, cnt };
  }, [ladStart, ladInc, ladKind, ladCnt, ladHold, ladRamp, isRate, parsed.warm]);

  const applyPreset = (presetIdx: number) => {
    const preset = STAGE_PRESETS[presetIdx];
    if (!preset) return;
    const base =
      localSteps[0]?.target ||
      parsed.steps[0]?.target ||
      stages[warmupStagesCount]?.target ||
      stages[stages.length - 1]?.target ||
      (isRate ? 50 : 20);
    const built = preset.fn(base);
    if (warmupStagesCount > 0) {
      const firstBuiltTarget = Number(built[0]?.target) || base;
      const wTarget =
        firstBuiltTarget > 0 && firstBuiltTarget < 1
          ? Number(firstBuiltTarget.toFixed(3))
          : Math.max(1, Math.round(firstBuiltTarget));
      const wDur = parsed.warm?.duration || globalWarmupDur || '2m';
      if (built.length >= 2 && Math.abs((Number(built[0]?.target) || 0) - wTarget) < 1e-6) {
        built[0] = { ...built[0], duration: '0s' };
      }
      built.unshift({ duration: wDur, target: wTarget });
    }
    const reparsed = parseStepsFromStages(built, startVal, warmupStagesCount, globalWarmupDur);
    setLocalSteps(reparsed.steps);
    lastEmittedStagesRef.current = built;
    onChangeStages(built);
    setMode('steps');
  };

  const addSmartStep = useCallback(
    (forcePlus20: boolean) => {
      const { localSteps: cur, warm, isRate: rateFlag } = latestRef.current;
      const last = cur[cur.length - 1];
      const prev = cur.length >= 2 ? cur[cur.length - 2] : null;
      const defVal = rateFlag ? 100 : 20;
      let nextTarget: number;
      if (!last) {
        nextTarget = defVal;
      } else if (!forcePlus20 && prev) {
        const delta = last.target - prev.target;
        nextTarget =
          delta > 0 ? Math.round((last.target + delta) * 100) / 100 : Math.max(1, Math.round(last.target * 1.2));
      } else {
        nextTarget = Math.max(1, Math.round(last.target * 1.2));
      }
      const hold = last?.hold?.trim() ? last.hold : '5m';
      const ramp = last?.ramp?.trim() ? last.ramp : '0s';
      const nextIdx = cur.length;
      commitSteps(warm, [...cur, { target: nextTarget, hold, ramp }]);
      focusCell('step', nextIdx, 0);
    },
    [commitSteps, focusCell]
  );

  const handleUpdateStep = useCallback(
    (sIdx: number, patch: Partial<LoadStep>) => {
      const { localSteps: cur, warm } = latestRef.current;
      const existing = cur[sIdx];
      if (!existing) return;
      const updated = { ...existing, ...patch };
      if (
        updated.target === existing.target &&
        updated.ramp === existing.ramp &&
        updated.hold === existing.hold
      ) {
        return;
      }
      const next = cur.map((x, i) => (i === sIdx ? updated : x));
      commitSteps(warm, next);
    },
    [commitSteps]
  );

  const handleMoveStep = useCallback(
    (sIdx: number, delta: -1 | 1) => {
      const { localSteps: cur, warm } = latestRef.current;
      const targetIdx = sIdx + delta;
      if (targetIdx < 0 || targetIdx >= cur.length) return;
      const next = [...cur];
      [next[targetIdx], next[sIdx]] = [next[sIdx], next[targetIdx]];
      commitSteps(warm, next);
    },
    [commitSteps]
  );

  const handleRemoveStep = useCallback(
    (sIdx: number) => {
      const { localSteps: cur, warm } = latestRef.current;
      commitSteps(
        warm,
        cur.filter((_, i) => i !== sIdx)
      );
    },
    [commitSteps]
  );

  const handleDuplicateStep = useCallback(
    (sIdx: number) => {
      const { localSteps: cur, warm } = latestRef.current;
      const src = cur[sIdx];
      if (!src) return;
      const next = [...cur.slice(0, sIdx + 1), { ...src }, ...cur.slice(sIdx + 1)];
      commitSteps(warm, next);
    },
    [commitSteps]
  );

  const handleStepCellKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>, sIdx: number, col: 0 | 1 | 2) => {
      const { localSteps: cur, warm } = latestRef.current;
      const el = e.currentTarget;
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        addSmartStep(false);
        return;
      }
      if (e.key === 'ArrowDown' || (e.key === 'Enter' && !e.shiftKey)) {
        if (sIdx + 1 < cur.length) {
          e.preventDefault();
          focusCell('step', sIdx + 1, col);
          return;
        }
        if (e.key === 'Enter' && col < 2) {
          e.preventDefault();
          const nextCol = col === 0 && sIdx === 0 && warm ? 2 : ((col + 1) as 1 | 2);
          focusCell('step', sIdx, nextCol);
          return;
        }
      }
      if (e.key === 'ArrowUp' || (e.key === 'Enter' && e.shiftKey)) {
        if (sIdx - 1 >= 0) {
          e.preventDefault();
          const targetCol = sIdx - 1 === 0 && col === 1 && warm ? 0 : col;
          focusCell('step', sIdx - 1, targetCol);
          return;
        }
      }
      if (
        e.key === 'ArrowRight' &&
        !e.shiftKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        el.selectionStart === el.value.length &&
        el.selectionEnd === el.value.length
      ) {
        if (col === 0) {
          e.preventDefault();
          focusCell('step', sIdx, sIdx === 0 && warm ? 2 : 1);
        } else if (col === 1) {
          e.preventDefault();
          focusCell('step', sIdx, 2);
        } else if (sIdx + 1 < cur.length) {
          e.preventDefault();
          focusCell('step', sIdx + 1, 0);
        }
      }
      if (
        e.key === 'ArrowLeft' &&
        !e.shiftKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        el.selectionStart === 0 &&
        el.selectionEnd === 0
      ) {
        if (col === 2) {
          e.preventDefault();
          focusCell('step', sIdx, sIdx === 0 && warm ? 0 : 1);
        } else if (col === 1) {
          e.preventDefault();
          focusCell('step', sIdx, 0);
        } else if (sIdx - 1 >= 0) {
          e.preventDefault();
          focusCell('step', sIdx - 1, 2);
        }
      }
    },
    [addSmartStep, focusCell]
  );

  const handleUpdateRawStage = useCallback(
    (sIdx: number, patch: Partial<K6Stage>) => {
      const { stages: cur, warmupStagesCount: warmN } = latestRef.current;
      const existing = cur[sIdx];
      if (!existing) return;
      const updated = { ...existing, ...patch };
      if (updated.duration === existing.duration && updated.target === existing.target) return;
      const next = [...cur];
      next[sIdx] = updated;
      if (patch.target !== undefined && sIdx === warmN && warmN > 0) {
        next[0] = { ...next[0], target: patch.target };
      }
      emitRawStages(next);
    },
    [emitRawStages]
  );

  const handleDuplicateRawStage = useCallback(
    (sIdx: number) => {
      const { stages: cur } = latestRef.current;
      const src = cur[sIdx];
      if (!src) return;
      emitRawStages([...cur.slice(0, sIdx + 1), { ...src }, ...cur.slice(sIdx + 1)]);
    },
    [emitRawStages]
  );

  const handleMoveRawStage = useCallback(
    (sIdx: number, delta: -1 | 1) => {
      const { stages: cur, warmupStagesCount: warmN } = latestRef.current;
      const targetIdx = sIdx + delta;
      if (sIdx < warmN || targetIdx < warmN || targetIdx >= cur.length) return;
      const next = [...cur];
      [next[targetIdx], next[sIdx]] = [next[sIdx], next[targetIdx]];
      emitRawStages(next);
    },
    [emitRawStages]
  );

  const handleRemoveRawStage = useCallback(
    (sIdx: number) => {
      const { stages: cur } = latestRef.current;
      emitRawStages(cur.filter((_, i) => i !== sIdx));
    },
    [emitRawStages]
  );

  const handleRawCellKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>, sIdx: number, col: 0 | 1) => {
      const { stages: cur, warmupStagesCount: warmN } = latestRef.current;
      const el = e.currentTarget;
      if (e.key === 'ArrowDown' || (e.key === 'Enter' && !e.shiftKey)) {
        let nextRow = sIdx + 1;
        while (nextRow < cur.length && col === 1 && nextRow < warmN) {
          nextRow += 1;
        }
        if (nextRow < cur.length) {
          e.preventDefault();
          focusCell('raw', nextRow, col);
          return;
        }
        if (e.key === 'Enter' && col === 0 && sIdx >= warmN) {
          e.preventDefault();
          focusCell('raw', sIdx, 1);
          return;
        }
      }
      if (e.key === 'ArrowUp' || (e.key === 'Enter' && e.shiftKey)) {
        const prevRow = sIdx - 1;
        if (prevRow >= 0) {
          e.preventDefault();
          const targetCol = col === 1 && prevRow < warmN ? 0 : col;
          focusCell('raw', prevRow, targetCol);
          return;
        }
      }
      if (
        e.key === 'ArrowRight' &&
        !e.shiftKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        el.selectionStart === el.value.length &&
        el.selectionEnd === el.value.length
      ) {
        if (col === 0 && sIdx >= warmN) {
          e.preventDefault();
          focusCell('raw', sIdx, 1);
        } else if (sIdx + 1 < cur.length) {
          e.preventDefault();
          focusCell('raw', sIdx + 1, 0);
        }
      }
      if (
        e.key === 'ArrowLeft' &&
        !e.shiftKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        el.selectionStart === 0 &&
        el.selectionEnd === 0
      ) {
        if (col === 1) {
          e.preventDefault();
          focusCell('raw', sIdx, 0);
        } else if (sIdx - 1 >= 0) {
          e.preventDefault();
          focusCell('raw', sIdx - 1, sIdx - 1 >= warmN ? 1 : 0);
        }
      }
    },
    [focusCell]
  );

  const activeSteps = mode === 'steps' ? localSteps : parsed.steps;
  const baseStepTarget = activeSteps[0]?.target || 0;
  const hasWarm = Boolean(parsed.warm);

  const modeOptions = useMemo(
    () => [
      { value: 'steps' as const, label: 'Ступени', count: activeSteps.length },
      { value: 'raw' as const, label: 'Стадии k6', count: stages.length },
    ],
    [activeSteps.length, stages.length]
  );

  return (
    <div
      ref={containerRef}
      className="rounded-xl border border-slate-200/95 bg-white dark:border-[#232e44] dark:bg-[#111723] p-2.5 space-y-2"
    >
      {/* Верхняя панель конструктора ступеней */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl<'steps' | 'raw'>
            size="xs"
            value={mode}
            onChange={(nextMode) => {
              if (nextMode === 'steps' && mode !== 'steps') {
                if (!parsed.exact && parsed.steps.length > 0) {
                  commitSteps(parsed.warm, parsed.steps);
                } else {
                  setLocalSteps(parsed.steps);
                }
              }
              setMode(nextMode);
            }}
            options={modeOptions}
          />

          {totalSec <= 0 ? (
            <Badge variant="danger" dot title="Суммарная длительность стадий равна 0 секунд">
              Длит.: 0 с
            </Badge>
          ) : (
            <span className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
              Длит.: <b className="text-slate-800 dark:text-slate-200">{fmtDurationSec(totalSec)}</b>
            </span>
          )}
          {isRate && (
            <span className="text-[11px] text-slate-400 dark:text-slate-500">
              · {unit} на кластер
            </span>
          )}
          {mode === 'steps' && localSteps.length >= 2 && totalSec > 0 && (
            <Badge variant="success" dot>
              Поиск максимума · {localSteps.length} ступ.
            </Badge>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {mode === 'steps' && (
            <Button
              variant={ladderOpen ? 'primary' : 'outline'}
              size="xs"
              onClick={() => {
                if (!ladderOpen && localSteps[0]?.target) {
                  setLadStart(localSteps[0].target);
                }
                setLadderOpen((v) => !v);
              }}
            >
              <Wand2 className="h-3.5 w-3.5" />
              Лесенка
            </Button>
          )}
          <Select
            value=""
            onChange={(e) => {
              if (e.target.value !== '') applyPreset(Number(e.target.value));
            }}
            className="h-7 text-xs w-48 py-0.5"
          >
            <option value="">Шаблон стадий…</option>
            {STAGE_PRESETS.map((pr, pIdx) => (
              <option key={pIdx} value={pIdx}>
                {pr.label}
              </option>
            ))}
          </Select>
        </div>
      </div>

      {/* Панель автогенератора лесенки */}
      {mode === 'steps' && ladderOpen && (
        <div className="rounded-lg border border-indigo-200/90 bg-indigo-50/50 dark:border-indigo-500/30 dark:bg-indigo-500/10 p-2.5 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-indigo-950 dark:text-indigo-200 flex items-center gap-1.5">
              <Wand2 className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
              Генератор ступенчатой лесенки
            </span>
            <button
              type="button"
              onClick={() => setLadderOpen(false)}
              className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 items-end">
            <div>
              <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-0.5">
                Старт ({unit})
              </label>
              <FormulaInput value={ladStart} onChange={setLadStart} min={0.01} className="w-full" />
            </div>
            <div>
              <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-0.5">Шаг</label>
              <FormulaInput value={ladInc} onChange={setLadInc} min={0} className="w-full" />
            </div>
            <div>
              <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-0.5">Тип шага</label>
              <Select
                value={ladKind}
                onChange={(e) => setLadKind(e.target.value as 'pct' | 'abs')}
                className="h-7.5 text-xs py-1"
              >
                <option value="pct">+% от старта</option>
                <option value="abs">+{unit} (абс.)</option>
              </Select>
            </div>
            <div>
              <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-0.5">Ступеней</label>
              <Input
                type="number"
                min={1}
                max={20}
                value={ladCnt}
                onChange={(e) => setLadCnt(Math.max(1, Math.min(20, Number(e.target.value) || 1)))}
                className="h-7.5 text-xs tabular-nums"
              />
            </div>
            <div>
              <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-0.5">Полка</label>
              <Input
                value={ladHold}
                onChange={(e) => setLadHold(e.target.value)}
                placeholder="5m"
                className="h-7.5 text-xs font-mono tabular-nums"
              />
            </div>
            <div>
              <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-0.5">Переход</label>
              <Input
                value={ladRamp}
                onChange={(e) => setLadRamp(e.target.value)}
                placeholder="0s"
                className="h-7.5 text-xs font-mono tabular-nums"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-indigo-200/60 dark:border-indigo-500/25 text-[11px]">
            <div className="text-indigo-900 dark:text-indigo-200 font-mono tabular-nums truncate max-w-full">
              <b>{ladderPreview.vals.join(' → ')}</b> {unit} · {fmtDurationSec(ladderPreview.sumSec)}
            </div>
            <Button
              size="xs"
              className="tabular-nums"
              onClick={() => {
                const builtSteps: LoadStep[] = ladderPreview.vals.map((v) => ({
                  target: v,
                  hold: ladHold.trim() || '5m',
                  ramp: ladRamp.trim() || '0s',
                }));
                commitSteps(parsed.warm, builtSteps);
                setLadderOpen(false);
              }}
            >
              Применить ({ladderPreview.cnt} ступ.)
            </Button>
          </div>
        </div>
      )}

      {/* Явное предупреждение при нулевой длительности или некорректном формате времени */}
      {(totalSec <= 0 || hasMalformedDuration) && (
        <div
          role="alert"
          className={cn(
            'flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs',
            totalSec <= 0
              ? 'border-rose-200 bg-rose-50/90 text-rose-800 dark:border-rose-500/35 dark:bg-rose-500/12 dark:text-rose-200'
              : 'border-amber-200 bg-amber-50/90 text-amber-900 dark:border-amber-500/35 dark:bg-amber-500/12 dark:text-amber-200'
          )}
        >
          <span className="flex items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>
              {hasMalformedDuration
                ? 'Некорректный формат времени стадии: используйте латинские суффиксы k6 (например, 30s, 1m, 5m, 1h).'
                : (mode === 'steps' && localSteps.length === 0) || stages.length === 0
                  ? 'Суммарная длительность сценария — 0 с (нет активных ступеней). Добавьте хотя бы одну ступень.'
                  : 'Суммарная длительность всех стадий равна 0 с — k6 завершит сценарий мгновенно. Задайте длительность полки (например, 5m).'}
            </span>
          </span>
          {totalSec <= 0 && (
            <Button
              variant="outline"
              size="xs"
              onClick={() => {
                if (mode === 'steps') {
                  if (localSteps.length === 0) {
                    addSmartStep(false);
                  } else {
                    commitSteps(
                      parsed.warm,
                      localSteps.map((s) => ({
                        ...s,
                        hold: parseDurationToSec(s.hold) > 0 ? s.hold : '5m',
                      }))
                    );
                  }
                } else if (stages.length === 0) {
                  emitRawStages([{ duration: '5m', target: isRate ? 50 : 20 }]);
                } else {
                  emitRawStages(
                    stages.map((s, idx) =>
                      idx === stages.length - 1 && parseDurationToSec(s.duration) <= 0
                        ? { ...s, duration: '5m' }
                        : s
                    )
                  );
                }
              }}
            >
              {localSteps.length === 0 && mode === 'steps' ? '+ Добавить ступень 5m' : 'Установить полку 5m'}
            </Button>
          )}
        </div>
      )}

      {/* Компактная полоса прогрева */}
      {warmupStagesCount > 0 && parsed.warm && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-200/90 bg-amber-50/70 dark:border-amber-500/30 dark:bg-amber-500/10 px-2.5 py-1 text-xs">
          <span className="inline-flex items-center gap-1 font-medium text-amber-900 dark:text-amber-200">
            <Flame className="h-3.5 w-3.5 text-amber-500" />
            Прогрев:
          </span>
          <span className="font-mono tabular-nums font-semibold text-amber-900 dark:text-amber-200">
            {startVal || 0} → {activeSteps[0]?.target ?? parsed.warm.target} {unit}
          </span>
          <span className="text-[11px] text-amber-700 dark:text-amber-300/80">за</span>
          <Input
            value={parsed.warm.duration}
            onChange={(e) => {
              const next = [...stages];
              const step1Target = activeSteps[0]?.target ?? parsed.warm?.target ?? 0;
              next[0] = { duration: e.target.value, target: step1Target };
              emitRawStages(next);
            }}
            className="h-6.5 w-18 px-2 text-xs font-mono tabular-nums"
          />
          <span className="text-[11px] text-amber-700/80 dark:text-amber-300/70 ml-auto">
            вне расчёта SLA
          </span>
        </div>
      )}

      {mode === 'steps' ? (
        <div className="space-y-1.5">
          {/* Таблица ступеней с быстрыми чипами в шапке */}
          {localSteps.length > 0 && (
            <div className="overflow-x-auto rounded-lg border border-slate-200/85 dark:border-[#232e44]">
              <table className="w-full text-xs">
                <thead className="bg-slate-50/90 dark:bg-[#0d1320] text-[11px] text-slate-500 dark:text-slate-400 border-b border-slate-200/80 dark:border-[#1e283c]">
                  <tr>
                    <th className="w-11 px-2.5 py-1.5 text-left font-semibold">#</th>
                    <th className="px-2 py-1.5 text-left font-semibold">
                      Целевой уровень ({unit})
                    </th>
                    <th className="w-20 px-2 py-1.5 text-left font-semibold">Доля</th>
                    <th className="px-2 py-1.5 text-left font-semibold">
                      <div className="inline-flex flex-wrap items-center gap-1">
                        <span>Переход</span>
                        {RAMP_QUICK_CHIPS.map((rv) => (
                          <button
                            key={rv}
                            type="button"
                            title={`Установить переход ${rv} для всех ступеней`}
                            onClick={() =>
                              commitSteps(
                                parsed.warm,
                                localSteps.map((s, idx) =>
                                  idx === 0 && parsed.warm ? { ...s, ramp: '0s' } : { ...s, ramp: rv }
                                )
                              )
                            }
                            className="rounded border border-slate-200 dark:border-[#2d3a54] bg-white dark:bg-[#151d2c] px-1 py-0 font-mono tabular-nums text-[10px] font-normal text-slate-600 dark:text-slate-300 hover:border-indigo-400 hover:text-indigo-600 dark:hover:text-indigo-300 cursor-pointer"
                          >
                            {rv}
                          </button>
                        ))}
                      </div>
                    </th>
                    <th className="px-2 py-1.5 text-left font-semibold">
                      <div className="inline-flex flex-wrap items-center gap-1">
                        <span>Полка</span>
                        {HOLD_QUICK_CHIPS.map((hv) => (
                          <button
                            key={hv}
                            type="button"
                            title={`Установить полку ${hv} для всех ступеней`}
                            onClick={() =>
                              commitSteps(
                                parsed.warm,
                                localSteps.map((s) => ({ ...s, hold: hv }))
                              )
                            }
                            className="rounded border border-slate-200 dark:border-[#2d3a54] bg-white dark:bg-[#151d2c] px-1 py-0 font-mono tabular-nums text-[10px] font-normal text-slate-600 dark:text-slate-300 hover:border-indigo-400 hover:text-indigo-600 dark:hover:text-indigo-300 cursor-pointer"
                          >
                            {hv}
                          </button>
                        ))}
                      </div>
                    </th>
                    <th className="w-24 px-2 py-1.5 text-right font-semibold" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-[#1c2538] bg-white dark:bg-[#111723]">
                  {localSteps.map((st, sIdx) => (
                    <StageStepRow
                      key={sIdx}
                      step={st}
                      sIdx={sIdx}
                      isLast={sIdx >= localSteps.length - 1}
                      hasWarm={hasWarm}
                      baseStepTarget={baseStepTarget}
                      unit={unit}
                      onUpdateStep={handleUpdateStep}
                      onMoveStep={handleMoveStep}
                      onRemoveStep={handleRemoveStep}
                      onDuplicateStep={handleDuplicateStep}
                      onCellKeyDown={handleStepCellKeyDown}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <Button variant="outline" size="xs" onClick={() => addSmartStep(false)}>
                <Plus className="h-3.5 w-3.5" />
                Ступень
              </Button>
              <Button variant="outline" size="xs" className="tabular-nums" onClick={() => addSmartStep(true)}>
                <TrendingUp className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                +20%
              </Button>
            </div>
            {localSteps.length > 1 && (
              <span className="hidden sm:inline text-[10px] text-slate-400 dark:text-slate-500">
                ↑↓ / Enter — по ячейкам · Ctrl+Enter — новая ступень
              </span>
            )}
          </div>
        </div>
      ) : (
        /* Режим сырого массива stages k6 */
        <div className="space-y-2">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-1.5">
            {stages.map((st, sIdx) => {
              const isWarmRow = sIdx < warmupStagesCount;
              return (
                <StageRawRow
                  key={sIdx}
                  stage={st}
                  sIdx={sIdx}
                  isLast={sIdx >= stages.length - 1}
                  isWarmRow={isWarmRow}
                  canMoveUp={sIdx > warmupStagesCount}
                  warmDisplayTarget={isWarmRow ? (stages[1]?.target ?? st.target ?? 0) : 0}
                  unit={unit}
                  onUpdateStage={handleUpdateRawStage}
                  onDuplicateStage={handleDuplicateRawStage}
                  onMoveStage={handleMoveRawStage}
                  onRemoveStage={handleRemoveRawStage}
                  onCellKeyDown={handleRawCellKeyDown}
                />
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <Button
              variant="outline"
              size="xs"
              onClick={() => {
                const last = stages[stages.length - 1];
                emitRawStages([
                  ...stages,
                  { duration: last?.duration || '2m', target: last?.target ?? (isRate ? 50 : 20) },
                ]);
              }}
            >
              <Plus className="h-3.5 w-3.5" />
              Стадия
            </Button>
            <Button
              variant="outline"
              size="xs"
              className="tabular-nums"
              onClick={() => {
                const last = stages[stages.length - 1];
                emitRawStages([
                  ...stages,
                  { duration: '5m', target: last?.target ?? (isRate ? 50 : 20) },
                ]);
              }}
            >
              + Полка 5m
            </Button>
            <Button
              variant="outline"
              size="xs"
              className="tabular-nums"
              onClick={() => {
                const last = stages[stages.length - 1];
                const base = calcExpr(last?.target) || (isRate ? 50 : 20);
                const nextT = Math.max(1, Math.round(base * 1.2));
                emitRawStages([
                  ...stages,
                  { duration: '30s', target: nextT },
                  { duration: '3m', target: nextT },
                ]);
              }}
            >
              + Ступень +20%
            </Button>
          </div>
        </div>
      )}
    </div>
  );
});
