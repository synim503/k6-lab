import { memo, useCallback, useDeferredValue, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AlertCircle, Check, Copy, Eye, EyeOff, KeyRound, Plus, Search, Trash2, Users, X } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { copyToClipboard, fmtDateTime } from '@/lib/utils';
import { useAuth } from '@/context/AuthContext';
import { useConfirm } from '@/components/ui/ConfirmContext';
import type { UserRole } from '@/types/domain';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  Modal,
  PageHeader,
  SegmentedControl,
  Select,
  Spinner,
  Switch,
} from '@/components/ui/primitives';

interface UserDto {
  id: number;
  username: string;
  role: UserRole;
  enabled: boolean;
  createdAt?: string | null;
}

type RoleFilter = 'ALL' | UserRole;

function roleBadgeVariant(role: UserRole) {
  if (role === 'ADMIN') return 'danger' as const;
  if (role === 'USER') return 'info' as const;
  return 'neutral' as const;
}

interface UserTableRowProps {
  u: UserDto;
  isSelf: boolean;
  isRowUpdating: boolean;
  isDeleting: boolean;
  onUpdate: (id: number, role: UserRole, enabled: boolean) => void;
  onOpenPassword: (u: UserDto) => void;
  onDelete: (u: UserDto) => void;
}

const UserTableRow = memo(function UserTableRow({
  u,
  isSelf,
  isRowUpdating,
  isDeleting,
  onUpdate,
  onOpenPassword,
  onDelete,
}: UserTableRowProps) {
  return (
    <tr className="cv-row hover:bg-slate-50/70 dark:hover:bg-[#161f33]/70 transition-colors">
      <td className="px-4 py-2.5 font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap">
        <div className="inline-flex items-center gap-2">
          <span className="font-mono">{u.username}</span>
          {isSelf && <Badge variant="info">Вы</Badge>}
        </div>
      </td>
      <td className="px-3 py-2.5 whitespace-nowrap">
        <div className="inline-flex items-center gap-2">
          <Badge variant={roleBadgeVariant(u.role)}>{u.role}</Badge>
          <Select
            value={u.role}
            disabled={isSelf || isRowUpdating}
            onChange={(e) => onUpdate(u.id, e.target.value as UserRole, u.enabled)}
            className="h-7.5 w-44 text-xs py-1"
          >
            <option value="ADMIN">Администратор</option>
            <option value="USER">Инженер НТ</option>
            <option value="VIEWER">Наблюдатель</option>
          </Select>
        </div>
      </td>
      <td className="px-3 py-2.5 whitespace-nowrap">
        <div className="inline-flex items-center gap-2.5">
          <Switch
            checked={u.enabled}
            disabled={isSelf || isRowUpdating}
            onChange={(next) => onUpdate(u.id, u.role, next)}
          />
          <Badge variant={u.enabled ? 'success' : 'neutral'} dot>
            {u.enabled ? 'Активен' : 'Отключён'}
          </Badge>
        </div>
      </td>
      <td className="px-3 py-2.5 text-slate-500 dark:text-slate-400 tabular-nums whitespace-nowrap">
        {fmtDateTime(u.createdAt)}
      </td>
      <td className="px-4 py-2.5 text-right whitespace-nowrap">
        <div className="inline-flex items-center gap-1">
          <Button variant="ghost" size="xs" onClick={() => onOpenPassword(u)}>
            <KeyRound className="h-3.5 w-3.5" />
            Пароль
          </Button>
          {!isSelf && (
            <Button variant="ghost" size="xs" loading={isDeleting} onClick={() => onDelete(u)}>
              <Trash2 className="h-3.5 w-3.5 text-rose-500" />
            </Button>
          )}
        </div>
      </td>
    </tr>
  );
});

