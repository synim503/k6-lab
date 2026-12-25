import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Check, ChevronLeft, ChevronRight, Copy, FileSearch, RotateCcw, Search, X } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/lib/api';
import { copyToClipboard, fmtDateTime } from '@/lib/utils';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  Modal,
  PageHeader,
  Select,
  Spinner,
} from '@/components/ui/primitives';

interface AuditLogItem {
  id: number;
  ts: string;
  username?: string | null;
  action: string;
  entityType?: string | null;
  entityId?: string | null;
  details?: Record<string, any> | null;
  ip?: string | null;
}

interface AuditResponse {
  items: AuditLogItem[];
  page: number;
  totalPages: number;
  totalElements: number;
  users?: string[];
  actions?: string[];
  entityTypes?: string[];
}

function auditActionVariant(action: string) {
  const upper = action.toUpperCase();
  if (upper.includes('DELETE') || upper.includes('REVOKE') || upper.includes('STOP') || upper.includes('FAIL')) {
    return 'danger' as const;
  }
  if (upper.includes('CREATE') || upper.includes('START') || upper.includes('UPLOAD') || upper.includes('RESTORE')) {
    return 'success' as const;
  }
  if (upper.includes('LOGIN') || upper.includes('AUTH') || upper.includes('TOKEN')) {
    return 'info' as const;
  }
  if (upper.includes('UPDATE') || upper.includes('EDIT') || upper.includes('REGEN') || upper.includes('RESET')) {
    return 'warning' as const;
  }
  return 'neutral' as const;
}

interface DecoratedAuditRow {
  item: AuditLogItem;
  userLabel: string;
  entityLabel: string;
  formattedTs: string;
  actionVariant: ReturnType<typeof auditActionVariant>;
  detailsPreview: string | null;
}

interface AuditTableRowProps {
  row: DecoratedAuditRow;
  onQuickSearch: (val: string) => void;
  onInspect: (item: AuditLogItem) => void;
}

const AuditTableRow = memo(function AuditTableRow({ row, onQuickSearch, onInspect }: AuditTableRowProps) {
  const { item: a, userLabel, entityLabel, formattedTs, actionVariant, detailsPreview } = row;
  return (
    <tr className="cv-row hover:bg-slate-50/70 dark:hover:bg-[#161f33]/70 transition-colors">
      <td className="px-4 py-2.5 font-mono text-slate-500 dark:text-slate-400 tabular-nums whitespace-nowrap">
        {formattedTs}
      </td>
      <td className="px-3 py-2.5 whitespace-nowrap">
        <button
          type="button"
          onClick={() => onQuickSearch(userLabel)}
          className="font-mono font-medium text-slate-900 hover:text-indigo-600 dark:text-slate-100 dark:hover:text-indigo-400 cursor-pointer"
          title={`Искать действия ${userLabel}`}
        >
          {userLabel}
        </button>
      </td>
      <td className="px-3 py-2.5 whitespace-nowrap">
        <button
          type="button"
          onClick={() => onQuickSearch(a.action)}
          className="cursor-pointer"
          title={`Искать ${a.action}`}
        >
          <Badge variant={actionVariant} className="font-mono">
            {a.action}
          </Badge>
        </button>
      </td>
      <td className="px-3 py-2.5 font-mono text-slate-600 dark:text-slate-300 whitespace-nowrap">
        {entityLabel}
      </td>
      <td className="px-3 py-2.5 font-mono text-slate-500 dark:text-slate-400 tabular-nums whitespace-nowrap">
        {a.ip || '—'}
      </td>
      <td className="px-4 py-2.5">
        {detailsPreview !== null ? (
          <button
            type="button"
            onClick={() => onInspect(a)}
            className="max-w-xs truncate rounded border border-slate-200/80 bg-slate-50 px-2 py-0.5 font-mono text-[11px] text-indigo-700 hover:border-indigo-300 dark:border-[#243047] dark:bg-[#0b0f18] dark:text-indigo-300 dark:hover:border-indigo-500/50 block text-left cursor-pointer"
          >
            {detailsPreview}
          </button>
        ) : (
          <span className="text-slate-400 dark:text-slate-500">—</span>
        )}
      </td>
    </tr>
  );
});

