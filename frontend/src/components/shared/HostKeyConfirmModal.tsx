import { useState } from 'react';
import { Check, Copy, ShieldAlert } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/lib/api';
import { useAuth } from '@/context/AuthContext';
import { Badge, Button, Modal, StatusDot } from '@/components/ui/primitives';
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
  const [copied, setCopied] = useState(false);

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

  const handleCopyFingerprint = async () => {
    if (!prompt?.fingerprint) return;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(prompt.fingerprint);
      } else {
        const ta = document.createElement('textarea');
        ta.value = prompt.fingerprint;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setCopied(true);
      toast.success('Отпечаток SHA-256 скопирован');
      setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error('Не удалось скопировать отпечаток');
    }
  };

  return (
    <Modal
      open={!!prompt}
      onClose={onClose}
      title={
        <span className="flex items-center gap-2">
          <StatusDot tone={prompt?.mismatch ? 'danger' : 'warning'} />
          <span>
            {prompt?.mismatch
              ? 'Изменился SSH-ключ хоста'
              : prompt?.repoId != null
                ? 'Проверка SSH-ключа Git-сервера'
                : 'Проверка SSH-ключа хоста'}
          </span>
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
        <div className="space-y-3 text-xs text-slate-700 dark:text-slate-300">
          {prompt.mismatch ? (
            <div className="flex items-start gap-2.5 rounded-lg bg-rose-50/80 px-3 py-2.5 text-rose-800 ring-1 ring-inset ring-rose-200/80 dark:bg-rose-500/10 dark:text-rose-200 dark:ring-rose-400/25">
              <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
              <div className="leading-relaxed">
                Удалённый узел предъявил ключ, отличный от записи в <code className="font-mono">known_hosts</code>.
                Подтверждайте замену только после проверки переустановки или ротации ключей сервера.
              </div>
            </div>
          ) : (
            <p className="text-slate-600 dark:text-slate-400 leading-relaxed">
              {prompt.repoId != null
                ? 'Первое SSH-подключение к Git-серверу. Сверьте SHA-256 отпечаток публичного ключа перед добавлением в known_hosts.'
                : 'Первое SSH-подключение к узлу. Сверьте SHA-256 отпечаток публичного ключа перед добавлением в known_hosts.'}
            </p>
          )}

          <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-200/90 bg-slate-50 px-3 py-2 dark:border-[#243047] dark:bg-[#0b0f18]">
            <div className="min-w-0">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Целевой узел
              </div>
              <div className="mt-0.5 font-mono text-xs font-semibold text-slate-900 dark:text-slate-100 truncate tabular-nums">
                {prompt.host}:{prompt.port}
              </div>
            </div>
            {prompt.keyType && (
              <Badge variant="neutral" className="font-mono shrink-0">
                {prompt.keyType}
              </Badge>
            )}
          </div>

          {prompt.mismatch && prompt.expectedFingerprint && (
            <div className="space-y-1">
              <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                Прежний отпечаток в known_hosts
              </div>
              <div className="rounded-lg border border-slate-200/90 bg-slate-50 px-3 py-2 font-mono text-[11px] text-slate-500 dark:border-[#243047] dark:bg-[#0b0f18] dark:text-slate-400 break-all">
                {prompt.expectedFingerprint}
              </div>
            </div>
          )}

          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
                {prompt.mismatch ? 'Новый SHA-256 отпечаток сервера' : 'SHA-256 отпечаток ключа'}
              </span>
              <button
                type="button"
                onClick={() => void handleCopyFingerprint()}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-600 hover:text-indigo-700 dark:text-indigo-400 dark:hover:text-indigo-300 cursor-pointer"
              >
                {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                <span>{copied ? 'Скопировано' : 'Копировать'}</span>
              </button>
            </div>
            <div className="rounded-lg border border-slate-200/90 bg-slate-50 px-3 py-2.5 font-mono text-xs font-semibold text-slate-900 dark:border-[#243047] dark:bg-[#0b0f18] dark:text-slate-100 break-all select-all">
              {prompt.fingerprint}
            </div>
          </div>

          {!isAdmin && (
            <div className="rounded-lg bg-amber-50/80 px-3 py-2 text-amber-900 ring-1 ring-inset ring-amber-200/80 dark:bg-amber-500/10 dark:text-amber-200 dark:ring-amber-400/25">
              Подтвердить и сохранить SSH-ключ хоста может пользователь с ролью <strong>ADMIN</strong>.
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
