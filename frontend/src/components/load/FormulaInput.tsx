import React, { useEffect, useState } from 'react';
import { cn } from '@/lib/utils';

export function calcExpr(text: unknown): number {
  const src = String(text ?? '')
    .replace(/,/g, '.')
    .replace(/[x×]/gi, '*')
    .replace(/÷/g, '/')
    .replace(/\s+/g, '');
  if (src === '' || !/^[0-9.+\-*/()]+$/.test(src)) return NaN;
  let i = 0;

  function num(): number {
    if (src[i] === '(') {
      i++;
      const v = add();
      if (src[i] !== ')') throw new Error('paren');
      i++;
      return v;
    }
    const m = /^(?:[0-9]+\.?[0-9]*|\.[0-9]+)/.exec(src.slice(i));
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
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(normalized)) return false;
  return /[+\-*/×÷()xX]/.test(normalized);
}

interface FormulaInputProps {
  value: number | string;
  onChange: (num: number) => void;
  integer?: boolean;
  min?: number;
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

export function FormulaInput({
  value,
  onChange,
  integer = false,
  min = 0,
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
}: FormulaInputProps) {
  const [raw, setRaw] = useState<string>(String(value ?? ''));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) {
      setRaw(String(value ?? ''));
    }
  }, [value, focused]);

  const parsed = calcExpr(raw);
  const valid = Number.isFinite(parsed);
  const normalized = valid
    ? Math.max(min, integer ? Math.round(parsed) : Math.round(parsed * 10000) / 10000)
    : null;
  const hasFormula = isFormulaString(raw);
  const hasCommaDecimal = !integer && !hasFormula && valid && raw.includes(',');

  const commit = () => {
    setFocused(false);
    if (normalized !== null) {
      setRaw(String(normalized));
      if (normalized !== Number(value)) {
        onChange(normalized);
      }
    } else {
      setRaw(String(value ?? 0));
    }
  };

  const suffixPad = suffix ? (suffix.length > 2 ? 'pr-10' : 'pr-6.5') : '';

  return (
    <div className={cn('relative inline-flex items-center', className)}>
      <input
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
          if (Number.isFinite(v)) {
            const norm = Math.max(min, integer ? Math.round(v) : Math.round(v * 10000) / 10000);
            if (norm !== Number(value)) {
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
        className={cn(
          'h-7.5 w-full rounded-lg border px-2 py-1 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 transition-colors focus:outline-none focus:ring-2 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:opacity-55 dark:disabled:bg-[#111723]',
          raw.trim() !== '' && !valid
            ? 'border-rose-300 bg-rose-50/40 dark:bg-rose-950/30 dark:border-rose-500/60 focus:ring-rose-500/25'
            : hasFormula && valid
            ? 'border-indigo-300 bg-indigo-50/30 dark:bg-indigo-950/30 dark:border-indigo-500/60 focus:ring-indigo-500/25'
            : 'border-slate-200 bg-white dark:bg-[#0b0f18] dark:border-[#2d3a54] focus:border-indigo-500 dark:focus:border-indigo-400 focus:ring-indigo-500/15',
          suffixPad,
          inputClassName
        )}
      />
      {hasFormula && valid && normalized !== null && (
        <span className="pointer-events-none absolute -top-2 right-1 rounded bg-indigo-600 dark:bg-indigo-500 px-1 py-0 text-[10px] font-mono tabular-nums font-semibold text-white shadow-2xs">
          = {normalized}
        </span>
      )}
      {focused && hasCommaDecimal && normalized !== null && (
        <span className="pointer-events-none absolute -top-2 right-1 rounded bg-slate-700 dark:bg-slate-600 px-1 py-0 text-[10px] font-mono tabular-nums font-medium text-white shadow-2xs">
          {normalized}
        </span>
      )}
      {suffix && (
        <span className="pointer-events-none absolute right-2 text-[10px] font-medium tabular-nums text-slate-400 dark:text-slate-500">
          {suffix}
        </span>
      )}
    </div>
  );
}
