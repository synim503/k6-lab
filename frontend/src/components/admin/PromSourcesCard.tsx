import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  Database,
  Eye,
  EyeOff,
  Pencil,
  Plug,
  Plus,
  Trash2,
  XCircle,
} from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { copyToClipboard } from '@/lib/utils';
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

interface TestOutcome {
  ok: boolean;
  text: string;
  latencyMs?: number;
  version?: string;
}

function normalizeQueryBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

interface PromSourceRowProps {
  s: PromSourceDto;
  status?: TestOutcome;
  isRowTesting: boolean;
  isCopied: boolean;
  isDeleting: boolean;
  onCopyUrl: (s: PromSourceDto) => void;
  onTestRow: (s: PromSourceDto) => void;
  onEditRow: (s: PromSourceDto) => void;
  onDeleteRow: (s: PromSourceDto) => void;
}

const PromSourceTableRow = memo(function PromSourceTableRow({
  s,
  status,
  isRowTesting,
  isCopied,
  isDeleting,
  onCopyUrl,
  onTestRow,
  onEditRow,
  onDeleteRow,
}: PromSourceRowProps) {
  const auth = AUTH_META[s.authType] || AUTH_META.NONE;
  return (
    <tr className="hover:bg-slate-50/70 dark:hover:bg-[#161f33]/70 transition-colors">
      <td className="px-4 py-2.5 font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap">
        {s.name}
      </td>
      <td className="px-3 py-2.5 font-mono text-slate-600 dark:text-slate-300">
        <div className="inline-flex items-center gap-1.5 break-all">
          <span>{s.queryUrl}</span>
          <button
            type="button"
            onClick={() => onCopyUrl(s)}
            className="inline-flex items-center gap-1 text-[11px] font-sans text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-300 shrink-0 cursor-pointer"
            title="Скопировать URL"
          >
            {isCopied ? (
              <>
                <Check className="h-3 w-3 text-emerald-500" />
                <span className="text-emerald-600 dark:text-emerald-400 font-medium">Скопировано</span>
              </>
            ) : (
              <Copy className="h-3 w-3" />
            )}
          </button>
        </div>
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
          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            <Badge variant={status.ok ? 'success' : 'danger'} dot>
              {status.ok ? 'OK' : 'Ошибка'}
            </Badge>
            {status.version && !status.text.includes(status.version) && (
              <Badge variant="neutral" className="font-mono">
                v{status.version}
              </Badge>
            )}
            {status.latencyMs != null && !/\b(мс|ms)\b/i.test(status.text) && (
              <Badge variant="neutral" className="tabular-nums">
                {status.latencyMs} мс
              </Badge>
            )}
            <span
              className="truncate max-w-56 text-[11px] text-slate-500 dark:text-slate-400"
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
            onClick={() => onTestRow(s)}
          >
            <Plug className="h-3 w-3" />
            Проверить
          </Button>
          <Button size="xs" variant="ghost" title="Изменить" onClick={() => onEditRow(s)}>
            <Pencil className="h-3.5 w-3.5" />
          </Button>
          <Button
            size="xs"
            variant="ghost"
            title="Удалить"
            loading={isDeleting}
            onClick={() => onDeleteRow(s)}
          >
            <Trash2 className="h-3.5 w-3.5 text-rose-500" />
          </Button>
        </div>
      </td>
    </tr>
  );
});

/**
 * Дополнительные источники Prometheus / VictoriaMetrics (только чтение PromQL).
 * Выбираются в графиках отчёта, метриках SLA/автостопа и автопроверках расписания.
 */