export function UsersPage() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const { username: currentUser } = useAuth();

  const [roleFilter, setRoleFilter] = useState<RoleFilter>('ALL');
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const [updatingIds, setUpdatingIds] = useState<Record<number, boolean>>({});
  const inFlightUpdatesRef = useRef<Record<number, number>>({});

  const [createOpen, setCreateOpen] = useState(false);
  const [newUsername, setNewUsername] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [showNewPwd, setShowNewPwd] = useState(false);
  const [newRole, setNewRole] = useState<UserRole>('USER');
  const [createError, setCreateError] = useState<string | null>(null);

  const [pwdUser, setPwdUser] = useState<UserDto | null>(null);
  const [nextPassword, setNextPassword] = useState('');
  const [showNextPwd, setShowNextPwd] = useState(false);
  const [pwdError, setPwdError] = useState<string | null>(null);
  const [copiedPwd, setCopiedPwd] = useState<'create' | 'reset' | null>(null);

  const { data, isLoading } = useQuery<{ items: UserDto[] }>({
    queryKey: ['users'],
    queryFn: ({ signal }) => apiFetch('/api/v1/users', { signal }),
  });

  const createMut = useMutation({
    mutationFn: () =>
      apiFetch('/api/v1/users', {
        method: 'POST',
        body: { username: newUsername.trim(), password: newPassword, role: newRole },
      }),
    onSuccess: () => {
      toast.success('Пользователь создан');
      setCreateError(null);
      setCreateOpen(false);
      setNewUsername('');
      setNewPassword('');
      setShowNewPwd(false);
      qc.invalidateQueries({ queryKey: ['users'] });
    },
    onError: (e: Error) => {
      setCreateError(e.message || 'Не удалось создать пользователя');
      toast.error(e.message);
    },
  });

  const updateMut = useMutation({
    mutationFn: ({ id, role, enabled }: { id: number; role: UserRole; enabled: boolean }) =>
      apiFetch(`/api/v1/users/${id}`, {
        method: 'POST',
        body: { role, enabled },
      }),
    onMutate: ({ id }) => {
      inFlightUpdatesRef.current[id] = (inFlightUpdatesRef.current[id] || 0) + 1;
      setUpdatingIds((prev) => (prev[id] ? prev : { ...prev, [id]: true }));
    },
    onSuccess: () => {
      toast.success('Параметры пользователя обновлены');
      qc.invalidateQueries({ queryKey: ['users'] });
    },
    onError: (e: Error) => toast.error(e.message),
    onSettled: (_res, _err, { id }) => {
      const nextCount = Math.max(0, (inFlightUpdatesRef.current[id] || 1) - 1);
      if (nextCount === 0) {
        delete inFlightUpdatesRef.current[id];
        setUpdatingIds((prev) => {
          if (!prev[id]) return prev;
          const next = { ...prev };
          delete next[id];
          return next;
        });
      } else {
        inFlightUpdatesRef.current[id] = nextCount;
      }
    },
  });

  const pwdMut = useMutation({
    mutationFn: () =>
      apiFetch(`/api/v1/users/${pwdUser!.id}/password`, {
        method: 'POST',
        body: { password: nextPassword },
      }),
    onSuccess: () => {
      toast.success('Пароль обновлён');
      setPwdError(null);
      setPwdUser(null);
      setNextPassword('');
      setShowNextPwd(false);
    },
    onError: (e: Error) => {
      setPwdError(e.message || 'Не удалось обновить пароль');
      toast.error(e.message);
    },
  });

  const deleteMut = useMutation({
    mutationFn: (id: number) => apiFetch(`/api/v1/users/${id}/delete`, { method: 'POST' }),
    onSuccess: () => {
      toast.success('Пользователь удалён');
      qc.invalidateQueries({ queryKey: ['users'] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const handleUpdateRow = useCallback(
    (id: number, role: UserRole, enabled: boolean) => {
      updateMut.mutate({ id, role, enabled });
    },
    [updateMut]
  );

  const handleOpenPasswordModal = useCallback((u: UserDto) => {
    setPwdError(null);
    setShowNextPwd(false);
    setCopiedPwd(null);
    setPwdUser(u);
    setNextPassword('');
  }, []);

  const handleDeleteRow = useCallback(
    async (u: UserDto) => {
      const ok = await confirm({
        title: 'Удалить пользователя',
        message: `Удалить учётную запись «${u.username}»?`,
        confirmText: 'Удалить',
        variant: 'danger',
      });
      if (ok) deleteMut.mutate(u.id);
    },
    [confirm, deleteMut]
  );

  const handleCopyPassword = async (slot: 'create' | 'reset', pwd: string) => {
    if (!pwd) return;
    const ok = await copyToClipboard(pwd);
    if (ok) {
      setCopiedPwd(slot);
      toast.success('Пароль скопирован');
      setTimeout(() => setCopiedPwd((prev) => (prev === slot ? null : prev)), 1800);
    } else {
      toast.error('Не удалось скопировать пароль');
    }
  };

  const items = data?.items || [];

  const counts = useMemo(() => {
    let enabled = 0;
    let admin = 0;
    let user = 0;
    let viewer = 0;
    for (const u of items) {
      if (u.enabled) enabled++;
      if (u.role === 'ADMIN') admin++;
      else if (u.role === 'USER') user++;
      else if (u.role === 'VIEWER') viewer++;
    }
    return { total: items.length, enabled, admin, user, viewer };
  }, [items]);

  const filteredItems = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    return items.filter((u) => {
      if (roleFilter !== 'ALL' && u.role !== roleFilter) return false;
      if (!q) return true;
      return u.username.toLowerCase().includes(q);
    });
  }, [items, roleFilter, deferredSearch]);

  if (isLoading && !data) return <Spinner label="Загрузка пользователей…" />;

  return (
    <div className="space-y-4">
      <PageHeader
        title="Пользователи и роли"
        badge={
          <div className="flex items-center gap-1.5">
            <Badge variant="neutral">{counts.total}</Badge>
            <Badge variant="success" dot>
              {counts.enabled} активных
            </Badge>
          </div>
        }
        actions={
          <Button
            size="sm"
            onClick={() => {
              setCreateError(null);
              setShowNewPwd(false);
              setCopiedPwd(null);
              setCreateOpen(true);
            }}
          >
            <Plus className="h-4 w-4" />
            Создать пользователя
          </Button>
        }
      />

      {items.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <SegmentedControl<RoleFilter>
            size="xs"
            value={roleFilter}
            onChange={setRoleFilter}
            options={[
              { value: 'ALL', label: 'Все роли', count: counts.total },
              { value: 'ADMIN', label: 'ADMIN', count: counts.admin },
              { value: 'USER', label: 'USER', count: counts.user },
              { value: 'VIEWER', label: 'VIEWER', count: counts.viewer },
            ]}
          />
          <div className="relative w-full sm:w-64">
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
              placeholder="Поиск по логину…"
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
          <EmptyState icon={<Users className="h-5 w-5" />} title="Пользователей нет" />
        ) : filteredItems.length === 0 ? (
          <EmptyState
            icon={<Search className="h-5 w-5" />}
            title="Ничего не найдено по фильтру"
            description="Измените фильтр роли или поисковый запрос."
            action={
              <Button
                variant="outline"
                size="xs"
                onClick={() => {
                  setSearch('');
                  setRoleFilter('ALL');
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
                  <th className="px-4 py-2.5 text-left font-semibold">Пользователь</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Роль</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Статус</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Создан</th>
                  <th className="px-4 py-2.5 text-right font-semibold">Действия</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                {filteredItems.map((u) => (
                  <UserTableRow
                    key={u.id}
                    u={u}
                    isSelf={u.username === currentUser}
                    isRowUpdating={Boolean(updatingIds[u.id])}
                    isDeleting={deleteMut.isPending && deleteMut.variables === u.id}
                    onUpdate={handleUpdateRow}
                    onOpenPassword={handleOpenPasswordModal}
                    onDelete={handleDeleteRow}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Создание пользователя */}
      {createOpen && (
        <Modal
          open={true}
          onClose={() => setCreateOpen(false)}
          title="Новый пользователь"
          footer={
            <>
              <Button variant="outline" size="sm" onClick={() => setCreateOpen(false)}>
                Отмена
              </Button>
              <Button
                type="submit"
                form="user-create-form"
                size="sm"
                disabled={!newUsername.trim() || newPassword.length < 4}
                loading={createMut.isPending}
              >
                Создать
              </Button>
            </>
          }
        >
          <form
            id="user-create-form"
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (!newUsername.trim() || newPassword.length < 4 || createMut.isPending) return;
              createMut.mutate();
            }}
          >
            <button type="submit" className="sr-only" tabIndex={-1} aria-hidden="true" />
            {createError && (
              <div className="flex items-start gap-2 rounded-lg bg-rose-50/80 px-3 py-2 text-xs text-rose-800 ring-1 ring-inset ring-rose-200/80 dark:bg-rose-500/10 dark:text-rose-200 dark:ring-rose-400/25">
                <AlertCircle className="h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400 mt-0.5" />
                <span>{createError}</span>
              </div>
            )}
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Логин *</label>
              <Input
                autoFocus
                value={newUsername}
                onChange={(e) => {
                  setCreateError(null);
                  setNewUsername(e.target.value);
                }}
                placeholder="engineer1"
                className="font-mono text-xs"
              />
            </div>
            <div>
              <div className="flex items-center justify-between gap-2 mb-1">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Пароль (мин. 4 символа) *
                </label>
                {newPassword && (
                  <button
                    type="button"
                    onClick={() => void handleCopyPassword('create', newPassword)}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-600 hover:underline dark:text-indigo-400 cursor-pointer"
                  >
                    {copiedPwd === 'create' ? (
                      <>
                        <Check className="h-3 w-3 text-emerald-500" />
                        <span className="text-emerald-600 dark:text-emerald-400">Скопировано</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" />
                        <span>Скопировать</span>
                      </>
                    )}
                  </button>
                )}
              </div>
              <div className="relative">
                <Input
                  type={showNewPwd ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(e) => {
                    setCreateError(null);
                    setNewPassword(e.target.value);
                  }}
                  className="pr-8"
                />
                <button
                  type="button"
                  onClick={() => setShowNewPwd((v) => !v)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                  title={showNewPwd ? 'Скрыть пароль' : 'Показать пароль'}
                  aria-label={showNewPwd ? 'Скрыть пароль' : 'Показать пароль'}
                >
                  {showNewPwd ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Роль</label>
              <Select
                value={newRole}
                onChange={(e) => {
                  setCreateError(null);
                  setNewRole(e.target.value as UserRole);
                }}
              >
                <option value="USER">USER · Инженер НТ (скрипты, профили, запуски, расписание)</option>
                <option value="VIEWER">VIEWER · Наблюдатель (только чтение запусков и отчётов)</option>
                <option value="ADMIN">ADMIN · Администратор (инфраструктура и настройки)</option>
              </Select>
            </div>
          </form>
        </Modal>
      )}

      {/* Смена пароля */}
      {pwdUser && (
        <Modal
          open={true}
          onClose={() => setPwdUser(null)}
          title={`Смена пароля · ${pwdUser.username}`}
          footer={
            <>
              <Button variant="outline" size="sm" onClick={() => setPwdUser(null)}>
                Отмена
              </Button>
              <Button
                type="submit"
                form="user-pwd-form"
                size="sm"
                disabled={nextPassword.length < 4}
                loading={pwdMut.isPending}
              >
                Сохранить пароль
              </Button>
            </>
          }
        >
          <form
            id="user-pwd-form"
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (nextPassword.length < 4 || pwdMut.isPending) return;
              pwdMut.mutate();
            }}
          >
            <button type="submit" className="sr-only" tabIndex={-1} aria-hidden="true" />
            {pwdError && (
              <div className="flex items-start gap-2 rounded-lg bg-rose-50/80 px-3 py-2 text-xs text-rose-800 ring-1 ring-inset ring-rose-200/80 dark:bg-rose-500/10 dark:text-rose-200 dark:ring-rose-400/25">
                <AlertCircle className="h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400 mt-0.5" />
                <span>{pwdError}</span>
              </div>
            )}
            <div>
              <div className="flex items-center justify-between gap-2 mb-1">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Новый пароль *
                </label>
                {nextPassword && (
                  <button
                    type="button"
                    onClick={() => void handleCopyPassword('reset', nextPassword)}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-600 hover:underline dark:text-indigo-400 cursor-pointer"
                  >
                    {copiedPwd === 'reset' ? (
                      <>
                        <Check className="h-3 w-3 text-emerald-500" />
                        <span className="text-emerald-600 dark:text-emerald-400">Скопировано</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" />
                        <span>Скопировать</span>
                      </>
                    )}
                  </button>
                )}
              </div>
              <div className="relative">
                <Input
                  autoFocus
                  type={showNextPwd ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={nextPassword}
                  onChange={(e) => {
                    setPwdError(null);
                    setNextPassword(e.target.value);
                  }}
                  placeholder="Минимум 4 символа"
                  className="pr-8"
                />
                <button
                  type="button"
                  onClick={() => setShowNextPwd((v) => !v)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                  title={showNextPwd ? 'Скрыть пароль' : 'Показать пароль'}
                  aria-label={showNextPwd ? 'Скрыть пароль' : 'Показать пароль'}
                >
                  {showNextPwd ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
