import React from 'react';
import { cn, type BadgeVariant } from '@/lib/utils';
import { Loader2, X } from 'lucide-react';

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'outline' | 'ghost' | 'danger' | 'success' | 'warning';
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'icon';
  loading?: boolean;
}

const BUTTON_BASE_CLS =
  'inline-flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/40 disabled:pointer-events-none disabled:opacity-50 cursor-pointer whitespace-nowrap';

const BUTTON_VARIANTS: Record<NonNullable<ButtonProps['variant']>, string> = {
  primary:
    'bg-indigo-600 text-white hover:bg-indigo-700 dark:bg-indigo-500 dark:hover:bg-indigo-400 shadow-[0_1px_2px_rgba(15,23,42,0.12)] dark:shadow-[0_1px_2px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,0.14)]',
  secondary:
    'bg-slate-100 text-slate-800 hover:bg-slate-200/80 dark:bg-[#1e283d] dark:text-slate-100 dark:border dark:border-[#31405e] dark:hover:bg-[#27344f]',
  outline:
    'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 hover:border-slate-300 hover:text-slate-900 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-200 dark:hover:bg-[#1d273b] dark:hover:border-[#3e5075] dark:hover:text-white',
  ghost:
    'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-[#1c263a] dark:hover:text-white',
  danger: 'bg-rose-600 text-white hover:bg-rose-700 dark:bg-rose-600 dark:hover:bg-rose-500 shadow-2xs',
  success: 'bg-emerald-600 text-white hover:bg-emerald-700 dark:bg-emerald-600 dark:hover:bg-emerald-500 shadow-2xs',
  warning: 'bg-amber-500 text-white hover:bg-amber-600 shadow-2xs',
};

const BUTTON_SIZES: Record<NonNullable<ButtonProps['size']>, string> = {
  xs: 'h-7 px-2.5 text-xs font-medium rounded-md gap-1',
  sm: 'h-8 px-3 text-xs font-medium rounded-lg gap-1.5',
  md: 'h-8.5 px-3.5 text-[13px] font-medium rounded-lg gap-1.5',
  lg: 'h-9.5 px-4 text-sm font-semibold rounded-lg gap-2',
  icon: 'h-8 w-8 rounded-lg p-0 justify-center',
};

export const Button = React.memo(
  React.forwardRef<HTMLButtonElement, ButtonProps>(
    ({ className, variant = 'primary', size = 'md', loading, disabled, children, type = 'button', ...props }, ref) => {
      const base = `${BUTTON_BASE_CLS} ${BUTTON_VARIANTS[variant]} ${BUTTON_SIZES[size]}`;
      return (
        <button
          ref={ref}
          type={type}
          disabled={disabled || loading}
          className={className ? cn(base, className) : base}
          {...props}
        >
          {loading && <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />}
          {children}
        </button>
      );
    }
  )
);
Button.displayName = 'Button';

const CARD_BASE_CLS = 'rounded-xl border border-slate-200/95 bg-white dark:border-[#232e44] dark:bg-[#111723]';

export function Card({ className, children, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={className ? cn(CARD_BASE_CLS, className) : CARD_BASE_CLS} {...props}>
      {children}
    </div>
  );
}

const CARD_HEADER_BASE_CLS =
  'flex items-center justify-between gap-3 rounded-t-xl border-b border-slate-100 px-4 py-2.5 dark:border-[#1e283c]';

export function CardHeader({ className, children, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={className ? cn(CARD_HEADER_BASE_CLS, className) : CARD_HEADER_BASE_CLS} {...props}>
      {children}
    </div>
  );
}

export function CardBody({ className, children, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={className ? cn('p-4', className) : 'p-4'} {...props}>
      {children}
    </div>
  );
}

type DotTone = 'neutral' | 'success' | 'warning' | 'danger' | 'info';

const STATUS_DOT_COLORS: Record<DotTone, string> = {
  neutral: 'bg-slate-400 dark:bg-slate-500',
  success: 'bg-emerald-500 dark:bg-emerald-400',
  warning: 'bg-amber-500 dark:bg-amber-400',
  danger: 'bg-rose-500 dark:bg-rose-400',
  info: 'bg-indigo-500 dark:bg-indigo-400',
};

export const StatusDot = React.memo(function StatusDot({
  tone = 'neutral',
  pulse = false,
  className,
}: {
  tone?: DotTone;
  pulse?: boolean;
  className?: string;
}) {
  const colorCls = STATUS_DOT_COLORS[tone];
  return (
    <span className={className ? cn('relative inline-flex h-2 w-2 shrink-0', className) : 'relative inline-flex h-2 w-2 shrink-0'}>
      {pulse && (
        <span className={`pointer-events-none absolute inline-flex h-full w-full animate-ping rounded-full opacity-65 ${colorCls}`} />
      )}
      <span className={`relative inline-flex rounded-full h-full w-full ${colorCls}`} />
    </span>
  );
});

