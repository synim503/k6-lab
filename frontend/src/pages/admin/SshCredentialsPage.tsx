import { memo, useCallback, useDeferredValue, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AlertCircle, Check, Copy, Edit2, Eye, EyeOff, Key, Plus, Search, Trash2, Upload, X } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { copyToClipboard, fmtDateTime } from '@/lib/utils';
import { useConfirm } from '@/components/ui/ConfirmContext';
import {
  Badge,
  Button,
  Card,
  CardHeader,
  EmptyState,
  Input,
  Modal,
  PageHeader,
  SegmentedControl,
  Select,
  Spinner,
  Switch,
  Textarea,
} from '@/components/ui/primitives';

interface SshCredDto {
  id: number;
  name: string;
  username: string;
  authType: 'PASSWORD' | 'KEY';
  hasSecret: boolean;
  hasPassphrase: boolean;
  hasSudoPassword: boolean;
  jumpHost?: string | null;
  jumpPort?: number | null;
  jumpCredentialId?: number | null;
  updatedAt?: string | null;
}

interface KnownHostDto {
  id: number;
  host: string;
  port: number;
  keyType: string;
  fingerprintSha256: string;
  confirmedBy?: string | null;
  confirmedAt?: string | null;
}

type SshAuthFilter = 'ALL' | 'KEY' | 'PASSWORD';

const MAX_SSH_KEY_FILE_BYTES = 256 * 1024; // 256 КБ

const SshCredTableRow = memo(function SshCredTableRow({
  c,
  isDeleting,
  onEdit,
  onDelete,
}: {
  c: SshCredDto;
  isDeleting: boolean;
  onEdit: (c: SshCredDto) => void;
  onDelete: (c: SshCredDto) => void;
}) {
  return (
    <tr className="cv-row hover:bg-slate-50/70 dark:hover:bg-[#161f33]/70 transition-colors">
      <td className="px-4 py-2.5 font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap">
        {c.name}
      </td>
      <td className="px-3 py-2.5 font-mono text-slate-700 dark:text-slate-300 whitespace-nowrap">
        {c.username}
      </td>
      <td className="px-3 py-2.5 whitespace-nowrap">
        <div className="inline-flex items-center gap-1.5">
          <Badge variant={c.authType === 'KEY' ? 'info' : 'neutral'} dot>
            {c.authType === 'KEY' ? 'SSH-ключ' : 'Пароль'}
          </Badge>
          {c.authType === 'KEY' && c.hasPassphrase && <Badge variant="neutral">passphrase</Badge>}
        </div>
      </td>
      <td className="px-3 py-2.5 whitespace-nowrap">
        <div className="inline-flex flex-wrap items-center gap-1.5">
          {c.hasSudoPassword && <Badge variant="purple">sudo</Badge>}
          {c.jumpHost && (
            <Badge variant="warning" className="font-mono">
              jump {c.jumpHost}:{c.jumpPort || 22}
            </Badge>
          )}
          {!c.hasSudoPassword && !c.jumpHost && (
            <span className="text-slate-400 dark:text-slate-500">—</span>
          )}
        </div>
      </td>
      <td className="px-3 py-2.5 text-slate-500 dark:text-slate-400 tabular-nums whitespace-nowrap">
        {fmtDateTime(c.updatedAt)}
      </td>
      <td className="px-4 py-2.5 text-right whitespace-nowrap">
        <div className="inline-flex items-center gap-1">
          <Button variant="ghost" size="xs" onClick={() => onEdit(c)}>
            <Edit2 className="h-3.5 w-3.5" />
            Изменить
          </Button>
          <Button variant="ghost" size="xs" loading={isDeleting} onClick={() => onDelete(c)}>
            <Trash2 className="h-3.5 w-3.5 text-rose-500" />
          </Button>
        </div>
      </td>
    </tr>
  );
});

