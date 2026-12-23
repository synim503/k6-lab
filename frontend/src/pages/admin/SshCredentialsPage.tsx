import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Check, Copy, Edit2, Key, Plus, Search, Trash2, Upload } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { fmtDateTime } from '@/lib/utils';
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

export function SshCredentialsPage() {
  const qc = useQueryClient();
  const confirm = useConfirm();

  const [authFilter, setAuthFilter] = useState<SshAuthFilter>('ALL');
  const [search, setSearch] = useState('');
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

  const { data, isLoading } = useQuery<{ credentials: SshCredDto[]; knownHosts: KnownHostDto[] }>({
    queryKey: ['ssh-credentials'],
    queryFn: () => apiFetch('/api/v1/ssh-credentials'),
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
      setModalOpen(false);
      invalidateSshDependents();
    },
    onError: (e: Error) => toast.error(e.message),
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
    setModalOpen(true);
  };

  const openEdit = (c: SshCredDto) => {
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
    setModalOpen(true);
  };

  const handleCopyFingerprint = async (h: KnownHostDto) => {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(h.fingerprintSha256);
      } else {
        const ta = document.createElement('textarea');
        ta.value = h.fingerprintSha256;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setCopiedHostId(h.id);
      toast.success('SHA-256 отпечаток скопирован');
      setTimeout(() => setCopiedHostId((prev) => (prev === h.id ? null : prev)), 1800);
    } catch {
      toast.error('Не удалось скопировать отпечаток');
    }
  };

  const creds = data?.credentials || [];
  const hosts = data?.knownHosts || [];

  const filteredCreds = useMemo(() => {
    const q = search.trim().toLowerCase();
    return creds.filter((c) => {
      if (authFilter !== 'ALL' && c.authType !== authFilter) return false;
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.username.toLowerCase().includes(q) ||
        String(c.jumpHost || '').toLowerCase().includes(q)
      );
    });
  }, [creds, authFilter, search]);

  const filteredHosts = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return hosts;
    return hosts.filter(
      (h) =>
        h.host.toLowerCase().includes(q) ||
        h.keyType.toLowerCase().includes(q) ||
        h.fingerprintSha256.toLowerCase().includes(q) ||
        String(h.confirmedBy || '').toLowerCase().includes(q)
    );
  }, [hosts, search]);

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
              { value: 'ALL', label: 'Все типы', count: creds.length },
              {
                value: 'KEY',
                label: 'SSH-ключ',
                count: creds.filter((c) => c.authType === 'KEY').length,
              },
              {
                value: 'PASSWORD',
                label: 'Пароль',
                count: creds.filter((c) => c.authType === 'PASSWORD').length,
              },
            ]}
          />
          <div className="relative w-full sm:w-80">
            <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Поиск по учётке, пользователю, хосту или SHA-256…"
              className="h-8 pl-8 text-xs"
            />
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
            title="SSH-учётки не найдены"
            description="Измените фильтр типа аутентификации или поисковый запрос."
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
                  <tr
                    key={c.id}
                    className="hover:bg-slate-50/70 dark:hover:bg-[#161f33]/70 transition-colors"
                  >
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
                        {c.authType === 'KEY' && c.hasPassphrase && (
                          <Badge variant="neutral">passphrase</Badge>
                        )}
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
                        <Button variant="ghost" size="xs" onClick={() => openEdit(c)}>
                          <Edit2 className="h-3.5 w-3.5" />
                          Изменить
                        </Button>
                        <Button
                          variant="ghost"
                          size="xs"
                          loading={deleteMut.isPending && deleteMut.variables === c.id}
                          onClick={async () => {
                            const ok = await confirm({
                              title: 'Удалить SSH-учётку',
                              message: `Удалить учётную запись «${c.name}»?`,
                              confirmText: 'Удалить',
                              variant: 'danger',
                            });
                            if (ok) deleteMut.mutate(c.id);
                          }}
                        >
                          <Trash2 className="h-3.5 w-3.5 text-rose-500" />
                        </Button>
                      </div>
                    </td>
                  </tr>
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
          <div className="px-4 py-7 text-center text-xs text-slate-400 dark:text-slate-500">
            Доверенные хосты по запросу не найдены
          </div>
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
                  <tr
                    key={h.id}
                    className="hover:bg-slate-50/70 dark:hover:bg-[#161f33]/70 transition-colors"
                  >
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
                          onClick={() => void handleCopyFingerprint(h)}
                          className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 shrink-0 cursor-pointer"
                          title="Копировать SHA-256"
                        >
                          {copiedHostId === h.id ? (
                            <Check className="h-3.5 w-3.5 text-emerald-500" />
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
                      <Button
                        variant="outline"
                        size="xs"
                        loading={forgetHostMut.isPending && forgetHostMut.variables === h.id}
                        onClick={() => forgetHostMut.mutate(h.id)}
                      >
                        Забыть ключ
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Модальное окно создания/редактирования */}
      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editId ? 'Редактирование SSH-учётки' : 'Новая SSH-учётка'}
        maxWidth="max-w-xl"
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => setModalOpen(false)}>
              Отмена
            </Button>
            <Button
              size="sm"
              disabled={!name.trim() || !username.trim() || (!editId && !secret)}
              loading={saveMut.isPending}
              onClick={() => saveMut.mutate()}
            >
              Сохранить
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Название *</label>
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="prod-gen-ssh" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Имя пользователя SSH *
              </label>
              <Input
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="ubuntu"
                className="font-mono text-xs"
              />
            </div>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
              Тип аутентификации
            </label>
            <Select value={authType} onChange={(e) => setAuthType(e.target.value as 'PASSWORD' | 'KEY')}>
              <option value="PASSWORD">Пароль</option>
              <option value="KEY">Приватный SSH-ключ</option>
            </Select>
          </div>
          {authType === 'PASSWORD' ? (
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Пароль SSH {editId ? '(пусто — не менять)' : '*'}
              </label>
              <Input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} />
            </div>
          ) : (
            <>
              <div>
                <div className="flex items-center justify-between gap-2 mb-1">
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Приватный ключ PEM / OpenSSH {editId ? '(пусто — не менять)' : '*'}
                  </label>
                  <label className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer">
                    <Upload className="h-3 w-3" />
                    Из файла…
                    <input
                      type="file"
                      accept=".pem,.key,.txt"
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (!f) return;
                        const reader = new FileReader();
                        reader.onload = () => {
                          setSecret(String(reader.result ?? ''));
                          toast.success(`Ключ «${f.name}» загружен`);
                        };
                        reader.readAsText(f);
                        e.target.value = '';
                      }}
                    />
                  </label>
                </div>
                <Textarea
                  rows={4}
                  className="font-mono text-xs"
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                  placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Passphrase ключа
                </label>
                <Input type="password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} />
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
            <Input type="password" value={sudoPassword} onChange={(e) => setSudoPassword(e.target.value)} />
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
                  onChange={(e) => setJumpHost(e.target.value)}
                  placeholder="bastion.example.com"
                  className="text-xs font-mono"
                />
              </div>
              <div>
                <Input
                  type="number"
                  value={jumpPort}
                  onChange={(e) => setJumpPort(e.target.value)}
                  placeholder="22"
                  className="text-xs tabular-nums"
                />
              </div>
            </div>
            {jumpHost.trim() && (
              <div className="mt-2">
                <Select value={jumpCredId} onChange={(e) => setJumpCredId(e.target.value)} className="text-xs">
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
        </div>
      </Modal>
    </div>
  );
}
