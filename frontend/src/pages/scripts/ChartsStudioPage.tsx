import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import { cn } from '@/lib/utils';
import { DashboardImportModal } from '@/components/charts/DashboardImportModal';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  Modal,
  openModalStack,
  SegmentedControl,
  Select,
  Spinner,
  Switch,
} from '@/components/ui/primitives';
import { useConfirm } from '@/components/ui/ConfirmContext';
import { useAuth } from '@/context/AuthContext';
import { confirmDiscardIfDirty, useUnsavedChangesGuard } from '@/hooks/useUnsavedChangesGuard';
import { PromqlEditor } from '@/components/ui/PromqlEditor';
import {
  PROM_SOURCES_QUERY_KEY,
  type PromSourceOption,
  PromSourceSelect,
  normalizeSourceId,
  promSourceName,
  usePromSources,
} from '@/components/ui/PromSourceSelect';
import { extractVarRefs, resolveVarsInText } from '@/lib/promVariables';
import { ScriptHead } from './ScriptHead';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  BarChart3,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Clock,
  Copy,
  Database,
  Download,
  Eye,
  FileCode2,
  GripVertical,
  Loader2,
  Maximize2,
  MoreHorizontal,
  Palette,
  Pencil,
  Plus,
  RotateCcw,
  Save,
  Search,
  Settings,
  Trash2,
  Upload,
  Variable,
  X,
} from 'lucide-react';
import { toast } from 'sonner';

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback for internal HTTP stands
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

interface QueryDiag {
  index: number;
  expandedPromql?: string;
  seriesCount?: number;
  labelKeys?: string[];
  error?: string | null;
}

interface ChartQueryDraft {
  _qid: string;
  promql: string;
  legend: string;
  sourceId?: number | null;
}

let nextChartQueryUid = 0;
function mkChartQuery(promql = '', legend = '', sourceId: number | null = null): ChartQueryDraft {
  return {
    _qid: `cq-${++nextChartQueryUid}`,
    promql,
    legend,
    sourceId,
  };
}

const EMPTY_MISSING_VARS: string[] = [];
const PREVIEW_LRU_LIMIT = 10;
const AUTO_PREVIEW_DEBOUNCE_MS = 320;

interface PreviewMeta {
  title: string;
  windowLabel: string;
  seriesCount: number;
  elapsedMs: number;
}

interface CachedPreviewEntry {
  dataUri: string;
  meta: PreviewMeta;
  queriesDiagList: QueryDiag[];
}

interface ChartTemplateCardProps {
  template: any;
  globalIdx: number;
  totalCount: number;
  isExpanded: boolean;
  isBulkOpen: boolean;
  isChecked: boolean;
  canEdit: boolean;
  isListFiltered: boolean;
  rowMissingVars: string[];
  promSources: PromSourceOption[];
  isDuplicating: boolean;
  anyDuplicating: boolean;
  copiedQueryKeyForRow: string | null;
  activeName?: string;
  activeUnit?: string;
  activeEnabled?: boolean;
  activeQueryCount?: number;
  activeLocalVarCount?: number;
  isDirty?: boolean;
  previewLoading?: boolean;
  children?: React.ReactNode;
  onRegisterRef: (tid: number, el: HTMLDivElement | null) => void;
  onDragStart: (tid: number) => void;
  onDragEnd: () => void;
  onDragOver: (tid: number, e: React.DragEvent<HTMLDivElement>) => void;
  onDrop: (tid: number) => void;
  onRowClick: (template: any) => void;
  onToggleCheck: (tid: number, checked: boolean) => void;
  onToggleEnabled: (tid: number, enabled: boolean) => void;
  onMoveOffset: (tid: number, delta: -1 | 1) => void;
  onOpenMissingVar: (varName: string) => void;
  onDuplicate: (tid: number) => void;
  onQuickPreview: (template: any) => void;
  onCopyQueryPromql: (copyKey: string, promql: string) => void;
  onOpenInEditor: (template: any) => void;
}