const BADGE_BASE_CLS =
  'inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-[11px] leading-4 font-medium ring-1 ring-inset tabular-nums';

const BADGE_STYLES: Record<BadgeVariant, string> = {
  default: 'bg-slate-100 text-slate-700 ring-slate-200/90 dark:bg-[#1c263a] dark:text-slate-200 dark:ring-[#2e3c59]',
  neutral: 'bg-slate-100 text-slate-700 ring-slate-200/90 dark:bg-[#1c263a] dark:text-slate-200 dark:ring-[#2e3c59]',
  success: 'bg-emerald-50/90 text-emerald-700 ring-emerald-200/90 dark:bg-emerald-500/15 dark:text-emerald-300 dark:ring-emerald-400/35',
  warning: 'bg-amber-50/90 text-amber-800 ring-amber-200/90 dark:bg-amber-500/15 dark:text-amber-200 dark:ring-amber-400/35',
  danger: 'bg-rose-50/90 text-rose-700 ring-rose-200/90 dark:bg-rose-500/15 dark:text-rose-200 dark:ring-rose-400/35',
  info: 'bg-indigo-50/90 text-indigo-700 ring-indigo-200/90 dark:bg-indigo-500/18 dark:text-indigo-200 dark:ring-indigo-400/35',
  purple: 'bg-purple-50/90 text-purple-700 ring-purple-200/90 dark:bg-purple-500/18 dark:text-purple-200 dark:ring-purple-400/35',
};

const BADGE_DOT_TONE: Record<BadgeVariant, DotTone> = {
  default: 'neutral',
  neutral: 'neutral',
  success: 'success',
  warning: 'warning',
  danger: 'danger',
  info: 'info',
  purple: 'info',
};

export const Badge = React.memo(function Badge({
  variant = 'default',
  dot = false,
  pulse = false,
  className,
  children,
  ...props
}: React.HTMLAttributes<HTMLSpanElement> & {
  variant?: BadgeVariant;
  dot?: boolean;
  pulse?: boolean;
}) {
  const base = `${BADGE_BASE_CLS} ${BADGE_STYLES[variant]}`;
  return (
    <span className={className ? cn(base, className) : base} {...props}>
      {dot && <StatusDot tone={BADGE_DOT_TONE[variant]} pulse={pulse} className="h-1.5 w-1.5" />}
      {children}
    </span>
  );
});

const INPUT_BASE_CLS =
  'flex h-8.5 w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/15 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:opacity-60 dark:border-[#2d3a54] dark:bg-[#0b0f18] dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:border-indigo-400 dark:disabled:bg-[#111723]';

export const Input = React.memo(
  React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(({ className, ...props }, ref) => (
    <input ref={ref} className={className ? cn(INPUT_BASE_CLS, className) : INPUT_BASE_CLS} {...props} />
  ))
);
Input.displayName = 'Input';

const TEXTAREA_BASE_CLS =
  'flex w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/15 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:opacity-60 dark:border-[#2d3a54] dark:bg-[#0b0f18] dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:border-indigo-400 dark:disabled:bg-[#111723]';

export const Textarea = React.memo(
  React.forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement>>(
    ({ className, ...props }, ref) => (
      <textarea ref={ref} className={className ? cn(TEXTAREA_BASE_CLS, className) : TEXTAREA_BASE_CLS} {...props} />
    )
  )
);
Textarea.displayName = 'Textarea';

const SELECT_BASE_CLS =
  'flex h-8.5 w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/15 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:opacity-60 dark:border-[#2d3a54] dark:bg-[#0b0f18] dark:text-slate-100 dark:focus:border-indigo-400 dark:disabled:bg-[#111723]';

export const Select = React.memo(
  React.forwardRef<HTMLSelectElement, React.SelectHTMLAttributes<HTMLSelectElement>>(
    ({ className, children, ...props }, ref) => (
      <select ref={ref} className={className ? cn(SELECT_BASE_CLS, className) : SELECT_BASE_CLS} {...props}>
        {children}
      </select>
    )
  )
);
Select.displayName = 'Select';