export const PromSourcesCard = memo(function PromSourcesCard({ className }: { className?: string }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [form, setForm] = useState<FormState | null>(null);
  const [showSecret, setShowSecret] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [testRes, setTestRes] = useState<TestOutcome | null>(null);
  const [modalTesting, setModalTesting] = useState(false);
  const [testingRowIds, setTestingRowIds] = useState<Record<number, boolean>>({});
  const [rowStatuses, setRowStatuses] = useState<Record<number, TestOutcome>>({});
  const [copiedId, setCopiedId] = useState<number | null>(null);

  const rowTestControllersRef = useRef<Map<number, { ac: AbortController; token: number }>>(new Map());
  const modalTestControllerRef = useRef<{ ac: AbortController; token: number } | null>(null);
  const testTokenSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      for (const entry of rowTestControllersRef.current.values()) {
        entry.ac.abort();
      }
      rowTestControllersRef.current.clear();
      modalTestControllerRef.current?.ac.abort();
      modalTestControllerRef.current = null;
    };
  }, []);

  const { data, isLoading } = useQuery<{ items: PromSourceDto[] }>({
    queryKey: ['settings-prometheus-sources'],
    queryFn: ({ signal }) => apiFetch('/api/v1/settings/prometheus-sources', { signal }),
  });
  const items = data?.items ?? [];

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['settings-prometheus-sources'] });
    qc.invalidateQueries({ queryKey: PROM_SOURCES_QUERY_KEY });
  };

  const closeModal = useCallback(() => {
    if (modalTestControllerRef.current) {
      modalTestControllerRef.current.ac.abort();
      modalTestControllerRef.current = null;
    }
    setModalTesting(false);
    setForm(null);
  }, []);

  const handleCopyUrl = useCallback((s: PromSourceDto) => {
    void copyToClipboard(s.queryUrl).then((ok) => {
      if (!ok) {
        toast.error('Не удалось скопировать URL');
        return;
      }
      setCopiedId(s.id);
      toast.success('Query Base URL скопирован');
      setTimeout(() => setCopiedId((prev) => (prev === s.id ? null : prev)), 1800);
    });
  }, []);

  const saveMut = useMutation({
    mutationFn: (f: FormState) =>
      apiFetch('/api/v1/settings/prometheus-sources', {
        method: 'POST',
        body: {
          id: f.id,
          name: f.name.trim(),
          queryUrl: normalizeQueryBaseUrl(f.queryUrl),
          authType: f.authType,
          user: f.user.trim(),
          secret: f.secret || null,
        },
      }),
    onSuccess: (_r, f) => {
      toast.success(f.id ? 'Источник обновлён' : 'Источник добавлен');
      closeModal();
      setFormError(null);
      refresh();
    },
    onError: (e: Error) => {
      setFormError(e.message || 'Не удалось сохранить источник');
      toast.error(e.message);
    },
  });

  const deleteMut = useMutation({
    mutationFn: (id: number) => apiFetch(`/api/v1/settings/prometheus-sources/${id}/delete`, { method: 'POST' }),
    onSuccess: () => {
      toast.success('Источник удалён');
      refresh();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const handleModalTest = async (f: FormState) => {
    if (modalTestControllerRef.current) {
      modalTestControllerRef.current.ac.abort();
    }
    const ac = new AbortController();
    const token = ++testTokenSeqRef.current;
    modalTestControllerRef.current = { ac, token };
    setModalTesting(true);
    const t0 = performance.now();
    try {
      const res = await apiFetch<{
        ok: boolean;
        message?: string;
        error?: string;
        latencyMs?: number;
        elapsedMs?: number;
        version?: string;
      }>('/api/v1/settings/prometheus-sources/test', {
        method: 'POST',
        allowOkFalse: true,
        signal: ac.signal,
        body: {
          id: f.id,
          queryUrl: normalizeQueryBaseUrl(f.queryUrl),
          authType: f.authType,
          user: f.user.trim(),
          secret: f.secret || null,
        },
      });
      if (modalTestControllerRef.current?.token !== token) return;
      const measuredMs = Math.max(1, Math.round(performance.now() - t0));
      const text = res.ok
        ? res.message || 'Подключение успешно подтверждено'
        : res.error || res.message || 'Ошибка проверки подключения';
      setTestRes({
        ok: res.ok,
        text,
        latencyMs: res.latencyMs ?? res.elapsedMs ?? measuredMs,
        version: res.version,
      });
    } catch (e: any) {
      if (ac.signal.aborted || e?.name === 'AbortError' || modalTestControllerRef.current?.token !== token) {
        return;
      }
      setTestRes({ ok: false, text: e?.message || 'Ошибка проверки подключения' });
    } finally {
      if (modalTestControllerRef.current?.token === token) {
        modalTestControllerRef.current = null;
        setModalTesting(false);
      }
    }
  };

  const handleRowTest = useCallback(async (s: PromSourceDto) => {
    const prev = rowTestControllersRef.current.get(s.id);
    if (prev) prev.ac.abort();

    const ac = new AbortController();
    const token = ++testTokenSeqRef.current;
    rowTestControllersRef.current.set(s.id, { ac, token });
    setTestingRowIds((curr) => ({ ...curr, [s.id]: true }));
    const t0 = performance.now();
    try {
      const res = await apiFetch<{
        ok: boolean;
        message?: string;
        error?: string;
        latencyMs?: number;
        elapsedMs?: number;
        version?: string;
      }>('/api/v1/settings/prometheus-sources/test', {
        method: 'POST',
        allowOkFalse: true,
        signal: ac.signal,
        body: {
          id: s.id,
          queryUrl: normalizeQueryBaseUrl(s.queryUrl),
          authType: s.authType,
          user: s.user,
          secret: null,
        },
      });
      if (rowTestControllersRef.current.get(s.id)?.token !== token) return;
      const measuredMs = Math.max(1, Math.round(performance.now() - t0));
      const text = res.ok
        ? res.message || 'Доступен'
        : res.error || res.message || 'Ошибка подключения';
      const outcome: TestOutcome = {
        ok: res.ok,
        text,
        latencyMs: res.latencyMs ?? res.elapsedMs ?? measuredMs,
        version: res.version,
      };
      setRowStatuses((curr) => ({ ...curr, [s.id]: outcome }));
      if (res.ok) toast.success(`${s.name}: ${text}`);
      else toast.error(`${s.name}: ${text}`);
    } catch (e: any) {
      if (ac.signal.aborted || e?.name === 'AbortError' || rowTestControllersRef.current.get(s.id)?.token !== token) {
        return;
      }
      const measuredMs = Math.max(1, Math.round(performance.now() - t0));
      const msg = e?.message || 'Ошибка проверки подключения';
      setRowStatuses((curr) => ({ ...curr, [s.id]: { ok: false, text: msg, latencyMs: measuredMs } }));
      toast.error(`${s.name}: ${msg}`);
    } finally {
      if (rowTestControllersRef.current.get(s.id)?.token === token) {
        rowTestControllersRef.current.delete(s.id);
        setTestingRowIds((curr) => {
          if (!curr[s.id]) return curr;
          const next = { ...curr };
          delete next[s.id];
          return next;
        });
      }
    }
  }, []);

  const open = useCallback((f: FormState) => {
    if (modalTestControllerRef.current) {
      modalTestControllerRef.current.ac.abort();
      modalTestControllerRef.current = null;
    }
    setModalTesting(false);
    setTestRes(null);
    setFormError(null);
    setShowSecret(false);
    setForm(f);
  }, []);

  const handleEditRow = useCallback(
    (s: PromSourceDto) => {
      open({
        id: s.id,
        name: s.name,
        queryUrl: s.queryUrl,
        authType: s.authType,
        user: s.user,
        secret: '',
        hasSecret: s.hasSecret,
      });
    },
    [open]
  );

  const handleDeleteRow = useCallback(
    async (s: PromSourceDto) => {
      const ok = await confirm({
        title: 'Удалить источник Prometheus',
        message: `Удалить «${s.name}»? Графики и правила, которые на него ссылаются, потребуют выбора другого источника.`,
        confirmText: 'Удалить',
        variant: 'danger',
      });
      if (ok) deleteMut.mutate(s.id);
    },
    [confirm, deleteMut]
  );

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
              {items.map((s) => (
                <PromSourceTableRow
                  key={s.id}
                  s={s}
                  status={rowStatuses[s.id]}
                  isRowTesting={Boolean(testingRowIds[s.id])}
                  isCopied={copiedId === s.id}
                  isDeleting={deleteMut.isPending && deleteMut.variables === s.id}
                  onCopyUrl={handleCopyUrl}
                  onTestRow={handleRowTest}
                  onEditRow={handleEditRow}
                  onDeleteRow={handleDeleteRow}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}

      {form != null && (
        <Modal
          open={true}
          onClose={closeModal}
          title={form.id ? 'Изменить источник PromQL' : 'Новый источник PromQL'}
          footer={
            <div className="flex items-center justify-between gap-2 w-full">
              <Button
                size="sm"
                variant="outline"
                disabled={!form.queryUrl.trim()}
                loading={modalTesting}
                onClick={() => void handleModalTest(form)}
              >
                <Plug className="h-3.5 w-3.5" />
                Проверить подключение
              </Button>
              <div className="flex gap-2">
                <Button size="sm" variant="ghost" onClick={closeModal}>
                  Отмена
                </Button>
                <Button
                  type="submit"
                  form="prom-source-form"
                  size="sm"
                  disabled={!form.name.trim() || !form.queryUrl.trim()}
                  loading={saveMut.isPending}
                >
                  Сохранить
                </Button>
              </div>
            </div>
          }
        >
          <form
            id="prom-source-form"
            className="space-y-3 text-xs"
            onSubmit={(e) => {
              e.preventDefault();
              if (!form.name.trim() || !form.queryUrl.trim() || saveMut.isPending) return;
              saveMut.mutate(form);
            }}
          >
            <button type="submit" className="sr-only" tabIndex={-1} aria-hidden="true" />
            {formError && (
              <div className="flex items-start gap-2 rounded-lg bg-rose-50/80 px-3 py-2 text-rose-800 ring-1 ring-inset ring-rose-200/80 dark:bg-rose-500/10 dark:text-rose-200 dark:ring-rose-400/25">
                <AlertCircle className="h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400 mt-0.5" />
                <span>{formError}</span>
              </div>
            )}
            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Название *</label>
              <Input
                autoFocus
                value={form.name}
                maxLength={80}
                onChange={(e) => {
                  setFormError(null);
                  setForm({ ...form, name: e.target.value });
                }}
                placeholder="Prometheus SUT, VictoriaMetrics infra…"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Query Base URL *</label>
              <Input
                value={form.queryUrl}
                onChange={(e) => {
                  setTestRes(null);
                  setFormError(null);
                  setForm({ ...form, queryUrl: e.target.value });
                }}
                onBlur={() => setForm((prev) => (prev ? { ...prev, queryUrl: normalizeQueryBaseUrl(prev.queryUrl) } : prev))}
                placeholder="http://prometheus-sut:9090"
                className="font-mono text-xs"
              />
              {/\/api\/v1(\/.*)?$/i.test(form.queryUrl.trim()) && (
                <div className="mt-1 flex flex-wrap items-center justify-between gap-2 rounded-md bg-amber-50/80 px-2.5 py-1 text-[11px] text-amber-900 ring-1 ring-inset ring-amber-200/80 dark:bg-amber-500/10 dark:text-amber-200 dark:ring-amber-400/25">
                  <span>Укажите базовый адрес без суффикса /api/v1…</span>
                  <button
                    type="button"
                    onClick={() =>
                      setForm({
                        ...form,
                        queryUrl: form.queryUrl.trim().replace(/\/api\/v1(\/.*)?$/i, ''),
                      })
                    }
                    className="font-semibold text-indigo-700 hover:underline dark:text-indigo-300 cursor-pointer"
                  >
                    Обрезать до базового URL
                  </button>
                </div>
              )}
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
                  onChange={(e) => {
                    setTestRes(null);
                    setFormError(null);
                    setForm({ ...form, authType: e.target.value as AuthType });
                  }}
                >
                  <option value="NONE">Без авторизации</option>
                  <option value="BASIC">Basic Auth</option>
                  <option value="BEARER">Bearer Token</option>
                </Select>
              </div>
              {form.authType === 'BASIC' && (
                <div>
                  <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Логин</label>
                  <Input
                    value={form.user}
                    onChange={(e) => {
                      setTestRes(null);
                      setFormError(null);
                      setForm({ ...form, user: e.target.value });
                    }}
                  />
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
                <div className="relative">
                  <Input
                    type={showSecret ? 'text' : 'password'}
                    value={form.secret}
                    onChange={(e) => {
                      setTestRes(null);
                      setFormError(null);
                      setForm({ ...form, secret: e.target.value });
                    }}
                    className="pr-8"
                  />
                  <button
                    type="button"
                    onClick={() => setShowSecret((v) => !v)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                    title={showSecret ? 'Скрыть' : 'Показать'}
                    aria-label={showSecret ? 'Скрыть секрет' : 'Показать секрет'}
                  >
                    {showSecret ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </button>
                </div>
              </div>
            )}
            {testRes && (
              <div
                className={`flex items-start justify-between gap-2 rounded-lg px-3 py-2 ring-1 ring-inset ${
                  testRes.ok
                    ? 'bg-emerald-50/80 text-emerald-900 ring-emerald-200/80 dark:bg-emerald-500/10 dark:text-emerald-200 dark:ring-emerald-400/25'
                    : 'bg-rose-50/80 text-rose-800 ring-rose-200/80 dark:bg-rose-500/10 dark:text-rose-200 dark:ring-rose-400/25'
                }`}
              >
                <div className="flex items-start gap-2 min-w-0">
                  {testRes.ok ? (
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400 mt-0.5" />
                  ) : (
                    <XCircle className="h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400 mt-0.5" />
                  )}
                  <span className="break-words">{testRes.text}</span>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {testRes.version && !testRes.text.includes(testRes.version) && (
                    <Badge variant="neutral" className="font-mono">
                      v{testRes.version}
                    </Badge>
                  )}
                  {testRes.latencyMs != null && !/\b(мс|ms)\b/i.test(testRes.text) && (
                    <Badge variant={testRes.ok ? 'success' : 'neutral'} className="tabular-nums">
                      {testRes.latencyMs} мс
                    </Badge>
                  )}
                </div>
              </div>
            )}
          </form>
        </Modal>
      )}
    </Card>
  );
});
