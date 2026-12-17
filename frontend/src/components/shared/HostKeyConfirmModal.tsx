import React, { useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/lib/api';
import { useAuth } from '@/context/AuthContext';
import { Button, Modal } from '@/components/ui/primitives';
import type { HostKeyPromptState } from '@/types/domain';

export interface HostKeyConfirmModalProps {
  prompt: HostKeyPromptState | null;
  onClose: () => void;
  onUpdatePrompt?: (nextPrompt: HostKeyPromptState) => void;
  onConfirmed: (res: any) => void;
}

export function HostKeyConfirmModal({
  prompt,
  onClose,
  onUpdatePrompt,
  onConfirmed,
}: HostKeyConfirmModalProps) {
  const { isAdmin } = useAuth();
  const [confirming, setConfirming] = useState(false);

  const handleConfirm = async () => {
    if (!prompt) return;
    setConfirming(true);
    try {
      const res = await apiFetch('/api/v1/git-repos/confirm-host-key', {
        method: 'POST',
        body: { ...prompt, replace: !!prompt.mismatch },
      });
      onClose();
      onConfirmed(res);
    } catch (err: any) {
      if (err?.data?.hostKeyRequired) {
        onUpdatePrompt?.(err.data as HostKeyPromptState);
      } else {
        toast.error(err?.message || 'Не удалось подтвердить SSH-ключ хоста');
      }
    } finally {
      setConfirming(false);
    }
  };

  return (
    <Modal
      open={!!prompt}
      onClose={onClose}
      title={
        <span className="flex items-center gap-2">
          <ShieldAlert className="h-4 w-4 text-amber-500" />
          {prompt?.mismatch
            ? 'Ключ SSH-хоста изменился'
            : prompt?.repoId != null
              ? 'Подтвердите SSH-ключ Git-сервера'
              : 'Подтвердите SSH-ключ хоста'}
        </span>
      }
      footer={
        <>
          <Button variant="outline" size="sm" onClick={onClose} disabled={confirming}>
            Отмена
          </Button>
          {isAdmin && (
            <Button
              size="sm"
              variant={prompt?.mismatch ? 'danger' : 'primary'}
              loading={confirming}
              onClick={handleConfirm}
            >
              {prompt?.mismatch ? 'Заменить ключ и доверять' : 'Доверять ключу'}
            </Button>
          )}
        </>
      }
    >
      {prompt && (
        <div className="space-y-2.5 text-xs text-slate-700 dark:text-slate-300">
          <p className="text-slate-600 dark:text-slate-400">
            {prompt.mismatch
              ? 'Сервер предъявил новый SSH-ключ, отличный от ранее сохранённого в known_hosts.'
              : prompt.repoId != null
                ? 'Первое подключение к Git-серверу по SSH. Проверьте отпечаток ключа и добавьте хост в доверенные:'
                : 'Первое подключение к SSH-хосту. Проверьте отпечаток ключа и добавьте хост в доверенные:'}
          </p>
          <div>
            Хост:{' '}
            <code className="font-semibold text-slate-900 dark:text-slate-100">
              {prompt.host}:{prompt.port}
            </code>{' '}
            {prompt.keyType && `(${prompt.keyType})`}
          </div>
          {prompt.mismatch && prompt.expectedFingerprint && (
            <div className="rounded-lg border border-amber-200 dark:border-amber-500/40 bg-amber-50 dark:bg-amber-950/30 p-2 text-amber-900 dark:text-amber-200">
              Прежний SHA-256: <code className="break-all">{prompt.expectedFingerprint}</code>
            </div>
          )}
          <div>
            SHA-256:{' '}
            <code className="break-all bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 rounded font-semibold">
              {prompt.fingerprint}
            </code>
          </div>
          {!isAdmin && (
            <div className="rounded-lg border border-amber-200 dark:border-amber-500/40 bg-amber-50 dark:bg-amber-950/30 p-2 text-amber-900 dark:text-amber-200">
              Подтвердить SSH-ключ хоста может администратор в разделе «Git-репозитории».
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