export const Switch = React.memo(function Switch({
  checked,
  onChange,
  disabled,
  label,
  className,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label?: React.ReactNode;
  className?: string;
}) {
  const baseLabelCls = `inline-flex items-center gap-2 select-none ${disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'}`;
  return (
    <label className={className ? cn(baseLabelCls, className) : baseLabelCls}>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={() => !disabled && onChange(!checked)}
        className={`relative inline-flex h-5 w-9 shrink-0 rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/40 ${
          checked ? 'bg-indigo-600 dark:bg-indigo-500' : 'bg-slate-300 dark:bg-slate-700'
        }`}
      >
        <span
          className={`switch-thumb pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow-xs transition-transform mt-0.5 ${
            checked ? 'translate-x-4.5' : 'translate-x-0.5'
          }`}
        />
      </button>
      {label && <span className="text-sm text-slate-700 dark:text-slate-300">{label}</span>}
    </label>
  );
});

/** Единая лаконичная шапка страницы без декоративных иконочных квадратов и лишнего шума */
export function PageHeader({
  title,
  subtitle,
  badge,
  breadcrumbs,
  actions,
  children,
  className,
}: {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  badge?: React.ReactNode;
  breadcrumbs?: React.ReactNode;
  actions?: React.ReactNode;
  children?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={className ? cn('space-y-3', className) : 'space-y-3'}>
      {breadcrumbs && <div className="text-xs text-slate-500 dark:text-slate-400">{breadcrumbs}</div>}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-slate-50">{title}</h1>
            {badge}
          </div>
          {subtitle && (
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400 max-w-3xl">{subtitle}</p>
          )}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2 shrink-0">{actions}</div>}
      </div>
      {children}
    </div>
  );
}

type KpiTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';

const KPI_DOT_TONE: Record<KpiTone, DotTone> = {
  neutral: 'neutral',
  accent: 'info',
  success: 'success',
  warning: 'warning',
  danger: 'danger',
};

const KPI_BORDER_ACCENT: Record<KpiTone, string> = {
  neutral: '',
  accent: 'border-l-2 border-l-indigo-500',
  success: 'border-l-2 border-l-emerald-500',
  warning: 'border-l-2 border-l-amber-500',
  danger: 'border-l-2 border-l-rose-500',
};

const KPI_BASE_CLS =
  'rounded-xl border border-slate-200/95 bg-white px-4 py-3 dark:border-[#232e44] dark:bg-[#111723] transition-colors';