const KnownHostTableRow = memo(function KnownHostTableRow({
  h,
  isCopied,
  isForgetting,
  onCopyFingerprint,
  onForget,
}: {
  h: KnownHostDto;
  isCopied: boolean;
  isForgetting: boolean;
  onCopyFingerprint: (h: KnownHostDto) => void;
  onForget: (id: number) => void;
}) {
  return (
    <tr className="cv-row hover:bg-slate-50/70 dark:hover:bg-[#161f33]/70 transition-colors">
      <td className="px-4 py-2.5 font-mono font-medium text-slate-900 dark:text-slate-100 tabular-nums whitespace-nowrap">
        {h.host}:{h.port}
      </td>
      <td className="px-3 py-2.5 whitespace-nowrap">
        <Badge variant="neutral" className="font-mono">
          {h.keyType}
        </Badge>
      </td>
      <td className="px-3 py-2.5">
        <div className="inline-flex items-center gap-1.5">
          <code className="font-mono text-slate-600 dark:text-slate-300 break-all">
            {h.fingerprintSha256}
          </code>
          <button
            type="button"
            onClick={() => onCopyFingerprint(h)}
            className="inline-flex items-center gap-1 text-[11px] font-sans text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 shrink-0 cursor-pointer"
            title="Копировать SHA-256"
          >
            {isCopied ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-500" />
                <span className="text-emerald-600 dark:text-emerald-400 font-medium">Скопировано</span>
              </>
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
          </button>
        </div>
      </td>
      <td className="px-3 py-2.5 text-slate-500 dark:text-slate-400 tabular-nums whitespace-nowrap">
        {h.confirmedBy || '—'} · {fmtDateTime(h.confirmedAt)}
      </td>
      <td className="px-4 py-2.5 text-right whitespace-nowrap">
        <Button variant="outline" size="xs" loading={isForgetting} onClick={() => onForget(h.id)}>
          Забыть ключ
        </Button>
      </td>
    </tr>
  );
});

export function SshCredentialsPage() {
  const qc = useQueryClient();
  const confirm = useConfirm();

  const [authFilter, setAuthFilter] = useState<SshAuthFilter>('ALL');
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const [copiedHostId, setCopiedHostId] = useState<number | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [editId, setEditId] = useState<number | null>(null);
  const [name, setName] = useState('');
  const [username, setUsername] = useState('root');
  const [authType, setAuthType] = useState<'PASSWORD' | 'KEY'>('PASSWORD');
  const [secret, setSecret] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [sudoPassword, setSudoPassword] = useState('');
  const [jumpHost, setJumpHost] = useState('');
  const [jumpPort, setJumpPort] = useState('22');
  const [jumpCredId, setJumpCredId] = useState('');
  const [clearPassphrase, setClearPassphrase] = useState(false);
  const [clearSudo, setClearSudo] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [showPassphrase, setShowPassphrase] = useState(false);
  const [showSudo, setShowSudo] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const { data, isLoading } = useQuery<{ credentials: SshCredDto[]; knownHosts: KnownHostDto[] }>({
    queryKey: ['ssh-credentials'],
    queryFn: ({ signal }) => apiFetch('/api/v1/ssh-credentials', { signal }),
  });

  const invalidateSshDependents = () => {
    qc.invalidateQueries({ queryKey: ['ssh-credentials'] });
    qc.invalidateQueries({ queryKey: ['generators'] });
    qc.invalidateQueries({ queryKey: ['generator'] });
    qc.invalidateQueries({ queryKey: ['git-repos'] });
    qc.invalidateQueries({ queryKey: ['schedule'] });
  };

  const saveMut = useMutation({
    mutationFn: () =>
      apiFetch('/api/v1/ssh-credentials', {
        method: 'POST',
        body: {
          id: editId,
          name: name.trim(),
          username: username.trim(),
          authType,
          secret: secret || null,
          passphrase: passphrase || null,
          sudoPassword: sudoPassword || null,
          jumpHost: jumpHost.trim() || null,
          jumpPort: jumpHost.trim() ? Number(jumpPort) || 22 : null,
          jumpCredentialId: jumpCredId ? Number(jumpCredId) : null,
          clearPassphrase,
          clearSudoPassword: clearSudo,
        },
      }),
    onSuccess: () => {
      toast.success('SSH-учётка сохранена');
      setModalError(null);
      setModalOpen(false);
      invalidateSshDependents();
    },
    onError: (e: Error) => {
      setModalError(e.message || 'Не удалось сохранить SSH-учётку');
      toast.error(e.message);
    },
  });

  const deleteMut = useMutation({
    mutationFn: (id: number) => apiFetch(`/api/v1/ssh-credentials/${id}/delete`, { method: 'POST' }),
    onSuccess: () => {
      toast.success('SSH-учётка удалена');
      invalidateSshDependents();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const forgetHostMut = useMutation({
    mutationFn: (id: number) => apiFetch(`/api/v1/ssh-credentials/known-hosts/${id}/delete`, { method: 'POST' }),
    onSuccess: () => {
      toast.success('Отпечаток хоста удалён из доверенных');
      invalidateSshDependents();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const resetModalFlags = () => {
    setShowPassword(false);
    setShowPassphrase(false);
    setShowSudo(false);
    setModalError(null);
  };

  const openNew = () => {
    setEditId(null);
    setName('');
    setUsername('root');
    setAuthType('PASSWORD');
    setSecret('');
    setPassphrase('');
    setSudoPassword('');
    setJumpHost('');
    setJumpPort('22');
    setJumpCredId('');
    setClearPassphrase(false);
    setClearSudo(false);
    resetModalFlags();
    setModalOpen(true);
  };

  const openEdit = useCallback((c: SshCredDto) => {
    setEditId(c.id);
    setName(c.name);
    setUsername(c.username);
    setAuthType(c.authType);
    setSecret('');
    setPassphrase('');
    setSudoPassword('');
    setJumpHost(c.jumpHost || '');
    setJumpPort(String(c.jumpPort || 22));
    setJumpCredId(c.jumpCredentialId ? String(c.jumpCredentialId) : '');
    setClearPassphrase(false);
    setClearSudo(false);
    resetModalFlags();
    setModalOpen(true);
  }, []);

  const handleDeleteCred = useCallback(
    async (c: SshCredDto) => {
      const ok = await confirm({
        title: 'Удалить SSH-учётку',
        message: `Удалить учётную запись «${c.name}»?`,
        confirmText: 'Удалить',
        variant: 'danger',
      });
      if (ok) deleteMut.mutate(c.id);
    },
    [confirm, deleteMut]
  );

  const handleCopyFingerprint = useCallback((h: KnownHostDto) => {
    void copyToClipboard(h.fingerprintSha256).then((ok) => {
      if (!ok) {
        toast.error('Не удалось скопировать отпечаток');
        return;
      }
      setCopiedHostId(h.id);
      toast.success('SHA-256 отпечаток скопирован');
      setTimeout(() => setCopiedHostId((prev) => (prev === h.id ? null : prev)), 1800);
    });
  }, []);

  const handleForgetHost = useCallback(
    (id: number) => {
      forgetHostMut.mutate(id);
    },
    [forgetHostMut]
  );

  const creds = data?.credentials || [];
  const hosts = data?.knownHosts || [];

  const authCounts = useMemo(() => {
    let key = 0;
    let password = 0;
    for (const c of creds) {
      if (c.authType === 'KEY') key++;
      else password++;
    }
    return { total: creds.length, key, password };
  }, [creds]);

  const filteredCreds = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    return creds.filter((c) => {
      if (authFilter !== 'ALL' && c.authType !== authFilter) return false;
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.username.toLowerCase().includes(q) ||
        String(c.jumpHost || '').toLowerCase().includes(q)
      );
    });
  }, [creds, authFilter, deferredSearch]);

  const filteredHosts = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    if (!q) return hosts;
    return hosts.filter(
      (h) =>
        h.host.toLowerCase().includes(q) ||
        h.keyType.toLowerCase().includes(q) ||
        h.fingerprintSha256.toLowerCase().includes(q) ||
        String(h.confirmedBy || '').toLowerCase().includes(q)
    );
  }, [hosts, deferredSearch]);

  if (isLoading && !data) return <Spinner label="Загрузка SSH-учёток…" />;

  return (
    <div className="space-y-4">
      <PageHeader
        title="SSH-учётки и доверенные хосты"
        badge={
          <div className="flex items-center gap-1.5">
            <Badge variant="neutral">{creds.length} учёток</Badge>
            <Badge variant="neutral">{hosts.length} known_hosts</Badge>
          </div>
        }
        actions={
          <Button size="sm" onClick={openNew}>
            <Plus className="h-4 w-4" />
            Добавить SSH-учётку
          </Button>
        }
      />

      {(creds.length > 0 || hosts.length > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <SegmentedControl<SshAuthFilter>
            size="xs"
            value={authFilter}
            onChange={setAuthFilter}
            options={[
              { value: 'ALL', label: 'Все типы', count: authCounts.total },
              { value: 'KEY', label: 'SSH-ключ', count: authCounts.key },
              { value: 'PASSWORD', label: 'Пароль', count: authCounts.password },
            ]}
          />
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
              placeholder="Поиск по учётке, пользователю, хосту или SHA-256…"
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

      {/* Учётные записи SSH */}
      <Card className="overflow-hidden">
        {creds.length === 0 ? (
          <EmptyState
            icon={<Key className="h-5 w-5" />}
            title="SSH-учёток пока нет"
            description="Добавьте учётные данные с приватным ключом или паролем для раскатки агентов k6, Bastion-хостов и Git по SSH."
            action={
              <Button size="sm" onClick={openNew}>
                <Plus className="h-4 w-4" />
                Добавить учётку
              </Button>
            }
          />
        ) : filteredCreds.length === 0 ? (
          <EmptyState
            icon={<Search className="h-5 w-5" />}
            title="Ничего не найдено по фильтру"
            description="Измените фильтр типа аутентификации или поисковый запрос."
            action={
              <Button
                variant="outline"
                size="xs"
                onClick={() => {
                  setSearch('');
                  setAuthFilter('ALL');
                }}
              >
                Сбросить фильтры
              </Button>
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="border-b border-slate-200/90 bg-slate-50/80 text-[11px] uppercase tracking-wider text-slate-500 dark:border-[#232e44] dark:bg-[#151d2e] dark:text-slate-400">
                <tr>
                  <th className="px-4 py-2.5 text-left font-semibold">Название</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Пользователь</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Аутентификация</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Маршрут / Sudo</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Обновлена</th>
                  <th className="px-4 py-2.5 text-right font-semibold">Действия</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                {filteredCreds.map((c) => (
                  <SshCredTableRow
                    key={c.id}
                    c={c}
                    isDeleting={deleteMut.isPending && deleteMut.variables === c.id}
                    onEdit={openEdit}
                    onDelete={handleDeleteCred}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Доверенные отпечатки хостов */}
      <Card className="overflow-hidden">
        <CardHeader>
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Доверенные отпечатки хостов (known_hosts)
            </span>
            <Badge variant="neutral">{filteredHosts.length}</Badge>
          </div>
        </CardHeader>
        {hosts.length === 0 ? (
          <div className="px-4 py-7 text-center text-xs text-slate-400 dark:text-slate-500">
            Отпечатки добавляются при подтверждении ключа хоста во время первого SSH-подключения
          </div>
        ) : filteredHosts.length === 0 ? (
          <EmptyState
            icon={<Search className="h-5 w-5" />}
            title="Ничего не найдено по фильтру"
            description="Доверенные хосты по текущему поисковому запросу не найдены."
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
                  <th className="px-4 py-2.5 text-left font-semibold">Узел</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Алгоритм</th>
                  <th className="px-3 py-2.5 text-left font-semibold">SHA-256 отпечаток</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Подтвердил</th>
                  <th className="px-4 py-2.5 text-right font-semibold">Действие</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                {filteredHosts.map((h) => (
                  <KnownHostTableRow
                    key={h.id}
                    h={h}
                    isCopied={copiedHostId === h.id}
                    isForgetting={forgetHostMut.isPending && forgetHostMut.variables === h.id}
                    onCopyFingerprint={handleCopyFingerprint}
                    onForget={handleForgetHost}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Модальное окно создания/редактирования */}
      {modalOpen && (
        <Modal
          open={true}
          onClose={() => setModalOpen(false)}
          title={editId ? 'Редактирование SSH-учётки' : 'Новая SSH-учётка'}
          maxWidth="max-w-xl"
          footer={
            <>
              <Button variant="outline" size="sm" onClick={() => setModalOpen(false)}>
                Отмена
              </Button>
              <Button
                type="submit"
                form="ssh-cred-form"
                size="sm"
                disabled={!name.trim() || !username.trim() || (!editId && !secret)}
                loading={saveMut.isPending}
              >
                Сохранить
              </Button>
            </>
          }
        >
          <form
            id="ssh-cred-form"
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (!name.trim() || !username.trim() || (!editId && !secret) || saveMut.isPending) return;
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
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Название *</label>
                <Input
                  autoFocus
                  value={name}
                  onChange={(e) => {
                    setModalError(null);
                    setName(e.target.value);
                  }}
                  placeholder="prod-gen-ssh"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Имя пользователя SSH *
                </label>
                <Input
                  value={username}
                  onChange={(e) => {
                    setModalError(null);
                    setUsername(e.target.value);
                  }}
                  placeholder="ubuntu"
                  className="font-mono text-xs"
                />
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Тип аутентификации
              </label>
              <Select
                value={authType}
                onChange={(e) => {
                  setModalError(null);
                  setAuthType(e.target.value as 'PASSWORD' | 'KEY');
                }}
              >
                <option value="PASSWORD">Пароль</option>
                <option value="KEY">Приватный SSH-ключ</option>
              </Select>
            </div>
            {authType === 'PASSWORD' ? (
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Пароль SSH {editId ? '(пусто — не менять)' : '*'}
                </label>
                <div className="relative">
                  <Input
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={secret}
                    onChange={(e) => {
                      setModalError(null);
                      setSecret(e.target.value);
                    }}
                    className="pr-8"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                    title={showPassword ? 'Скрыть пароль' : 'Показать пароль'}
                    aria-label={showPassword ? 'Скрыть пароль' : 'Показать пароль'}
                  >
                    {showPassword ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Приватный ключ PEM / OpenSSH {editId ? '(пусто — не менять)' : '*'}
                    </label>
                    <label className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer">
                      <Upload className="h-3 w-3" />
                      Из файла (.key / .pem / .txt)…
                      <input
                        type="file"
                        accept=".pem,.key,.txt,.ppk,text/plain"
                        className="hidden"
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          e.target.value = '';
                          if (!f) return;
                          if (f.size > MAX_SSH_KEY_FILE_BYTES) {
                            const msg = `Файл ключа «${f.name}» слишком большой (${(f.size / 1024).toFixed(0)} КБ). Максимальный размер — 256 КБ.`;
                            setModalError(msg);
                            toast.error(msg);
                            return;
                          }
                          const reader = new FileReader();
                          reader.onload = () => {
                            setModalError(null);
                            setSecret(String(reader.result ?? ''));
                            toast.success(`Ключ «${f.name}» загружен`);
                          };
                          reader.onerror = () => {
                            toast.error('Не удалось прочитать файл ключа');
                          };
                          reader.readAsText(f, 'utf-8');
                        }}
                      />
                    </label>
                  </div>
                  <Textarea
                    rows={4}
                    spellCheck={false}
                    className="font-mono text-xs"
                    value={secret}
                    onChange={(e) => {
                      setModalError(null);
                      setSecret(e.target.value);
                    }}
                    onKeyDown={(e) => {
                      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                        e.preventDefault();
                        if (name.trim() && username.trim() && (editId || secret) && !saveMut.isPending) {
                          saveMut.mutate();
                        }
                      }
                    }}
                    placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Passphrase ключа
                  </label>
                  <div className="relative">
                    <Input
                      type={showPassphrase ? 'text' : 'password'}
                      autoComplete="new-password"
                      value={passphrase}
                      onChange={(e) => {
                        setModalError(null);
                        setPassphrase(e.target.value);
                      }}
                      className="pr-8"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassphrase((v) => !v)}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                      title={showPassphrase ? 'Скрыть passphrase' : 'Показать passphrase'}
                      aria-label={showPassphrase ? 'Скрыть passphrase' : 'Показать passphrase'}
                    >
                      {showPassphrase ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                    </button>
                  </div>
                  {editId && (
                    <Switch
                      className="mt-1.5"
                      checked={clearPassphrase}
                      onChange={setClearPassphrase}
                      label={<span className="text-xs">Очистить сохранённую passphrase</span>}
                    />
                  )}
                </div>
              </>
            )}
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Пароль sudo (опционально)
              </label>
              <div className="relative">
                <Input
                  type={showSudo ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={sudoPassword}
                  onChange={(e) => {
                    setModalError(null);
                    setSudoPassword(e.target.value);
                  }}
                  className="pr-8"
                />
                <button
                  type="button"
                  onClick={() => setShowSudo((v) => !v)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                  title={showSudo ? 'Скрыть пароль sudo' : 'Показать пароль sudo'}
                  aria-label={showSudo ? 'Скрыть пароль sudo' : 'Показать пароль sudo'}
                >
                  {showSudo ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
              {editId && (
                <Switch
                  className="mt-1.5"
                  checked={clearSudo}
                  onChange={setClearSudo}
                  label={<span className="text-xs">Очистить сохранённый пароль sudo</span>}
                />
              )}
            </div>
            <div className="border-t border-slate-100 dark:border-[#1e283c] pt-3">
              <div className="text-xs font-semibold text-slate-700 dark:text-slate-300 mb-2">
                Jump / Bastion хост (опционально)
              </div>
              <div className="grid grid-cols-3 gap-2">
                <div className="col-span-2">
                  <Input
                    value={jumpHost}
                    onChange={(e) => {
                      setModalError(null);
                      setJumpHost(e.target.value);
                    }}
                    placeholder="bastion.example.com"
                    className="text-xs font-mono"
                  />
                </div>
                <div>
                  <Input
                    type="number"
                    value={jumpPort}
                    onChange={(e) => {
                      setModalError(null);
                      setJumpPort(e.target.value);
                    }}
                    placeholder="22"
                    className="text-xs tabular-nums"
                  />
                </div>
              </div>
              {jumpHost.trim() && (
                <div className="mt-2">
                  <Select
                    value={jumpCredId}
                    onChange={(e) => {
                      setModalError(null);
                      setJumpCredId(e.target.value);
                    }}
                    className="text-xs"
                  >
                    <option value="">— Использовать эту же учётку —</option>
                    {creds
                      .filter((x) => x.id !== editId)
                      .map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.name} ({x.username})
                        </option>
                      ))}
                  </Select>
                </div>
              )}
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
