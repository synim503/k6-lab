import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Database, Pencil, Plug, Plus, Trash2 } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { Badge, Button, Card, CardBody, CardHeader, Input, Modal, Select } from '@/components/ui/primitives';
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

const EMPTY: FormState = { id: null, name: '', queryUrl: '', authType: 'NONE', user: '', secret: '', hasSecret: false };

const AUTH_TITLE: Record<AuthType, string> = { NONE: 'без авторизации', BASIC: 'Basic Auth', BEARER: 'Bearer Token' };

/**
 * Дополнительные источники Prometheus / VictoriaMetrics (только чтение PromQL). Их можно выбрать в графиках отчёта,
 * кастомных метриках SLA/автостопа и автопроверках расписания. Метрики k6 всегда пишутся в основной Prometheus.
 */
export function PromSourcesCard({ className }: { className?: string }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [form, setForm] = useState<FormState | null>(null);
  const [testRes, setTestRes] = useState<{ ok: boolean; message?: string; error?: string } | null>(null);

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
        body: { id: f.id, name: f.name, queryUrl: f.queryUrl, authType: f.authType, user: f.user, secret: f.secret || null },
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
        body: { id: f.id, queryUrl: f.queryUrl, authType: f.authType, user: f.user, secret: f.secret || null },
      }),
    onSuccess: (r) => setTestRes(r),
    onError: (e: Error) => setTestRes({ ok: false, error: e.message }),
  });

  const open = (f: FormState) => {
    setTestRes(null);
    setForm(f);
  };

  return (
    <Card className={className}>
      <CardHeader>
        <div>
          <div className="font-semibold text-sm text-slate-900 flex items-center gap-1.5">
            <Database className="h-4 w-4 text-indigo-500" />
            Дополнительные источники Prometheus ({items.length})
          </div>
          <div className="text-xs text-slate-500 mt-0.5">
            Только чтение PromQL: выбираются в графиках отчёта, метриках SLA/автостопа и автопроверках расписания. Метрики k6
            всегда пишутся в основной Prometheus выше.
          </div>
        </div>
        <Button size="sm" variant="outline" onClick={() => open({ ...EMPTY })}>
          <Plus className="h-3.5 w-3.5" />
          Добавить
        </Button>
      </CardHeader>
      <CardBody>
        {isLoading ? (
          <div className="text-xs text-slate-400">Загрузка…</div>
        ) : items.length === 0 ? (
          <div className="text-xs text-slate-500">
            Пока используется только основной Prometheus. Добавьте, например, Prometheus тестируемой системы или
            VictoriaMetrics с метриками инфраструктуры.
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {items.map((s) => (
              <div key={s.id} className="flex items-center justify-between gap-3 py-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-sm text-slate-900">{s.name}</span>
                    <Badge variant="default">{AUTH_TITLE[s.authType]}</Badge>
                  </div>
                  <div className="font-mono text-xs text-slate-500 truncate">{s.queryUrl}</div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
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
                        message: `Удалить «${s.name}»? Графики и правила, которые на него ссылаются, будут показывать ошибку, пока вы не выберете другой источник.`,
                        confirmText: 'Удалить',
                        variant: 'danger',
                      });
                      if (ok) deleteMut.mutate(s.id);
                    }}
                  >
                    <Trash2 className="h-3.5 w-3.5 text-rose-500" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </CardBody>

      <Modal
        open={form != null}
        onClose={() => setForm(null)}
        title={form?.id ? 'Изменить источник Prometheus' : 'Новый источник Prometheus'}
        footer={
          form && (
            <div className="flex items-center justify-between gap-2 w-full">
              <Button size="sm" variant="outline" loading={testMut.isPending} onClick={() => testMut.mutate(form)}>
                <Plug className="h-3.5 w-3.5" />
                Проверить подключение
              </Button>
              <div className="flex gap-2">
                <Button size="sm" variant="ghost" onClick={() => setForm(null)}>
                  Отмена
                </Button>
                <Button size="sm" loading={saveMut.isPending} onClick={() => saveMut.mutate(form)}>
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
              <label className="block font-medium text-slate-700 mb-1">Название *</label>
              <Input
                value={form.name}
                maxLength={80}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="Prometheus SUT, VictoriaMetrics infra…"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Query Base URL *</label>
              <Input
                value={form.queryUrl}
                onChange={(e) => {
                  setTestRes(null);
                  setForm({ ...form, queryUrl: e.target.value });
                }}
                placeholder="http://prometheus-sut:9090"
                className="font-mono text-xs"
              />
              <div className="text-[11px] text-slate-400 mt-1">
                Без /api/v1. Для VictoriaMetrics cluster — http://vmselect:8481/select/0/prometheus
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block font-medium text-slate-700 mb-1">Авторизация</label>
                <Select value={form.authType} onChange={(e) => setForm({ ...form, authType: e.target.value as AuthType })}>
                  <option value="NONE">Без авторизации</option>
                  <option value="BASIC">Basic Auth</option>
                  <option value="BEARER">Bearer Token</option>
                </Select>
              </div>
              {form.authType === 'BASIC' && (
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Логин</label>
                  <Input value={form.user} onChange={(e) => setForm({ ...form, user: e.target.value })} />
                </div>
              )}
            </div>
            {form.authType !== 'NONE' && (
              <div>
                <label className="block font-medium text-slate-700 mb-1">
                  {form.authType === 'BEARER' ? 'Токен' : 'Пароль'}{' '}
                  {form.hasSecret && <span className="text-slate-400">(оставьте пустым, чтобы сохранить текущий)</span>}
                </label>
                <Input type="password" value={form.secret} onChange={(e) => setForm({ ...form, secret: e.target.value })} />
              </div>
            )}
            {testRes && (
              <div
                className={`rounded-lg border px-3 py-2 ${
                  testRes.ok ? 'border-emerald-200 bg-emerald-50 text-emerald-900' : 'border-rose-200 bg-rose-50 text-rose-800'
                }`}
              >
                {testRes.ok ? testRes.message : testRes.error || testRes.message || 'Ошибка проверки подключения'}
              </div>
            )}
          </div>
        )}
      </Modal>
    </Card>
  );
}
