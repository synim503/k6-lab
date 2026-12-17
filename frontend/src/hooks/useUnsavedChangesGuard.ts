import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useConfirm, type ConfirmOptions } from '@/components/ui/ConfirmContext';

export interface UnsavedChangesGuardOptions {
  /**
   * Опциональный асинхронный хук перед SPA-переходом по ссылке (например, принудительный flush автосохранения).
   * Если возвращает true — переход выполняется без диалога подтверждения.
   */
  onBeforeNavigate?: () => Promise<boolean> | boolean;
  confirmOverrides?: Partial<ConfirmOptions>;
}

/**
 * Предупреждает пользователя при закрытии / перезагрузке вкладки (beforeunload),
 * а также перехватывает внутренние SPA-клики по ссылкам (<a href="/app/...">),
 * если на странице есть несохранённые изменения.
 */
export function useUnsavedChangesGuard(isDirty: boolean, options?: UnsavedChangesGuardOptions) {
  const confirm = useConfirm();
  const navigate = useNavigate();
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const inFlightRef = useRef(false);

  useEffect(() => {
    if (!isDirty) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isDirty]);

  useEffect(() => {
    if (!isDirty) return;

    const handleDocClickCapture = (e: MouseEvent) => {
      if (e.defaultPrevented) return;
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;

      const targetEl = e.target instanceof Element ? e.target : null;
      const anchor = targetEl?.closest('a[href]') as HTMLAnchorElement | null;
      if (!anchor) return;
      if (anchor.hasAttribute('download')) return;
      if (anchor.target && anchor.target !== '_self') return;

      const rawHref = anchor.getAttribute('href') || '';
      if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:')) return;

      let targetUrl: URL;
      try {
        targetUrl = new URL(anchor.href, window.location.origin);
      } catch {
        return;
      }

      if (targetUrl.origin !== window.location.origin) return;
      const isAppRoute = targetUrl.pathname === '/app' || targetUrl.pathname.startsWith('/app/');
      if (!isAppRoute) return;

      const currentFull = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      const nextFull = `${targetUrl.pathname}${targetUrl.search}${targetUrl.hash}`;
      if (currentFull === nextFull) return;

      e.preventDefault();
      e.stopPropagation();

      if (inFlightRef.current) return;
      inFlightRef.current = true;

      const spaPath = (targetUrl.pathname.slice('/app'.length) || '/') + targetUrl.search + targetUrl.hash;

      void (async () => {
        try {
          const customHook = optionsRef.current?.onBeforeNavigate;
          if (customHook) {
            const allowed = await customHook();
            if (allowed) {
              navigate(spaPath);
            }
            return;
          }
          const ok = await confirmDiscardIfDirty(true, confirm, optionsRef.current?.confirmOverrides);
          if (ok) {
            navigate(spaPath);
          }
        } finally {
          inFlightRef.current = false;
        }
      })();
    };

    document.addEventListener('click', handleDocClickCapture, true);
    return () => document.removeEventListener('click', handleDocClickCapture, true);
  }, [isDirty, confirm, navigate]);
}

/**
 * Проверяет наличие несохранённых изменений перед переключением профиля, графика или скрипта внутри SPA.
 * Возвращает true, если можно продолжать переход.
 */
export async function confirmDiscardIfDirty(
  isDirty: boolean,
  confirm: (opts: ConfirmOptions) => Promise<boolean>,
  overrides?: Partial<ConfirmOptions>
): Promise<boolean> {
  if (!isDirty) return true;
  return confirm({
    title: 'Несохранённые изменения',
    message: 'На странице есть несохранённые правки. Переключиться без сохранения и потерять их?',
    confirmText: 'Продолжить без сохранения',
    variant: 'warning',
    ...overrides,
  });
}
