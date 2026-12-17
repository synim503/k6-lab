import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, Folder, Layers, RefreshCw, Replace, Search, Send, X } from 'lucide-react';
import { Badge, Button, Input, Modal } from '@/components/ui/primitives';
import { cn, naturalCompare, sortProfilesSmart } from '@/lib/utils';

export type BasePushSectionKey = 'sla' | 'env' | 'stop' | 'warmup' | 'data' | 'generators';
export type BasePushSyncMode = 'MERGE' | 'REPLACE';

export interface BasePushSectionsState {
  sla: boolean;
  env: boolean;
  stop: boolean;
  warmup: boolean;
  data: boolean;
  generators: boolean;
}

export interface BasePushProfileItem {
  id: number;
  name: string;
  folder?: string;
  data?: any;
}

export interface BasePushSummary {
  envCount: number;
  customChecksCount: number;
}

interface BasePushModalProps {
  open: boolean;
  onClose: () => void;
  profiles: BasePushProfileItem[];
  initialSections: BasePushSectionsState;
  baseSummary?: BasePushSummary;
  loading?: boolean;
  onSubmit: (params: {
    sections: BasePushSectionsState;
    mode: BasePushSyncMode;
    targetProfileIds: number[] | null;
  }) => Promise<void> | void;
}

const SECTION_META: { key: BasePushSectionKey; label: string; short: string }[] = [
  { key: 'sla', label: 'SLA операций (p90/p95/p99, % ошибок)', short: 'SLA операций' },
  { key: 'env', label: 'Переменные окружения и секреты', short: 'Переменные (env)' },
  { key: 'stop', label: 'Автостоп и метрики SLA Prometheus', short: 'Автостоп и PromQL' },
  { key: 'warmup', label: 'Общий прогрев', short: 'Прогрев' },
  { key: 'data', label: 'Тестовые данные (CSV)', short: 'CSV данные' },
  { key: 'generators', label: 'Число генераторов', short: 'Генераторы' },
];

