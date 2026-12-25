import { memo, useCallback, useDeferredValue, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AlertCircle, Check, Copy, Edit2, Eye, EyeOff, KeyRound, Plus, Search, Trash2, Upload, X } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { copyToClipboard, fmtDateTime } from '@/lib/utils';
import { useAuth } from '@/context/AuthContext';
import { useConfirm } from '@/components/ui/ConfirmContext';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  Modal,
  PageHeader,
  Spinner,
  Textarea,
} from '@/components/ui/primitives';

interface SecretItem {
  id: number;
  name: string;
  description?: string | null;
  updatedAt?: string | null;
}

const MAX_SECRET_FILE_BYTES = 256 * 1024; // 256 КБ

const SecretTableRow = memo(function SecretTableRow({
  s,
  isAdmin,
  isCopied,
  isDeleting,
  onCopyPlaceholder,
  onEdit,
  onDelete,
}: {
  s: SecretItem;
  isAdmin: boolean;
  isCopied: boolean;
  isDeleting: boolean;
  onCopyPlaceholder: (s: SecretItem) => void;
  onEdit: (s: SecretItem) => void;
  onDelete: (s: SecretItem) => void;
}) {
  const token = `{{SECRET:${s.name}}}`;
  return (
    <tr className="cv-row hover:bg-slate-50/70 dark:hover:bg-[#161f33]/70 transition-colors">
      <td className="px-4 py-2.5 font-mono font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap">
        {s.name}
      </td>
      <td className="px-3 py-2.5 whitespace-nowrap">
        <button
          type="button"
          onClick={() => onCopyPlaceholder(s)}
          title="Скопировать токен подстановки"
          className="inline-flex items-center gap-1.5 rounded-md border border-slate-200/90 bg-slate-50 px-2 py-1 font-mono text-[11px] text-slate-700 hover:border-indigo-300 hover:text-indigo-700 dark:border-[#243047] dark:bg-[#0b0f18] dark:text-slate-300 dark:hover:border-indigo-500/50 dark:hover:text-indigo-300 transition-colors cursor-pointer"
        >
          <span>{token}</span>
          {isCopied ? (
            <>
              <Check className="h-3 w-3 text-emerald-500" />
              <span className="font-sans font-medium text-emerald-600 dark:text-emerald-400">
                Скопировано
              </span>
            </>
          ) : (
            <Copy className="h-3 w-3 text-slate-400" />
          )}
        </button>
      </td>
      <td className="px-3 py-2.5 text-slate-600 dark:text-slate-300 max-w-md truncate">
        {s.description || '—'}
      </td>
      <td className="px-3 py-2.5 text-slate-500 dark:text-slate-400 tabular-nums whitespace-nowrap">
        {fmtDateTime(s.updatedAt)}
      </td>
      {isAdmin && (
        <td className="px-4 py-2.5 text-right whitespace-nowrap">
          <div className="inline-flex items-center gap-1">
            <Button variant="ghost" size="xs" onClick={() => onEdit(s)}>
              <Edit2 className="h-3.5 w-3.5" />
              Изменить
            </Button>
            <Button variant="ghost" size="xs" loading={isDeleting} onClick={() => onDelete(s)}>
              <Trash2 className="h-3.5 w-3.5 text-rose-500" />
            </Button>
          </div>
        </td>
      )}
    </tr>
  );
});

