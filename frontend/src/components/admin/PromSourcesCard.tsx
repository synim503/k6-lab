import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { CheckCircle2, Database, Pencil, Plug, Plus, Trash2, XCircle } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { Badge, Button, Card, CardHeader, EmptyState, Input, Modal, Select } from '@/components/ui/primitives';
import { useConfirm } from '@/components/ui/ConfirmContext';
import { PROM_SOURCES_QUERY_KEY } from '@/components/ui/PromSourceSelect';

type AuthType = 'NONE' | 'BASIC' | 'BEARER';

interface PromSourceDto {
  id: number;
  name: string;
  queryUrl: string;
  authType: AuthType;
  user: string;
  hasSecret: boolean;
}

interface FormState {
  id: number | null;
  name: string;
  queryUrl: string;
  authType: AuthType;
  user: string;
  secret: string;
  hasSecret: boolean;
}

const EMPTY: FormState = {
  id: null,
  name: '',
  queryUrl: '',
  authType: 'NONE',
  user: '',
  secret: '',
  hasSecret: false,
};

const AUTH_META: Record<AuthType, { label: string; variant: 'neutral' | 'info' | 'purple' }> = {
  NONE: { label: 'Без авторизации', variant: 'neutral' },
  BASIC: { label: 'Basic Auth', variant: 'info' },
  BEARER: { label: 'Bearer Token', variant: 'purple' },
};

/**
 * Дополнительные источники Prometheus / VictoriaMetrics (только чтение PromQL).
 * Выбираются в графиках отчёта, метриках SLA/автостопа и автопроверках расписания.
 */
