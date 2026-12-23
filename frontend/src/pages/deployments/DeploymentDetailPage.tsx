import React, { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  ArrowDownToLine,
  ArrowLeft,
  CheckCircle2,
  Circle,
  Clipboard,
  Loader2,
  RefreshCw,
  Server,
  ShieldAlert,
  Terminal,
  WrapText,
  XCircle,
} from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { cn, deployOpLabel, deployStatusMeta, fmtDateTime } from '@/lib/utils';
import { useAuth } from '@/context/AuthContext';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  PageHeader,
  Spinner,
  StatusDot,
} from '@/components/ui/primitives';

interface DeploymentStep {
  name: string;
  status: string;
  message?: string;
}

interface DeploymentDetail {
  id: number;
  generatorId?: number | null;
  targetHost: string;
  operation: string;
  status: string;
  error?: string | null;
  startedBy?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  steps?: DeploymentStep[] | null;
  log?: string | null;
  final: boolean;
  hostKeyType?: string | null;
  hostKeyFingerprint?: string | null;
  hostKeyHost?: string | null;
  hostKeyPort?: number | null;
}

function fmtDeployDuration(startedAt?: string | null, finishedAt?: string | null): string {
  if (!startedAt) return '—';
  const start = Date.parse(startedAt);
  const end = finishedAt ? Date.parse(finishedAt) : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return '—';
  const sec = Math.round((end - start) / 1000);
  if (sec < 60) return `${sec} с`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min} м ${rem} с` : `${min} м`;
}

export function DeploymentDetailPage(): React.ReactElement {
  const { id } = useParams<{ id: string }>();
  const qc = useQueryClient();
  const { isAdmin } = useAuth();

  const [autoScroll, setAutoScroll] = useState(true);
  const [wrapLines, setWrapLines] = useState(true);
  const terminalRef = React.useRef<HTMLPreElement | null>(null);

  const { data, isLoading, error, refetch, isFetching } = useQuery<DeploymentDetail>({
    queryKey: ['deployment', id],
    queryFn: () => apiFetch(`/api/v1/deployments/${id}`),
    refetchInterval: (q) => (q.state.status === 'error' || q.state.data?.final ? false : 2000),
    enabled: !!id,
  });

  useEffect(() => {
    if (!autoScroll || !terminalRef.current) return;
    terminalRef.current.scrollTop = terminalRef.current.scrollHeight;
  }, [data?.log, autoScroll]);

  const confirmKeyMut = useMutation({
    mutationFn: () => apiFetch(`/api/v1/deployments/${id}/confirm-host-key`, { method: 'POST' }),
    onSuccess: () => {
      toast.success('Отпечаток SSH-ключа подтверждён, операция продолжается');
      qc.invalidateQueries({ queryKey: ['deployment', id] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const lineCount = useMemo(() => {
    if (!data?.log) return 0;
    return data.log.split(/\r?\n/).length;
  }, [data?.log]);

  if (error) {
    return (
      <Card className="p-6 max-w-xl mx-auto mt-6 space-y-4">
        <div className="space-y-1">
          <div className="text-base font-semibold text-rose-700 dark:text-rose-400">
            Не удалось загрузить операцию
          </div>
          <div className="text-xs text-slate-600 dark:text-slate-400">
            {(error as Error)?.message || String(error)}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" loading={isFetching} onClick={() => void refetch()}>
            <RefreshCw className="h-3.5 w-3.5" />
            Повторить
          </Button>
          <Link to="/deployments">
            <Button variant="outline" size="sm">
              <ArrowLeft className="h-3.5 w-3.5" />
              К списку операций
            </Button>
          </Link>
        </div>
      </Card>
    );
  }

  if (isLoading || !data) return <Spinner label="Загрузка операции…" />;

  const st = deployStatusMeta(data.status);

  const handleCopyLog = () => {
    navigator.clipboard.writeText(data.log || '');
    toast.success('Журнал SSH скопирован в буфер обмена');
  };

  return (
    <div className="space-y-4">
      <PageHeader
        breadcrumbs={
          <div className="inline-flex items-center gap-1.5">
            <Link to="/generators" className="hover:text-slate-900 dark:hover:text-slate-100">
              Генераторы
            </Link>
            <span>/</span>
            <Link to="/deployments" className="hover:text-slate-900 dark:hover:text-slate-100">
              Операции с агентами
            </Link>
            <span>/</span>
            <span className="font-mono text-slate-800 dark:text-slate-200 font-medium">#{data.id}</span>
          </div>
        }
        title={`Операция #${data.id}: ${deployOpLabel(data.operation)}`}
        badge={
          <Badge variant={st.variant} dot pulse={!data.final}>
            {st.label}
          </Badge>
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" loading={isFetching} onClick={() => void refetch()}>
              <RefreshCw className="h-3.5 w-3.5" />
              Обновить
            </Button>
            {data.generatorId && (
              <Link to={`/generators/${data.generatorId}`}>
                <Button variant="outline" size="sm">
                  <Server className="h-3.5 w-3.5" />
                  Открыть генератор
                </Button>
              </Link>
            )}
          </div>
        }
      />

      {/* Компактная полоса метаданных */}
      <Card>
        <div className="grid grid-cols-2 sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-slate-100 dark:divide-[#1e283c] text-xs">
          <div className="px-4 py-2.5">
            <div className="text-[11px] uppercase tracking-wider text-slate-400">Целевой хост</div>
            <div className="mt-0.5 font-mono font-semibold text-slate-900 dark:text-slate-100">
              {data.generatorId ? (
                <Link to={`/generators/${data.generatorId}`} className="hover:text-indigo-600 dark:hover:text-indigo-400">
                  {data.targetHost}
                </Link>
              ) : (
                data.targetHost
              )}
            </div>
          </div>
          <div className="px-4 py-2.5">
            <div className="text-[11px] uppercase tracking-wider text-slate-400">Инициатор</div>
            <div className="mt-0.5 font-medium text-slate-800 dark:text-slate-200">
              {data.startedBy || 'system'}
            </div>
          </div>
          <div className="px-4 py-2.5">
            <div className="text-[11px] uppercase tracking-wider text-slate-400">Запущено</div>
            <div className="mt-0.5 font-medium text-slate-800 dark:text-slate-200 tabular-nums">
              {fmtDateTime(data.startedAt)}
            </div>
          </div>
          <div className="px-4 py-2.5">
            <div className="text-[11px] uppercase tracking-wider text-slate-400">Длительность</div>
            <div className="mt-0.5 font-mono font-medium text-slate-800 dark:text-slate-200 tabular-nums">
              {fmtDeployDuration(data.startedAt, data.finishedAt)}
              {data.finishedAt && (
                <span className="ml-1.5 font-sans text-[11px] text-slate-400">
                  (до {fmtDateTime(data.finishedAt)})
                </span>
              )}
            </div>
          </div>
        </div>
      </Card>

      {/* Баннер подтверждения SSH-ключа хоста */}
      {data.status === 'WAITING_HOST_KEY' && (
        <div className="rounded-xl border border-amber-300 bg-amber-50/90 px-4 py-3.5 dark:border-amber-500/40 dark:bg-amber-500/10">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-start gap-3 min-w-0">
              <ShieldAlert className="h-5 w-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <div className="min-w-0">
                <div className="text-sm font-semibold text-amber-950 dark:text-amber-100">
                  Требуется подтверждение SSH-ключа хоста{' '}
                  <span className="font-mono">
                    {data.hostKeyHost}:{data.hostKeyPort || 22}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-amber-900 dark:text-amber-200 font-mono break-all">
                  <span>Тип: {data.hostKeyType || 'SSH'}</span>
                  <span>·</span>
                  <span>SHA256: {data.hostKeyFingerprint}</span>
                  {data.hostKeyFingerprint && (
                    <button
                      type="button"
                      onClick={() => {
                        navigator.clipboard.writeText(data.hostKeyFingerprint || '');
                        toast.success('Отпечаток ключа скопирован');
                      }}
                      className="inline-flex items-center gap-1 rounded bg-amber-200/70 px-1.5 py-0.5 text-[10px] font-sans font-semibold text-amber-950 hover:bg-amber-200 dark:bg-amber-500/25 dark:text-amber-100 cursor-pointer"
                    >
                      <Clipboard className="h-3 w-3" />
                      Копировать
                    </button>
                  )}
                </div>
              </div>
            </div>
            {isAdmin && (
              <Button
                variant="warning"
                size="sm"
                loading={confirmKeyMut.isPending}
                onClick={() => confirmKeyMut.mutate()}
              >
                Доверять ключу и продолжить
              </Button>
            )}
          </div>
        </div>
      )}

      {data.error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-medium text-rose-800 dark:border-rose-500/35 dark:bg-rose-500/10 dark:text-rose-200">
          {data.error}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* Этапы выполнения */}
        <Card className="lg:col-span-4">
          <CardHeader>
            <span className="font-semibold text-sm text-slate-900 dark:text-slate-100">Этапы выполнения</span>
            {data.steps && data.steps.length > 0 && (
              <span className="text-xs text-slate-500 tabular-nums">
                {data.steps.filter((s) => s.status === 'DONE' || s.status === 'SUCCEEDED').length}/{data.steps.length}
              </span>
            )}
          </CardHeader>
          <CardBody className="space-y-2.5">
            {!data.steps || data.steps.length === 0 ? (
              <div className="text-xs text-slate-400">Ожидание запуска сценария SSH…</div>
            ) : (
              data.steps.map((s, idx) => (
                <div key={idx} className="flex items-start gap-2.5 text-xs">
                  {s.status === 'DONE' || s.status === 'SUCCEEDED' ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-500 shrink-0 mt-0.5" />
                  ) : s.status === 'RUNNING' ? (
                    <Loader2 className="h-4 w-4 text-indigo-500 animate-spin shrink-0 mt-0.5" />
                  ) : s.status === 'FAILED' ? (
                    <XCircle className="h-4 w-4 text-rose-500 shrink-0 mt-0.5" />
                  ) : (
                    <Circle className="h-4 w-4 text-slate-300 dark:text-slate-600 shrink-0 mt-0.5" />
                  )}
                  <div className="min-w-0">
                    <div className="font-medium text-slate-800 dark:text-slate-100">{s.name}</div>
                    {s.message && (
                      <div className="text-slate-500 dark:text-slate-400 break-words mt-0.5 font-mono text-[11px]">
                        {s.message}
                      </div>
                    )}
                  </div>
                </div>
              ))
            )}
          </CardBody>
        </Card>

        {/* Тёмная терминальная панель вывода SSH */}
        <div className="lg:col-span-8 rounded-xl border border-slate-800 bg-[#0b0f18] text-slate-200 overflow-hidden shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1e283c] bg-[#101624] px-3.5 py-2 font-mono text-xs">
            <div className="flex items-center gap-2 min-w-0">
              <Terminal className="h-3.5 w-3.5 text-indigo-400 shrink-0" />
              <span className="font-semibold text-slate-200 truncate">ssh://{data.targetHost}</span>
              {!data.final && (
                <span className="inline-flex items-center gap-1.5 rounded bg-indigo-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-300">
                  <StatusDot tone="info" pulse className="h-1.5 w-1.5" />
                  LIVE
                </span>
              )}
              {lineCount > 0 && (
                <span className="text-[11px] text-slate-500 tabular-nums">{lineCount} стр.</span>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setAutoScroll((v) => !v)}
                title="Автопрокрутка к новым строкам"
                className={cn(
                  'inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-sans font-medium transition-colors cursor-pointer',
                  autoScroll
                    ? 'border-indigo-500/50 bg-indigo-500/20 text-indigo-200'
                    : 'border-[#25324a] bg-[#151d2c] text-slate-400 hover:text-slate-200'
                )}
              >
                <ArrowDownToLine className="h-3 w-3" />
                Автоскролл
              </button>
              <button
                type="button"
                onClick={() => setWrapLines((v) => !v)}
                title={wrapLines ? 'Перенос строк включён' : 'Перенос строк выключен'}
                className={cn(
                  'inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-sans font-medium transition-colors cursor-pointer',
                  wrapLines
                    ? 'border-[#31405e] bg-[#1c263a] text-slate-100'
                    : 'border-[#25324a] bg-[#151d2c] text-slate-400 hover:text-slate-200'
                )}
              >
                <WrapText className="h-3 w-3" />
                Перенос
              </button>
              <button
                type="button"
                disabled={!data.log}
                onClick={handleCopyLog}
                title="Копировать весь журнал"
                className="inline-flex items-center gap-1 rounded-md border border-[#25324a] bg-[#151d2c] px-2 py-1 text-[11px] font-sans font-medium text-slate-300 hover:bg-[#1e283d] hover:text-white disabled:opacity-40 cursor-pointer"
              >
                <Clipboard className="h-3 w-3" />
                Копировать
              </button>
            </div>
          </div>

          <pre
            ref={terminalRef}
            onScroll={() => {
              const el = terminalRef.current;
              if (!el) return;
              const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 32;
              if (!atBottom && autoScroll && !data.final) {
                setAutoScroll(false);
              }
            }}
            className={cn(
              'm-0 min-h-[340px] max-h-[68vh] overflow-auto p-4 font-mono text-xs leading-relaxed text-slate-200 tabular-nums',
              wrapLines ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'
            )}
          >
            {data.log || 'Подключение к удалённому хосту…'}
          </pre>
        </div>
      </div>
    </div>
  );
}
