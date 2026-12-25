import React, { forwardRef, useEffect, useMemo, useState } from 'react';
import { cn } from '@/lib/utils';

const SIMPLE_NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
const EXPR_CHARS_RE = /^[0-9.+\-*/()]+$/;
const LEADING_NUM_RE = /^(?:[0-9]+\.?[0-9]*|\.[0-9]+)/;
const FORMULA_OP_RE = /[+\-*/×÷()xX]/;

export function calcExpr(text: unknown): number {
  const src = String(text ?? '')
    .replace(/,/g, '.')
    .replace(/[x×]/gi, '*')
    .replace(/÷/g, '/')
    .replace(/\s+/g, '');
  if (src === '' || !EXPR_CHARS_RE.test(src)) return NaN;
  if (SIMPLE_NUM_RE.test(src)) {
    const fast = parseFloat(src);
    return Number.isFinite(fast) ? fast : NaN;
  }

  let i = 0;

  function num(): number {
    if (src[i] === '(') {
      i++;
      const v = add();
      if (src[i] !== ')') throw new Error('paren');
      i++;
      return v;
    }
    const m = LEADING_NUM_RE.exec(src.slice(i));
    if (!m) throw new Error('num');
    i += m[0].length;
    return parseFloat(m[0]);
  }

  function unary(): number {
    if (src[i] === '-') {
      i++;
      return -unary();
    }
    if (src[i] === '+') {
      i++;
      return unary();
    }
    return num();
  }

  function mul(): number {
    let v = unary();
    while (src[i] === '*' || src[i] === '/') {
      const op = src[i++];
      const r = unary();
      v = op === '*' ? v * r : v / r;
    }
    return v;
  }

  function add(): number {
    let v = mul();
    while (src[i] === '+' || src[i] === '-') {
      const op = src[i++];
      const r = mul();
      v = op === '+' ? v + r : v - r;
    }
    return v;
  }

  try {
    const v = add();
    return i === src.length && Number.isFinite(v) ? v : NaN;
  } catch {
    return NaN;
  }
}

export function isFormulaString(text: string): boolean {
  const normalized = text.replace(/,/g, '.').replace(/\s+/g, '');
  if (!normalized) return false;
  if (SIMPLE_NUM_RE.test(normalized)) return false;
  return FORMULA_OP_RE.test(normalized);
}