export function AuditPage() {
  const [inputQ, setInputQ] = useState('');
  const [q, setQ] = useState('');
  const [userFilter, setUserFilter] = useState('ALL');
  const [actionFilter, setActionFilter] = useState('ALL');
  const [entityFilter, setEntityFilter] = useState('ALL');
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<AuditLogItem | null>(null);
  const [copiedJson, setCopiedJson] = useState(false);

  const seenUsersRef = useRef<Set<string>>(new Set());
  const seenActionsRef = useRef<Set<string>>(new Set());
  const seenEntitiesRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const t = setTimeout(() => {
      setQ((prev) => {
        if (prev === inputQ) return prev;
        setPage(0);
        return inputQ;
      });
    }, 300);
    return () => clearTimeout(t);
  }, [inputQ]);

  const { data, isLoading } = useQuery<AuditResponse>({
    queryKey: ['audit', page, q, userFilter, actionFilter, entityFilter],
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) => {
      const sp = new URLSearchParams({ page: String(page) });
      if (q.trim()) sp.set('q', q.trim());
      if (userFilter !== 'ALL') sp.set('username', userFilter);
      if (actionFilter !== 'ALL') sp.set('action', actionFilter);
      if (entityFilter !== 'ALL') sp.set('entityType', entityFilter);
      return apiFetch(`/api/v1/audit?${sp.toString()}`, { signal });
    },
  });

  const items = data?.items || [];

  const userOptions = useMemo(() => {
    const set = seenUsersRef.current;
    for (const a of items) set.add(a.username || 'system');
    if (Array.isArray(data?.users)) {
      for (const u of data.users) if (u) set.add(u);
    }
    if (userFilter !== 'ALL') set.add(userFilter);
    return Array.from(set).sort();
  }, [items, data?.users, userFilter]);

  const actionOptions = useMemo(() => {
    const set = seenActionsRef.current;
    for (const a of items) if (a.action) set.add(a.action);
    if (Array.isArray(data?.actions)) {
      for (const act of data.actions) if (act) set.add(act);
    }
    if (actionFilter !== 'ALL') set.add(actionFilter);
    return Array.from(set).sort();
  }, [items, data?.actions, actionFilter]);

  const entityOptions = useMemo(() => {
    const set = seenEntitiesRef.current;
    for (const a of items) if (a.entityType) set.add(a.entityType);
    if (Array.isArray(data?.entityTypes)) {
      for (const ent of data.entityTypes) if (ent) set.add(ent);
    }
    if (entityFilter !== 'ALL') set.add(entityFilter);
    return Array.from(set).sort();
  }, [items, data?.entityTypes, entityFilter]);

  const decoratedItems = useMemo<DecoratedAuditRow[]>(
    () =>
      items.map((a) => {
        const hasDetails = Boolean(a.details && Object.keys(a.details).length > 0);
        let detailsPreview: string | null = null;
        if (hasDetails) {
          const raw = JSON.stringify(a.details);
          detailsPreview = raw.length > 200 ? `${raw.slice(0, 200)}…` : raw;
        }
        return {
          item: a,
          userLabel: a.username || 'system',
          entityLabel: a.entityType ? `${a.entityType}${a.entityId ? ` #${a.entityId}` : ''}` : '—',
          formattedTs: fmtDateTime(a.ts),
          actionVariant: auditActionVariant(a.action),
          detailsPreview,
        };
      }),
    [items]
  );

  const hasFilters =
    inputQ.trim() !== '' || userFilter !== 'ALL' || actionFilter !== 'ALL' || entityFilter !== 'ALL';

  const resetFilters = () => {
    setInputQ('');
    setQ('');
    setUserFilter('ALL');
    setActionFilter('ALL');
    setEntityFilter('ALL');
    setPage(0);
  };

  const handleQuickSearch = useCallback((val: string) => {
    setInputQ(val);
  }, []);

  const handleInspectRow = useCallback((item: AuditLogItem) => {
    setCopiedJson(false);
    setSelected(item);
  }, []);

  const handleCopyJson = async () => {
    if (!selected?.details) return;
    const json = JSON.stringify(selected.details, null, 2);
    const ok = await copyToClipboard(json);
    if (ok) {
      setCopiedJson(true);
      toast.success('JSON деталей скопирован');
      setTimeout(() => setCopiedJson(false), 1800);
    } else {
      toast.error('Не удалось скопировать JSON');
    }
  };

  if (isLoading && !data) return <Spinner label="Загрузка журнала аудита…" />;

  return (
    <div className="space-y-4">
      <PageHeader
        title="Журнал аудита"
        badge={<Badge variant="neutral">{data?.totalElements ?? 0} записей</Badge>}
      />

      {/* Однострочная панель поиска и фильтрации */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-2.5 items-center">
        <div className="relative lg:col-span-5">
          <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <Input
            value={inputQ}
            onChange={(e) => setInputQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && inputQ) {
                e.preventDefault();
                e.stopPropagation();
                setInputQ('');
                setQ('');
                setPage(0);
              }
            }}
            placeholder="Поиск по пользователю, действию, объекту, IP…"
            className="h-8 pl-8 pr-7 text-xs"
          />
          {inputQ && (
            <button
              type="button"
              onClick={() => {
                setInputQ('');
                setQ('');
                setPage(0);
              }}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-[#1e283d] dark:hover:text-slate-200 cursor-pointer"
              title="Очистить поиск (Esc)"
              aria-label="Очистить поиск"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        <div className="lg:col-span-2">
          <Select
            value={userFilter}
            onChange={(e) => {
              setUserFilter(e.target.value);
              setPage(0);
            }}
            className="h-8 text-xs py-1"
          >
            <option value="ALL">Все пользователи</option>
            {userOptions.map((u) => (
              <option key={u} value={u}>
                {u}
              </option>
            ))}
          </Select>
        </div>
        <div className="lg:col-span-2">
          <Select
            value={actionFilter}
            onChange={(e) => {
              setActionFilter(e.target.value);
              setPage(0);
            }}
            className="h-8 text-xs py-1"
          >
            <option value="ALL">Все действия</option>
            {actionOptions.map((act) => (
              <option key={act} value={act}>
                {act}
              </option>
            ))}
          </Select>
        </div>
        <div className="lg:col-span-2">
          <Select
            value={entityFilter}
            onChange={(e) => {
              setEntityFilter(e.target.value);
              setPage(0);
            }}
            className="h-8 text-xs py-1"
          >
            <option value="ALL">Все объекты</option>
            {entityOptions.map((ent) => (
              <option key={ent} value={ent}>
                {ent}
              </option>
            ))}
          </Select>
        </div>
        <div className="lg:col-span-1 flex justify-end">
          <Button
            variant="outline"
            size="sm"
            disabled={!hasFilters}
            onClick={resetFilters}
            className="h-8 w-full lg:w-auto"
            title="Сбросить фильтры"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span className="lg:hidden">Сбросить</span>
          </Button>
        </div>
      </div>

      <Card className="overflow-hidden">
        {decoratedItems.length === 0 ? (
          <EmptyState
            icon={<FileSearch className="h-5 w-5" />}
            title={hasFilters ? 'Ничего не найдено по фильтру' : 'Записей аудита пока нет'}
            description={hasFilters ? 'Попробуйте ослабить или сбросить параметры фильтрации.' : undefined}
            action={
              hasFilters ? (
                <Button variant="outline" size="xs" onClick={resetFilters}>
                  Сбросить фильтры
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="border-b border-slate-200/90 bg-slate-50/80 text-[11px] uppercase tracking-wider text-slate-500 dark:border-[#232e44] dark:bg-[#151d2e] dark:text-slate-400">
                <tr>
                  <th className="px-4 py-2.5 text-left font-semibold">Время</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Пользователь</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Действие</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Объект</th>
                  <th className="px-3 py-2.5 text-left font-semibold">IP-адрес</th>
                  <th className="px-4 py-2.5 text-left font-semibold">Детали</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                {decoratedItems.map((row) => (
                  <AuditTableRow
                    key={row.item.id}
                    row={row}
                    onQuickSearch={handleQuickSearch}
                    onInspect={handleInspectRow}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {(data?.totalPages ?? 0) > 1 && (
        <div className="flex items-center justify-between text-xs text-slate-600 dark:text-slate-400 tabular-nums">
          <span>
            Страница {(data?.page ?? 0) + 1} из {data?.totalPages}
          </span>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="xs"
              disabled={page <= 0}
              onClick={() => setPage((p) => Math.max(0, p - 1))}
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              Назад
            </Button>
            <Button
              variant="outline"
              size="xs"
              disabled={page + 1 >= (data?.totalPages ?? 1)}
              onClick={() => setPage((p) => p + 1)}
            >
              Вперёд
              <ChevronRight className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      )}

      {selected && (
        <Modal
          open={true}
          onClose={() => setSelected(null)}
          title={`Запись аудита #${selected.id || ''}`}
          footer={
            selected.details ? (
              <>
                <Button variant="outline" size="sm" onClick={() => void handleCopyJson()}>
                  {copiedJson ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                  {copiedJson ? 'Скопировано' : 'Копировать JSON'}
                </Button>
                <Button size="sm" onClick={() => setSelected(null)}>
                  Закрыть
                </Button>
              </>
            ) : undefined
          }
        >
          <div className="space-y-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200/90 bg-slate-50 px-3 py-2 dark:border-[#243047] dark:bg-[#0b0f18]">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                  {selected.username || 'system'}
                </span>
                <Badge variant={auditActionVariant(selected.action)} className="font-mono">
                  {selected.action}
                </Badge>
                {selected.entityType && (
                  <code className="font-mono text-slate-600 dark:text-slate-300">
                    {selected.entityType}
                    {selected.entityId ? ` #${selected.entityId}` : ''}
                  </code>
                )}
              </div>
              <span className="font-mono text-slate-500 dark:text-slate-400 tabular-nums">
                {fmtDateTime(selected.ts)}
                {selected.ip ? ` · ${selected.ip}` : ''}
              </span>
            </div>
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  JSON деталей события
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopyJson()}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-600 hover:underline dark:text-indigo-400 cursor-pointer"
                >
                  {copiedJson ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-500" />
                      <span className="text-emerald-600 dark:text-emerald-400">Скопировано</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" />
                      <span>Копировать JSON</span>
                    </>
                  )}
                </button>
              </div>
              <pre className="rounded-lg border border-slate-200/90 bg-slate-50 p-3 font-mono text-xs text-slate-900 overflow-x-auto leading-relaxed dark:border-[#243047] dark:bg-[#0b0f18] dark:text-slate-100">
                {JSON.stringify(selected.details, null, 2)}
              </pre>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