export function SecretsPage() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const { isAdmin } = useAuth();

  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const [copiedId, setCopiedId] = useState<number | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<SecretItem | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [value, setValue] = useState('');
  const [showValue, setShowValue] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const { data, isLoading } = useQuery<{ items: SecretItem[] }>({
    queryKey: ['secrets'],
    queryFn: ({ signal }) => apiFetch('/api/v1/secrets', { signal }),
  });

  const invalidateSecretDependents = () => {
    qc.invalidateQueries({ queryKey: ['secrets'] });
    qc.invalidateQueries({ queryKey: ['script-load'] });
    qc.invalidateQueries({ queryKey: ['script-run-init'] });
    qc.invalidateQueries({ queryKey: ['sandbox-init'] });
  };

  const saveMut = useMutation({
    mutationFn: () =>
      apiFetch('/api/v1/secrets', {
        method: 'POST',
        body: {
          id: editing ? editing.id : null,
          name: name.trim(),
          description: description.trim(),
          value,
        },
      }),
    onSuccess: () => {
      toast.success('Секрет сохранён');
      setModalError(null);
      setModalOpen(false);
      invalidateSecretDependents();
    },
    onError: (e: Error) => {
      setModalError(e.message || 'Не удалось сохранить секрет');
      toast.error(e.message);
    },
  });

  const deleteMut = useMutation({
    mutationFn: (id: number) => apiFetch(`/api/v1/secrets/${id}/delete`, { method: 'POST' }),
    onSuccess: () => {
      toast.success('Секрет удалён');
      invalidateSecretDependents();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const openCreate = () => {
    setEditing(null);
    setName('');
    setDescription('');
    setValue('');
    setShowValue(false);
    setModalError(null);
    setModalOpen(true);
  };

  const openEdit = useCallback((s: SecretItem) => {
    setEditing(s);
    setName(s.name);
    setDescription(s.description || '');
    setValue('');
    setShowValue(false);
    setModalError(null);
    setModalOpen(true);
  }, []);

  const handleDeleteSecret = useCallback(
    async (s: SecretItem) => {
      const ok = await confirm({
        title: 'Удалить секрет',
        message: `Удалить секрет «${s.name}»? Зашифрованное значение восстановить нельзя.`,
        confirmText: 'Удалить',
        variant: 'danger',
      });
      if (ok) deleteMut.mutate(s.id);
    },
    [confirm, deleteMut]
  );

  const handleCopyPlaceholder = useCallback((s: SecretItem) => {
    const token = `{{SECRET:${s.name}}}`;
    void copyToClipboard(token).then((ok) => {
      if (!ok) {
        toast.error('Не удалось скопировать токен');
        return;
      }
      setCopiedId(s.id);
      toast.success(`Скопировано: ${token}`);
      setTimeout(() => setCopiedId((prev) => (prev === s.id ? null : prev)), 1800);
    });
  }, []);

  const items = data?.items || [];

  const filteredItems = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        String(s.description || '').toLowerCase().includes(q)
    );
  }, [items, deferredSearch]);

  if (isLoading && !data) return <Spinner label="Загрузка секретов…" />;

  return (
    <div className="space-y-4">
      <PageHeader
        title="Хранилище секретов"
        badge={
          <div className="flex items-center gap-1.5">
            <Badge variant="neutral">{items.length}</Badge>
            <Badge variant="info">AES-GCM</Badge>
          </div>
        }
        actions={
          isAdmin ? (
            <Button size="sm" onClick={openCreate}>
              <Plus className="h-4 w-4" />
              Добавить секрет
            </Button>
          ) : undefined
        }
      />

      {items.length > 0 && (
        <div className="flex items-center justify-between gap-2.5">
          <div className="relative w-full sm:w-80">
            <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && search) {
                  e.preventDefault();
                  e.stopPropagation();
                  setSearch('');
                }
              }}
              placeholder="Поиск по имени или описанию…"
              className="h-8 pl-8 pr-7 text-xs"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-[#1e283d] dark:hover:text-slate-200 cursor-pointer"
                title="Очистить поиск (Esc)"
                aria-label="Очистить поиск"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      )}

      <Card className="overflow-hidden">
        {items.length === 0 ? (
          <EmptyState
            icon={<KeyRound className="h-5 w-5" />}
            title="Секретов пока нет"
            description="Добавьте токены, пароли или mTLS PEM-ключи для безопасной подстановки в переменные окружения k6."
            action={
              isAdmin ? (
                <Button size="sm" onClick={openCreate}>
                  <Plus className="h-4 w-4" />
                  Создать секрет
                </Button>
              ) : undefined
            }
          />
        ) : filteredItems.length === 0 ? (
          <EmptyState
            icon={<Search className="h-5 w-5" />}
            title="Ничего не найдено по фильтру"
            description="Попробуйте изменить поисковый запрос."
            action={
              <Button variant="outline" size="xs" onClick={() => setSearch('')}>
                Сбросить фильтры
              </Button>
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="border-b border-slate-200/90 bg-slate-50/80 text-[11px] uppercase tracking-wider text-slate-500 dark:border-[#232e44] dark:bg-[#151d2e] dark:text-slate-400">
                <tr>
                  <th className="px-4 py-2.5 text-left font-semibold">Имя</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Подстановка</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Описание</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Обновлён</th>
                  {isAdmin && <th className="px-4 py-2.5 text-right font-semibold">Действия</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                {filteredItems.map((s) => (
                  <SecretTableRow
                    key={s.id}
                    s={s}
                    isAdmin={isAdmin}
                    isCopied={copiedId === s.id}
                    isDeleting={deleteMut.isPending && deleteMut.variables === s.id}
                    onCopyPlaceholder={handleCopyPlaceholder}
                    onEdit={openEdit}
                    onDelete={handleDeleteSecret}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {modalOpen && (
        <Modal
          open={true}
          onClose={() => setModalOpen(false)}
          title={editing ? `Редактировать секрет · ${editing.name}` : 'Новый секрет'}
          footer={
            <>
              <Button variant="outline" size="sm" onClick={() => setModalOpen(false)}>
                Отмена
              </Button>
              <Button
                type="submit"
                form="secret-modal-form"
                size="sm"
                disabled={!name.trim() || (!editing && !value)}
                loading={saveMut.isPending}
              >
                Сохранить
              </Button>
            </>
          }
        >
          <form
            id="secret-modal-form"
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (!name.trim() || (!editing && !value) || saveMut.isPending) return;
              saveMut.mutate();
            }}
          >
            <button type="submit" className="sr-only" tabIndex={-1} aria-hidden="true" />
            {modalError && (
              <div className="flex items-start gap-2 rounded-lg bg-rose-50/80 px-3 py-2 text-xs text-rose-800 ring-1 ring-inset ring-rose-200/80 dark:bg-rose-500/10 dark:text-rose-200 dark:ring-rose-400/25">
                <AlertCircle className="h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400 mt-0.5" />
                <span>{modalError}</span>
              </div>
            )}
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Имя секрета *
              </label>
              <Input
                autoFocus
                value={name}
                onChange={(e) => {
                  setModalError(null);
                  setName(e.target.value);
                }}
                placeholder="API_BEARER_TOKEN"
                className="font-mono text-xs"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Описание</label>
              <Input
                value={description}
                onChange={(e) => {
                  setModalError(null);
                  setDescription(e.target.value);
                }}
                placeholder="Токен авторизации тестового стенда"
              />
            </div>
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  {editing ? 'Новое значение (пусто — не перезаписывать)' : 'Значение секрета *'}
                </label>
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => setShowValue((v) => !v)}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200 cursor-pointer"
                  >
                    {showValue ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
                    {showValue ? 'Маскировать' : 'Многострочный / Показать'}
                  </button>
                  <label className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer">
                    <Upload className="h-3 w-3" />
                    Из файла (.pem / .crt / .key / .txt)
                    <input
                      type="file"
                      accept=".pem,.crt,.cer,.key,.txt,text/plain"
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        e.target.value = '';
                        if (!f) return;
                        if (f.size > MAX_SECRET_FILE_BYTES) {
                          const msg = `Файл «${f.name}» слишком большой (${(f.size / 1024).toFixed(0)} КБ). Максимальный размер текстового секрета/PEM — 256 КБ.`;
                          setModalError(msg);
                          toast.error(msg);
                          return;
                        }
                        const reader = new FileReader();
                        reader.onload = () => {
                          const txt = String(reader.result ?? '');
                          setModalError(null);
                          setValue(txt);
                          if (txt.includes('\n')) setShowValue(true);
                          toast.success(`Содержимое «${f.name}» загружено`);
                        };
                        reader.onerror = () => {
                          toast.error('Не удалось прочитать файл секрета');
                        };
                        reader.readAsText(f, 'utf-8');
                      }}
                    />
                  </label>
                </div>
              </div>
              {!showValue && !value.includes('\n') ? (
                <div className="relative">
                  <Input
                    type="password"
                    autoComplete="new-password"
                    value={value}
                    onChange={(e) => {
                      setModalError(null);
                      setValue(e.target.value);
                    }}
                    onPaste={(e) => {
                      const pasted = e.clipboardData.getData('text');
                      if (pasted.includes('\n')) {
                        e.preventDefault();
                        setModalError(null);
                        setValue(pasted);
                        setShowValue(true);
                      }
                    }}
                    placeholder={
                      editing
                        ? 'Оставьте пустым, чтобы сохранить текущее зашифрованное значение'
                        : 'Введите токен, пароль или вставьте многострочный PEM'
                    }
                    className="font-mono text-xs pr-8"
                  />
                  <button
                    type="button"
                    onClick={() => setShowValue(true)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                    title="Показать значение"
                    aria-label="Показать значение"
                  >
                    <Eye className="h-3.5 w-3.5" />
                  </button>
                </div>
              ) : (
                <Textarea
                  rows={5}
                  spellCheck={false}
                  className="font-mono text-xs"
                  value={value}
                  onChange={(e) => {
                    setModalError(null);
                    setValue(e.target.value);
                  }}
                  onKeyDown={(e) => {
                    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                      e.preventDefault();
                      if (name.trim() && (editing || value) && !saveMut.isPending) {
                        saveMut.mutate();
                      }
                    }
                  }}
                  placeholder={
                    editing
                      ? 'Оставьте пустым, чтобы сохранить текущее зашифрованное значение'
                      : 'Токен, пароль или многострочный PEM-сертификат / ключ'
                  }
                />
              )}
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