function toFiniteNumber(val: number | string | null | undefined): number | null {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

const WRAPPER_BASE_CLS = 'relative inline-flex items-center';
const INPUT_BASE_CLS =
  'h-7.5 w-full rounded-lg border pl-2 py-1 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 transition-colors focus:outline-none focus:ring-2 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:opacity-55 dark:disabled:bg-[#111723]';
const INPUT_STATE_INVALID_CLS =
  'border-rose-300 bg-rose-50/40 dark:bg-rose-950/30 dark:border-rose-500/60 focus:ring-rose-500/25';
const INPUT_STATE_FORMULA_CLS =
  'border-indigo-300 bg-indigo-50/30 dark:bg-indigo-950/30 dark:border-indigo-500/60 focus:ring-indigo-500/25';
const INPUT_STATE_DEFAULT_CLS =
  'border-slate-200 bg-white dark:bg-[#0b0f18] dark:border-[#2d3a54] focus:border-indigo-500 dark:focus:border-indigo-400 focus:ring-indigo-500/15';
const FORMULA_BADGE_CLS =
  'pointer-events-none absolute -top-2 right-1 rounded bg-indigo-600 dark:bg-indigo-500 px-1 py-0 text-[10px] font-mono tabular-nums font-semibold text-white shadow-2xs';
const COMMA_BADGE_CLS =
  'pointer-events-none absolute -top-2 right-1 rounded bg-slate-700 dark:bg-slate-600 px-1 py-0 text-[10px] font-mono tabular-nums font-medium text-white shadow-2xs';
const SUFFIX_CLS =
  'pointer-events-none absolute right-2 text-[10px] font-medium tabular-nums text-slate-400 dark:text-slate-500';

export interface FormulaInputProps {
  value: number | string;
  onChange: (num: number) => void;
  integer?: boolean;
  min?: number;
  allowZero?: boolean;
  placeholder?: string;
  title?: string;
  className?: string;
  inputClassName?: string;
  suffix?: string;
  disabled?: boolean;
  onKeyDown?: React.KeyboardEventHandler<HTMLInputElement>;
  dataStepCell?: string;
  dataRawCell?: string;
  ariaLabel?: string;
}

const FormulaInputBase = forwardRef<HTMLInputElement, FormulaInputProps>(function FormulaInput(
  {
    value,
    onChange,
    integer = false,
    min = 0,
    allowZero,
    placeholder,
    title = 'Число или формула: 0,5 · 150*1,2 · (100+20)/2 (точка и запятая поддерживаются)',
    className = '',
    inputClassName = '',
    suffix,
    disabled = false,
    onKeyDown: externalOnKeyDown,
    dataStepCell,
    dataRawCell,
    ariaLabel,
  },
  ref
) {
  const [raw, setRaw] = useState<string>(() => String(value ?? ''));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) {
      setRaw(String(value ?? ''));
    }
  }, [value, focused]);

  const { valid, normalized, hasFormula, hasCommaDecimal } = useMemo(() => {
    const parsed = calcExpr(raw);
    const isValid = Number.isFinite(parsed) && (allowZero !== false || parsed > 0);
    let norm: number | null = null;
    if (isValid) {
      const rounded = integer ? Math.round(parsed) : Math.round(parsed * 10000) / 10000;
      norm = allowZero && rounded === 0 ? 0 : Math.max(min, rounded);
    }
    const formula = isFormulaString(raw);
    const commaDec = !integer && !formula && isValid && raw.includes(',');
    return {
      valid: isValid,
      normalized: norm,
      hasFormula: formula,
      hasCommaDecimal: commaDec,
    };
  }, [raw, integer, min, allowZero]);

  const commit = () => {
    setFocused(false);
    const currentNum = toFiniteNumber(value);
    if (normalized !== null) {
      setRaw(String(normalized));
      if (currentNum === null || normalized !== currentNum) {
        onChange(normalized);
      }
    } else if (currentNum !== null) {
      setRaw(String(currentNum));
    } else {
      const fallback =
        value !== undefined && value !== null && String(value) !== ''
          ? String(value)
          : '';
      setRaw(fallback);
    }
  };

  const padRightCls = suffix ? (suffix.length > 2 ? 'pr-10' : 'pr-6.5') : 'pr-2';
  const stateCls =
    raw.trim() !== '' && !valid
      ? INPUT_STATE_INVALID_CLS
      : hasFormula && valid
        ? INPUT_STATE_FORMULA_CLS
        : INPUT_STATE_DEFAULT_CLS;

  const wrapperCls = className ? cn(WRAPPER_BASE_CLS, className) : WRAPPER_BASE_CLS;
  const resolvedInputCls = inputClassName
    ? cn(INPUT_BASE_CLS, stateCls, padRightCls, inputClassName)
    : `${INPUT_BASE_CLS} ${stateCls} ${padRightCls}`;

  return (
    <div className={wrapperCls}>
      <input
        ref={ref}
        type="text"
        inputMode={integer ? 'numeric' : 'decimal'}
        autoComplete="off"
        disabled={disabled}
        value={raw}
        placeholder={placeholder}
        title={title}
        aria-label={ariaLabel}
        data-step-cell={dataStepCell}
        data-raw-cell={dataRawCell}
        onFocus={() => setFocused(true)}
        onChange={(e) => {
          const next = e.target.value;
          setRaw(next);
          const v = calcExpr(next);
          if (Number.isFinite(v) && (allowZero !== false || v > 0)) {
            const rounded = integer ? Math.round(v) : Math.round(v * 10000) / 10000;
            const norm = allowZero && rounded === 0 ? 0 : Math.max(min, rounded);
            const currentNum = toFiniteNumber(value);
            if (currentNum === null || norm !== currentNum) {
              onChange(norm);
            }
          }
        }}
        onBlur={commit}
        onKeyDown={(e) => {
          externalOnKeyDown?.(e);
          if (e.defaultPrevented) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            (e.target as HTMLInputElement).blur();
          } else if (e.key === 'Escape' && raw !== String(value ?? '')) {
            e.preventDefault();
            e.stopPropagation();
            setRaw(String(value ?? ''));
            setFocused(false);
            (e.target as HTMLInputElement).blur();
          }
        }}
        className={resolvedInputCls}
      />
      {hasFormula && valid && normalized !== null && (
        <span className={FORMULA_BADGE_CLS}>= {normalized}</span>
      )}
      {focused && hasCommaDecimal && normalized !== null && (
        <span className={COMMA_BADGE_CLS}>{normalized}</span>
      )}
      {suffix && <span className={SUFFIX_CLS}>{suffix}</span>}
    </div>
  );
});

export const FormulaInput = React.memo(FormulaInputBase);
