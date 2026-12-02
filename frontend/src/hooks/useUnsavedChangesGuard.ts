import { useEffect } from 'react';
import type { ConfirmOptions } from '@/components/ui/ConfirmContext';

/**
 * Предупреждает пользователя нативным диалогом браузера при закрытии / перезагрузке вкладки,
 * если на странице есть несохранённые изменения.
 */
export function useUnsavedChangesGuard(isDirty: boolean) {
  useEffect(() => {
    if (!isDirty) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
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