/** Компактная высокосигнальная KPI-плитка телеметрии с табличными цифрами */
export const KpiTile = React.memo(function KpiTile({
  label,
  value,
  meta,
  tone = 'neutral',
  activePulse = false,
  rightSlot,
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement> & {
  label: React.ReactNode;
  value: React.ReactNode;
  meta?: React.ReactNode;
  tone?: KpiTone;
  activePulse?: boolean;
  rightSlot?: React.ReactNode;
}) {
  const accent = KPI_BORDER_ACCENT[tone];
  const base = accent ? `${KPI_BASE_CLS} ${accent}` : KPI_BASE_CLS;
  return (
    <div data-kpi="" className={className ? cn(base, className) : base} {...props}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
          {(tone !== 'neutral' || activePulse) && <StatusDot tone={KPI_DOT_TONE[tone]} pulse={activePulse} />}
          <span>{label}</span>
        </div>
        {rightSlot}
      </div>
      <div className="mt-1.5 text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-50 tabular-nums">
        {value}
      </div>
      {meta && <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums">{meta}</div>}
    </div>
  );
});

export interface SegmentedOption<T extends string = string> {
  value: T;
  label: React.ReactNode;
  count?: React.ReactNode;
  disabled?: boolean;
}

const SEG_WRAP_CLS =
  'inline-flex flex-wrap items-center gap-0.5 rounded-lg border border-slate-200/90 bg-slate-100/80 p-0.5 dark:border-[#243047] dark:bg-[#0d1320]';

/** Сегментированный переключатель фильтров / вкладок / режимов */
export function SegmentedControl<T extends string = string>({
  value,
  onChange,
  options,
  size = 'sm',
  className,
}: {
  value: T;
  onChange: (next: T) => void;
  options: SegmentedOption<T>[];
  size?: 'xs' | 'sm';
  className?: string;
}) {
  const sizeCls = size === 'xs' ? 'px-2.5 py-1 text-[11px]' : 'px-3 py-1 text-xs';
  return (
    <div role="tablist" className={className ? cn(SEG_WRAP_CLS, className) : SEG_WRAP_CLS}>
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={active}
            disabled={opt.disabled}
            onClick={() => !opt.disabled && onChange(opt.value)}
            className={`inline-flex items-center gap-1.5 rounded-md font-medium transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${sizeCls} ${
              active
                ? 'bg-white text-slate-900 shadow-2xs dark:bg-[#1e283d] dark:text-white'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
            }`}
          >
            <span>{opt.label}</span>
            {opt.count !== undefined && opt.count !== null && (
              <span
                className={`rounded px-1.5 py-0.2 text-[10px] font-semibold tabular-nums ${
                  active
                    ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-500/25 dark:text-indigo-200'
                    : 'bg-slate-200/70 text-slate-600 dark:bg-[#1a2336] dark:text-slate-400'
                }`}
              >
                {opt.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** Лёгкий заголовок секции без лишней вложенности карточек */
export function SectionHeading({
  title,
  meta,
  actions,
  className,
}: {
  title: React.ReactNode;
  meta?: React.ReactNode;
  actions?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={className ? cn('flex flex-wrap items-center justify-between gap-2', className) : 'flex flex-wrap items-center justify-between gap-2'}>
      <div className="flex items-baseline gap-2 min-w-0">
        <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{title}</h2>
        {meta && <span className="text-xs text-slate-500 dark:text-slate-400">{meta}</span>}
      </div>
      {actions && <div className="flex items-center gap-2 shrink-0">{actions}</div>}
    </div>
  );
}

export const openModalStack: symbol[] = [];
let savedBodyOverflow: string | null = null;

/**
 * Регистрирует полноэкранный слой (Modal, Command Palette, Lightbox, Fullscreen-лог)
 * в едином LIFO-стеке openModalStack: блокирует фоновую прокрутку документа и гарантирует,
 * что клавиша Escape закрывает строго верхний открытый слой без двойного срабатывания.
 */
export function useOverlayStack(open: boolean, onEscape: () => void): () => boolean {
  const onEscapeRef = React.useRef(onEscape);
  onEscapeRef.current = onEscape;
  const idRef = React.useRef<symbol | null>(null);

  React.useEffect(() => {
    if (!open) {
      idRef.current = null;
      return;
    }
    const overlayId = Symbol('k6-overlay');
    idRef.current = overlayId;
    if (openModalStack.length === 0 && typeof document !== 'undefined') {
      savedBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
    }
    openModalStack.push(overlayId);

    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (openModalStack[openModalStack.length - 1] !== overlayId) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onEscapeRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      if (idRef.current === overlayId) {
        idRef.current = null;
      }
      const idx = openModalStack.lastIndexOf(overlayId);
      if (idx !== -1) openModalStack.splice(idx, 1);
      if (openModalStack.length === 0 && typeof document !== 'undefined') {
        document.body.style.overflow = savedBodyOverflow ?? '';
        savedBodyOverflow = null;
      }
    };
  }, [open]);

  return React.useCallback(
    () => idRef.current !== null && openModalStack[openModalStack.length - 1] === idRef.current,
    []
  );
}

export function Modal({
  open,
  onClose,
  title,
  children,
  footer,
  maxWidth = 'max-w-lg',
}: {
  open: boolean;
  onClose: () => void;
  title: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
  maxWidth?: string;
}) {
  useOverlayStack(open, onClose);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/55 dark:bg-black/75" onMouseDown={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        className={cn(
          'w-full rounded-xl bg-white dark:bg-[#131a28] shadow-xl border border-slate-200 dark:border-[#2a3650] flex flex-col max-h-[90vh]',
          maxWidth
        )}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 rounded-t-xl border-b border-slate-100 dark:border-[#222d43] px-5 py-3.5 shrink-0">
          <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">{title}</div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-[#222d44] dark:hover:text-slate-100 cursor-pointer"
            aria-label="Закрыть"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="p-5 overflow-y-auto flex-1 text-slate-800 dark:text-slate-200">{children}</div>
        {footer && (
          <div className="flex items-center justify-end gap-2 rounded-b-xl border-t border-slate-100 dark:border-[#222d43] bg-slate-50/50 dark:bg-[#101623] px-5 py-3 shrink-0">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}

export const Spinner = React.memo(function Spinner({ label }: { label?: string }) {
  return (
    <div className="flex items-center justify-center gap-2 py-10 text-xs font-medium text-slate-500 dark:text-slate-400">
      <Loader2 className="h-4 w-4 animate-spin text-indigo-600 dark:text-indigo-400" />
      <span>{label || 'Загрузка…'}</span>
    </div>
  );
});

export const EmptyState = React.memo(function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon?: React.ReactNode;
  title: string;
  description?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center py-10 px-4 text-center">
      {icon && (
        <div className="mb-2.5 inline-flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 bg-slate-50 text-slate-400 dark:border-[#243047] dark:bg-[#151d2c] dark:text-slate-500">
          {icon}
        </div>
      )}
      <div className="text-sm font-medium text-slate-900 dark:text-slate-100">{title}</div>
      {description && <div className="mt-1 max-w-md text-xs text-slate-500 dark:text-slate-400">{description}</div>}
      {action && <div className="mt-3.5">{action}</div>}
    </div>
  );
});