export function BasePushModal({
  open,
  onClose,
  profiles,
  initialSections,
  baseSummary,
  loading = false,
  onSubmit,
}: BasePushModalProps) {
  const [sections, setSections] = useState<BasePushSectionsState>(initialSections);
  const [mode, setMode] = useState<BasePushSyncMode>('MERGE');
  const [targetScope, setTargetScope] = useState<'ALL' | 'SELECTED'>('ALL');
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [folderFilter, setFolderFilter] = useState<string>('__ALL__');
  const [search, setSearch] = useState<string>('');
  const lastClickedIdxRef = useRef<number | null>(null);
  const wasOpenRef = useRef<boolean>(false);

  const sortedProfiles = useMemo(() => sortProfilesSmart(profiles || []), [profiles]);

  useEffect(() => {
    const validSet = new Set(sortedProfiles.map((p) => p.id));
    setSelectedIds((prev) => {
      let changed = false;
      const next = new Set<number>();
      for (const pid of prev) {
        if (validSet.has(pid)) next.add(pid);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [sortedProfiles]);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setSections(initialSections);
      const checkedKeys = SECTION_META.filter((m) => initialSections[m.key]).map((m) => m.key);
      const onlyEmptyStop =
        checkedKeys.length === 1 &&
        checkedKeys[0] === 'stop' &&
        baseSummary != null &&
        baseSummary.customChecksCount === 0;
      const onlyEmptyEnv =
        checkedKeys.length === 1 &&
        checkedKeys[0] === 'env' &&
        baseSummary != null &&
        baseSummary.envCount === 0;
      setMode(onlyEmptyStop || onlyEmptyEnv ? 'REPLACE' : 'MERGE');
      setTargetScope('ALL');
      setFolderFilter('__ALL__');
      setSearch('');
      lastClickedIdxRef.current = null;
    }
    wasOpenRef.current = open;
  }, [open, initialSections, baseSummary]);

  const folderStats = useMemo(() => {
    const counts = new Map<string, number>();
    let rootCount = 0;
    for (const p of sortedProfiles) {
      const f = (p.folder || '').trim();
      if (!f) rootCount += 1;
      else counts.set(f, (counts.get(f) || 0) + 1);
    }
    const folders = Array.from(counts.entries())
      .sort((a, b) => naturalCompare(a[0], b[0]))
      .map(([name, count]) => ({ name, count }));
    return { rootCount, folders };
  }, [sortedProfiles]);

  const visibleProfiles = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sortedProfiles.filter((p) => {
      const f = (p.folder || '').trim();
      if (folderFilter === '__ROOT__' && f !== '') return false;
      if (folderFilter !== '__ALL__' && folderFilter !== '__ROOT__' && f !== folderFilter) return false;
      if (!q) return true;
      return p.name.toLowerCase().includes(q) || f.toLowerCase().includes(q);
    });
  }, [sortedProfiles, folderFilter, search]);

  const activeSectionKeys = useMemo(
    () => SECTION_META.filter((m) => sections[m.key]).map((m) => m.key),
    [sections]
  );

  const mergeHint = useMemo(() => {
    const parts: string[] = [];
    if (sections.env) {
      parts.push('переменные: добавит новые ключи и обновит совпадающие, не трогая уникальные переменные профиля');
    }
    if (sections.sla) {
      parts.push('SLA операций: обновит пороги у совпадающих операций, сохранив настройки остальных сценариев');
    }
    if (sections.stop) {
      parts.push('автостоп и PromQL: обновит пороги и добавит/перезапишет правила PromQL по названию, сохранив уникальные правила профиля');
    }
    if (sections.data) {
      parts.push('CSV: обновит совпадающие файлы данных, сохранив остальные');
    }
    if (parts.length === 0) {
      return 'Применит выбранные параметры поверх текущих настроек целевых профилей.';
    }
    return parts.join('; ') + '.';
  }, [sections]);

  const replaceHint = useMemo(() => {
    const parts: string[] = [];
    if (sections.env) parts.push('удалит из профилей все лишние переменные, которых нет в базовом профиле');
    if (sections.stop) parts.push('полностью заменит список правил PromQL и автостопа копией из базы');
    if (sections.sla) parts.push('приведёт SLA всех операций профиля строго к базовому профилю');
    if (parts.length === 0) {
      return 'Полностью перезапишет выбранные разделы значениями из базового профиля.';
    }
    return 'Полная замена: ' + parts.join('; ') + '.';
  }, [sections]);

  const toggleProfile = (id: number, idx: number, shiftKey: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      const willCheck = !next.has(id);
      if (shiftKey && lastClickedIdxRef.current !== null && lastClickedIdxRef.current !== idx) {
        const lo = Math.min(lastClickedIdxRef.current, idx);
        const hi = Math.max(lastClickedIdxRef.current, idx);
        for (let i = lo; i <= hi; i += 1) {
          const pid = visibleProfiles[i]?.id;
          if (pid != null) {
            if (willCheck) next.add(pid);
            else next.delete(pid);
          }
        }
      } else {
        if (willCheck) next.add(id);
        else next.delete(id);
      }
      lastClickedIdxRef.current = idx;
      return next;
    });
  };

  const toggleFolderAll = (folderName: string) => {
    const inFolder = sortedProfiles.filter((p) => (p.folder || '').trim() === folderName);
    if (inFolder.length === 0) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      const allChecked = inFolder.every((p) => next.has(p.id));
      for (const p of inFolder) {
        if (allChecked) next.delete(p.id);
        else next.add(p.id);
      }
      return next;
    });
  };

  const canSubmit =
    activeSectionKeys.length > 0 &&
    sortedProfiles.length > 0 &&
    (targetScope === 'ALL' || selectedIds.size > 0);

  const targetCount = targetScope === 'ALL' ? sortedProfiles.length : selectedIds.size;

  const modalTitle = useMemo(() => {
    if (activeSectionKeys.length === 1) {
      const one = SECTION_META.find((s) => s.key === activeSectionKeys[0]);
      if (one) return `Отправить «${one.short}» из базового профиля`;
    }
    return 'Отправить параметры базового профиля';
  }, [activeSectionKeys]);

  return (
    <Modal
      open={open}
      onClose={onClose}
      maxWidth="max-w-3xl"
      title={
        <div className="flex items-center gap-2">
          <Send className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
          <span>{modalTitle}</span>
        </div>
      }
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2 w-full">
          <span className="text-xs text-slate-500 dark:text-slate-400">
            Базовый профиль будет автоматически сохранён перед отправкой
          </span>
          <div className="flex items-center gap-2 ml-auto">
            <Button variant="outline" size="sm" onClick={onClose} disabled={loading}>
              Отмена
            </Button>
            <Button
              size="sm"
              loading={loading}
              disabled={!canSubmit}
              onClick={() =>
                onSubmit({
                  sections,
                  mode,
                  targetProfileIds: targetScope === 'ALL' ? null : Array.from(selectedIds),
                })
              }
            >
              <Send className="h-3.5 w-3.5" />
              {targetScope === 'ALL'
                ? `Отправить во все профили (${sortedProfiles.length})`
                : `Отправить в выбранные (${targetCount})`}
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-4 text-xs">
        {/* 1. Что отправляем */}
        <div className="space-y-2">
          <div className="font-semibold text-slate-800 dark:text-slate-100">
            1. Какие разделы отправить
          </div>
          <div className="flex flex-wrap gap-1.5">
            {SECTION_META.map((sec) => {
              const checked = sections[sec.key];
              return (
                <button
                  key={sec.key}
                  type="button"
                  onClick={() => setSections((prev) => ({ ...prev, [sec.key]: !prev[sec.key] }))}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer',
                    checked
                      ? 'border-indigo-600 bg-indigo-600 text-white dark:border-indigo-400 dark:bg-indigo-500'
                      : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50 dark:border-[#364566] dark:bg-[#1a2336] dark:text-slate-200 dark:hover:bg-[#232f48]'
                  )}
                >
                  <span
                    className={cn(
                      'h-3.5 w-3.5 rounded-sm flex items-center justify-center border',
                      checked
                        ? 'border-white/80 bg-white/20 text-white'
                        : 'border-slate-300 dark:border-slate-500'
                    )}
                  >
                    {checked && <Check className="h-2.5 w-2.5" />}
                  </span>
                  <span>{sec.short}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* 2. Режим записи: Добавить с перезаписью vs Заменить полностью */}
        <div className="space-y-2">
          <div className="font-semibold text-slate-800 dark:text-slate-100">
            2. Режим обновления настроек в профилях
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() => setMode('MERGE')}
              className={cn(
                'text-left rounded-xl border p-3 transition-all cursor-pointer space-y-1',
                mode === 'MERGE'
                  ? 'border-indigo-600 bg-indigo-50/70 ring-2 ring-indigo-500/20 dark:border-indigo-400 dark:bg-indigo-500/15'
                  : 'border-slate-200 bg-white hover:border-slate-300 dark:border-[#2e3b58] dark:bg-[#141b2a] dark:hover:border-[#41527a]'
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                  <RefreshCw className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
                  Добавить с перезаписью существующих
                </span>
                {mode === 'MERGE' && <Badge variant="info">Выбрано</Badge>}
              </div>
              <p className="text-[11px] text-slate-600 dark:text-slate-300 leading-relaxed">
                {mergeHint}
              </p>
            </button>

            <button
              type="button"
              onClick={() => setMode('REPLACE')}
              className={cn(
                'text-left rounded-xl border p-3 transition-all cursor-pointer space-y-1',
                mode === 'REPLACE'
                  ? 'border-amber-500 bg-amber-50/70 ring-2 ring-amber-500/20 dark:border-amber-400 dark:bg-amber-500/15'
                  : 'border-slate-200 bg-white hover:border-slate-300 dark:border-[#2e3b58] dark:bg-[#141b2a] dark:hover:border-[#41527a]'
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                  <Replace className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                  Заменить полностью
                </span>
                {mode === 'REPLACE' && <Badge variant="warning">Выбрано</Badge>}
              </div>
              <p className="text-[11px] text-slate-600 dark:text-slate-300 leading-relaxed">
                {replaceHint}
              </p>
            </button>
          </div>

          {mode === 'MERGE' &&
            baseSummary != null &&
            ((sections.stop && baseSummary.customChecksCount === 0) ||
              (sections.env && baseSummary.envCount === 0)) && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 dark:border-amber-500/40 bg-amber-50/80 dark:bg-amber-500/10 px-3 py-2 text-[11px] text-amber-900 dark:text-amber-200">
                <span className="flex items-center gap-1.5">
                  <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                  <span>
                    В базовом профиле сейчас пусто (
                    {sections.stop && baseSummary.customChecksCount === 0 ? '0 правил PromQL' : ''}
                    {sections.stop &&
                    baseSummary.customChecksCount === 0 &&
                    sections.env &&
                    baseSummary.envCount === 0
                      ? ', '
                      : ''}
                    {sections.env && baseSummary.envCount === 0 ? '0 переменных' : ''}
                    ) — в режиме «Добавить с перезаписью» старые элементы в профилях не удалятся.
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => setMode('REPLACE')}
                  className="font-semibold text-amber-800 dark:text-amber-300 underline hover:no-underline cursor-pointer shrink-0"
                >
                  Выбрать «Заменить полностью»
                </button>
              </div>
            )}
        </div>

        {/* 3. Куда отправить: во все профили или выбрать конкретные */}
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-semibold text-slate-800 dark:text-slate-100">
              3. Целевые профили
            </div>
            <div className="inline-flex rounded-lg border border-slate-300 dark:border-[#344262] bg-slate-100/80 dark:bg-[#101624] p-0.5">
              <button
                type="button"
                onClick={() => setTargetScope('ALL')}
                className={cn(
                  'rounded-md px-3 py-1 text-xs font-medium transition-colors cursor-pointer',
                  targetScope === 'ALL'
                    ? 'bg-white text-indigo-700 shadow-2xs font-semibold dark:bg-indigo-500 dark:text-white'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
                )}
              >
                Во все профили ({sortedProfiles.length})
              </button>
              <button
                type="button"
                onClick={() => setTargetScope('SELECTED')}
                className={cn(
                  'rounded-md px-3 py-1 text-xs font-medium transition-colors cursor-pointer',
                  targetScope === 'SELECTED'
                    ? 'bg-white text-indigo-700 shadow-2xs font-semibold dark:bg-indigo-500 dark:text-white'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
                )}
              >
                Выбрать конкретные ({selectedIds.size})
              </button>
            </div>
          </div>

          {targetScope === 'SELECTED' && (
            <div className="rounded-xl border border-slate-200 dark:border-[#2c3854] bg-slate-50/50 dark:bg-[#111724] overflow-hidden">
              <div className="p-2.5 border-b border-slate-200/80 dark:border-[#243049] bg-white dark:bg-[#161e2f] space-y-2">
                {folderStats.folders.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setFolderFilter('__ALL__')}
                      className={cn(
                        'px-2 py-0.5 rounded-md text-[11px] font-medium cursor-pointer',
                        folderFilter === '__ALL__'
                          ? 'bg-indigo-600 text-white dark:bg-indigo-500'
                          : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-[#222d44] dark:text-slate-300'
                      )}
                    >
                      Все ({sortedProfiles.length})
                    </button>
                    {folderStats.rootCount > 0 && (
                      <button
                        type="button"
                        onClick={() => setFolderFilter('__ROOT__')}
                        className={cn(
                          'px-2 py-0.5 rounded-md text-[11px] font-medium cursor-pointer',
                          folderFilter === '__ROOT__'
                            ? 'bg-indigo-600 text-white dark:bg-indigo-500'
                            : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-[#222d44] dark:text-slate-300'
                        )}
                      >
                        Без папки ({folderStats.rootCount})
                      </button>
                    )}
                    {folderStats.folders.map((f) => {
                      const inFolder = sortedProfiles.filter((p) => (p.folder || '').trim() === f.name);
                      const allFolderChecked = inFolder.length > 0 && inFolder.every((p) => selectedIds.has(p.id));
                      return (
                        <div
                          key={f.name}
                          className="inline-flex items-center rounded-md overflow-hidden border border-slate-200 dark:border-[#334263]"
                        >
                          <button
                            type="button"
                            onClick={() => setFolderFilter(folderFilter === f.name ? '__ALL__' : f.name)}
                            className={cn(
                              'inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium cursor-pointer',
                              folderFilter === f.name
                                ? 'bg-indigo-600 text-white dark:bg-indigo-500'
                                : 'bg-white text-slate-700 hover:bg-slate-100 dark:bg-[#1d263a] dark:text-slate-200'
                            )}
                          >
                            <Folder className="h-3 w-3 opacity-80" />
                            <span className="max-w-28 truncate">{f.name}</span>
                            <span className="opacity-70">({f.count})</span>
                          </button>
                          <button
                            type="button"
                            title={`Отметить/снять всю папку «${f.name}»`}
                            onClick={() => toggleFolderAll(f.name)}
                            className={cn(
                              'px-1.5 py-0.5 text-[10px] font-semibold border-l border-slate-200 dark:border-[#334263] cursor-pointer',
                              allFolderChecked
                                ? 'bg-emerald-600 text-white'
                                : 'bg-indigo-50 text-indigo-700 hover:bg-indigo-100 dark:bg-indigo-500/20 dark:text-indigo-200'
                            )}
                          >
                            {allFolderChecked ? '✓ Папка' : '+Папка'}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative flex-1 min-w-[180px]">
                    <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <Input
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      placeholder="Поиск профиля (Shift + клик для выбора диапазона)…"
                      className="h-8 pl-8 pr-7 text-xs"
                    />
                    {search && (
                      <button
                        type="button"
                        onClick={() => setSearch('')}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                  <Button
                    variant="outline"
                    size="xs"
                    disabled={visibleProfiles.length === 0}
                    onClick={() => {
                      setSelectedIds((prev) => {
                        const next = new Set(prev);
                        visibleProfiles.forEach((p) => next.add(p.id));
                        return next;
                      });
                    }}
                  >
                    Выбрать видимые ({visibleProfiles.length})
                  </Button>
                  {selectedIds.size > 0 && (
                    <Button variant="ghost" size="xs" onClick={() => setSelectedIds(new Set())}>
                      Сбросить
                    </Button>
                  )}
                </div>
              </div>

              <div className="max-h-56 overflow-y-auto divide-y divide-slate-200/60 dark:divide-[#222c42]">
                {visibleProfiles.length === 0 ? (
                  <div className="py-8 text-center text-slate-400">Профили не найдены</div>
                ) : (
                  visibleProfiles.map((p, idx) => {
                    const checked = selectedIds.has(p.id);
                    const rawOps = Array.isArray(p.data?.operations)
                      ? p.data.operations
                      : Array.isArray(p.data?.ops)
                        ? p.data.ops
                        : [];
                    const opsCnt = rawOps.filter((o: any) => o?.enabled !== false).length;
                    const envLines =
                      p.data?.env && typeof p.data.env === 'object' && !Array.isArray(p.data.env)
                        ? Object.keys(p.data.env).length
                        : String(p.data?.envText || '')
                            .split(/\r?\n/)
                            .filter((l) => l.trim() && !l.trim().startsWith('#')).length;

                    return (
                      <div
                        key={p.id}
                        onClick={(e) => toggleProfile(p.id, idx, e.shiftKey)}
                        className={cn(
                          'px-3 py-2 flex items-center justify-between gap-2 cursor-pointer select-none transition-colors',
                          checked
                            ? 'bg-indigo-50/85 dark:bg-indigo-500/18'
                            : 'hover:bg-white dark:hover:bg-[#192235]'
                        )}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <div
                            className={cn(
                              'h-4.5 w-4.5 rounded flex items-center justify-center border shrink-0',
                              checked
                                ? 'bg-indigo-600 border-indigo-600 text-white dark:bg-indigo-500 dark:border-indigo-400'
                                : 'border-slate-300 bg-white dark:border-[#3c4b6e] dark:bg-[#0d121d]'
                            )}
                          >
                            {checked && <Check className="h-3 w-3" />}
                          </div>
                          <Layers className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                          <span className="font-medium text-slate-900 dark:text-slate-100 truncate">{p.name}</span>
                          {folderFilter === '__ALL__' && p.folder && (
                            <span className="inline-flex items-center gap-0.5 rounded bg-slate-200/70 dark:bg-[#25314a] px-1.5 py-0.5 text-[10px] text-slate-600 dark:text-slate-300 shrink-0">
                              <Folder className="h-2.5 w-2.5" />
                              {p.folder}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400 shrink-0">
                          {opsCnt > 0 && <span>оп: {opsCnt}</span>}
                          {envLines > 0 && <span>env: {envLines}</span>}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
