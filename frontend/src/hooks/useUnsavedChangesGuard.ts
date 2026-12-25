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

interface ActiveGuardEntry {
  checkAllowNavigate: () => Promise<boolean>;
}

const activeGuards = new Set<ActiveGuardEntry>();
let globalNavigationInFlight = false;

function isSameCurrentSpaDestination(to: string): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const normalizedSpa = to.startsWith('/') ? to : `/${to}`;
    const fullHref = normalizedSpa === '/' ? '/app' : `/app${normalizedSpa}`;
    const targetUrl = new URL(fullHref, window.location.origin);
    const currentPath = window.location.pathname.replace(/\/+$/, '') || '/';
    const nextPath = targetUrl.pathname.replace(/\/+$/, '') || '/';
    return (
      currentPath === nextPath &&
      window.location.search === targetUrl.search &&
      window.location.hash === targetUrl.hash
    );
  } catch {
    return false;
  }
}

/**
 * Выполняет императивный SPA-переход с учётом всех активных `useUnsavedChangesGuard`
 * (например, из палитры быстрого перехода Ctrl+K по клику или клавише Enter).
 */
export async function requestGuardedNavigate(to: string, navigate: (to: string) => void): Promise<boolean> {
  if (isSameCurrentSpaDestination(to)) {
    return true;
  }
  if (activeGuards.size === 0) {
    navigate(to);
    return true;
  }
  if (globalNavigationInFlight) {
    return false;
  }
  globalNavigationInFlight = true;
  try {
    for (const guard of Array.from(activeGuards)) {
      const allowed = await guard.checkAllowNavigate();
      if (!allowed) {
        return false;
      }
    }
    navigate(to);
    return true;
  } finally {
    globalNavigationInFlight = false;
  }
}

/**
 * Предупреждает пользователя при закрытии / перезагрузке вкладки (beforeunload),
 * а также перехватывает внутренние SPA-клики по ссылкам (<a href="/app/...">)
 * и переходы через `requestGuardedNavigate`, если на странице есть несохранённые изменения.
 */
export function useUnsavedChangesGuard(isDirty: boolean, options?: UnsavedChangesGuardOptions) {
  const confirm = useConfirm();
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const confirmRef = useRef(confirm);
  confirmRef.current = confirm;
  const optionsRef = useRef(options);
  optionsRef.current = options;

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

    const entry: ActiveGuardEntry = {
      checkAllowNavigate: async () => {
        const customHook = optionsRef.current?.onBeforeNavigate;
        if (customHook) {
          return Boolean(await customHook());
        }
        return confirmDiscardIfDirty(true, confirmRef.current, optionsRef.current?.confirmOverrides);
      },
    };
    activeGuards.add(entry);
    return () => {
      activeGuards.delete(entry);
    };
  }, [isDirty]);

  useEffect(() => {
    if (!isDirty) return;

    const handleDocClickCapture = (e: MouseEvent) => {
      if (e.defaultPrevented) return;
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;

      const targetEl = e.target instanceof Element ? e.target : null;
      const anchor = targetEl?.closest('a[href]') as HTMLAnchorElement | null;
      if (!anchor) return;
      if (anchor.dataset.guardedManual === 'true') return;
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

      const spaPath = (targetUrl.pathname.slice('/app'.length) || '/') + targetUrl.search + targetUrl.hash;
      if (isSameCurrentSpaDestination(spaPath)) return;

      e.preventDefault();
      e.stopPropagation();

      void requestGuardedNavigate(spaPath, navigateRef.current);
    };

    document.addEventListener('click', handleDocClickCapture, true);
    return () => document.removeEventListener('click', handleDocClickCapture, true);
  }, [isDirty]);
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