const ChartTemplateCard = React.memo(function ChartTemplateCard({
  template: t,
  globalIdx,
  totalCount,
  isExpanded,
  isBulkOpen,
  isChecked,
  canEdit,
  isListFiltered,
  rowMissingVars,
  promSources,
  isDuplicating,
  anyDuplicating,
  copiedQueryKeyForRow,
  activeName,
  activeUnit,
  activeEnabled,
  activeQueryCount,
  activeLocalVarCount,
  isDirty,
  previewLoading,
  children,
  onRegisterRef,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDrop,
  onRowClick,
  onToggleCheck,
  onToggleEnabled,
  onMoveOffset,
  onOpenMissingVar,
  onDuplicate,
  onQuickPreview,
  onCopyQueryPromql,
  onOpenInEditor,
}: ChartTemplateCardProps) {
  const isRowOpen = isExpanded || isBulkOpen;
  const localVarCount = isExpanded
    ? (activeLocalVarCount ?? 0)
    : Object.keys(t.variables || {}).length;
  const hasUndefinedVar = rowMissingVars.length > 0;

  const rowSids = Array.from(
    new Set((t.queries || []).map((q: any) => normalizeSourceId(q.sourceId)))
  );
  const primaryRowSid = (rowSids[0] as number | null | undefined) ?? null;
  const sourceLabel =
    rowSids.length > 1 ? `${rowSids.length} ист.` : promSourceName(promSources, primaryRowSid);
  const isCustomSource = rowSids.length > 1 || primaryRowSid != null;
  const canDragRow = canEdit && !isRowOpen && !isListFiltered;
  const displayUnit = isExpanded ? activeUnit : t.unit;

  const setCardRef = useCallback(
    (el: HTMLDivElement | null) => {
      onRegisterRef(t.id, el);
    },
    [onRegisterRef, t.id]
  );

  return (
    <div
      ref={setCardRef}
      className={cn(
        'transition-colors',
        isExpanded
          ? 'border-l-2 border-l-indigo-600 bg-indigo-50/20 dark:border-l-indigo-400 dark:bg-[#131b2c]'
          : hasUndefinedVar
            ? 'border-l-2 border-l-amber-500 bg-amber-50/40 dark:border-l-amber-400 dark:bg-amber-500/[0.07]'
            : !t.enabled
              ? 'opacity-65'
              : ''
      )}
    >
      {/* Компактная строка заголовка графика */}
      <div
        draggable={canDragRow}
        onDragStart={() => {
          if (canDragRow) onDragStart(t.id);
        }}
        onDragEnd={onDragEnd}
        onDragOver={(e) => onDragOver(t.id, e)}
        onDrop={() => onDrop(t.id)}
        onClick={() => onRowClick(t)}
        className={cn(
          'group flex items-center gap-2 px-3 py-2 text-xs cursor-pointer select-none',
          !isExpanded &&
            (hasUndefinedVar
              ? 'hover:bg-amber-50/75 dark:hover:bg-amber-500/[0.11]'
              : 'hover:bg-slate-50/90 dark:hover:bg-[#161f31]')
        )}
      >
        {canEdit && (
          <GripVertical
            className={cn(
              'h-3.5 w-3.5 shrink-0 text-slate-300 dark:text-slate-600',
              canDragRow ? 'cursor-grab hover:text-slate-500 dark:hover:text-slate-400' : 'opacity-30'
            )}
          />
        )}

        <input
          type="checkbox"
          checked={isChecked}
          onClick={(ev) => ev.stopPropagation()}
          onChange={(e) => onToggleCheck(t.id, e.target.checked)}
          className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500/30 shrink-0"
        />

        <span className="w-6 text-right font-mono text-[11px] text-slate-400 dark:text-slate-500 tabular-nums shrink-0">
          #{globalIdx + 1}
        </span>

        <div onClick={(ev) => ev.stopPropagation()} className="shrink-0 flex items-center">
          <Switch
            checked={isExpanded ? Boolean(activeEnabled) : !!t.enabled}
            disabled={!canEdit}
            onChange={(en) => onToggleEnabled(t.id, en)}
          />
        </div>

        {isRowOpen ? (
          <ChevronDown className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 text-slate-400 group-hover:text-slate-700 dark:group-hover:text-slate-200 shrink-0" />
        )}

        <div className="flex items-baseline gap-2.5 min-w-0 flex-1">
          <span className="font-medium text-[13px] text-slate-900 dark:text-slate-100 truncate">
            {isExpanded ? activeName || t.name : t.name}
          </span>
          {!isRowOpen && t.queries?.[0]?.promql && (
            <span className="hidden xl:inline font-mono text-[11px] text-slate-400 dark:text-slate-500 truncate max-w-sm">
              {t.queries[0].promql}
            </span>
          )}
        </div>

        <div
          onClick={(ev) => ev.stopPropagation()}
          className="flex items-center gap-1.5 shrink-0 ml-auto"
        >
          {canEdit && (
            <div className="hidden sm:flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity">
              <button
                type="button"
                disabled={globalIdx <= 0}
                title="Выше в отчёте"
                onClick={() => onMoveOffset(t.id, -1)}
                className="rounded p-0.5 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 disabled:opacity-20 dark:hover:bg-[#1e283d] dark:hover:text-slate-200 cursor-pointer"
              >
                <ArrowUp className="h-3 w-3" />
              </button>
              <button
                type="button"
                disabled={globalIdx >= totalCount - 1}
                title="Ниже в отчёте"
                onClick={() => onMoveOffset(t.id, 1)}
                className="rounded p-0.5 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 disabled:opacity-20 dark:hover:bg-[#1e283d] dark:hover:text-slate-200 cursor-pointer"
              >
                <ArrowDown className="h-3 w-3" />
              </button>
            </div>
          )}

          {isExpanded && canEdit && isDirty && (
            <Badge variant="warning" dot>
              Изменено
            </Badge>
          )}

          {hasUndefinedVar && (
            <button
              type="button"
              disabled={!canEdit}
              onClick={() => onOpenMissingVar(rowMissingVars[0])}
              title={
                canEdit
                  ? `Не заданы переменные: $${rowMissingVars.join(', $')} — нажмите, чтобы задать $${rowMissingVars[0]}`
                  : `Не заданы переменные: $${rowMissingVars.join(', $')}`
              }
              className={cn(
                'inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] leading-4 font-medium ring-1 ring-inset bg-amber-100/90 text-amber-900 ring-amber-300/90 dark:bg-amber-500/20 dark:text-amber-200 dark:ring-amber-400/45',
                canEdit ? 'hover:bg-amber-200/80 dark:hover:bg-amber-500/30 cursor-pointer' : 'cursor-default'
              )}
            >
              <AlertTriangle className="h-3 w-3 shrink-0 text-amber-600 dark:text-amber-300" />
              <span className="font-mono">
                Не задана ${rowMissingVars[0]}
                {rowMissingVars.length > 1 ? ` +${rowMissingVars.length - 1}` : ''}
              </span>
            </button>
          )}

          {localVarCount > 0 && <Badge variant="info">$var: {localVarCount}</Badge>}

          <Badge
            variant={isCustomSource ? 'purple' : 'default'}
            className="hidden md:inline-flex"
            title={`Источник Prometheus: ${sourceLabel}`}
          >
            <Database className="h-2.5 w-2.5" />
            <span className="max-w-[8rem] truncate">{sourceLabel}</span>
          </Badge>

          {displayUnit && <Badge variant="neutral">{displayUnit}</Badge>}

          <Badge variant="default">
            {isExpanded ? (activeQueryCount ?? 0) : t.queries?.length || 0} запр.
          </Badge>

          {canEdit && (
            <button
              type="button"
              disabled={anyDuplicating}
              title="Дублировать график"
              onClick={() => onDuplicate(t.id)}
              className="inline-flex h-6 w-6 items-center justify-center rounded-md border border-transparent text-slate-400 hover:border-slate-200 hover:bg-white hover:text-indigo-600 disabled:opacity-40 dark:hover:border-[#2d3a54] dark:hover:bg-[#1a2438] dark:hover:text-indigo-300 transition-colors cursor-pointer"
            >
              {isDuplicating ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-500" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
            </button>
          )}

          <button
            type="button"
            title="Быстрый предпросмотр графика"
            onClick={() => onQuickPreview(t)}
            className={cn(
              'inline-flex h-6 w-6 items-center justify-center rounded-md border transition-colors cursor-pointer',
              isExpanded && previewLoading
                ? 'border-indigo-300 bg-indigo-50 text-indigo-600 dark:border-indigo-500/40 dark:bg-indigo-500/20 dark:text-indigo-300'
                : 'border-transparent text-slate-400 hover:border-slate-200 hover:bg-white hover:text-indigo-600 dark:hover:border-[#2d3a54] dark:hover:bg-[#1a2438] dark:hover:text-indigo-300'
            )}
          >
            <Eye className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {isExpanded && children}

      {isBulkOpen && (
        <div className="border-t border-slate-200/80 bg-slate-50/50 px-4 py-2.5 text-xs space-y-2 dark:border-[#1e283c] dark:bg-[#0c111b]">
          {(Object.keys(t.variables || {}).length > 0 || rowMissingVars.length > 0) && (
            <div className="flex flex-wrap items-center gap-1.5">
              {Object.entries(t.variables || {}).map(([k, val]) => (
                <span
                  key={k}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[11px] dark:border-[#2d3a54] dark:bg-[#111723]"
                >
                  <span className="font-semibold text-indigo-600 dark:text-indigo-300">${k}</span>
                  <span className="text-slate-400">=</span>
                  <span className="text-slate-700 dark:text-slate-200">{String(val ?? '') || '—'}</span>
                </span>
              ))}
              {rowMissingVars.map((mv) => (
                <button
                  key={mv}
                  type="button"
                  disabled={!canEdit}
                  onClick={() => onOpenMissingVar(mv)}
                  title={canEdit ? `Нажмите, чтобы задать значение переменной $${mv}` : `Переменная $${mv} не задана`}
                  className={cn(
                    'inline-flex items-center gap-1 rounded-md border border-amber-300/90 bg-amber-50 px-1.5 py-0.5 font-mono text-[11px] font-medium text-amber-800 dark:border-amber-400/40 dark:bg-amber-500/15 dark:text-amber-200',
                    canEdit ? 'hover:bg-amber-100 dark:hover:bg-amber-500/25 cursor-pointer' : 'cursor-default'
                  )}
                >
                  <AlertTriangle className="h-2.5 w-2.5" />
                  {canEdit ? `+ Задать $${mv}` : `Не задана $${mv}`}
                </button>
              ))}
            </div>
          )}

          <div className="rounded-lg border border-slate-200/90 bg-white divide-y divide-slate-100 dark:border-[#232e44] dark:bg-[#111723] dark:divide-[#1e283c]">
            {(Array.isArray(t.queries) ? t.queries : []).map((q: any, qIdx: number) => {
              const letter = String.fromCharCode(65 + (qIdx % 26));
              const qSid = normalizeSourceId(q.sourceId);
              const copyKey = `${t.id}-${qIdx}`;
              const isCopied = copiedQueryKeyForRow === copyKey;
              return (
                <div key={copyKey} className="px-2.5 py-2 space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                      <span className="inline-flex h-5 w-5 items-center justify-center rounded bg-indigo-600 font-mono text-[10.5px] font-bold text-white shrink-0">
                        {letter}
                      </span>
                      {q.legend && (
                        <span className="rounded border border-slate-200 bg-slate-50 px-1.5 py-0.2 font-mono text-[11px] text-slate-600 dark:border-[#2d3a54] dark:bg-[#0b0f18] dark:text-slate-300">
                          Легенда: {q.legend}
                        </span>
                      )}
                      {qSid != null && (
                        <Badge variant="purple">
                          <Database className="h-2.5 w-2.5" />
                          <span>{promSourceName(promSources, qSid)}</span>
                        </Badge>
                      )}
                    </div>

                    {q.promql && (
                      <button
                        type="button"
                        onClick={() => onCopyQueryPromql(copyKey, q.promql)}
                        className={cn(
                          'inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10.5px] font-medium cursor-pointer transition-colors',
                          isCopied
                            ? 'border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-500/50 dark:bg-emerald-500/15 dark:text-emerald-300'
                            : 'border-slate-200 bg-white text-slate-500 hover:border-slate-300 hover:text-slate-800 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-300 dark:hover:text-white'
                        )}
                      >
                        {isCopied ? (
                          <>
                            <Check className="h-2.5 w-2.5 text-emerald-600 dark:text-emerald-400" />
                            <span>Скопировано</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-2.5 w-2.5" />
                            <span>Копировать PromQL</span>
                          </>
                        )}
                      </button>
                    )}
                  </div>

                  <pre
                    onClick={() => onOpenInEditor(t)}
                    title={canEdit ? 'Нажмите, чтобы открыть запрос в интерактивном редакторе' : 'Открыть предпросмотр'}
                    className="whitespace-pre-wrap break-all rounded-md bg-slate-50/90 px-2.5 py-1.5 font-mono text-[12px] leading-relaxed text-slate-800 hover:bg-indigo-50/50 cursor-pointer dark:bg-[#0b0f18] dark:text-slate-100 dark:hover:bg-[#131c2e]"
                  >
                    {q.promql || '—'}
                  </pre>
                </div>
              );
            })}
          </div>

          <div className="flex items-center justify-end gap-1.5">
            {canEdit && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                loading={isDuplicating}
                onClick={() => onDuplicate(t.id)}
              >
                <Copy className="h-3 w-3" />
                Дублировать
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => onOpenInEditor(t)}
            >
              {canEdit ? (
                <>
                  <Pencil className="h-3 w-3 text-indigo-500 dark:text-indigo-400" />
                  Редактировать
                </>
              ) : (
                <>
                  <Eye className="h-3 w-3 text-indigo-500 dark:text-indigo-400" />
                  Открыть и предпросмотр
                </>
              )}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
});

function ChartsStudioPageInner() {
  const { id } = useParams<{ id: string }>();
  const confirm = useConfirm();
  const { canEdit, isAdmin } = useAuth();
  const qc = useQueryClient();

  const [templates, setTemplates] = useState<any[]>([]);
  const [variables, setVariables] = useState<any[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Set<number>>(new Set());
  const [checkedIds, setCheckedIds] = useState<Set<number>>(new Set());
  const [duplicatingId, setDuplicatingId] = useState<number | null>(null);
  const [copiedQueryBadgeKey, setCopiedQueryBadgeKey] = useState<string | null>(null);
  const copiedQueryTimerRef = useRef<number | null>(null);

  // List controls
  const [searchText, setSearchText] = useState('');
  const deferredSearchText = useDeferredValue(searchText);
  const [filterMode, setFilterMode] = useState<'all' | 'on' | 'off' | 'missing'>('all');
  const dragSrcIdRef = useRef<number | null>(null);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const moreMenuBtnRef = useRef<HTMLButtonElement | null>(null);

  // Current chart editor
  const [name, setName] = useState('');
  const [unit, setUnit] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [queries, setQueries] = useState<ChartQueryDraft[]>(() => [mkChartQuery()]);
  const [chartVarRows, setChartVarRows] = useState<{ name: string; value: string }[]>([]);
  const [localVarsExpanded, setLocalVarsExpanded] = useState(false);
  const [baselineJson, setBaselineJson] = useState('');
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  const queryTaRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});
  const newDraftRef = useRef<HTMLDivElement | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const chartRowRefs = useRef<Record<number, HTMLDivElement | null>>({});
  const varToolbarRef = useRef<HTMLDivElement | null>(null);

  // Inline Grafana-style variable chip editing
  const [inlineVarEditId, setInlineVarEditId] = useState<number | null>(null);
  const [inlineVarEditValue, setInlineVarEditValue] = useState('');
  const [inlineVarAdding, setInlineVarAdding] = useState(false);
  const [inlineNewName, setInlineNewName] = useState('');
  const [inlineNewVal, setInlineNewVal] = useState('');
  const cancellingInlineVarRef = useRef(false);
  const savingInlineVarRef = useRef(false);

  // Preview state
  const [previewSrc, setPreviewSrc] = useState<string>('live:15');
  const [autoPreview, setAutoPreview] = useState<boolean>(true);
  const [previewImg, setPreviewImg] = useState<string | null>(null);
  const [previewErr, setPreviewErr] = useState<string | null>(null);
  const [previewMeta, setPreviewMeta] = useState<PreviewMeta | null>(null);
  const [queryDiags, setQueryDiags] = useState<Record<string, QueryDiag>>({});
  const [expandedDiagByKey, setExpandedDiagByKey] = useState<Record<string, boolean>>({});
  const [previewLoading, setPreviewLoading] = useState(false);
  const [zoomOpen, setZoomOpen] = useState(false);
  const previewAbortRef = useRef<AbortController | null>(null);
  const autoPreviewTimerRef = useRef<number | null>(null);
  const previewCacheRef = useRef<Map<string, CachedPreviewEntry>>(new Map());

  // Modals
  const [varsOpen, setVarsOpen] = useState(false);
  const [varEdits, setVarEdits] = useState<Record<number, string>>({});
  const [newVarName, setNewVarName] = useState('');
  const [newVarVal, setNewVarVal] = useState('');

  const [grafanaOpen, setGrafanaOpen] = useState(false);

  const [copyOpen, setCopyOpen] = useState(false);
  const [otherScripts, setOtherScripts] = useState<any[]>([]);
  const [srcScriptId, setSrcScriptId] = useState('');
  const [copySearch, setCopySearch] = useState('');
  const [copySelectedTids, setCopySelectedTids] = useState<Set<number>>(new Set());
  const [copyVarsFlag, setCopyVarsFlag] = useState(true);
  const [copyOverwriteFlag, setCopyOverwriteFlag] = useState(false);
  const [copyingCharts, setCopyingCharts] = useState(false);

  // Inline report chart styling modal
  const [styleOpen, setStyleOpen] = useState(false);
  const [stTheme, setStTheme] = useState('DARK');
  const [stWidth, setStWidth] = useState(1100);
  const [stHeight, setStHeight] = useState(320);
  const [stLegend, setStLegend] = useState('BOTTOM');
  const [stStats, setStStats] = useState(true);
  const [stMaxLegend, setStMaxLegend] = useState(20);
  const [stAutoWidth, setStAutoWidth] = useState(true);
  const [stSortBy, setStSortBy] = useState('NONE');
  const [stSortDir, setStSortDir] = useState('DESC');
  const [stAbsTime, setStAbsTime] = useState(false);
  const [stSkipWarmup, setStSkipWarmup] = useState(false);
  const [savingStyle, setSavingStyle] = useState(false);

  const rawStylePreviewUrl = useMemo(() => {
    const sp = new URLSearchParams({
      theme: stTheme,
      width: String(stWidth),
      height: String(stHeight),
      legend: stLegend,
      stats: String(stStats),
      maxLegend: String(stMaxLegend),
      autoWidth: String(stAutoWidth),
      sortBy: stSortBy,
      sortDir: stSortDir,
      timeAxis: stAbsTime ? 'abs' : 'rel',
      skipWarmup: String(stSkipWarmup),
      seriesCount: '6',
    });
    return `/api/v1/settings/report-charts/preview.png?${sp.toString()}`;
  }, [
    stTheme,
    stWidth,
    stHeight,
    stLegend,
    stStats,
    stMaxLegend,
    stAutoWidth,
    stSortBy,
    stSortDir,
    stAbsTime,
    stSkipWarmup,
  ]);

  const [debouncedStylePreviewUrl, setDebouncedStylePreviewUrl] = useState(rawStylePreviewUrl);
  useEffect(() => {
    if (!styleOpen) return;
    const timer = window.setTimeout(() => {
      setDebouncedStylePreviewUrl(rawStylePreviewUrl);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [styleOpen, rawStylePreviewUrl]);

  useEffect(() => {
    if (!moreMenuOpen) return;
    const onDocDown = (e: PointerEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && openModalStack.length === 0) {
        e.preventDefault();
        e.stopImmediatePropagation();
        setMoreMenuOpen(false);
        moreMenuBtnRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('pointerdown', onDocDown);
    window.addEventListener('keydown', onEsc);
    return () => {
      document.removeEventListener('pointerdown', onDocDown);
      window.removeEventListener('keydown', onEsc);
    };
  }, [moreMenuOpen]);

  const invalidateScriptChartCaches = useCallback(() => {
    qc.invalidateQueries({ queryKey: ['script-charts', id] });
    qc.invalidateQueries({ queryKey: ['script-load', id] });
    qc.invalidateQueries({ queryKey: ['script', id] });
    qc.invalidateQueries({ queryKey: ['scripts'] });
  }, [qc, id]);

  const clearAutoPreviewTimer = useCallback(() => {
    if (autoPreviewTimerRef.current !== null) {
      window.clearTimeout(autoPreviewTimerRef.current);
      autoPreviewTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearAutoPreviewTimer();
      previewAbortRef.current?.abort();
      if (copiedQueryTimerRef.current !== null) {
        window.clearTimeout(copiedQueryTimerRef.current);
        copiedQueryTimerRef.current = null;
      }
    };
  }, [clearAutoPreviewTimer]);

  const syncSelectedBaselineEnabled = useCallback((en: boolean) => {
    setEnabled(en);
    setBaselineJson((prev) => {
      if (!prev) return prev;
      try {
        const parsed = JSON.parse(prev);
        return JSON.stringify({ ...parsed, en });
      } catch {
        return prev;
      }
    });
  }, []);

  const { data, isLoading } = useQuery({
    queryKey: ['script-charts', id],
    queryFn: async ({ signal }) => {
      const res = await apiFetch(`/api/v1/scripts/${id}/charts`, { signal });
      if (Array.isArray(res?.promSources)) {
        qc.setQueryData(PROM_SOURCES_QUERY_KEY, { items: res.promSources });
      } else if (Array.isArray(res?.promSources?.items)) {
        qc.setQueryData(PROM_SOURCES_QUERY_KEY, res.promSources);
      }
      return res;
    },
  });

  useEffect(() => {
    if (!data?.promSources) return;
    if (Array.isArray(data.promSources)) {
      qc.setQueryData(PROM_SOURCES_QUERY_KEY, { items: data.promSources });
    } else if (Array.isArray(data.promSources.items)) {
      qc.setQueryData(PROM_SOURCES_QUERY_KEY, data.promSources);
    }
  }, [data?.promSources, qc]);

  const { sources: promSources } = usePromSources(Boolean(data));

  const makeSnapshot = (
    n: string,
    u: string,
    en: boolean,
    qs: { promql: string; legend: string; sourceId?: number | null }[],
    cvs: { name: string; value: string }[]
  ) =>
    JSON.stringify({
      n: n.trim(),
      u: u.trim(),
      en,
      qs: qs.map((q) => ({ promql: q.promql.trim(), legend: q.legend.trim(), sourceId: q.sourceId ?? null })),
      cvs: cvs.filter((v) => v.name.trim()).map((v) => ({ name: v.name.trim(), value: v.value.trim() })),
    });

  const currentSnapshot = useMemo(
    () => makeSnapshot(name, unit, enabled, queries, chartVarRows),
    [name, unit, enabled, queries, chartVarRows]
  );

  const isDirty = editorOpen && baselineJson !== '' && currentSnapshot !== baselineJson;
  useUnsavedChangesGuard(canEdit && isDirty);

  const editorLatestRef = useRef({
    name,
    unit,
    enabled,
    queries,
    chartVarRows,
    previewSrc,
    variables,
    templates,
    isDirty,
    autoPreview,
    editorOpen,
    selectedId,
    canEdit,
    duplicatingId,
    searchText,
    filterMode,
  });
  editorLatestRef.current = {
    name,
    unit,
    enabled,
    queries,
    chartVarRows,
    previewSrc,
    variables,
    templates,
    isDirty,
    autoPreview,
    editorOpen,
    selectedId,
    canEdit,
    duplicatingId,
    searchText,
    filterMode,
  };

  const buildChartVarsMap = useCallback((rows: { name: string; value: string }[]) => {
    const out: Record<string, string> = {};
    rows.forEach((r) => {
      const k = r.name.trim().replace(/^\$/, '');
      if (k) out[k] = r.value;
    });
    return out;
  }, []);

  const buildPreviewSignature = useCallback(
    (params: {
      targetName: string;
      targetUnit: string;
      targetQueries: { promql: string; legend: string; sourceId?: number | null }[];
      targetVars: { name: string; value: string }[];
      targetSrc: string;
      globalVars: any[];
    }) =>
      JSON.stringify({
        s: String(id ?? ''),
        n: params.targetName.trim(),
        u: params.targetUnit.trim(),
        src: params.targetSrc,
        qs: params.targetQueries.map((q) => ({
          p: q.promql.trim(),
          l: q.legend.trim(),
          sid: normalizeSourceId(q.sourceId),
        })),
        gv: params.globalVars.map((v: any) => [v.name, String(v.value ?? '')]),
        lv: params.targetVars
          .filter((r) => r.name.trim())
          .map((r) => [r.name.trim().replace(/^\$/, ''), r.value]),
      }),
    [id]
  );

  const applyCachedPreview = useCallback(
    (hit: CachedPreviewEntry, targetQueries: ChartQueryDraft[]) => {
      const diagMap: Record<string, QueryDiag> = {};
      for (const qd of hit.queriesDiagList) {
        const qid = targetQueries[qd.index]?._qid;
        if (qid) diagMap[qid] = qd;
      }
      setQueryDiags(diagMap);
      setPreviewImg(hit.dataUri);
      setPreviewErr(null);
      setPreviewMeta(hit.meta);
      setPreviewLoading(false);
    },
    []
  );

  const triggerPreview = useCallback(
    async (override?: {
      name?: string;
      unit?: string;
      queries?: ChartQueryDraft[];
      chartVars?: { name: string; value: string }[];
      src?: string;
      forceRefresh?: boolean;
    }) => {
      clearAutoPreviewTimer();
      const latest = editorLatestRef.current;
      const targetName = override?.name !== undefined ? override.name : latest.name;
      const targetUnit = override?.unit !== undefined ? override.unit : latest.unit;
      const targetQueries = override?.queries !== undefined ? override.queries : latest.queries;
      const targetVars = override?.chartVars !== undefined ? override.chartVars : latest.chartVarRows;
      const targetSrc = override?.src !== undefined ? override.src : latest.previewSrc;

      if (!targetQueries.some((q) => q.promql.trim())) {
        setPreviewErr('Добавьте хотя бы один PromQL-запрос для предпросмотра');
        setPreviewImg(null);
        return;
      }

      const cacheKey = buildPreviewSignature({
        targetName,
        targetUnit,
        targetQueries,
        targetVars,
        targetSrc,
        globalVars: latest.variables,
      });

      if (!override?.forceRefresh) {
        const cached = previewCacheRef.current.get(cacheKey);
        if (cached) {
          previewCacheRef.current.delete(cacheKey);
          previewCacheRef.current.set(cacheKey, cached);
          previewAbortRef.current?.abort();
          applyCachedPreview(cached, targetQueries);
          return;
        }
      }

      if (previewAbortRef.current) {
        previewAbortRef.current.abort();
      }
      const ac = new AbortController();
      previewAbortRef.current = ac;

      setPreviewLoading(true);
      setPreviewErr(null);

      let runId: number | null = null;
      let minutes = 15;
      if (targetSrc.startsWith('run:')) {
        runId = Number(targetSrc.slice(4));
      } else if (targetSrc.startsWith('live:')) {
        minutes = Number(targetSrc.slice(5)) || 15;
      }

      const qidsSnapshot = targetQueries.map((q) => q._qid);

      try {
        const res = await apiFetch(`/api/v1/scripts/${id}/charts/preview`, {
          method: 'POST',
          signal: ac.signal,
          allowOkFalse: true,
          body: {
            name: targetName || 'Предпросмотр',
            unit: targetUnit,
            queries: targetQueries.map((q) => ({
              promql: q.promql,
              legend: q.legend,
              sourceId: q.sourceId ?? null,
            })),
            variables: buildChartVarsMap(targetVars),
            runId,
            minutes,
          },
        });

        if (ac.signal.aborted) return;

        const queriesDiagList: QueryDiag[] = Array.isArray(res.queries) ? res.queries : [];
        const diagMap: Record<string, QueryDiag> = {};
        queriesDiagList.forEach((qd: QueryDiag) => {
          const qid = qidsSnapshot[qd.index];
          if (qid) diagMap[qid] = qd;
        });
        setQueryDiags(diagMap);

        if (res.ok && res.dataUri) {
          const meta: PreviewMeta = {
            title: res.title || targetName,
            windowLabel: res.windowLabel || '',
            seriesCount: res.seriesCount || 0,
            elapsedMs: res.elapsedMs || 0,
          };
          setPreviewImg(res.dataUri);
          setPreviewErr(null);
          setPreviewMeta(meta);

          const cache = previewCacheRef.current;
          if (cache.has(cacheKey)) cache.delete(cacheKey);
          cache.set(cacheKey, {
            dataUri: res.dataUri,
            meta,
            queriesDiagList,
          });
          while (cache.size > PREVIEW_LRU_LIMIT) {
            const oldestKey = cache.keys().next().value;
            if (oldestKey === undefined) break;
            cache.delete(oldestKey);
          }
        } else {
          setPreviewImg(null);
          setPreviewMeta(
            res.windowLabel
              ? {
                  title: res.title || targetName,
                  windowLabel: res.windowLabel,
                  seriesCount: res.seriesCount || 0,
                  elapsedMs: res.elapsedMs || 0,
                }
              : null
          );
          setPreviewErr(res.error || 'Нет серий данных за выбранный интервал');
        }
      } catch (err: any) {
        if (ac.signal.aborted || err?.name === 'AbortError') return;
        setPreviewErr(err.message);
      } finally {
        if (previewAbortRef.current === ac) {
          setPreviewLoading(false);
        }
      }
    },
    [id, buildChartVarsMap, buildPreviewSignature, applyCachedPreview, clearAutoPreviewTimer]
  );

  const collapseEditor = useCallback(() => {
    clearAutoPreviewTimer();
    previewAbortRef.current?.abort();
    setPreviewLoading(false);
    setPreviewImg(null);
    setPreviewErr(null);
    setPreviewMeta(null);
    setQueryDiags({});
    setExpandedDiagByKey({});
    setEditorOpen(false);
    setSelectedId(null);
    setBaselineJson('');
  }, [clearAutoPreviewTimer]);

  const loadIntoEditor = useCallback(
    (
      tpl: any | null,
      shouldAutoPreview = false,
      preservePreview = false,
      focusOpts?: { focusTitle?: boolean; selectTitle?: boolean; scrollToRow?: boolean }
    ) => {
      clearAutoPreviewTimer();
      if (!preservePreview) {
        if (previewAbortRef.current) previewAbortRef.current.abort();
        setPreviewLoading(false);
        setPreviewImg(null);
        setPreviewErr(null);
        setPreviewMeta(null);
        setQueryDiags({});
        setExpandedDiagByKey({});
      }

      setEditorOpen(true);

      if (!tpl) {
        setSelectedId(null);
        const defName = '';
        const defUnit = '';
        const defQs = [mkChartQuery()];
        const defVars: { name: string; value: string }[] = [];
        setName(defName);
        setUnit(defUnit);
        setEnabled(true);
        setQueries(defQs);
        setChartVarRows(defVars);
        setLocalVarsExpanded(false);
        setBaselineJson(makeSnapshot(defName, defUnit, true, defQs, defVars));
        setTimeout(() => {
          newDraftRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          if (focusOpts?.focusTitle !== false) {
            titleInputRef.current?.focus({ preventScroll: true });
          }
        }, 35);
        return;
      }

      const targetId: number | null = tpl.id ?? null;
      setSelectedId(targetId);
      const tName = tpl.name || '';
      const tUnit = tpl.unit || '';
      const tEn = tpl.enabled !== false;
      const tQs: ChartQueryDraft[] =
        tpl.queries?.length > 0
          ? tpl.queries.map((q: any) => mkChartQuery(q.promql || '', q.legend || '', normalizeSourceId(q.sourceId)))
          : [mkChartQuery()];
      const tVars = Object.entries(tpl.variables || {}).map(([k, v]) => ({
        name: k,
        value: String(v ?? ''),
      }));

      setName(tName);
      setUnit(tUnit);
      setEnabled(tEn);
      setQueries(tQs);
      setChartVarRows(tVars);
      setLocalVarsExpanded(tVars.length > 0);

      if (targetId == null) {
        const emptySnap = makeSnapshot('', '', true, [mkChartQuery()], []);
        const loadedSnap = makeSnapshot(tName, tUnit, tEn, tQs, tVars);
        setBaselineJson(loadedSnap !== emptySnap ? emptySnap : '__UNSAVED_COPIED_DRAFT__');
        setTimeout(() => {
          newDraftRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          if (focusOpts?.focusTitle !== false) {
            titleInputRef.current?.focus({ preventScroll: true });
            if (focusOpts?.selectTitle) titleInputRef.current?.select();
          }
        }, 35);
      } else {
        setBaselineJson(makeSnapshot(tName, tUnit, tEn, tQs, tVars));
        if (focusOpts?.scrollToRow || focusOpts?.focusTitle) {
          setTimeout(() => {
            if (focusOpts.scrollToRow) {
              chartRowRefs.current[targetId]?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }
            if (focusOpts.focusTitle) {
              titleInputRef.current?.focus({ preventScroll: true });
              if (focusOpts.selectTitle) titleInputRef.current?.select();
            }
          }, 45);
        }
      }

      if (shouldAutoPreview && tQs.some((q) => q.promql.trim())) {
        const latest = editorLatestRef.current;
        const cacheKey = buildPreviewSignature({
          targetName: tName,
          targetUnit: tUnit,
          targetQueries: tQs,
          targetVars: tVars,
          targetSrc: latest.previewSrc,
          globalVars: latest.variables,
        });
        const cached = previewCacheRef.current.get(cacheKey);
        if (cached) {
          previewCacheRef.current.delete(cacheKey);
          previewCacheRef.current.set(cacheKey, cached);
          applyCachedPreview(cached, tQs);
        } else {
          autoPreviewTimerRef.current = window.setTimeout(() => {
            autoPreviewTimerRef.current = null;
            void triggerPreview({ name: tName, unit: tUnit, queries: tQs, chartVars: tVars });
          }, AUTO_PREVIEW_DEBOUNCE_MS);
        }
      }
    },
    [triggerPreview, clearAutoPreviewTimer, buildPreviewSignature, applyCachedPreview]
  );

  const hydratedScriptIdRef = useRef<string | null>(null);

  useEffect(() => {
    const validIds = new Set<number>(templates.map((t: any) => t.id));
    setCheckedIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<number>();
      for (const cid of prev) {
        if (validIds.has(cid)) next.add(cid);
        else changed = true;
      }
      return changed ? next : prev;
    });
    setExpandedIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<number>();
      for (const eid of prev) {
        if (validIds.has(eid)) next.add(eid);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [templates]);

  useEffect(() => {
    if (!data) return;
    const scriptKey = String(id ?? '');
    if (data.script?.id != null && String(data.script.id) !== scriptKey) return;
    const nextTemplates = data.templates || [];
    setTemplates(nextTemplates);
    const validIds = new Set<number>(nextTemplates.map((t: any) => t.id));
    setCheckedIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<number>();
      for (const cid of prev) {
        if (validIds.has(cid)) next.add(cid);
        else changed = true;
      }
      return changed ? next : prev;
    });
    setVariables(data.variables || []);
    if (hydratedScriptIdRef.current !== scriptKey) {
      hydratedScriptIdRef.current = scriptKey;
      setPreviewSrc(data.runs?.length > 0 ? `run:${data.runs[0].id}` : 'live:15');
      if (nextTemplates.length === 1) {
        loadIntoEditor(nextTemplates[0], false);
      } else {
        collapseEditor();
      }
    }
  }, [data, id, loadIntoEditor, collapseEditor]);

  const handleSaveChart = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!canEdit || !editorOpen || savingRef.current) return;
    if (!name.trim()) {
      toast.error('Введите заголовок графика');
      titleInputRef.current?.focus();
      return;
    }
    const nonEmptyQueries = queries
      .filter((q) => q.promql.trim())
      .map(({ promql, legend, sourceId }) => ({ promql, legend, sourceId: sourceId ?? null }));
    if (nonEmptyQueries.length === 0) {
      toast.error('Введите хотя бы один PromQL-запрос');
      return;
    }
    savingRef.current = true;
    setSaving(true);
    try {
      const res = await apiFetch(`/api/v1/scripts/${id}/charts/save`, {
        method: 'POST',
        body: {
          id: selectedId,
          name: name.trim(),
          unit: unit.trim(),
          enabled,
          queries: nonEmptyQueries,
          variables: buildChartVarsMap(chartVarRows),
        },
      });
      setTemplates(res.templates || []);
      if (res.template) loadIntoEditor(res.template, false, true);
      invalidateScriptChartCaches();
      toast.success(res.message || 'График сохранён');
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleDuplicateChart = useCallback(
    async (targetId: number) => {
      const latest = editorLatestRef.current;
      if (!latest.canEdit || latest.duplicatingId !== null) return;
      if (!(await confirmDiscardIfDirty(latest.isDirty, confirm))) return;
      setDuplicatingId(targetId);
      try {
        const res = await apiFetch(`/api/v1/scripts/${id}/charts/${targetId}/duplicate`, {
          method: 'POST',
        });
        const nextList = res.templates || [];
        setTemplates(nextList);
        invalidateScriptChartCaches();
        const newTpl = res.template;
        if (newTpl) {
          const curSearch = editorLatestRef.current.searchText;
          const curFilter = editorLatestRef.current.filterMode;
          const qLower = curSearch.trim().toLowerCase();
          const matchesSearch =
            !qLower ||
            (newTpl.name || '').toLowerCase().includes(qLower) ||
            (newTpl.queries || []).some((x: any) => (x.promql || '').toLowerCase().includes(qLower));
          if (!matchesSearch) {
            setSearchText('');
          }
          if (
            (curFilter === 'on' && !newTpl.enabled) ||
            (curFilter === 'off' && newTpl.enabled) ||
            curFilter === 'missing'
          ) {
            setFilterMode('all');
          }
          loadIntoEditor(newTpl, false, false, {
            focusTitle: true,
            selectTitle: true,
            scrollToRow: true,
          });
        }
        toast.success(res.message || 'Создана копия графика');
      } catch (err: any) {
        toast.error(err.message);
      } finally {
        setDuplicatingId(null);
      }
    },
    [id, confirm, invalidateScriptChartCaches, loadIntoEditor]
  );

  // Keyboard shortcuts: Ctrl+Enter -> Preview, Ctrl+S / Cmd+S -> Save (always suppresses browser Save Page As)
  const shortcutRef = useRef({ preview: () => {}, save: () => {} });
  shortcutRef.current = {
    preview: () => {
      if (editorOpen) triggerPreview({ forceRefresh: true });
    },
    save: () => {
      if (!canEdit || !editorOpen || savingRef.current) return;
      if (selectedId !== null && !isDirty) {
        toast.info('Все изменения графика уже сохранены');
        return;
      }
      void handleSaveChart();
    },
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || openModalStack.length > 0) return;
      const isMod = e.ctrlKey || e.metaKey;
      if (!isMod || e.altKey) return;
      if (e.key === 'Enter') {
        if (!editorOpen) return;
        e.preventDefault();
        shortcutRef.current.preview();
      } else if (
        !e.shiftKey &&
        (e.code === 'KeyS' || e.key.toLowerCase() === 's' || e.key === 'ы' || e.key === 'Ы')
      ) {
        e.preventDefault();
        shortcutRef.current.save();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editorOpen]);

  // Combined variables map (script global + local chart overrides)
  const effectiveVarsMap = useMemo(() => {
    const m: Record<string, string> = {};
    variables.forEach((v) => {
      m[v.name] = v.value;
    });
    chartVarRows.forEach((r) => {
      const k = r.name.trim().replace(/^\$/, '');
      if (k) m[k] = r.value;
    });
    return m;
  }, [variables, chartVarRows]);

  const effectiveVarNames = useMemo(() => Object.keys(effectiveVarsMap), [effectiveVarsMap]);

  // Referenced variables in current editor
  const editorVarRefs = useMemo(
    () => (editorOpen ? extractVarRefs([name, ...queries.map((q) => q.promql)]) : EMPTY_MISSING_VARS),
    [editorOpen, name, queries]
  );

  const prevMissingEditorVarsRef = useRef<string[]>(EMPTY_MISSING_VARS);
  const missingEditorVars = useMemo(() => {
    const next = editorVarRefs.filter((v) => !Object.prototype.hasOwnProperty.call(effectiveVarsMap, v));
    if (next.length === 0) {
      prevMissingEditorVarsRef.current = EMPTY_MISSING_VARS;
      return EMPTY_MISSING_VARS;
    }
    const prev = prevMissingEditorVarsRef.current;
    if (prev.length === next.length && prev.every((v, i) => v === next[i])) {
      return prev;
    }
    prevMissingEditorVarsRef.current = next;
    return next;
  }, [editorVarRefs, effectiveVarsMap]);

  const scriptVarNamesSet = useMemo(() => new Set(variables.map((v) => v.name)), [variables]);

  // Decoupled missing variables across saved templates (recomputes ONLY when templates or script variables change)
  const savedMissingVarsByTemplateId = useMemo(() => {
    const map = new Map<number, string[]>();
    for (const t of templates) {
      const localVars = t.variables || {};
      const refs = extractVarRefs([t.name || '', ...(t.queries || []).map((q: any) => q.promql || '')]);
      const missing = refs.filter(
        (r) => !scriptVarNamesSet.has(r) && !Object.prototype.hasOwnProperty.call(localVars, r)
      );
      map.set(t.id, missing.length > 0 ? missing : EMPTY_MISSING_VARS);
    }
    return map;
  }, [templates, scriptVarNamesSet]);

  // Missing variables per template id (merges live missingEditorVars for the single active template without rescanning saved templates)
  const missingVarsByTemplateId = useMemo(() => {
    if (!editorOpen || selectedId == null) return savedMissingVarsByTemplateId;
    if (savedMissingVarsByTemplateId.get(selectedId) === missingEditorVars) {
      return savedMissingVarsByTemplateId;
    }
    const map = new Map(savedMissingVarsByTemplateId);
    map.set(selectedId, missingEditorVars);
    return map;
  }, [savedMissingVarsByTemplateId, editorOpen, selectedId, missingEditorVars]);

  // Missing variables across ALL saved templates
  const allMissingScriptVars = useMemo(() => {
    const missing = new Set<string>();
    templates.forEach((t) => {
      const list = missingVarsByTemplateId.get(t.id) || EMPTY_MISSING_VARS;
      list.forEach((r) => missing.add(r));
    });
    return Array.from(missing);
  }, [templates, missingVarsByTemplateId]);

  const missingVarsChartCount = useMemo(
    () => templates.filter((t) => (missingVarsByTemplateId.get(t.id)?.length || 0) > 0).length,
    [templates, missingVarsByTemplateId]
  );

  useEffect(() => {
    if (filterMode === 'missing' && missingVarsChartCount === 0) {
      setFilterMode('all');
    }
  }, [filterMode, missingVarsChartCount]);

  const resolvedTitleHint = useMemo(() => {
    if (!name.includes('$') && !name.includes('[[')) return null;
    const res = resolveVarsInText(name, effectiveVarsMap);
    return res !== name ? res : null;
  }, [name, effectiveVarsMap]);

  const itemIndexById = useMemo(
    () => new Map<number, number>(templates.map((it, i) => [it.id, i])),
    [templates]
  );

  // Filtered chart list
  const filteredTemplates = useMemo(() => {
    const q = deferredSearchText.trim().toLowerCase();
    return templates.filter((t) => {
      if (filterMode === 'on' && !t.enabled) return false;
      if (filterMode === 'off' && t.enabled) return false;
      if (filterMode === 'missing' && (missingVarsByTemplateId.get(t.id)?.length || 0) === 0) return false;
      if (!q) return true;
      const inName = (t.name || '').toLowerCase().includes(q);
      const inQ = (t.queries || []).some((x: any) => (x.promql || '').toLowerCase().includes(q));
      return inName || inQ;
    });
  }, [templates, deferredSearchText, filterMode, missingVarsByTemplateId]);

  const areAllVisibleExpanded = useMemo(
    () =>
      filteredTemplates.length > 0 &&
      filteredTemplates.every((t) => expandedIds.has(t.id) || (editorOpen && selectedId === t.id)),
    [filteredTemplates, expandedIds, editorOpen, selectedId]
  );

  const reorderTemplates = useCallback(
    async (nextOrderedIds: number[]) => {
      if (!editorLatestRef.current.canEdit) return;
      try {
        const res = await apiFetch(`/api/v1/scripts/${id}/charts/reorder`, {
          method: 'POST',
          body: { ids: nextOrderedIds },
        });
        setTemplates(res.templates || []);
        invalidateScriptChartCaches();
      } catch (err: any) {
        toast.error(err.message);
      }
    },
    [id, invalidateScriptChartCaches]
  );

  const moveTemplateByOffset = useCallback(
    (tid: number, delta: -1 | 1) => {
      const ids = editorLatestRef.current.templates.map((t: any) => t.id);
      const idx = ids.indexOf(tid);
      const nextIdx = idx + delta;
      if (idx < 0 || nextIdx < 0 || nextIdx >= ids.length) return;
      [ids[idx], ids[nextIdx]] = [ids[nextIdx], ids[idx]];
      void reorderTemplates(ids);
    },
    [reorderTemplates]
  );

  const exportChartsJson = (subsetOnly: boolean) => {
    const srcList = subsetOnly && checkedIds.size > 0 ? templates.filter((t) => checkedIds.has(t.id)) : templates;
    if (srcList.length === 0) return;
    const scriptVarsObj: Record<string, string> = {};
    const varMap = new Map<string, string>();
    variables.forEach((v: any) => {
      if (v.name) {
        const valStr = String(v.value ?? '');
        scriptVarsObj[v.name] = valStr;
        varMap.set(v.name, valStr);
      }
    });
    srcList.forEach((t: any) => {
      if (t.variables && typeof t.variables === 'object') {
        Object.entries(t.variables).forEach(([k, val]) => {
          if (!varMap.has(k)) varMap.set(k, String(val ?? ''));
        });
      }
    });
    const payload = {
      x_k6lab: {
        version: 1,
        variables: scriptVarsObj,
      },
      dashboard: {
        title: `${data?.script?.name || 'script'} — графики отчёта`,
        x_k6lab: {
          version: 1,
          variables: scriptVarsObj,
        },
        templating: {
          list: Array.from(varMap.entries()).map(([vName, vVal]) => ({
            name: vName,
            type: 'custom',
            current: { value: vVal, text: vVal },
          })),
        },
        panels: srcList.map((t: any, pIdx: number) => {
          const panelVars = t.variables && typeof t.variables === 'object' ? { ...t.variables } : {};
          const firstSourceId = normalizeSourceId(
            (t.queries || []).find((q: any) => normalizeSourceId(q.sourceId) != null)?.sourceId
          );
          return {
            id: pIdx + 1,
            type: 'timeseries',
            title: t.name,
            fieldConfig: { defaults: { unit: t.unit || '' } },
            x_k6lab: {
              enabled: t.enabled !== false,
              sourceId: firstSourceId,
              variables: panelVars,
            },
            targets: (t.queries || []).map((q: any, qIdx: number) => ({
              refId: String.fromCharCode(65 + (qIdx % 26)),
              datasource: { type: 'prometheus' },
              expr: q.promql || '',
              legendFormat: q.legend || '',
              x_k6lab: {
                sourceId: normalizeSourceId(q.sourceId),
              },
            })),
          };
        }),
      },
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const safeName = (data?.script?.name || `script-${id}`).replace(/[\\/:*?"<>|\r\n]+/g, '_');
    a.href = url;
    a.download = `charts-${safeName}.json`;
    a.click();
    URL.revokeObjectURL(url);
    toast.success(`Экспортировано графиков: ${srcList.length}`);
  };

  const handleSaveGlobalVariable = async (varName: string, varVal: string) => {
    const cleanName = varName.trim().replace(/^\$/, '');
    if (!cleanName || savingInlineVarRef.current) return;
    savingInlineVarRef.current = true;
    try {
      const res = await apiFetch(`/api/v1/scripts/${id}/charts/variables/save`, {
        method: 'POST',
        body: { name: cleanName, value: varVal },
      });
      setVariables(res.variables || []);
      invalidateScriptChartCaches();
      setInlineVarEditId(null);
      setInlineVarAdding(false);
      setInlineNewName('');
      setInlineNewVal('');
      toast.success(`Переменная $${res.name || cleanName} сохранена`);
      if (editorOpen && (previewImg != null || previewErr != null)) {
        setTimeout(() => triggerPreview(), 30);
      }
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      savingInlineVarRef.current = false;
    }
  };

  const openInlineMissingVariable = useCallback(
    (varName: string) => {
      if (!canEdit) return;
      cancellingInlineVarRef.current = false;
      setInlineVarEditId(null);
      setInlineNewName(varName);
      setInlineNewVal('');
      setInlineVarAdding(true);
      setTimeout(() => {
        varToolbarRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }, 20);
    },
    [canEdit]
  );

  const handleRowRegisterRef = useCallback((tid: number, el: HTMLDivElement | null) => {
    chartRowRefs.current[tid] = el;
  }, []);

  const handleRowDragStart = useCallback((tid: number) => {
    dragSrcIdRef.current = tid;
  }, []);

  const handleRowDragEnd = useCallback(() => {
    dragSrcIdRef.current = null;
  }, []);

  const handleRowDragOver = useCallback((tid: number, e: React.DragEvent<HTMLDivElement>) => {
    if (editorLatestRef.current.canEdit && dragSrcIdRef.current != null && dragSrcIdRef.current !== tid) {
      e.preventDefault();
    }
  }, []);

  const handleRowDrop = useCallback(
    (tid: number) => {
      const srcId = dragSrcIdRef.current;
      const latest = editorLatestRef.current;
      if (!latest.canEdit || srcId == null || srcId === tid) return;
      const ids = latest.templates.map((x: any) => x.id);
      const from = ids.indexOf(srcId);
      const to = ids.indexOf(tid);
      if (from < 0 || to < 0) return;
      ids.splice(from, 1);
      ids.splice(to, 0, srcId);
      dragSrcIdRef.current = null;
      void reorderTemplates(ids);
    },
    [reorderTemplates]
  );

  const handleRowToggleCheck = useCallback((tid: number, nextChecked: boolean) => {
    setCheckedIds((prev) => {
      if (prev.has(tid) === nextChecked) return prev;
      const next = new Set(prev);
      if (nextChecked) next.add(tid);
      else next.delete(tid);
      return next;
    });
  }, []);

  const handleRowToggleEnabled = useCallback(
    async (tid: number, en: boolean) => {
      if (!editorLatestRef.current.canEdit) return;
      await apiFetch(`/api/v1/scripts/${id}/charts/${tid}/toggle`, {
        method: 'POST',
        body: { enabled: en },
      });
      setTemplates((prev) => prev.map((item) => (item.id === tid ? { ...item, enabled: en } : item)));
      if (editorLatestRef.current.selectedId === tid) syncSelectedBaselineEnabled(en);
      invalidateScriptChartCaches();
    },
    [id, syncSelectedBaselineEnabled, invalidateScriptChartCaches]
  );

  const expandedIdsRef = useRef(expandedIds);
  expandedIdsRef.current = expandedIds;

  const handleRowClick = useCallback(
    async (t: any) => {
      const latest = editorLatestRef.current;
      const isExpanded = latest.editorOpen && latest.selectedId === t.id;
      const isBulkOpen = !isExpanded && expandedIdsRef.current.has(t.id);
      if (isExpanded) {
        const ok = await confirmDiscardIfDirty(latest.isDirty, confirm);
        if (!ok) return;
        setExpandedIds((prev) => {
          if (!prev.has(t.id)) return prev;
          const next = new Set(prev);
          next.delete(t.id);
          return next;
        });
        collapseEditor();
      } else if (isBulkOpen) {
        setExpandedIds((prev) => {
          if (!prev.has(t.id)) return prev;
          const next = new Set(prev);
          next.delete(t.id);
          return next;
        });
      } else {
        if (latest.canEdit) {
          const ok = await confirmDiscardIfDirty(latest.isDirty, confirm);
          if (!ok) return;
        }
        loadIntoEditor(t, latest.autoPreview);
      }
    },
    [confirm, collapseEditor, loadIntoEditor]
  );

  const handleRowQuickPreview = useCallback(
    async (t: any) => {
      const latest = editorLatestRef.current;
      if (latest.editorOpen && latest.selectedId === t.id) {
        void triggerPreview({ forceRefresh: true });
      } else {
        if (latest.canEdit) {
          const ok = await confirmDiscardIfDirty(latest.isDirty, confirm);
          if (!ok) return;
        }
        loadIntoEditor(t, true);
      }
    },
    [confirm, loadIntoEditor, triggerPreview]
  );

  const handleRowCopyQueryPromql = useCallback(async (copyKey: string, promql: string) => {
    const ok = await copyTextToClipboard(promql);
    if (!ok) return;
    setCopiedQueryBadgeKey(copyKey);
    if (copiedQueryTimerRef.current !== null) {
      window.clearTimeout(copiedQueryTimerRef.current);
    }
    copiedQueryTimerRef.current = window.setTimeout(() => {
      copiedQueryTimerRef.current = null;
      setCopiedQueryBadgeKey(null);
    }, 1600);
  }, []);

  const handleRowOpenInEditor = useCallback(
    async (t: any) => {
      const latest = editorLatestRef.current;
      if (latest.canEdit) {
        const ok = await confirmDiscardIfDirty(latest.isDirty, confirm);
        if (!ok) return;
      }
      loadIntoEditor(t, latest.autoPreview);
    },
    [confirm, loadIntoEditor]
  );

  const handleDeleteGlobalVariable = async (varId: number) => {
    try {
      const res = await apiFetch(`/api/v1/scripts/${id}/charts/variables/${varId}/delete`, {
        method: 'POST',
      });
      if (res.variables) setVariables(res.variables);
      setInlineVarEditId(null);
      invalidateScriptChartCaches();
    } catch (err: any) {
      toast.error(err.message);
    }
  };

  const openVarsModal = () => {
    const edits: Record<number, string> = {};
    variables.forEach((v) => {
      edits[v.id] = v.value;
    });
    setVarEdits(edits);
    setVarsOpen(true);
  };

  const openCopyModal = async () => {
    try {
      const res = await apiFetch(`/api/v1/scripts/${id}/charts/other-scripts`);
      const list = res.scripts || [];
      setOtherScripts(list);
      setCopySearch('');
      if (list[0]) {
        setSrcScriptId(String(list[0].id));
        setCopySelectedTids(new Set((list[0].templates || []).map((t: any) => t.id)));
      }
      setCopyOpen(true);
    } catch (err: any) {
      toast.error(err.message);
    }
  };

  const openStyleModal = (chartStyleObj: any) => {
    const nextTheme = chartStyleObj.theme || 'DARK';
    const nextWidth = chartStyleObj.width || 1100;
    const nextHeight = chartStyleObj.height || 320;
    const nextLegend = chartStyleObj.legend || 'BOTTOM';
    const nextStats = chartStyleObj.stats !== false;
    const nextMaxLegend = chartStyleObj.maxLegend || 20;
    const nextAutoWidth = chartStyleObj.autoWidth !== false;
    const nextSortBy = chartStyleObj.sortBy || 'NONE';
    const nextSortDir = chartStyleObj.sortDir || 'DESC';
    const nextAbsTime = !!chartStyleObj.absoluteTime;
    const nextSkipWarmup = !!chartStyleObj.skipWarmup;
    setStTheme(nextTheme);
    setStWidth(nextWidth);
    setStHeight(nextHeight);
    setStLegend(nextLegend);
    setStStats(nextStats);
    setStMaxLegend(nextMaxLegend);
    setStAutoWidth(nextAutoWidth);
    setStSortBy(nextSortBy);
    setStSortDir(nextSortDir);
    setStAbsTime(nextAbsTime);
    setStSkipWarmup(nextSkipWarmup);
    const sp = new URLSearchParams({
      theme: nextTheme,
      width: String(nextWidth),
      height: String(nextHeight),
      legend: nextLegend,
      stats: String(nextStats),
      maxLegend: String(nextMaxLegend),
      autoWidth: String(nextAutoWidth),
      sortBy: nextSortBy,
      sortDir: nextSortDir,
      timeAxis: nextAbsTime ? 'abs' : 'rel',
      skipWarmup: String(nextSkipWarmup),
      seriesCount: '6',
    });
    setDebouncedStylePreviewUrl(`/api/v1/settings/report-charts/preview.png?${sp.toString()}`);
    setStyleOpen(true);
  };

  if (isLoading || !data) return <Spinner label="Загрузка студии графиков отчёта…" />;

  const enabledCount = templates.filter((t) => t.enabled).length;
  const disabledCount = templates.length - enabledCount;
  const chartStyle = data.chartStyle || {};
  const existingNamesSet = copyOpen
    ? new Set(templates.map((t) => (t.name || '').trim().toLowerCase()))
    : null;
  const selectedSrcScript = copyOpen ? otherScripts.find((s) => String(s.id) === srcScriptId) : null;
  const filteredSrcTemplates = copyOpen
    ? (selectedSrcScript?.templates || []).filter((t: any) =>
        (t.name || '').toLowerCase().includes(copySearch.trim().toLowerCase())
      )
    : [];
  const isListFiltered = Boolean(deferredSearchText.trim()) || filterMode !== 'all';
  const activeLocalVarCount = editorOpen ? chartVarRows.filter((r) => r.name.trim()).length : 0;

  const editorDistinctSids = Array.from(new Set(queries.map((q) => normalizeSourceId(q.sourceId))));
  const editorPrimarySid = editorDistinctSids[0] ?? null;

  const renderExpandedChartEditor = () => (
    <div className="border-t border-slate-200/80 bg-slate-50/50 px-4 py-3.5 text-xs dark:border-[#1e283c] dark:bg-[#0c111b]">
      <form onSubmit={handleSaveChart} className="space-y-3.5">
        {/* Сетка основных параметров графика */}
        <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-start">
          <div className="md:col-span-6 space-y-1">
            <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
              Заголовок графика *
            </label>
            <Input
              ref={titleInputRef}
              required
              disabled={!canEdit}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Утилизация CPU серверов ($env)"
            />
            {resolvedTitleHint && (
              <div className="text-[11px] text-indigo-600 dark:text-indigo-300 truncate">
                В отчёте: <span className="font-semibold">{resolvedTitleHint}</span>
              </div>
            )}
          </div>

          <div className="md:col-span-3 space-y-1">
            <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
              Единица измерения
            </label>
            <Input
              list="chart-unit-options"
              disabled={!canEdit}
              value={unit}
              onChange={(e) => setUnit(e.target.value)}
              placeholder="%, мс, оп/с, Б/с"
            />
            <datalist id="chart-unit-options">
              <option value="%" />
              <option value="мс" />
              <option value="с" />
              <option value="оп/с" />
              <option value="Б" />
              <option value="Б/с" />
              <option value="МБ" />
              <option value="шт" />
            </datalist>
          </div>

          <div className="md:col-span-3 space-y-1">
            <label className="flex items-center justify-between text-[11px] font-medium text-slate-600 dark:text-slate-400">
              <span>Источник Prometheus</span>
              {editorDistinctSids.length > 1 && (
                <span className="text-[10px] text-purple-600 dark:text-purple-300">смешанные</span>
              )}
            </label>
            <PromSourceSelect
              alwaysVisible
              disabled={!canEdit}
              value={editorPrimarySid}
              onChange={(sid) => {
                setQueries((prev) => prev.map((q) => ({ ...q, sourceId: sid })));
              }}
              className="w-full h-8.5 justify-between"
            />
          </div>
        </div>

        {/* Компактная полоса локальных переопределений $var этого графика */}
        {(localVarsExpanded || chartVarRows.length > 0 || missingEditorVars.length > 0) && (
          <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-slate-200/90 bg-white px-2.5 py-1.5 dark:border-[#232e44] dark:bg-[#111723]">
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500 dark:text-slate-400 mr-1">
              <Variable className="h-3 w-3 text-indigo-500" />
              Локальные $var:
            </span>

            {canEdit &&
              missingEditorVars.map((mv) => (
                <button
                  key={mv}
                  type="button"
                  onClick={() => {
                    setLocalVarsExpanded(true);
                    setChartVarRows((prev) => [...prev, { name: mv, value: '' }]);
                  }}
                  title={`Задать локальное значение $${mv} для этого графика`}
                  className="inline-flex items-center gap-1 rounded-md border border-amber-300/80 bg-amber-50 px-1.5 py-0.5 font-mono text-[11px] font-medium text-amber-800 hover:bg-amber-100 dark:border-amber-400/35 dark:bg-amber-500/15 dark:text-amber-200 dark:hover:bg-amber-500/25 cursor-pointer"
                >
                  <AlertTriangle className="h-2.5 w-2.5" />+ ${mv}
                </button>
              ))}

            {chartVarRows.map((vr, vIdx) => (
              <div
                key={vIdx}
                className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-1.5 py-0.5 dark:border-[#2d3a54] dark:bg-[#0b0f18]"
              >
                <span className="font-mono text-[11px] text-indigo-600 dark:text-indigo-300">$</span>
                <input
                  type="text"
                  value={vr.name}
                  disabled={!canEdit}
                  onChange={(e) =>
                    setChartVarRows((prev) =>
                      prev.map((it, i) =>
                        i === vIdx ? { ...it, name: e.target.value.replace(/^\$/, '') } : it
                      )
                    )
                  }
                  placeholder="var"
                  className="w-24 bg-transparent font-mono text-[11px] font-semibold text-slate-800 placeholder:text-slate-400 focus:outline-none dark:text-slate-100"
                />
                <span className="text-slate-400">=</span>
                <input
                  type="text"
                  value={vr.value}
                  disabled={!canEdit}
                  onChange={(e) =>
                    setChartVarRows((prev) =>
                      prev.map((it, i) => (i === vIdx ? { ...it, value: e.target.value } : it))
                    )
                  }
                  placeholder="значение"
                  className="w-36 sm:w-44 bg-transparent font-mono text-[11px] text-slate-800 placeholder:text-slate-400 focus:outline-none dark:text-slate-100"
                />
                {canEdit && (
                  <button
                    type="button"
                    onClick={() => setChartVarRows((prev) => prev.filter((_, i) => i !== vIdx))}
                    className="text-slate-400 hover:text-rose-500 cursor-pointer"
                    title="Удалить локальную переменную"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            ))}

            {canEdit && (
              <button
                type="button"
                onClick={() => setChartVarRows((prev) => [...prev, { name: '', value: '' }])}
                className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-indigo-600 hover:bg-indigo-50 dark:text-indigo-400 dark:hover:bg-indigo-500/15 cursor-pointer"
              >
                <Plus className="h-3 w-3" />
                Добавить
              </button>
            )}
          </div>
        )}

        {/* Список запросов PromQL без двойных/тройных вложенных карточек */}
        <div className="rounded-xl border border-slate-200/95 bg-white divide-y divide-slate-100 dark:border-[#232e44] dark:bg-[#111723] dark:divide-[#1e283c]">
          {queries.map((qItem, qIdx) => {
            const letter = String.fromCharCode(65 + (qIdx % 26));
            const qKey = qItem._qid;
            const diag = queryDiags[qKey];

            return (
              <div key={qKey} className="p-3 space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex h-5.5 w-5.5 items-center justify-center rounded-md bg-indigo-600 font-mono text-[11px] font-bold text-white shrink-0">
                    {letter}
                  </span>

                  <label className="inline-flex items-center gap-1.5 rounded-md border border-slate-200/90 bg-slate-50/80 px-2 h-6 dark:border-[#2d3a54] dark:bg-[#0b0f18]">
                    <span className="text-[11px] text-slate-500 dark:text-slate-400 shrink-0">Легенда:</span>
                    <input
                      type="text"
                      value={qItem.legend}
                      disabled={!canEdit}
                      onChange={(e) =>
                        setQueries((prev) =>
                          prev.map((it) => (it._qid === qKey ? { ...it, legend: e.target.value } : it))
                        )
                      }
                      placeholder="{{instance}}"
                      className="w-36 sm:w-52 bg-transparent font-mono text-[11px] text-slate-800 placeholder:text-slate-400 focus:outline-none dark:text-slate-100 dark:placeholder:text-slate-500"
                    />
                  </label>

                  <PromSourceSelect
                    compact
                    disabled={!canEdit}
                    value={qItem.sourceId ?? null}
                    onChange={(sid) =>
                      setQueries((prev) =>
                        prev.map((it) => (it._qid === qKey ? { ...it, sourceId: sid } : it))
                      )
                    }
                  />

                  {diag && (
                    <div className="inline-flex items-center gap-1.5">
                      {diag.error ? (
                        <Badge variant="danger">✗ Ошибка</Badge>
                      ) : (diag.seriesCount || 0) > 0 ? (
                        <Badge variant="success">✓ {diag.seriesCount} рядов</Badge>
                      ) : (
                        <Badge variant="warning">0 рядов</Badge>
                      )}
                      {diag.expandedPromql && (
                        <button
                          type="button"
                          onClick={() => setExpandedDiagByKey((p) => ({ ...p, [qKey]: !p[qKey] }))}
                          className="inline-flex items-center gap-1 text-[11px] text-indigo-600 hover:underline dark:text-indigo-400 cursor-pointer"
                        >
                          <FileCode2 className="h-3 w-3" />
                          Развёрнутый PromQL
                        </button>
                      )}
                    </div>
                  )}

                  {canEdit && (
                    <div className="flex items-center gap-0.5 ml-auto">
                      <button
                        type="button"
                        disabled={qIdx === 0}
                        title="Переместить запрос выше"
                        onClick={() => {
                          if (qIdx === 0) return;
                          setQueries((prev) => {
                            const next = [...prev];
                            [next[qIdx - 1], next[qIdx]] = [next[qIdx], next[qIdx - 1]];
                            return next;
                          });
                        }}
                        className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-25 dark:hover:bg-[#1c263a] dark:hover:text-slate-200 cursor-pointer"
                      >
                        <ArrowUp className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={qIdx >= queries.length - 1}
                        title="Переместить запрос ниже"
                        onClick={() => {
                          if (qIdx >= queries.length - 1) return;
                          setQueries((prev) => {
                            const next = [...prev];
                            [next[qIdx + 1], next[qIdx]] = [next[qIdx], next[qIdx + 1]];
                            return next;
                          });
                        }}
                        className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-25 dark:hover:bg-[#1c263a] dark:hover:text-slate-200 cursor-pointer"
                      >
                        <ArrowDown className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        title="Дублировать запрос"
                        onClick={() =>
                          setQueries((prev) => [
                            ...prev.slice(0, qIdx + 1),
                            mkChartQuery(qItem.promql, qItem.legend, qItem.sourceId ?? null),
                            ...prev.slice(qIdx + 1),
                          ])
                        }
                        className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-indigo-600 dark:hover:bg-[#1c263a] dark:hover:text-indigo-400 cursor-pointer"
                      >
                        <Copy className="h-3.5 w-3.5" />
                      </button>
                      {queries.length > 1 && (
                        <button
                          type="button"
                          title="Удалить запрос"
                          onClick={() => setQueries((prev) => prev.filter((it) => it._qid !== qKey))}
                          className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-500/15 dark:hover:text-rose-400 cursor-pointer"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  )}
                </div>

                <PromqlEditor
                  textareaRef={(el) => {
                    queryTaRefs.current[qKey] = el;
                  }}
                  rows={2}
                  disabled={!canEdit}
                  value={qItem.promql}
                  onChange={(val) =>
                    setQueries((prev) =>
                      prev.map((it) => (it._qid === qKey ? { ...it, promql: val } : it))
                    )
                  }
                  scriptId={id}
                  sourceId={qItem.sourceId ?? null}
                  variables={effectiveVarNames}
                  varValues={effectiveVarsMap}
                  allowMacros={true}
                  showToolbar={true}
                  showTestButton={true}
                  placeholder="100 - (avg by (instance) (rate(node_cpu_seconds_total{mode='idle'}[{range}])) * 100)"
                />

                {diag?.error && (
                  <div className="rounded-lg border border-rose-200 bg-rose-50/80 px-2.5 py-1.5 font-mono text-[11px] text-rose-700 dark:border-rose-500/40 dark:bg-rose-500/10 dark:text-rose-200">
                    {diag.error}
                  </div>
                )}

                {expandedDiagByKey[qKey] && diag?.expandedPromql && (
                  <div className="rounded-lg border border-slate-200 bg-slate-900 px-2.5 py-1.5 font-mono text-[11px] text-slate-100 break-all dark:border-[#2d3a54] dark:bg-[#070a10]">
                    {diag.expandedPromql}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Панель действий графика */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              loading={previewLoading}
              onClick={() => triggerPreview({ forceRefresh: true })}
              title="Выполнить рендер графика (Ctrl+Enter)"
            >
              <Eye className="h-3.5 w-3.5 text-indigo-500 dark:text-indigo-400" />
              Предпросмотр
            </Button>

            {canEdit && (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() =>
                    setQueries((prev) => [
                      ...prev,
                      mkChartQuery('', '', prev[prev.length - 1]?.sourceId ?? null),
                    ])
                  }
                >
                  <Plus className="h-3.5 w-3.5" />
                  Запрос
                </Button>

                {!localVarsExpanded && chartVarRows.length === 0 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      setLocalVarsExpanded(true);
                      setChartVarRows([{ name: '', value: '' }]);
                    }}
                  >
                    <Variable className="h-3.5 w-3.5" />+ Локальная $var
                  </Button>
                )}
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {selectedId != null && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={async () => {
                  const ok = await confirmDiscardIfDirty(isDirty, confirm);
                  if (!ok) return;
                  setExpandedIds((prev) => {
                    if (!prev.has(selectedId)) return prev;
                    const next = new Set(prev);
                    next.delete(selectedId);
                    return next;
                  });
                  collapseEditor();
                }}
              >
                <ChevronDown className="h-3.5 w-3.5 rotate-180" />
                Свернуть
              </Button>
            )}

            {canEdit && selectedId != null && (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  loading={duplicatingId === selectedId}
                  onClick={() => handleDuplicateChart(selectedId)}
                >
                  <Copy className="h-3.5 w-3.5" />
                  Дублировать
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="text-rose-600 hover:bg-rose-50 hover:text-rose-700 dark:text-rose-400 dark:hover:bg-rose-500/15"
                  onClick={async () => {
                    const ok = await confirm({
                      title: 'Удалить график?',
                      message: `График «${name}» будет удалён безвозвратно.`,
                    });
                    if (!ok) return;
                    const deletedId = selectedId;
                    const res = await apiFetch(`/api/v1/scripts/${id}/charts/${selectedId}/delete`, {
                      method: 'POST',
                    });
                    const nextTemplates = res.templates || [];
                    setTemplates(nextTemplates);
                    if (deletedId != null) {
                      setCheckedIds((prev) => {
                        if (!prev.has(deletedId)) return prev;
                        const next = new Set(prev);
                        next.delete(deletedId);
                        return next;
                      });
                    }
                    collapseEditor();
                    invalidateScriptChartCaches();
                  }}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Удалить
                </Button>
              </>
            )}

            {canEdit && isDirty && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                title="Отменить несохранённые правки"
                onClick={() => {
                  if (selectedId == null) {
                    collapseEditor();
                  } else {
                    const orig = templates.find((t) => t.id === selectedId) || null;
                    if (orig) loadIntoEditor(orig, false, true);
                    else collapseEditor();
                  }
                }}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Сбросить
              </Button>
            )}

            {canEdit && (
              <Button type="submit" size="sm" loading={saving} title="Ctrl+S">
                <Save className="h-3.5 w-3.5" />
                {selectedId != null ? 'Сохранить' : 'Создать график'}
              </Button>
            )}
          </div>
        </div>
      </form>

      {/* Инлайн-предпросмотр графика с табличной телеметрией */}
      {(previewErr || previewMeta || previewImg) && (
        <div className="mt-3.5 pt-3 border-t border-slate-200/80 dark:border-[#1e283c] space-y-2">
          {previewErr && (
            <div className="rounded-lg border border-rose-200 bg-rose-50/80 px-3 py-2 text-rose-700 dark:border-rose-500/40 dark:bg-rose-500/10 dark:text-rose-200">
              {previewErr}
            </div>
          )}

          {previewMeta && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
              <div className="flex flex-wrap items-center gap-3">
                <span>
                  Окно: <strong className="font-semibold text-slate-800 dark:text-slate-200">{previewMeta.windowLabel}</strong>
                </span>
                <span>
                  Временных рядов: <strong className="font-semibold text-slate-800 dark:text-slate-200">{previewMeta.seriesCount}</strong>
                </span>
                <span>
                  Ответ Prometheus: <strong className="font-semibold text-slate-800 dark:text-slate-200">{previewMeta.elapsedMs} мс</strong>
                </span>
              </div>

              {previewImg && (
                <div className="inline-flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => {
                      const safe = (name || previewMeta.title || 'chart').replace(/[\\/:*?"<>|\r\n]+/g, '_');
                      const a = document.createElement('a');
                      a.href = previewImg;
                      a.download = `${safe}.png`;
                      a.click();
                    }}
                    className="inline-flex items-center gap-1 text-slate-600 hover:text-indigo-600 hover:underline dark:text-slate-300 dark:hover:text-indigo-400 cursor-pointer"
                  >
                    <Download className="h-3 w-3" />
                    Скачать PNG
                  </button>
                  <button
                    type="button"
                    onClick={() => setZoomOpen(true)}
                    className="inline-flex items-center gap-1 font-medium text-indigo-600 hover:underline dark:text-indigo-400 cursor-pointer"
                  >
                    <Maximize2 className="h-3 w-3" />
                    Увеличить
                  </button>
                </div>
              )}
            </div>
          )}

          {previewImg && (
            <div
              onClick={() => setZoomOpen(true)}
              className="rounded-xl border border-slate-200/95 bg-white p-1.5 cursor-zoom-in dark:border-[#232e44] dark:bg-[#090d15]"
              title="Нажмите для увеличения"
            >
              <img src={previewImg} alt="Предпросмотр графика" className="w-full h-auto rounded-lg" />
            </div>
          )}
        </div>
      )}
    </div>
  );

  return (
    <div className="space-y-3 pb-10">
      <ScriptHead script={data.script} />

      {/* Панель основных действий и системного статуса */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {canEdit && (
            <Button
              size="sm"
              onClick={async () => {
                if (editorOpen && selectedId === null && !isDirty) {
                  newDraftRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                  titleInputRef.current?.focus({ preventScroll: true });
                  return;
                }
                const ok = await confirmDiscardIfDirty(isDirty, confirm);
                if (!ok) return;
                loadIntoEditor(null, false, false, { focusTitle: true });
              }}
            >
              <Plus className="h-4 w-4" />
              Добавить график
            </Button>
          )}

          {canEdit && (
            <Button variant="outline" size="sm" onClick={() => setGrafanaOpen(true)}>
              <Upload className="h-3.5 w-3.5" />
              Импорт дашборда
            </Button>
          )}

          {canEdit && isDirty && (
            <Button
              variant="success"
              size="sm"
              loading={saving}
              onClick={() => handleSaveChart()}
              title="Сохранить несохранённые изменения (Ctrl+S)"
            >
              <Save className="h-3.5 w-3.5" />
              Сохранить
            </Button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Badge variant={data.prometheusConfigured ? 'success' : 'warning'} dot>
            {data.prometheusConfigured ? 'Prometheus подключён' : 'Prometheus не настроен'}
          </Badge>

          {chartStyle.width && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => openStyleModal(chartStyle)}
              title="Настроить тему, размер и легенду PNG-графиков отчёта"
            >
              <Palette className="h-3.5 w-3.5 text-indigo-500 dark:text-indigo-400" />
              <span className="tabular-nums">
                {chartStyle.theme === 'LIGHT' ? 'Светлая' : 'Тёмная'} · {chartStyle.width}×{chartStyle.height}
              </span>
            </Button>
          )}

          {(canEdit || templates.length > 0) && (
            <div ref={moreMenuRef} className="relative">
              <Button
                ref={moreMenuBtnRef}
                variant="outline"
                size="sm"
                onClick={() => setMoreMenuOpen((v) => !v)}
                aria-haspopup="menu"
                aria-expanded={moreMenuOpen}
              >
                <MoreHorizontal className="h-4 w-4" />
                <span>Действия</span>
                <ChevronDown
                  className={cn(
                    'h-3.5 w-3.5 text-slate-400 transition-transform',
                    moreMenuOpen && 'rotate-180'
                  )}
                />
              </Button>

              {moreMenuOpen && (
                <div className="absolute right-0 top-full z-30 mt-1.5 w-64 overflow-hidden rounded-xl border border-slate-200 bg-white py-1 shadow-xl dark:border-[#2d3a54] dark:bg-[#111723]">
                  {canEdit && (
                    <button
                      type="button"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        openCopyModal();
                      }}
                      className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-xs text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#182132] cursor-pointer"
                    >
                      <Copy className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                      <span>Скопировать из другого скрипта…</span>
                    </button>
                  )}

                  {canEdit && (
                    <button
                      type="button"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        openVarsModal();
                      }}
                      className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#182132] cursor-pointer"
                    >
                      <span className="inline-flex items-center gap-2.5">
                        <Variable className="h-3.5 w-3.5 text-indigo-500 shrink-0" />
                        <span>Все переменные ($var)</span>
                      </span>
                      <span className="text-[11px] text-slate-400 tabular-nums">{variables.length}</span>
                    </button>
                  )}

                  {templates.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        exportChartsJson(false);
                      }}
                      className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#182132] cursor-pointer"
                    >
                      <span className="inline-flex items-center gap-2.5">
                        <Download className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                        <span>Экспорт всех в JSON</span>
                      </span>
                      <span className="text-[11px] text-slate-400 tabular-nums">{templates.length}</span>
                    </button>
                  )}

                  {canEdit && templates.length > 0 && (
                    <>
                      <div className="my-1 border-t border-slate-100 dark:border-[#1e283c]" />
                      <button
                        type="button"
                        onClick={async () => {
                          setMoreMenuOpen(false);
                          const ok = await confirm({
                            title: 'Удалить ВСЕ свои графики этого скрипта?',
                            message: 'Все графики отчёта этого скрипта будут удалены безвозвратно.',
                          });
                          if (!ok) return;
                          const res = await apiFetch(`/api/v1/scripts/${id}/charts/delete-all`, { method: 'POST' });
                          setTemplates(res.templates || []);
                          setCheckedIds(new Set());
                          collapseEditor();
                          invalidateScriptChartCaches();
                          toast.info('Все графики удалены');
                        }}
                        className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-xs text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-500/15 cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5 shrink-0" />
                        <span>Очистить все графики…</span>
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Компактная Grafana-панель переменных ($var) и окна живого предпросмотра */}
      <Card className="px-3 py-2 flex flex-wrap items-center justify-between gap-2.5">
        <div ref={varToolbarRef} className="flex flex-wrap items-center gap-1.5 min-w-0 flex-1">
          <button
            type="button"
            onClick={() => canEdit && openVarsModal()}
            title={canEdit ? 'Открыть полный список переменных скрипта' : 'Переменные скрипта'}
            className={cn(
              'inline-flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mr-1',
              canEdit && 'hover:text-indigo-600 dark:hover:text-indigo-400 cursor-pointer'
            )}
          >
            <Variable className="h-3.5 w-3.5 text-indigo-500 dark:text-indigo-400" />
            <span>$var</span>
          </button>

          {variables.map((v) => {
            const isEditingChip = canEdit && inlineVarEditId === v.id;
            if (isEditingChip) {
              return (
                <form
                  key={v.id}
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleSaveGlobalVariable(v.name, inlineVarEditValue);
                  }}
                  onBlur={(e) => {
                    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                    if (cancellingInlineVarRef.current) {
                      cancellingInlineVarRef.current = false;
                      return;
                    }
                    if (savingInlineVarRef.current) return;
                    if (inlineVarEditValue !== String(v.value ?? '')) {
                      void handleSaveGlobalVariable(v.name, inlineVarEditValue);
                    } else {
                      setInlineVarEditId(null);
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-indigo-400 bg-white px-2 py-0.5 shadow-2xs dark:border-indigo-400/70 dark:bg-[#0b0f18]"
                >
                  <code className="font-mono text-[11px] font-semibold text-indigo-600 dark:text-indigo-300">
                    ${v.name}
                  </code>
                  <span className="text-slate-400">=</span>
                  <input
                    autoFocus
                    type="text"
                    value={inlineVarEditValue}
                    onChange={(e) => setInlineVarEditValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        e.stopPropagation();
                        cancellingInlineVarRef.current = true;
                        setInlineVarEditId(null);
                      }
                    }}
                    className="w-36 bg-transparent font-mono text-[11px] text-slate-900 focus:outline-none dark:text-slate-100"
                  />
                  <button
                    type="submit"
                    onMouseDown={(e) => e.preventDefault()}
                    className="rounded p-0.5 text-emerald-600 hover:bg-emerald-50 dark:text-emerald-400 dark:hover:bg-emerald-500/20 cursor-pointer"
                    title="Сохранить (Enter)"
                  >
                    <Check className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => handleDeleteGlobalVariable(v.id)}
                    className="rounded p-0.5 text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-500/20 cursor-pointer"
                    title="Удалить переменную"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      cancellingInlineVarRef.current = true;
                      setInlineVarEditId(null);
                    }}
                    className="rounded p-0.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                    title="Отмена (Esc)"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </form>
              );
            }

            return (
              <button
                key={v.id}
                type="button"
                disabled={!canEdit}
                onClick={() => {
                  if (!canEdit) return;
                  cancellingInlineVarRef.current = false;
                  setInlineVarAdding(false);
                  setInlineVarEditId(v.id);
                  setInlineVarEditValue(v.value ?? '');
                }}
                title={canEdit ? `$${v.name} = ${v.value || '(пусто)'} (клик для изменения)` : `$${v.name} = ${v.value}`}
                className={cn(
                  'inline-flex items-center rounded-md border border-slate-200/95 bg-slate-50/80 text-[11px] transition-colors dark:border-[#2d3a54] dark:bg-[#151d2c]',
                  canEdit
                    ? 'hover:border-indigo-300 hover:bg-indigo-50/40 dark:hover:border-indigo-400/50 cursor-pointer'
                    : 'cursor-default'
                )}
              >
                <span className="px-1.5 py-0.5 font-mono font-semibold text-indigo-600 dark:text-indigo-300">
                  ${v.name}
                </span>
                <span className="border-l border-slate-200/90 bg-white px-1.5 py-0.5 font-mono text-slate-700 max-w-[10rem] truncate rounded-r-md dark:border-[#2d3a54] dark:bg-[#0d1320] dark:text-slate-200">
                  {v.value || '—'}
                </span>
              </button>
            );
          })}

          {canEdit &&
            allMissingScriptVars.map((mv) => (
              <button
                key={mv}
                type="button"
                onClick={() => openInlineMissingVariable(mv)}
                title={`Переменная $${mv} используется в графиках, но не задана — нажмите, чтобы задать`}
                className="inline-flex items-center gap-1 rounded-md border border-amber-300/80 bg-amber-50 px-1.5 py-0.5 font-mono text-[11px] font-medium text-amber-800 hover:bg-amber-100 dark:border-amber-400/35 dark:bg-amber-500/15 dark:text-amber-200 dark:hover:bg-amber-500/25 cursor-pointer"
              >
                <AlertTriangle className="h-2.5 w-2.5" />+ ${mv}
              </button>
            ))}

          {canEdit && inlineVarAdding ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleSaveGlobalVariable(inlineNewName, inlineNewVal);
              }}
              onBlur={(e) => {
                if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                if (cancellingInlineVarRef.current) {
                  cancellingInlineVarRef.current = false;
                  return;
                }
                if (savingInlineVarRef.current) return;
                const cleanName = inlineNewName.trim().replace(/^\$/, '');
                if (cleanName) {
                  void handleSaveGlobalVariable(cleanName, inlineNewVal);
                } else {
                  setInlineVarAdding(false);
                  setInlineNewName('');
                  setInlineNewVal('');
                }
              }}
              className="inline-flex items-center gap-1 rounded-md border border-indigo-400 bg-white px-2 py-0.5 shadow-2xs dark:border-indigo-400/70 dark:bg-[#0b0f18]"
            >
              <span className="font-mono text-[11px] text-indigo-500">$</span>
              <input
                autoFocus={!inlineNewName}
                required
                type="text"
                value={inlineNewName}
                onChange={(e) => setInlineNewName(e.target.value.replace(/^\$/, ''))}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    cancellingInlineVarRef.current = true;
                    setInlineVarAdding(false);
                    setInlineNewName('');
                    setInlineNewVal('');
                  }
                }}
                placeholder="instance"
                className="w-24 bg-transparent font-mono text-[11px] font-semibold text-slate-900 placeholder:text-slate-400 focus:outline-none dark:text-slate-100"
              />
              <span className="text-slate-400">=</span>
              <input
                autoFocus={Boolean(inlineNewName)}
                type="text"
                value={inlineNewVal}
                onChange={(e) => setInlineNewVal(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    cancellingInlineVarRef.current = true;
                    setInlineVarAdding(false);
                    setInlineNewName('');
                    setInlineNewVal('');
                  }
                }}
                placeholder="значение"
                className="w-32 bg-transparent font-mono text-[11px] text-slate-900 placeholder:text-slate-400 focus:outline-none dark:text-slate-100"
              />
              <button
                type="submit"
                onMouseDown={(e) => e.preventDefault()}
                className="rounded p-0.5 text-emerald-600 hover:bg-emerald-50 dark:text-emerald-400 cursor-pointer"
                title="Сохранить (Enter)"
              >
                <Check className="h-3 w-3" />
              </button>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  cancellingInlineVarRef.current = true;
                  setInlineVarAdding(false);
                  setInlineNewName('');
                  setInlineNewVal('');
                }}
                className="rounded p-0.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                title="Отмена (Esc)"
              >
                <X className="h-3 w-3" />
              </button>
            </form>
          ) : (
            canEdit && (
              <button
                type="button"
                onClick={() => {
                  cancellingInlineVarRef.current = false;
                  setInlineVarEditId(null);
                  setInlineNewName('');
                  setInlineNewVal('');
                  setInlineVarAdding(true);
                }}
                className="inline-flex items-center gap-0.5 rounded-md border border-dashed border-slate-300 px-1.5 py-0.5 text-[11px] font-medium text-slate-500 hover:border-indigo-400 hover:text-indigo-600 dark:border-[#2d3a54] dark:text-slate-400 dark:hover:border-indigo-400/60 dark:hover:text-indigo-300 cursor-pointer"
              >
                <Plus className="h-3 w-3" />
                $var
              </button>
            )
          )}

          {!canEdit && variables.length === 0 && (
            <span className="text-[11px] text-slate-400 dark:text-slate-500">не заданы</span>
          )}
        </div>

        {/* Окно предпросмотра и авто-рендер */}
        <div className="flex flex-wrap items-center gap-2.5 shrink-0 border-t sm:border-t-0 pt-1.5 sm:pt-0 border-slate-100 dark:border-[#1e283c]">
          <div className="inline-flex items-center gap-1.5">
            <Clock className="h-3.5 w-3.5 text-slate-400 shrink-0" />
            <Select
              value={previewSrc}
              onChange={(e) => {
                const nextSrc = e.target.value;
                setPreviewSrc(nextSrc);
                if (
                  editorOpen &&
                  (previewImg != null || previewErr != null || autoPreview) &&
                  queries.some((q) => q.promql.trim())
                ) {
                  triggerPreview({ src: nextSrc });
                }
              }}
              className="h-7 w-56 py-0 text-xs"
            >
              <optgroup label="Живое окно (сейчас)">
                <option value="live:15">Последние 15 минут (live)</option>
                <option value="live:30">Последние 30 минут (live)</option>
                <option value="live:60">Последний 1 час (live)</option>
                <option value="live:360">Последние 6 часов (live)</option>
              </optgroup>
              {(data.runs || []).length > 0 && (
                <optgroup label="Прошедшие запуски скрипта">
                  {(data.runs || []).map((r: any) => (
                    <option key={r.id} value={`run:${r.id}`}>
                      {r.label || `#${r.id} (${r.status})`}
                    </option>
                  ))}
                </optgroup>
              )}
            </Select>
          </div>

          <Switch
            checked={autoPreview}
            onChange={setAutoPreview}
            label={<span className="text-[11px] text-slate-500 dark:text-slate-400">Авто-превью</span>}
          />
        </div>
      </Card>

      {/* Единый плотный список-аккордеон графиков отчёта */}
      <Card className="overflow-hidden">
        {/* Шапка списка: выбор, пакетные операции, фильтр и поиск */}
        {templates.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 bg-slate-50/40 px-3.5 py-2 dark:border-[#1e283c] dark:bg-[#0e1420]">
            <div className="flex flex-wrap items-center gap-2.5">
              <label className="inline-flex items-center gap-2 text-xs text-slate-700 dark:text-slate-200 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={
                    filteredTemplates.length > 0 &&
                    filteredTemplates.every((t) => checkedIds.has(t.id))
                  }
                  onChange={(e) => {
                    const next = new Set(checkedIds);
                    filteredTemplates.forEach((t) => {
                      if (e.target.checked) next.add(t.id);
                      else next.delete(t.id);
                    });
                    setCheckedIds(next);
                  }}
                  className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500/30"
                />
                <span className="font-semibold">Графики отчёта</span>
                <span className="text-slate-400 dark:text-slate-500 tabular-nums">
                  ({enabledCount} вкл. из {templates.length})
                </span>
              </label>

              {checkedIds.size > 0 && (
                <div className="flex flex-wrap items-center gap-1 pl-2 border-l border-slate-200 dark:border-[#243047]">
                  <Badge variant="info">{checkedIds.size} выбр.</Badge>
                  {canEdit && (
                    <>
                      <Button
                        variant="outline"
                        size="xs"
                        onClick={async () => {
                          const res = await apiFetch(`/api/v1/scripts/${id}/charts/bulk-toggle`, {
                            method: 'POST',
                            body: { ids: Array.from(checkedIds), enabled: true },
                          });
                          setTemplates(res.templates || []);
                          if (selectedId && checkedIds.has(selectedId)) syncSelectedBaselineEnabled(true);
                          invalidateScriptChartCaches();
                          toast.success(`Включено: ${res.count}`);
                        }}
                      >
                        Вкл.
                      </Button>
                      <Button
                        variant="outline"
                        size="xs"
                        onClick={async () => {
                          const res = await apiFetch(`/api/v1/scripts/${id}/charts/bulk-toggle`, {
                            method: 'POST',
                            body: { ids: Array.from(checkedIds), enabled: false },
                          });
                          setTemplates(res.templates || []);
                          if (selectedId && checkedIds.has(selectedId)) syncSelectedBaselineEnabled(false);
                          invalidateScriptChartCaches();
                          toast.success(`Выключено: ${res.count}`);
                        }}
                      >
                        Выкл.
                      </Button>
                    </>
                  )}
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() => exportChartsJson(true)}
                  >
                    <Download className="h-3 w-3" />
                    Экспорт
                  </Button>
                  {canEdit && (
                    <Button
                      variant="danger"
                      size="xs"
                      onClick={async () => {
                        const ids = Array.from(checkedIds);
                        const ok = await confirm({
                          title: 'Удалить выбранные графики?',
                          message: `Будет удалено графиков: ${ids.length}`,
                        });
                        if (!ok) return;
                        const res = await apiFetch(`/api/v1/scripts/${id}/charts/delete-selected`, {
                          method: 'POST',
                          body: { ids },
                        });
                        setTemplates(res.templates || []);
                        setCheckedIds(new Set());
                        if (selectedId && ids.includes(selectedId)) {
                          collapseEditor();
                        }
                        invalidateScriptChartCaches();
                      }}
                    >
                      Удалить
                    </Button>
                  )}
                  <button
                    type="button"
                    onClick={() => setCheckedIds(new Set())}
                    className="px-1.5 text-[11px] text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                  >
                    Сброс
                  </button>
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="relative w-52 sm:w-60">
                <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-2 pointer-events-none" />
                <Input
                  value={searchText}
                  onChange={(e) => setSearchText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape' && searchText) {
                      e.preventDefault();
                      setSearchText('');
                    }
                  }}
                  placeholder="Поиск по названию или PromQL…"
                  className="h-7 pl-8 pr-7 text-xs"
                />
                {searchText && (
                  <button
                    type="button"
                    onClick={() => setSearchText('')}
                    aria-label="Очистить поиск графиков"
                    title="Очистить поиск"
                    className="absolute right-2 top-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              <SegmentedControl
                size="xs"
                value={filterMode}
                onChange={setFilterMode}
                options={[
                  { value: 'all', label: 'Все', count: templates.length },
                  { value: 'on', label: 'В отчёте', count: enabledCount },
                  { value: 'off', label: 'Выкл.', count: disabledCount },
                  ...(missingVarsChartCount > 0
                    ? [{ value: 'missing' as const, label: 'Без $var', count: missingVarsChartCount }]
                    : []),
                ]}
              />

              {filteredTemplates.length > 0 && (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  title={
                    areAllVisibleExpanded
                      ? 'Свернуть все развёрнутые графики'
                      : 'Развернуть запросы всех отображаемых графиков'
                  }
                  onClick={async () => {
                    if (areAllVisibleExpanded) {
                      if (editorOpen) {
                        const ok = await confirmDiscardIfDirty(isDirty, confirm);
                        if (!ok) return;
                        collapseEditor();
                      }
                      setExpandedIds(new Set());
                    } else {
                      setExpandedIds((prev) => {
                        const next = new Set(prev);
                        filteredTemplates.forEach((t) => next.add(t.id));
                        return next;
                      });
                    }
                  }}
                >
                  {areAllVisibleExpanded ? (
                    <>
                      <ChevronsDownUp className="h-3.5 w-3.5 text-slate-500 dark:text-slate-400" />
                      <span>Свернуть все</span>
                    </>
                  ) : (
                    <>
                      <ChevronsUpDown className="h-3.5 w-3.5 text-slate-500 dark:text-slate-400" />
                      <span>Развернуть все</span>
                    </>
                  )}
                </Button>
              )}
            </div>
          </div>
        )}

        {/* Раскрытый блок создания нового графика (или загруженного черновика без id) */}
        {editorOpen && selectedId === null && (
          <div
            ref={newDraftRef}
            className="border-b border-slate-200 border-l-2 border-l-indigo-500 bg-indigo-50/25 dark:border-[#232e44] dark:border-l-indigo-400 dark:bg-[#101726]"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2">
              <div className="flex items-center gap-2">
                <Badge variant="info" dot>
                  Новый график
                </Badge>
                <span className="font-semibold text-xs text-slate-900 dark:text-slate-100">
                  {name.trim() || 'Конструктор графика отчёта'}
                </span>
              </div>
              <div className="flex items-center gap-3">
                <Switch
                  checked={enabled}
                  disabled={!canEdit}
                  onChange={setEnabled}
                  label={<span className="text-xs text-slate-600 dark:text-slate-300">В отчёте</span>}
                />
                <button
                  type="button"
                  onClick={async () => {
                    const ok = await confirmDiscardIfDirty(isDirty, confirm);
                    if (!ok) return;
                    collapseEditor();
                  }}
                  className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-slate-500 hover:bg-slate-200/60 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-[#1c263a] dark:hover:text-slate-100 cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                  Закрыть
                </button>
              </div>
            </div>
            {renderExpandedChartEditor()}
          </div>
        )}

        {/* Плотные сканируемые строки графиков */}
        <div className="divide-y divide-slate-100 dark:divide-[#1e283c]">
          {filteredTemplates.map((t) => {
            const globalIdx = itemIndexById.get(t.id) ?? 0;
            const isExpanded = editorOpen && selectedId === t.id;
            const isBulkOpen = !isExpanded && expandedIds.has(t.id);
            const rowMissingVars = isExpanded
              ? missingEditorVars
              : savedMissingVarsByTemplateId.get(t.id) ?? EMPTY_MISSING_VARS;
            const copiedQueryKeyForRow =
              copiedQueryBadgeKey && copiedQueryBadgeKey.startsWith(`${t.id}-`)
                ? copiedQueryBadgeKey
                : null;

            return (
              <ChartTemplateCard
                key={t.id}
                template={t}
                globalIdx={globalIdx}
                totalCount={templates.length}
                isExpanded={isExpanded}
                isBulkOpen={isBulkOpen}
                isChecked={checkedIds.has(t.id)}
                canEdit={canEdit}
                isListFiltered={isListFiltered}
                rowMissingVars={rowMissingVars}
                promSources={promSources}
                isDuplicating={duplicatingId === t.id}
                anyDuplicating={duplicatingId !== null}
                copiedQueryKeyForRow={copiedQueryKeyForRow}
                activeName={isExpanded ? name : undefined}
                activeUnit={isExpanded ? unit : undefined}
                activeEnabled={isExpanded ? enabled : undefined}
                activeQueryCount={isExpanded ? queries.length : undefined}
                activeLocalVarCount={isExpanded ? activeLocalVarCount : undefined}
                isDirty={isExpanded ? isDirty : undefined}
                previewLoading={isExpanded ? previewLoading : undefined}
                onRegisterRef={handleRowRegisterRef}
                onDragStart={handleRowDragStart}
                onDragEnd={handleRowDragEnd}
                onDragOver={handleRowDragOver}
                onDrop={handleRowDrop}
                onRowClick={handleRowClick}
                onToggleCheck={handleRowToggleCheck}
                onToggleEnabled={handleRowToggleEnabled}
                onMoveOffset={moveTemplateByOffset}
                onOpenMissingVar={openInlineMissingVariable}
                onDuplicate={handleDuplicateChart}
                onQuickPreview={handleRowQuickPreview}
                onCopyQueryPromql={handleRowCopyQueryPromql}
                onOpenInEditor={handleRowOpenInEditor}
              >
                {isExpanded ? renderExpandedChartEditor() : null}
              </ChartTemplateCard>
            );
          })}

          {templates.length > 0 && filteredTemplates.length === 0 && (
            <div className="flex flex-col items-center justify-center gap-2.5 py-9 px-4 text-center text-xs text-slate-500 dark:text-slate-400">
              <div>
                По текущему фильтру графики не найдены
                {deferredSearchText.trim() ? (
                  <>
                    {' '}
                    (запрос <span className="font-mono font-medium text-slate-700 dark:text-slate-200">«{deferredSearchText.trim()}»</span>)
                  </>
                ) : null}
                .
              </div>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => {
                  setSearchText('');
                  setFilterMode('all');
                }}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Сбросить фильтр
              </Button>
            </div>
          )}

          {templates.length === 0 && !(editorOpen && selectedId === null) && (
            <EmptyState
              icon={<BarChart3 className="h-4 w-4" />}
              title="Графики отчёта ещё не добавлены"
              description="Добавьте свой PromQL-график, импортируйте дашборд Grafana / VictoriaMetrics или скопируйте готовые графики из другого скрипта."
              action={
                canEdit ? (
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <Button
                      size="sm"
                      onClick={() => loadIntoEditor(null, false, false, { focusTitle: true })}
                    >
                      <Plus className="h-4 w-4" />
                      Добавить график
                    </Button>
                    <Button variant="outline" size="sm" onClick={() => setGrafanaOpen(true)}>
                      <Upload className="h-3.5 w-3.5" />
                      Импорт дашборда
                    </Button>
                    <Button variant="outline" size="sm" onClick={openCopyModal}>
                      <Copy className="h-3.5 w-3.5" />
                      Из другого скрипта
                    </Button>
                  </div>
                ) : undefined
              }
            />
          )}
        </div>
      </Card>

      {/* Увеличенный просмотр рендера графика */}
      {zoomOpen && !!previewImg && (
        <Modal
          open={true}
          onClose={() => setZoomOpen(false)}
          title={previewMeta?.title || name || 'Предпросмотр графика'}
          maxWidth="max-w-6xl"
        >
          <div className="space-y-3">
            <img
              src={previewImg}
              alt="Zoom"
              className="w-full h-auto rounded-lg border border-slate-200 dark:border-[#232e44]"
            />
            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 tabular-nums">
              <Button
                variant="outline"
                size="xs"
                onClick={() => {
                  const safe = (name || previewMeta?.title || 'chart').replace(/[\\/:*?"<>|\r\n]+/g, '_');
                  const a = document.createElement('a');
                  a.href = previewImg;
                  a.download = `${safe}.png`;
                  a.click();
                }}
              >
                <Download className="h-3.5 w-3.5" />
                Скачать PNG
              </Button>
              {previewMeta && (
                <span>
                  {previewMeta.windowLabel} · {previewMeta.seriesCount} рядов · {previewMeta.elapsedMs} мс
                </span>
              )}
            </div>
          </div>
        </Modal>
      )}

      {/* Модалка общих переменных скрипта */}
      {varsOpen && (
        <Modal
          open={varsOpen}
          onClose={() => setVarsOpen(false)}
          title="Общие переменные графиков скрипта ($var)"
          maxWidth="max-w-2xl"
        >
        <div className="space-y-3 text-xs">
          {allMissingScriptVars.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-amber-900 dark:border-amber-400/35 dark:bg-amber-500/10 dark:text-amber-200">
              <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
              <span>Используются в графиках, но не заданы:</span>
              {allMissingScriptVars.map((mv) => (
                <button
                  key={mv}
                  type="button"
                  onClick={() => setNewVarName(mv)}
                  className="rounded bg-amber-200/80 px-1.5 py-0.5 font-mono font-semibold text-amber-950 hover:bg-amber-300 dark:bg-amber-500/25 dark:text-amber-100 dark:hover:bg-amber-500/40 cursor-pointer"
                >
                  + ${mv}
                </button>
              ))}
            </div>
          )}

          <div className="divide-y divide-slate-100 dark:divide-[#1e283c] max-h-72 overflow-y-auto">
            {variables.map((v) => {
              const editedVal = varEdits[v.id] ?? v.value;
              const changed = editedVal !== v.value;
              return (
                <div key={v.id} className="py-2 flex items-center gap-2">
                  <code className="font-mono font-semibold text-indigo-600 dark:text-indigo-300 w-36 truncate">
                    ${v.name}
                  </code>
                  <Input
                    value={editedVal}
                    onChange={(e) => setVarEdits((p) => ({ ...p, [v.id]: e.target.value }))}
                    onKeyDown={async (e) => {
                      if (e.key === 'Enter' && changed) {
                        e.preventDefault();
                        const res = await apiFetch(`/api/v1/scripts/${id}/charts/variables/save`, {
                          method: 'POST',
                          body: { name: v.name, value: editedVal },
                        });
                        setVariables(res.variables || []);
                        invalidateScriptChartCaches();
                        toast.success(`Переменная $${v.name} обновлена`);
                      } else if (e.key === 'Escape' && changed) {
                        e.preventDefault();
                        e.stopPropagation();
                        setVarEdits((p) => ({ ...p, [v.id]: v.value }));
                      }
                    }}
                    className="h-7 flex-1 font-mono text-xs"
                  />
                  {changed && (
                    <Button
                      size="xs"
                      onClick={async () => {
                        const res = await apiFetch(`/api/v1/scripts/${id}/charts/variables/save`, {
                          method: 'POST',
                          body: { name: v.name, value: editedVal },
                        });
                        setVariables(res.variables || []);
                        invalidateScriptChartCaches();
                        toast.success(`Переменная $${v.name} обновлена`);
                      }}
                    >
                      <Check className="h-3 w-3" />
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={async () => {
                      const res = await apiFetch(`/api/v1/scripts/${id}/charts/variables/${v.id}/delete`, {
                        method: 'POST',
                      });
                      if (res.variables) setVariables(res.variables);
                      invalidateScriptChartCaches();
                    }}
                  >
                    <X className="h-4 w-4 text-rose-500" />
                  </Button>
                </div>
              );
            })}
            {variables.length === 0 && (
              <div className="py-6 text-center text-slate-400 dark:text-slate-500">Общих переменных пока нет</div>
            )}
          </div>

          <form
            className="flex gap-2 pt-2 border-t border-slate-100 dark:border-[#1e283c]"
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                const res = await apiFetch(`/api/v1/scripts/${id}/charts/variables/save`, {
                  method: 'POST',
                  body: { name: newVarName.trim().replace(/^\$/, ''), value: newVarVal },
                });
                const nextVars = res.variables || [];
                setVariables(nextVars);
                const edits: Record<number, string> = {};
                nextVars.forEach((nv: any) => {
                  edits[nv.id] = nv.value;
                });
                setVarEdits(edits);
                setNewVarName('');
                setNewVarVal('');
                invalidateScriptChartCaches();
                toast.success(`Переменная $${res.name} сохранена`);
              } catch (err: any) {
                toast.error(err.message);
              }
            }}
          >
            <Input
              required
              value={newVarName}
              onChange={(e) => setNewVarName(e.target.value)}
              placeholder="instance"
              className="w-40 font-mono text-xs"
            />
            <Input
              value={newVarVal}
              onChange={(e) => setNewVarVal(e.target.value)}
              placeholder="app-1:9100|app-2:9100"
              className="flex-1 font-mono text-xs"
            />
            <Button type="submit" size="sm">
              Добавить
            </Button>
          </form>
        </div>
        </Modal>
      )}

      {/* Универсальный импорт дашбордов разных версий */}
      {id && grafanaOpen && (
        <DashboardImportModal
          open={grafanaOpen}
          onClose={() => setGrafanaOpen(false)}
          scriptId={id}
          onImported={(res) => {
            const nextList = res.templates || [];
            setTemplates(nextList);
            setVariables(res.variables || []);
            if (nextList.length === 1 && !editorOpen) {
              loadIntoEditor(nextList[0], false);
            }
            invalidateScriptChartCaches();
          }}
        />
      )}

      {/* Выборочное копирование графиков из другого скрипта */}
      {copyOpen && (
        <Modal
          open={copyOpen}
          onClose={() => setCopyOpen(false)}
          title="Скопировать графики из другого скрипта"
          maxWidth="max-w-3xl"
        >
        {otherScripts.length === 0 ? (
          <div className="py-6 text-center text-xs text-slate-500 dark:text-slate-400">
            У других скриптов пока нет сохранённых графиков отчёта.
          </div>
        ) : (
          <form
            className="space-y-3 text-xs"
            onSubmit={async (e) => {
              e.preventDefault();
              if (!srcScriptId || copySelectedTids.size === 0) {
                toast.warning('Выберите хотя бы один график для копирования');
                return;
              }
              setCopyingCharts(true);
              try {
                const res = await apiFetch(`/api/v1/scripts/${id}/charts/copy-from-script`, {
                  method: 'POST',
                  body: {
                    sourceScriptId: Number(srcScriptId),
                    templateIds: Array.from(copySelectedTids),
                    copyVariables: copyVarsFlag,
                    overwriteExisting: copyOverwriteFlag,
                  },
                });
                setTemplates(res.templates || []);
                if (res.variables) setVariables(res.variables);
                setCopyOpen(false);
                invalidateScriptChartCaches();
                toast.success(res.message || 'Графики скопированы');
              } catch (err: any) {
                toast.error(err.message);
              } finally {
                setCopyingCharts(false);
              }
            }}
          >
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">
                  Скрипт-источник
                </label>
                <Select
                  required
                  value={srcScriptId}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setSrcScriptId(nextId);
                    const sObj = otherScripts.find((s) => String(s.id) === nextId);
                    setCopySelectedTids(new Set((sObj?.templates || []).map((t: any) => t.id)));
                  }}
                >
                  {otherScripts.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.chartCount} граф., {s.variableCount} перем.)
                    </option>
                  ))}
                </Select>
              </div>
              <div>
                <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">
                  Фильтр графиков
                </label>
                <div className="relative">
                  <Input
                    value={copySearch}
                    onChange={(e) => setCopySearch(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape' && copySearch) {
                        e.preventDefault();
                        e.stopPropagation();
                        setCopySearch('');
                      }
                    }}
                    placeholder="Поиск по названию…"
                    className="pr-7"
                  />
                  {copySearch && (
                    <button
                      type="button"
                      onClick={() => setCopySearch('')}
                      aria-label="Очистить поиск"
                      className="absolute right-2.5 top-2.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between pt-1">
              <label className="inline-flex items-center gap-1.5 text-slate-600 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={
                    filteredSrcTemplates.length > 0 &&
                    filteredSrcTemplates.every((t: any) => copySelectedTids.has(t.id))
                  }
                  onChange={(e) => {
                    const next = new Set(copySelectedTids);
                    filteredSrcTemplates.forEach((t: any) => {
                      if (e.target.checked) next.add(t.id);
                      else next.delete(t.id);
                    });
                    setCopySelectedTids(next);
                  }}
                  className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500/30"
                />
                Выбрать все видимые ({copySelectedTids.size})
              </label>
            </div>

            <div className="max-h-64 overflow-y-auto rounded-xl border border-slate-200 divide-y divide-slate-100 dark:border-[#232e44] dark:divide-[#1e283c]">
              {filteredSrcTemplates.map((t: any) => {
                const exists = Boolean(existingNamesSet?.has((t.name || '').trim().toLowerCase()));
                const vCnt = Object.keys(t.variables || {}).length;
                return (
                  <div
                    key={t.id}
                    className="flex items-center justify-between gap-2 px-3 py-2 hover:bg-slate-50 dark:hover:bg-[#161f31]"
                  >
                    <label className="flex items-center gap-2 min-w-0 flex-1 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={copySelectedTids.has(t.id)}
                        onChange={(e) => {
                          const next = new Set(copySelectedTids);
                          if (e.target.checked) next.add(t.id);
                          else next.delete(t.id);
                          setCopySelectedTids(next);
                        }}
                        className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500/30"
                      />
                      <span className="font-medium text-slate-800 dark:text-slate-100 truncate">{t.name}</span>
                      {t.unit && <Badge variant="neutral">{t.unit}</Badge>}
                      <span className="text-slate-400 tabular-nums">{t.queries?.length || 0} запр.</span>
                      {vCnt > 0 && <Badge variant="info">$var: {vCnt}</Badge>}
                      {exists && <Badge variant="warning">уже есть</Badge>}
                    </label>

                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      title="Загрузить в конструктор как черновик без сохранения"
                      onClick={async () => {
                        const ok = await confirmDiscardIfDirty(isDirty, confirm);
                        if (!ok) return;
                        loadIntoEditor({ ...t, id: null }, false, false, {
                          focusTitle: true,
                          selectTitle: true,
                        });
                        setCopyOpen(false);
                        toast.info(`График «${t.name}» открыт в конструкторе как черновик`);
                      }}
                    >
                      В конструктор
                    </Button>
                  </div>
                );
              })}

              {filteredSrcTemplates.length === 0 && (
                <div className="flex flex-col items-center justify-center gap-2 py-6 text-center text-xs text-slate-500 dark:text-slate-400">
                  <span>Нет графиков по запросу «{copySearch}»</span>
                  {copySearch && (
                    <Button type="button" variant="outline" size="xs" onClick={() => setCopySearch('')}>
                      <RotateCcw className="h-3 w-3" />
                      Сбросить фильтр
                    </Button>
                  )}
                </div>
              )}
            </div>

            <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 space-y-2 dark:border-[#232e44] dark:bg-[#0f1522]">
              <Switch
                checked={copyVarsFlag}
                onChange={setCopyVarsFlag}
                label={
                  <span className="text-xs">
                    Также скопировать общие переменные скрипта ({selectedSrcScript?.variableCount || 0})
                  </span>
                }
              />
              <Switch
                checked={copyOverwriteFlag}
                onChange={setCopyOverwriteFlag}
                label={
                  <span className="text-xs text-slate-600 dark:text-slate-300">
                    Перезаписывать графики с совпадающим названием (иначе создаётся копия с суффиксом)
                  </span>
                }
              />
            </div>

            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setCopyOpen(false)}>
                Отмена
              </Button>
              <Button type="submit" size="sm" loading={copyingCharts}>
                Скопировать выбранные ({copySelectedTids.size})
              </Button>
            </div>
          </form>
        )}
        </Modal>
      )}

      {/* Инлайн-настройка глобального оформления графиков отчёта */}
      {styleOpen && (
        <Modal
          open={styleOpen}
          onClose={() => setStyleOpen(false)}
          title="Оформление графиков в отчётах (HTML / PDF / Word)"
          maxWidth="max-w-5xl"
        >
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 text-xs">
          <div className="lg:col-span-5 space-y-3">
            {!isAdmin && (
              <div className="rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-amber-900 dark:border-amber-400/35 dark:bg-amber-500/10 dark:text-amber-200">
                Предпросмотр доступен всем, а сохранение глобального стиля отчётов требует роли администратора.
              </div>
            )}
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Тема</label>
                <Select value={stTheme} onChange={(e) => setStTheme(e.target.value)}>
                  <option value="DARK">Grafana Dark (Тёмная)</option>
                  <option value="LIGHT">Светлая (Light)</option>
                </Select>
              </div>
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Положение легенды
                </label>
                <Select value={stLegend} onChange={(e) => setStLegend(e.target.value)}>
                  <option value="BOTTOM">Снизу</option>
                  <option value="RIGHT">Справа</option>
                  <option value="LEFT">Слева</option>
                  <option value="NONE">Скрыть</option>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2.5">
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Ширина (px)</label>
                <Input type="number" value={stWidth} onChange={(e) => setStWidth(Number(e.target.value))} />
              </div>
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Высота (px)</label>
                <Input type="number" value={stHeight} onChange={(e) => setStHeight(Number(e.target.value))} />
              </div>
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Макс. рядов</label>
                <Input type="number" value={stMaxLegend} onChange={(e) => setStMaxLegend(Number(e.target.value))} />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Сортировка легенды
                </label>
                <Select value={stSortBy} onChange={(e) => setStSortBy(e.target.value)}>
                  <option value="NONE">Как в запросе</option>
                  <option value="MAX">По Max</option>
                  <option value="MEAN">По Mean</option>
                  <option value="LAST">По Last</option>
                </Select>
              </div>
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Направление</label>
                <Select value={stSortDir} onChange={(e) => setStSortDir(e.target.value)}>
                  <option value="DESC">↓ По убыванию</option>
                  <option value="ASC">↑ По возрастанию</option>
                </Select>
              </div>
            </div>

            <div className="space-y-2 pt-1">
              <Switch
                checked={stStats}
                onChange={setStStats}
                label="Таблица Min / Mean / Max / Last в легенде"
              />
              <Switch
                checked={stAutoWidth}
                onChange={setStAutoWidth}
                label="Авторасширение при длинных подписях серий"
              />
              <Switch
                checked={stAbsTime}
                onChange={setStAbsTime}
                label="Абсолютное время ЧЧ:ММ по умолчанию"
              />
              <Switch
                checked={stSkipWarmup}
                onChange={setStSkipWarmup}
                label="Скрывать прогрев (warmup) по умолчанию"
              />
            </div>

            <div className="flex items-center justify-between pt-2 border-t border-slate-100 dark:border-[#1e283c]">
              <Link
                to="/settings?tab=reports"
                className="text-indigo-600 hover:underline dark:text-indigo-400 inline-flex items-center gap-1"
              >
                <Settings className="h-3.5 w-3.5" />
                Все системные настройки
              </Link>
              <div className="flex items-center gap-2">
                <Button variant="outline" size="sm" onClick={() => setStyleOpen(false)}>
                  Закрыть
                </Button>
                {isAdmin && (
                  <Button
                    size="sm"
                    loading={savingStyle}
                    onClick={async () => {
                      setSavingStyle(true);
                      try {
                        await apiFetch('/api/v1/settings/report-charts', {
                          method: 'POST',
                          body: {
                            theme: stTheme,
                            width: stWidth,
                            height: stHeight,
                            legend: stLegend,
                            stats: stStats,
                            maxLegend: stMaxLegend,
                            absoluteTime: stAbsTime,
                            autoWidth: stAutoWidth,
                            sortBy: stSortBy,
                            sortDir: stSortDir,
                            skipWarmup: stSkipWarmup,
                          },
                        });
                        await qc.invalidateQueries({ queryKey: ['script-charts', id] });
                        qc.invalidateQueries({ queryKey: ['script-load', id] });
                        qc.invalidateQueries({ queryKey: ['settings'] });
                        previewCacheRef.current.clear();
                        setStyleOpen(false);
                        toast.success('Стиль графиков отчёта обновлён');
                        if (editorOpen && queries.some((q) => q.promql.trim())) {
                          triggerPreview({ forceRefresh: true });
                        }
                      } catch (err: any) {
                        toast.error(err.message);
                      } finally {
                        setSavingStyle(false);
                      }
                    }}
                  >
                    <Save className="h-3.5 w-3.5" />
                    Применить ко всем отчётам
                  </Button>
                )}
              </div>
            </div>
          </div>

          <div className="lg:col-span-7 space-y-2">
            <div className="font-medium text-slate-700 dark:text-slate-300">
              Живой макет PNG-графика в отчёте:
            </div>
            <div className="rounded-xl border border-slate-200 bg-slate-100/70 p-2.5 flex items-center justify-center min-h-[260px] dark:border-[#232e44] dark:bg-[#0b0f18]">
              <img
                src={debouncedStylePreviewUrl}
                alt="Предпросмотр стиля графиков"
                className="max-w-full h-auto rounded-lg shadow-xs"
              />
            </div>
          </div>
        </div>
        </Modal>
      )}
    </div>
  );
}

export function ChartsStudioPage() {
  const { id } = useParams<{ id: string }>();
  return <ChartsStudioPageInner key={id} />;
}
