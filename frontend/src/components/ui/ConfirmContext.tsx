import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Button, Modal, StatusDot } from './primitives';
import { AlertTriangle } from 'lucide-react';

export interface ConfirmOptions {
  title: string;
  message: string;
  items?: string[];
  confirmText?: string;
  cancelText?: string;
  variant?: 'danger' | 'warning' | 'primary';
}

type ConfirmFn = (opts: ConfirmOptions) => Promise<boolean>;

const ConfirmContext = createContext<ConfirmFn>(() => Promise.resolve(true));

export function useConfirm() {
  return useContext(ConfirmContext);
}

export function ConfirmProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<ConfirmOptions | null>(null);
  const activeResolveRef = useRef<((v: boolean) => void) | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const confirmBtnRef = useRef<HTMLButtonElement>(null);

  const confirm = useCallback<ConfirmFn>((opts) => {
    if (activeResolveRef.current) {
      const prevResolve = activeResolveRef.current;
      activeResolveRef.current = null;
      prevResolve(false);
    } else if (typeof document !== 'undefined') {
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    return new Promise<boolean>((resolve) => {
      activeResolveRef.current = resolve;
      setState({ ...opts });
    });
  }, []);

  const close = useCallback((result: boolean) => {
    const curResolve = activeResolveRef.current;
    activeResolveRef.current = null;
    setState(null);
    if (curResolve) {
      curResolve(result);
    }
    const prevEl = previousFocusRef.current;
    previousFocusRef.current = null;
    if (prevEl && typeof document !== 'undefined' && document.contains(prevEl)) {
      requestAnimationFrame(() => {
        if (document.contains(prevEl)) {
          prevEl.focus({ preventScroll: true });
        }
      });
    }
  }, []);

  const variant = state?.variant ?? 'danger';

  useEffect(() => {
    if (!state) return;

    // Для деструктивных и предупреждающих действий безопасно фокусируем «Отмена»,
    // для позитивных (primary) — кнопку подтверждения, чтобы фокус не оставался за подложкой.
    const defaultBtn = variant === 'primary' ? confirmBtnRef.current : cancelBtnRef.current;
    defaultBtn?.focus({ preventScroll: true });

    const onKeyDown = (e: KeyboardEvent) => {
      const dialogEl = cancelBtnRef.current?.closest('[role="dialog"]') as HTMLElement | null;
      if (!dialogEl) return;

      if (e.key === 'Tab') {
        const focusables = Array.from(
          dialogEl.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;

        if (!active || !dialogEl.contains(active)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus({ preventScroll: true });
        } else if (e.shiftKey && active === first) {
          e.preventDefault();
          last.focus({ preventScroll: true });
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus({ preventScroll: true });
        }
      } else if (
        (e.key === 'ArrowLeft' || e.key === 'ArrowRight') &&
        (document.activeElement === cancelBtnRef.current ||
          document.activeElement === confirmBtnRef.current)
      ) {
        e.preventDefault();
        if (document.activeElement === cancelBtnRef.current) {
          confirmBtnRef.current?.focus({ preventScroll: true });
        } else {
          cancelBtnRef.current?.focus({ preventScroll: true });
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [state, variant]);

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      {state && (
        <Modal
          open={true}
          onClose={() => close(false)}
          maxWidth="max-w-md"
          title={
            <span className="flex items-center gap-2 text-slate-900 dark:text-slate-100">
              {variant === 'primary' ? (
                <StatusDot tone="info" className="shrink-0" />
              ) : (
                <AlertTriangle
                  className={
                    variant === 'warning'
                      ? 'h-4 w-4 text-amber-500 dark:text-amber-400 shrink-0'
                      : 'h-4 w-4 text-rose-500 dark:text-rose-400 shrink-0'
                  }
                />
              )}
              <span className="truncate">{state.title || 'Подтвердите действие'}</span>
            </span>
          }
          footer={
            <>
              <Button ref={cancelBtnRef} variant="outline" size="sm" onClick={() => close(false)}>
                {state.cancelText || 'Отмена'}
              </Button>
              <Button
                ref={confirmBtnRef}
                variant={variant === 'warning' ? 'warning' : variant === 'primary' ? 'primary' : 'danger'}
                size="sm"
                onClick={() => close(true)}
              >
                {state.confirmText || (variant === 'danger' ? 'Удалить' : 'Подтвердить')}
              </Button>
            </>
          }
        >
          <p className="text-[13px] text-slate-600 dark:text-slate-300 leading-relaxed whitespace-pre-line">
            {state.message}
          </p>
          {state.items && state.items.length > 0 && (
            <div className="mt-3">
              {state.items.length > 4 && (
                <div className="mb-1 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  Выбрано элементов: {state.items.length}
                </div>
              )}
              <ul
                tabIndex={state.items.length > 5 ? 0 : undefined}
                className="max-h-44 overflow-y-auto rounded-lg border border-slate-200/90 bg-slate-50/90 dark:border-[#232e44] dark:bg-[#111723] divide-y divide-slate-200/60 dark:divide-[#1e283c] px-3 py-1 text-xs text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500/30"
              >
                {state.items.slice(0, 60).map((item, i) => (
                  <li key={i} className="flex items-center gap-2 py-1 font-mono text-[11.5px] min-w-0">
                    <span className="h-1 w-1 rounded-full bg-slate-400 dark:bg-slate-500 shrink-0" aria-hidden="true" />
                    <span className="truncate" title={item}>
                      {item}
                    </span>
                  </li>
                ))}
                {state.items.length > 60 && (
                  <li className="py-1 text-[11px] text-slate-500 dark:text-slate-400">
                    …и ещё {state.items.length - 60}
                  </li>
                )}
              </ul>
            </div>
          )}
        </Modal>
      )}
    </ConfirmContext.Provider>
  );
}
