import React, { createContext, useCallback, useContext, useRef, useState } from 'react';
import { Button, Modal, StatusDot } from './primitives';
import { AlertTriangle } from 'lucide-react';

export interface ConfirmOptions {
  title: string;
  message: string;
  items?: string[];
  confirmText?: string;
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

  const confirm = useCallback<ConfirmFn>((opts) => {
    if (activeResolveRef.current) {
      const prevResolve = activeResolveRef.current;
      activeResolveRef.current = null;
      prevResolve(false);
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
  }, []);

  const variant = state?.variant ?? 'danger';

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      <Modal
        open={!!state}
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
            <span className="truncate">{state?.title || 'Подтвердите действие'}</span>
          </span>
        }
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => close(false)}>
              Отмена
            </Button>
            <Button
              variant={variant === 'warning' ? 'warning' : variant === 'primary' ? 'primary' : 'danger'}
              size="sm"
              onClick={() => close(true)}
            >
              {state?.confirmText || 'Удалить'}
            </Button>
          </>
        }
      >
        <p className="text-[13px] text-slate-600 dark:text-slate-300 leading-relaxed">{state?.message}</p>
        {state?.items && state.items.length > 0 && (
          <ul className="mt-3 max-h-44 overflow-y-auto rounded-lg border border-slate-200/90 bg-slate-50/90 dark:border-[#232e44] dark:bg-[#111723] divide-y divide-slate-200/60 dark:divide-[#1e283c] px-3 py-1 text-xs text-slate-700 dark:text-slate-200">
            {state.items.map((item, i) => (
              <li key={i} className="flex items-center gap-2 py-1 font-mono text-[11.5px] min-w-0">
                <span className="h-1 w-1 rounded-full bg-slate-400 dark:bg-slate-500 shrink-0" aria-hidden="true" />
                <span className="truncate">{item}</span>
              </li>
            ))}
          </ul>
        )}
      </Modal>
    </ConfirmContext.Provider>
  );
}
