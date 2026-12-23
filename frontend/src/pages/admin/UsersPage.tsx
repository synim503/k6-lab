import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { KeyRound, Plus, Search, Trash2, Users } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { fmtDateTime } from '@/lib/utils';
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

export function UsersPage() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const { username: currentUser } = useAuth();

  const [roleFilter, setRoleFilter] = useState<RoleFilter>('ALL');
  const [search, setSearch] = useState('');

  const [createOpen, setCreateOpen] = useState(false);
  const [newUsername, setNewUsername] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState<UserRole>('USER');

  const [pwdUser, setPwdUser] = useState<UserDto | null>(null);
  const [nextPassword, setNextPassword] = useState('');

  const { data, isLoading } = useQuery<{ items: UserDto[] }>({
    queryKey: ['users'],
    queryFn: () => apiFetch('/api/v1/users'),
  });

  const createMut = useMutation({
    mutationFn: () =>
      apiFetch('/api/v1/users', {
        method: 'POST',
        body: { username: newUsername.trim(), password: newPassword, role: newRole },
      }),
    onSuccess: () => {
      toast.success('Пользователь создан');
      setCreateOpen(false);
      setNewUsername('');
      setNewPassword('');
      qc.invalidateQueries({ queryKey: ['users'] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const updateMut = useMutation({
    mutationFn: ({ id, role, enabled }: { id: number; role: UserRole; enabled: boolean }) =>
      apiFetch(`/api/v1/users/${id}`, {
        method: 'POST',
        body: { role, enabled },
      }),
    onSuccess: () => {
      toast.success('Параметры пользователя обновлены');
      qc.invalidateQueries({ queryKey: ['users'] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const pwdMut = useMutation({
    mutationFn: () =>
      apiFetch(`/api/v1/users/${pwdUser!.id}/password`, {
        method: 'POST',
        body: { password: nextPassword },
      }),
    onSuccess: () => {
      toast.success('Пароль обновлён');
      setPwdUser(null);
      setNextPassword('');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const deleteMut = useMutation({
    mutationFn: (id: number) => apiFetch(`/api/v1/users/${id}/delete`, { method: 'POST' }),
    onSuccess: () => {
      toast.success('Пользователь удалён');
      qc.invalidateQueries({ queryKey: ['users'] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const items = data?.items || [];

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((u) => {
      if (roleFilter !== 'ALL' && u.role !== roleFilter) return false;
      if (!q) return true;
      return u.username.toLowerCase().includes(q);
    });
  }, [items, roleFilter, search]);

  if (isLoading && !data) return <Spinner label="Загрузка пользователей…" />;

  return (
    <div className="space-y-4">
      <PageHeader
        title="Пользователи и роли"
        badge={
          <div className="flex items-center gap-1.5">
            <Badge variant="neutral">{items.length}</Badge>
            <Badge variant="success" dot>
              {items.filter((u) => u.enabled).length} активных
            </Badge>
          </div>
        }
        actions={
          <Button size="sm" onClick={() => setCreateOpen(true)}>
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
              { value: 'ALL', label: 'Все роли', count: items.length },
              { value: 'ADMIN', label: 'ADMIN', count: items.filter((u) => u.role === 'ADMIN').length },
              { value: 'USER', label: 'USER', count: items.filter((u) => u.role === 'USER').length },
              { value: 'VIEWER', label: 'VIEWER', count: items.filter((u) => u.role === 'VIEWER').length },
            ]}
          />
          <div className="relative w-full sm:w-64">
            <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Поиск по логину…"
              className="h-8 pl-8 text-xs"
            />
          </div>
        </div>
      )}

      <Card className="overflow-hidden">
        {items.length === 0 ? (
          <EmptyState icon={<Users className="h-5 w-5" />} title="Пользователей нет" />
        ) : filteredItems.length === 0 ? (
          <EmptyState
            icon={<Search className="h-5 w-5" />}
            title="Пользователи не найдены"
            description="Измените фильтр роли или поисковый запрос."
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
                {filteredItems.map((u) => {
                  const isSelf = u.username === currentUser;
                  const isRowUpdating = updateMut.isPending && updateMut.variables?.id === u.id;
                  return (
                    <tr
                      key={u.id}
                      className="hover:bg-slate-50/70 dark:hover:bg-[#161f33]/70 transition-colors"
                    >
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
                            onChange={(e) =>
                              updateMut.mutate({
                                id: u.id,
                                role: e.target.value as UserRole,
                                enabled: u.enabled,
                              })
                            }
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
                            onChange={(next) => updateMut.mutate({ id: u.id, role: u.role, enabled: next })}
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
                          <Button
                            variant="ghost"
                            size="xs"
                            onClick={() => {
                              setPwdUser(u);
                              setNextPassword('');
                            }}
                          >
                            <KeyRound className="h-3.5 w-3.5" />
                            Пароль
                          </Button>
                          {!isSelf && (
                            <Button
                              variant="ghost"
                              size="xs"
                              loading={deleteMut.isPending && deleteMut.variables === u.id}
                              onClick={async () => {
                                const ok = await confirm({
                                  title: 'Удалить пользователя',
                                  message: `Удалить учётную запись «${u.username}»?`,
                                  confirmText: 'Удалить',
                                  variant: 'danger',
                                });
                                if (ok) deleteMut.mutate(u.id);
                              }}
                            >
                              <Trash2 className="h-3.5 w-3.5 text-rose-500" />
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Создание пользователя */}
      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Новый пользователь"
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => setCreateOpen(false)}>
              Отмена
            </Button>
            <Button
              size="sm"
              disabled={!newUsername.trim() || newPassword.length < 4}
              loading={createMut.isPending}
              onClick={() => createMut.mutate()}
            >
              Создать
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Логин *</label>
            <Input
              value={newUsername}
              onChange={(e) => setNewUsername(e.target.value)}
              placeholder="engineer1"
              className="font-mono text-xs"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
              Пароль (мин. 4 символа) *
            </label>
            <Input type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Роль</label>
            <Select value={newRole} onChange={(e) => setNewRole(e.target.value as UserRole)}>
              <option value="USER">USER · Инженер НТ (скрипты, профили, запуски, расписание)</option>
              <option value="VIEWER">VIEWER · Наблюдатель (только чтение запусков и отчётов)</option>
              <option value="ADMIN">ADMIN · Администратор (инфраструктура и настройки)</option>
            </Select>
          </div>
        </div>
      </Modal>

      {/* Смена пароля */}
      <Modal
        open={!!pwdUser}
        onClose={() => setPwdUser(null)}
        title={`Смена пароля · ${pwdUser?.username || ''}`}
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => setPwdUser(null)}>
              Отмена
            </Button>
            <Button
              size="sm"
              disabled={nextPassword.length < 4}
              loading={pwdMut.isPending}
              onClick={() => pwdMut.mutate()}
            >
              Сохранить пароль
            </Button>
          </>
        }
      >
        <div>
          <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
            Новый пароль *
          </label>
          <Input
            type="password"
            value={nextPassword}
            onChange={(e) => setNextPassword(e.target.value)}
            placeholder="Минимум 4 символа"
          />
        </div>
      </Modal>
    </div>
  );
}