export function PromSourcesCard({ className }: { className?: string }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [form, setForm] = useState<FormState | null>(null);
  const [testRes, setTestRes] = useState<{ ok: boolean; message?: string; error?: string } | null>(null);
  const [testingRowIds, setTestingRowIds] = useState<Record<number, boolean>>({});
  const [rowStatuses, setRowStatuses] = useState<Record<number, { ok: boolean; text: string }>>({});

  const { data, isLoading } = useQuery<{ items: PromSourceDto[] }>({
    queryKey: ['settings-prometheus-sources'],
    queryFn: () => apiFetch('/api/v1/settings/prometheus-sources'),
  });
  const items = data?.items ?? [];

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['settings-prometheus-sources'] });
    qc.invalidateQueries({ queryKey: PROM_SOURCES_QUERY_KEY });
  };

  const saveMut = useMutation({
    mutationFn: (f: FormState) =>
      apiFetch('/api/v1/settings/prometheus-sources', {
        method: 'POST',
        body: {
          id: f.id,
          name: f.name,
          queryUrl: f.queryUrl,
          authType: f.authType,
          user: f.user,
          secret: f.secret || null,
        },
      }),
    onSuccess: (_r, f) => {
      toast.success(f.id ? 'Источник обновлён' : 'Источник добавлен');
      setForm(null);
      refresh();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const deleteMut = useMutation({
    mutationFn: (id: number) => apiFetch(`/api/v1/settings/prometheus-sources/${id}/delete`, { method: 'POST' }),
    onSuccess: () => {
      toast.success('Источник удалён');
      refresh();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const testMut = useMutation({
    mutationFn: (f: FormState) =>
      apiFetch<{ ok: boolean; message?: string; error?: string }>('/api/v1/settings/prometheus-sources/test', {
        method: 'POST',
        allowOkFalse: true,
        body: {
          id: f.id,
          queryUrl: f.queryUrl,
          authType: f.authType,
          user: f.user,
          secret: f.secret || null,
        },
      }),
    onSuccess: (r) => setTestRes(r),
    onError: (e: Error) => setTestRes({ ok: false, error: e.message }),
  });

  const handleRowTest = async (s: PromSourceDto) => {
    setTestingRowIds((prev) => ({ ...prev, [s.id]: true }));
    try {
      const res = await apiFetch<{ ok: boolean; message?: string; error?: string }>(
        '/api/v1/settings/prometheus-sources/test',
        {
          method: 'POST',
          allowOkFalse: true,
          body: {
            id: s.id,
            queryUrl: s.queryUrl,
            authType: s.authType,
            user: s.user,
            secret: null,
          },
        }
      );
      const text = res.ok
        ? res.message || 'Доступен'
        : res.error || res.message || 'Ошибка подключения';
      setRowStatuses((prev) => ({ ...prev, [s.id]: { ok: res.ok, text } }));
      if (res.ok) toast.success(`${s.name}: ${text}`);
      else toast.error(`${s.name}: ${text}`);
    } catch (e: any) {
      const msg = e?.message || 'Ошибка проверки подключения';
      setRowStatuses((prev) => ({ ...prev, [s.id]: { ok: false, text: msg } }));
      toast.error(`${s.name}: ${msg}`);
    } finally {
      setTestingRowIds((prev) => ({ ...prev, [s.id]: false }));
    }
  };

  const open = (f: FormState) => {
    setTestRes(null);
    setForm(f);
  };

  return (
    <Card className={className}>
      <CardHeader className="flex-wrap">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Дополнительные источники PromQL
            </span>
            <Badge variant="neutral">{items.length}</Badge>
          </div>
          <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
            Внешние Prometheus / VictoriaMetrics (только чтение) для графиков отчёта, правил автостопа и SLA тестируемой системы
          </p>
        </div>
        <Button size="sm" variant="outline" onClick={() => open({ ...EMPTY })}>
          <Plus className="h-3.5 w-3.5" />
          Добавить источник
        </Button>
      </CardHeader>

      {isLoading ? (
        <div className="px-4 py-6 text-xs text-slate-500 dark:text-slate-400">Загрузка источников…</div>
      ) : items.length === 0 ? (
        <EmptyState
          icon={<Database className="h-5 w-5" />}
          title="Дополнительные источники не подключены"
          description="Метрики k6 пишутся в основной Prometheus выше. Подключите внешний Prometheus или VictoriaMetrics для чтения метрик инфраструктуры SUT."
          action={
            <Button size="sm" variant="outline" onClick={() => open({ ...EMPTY })}>
              <Plus className="h-3.5 w-3.5" />
              Добавить источник PromQL
            </Button>
          }
        />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="border-b border-slate-200/90 bg-slate-50/80 text-[11px] uppercase tracking-wider text-slate-500 dark:border-[#232e44] dark:bg-[#151d2e] dark:text-slate-400">
              <tr>
                <th className="px-4 py-2.5 text-left font-semibold">Источник</th>
                <th className="px-3 py-2.5 text-left font-semibold">Query Base URL</th>
                <th className="px-3 py-2.5 text-left font-semibold">Авторизация</th>
                <th className="px-3 py-2.5 text-left font-semibold">Проверка связи</th>
                <th className="px-4 py-2.5 text-right font-semibold">Действия</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
              {items.map((s) => {
                const auth = AUTH_META[s.authType] || AUTH_META.NONE;
                const status = rowStatuses[s.id];
                const isRowTesting = !!testingRowIds[s.id];
                return (
                  <tr
                    key={s.id}
                    className="hover:bg-slate-50/70 dark:hover:bg-[#161f33]/70 transition-colors"
                  >
                    <td className="px-4 py-2.5 font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap">
                      {s.name}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-slate-600 dark:text-slate-300 break-all">
                      {s.queryUrl}
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <Badge variant={auth.variant}>
                        {auth.label}
                        {s.authType === 'BASIC' && s.user ? ` · ${s.user}` : ''}
                      </Badge>
                    </td>
                    <td className="px-3 py-2.5">
                      {isRowTesting ? (
                        <Badge variant="info" dot pulse>
                          Проверка…
                        </Badge>
                      ) : status ? (
                        <div className="flex items-center gap-1.5 min-w-0">
                          <Badge variant={status.ok ? 'success' : 'danger'} dot>
                            {status.ok ? 'OK' : 'Ошибка'}
                          </Badge>
                          <span
                            className="truncate max-w-52 text-[11px] text-slate-500 dark:text-slate-400"
                            title={status.text}
                          >
                            {status.text}
                          </span>
                        </div>
                      ) : (
                        <span className="text-slate-400 dark:text-slate-500">—</span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1">
                        <Button
                          size="xs"
                          variant="outline"
                          loading={isRowTesting}
                          onClick={() => void handleRowTest(s)}
                        >
                          <Plug className="h-3 w-3" />
                          Проверить
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          title="Изменить"
                          onClick={() =>
                            open({
                              id: s.id,
                              name: s.name,
                              queryUrl: s.queryUrl,
                              authType: s.authType,
                              user: s.user,
                              secret: '',
                              hasSecret: s.hasSecret,
                            })
                          }
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          title="Удалить"
                          loading={deleteMut.isPending && deleteMut.variables === s.id}
                          onClick={async () => {
                            const ok = await confirm({
                              title: 'Удалить источник Prometheus',
                              message: `Удалить «${s.name}»? Графики и правила, которые на него ссылаются, потребуют выбора другого источника.`,
                              confirmText: 'Удалить',
                              variant: 'danger',
                            });
                            if (ok) deleteMut.mutate(s.id);
                          }}
                        >
                          <Trash2 className="h-3.5 w-3.5 text-rose-500" />
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <Modal
        open={form != null}
        onClose={() => setForm(null)}
        title={form?.id ? 'Изменить источник PromQL' : 'Новый источник PromQL'}
        footer={
          form && (
            <div className="flex items-center justify-between gap-2 w-full">
              <Button
                size="sm"
                variant="outline"
                disabled={!form.queryUrl.trim()}
                loading={testMut.isPending}
                onClick={() => testMut.mutate(form)}
              >
                <Plug className="h-3.5 w-3.5" />
                Проверить подключение
              </Button>
              <div className="flex gap-2">
                <Button size="sm" variant="ghost" onClick={() => setForm(null)}>
                  Отмена
                </Button>
                <Button
                  size="sm"
                  disabled={!form.name.trim() || !form.queryUrl.trim()}
                  loading={saveMut.isPending}
                  onClick={() => saveMut.mutate(form)}
                >
                  Сохранить
                </Button>
              </div>
            </div>
          )
        }
      >
        {form && (
          <div className="space-y-3 text-xs">
            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Название *</label>
              <Input
                value={form.name}
                maxLength={80}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="Prometheus SUT, VictoriaMetrics infra…"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Query Base URL *</label>
              <Input
                value={form.queryUrl}
                onChange={(e) => {
                  setTestRes(null);
                  setForm({ ...form, queryUrl: e.target.value });
                }}
                placeholder="http://prometheus-sut:9090"
                className="font-mono text-xs"
              />
              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                Базовый адрес без <code className="font-mono">/api/v1</code>. Для VictoriaMetrics cluster:{' '}
                <code className="font-mono">http://vmselect:8481/select/0/prometheus</code>
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Авторизация</label>
                <Select
                  value={form.authType}
                  onChange={(e) => setForm({ ...form, authType: e.target.value as AuthType })}
                >
                  <option value="NONE">Без авторизации</option>
                  <option value="BASIC">Basic Auth</option>
                  <option value="BEARER">Bearer Token</option>
                </Select>
              </div>
              {form.authType === 'BASIC' && (
                <div>
                  <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Логин</label>
                  <Input value={form.user} onChange={(e) => setForm({ ...form, user: e.target.value })} />
                </div>
              )}
            </div>
            {form.authType !== 'NONE' && (
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                  {form.authType === 'BEARER' ? 'Bearer-токен' : 'Пароль'}{' '}
                  {form.hasSecret && (
                    <span className="text-slate-400 dark:text-slate-500 font-normal">
                      (оставьте пустым, чтобы сохранить текущий)
                    </span>
                  )}
                </label>
                <Input
                  type="password"
                  value={form.secret}
                  onChange={(e) => setForm({ ...form, secret: e.target.value })}
                />
              </div>
            )}
            {testRes && (
              <div
                className={`flex items-start gap-2 rounded-lg px-3 py-2 ring-1 ring-inset ${
                  testRes.ok
                    ? 'bg-emerald-50/80 text-emerald-900 ring-emerald-200/80 dark:bg-emerald-500/10 dark:text-emerald-200 dark:ring-emerald-400/25'
                    : 'bg-rose-50/80 text-rose-800 ring-rose-200/80 dark:bg-rose-500/10 dark:text-rose-200 dark:ring-rose-400/25'
                }`}
              >
                {testRes.ok ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400 mt-0.5" />
                ) : (
                  <XCircle className="h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400 mt-0.5" />
                )}
                <span>
                  {testRes.ok
                    ? testRes.message || 'Подключение успешно подтверждено'
                    : testRes.error || testRes.message || 'Ошибка проверки подключения'}
                </span>
              </div>
            )}
          </div>
        )}
      </Modal>
    </Card>
  );
}
