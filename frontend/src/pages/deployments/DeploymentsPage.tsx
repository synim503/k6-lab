import React, { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Activity, ArrowLeft, Search, ShieldAlert } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { deployOpLabel, deployStatusMeta, fmtDateTime } from '@/lib/utils';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  PageHeader,
  SegmentedControl,
  Spinner,
} from '@/components/ui/primitives';

interface DeploymentItem {
  id: number;
  generatorId?: number | null;
  targetHost: string;
  operation: string;
  status: string;
  error?: string | null;
  startedBy?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
}

type StatusBucket = 'ALL' | 'ACTIVE' | 'SUCCEEDED' | 'FAILED';

function classifyStatus(raw?: string | null): Exclude<StatusBucket, 'ALL'> {
  const st = String(raw || '').toUpperCase();
  if (['RUNNING', 'PENDING', 'WAITING_HOST_KEY', 'QUEUED'].includes(st)) return 'ACTIVE';
  if (['SUCCEEDED', 'DONE', 'SUCCESS'].includes(st)) return 'SUCCEEDED';
  return 'FAILED';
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

export function DeploymentsPage(): React.ReactElement {
  const [search, setSearch] = React.useState('');
  const [statusFilter, setStatusFilter] = React.useState<StatusBucket>('ALL');

  const { data, isLoading } = useQuery<{ items: DeploymentItem[] }>({
    queryKey: ['deployments'],
    queryFn: () => apiFetch('/api/v1/deployments'),
    refetchInterval: (q) => {
      const list = q.state.data?.items || [];
      const hasActive = list.some((d) => classifyStatus(d.status) === 'ACTIVE');
      return hasActive ? 3000 : false;
    },
    refetchIntervalInBackground: false,
  });

  const allItems = data?.items || [];

  const counts = useMemo(() => {
    let active = 0;
    let succeeded = 0;
    let failed = 0;
    for (const d of allItems) {
      const b = classifyStatus(d.status);
      if (b === 'ACTIVE') active++;
      else if (b === 'SUCCEEDED') succeeded++;
      else failed++;
    }
    return { total: allItems.length, active, succeeded, failed };
  }, [allItems]);

  const items = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allItems.filter((d) => {
      if (statusFilter !== 'ALL' && classifyStatus(d.status) !== statusFilter) return false;
      if (!q) return true;
      return `${d.id} ${d.targetHost} ${d.operation} ${deployOpLabel(d.operation)} ${d.status} ${d.startedBy || ''}`
        .toLowerCase()
        .includes(q);
    });
  }, [allItems, statusFilter, search]);

  if (isLoading && !data) return <Spinner label="Загрузка операций…" />;

  return (
    <div className="space-y-4">
      <PageHeader
        breadcrumbs={
          <div className="inline-flex items-center gap-1.5">
            <Link to="/generators" className="hover:text-slate-900 dark:hover:text-slate-100">
              Генераторы
            </Link>
            <span>/</span>
            <span className="text-slate-800 dark:text-slate-200 font-medium">Операции с агентами</span>
          </div>
        }
        title="Операции с агентами"
        badge={
          counts.active > 0 ? (
            <Badge variant="info" dot pulse>
              Выполняется: {counts.active}
            </Badge>
          ) : (
            <Badge variant="neutral">{counts.total} записей</Badge>
          )
        }
        actions={
          <Link to="/generators">
            <Button variant="outline" size="sm">
              <ArrowLeft className="h-3.5 w-3.5" />
              К генераторам
            </Button>
          </Link>
        }
      />

      {/* Панель фильтрации */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <SegmentedControl<StatusBucket>
          size="xs"
          value={statusFilter}
          onChange={setStatusFilter}
          options={[
            { value: 'ALL', label: 'Все', count: counts.total },
            { value: 'ACTIVE', label: 'Выполняются', count: counts.active },
            { value: 'SUCCEEDED', label: 'Успешные', count: counts.succeeded },
            { value: 'FAILED', label: 'С ошибками', count: counts.failed },
          ]}
        />

        <div className="relative w-64">
          <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Поиск по ID, хосту, операции…"
            className="pl-8 h-8 text-xs"
          />
        </div>
      </div>

      <Card className="overflow-hidden">
        {items.length === 0 ? (
          <EmptyState
            icon={<Activity className="h-5 w-5" />}
            title="Операций не найдено"
            description="Здесь отображаются SSH-задачи установки, обновления, перезапуска и удаления агентов."
            action={
              statusFilter !== 'ALL' || search.trim() ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setStatusFilter('ALL');
                    setSearch('');
                  }}
                >
                  Сбросить фильтры
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="border-b border-slate-200 bg-slate-50/80 text-[11px] uppercase tracking-wider text-slate-500 dark:border-[#1e283c] dark:bg-[#0e1420] dark:text-slate-400">
                <tr>
                  <th className="px-4 py-2.5 text-left font-semibold">ID</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Хост</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Операция</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Статус</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Инициатор</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Начало</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Длит.</th>
                  <th className="px-4 py-2.5 text-left font-semibold">Детали / Ошибка</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                {items.map((d) => {
                  const st = deployStatusMeta(d.status);
                  const isActive = classifyStatus(d.status) === 'ACTIVE';
                  const waitingKey = d.status === 'WAITING_HOST_KEY';
                  return (
                    <tr
                      key={d.id}
                      className="hover:bg-slate-50/70 dark:hover:bg-[#151d2c]/70 transition-colors"
                    >
                      <td className="px-4 py-2.5 font-mono text-xs tabular-nums">
                        <Link
                          to={`/deployments/${d.id}`}
                          className="font-semibold text-indigo-600 hover:underline dark:text-indigo-400"
                        >
                          #{d.id}
                        </Link>
                      </td>
                      <td className="px-3 py-2.5 font-mono text-xs text-slate-800 dark:text-slate-200">
                        {d.generatorId ? (
                          <Link
                            to={`/generators/${d.generatorId}`}
                            className="hover:text-indigo-600 dark:hover:text-indigo-400"
                          >
                            {d.targetHost}
                          </Link>
                        ) : (
                          d.targetHost
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-xs font-medium text-slate-800 dark:text-slate-200">
                        {deployOpLabel(d.operation)}
                      </td>
                      <td className="px-3 py-2.5">
                        <Badge variant={st.variant} dot pulse={isActive}>
                          {st.label}
                        </Badge>
                      </td>
                      <td className="px-3 py-2.5 text-xs text-slate-600 dark:text-slate-400">
                        {d.startedBy || '—'}
                      </td>
                      <td className="px-3 py-2.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums whitespace-nowrap">
                        {fmtDateTime(d.startedAt)}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-xs text-slate-500 dark:text-slate-400 tabular-nums whitespace-nowrap">
                        {fmtDeployDuration(d.startedAt, d.finishedAt)}
                      </td>
                      <td className="px-4 py-2.5 text-xs max-w-sm">
                        {waitingKey ? (
                          <Link
                            to={`/deployments/${d.id}`}
                            className="inline-flex items-center gap-1 font-medium text-amber-700 hover:underline dark:text-amber-300"
                          >
                            <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                            Подтвердите SSH-ключ хоста →
                          </Link>
                        ) : (
                          <span className="text-rose-600 dark:text-rose-400 truncate block">
                            {d.error || ''}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
