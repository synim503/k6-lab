import React, {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, getCsrf } from '@/lib/api';
import { cn, copyToClipboard } from '@/lib/utils';
import {
  Badge,
  Button,
  Card,
  Input,
  Modal,
  openModalStack,
  Select,
  Spinner,
  StatusDot,
  Textarea,
  useOverlayStack,
} from '@/components/ui/primitives';
import { useConfirm } from '@/components/ui/ConfirmContext';
import { confirmDiscardIfDirty, useUnsavedChangesGuard } from '@/hooks/useUnsavedChangesGuard';
import { MonacoEditor } from '@/components/ui/MonacoEditor';
import { SCRIPT_EXAMPLES, type ScriptExampleTemplate } from '@/data/scriptExamples';
import {
  appendSandboxLogLines,
  createSandboxLogParserState,
  formatEntriesForClipboard,
  formatLogBodyForDisplay,
  matchesSandboxEntrySearch,
  type ParsedSandboxEntry,
  type SandboxLogCounts,
} from '@/lib/k6LogFormatter';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Clipboard,
  Columns2,
  Download,
  Eraser,
  FilePlus,
  FolderTree,
  GripHorizontal,
  Maximize2,
  Minimize2,
  Play,
  Rows2,
  Save,
  Search,
  SlidersHorizontal,
  Square,
  Star,
  Terminal,
  Trash2,
  Upload,
  WrapText,
  X,
} from 'lucide-react';
import { toast } from 'sonner';

const DEFAULT_TEMPLATE = `import http from 'k6/http';
import { check } from 'k6';

const BASE_URL = __ENV.BASE_URL || 'http://localhost:8080';

export function login() {
  const res = http.get(BASE_URL + '/');
  check(res, { 'status 200': (r) => r.status === 200 });
  console.log('status ' + res.status);
}

export default function () {
  login();
}
`;

const TEXT_EXT = /\.(js|mjs|cjs|ts|json|csv|tsv|txt|md|yaml|yml|xml|html|env|properties|sql|proto|pem|crt|cer|key|avsc|graphql|gql)$/i;
const JS_EXT = /\.(js|mjs|cjs|ts)$/i;
const MAX_SANDBOX_IMPORT_BYTES = 2 * 1024 * 1024; // 2 МБ

interface SbFile {
  text: string | null;
  b64: string | null;
  size?: number;
}

type SplitLayout = 'horizontal' | 'vertical';

function clampInt(raw: string, min: number, max: number, fallback: number): number {
  const n = parseInt(String(raw).trim(), 10);
  if (Number.isNaN(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

const VIRTUAL_LOG_THRESHOLD = 80;
const VIRTUAL_LOG_OVERSCAN = 18;
const CARD_BODY_TRUNCATE_CHARS = 3_072; // 3 КБ
const LAZY_JSON_PARSE_COLLAPSED_CAP = 32_768; // 32 КБ
const EMPTY_LOG_COUNTS: SandboxLogCounts = createSandboxLogParserState().counts;

type RenderGroup =
  | { type: 'entry'; entry: ParsedSandboxEntry; vkey: number }
  | { type: 'summary-block'; entries: ParsedSandboxEntry[]; vkey: number };

function findIndexAtOffset(offsets: Float64Array, count: number, target: number): number {
  if (count <= 0 || target <= 0) return 0;
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1] <= target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function estimateGroupHeight(
  grp: RenderGroup,
  openHttpHeaders: Record<number, boolean>,
  expandedBodies: Record<number, boolean>
): number {
  if (grp.type === 'summary-block') {
    return 52 + grp.entries.length * 20;
  }
  const e = grp.entry;
  if (e.kind === 'http' && e.http) {
    const hdrOpen = openHttpHeaders[e.index] ?? e.http.headers.length <= 6;
    const hdrH = e.http.headers.length > 0 ? (hdrOpen ? Math.min(260, e.http.headers.length * 18 + 24) : 24) : 0;
    const bodyH = e.http.body ? (expandedBodies[e.index] ? 260 : 140) : 0;
    return 62 + hdrH + bodyH;
  }
  if (e.kind === 'console') {
    return e.jsonBlock ? (expandedBodies[e.index] ? 220 : 120) : 44;
  }
  if (e.kind === 'error') {
    return e.body ? 120 : 62;
  }
  return 34;
}

function prepareCardBody(
  rawBody: string,
  isJson: boolean,
  isExpanded: boolean
): { display: string; truncated: boolean; fullKb: number } {
  const formatted =
    isJson && (isExpanded || rawBody.length <= LAZY_JSON_PARSE_COLLAPSED_CAP)
      ? formatLogBodyForDisplay(rawBody)
      : rawBody;
  const fullKb = Math.max(1, Math.round(Math.max(rawBody.length, formatted.length) / 1024));
  if (!isExpanded && formatted.length > CARD_BODY_TRUNCATE_CHARS) {
    return {
      display: formatted.slice(0, CARD_BODY_TRUNCATE_CHARS),
      truncated: true,
      fullKb,
    };
  }
  return {
    display: formatted,
    truncated: false,
    fullKb,
  };
}

interface SandboxLogConsoleProps {
  entries: ParsedSandboxEntry[];
  counts: SandboxLogCounts;
  rawLineCount: number;
  runResetKey: number;
  running: boolean;
  starting: boolean;
  execFn: string;
  exitInfo: { text: string; ok: boolean } | null;
  canRun: boolean;
  scriptName: string;
  httpDebug: string;
  splitLayout: SplitLayout;
  onToggleSplitLayout: () => void;
  onChangeHttpDebug: (next: string) => void;
  onRun: () => void;
  onStop: () => void;
  onClearLog: () => void;
}

const SandboxLogConsole = React.memo(function SandboxLogConsole({
  entries,
  counts,
  rawLineCount,
  runResetKey,
  running,
  starting,
  execFn,
  exitInfo,
  canRun,
  scriptName,
  httpDebug,
  splitLayout,
  onToggleSplitLayout,
  onChangeHttpDebug,
  onRun,
  onStop,
  onClearLog,
}: SandboxLogConsoleProps) {
  const [logFilter, setLogFilter] = useState<'ALL' | 'CONSOLE' | 'HTTP' | 'SUMMARY' | 'WARN' | 'ERROR'>('ALL');
  const [logSearch, setLogSearch] = useState('');
  const deferredLogSearch = useDeferredValue(logSearch);
  const [logRawMode, setLogRawMode] = useState(false);
  const [logWrap, setLogWrap] = useState(true);
  const [logExpanded, setLogExpanded] = useState(false);
  const [logHeight, setLogHeight] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('k6lab.sandbox.logHeight'));
      if (Number.isFinite(saved) && saved >= 240 && saved <= 960) return saved;
    } catch {
      // ignore storage errors
    }
    return 400;
  });
  const [openHttpHeaders, setOpenHttpHeaders] = useState<Record<number, boolean>>({});
  const [expandedBodies, setExpandedBodies] = useState<Record<number, boolean>>({});
  const [logCopied, setLogCopied] = useState(false);
  const [scrollWindow, setScrollWindow] = useState({ top: 0, viewport: 480 });

  const logBoxRef = useRef<HTMLDivElement | null>(null);
  const virtualInnerRef = useRef<HTMLElement | null>(null);
  const setVirtualInnerNode = useCallback((el: HTMLElement | null) => {
    virtualInnerRef.current = el;
  }, []);
  const heightCacheRef = useRef<Map<number, number>>(new Map());
  const scrollRafRef = useRef<number | null>(null);
  const lastCommittedTopRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const logHeightRef = useRef(logHeight);
  logHeightRef.current = logHeight;
  const autoScrollRef = useRef(true);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
    };
  }, []);

  useEffect(() => {
    setOpenHttpHeaders({});
    setExpandedBodies({});
    heightCacheRef.current.clear();
    autoScrollRef.current = true;
    lastCommittedTopRef.current = 0;
    setScrollWindow((prev) => ({ top: 0, viewport: prev.viewport }));
  }, [runResetKey]);

  useEffect(() => {
    heightCacheRef.current.clear();
  }, [logRawMode, logWrap]);

  useEffect(() => {
    const el = logBoxRef.current;
    if (el && el.clientHeight > 0) {
      setScrollWindow({ top: el.scrollTop, viewport: el.clientHeight });
    }
  }, [logFilter, deferredLogSearch, logExpanded, splitLayout, logHeight]);

  const closeLogExpanded = useCallback(() => setLogExpanded(false), []);
  useOverlayStack(logExpanded, closeLogExpanded);

  const handleLogScroll = useCallback(() => {
    const el = logBoxRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    autoScrollRef.current = distFromBottom <= 48;

    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const box = logBoxRef.current;
      if (!box) return;
      const top = box.scrollTop;
      const vp = box.clientHeight || 480;
      const atEdge = top <= 4 || box.scrollHeight - top - vp <= 48;
      if (atEdge || Math.abs(top - lastCommittedTopRef.current) >= 64) {
        lastCommittedTopRef.current = top;
        setScrollWindow((prev) => (prev.top === top && prev.viewport === vp ? prev : { top, viewport: vp }));
      }
    });
  }, []);

  // Плавное изменение высоты консоли через прямой DOM-апдейт в requestAnimationFrame и единый коммит на mouseup
  const startResizeLogHeight = useCallback((e: React.MouseEvent<HTMLDivElement>, direction: 1 | -1) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = logHeightRef.current;
    let latestH = startH;
    let rafId: number | null = null;

    const onMove = (ev: MouseEvent) => {
      const delta = (ev.clientY - startY) * direction;
      latestH = Math.max(240, Math.min(960, Math.round(startH + delta)));
      if (rafId === null) {
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          if (logBoxRef.current) {
            logBoxRef.current.style.height = `${latestH}px`;
          }
        });
      }
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (logBoxRef.current) {
        logBoxRef.current.style.height = `${latestH}px`;
      }
      logHeightRef.current = latestH;
      setLogHeight(latestH);
      try {
        localStorage.setItem('k6lab.sandbox.logHeight', String(latestH));
      } catch {
        // ignore
      }
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }, []);

  const filteredEntries = useMemo(() => {
    const q = deferredLogSearch.trim().toLowerCase();
    if (logFilter === 'ALL' && !q) {
      return entries;
    }
    return entries.filter((e) => {
      if (logFilter === 'CONSOLE' && e.kind !== 'console') return false;
      if (logFilter === 'HTTP' && e.kind !== 'http') return false;
      if (logFilter === 'SUMMARY' && e.kind !== 'summary') return false;
      if (logFilter === 'ERROR' && e.level !== 'ERROR') return false;
      if (logFilter === 'WARN' && e.level !== 'WARN' && e.level !== 'ERROR') return false;
      if (q && !matchesSandboxEntrySearch(e, q)) return false;
      return true;
    });
  }, [entries, logFilter, deferredLogSearch]);

  const renderGroups = useMemo<RenderGroup[]>(() => {
    if (logRawMode) return [];
    const groups: RenderGroup[] = [];
    for (let i = 0; i < filteredEntries.length; i++) {
      const entry = filteredEntries[i];
      if (entry.kind === 'summary') {
        const prev = groups[groups.length - 1];
        if (prev && prev.type === 'summary-block') {
          prev.entries.push(entry);
        } else {
          groups.push({ type: 'summary-block', entries: [entry], vkey: -(entry.index + 1) });
        }
      } else {
        groups.push({ type: 'entry', entry, vkey: entry.index });
      }
    }
    return groups;
  }, [filteredEntries, logRawMode]);

  const shouldVirtualize =
    filteredEntries.length > VIRTUAL_LOG_THRESHOLD &&
    (logRawMode || renderGroups.length > VIRTUAL_LOG_THRESHOLD);

  const virtualSlice = useMemo(() => {
    const count = logRawMode ? filteredEntries.length : renderGroups.length;
    if (!shouldVirtualize || count === 0) {
      return {
        startIdx: 0,
        endIdx: count,
        topPad: 0,
        bottomPad: 0,
      };
    }

    const offsets = new Float64Array(count + 1);
    const cache = heightCacheRef.current;
    if (logRawMode) {
      for (let i = 0; i < count; i++) {
        const vkey = filteredEntries[i].index;
        const h = (!logWrap ? 20 : cache.get(vkey)) ?? 20;
        offsets[i + 1] = offsets[i] + h;
      }
    } else {
      for (let i = 0; i < count; i++) {
        const grp = renderGroups[i];
        const h = cache.get(grp.vkey) ?? estimateGroupHeight(grp, openHttpHeaders, expandedBodies);
        offsets[i + 1] = offsets[i] + h;
      }
    }

    const totalHeight = offsets[count];
    const vp = Math.max(scrollWindow.viewport, 480);
    const effectiveTop = autoScrollRef.current ? Math.max(0, totalHeight - vp) : scrollWindow.top;
    const effectiveBottom = autoScrollRef.current ? totalHeight : scrollWindow.top + vp;

    const firstVisible = findIndexAtOffset(offsets, count, effectiveTop);
    const lastVisible = findIndexAtOffset(offsets, count, effectiveBottom);
    const startIdx = Math.max(0, firstVisible - VIRTUAL_LOG_OVERSCAN);
    const endIdx = Math.min(count, lastVisible + VIRTUAL_LOG_OVERSCAN + 1);

    return {
      startIdx,
      endIdx,
      topPad: Math.round(offsets[startIdx]),
      bottomPad: Math.max(0, Math.round(totalHeight - offsets[endIdx])),
    };
  }, [
    shouldVirtualize,
    logRawMode,
    logWrap,
    filteredEntries,
    renderGroups,
    openHttpHeaders,
    expandedBodies,
    scrollWindow.top,
    scrollWindow.viewport,
  ]);

  // Измерение фактической высоты отрисованных карточек окна в едином чтении layout (без layout thrashing)
  useLayoutEffect(() => {
    if (!shouldVirtualize) return;
    const container = virtualInnerRef.current;
    if (!container) return;
    const children = container.children;
    const cache = heightCacheRef.current;
    for (let i = 0; i < children.length; i++) {
      const child = children[i] as HTMLElement;
      const rawKey = child.dataset.vkey;
      if (rawKey === undefined) continue;
      const numKey = Number(rawKey);
      const h = child.offsetHeight;
      if (h > 0) {
        cache.set(numKey, h);
      }
    }
  });

  useLayoutEffect(() => {
    if (!autoScrollRef.current) return;
    const el = logBoxRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      lastCommittedTopRef.current = el.scrollTop;
    }
  }, [entries, rawLineCount, logRawMode]);

  const toggleBodyExpand = useCallback((entryIdx: number) => {
    heightCacheRef.current.delete(entryIdx);
    setExpandedBodies((prev) => ({ ...prev, [entryIdx]: !prev[entryIdx] }));
  }, []);

  const toggleHttpHeaders = useCallback((entryIdx: number, currentOpen: boolean) => {
    heightCacheRef.current.delete(entryIdx);
    setOpenHttpHeaders((prev) => ({ ...prev, [entryIdx]: !currentOpen }));
  }, []);

  const scrollLogToTop = useCallback(() => {
    const el = logBoxRef.current;
    if (!el) return;
    autoScrollRef.current = false;
    lastCommittedTopRef.current = 0;
    setScrollWindow({ top: 0, viewport: el.clientHeight || 480 });
    el.scrollTop = 0;
  }, []);

  const scrollLogToBottom = useCallback(() => {
    const el = logBoxRef.current;
    if (!el) return;
    autoScrollRef.current = true;
    el.scrollTop = el.scrollHeight;
    lastCommittedTopRef.current = el.scrollTop;
    setScrollWindow({ top: el.scrollTop, viewport: el.clientHeight || 480 });
  }, []);

  const copyCurrentLog = useCallback(() => {
    const text = logRawMode
      ? filteredEntries.map((e) => e.rawText).join('\n')
      : formatEntriesForClipboard(filteredEntries);
    void copyToClipboard(text).then((ok) => {
      if (!ok) {
        toast.error('Не удалось скопировать лог в буфер обмена');
        return;
      }
      setLogCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setLogCopied(false), 2000);
      toast.success('Лог скопирован в буфер обмена');
    });
  }, [filteredEntries, logRawMode]);

  const downloadCurrentLog = useCallback(() => {
    const text = logRawMode
      ? filteredEntries.map((e) => e.rawText).join('\n')
      : formatEntriesForClipboard(filteredEntries);
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${scriptName || 'sandbox'}-k6-debug.log`;
    a.click();
    URL.revokeObjectURL(url);
  }, [filteredEntries, logRawMode, scriptName]);

  const isVerticalSplit = splitLayout === 'vertical';
  const visibleRawEntries = shouldVirtualize
    ? filteredEntries.slice(virtualSlice.startIdx, virtualSlice.endIdx)
    : filteredEntries;
  const visibleGroups = shouldVirtualize
    ? renderGroups.slice(virtualSlice.startIdx, virtualSlice.endIdx)
    : renderGroups;

  return (
    <>
      {logExpanded && (
        <div
          className="fixed inset-0 z-40 bg-black/75 backdrop-blur-[2px]"
          onClick={() => setLogExpanded(false)}
        />
      )}

      <div
        className={cn(
          'flex flex-col overflow-hidden rounded-xl border bg-[#0b0f18] text-slate-200',
          logExpanded
            ? 'fixed inset-3 z-50 border-[#2a3650] shadow-2xl'
            : 'border-slate-800 dark:border-[#232e44]'
        )}
      >
        {!logExpanded && isVerticalSplit && (
          <div
            onMouseDown={(e) => startResizeLogHeight(e, -1)}
            title="Потяните вверх/вниз для изменения высоты консоли"
            className="group flex h-2 cursor-ns-resize items-center justify-center bg-[#101624] hover:bg-indigo-950/80 border-b border-[#1e283c] transition-colors"
          >
            <GripHorizontal className="h-3 w-3 text-slate-600 group-hover:text-indigo-400" />
          </div>
        )}

        <div
          onDoubleClick={() => setLogExpanded((v) => !v)}
          className="flex flex-wrap items-center gap-1.5 border-b border-[#1e283c] bg-[#101624] px-3 py-1.5 text-xs"
        >
          <span className="font-semibold text-slate-200 inline-flex items-center gap-1.5 mr-1">
            <Terminal className="h-3.5 w-3.5 text-indigo-400" />
            Вывод
          </span>

          <div className="inline-flex flex-wrap rounded-md border border-[#25324a] bg-[#0d121d] p-0.5 gap-0.5">
            {(
              [
                ['ALL', 'Все', 0],
                ['CONSOLE', 'Консоль', counts.consoleCnt],
                ['HTTP', 'HTTP', counts.httpCnt],
                ['SUMMARY', 'Итоги', counts.hasSummary ? 1 : 0],
                ['WARN', 'WARN+', counts.warnCnt],
                ['ERROR', 'ERROR', counts.errCnt],
              ] as const
            ).map(([key, title, cnt]) => {
              const active = logFilter === key;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => setLogFilter(key)}
                  className={cn(
                    'inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium cursor-pointer transition-colors tabular-nums',
                    active
                      ? key === 'ERROR'
                        ? 'bg-rose-600 text-white'
                        : 'bg-[#1e283d] text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  )}
                >
                  <span>{title}</span>
                  {cnt > 0 && key !== 'SUMMARY' && (
                    <span
                      className={cn(
                        'rounded px-1 text-[10px] leading-4 tabular-nums',
                        active
                          ? 'bg-white/20 text-white'
                          : key === 'ERROR'
                            ? 'bg-rose-950 text-rose-300'
                            : key === 'WARN'
                              ? 'bg-amber-950 text-amber-300'
                              : 'bg-[#1a2336] text-slate-300'
                      )}
                    >
                      {cnt}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="relative flex items-center">
            <Search className="pointer-events-none absolute left-2 h-3 w-3 text-slate-500" />
            <input
              type="text"
              value={logSearch}
              onChange={(e) => setLogSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && logSearch) {
                  e.preventDefault();
                  e.stopPropagation();
                  setLogSearch('');
                }
              }}
              placeholder="Поиск…"
              className="h-6.5 w-32 sm:w-40 rounded-md border border-[#25324a] bg-[#0b0f18] pl-6 pr-5 text-[11px] text-slate-200 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
            />
            {logSearch && (
              <button
                type="button"
                onClick={() => setLogSearch('')}
                className="absolute right-1.5 text-slate-500 hover:text-slate-300 cursor-pointer"
                title="Сбросить поиск (Esc)"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>

          {running ? (
            <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-indigo-300 ml-1">
              <StatusDot tone="info" pulse className="h-1.5 w-1.5" />
              {execFn}()
            </span>
          ) : (
            exitInfo && (
              <span
                className={cn(
                  'font-mono text-[11px] ml-1 px-2 py-0.5 rounded tabular-nums',
                  exitInfo.ok
                    ? 'bg-emerald-950/70 text-emerald-300 border border-emerald-800/60'
                    : 'bg-amber-950/70 text-amber-300 border border-amber-800/60'
                )}
              >
                {exitInfo.text}
              </span>
            )
          )}

          <div className="ml-auto flex flex-wrap items-center gap-1">
            {logExpanded &&
              (running ? (
                <button
                  type="button"
                  onClick={onStop}
                  className="inline-flex items-center gap-1 rounded-md bg-rose-600 hover:bg-rose-500 px-2.5 py-1 text-[11px] font-semibold text-white cursor-pointer"
                >
                  <Square className="h-3 w-3 fill-current" />
                  Остановить
                </button>
              ) : (
                <button
                  type="button"
                  disabled={starting || !canRun}
                  onClick={onRun}
                  title="Запустить отладку (Ctrl+Enter)"
                  className="inline-flex items-center gap-1 rounded-md bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-2.5 py-1 text-[11px] font-semibold text-white cursor-pointer"
                >
                  <Play className="h-3 w-3 fill-current" />
                  Запустить
                </button>
              ))}

            <button
              type="button"
              onClick={() =>
                onChangeHttpDebug(
                  httpDebug === '' ? 'HTTP_DEBUG_FULL' : httpDebug === 'HTTP_DEBUG_FULL' ? 'HTTP_DEBUG' : ''
                )
              }
              title="Быстрое переключение инспекции HTTP (--http-debug)"
              className={cn(
                'rounded-md border px-1.5 py-0.5 text-[10px] font-mono cursor-pointer transition-colors',
                httpDebug
                  ? 'border-sky-500/50 bg-sky-500/20 text-sky-200'
                  : 'border-[#25324a] bg-[#151d2c] text-slate-400 hover:text-slate-200'
              )}
            >
              {httpDebug === 'HTTP_DEBUG_FULL'
                ? 'HTTP:FULL'
                : httpDebug === 'HTTP_DEBUG'
                  ? 'HTTP:HDR'
                  : 'HTTP:OFF'}
            </button>

            <button
              type="button"
              onClick={() => setLogRawMode((v) => !v)}
              title={
                logRawMode
                  ? 'Включён сырой вывод k6 (нажмите для структурированного режима)'
                  : 'Включено форматирование k6 (нажмите для просмотра RAW)'
              }
              className={cn(
                'rounded-md border px-1.5 py-0.5 text-[10px] font-mono cursor-pointer transition-colors',
                logRawMode
                  ? 'border-amber-700/70 bg-amber-950/60 text-amber-300'
                  : 'border-indigo-500/40 bg-indigo-500/15 text-indigo-300 hover:bg-indigo-500/25'
              )}
            >
              {logRawMode ? 'RAW' : 'Формат'}
            </button>

            <button
              type="button"
              onClick={() => setLogWrap((v) => !v)}
              title={logWrap ? 'Перенос длинных строк включён' : 'Перенос длинных строк выключен'}
              className={cn(
                'rounded p-1 cursor-pointer',
                logWrap ? 'bg-[#1c263a] text-white' : 'text-slate-400 hover:bg-[#1c263a] hover:text-white'
              )}
            >
              <WrapText className="h-3.5 w-3.5" />
            </button>
            {filteredEntries.length > 12 && (
              <>
                <button
                  type="button"
                  onClick={scrollLogToTop}
                  title="В начало лога"
                  className="rounded p-1 text-slate-400 hover:bg-[#1c263a] hover:text-white cursor-pointer"
                >
                  <ArrowUp className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={scrollLogToBottom}
                  title="В конец лога"
                  className="rounded p-1 text-slate-400 hover:bg-[#1c263a] hover:text-white cursor-pointer"
                >
                  <ArrowDown className="h-3.5 w-3.5" />
                </button>
              </>
            )}
            <button
              type="button"
              disabled={filteredEntries.length === 0}
              onClick={copyCurrentLog}
              title="Копировать лог"
              className={cn(
                'inline-flex items-center gap-1 rounded px-1.5 py-1 text-[11px] font-medium transition-colors disabled:opacity-40 cursor-pointer',
                logCopied
                  ? 'bg-emerald-500/20 text-emerald-300 ring-1 ring-inset ring-emerald-500/40'
                  : 'text-slate-400 hover:bg-[#1c263a] hover:text-white'
              )}
            >
              {logCopied ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-400" />
                  <span>Скопировано</span>
                </>
              ) : (
                <Clipboard className="h-3.5 w-3.5" />
              )}
            </button>
            <button
              type="button"
              disabled={filteredEntries.length === 0}
              onClick={downloadCurrentLog}
              title="Скачать лог (.log)"
              className="rounded p-1 text-slate-400 hover:bg-[#1c263a] hover:text-white disabled:opacity-40 cursor-pointer"
            >
              <Download className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={onClearLog}
              title="Очистить лог"
              className="rounded p-1 text-slate-400 hover:bg-[#1c263a] hover:text-white cursor-pointer"
            >
              <Eraser className="h-3.5 w-3.5" />
            </button>

            {!logExpanded && (
              <button
                type="button"
                onClick={onToggleSplitLayout}
                title={
                  isVerticalSplit
                    ? 'Расположить редактор и консоль рядом (2 колонки)'
                    : 'Расположить консоль под редактором'
                }
                className="hidden xl:inline-flex rounded p-1 text-slate-400 hover:bg-[#1c263a] hover:text-white cursor-pointer"
              >
                {isVerticalSplit ? <Columns2 className="h-3.5 w-3.5" /> : <Rows2 className="h-3.5 w-3.5" />}
              </button>
            )}

            <button
              type="button"
              onClick={() => setLogExpanded((v) => !v)}
              title={logExpanded ? 'Свернуть обратно (Esc)' : 'Развернуть консоль на весь экран'}
              className="inline-flex items-center gap-1 rounded-md border border-[#2a3650] bg-[#151d2c] hover:bg-[#1e283d] px-2 py-0.5 text-[11px] font-medium text-slate-100 cursor-pointer"
            >
              {logExpanded ? (
                <>
                  <Minimize2 className="h-3 w-3 text-indigo-400" />
                  <span>Свернуть</span>
                </>
              ) : (
                <>
                  <Maximize2 className="h-3 w-3 text-indigo-400" />
                  <span className="hidden sm:inline">Экран</span>
                </>
              )}
            </button>
          </div>
        </div>

        <div
          ref={logBoxRef}
          onScroll={handleLogScroll}
          style={
            logExpanded
              ? undefined
              : isVerticalSplit
                ? { height: `${logHeight}px` }
                : { height: 'calc(100vh - 200px)', minHeight: '460px' }
          }
          className={cn(
            logExpanded ? 'flex-1 min-h-0' : '',
            'overflow-auto p-3 font-mono text-xs leading-relaxed tabular-nums'
          )}
        >
          {filteredEntries.length === 0 ? (
            <div className="flex h-full min-h-32 flex-col items-center justify-center gap-2 text-center text-slate-500">
              {logFilter === 'HTTP' && !httpDebug && !running ? (
                <>
                  <div>Трассировка HTTP-запросов и ответов сейчас выключена.</div>
                  <button
                    type="button"
                    onClick={() => onChangeHttpDebug('HTTP_DEBUG_FULL')}
                    className="rounded-md border border-sky-500/40 bg-sky-500/15 px-3 py-1 font-sans text-xs font-medium text-sky-200 hover:bg-sky-500/25 cursor-pointer"
                  >
                    Включить --http-debug=full
                  </button>
                </>
              ) : (
                <span>
                  {rawLineCount === 0
                    ? 'Нажмите «Запустить отладку» (Ctrl+Enter), чтобы увидеть вывод k6 и HTTP-инспектор.'
                    : 'Нет записей по выбранному фильтру.'}
                </span>
              )}
            </div>
          ) : logRawMode ? (
            <div>
              {shouldVirtualize && virtualSlice.topPad > 0 && (
                <div style={{ height: `${virtualSlice.topPad}px` }} aria-hidden="true" />
              )}
              <pre
                ref={setVirtualInnerNode}
                className={cn(
                  'm-0 font-mono text-xs leading-5',
                  logWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'
                )}
              >
                {visibleRawEntries.map((e) => (
                  <div
                    key={e.index}
                    data-vkey={e.index}
                    className={
                      e.level === 'ERROR'
                        ? 'text-rose-400'
                        : e.level === 'WARN'
                          ? 'text-amber-300'
                          : 'text-slate-200'
                    }
                  >
                    {e.rawText}
                  </div>
                ))}
              </pre>
              {shouldVirtualize && virtualSlice.bottomPad > 0 && (
                <div style={{ height: `${virtualSlice.bottomPad}px` }} aria-hidden="true" />
              )}
            </div>
          ) : (
            <div>
              {shouldVirtualize && virtualSlice.topPad > 0 && (
                <div style={{ height: `${virtualSlice.topPad}px` }} aria-hidden="true" />
              )}
              <div ref={setVirtualInnerNode}>
                {visibleGroups.map((grp) => {
                  if (grp.type === 'summary-block') {
                    return (
                      <div key={`sum-${grp.vkey}`} data-vkey={grp.vkey} className="pb-1.5">
                        <div className="rounded-lg border border-[#1e283c] bg-[#101624] px-3.5 py-2.5 overflow-x-auto">
                          <div className="mb-1.5 flex items-center justify-between border-b border-[#1e283c] pb-1 text-[11px] text-slate-400">
                            <span className="font-semibold text-indigo-300">Сводка метрик и проверок k6</span>
                            <span>{grp.entries.filter((x) => x.summaryStyle !== 'blank').length} стр.</span>
                          </div>
                          <div className="whitespace-pre leading-5">
                            {grp.entries.map((se) => {
                              if (se.summaryStyle === 'blank') {
                                return <div key={se.index} className="h-2" />;
                              }
                              const rowCls =
                                se.summaryStyle === 'banner'
                                  ? 'text-indigo-300 font-bold pt-0.5'
                                  : se.summaryStyle === 'section'
                                    ? 'text-sky-300 font-semibold pt-1'
                                    : se.summaryStyle === 'check-pass'
                                      ? 'text-emerald-400 font-medium'
                                      : se.summaryStyle === 'check-fail'
                                        ? 'text-rose-400 font-semibold'
                                        : se.summaryStyle === 'metric-warn'
                                          ? 'text-amber-300'
                                          : 'text-slate-200';
                              return (
                                <div key={se.index} className={rowCls}>
                                  {se.rawText}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    );
                  }

                  const e = grp.entry;
                  const isBodyExpanded = Boolean(expandedBodies[e.index]);

                  if (e.kind === 'command') {
                    return (
                      <div key={e.index} data-vkey={grp.vkey} className="pb-1.5">
                        <div className="flex items-center gap-2 rounded-lg border border-[#1e283c] bg-[#101624] px-3 py-1.5 text-[11px] text-slate-300">
                          <span className="text-indigo-400 font-bold select-none">❯</span>
                          <span className={logWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'}>
                            {e.title.replace(/^\$\s*/, '')}
                          </span>
                        </div>
                      </div>
                    );
                  }

                  if (e.kind === 'system') {
                    return (
                      <div key={e.index} data-vkey={grp.vkey} className="pb-1.5">
                        <div
                          className={cn(
                            'flex items-start gap-2 rounded-md px-2.5 py-1 text-[11px]',
                            e.level === 'WARN'
                              ? 'bg-amber-950/30 text-amber-300 border border-amber-900/50'
                              : 'bg-[#101624]/70 text-slate-400'
                          )}
                        >
                          {e.timeShort && <span className="text-slate-500 shrink-0 tabular-nums">{e.timeShort}</span>}
                          <span className="rounded bg-[#1a2336] px-1.5 py-0.2 text-[10px] font-semibold text-slate-400 shrink-0">
                            k6
                          </span>
                          <span className={logWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'}>
                            {e.title}
                          </span>
                        </div>
                      </div>
                    );
                  }

                  if (e.kind === 'console') {
                    const badgeCls =
                      e.level === 'ERROR'
                        ? 'bg-rose-950 text-rose-300 border-rose-800/70'
                        : e.level === 'WARN'
                          ? 'bg-amber-950 text-amber-300 border-amber-800/70'
                          : 'bg-cyan-950/70 text-cyan-300 border-cyan-800/60';
                    const badgeLabel = e.level === 'ERROR' ? 'ERR' : e.level === 'WARN' ? 'WARN' : 'LOG';
                    const titleInfo = e.title ? prepareCardBody(e.title, false, isBodyExpanded) : null;
                    const jsonInfo = e.jsonBlock ? prepareCardBody(e.jsonBlock, true, isBodyExpanded) : null;
                    const showToggle =
                      Boolean(titleInfo?.truncated || jsonInfo?.truncated) ||
                      (isBodyExpanded &&
                        ((e.title?.length ?? 0) > CARD_BODY_TRUNCATE_CHARS ||
                          (e.jsonBlock?.length ?? 0) > CARD_BODY_TRUNCATE_CHARS));
                    const toggleKb = Math.max(titleInfo?.fullKb ?? 0, jsonInfo?.fullKb ?? 0);

                    return (
                      <div key={e.index} data-vkey={grp.vkey} className="pb-1.5">
                        <div
                          className={cn(
                            'rounded-lg border px-3 py-1.5',
                            e.level === 'ERROR'
                              ? 'border-rose-900/60 bg-rose-950/20'
                              : e.level === 'WARN'
                                ? 'border-amber-900/50 bg-amber-950/15'
                                : 'border-[#1e283c] bg-[#101624]/65'
                          )}
                        >
                          <div className="flex items-start gap-2">
                            {e.timeShort && (
                              <span className="text-slate-500 text-[11px] shrink-0 tabular-nums pt-0.5">
                                {e.timeShort}
                              </span>
                            )}
                            <span
                              className={cn(
                                'rounded border px-1.5 py-0.2 text-[10px] font-semibold shrink-0 mt-0.5',
                                badgeCls
                              )}
                            >
                              {badgeLabel}
                            </span>
                            {e.vu && (
                              <span className="text-[10px] text-slate-500 shrink-0 pt-0.5 tabular-nums">
                                VU#{e.vu}
                              </span>
                            )}
                            <div className="min-w-0 flex-1 space-y-1.5">
                              {titleInfo && (
                                <div
                                  className={cn(
                                    logWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre overflow-x-auto',
                                    e.level === 'ERROR'
                                      ? 'text-rose-200'
                                      : e.level === 'WARN'
                                        ? 'text-amber-200'
                                        : 'text-slate-100'
                                  )}
                                >
                                  {titleInfo.display}
                                  {titleInfo.truncated ? '…' : ''}
                                </div>
                              )}
                              {jsonInfo && (
                                <pre
                                  className={cn(
                                    'm-0 rounded-md border border-[#1e283c] bg-[#070a10] px-3 py-2 text-[11px] leading-5 text-emerald-200 overflow-x-auto',
                                    logWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'
                                  )}
                                >
                                  {jsonInfo.display}
                                  {jsonInfo.truncated ? '\n…' : ''}
                                </pre>
                              )}
                              {showToggle && (
                                <button
                                  type="button"
                                  onClick={() => toggleBodyExpand(e.index)}
                                  className="inline-flex items-center rounded border border-indigo-500/40 bg-indigo-500/15 hover:bg-indigo-500/25 px-2 py-0.5 text-[11px] font-sans font-medium text-indigo-200 cursor-pointer transition-colors"
                                >
                                  {isBodyExpanded ? 'Свернуть' : `Показать полностью (${toggleKb} КБ)`}
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  }

                  if (e.kind === 'http' && e.http) {
                    const isReq = e.http.direction === 'request';
                    const sc = e.http.statusCode;
                    const statusBorder = isReq
                      ? 'border-sky-900/60 bg-sky-950/15'
                      : sc !== null && sc >= 500
                        ? 'border-rose-900/70 bg-rose-950/20'
                        : sc !== null && sc >= 400
                          ? 'border-amber-900/70 bg-amber-950/20'
                          : 'border-emerald-900/60 bg-emerald-950/15';
                    const pillCls = isReq
                      ? 'bg-sky-950 text-sky-300 border-sky-800'
                      : sc !== null && sc >= 500
                        ? 'bg-rose-950 text-rose-300 border-rose-800'
                        : sc !== null && sc >= 400
                          ? 'bg-amber-950 text-amber-300 border-amber-800'
                          : 'bg-emerald-950 text-emerald-300 border-emerald-800';
                    const headersOpen = openHttpHeaders[e.index] ?? e.http.headers.length <= 6;
                    const httpBodyInfo = e.http.body
                      ? prepareCardBody(e.http.body, e.http.isJsonBody, isBodyExpanded)
                      : null;
                    const showBodyToggle =
                      Boolean(httpBodyInfo?.truncated) ||
                      (isBodyExpanded && (e.http.body?.length ?? 0) > CARD_BODY_TRUNCATE_CHARS);

                    return (
                      <div key={e.index} data-vkey={grp.vkey} className="pb-1.5">
                        <div className={cn('rounded-lg border p-2.5 space-y-2', statusBorder)}>
                          <div className="flex flex-wrap items-center gap-2">
                            {e.timeShort && (
                              <span className="text-slate-500 text-[11px] tabular-nums">{e.timeShort}</span>
                            )}
                            <span
                              className={cn(
                                'rounded border px-1.5 py-0.5 text-[10px] font-bold tabular-nums',
                                pillCls
                              )}
                            >
                              {isReq ? '→ REQ' : `← RES${sc ? ` ${sc}` : ''}`}
                            </span>
                            <span className="font-semibold text-slate-100 break-all">{e.http.firstLine}</span>
                            <span className="ml-auto text-[11px] text-slate-400 tabular-nums">
                              {[e.vu ? `VU#${e.vu}` : '', e.iter !== null ? `ит.${e.iter}` : '']
                                .filter(Boolean)
                                .join(' · ')}
                            </span>
                          </div>

                          {e.http.headers.length > 0 && (
                            <div>
                              <button
                                type="button"
                                onClick={() => toggleHttpHeaders(e.index, headersOpen)}
                                className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-slate-200 cursor-pointer"
                              >
                                {headersOpen ? (
                                  <ChevronDown className="h-3.5 w-3.5" />
                                ) : (
                                  <ChevronRight className="h-3.5 w-3.5" />
                                )}
                                <span>Заголовки ({e.http.headers.length})</span>
                              </button>
                              {headersOpen && (
                                <div className="mt-1 rounded-md border border-[#1e283c] bg-[#070a10] px-2.5 py-1.5 text-[11px] space-y-0.5">
                                  {e.http.headers.map((h, hi) => (
                                    <div key={hi} className="break-words">
                                      <span className="text-slate-400">{h.name}:</span>{' '}
                                      <span className="text-slate-200">{h.value}</span>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}

                          {httpBodyInfo && e.http.body && (
                            <div className="space-y-1.5">
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-[10px] uppercase tracking-wider text-slate-400">
                                  Тело {e.http.isJsonBody ? '(JSON)' : `(${e.http.body.length} симв.)`}
                                </span>
                                {showBodyToggle && (
                                  <button
                                    type="button"
                                    onClick={() => toggleBodyExpand(e.index)}
                                    className="inline-flex items-center rounded border border-sky-500/40 bg-sky-500/15 hover:bg-sky-500/25 px-2 py-0.5 text-[11px] font-sans font-medium text-sky-200 cursor-pointer transition-colors"
                                  >
                                    {isBodyExpanded ? 'Свернуть' : `Показать полностью (${httpBodyInfo.fullKb} КБ)`}
                                  </button>
                                )}
                              </div>
                              <pre
                                className={cn(
                                  'm-0 max-h-96 overflow-auto rounded-md border border-[#1e283c] bg-[#070a10] px-3 py-2 text-[11px] leading-5',
                                  e.http.isJsonBody ? 'text-emerald-200' : 'text-slate-200',
                                  logWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'
                                )}
                              >
                                {httpBodyInfo.display}
                                {httpBodyInfo.truncated ? '\n…' : ''}
                              </pre>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  }

                  if (e.kind === 'error') {
                    const isErr = e.level === 'ERROR';
                    const errBodyInfo = e.body ? prepareCardBody(e.body, false, isBodyExpanded) : null;
                    const showErrToggle =
                      Boolean(errBodyInfo?.truncated) ||
                      (isBodyExpanded && (e.body?.length ?? 0) > CARD_BODY_TRUNCATE_CHARS);

                    return (
                      <div key={e.index} data-vkey={grp.vkey} className="pb-1.5">
                        <div
                          className={cn(
                            'rounded-lg border-l-4 border px-3 py-2 space-y-1',
                            isErr
                              ? 'border-rose-900/70 border-l-rose-500 bg-rose-950/30 text-rose-200'
                              : 'border-amber-900/70 border-l-amber-500 bg-amber-950/25 text-amber-200'
                          )}
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            {e.timeShort && (
                              <span className="text-slate-400 text-[11px] tabular-nums">{e.timeShort}</span>
                            )}
                            <span
                              className={cn(
                                'rounded px-1.5 py-0.5 text-[10px] font-bold',
                                isErr ? 'bg-rose-600 text-white' : 'bg-amber-600 text-white'
                              )}
                            >
                              {e.level}
                            </span>
                            <span className="font-semibold">{e.title}</span>
                          </div>
                          {errBodyInfo && (
                            <>
                              <pre
                                className={cn(
                                  'm-0 pt-1 text-[11px] leading-5',
                                  isErr ? 'text-rose-200/95' : 'text-amber-200/95',
                                  logWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre overflow-x-auto'
                                )}
                              >
                                {errBodyInfo.display}
                                {errBodyInfo.truncated ? '\n…' : ''}
                              </pre>
                              {showErrToggle && (
                                <button
                                  type="button"
                                  onClick={() => toggleBodyExpand(e.index)}
                                  className="inline-flex items-center rounded border border-rose-500/40 bg-rose-500/15 hover:bg-rose-500/25 px-2 py-0.5 text-[11px] font-sans font-medium text-rose-200 cursor-pointer transition-colors"
                                >
                                  {isBodyExpanded ? 'Свернуть' : `Показать полностью (${errBodyInfo.fullKb} КБ)`}
                                </button>
                              )}
                            </>
                          )}
                          {e.errorDetail && (
                            <div className="text-[11px] pt-0.5 break-words">
                              <span className="font-semibold opacity-80">Причина: </span>
                              <span>{e.errorDetail}</span>
                            </div>
                          )}
                          {e.hintDetail && (
                            <div className="text-[11px] pt-0.5 break-words text-indigo-300">
                              <span className="font-semibold">Подсказка: </span>
                              <span>{e.hintDetail}</span>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div key={e.index} data-vkey={grp.vkey} className="pb-1">
                      <div
                        className={cn(
                          'px-2 py-0.5 text-slate-200',
                          logWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'
                        )}
                      >
                        {e.title}
                      </div>
                    </div>
                  );
                })}
              </div>
              {shouldVirtualize && virtualSlice.bottomPad > 0 && (
                <div style={{ height: `${virtualSlice.bottomPad}px` }} aria-hidden="true" />
              )}
            </div>
          )}
        </div>

        {!logExpanded && isVerticalSplit && (
          <div
            onMouseDown={(e) => startResizeLogHeight(e, 1)}
            title="Потяните вниз/вверх для изменения высоты консоли"
            className="group flex h-2.5 cursor-ns-resize items-center justify-center bg-[#101624] hover:bg-indigo-950/80 border-t border-[#1e283c] transition-colors"
          >
            <GripHorizontal className="h-3 w-3 text-slate-600 group-hover:text-indigo-400" />
          </div>
        )}
      </div>
    </>
  );
});

export function SandboxPage() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const confirm = useConfirm();
  const qc = useQueryClient();

  const preselectId = searchParams.get('script') || '';
  const [selectedScriptId, setSelectedScriptId] = useState<string>(preselectId);
  const [existingScript, setExistingScript] = useState<{ id: number; name: string; version?: number } | null>(null);
  const [files, setFiles] = useState<Record<string, SbFile>>({
    'main.js': { text: DEFAULT_TEMPLATE, b64: null },
  });
  // Живые тексты редактируемых файлов без клонирования `files` и перерисовки страницы на каждый символ в Monaco
  const fileContentsRef = useRef<Record<string, string>>({
    'main.js': DEFAULT_TEMPLATE,
  });
  const [editorSyncVersion, setEditorSyncVersion] = useState(0);
  const [currentPath, setCurrentPath] = useState('main.js');
  const currentPathRef = useRef(currentPath);
  currentPathRef.current = currentPath;
  const [entry, setEntry] = useState('main.js');
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;

  useUnsavedChangesGuard(dirty);

  // IDE UI panels & split mode
  const [filesDrawerOpen, setFilesDrawerOpen] = useState(false);
  const [fileFilter, setFileFilter] = useState('');
  const [configDrawerOpen, setConfigDrawerOpen] = useState(false);
  const filesDrawerRef = useRef<HTMLDivElement | null>(null);
  const filesToggleRef = useRef<HTMLButtonElement | null>(null);
  const configDrawerRef = useRef<HTMLDivElement | null>(null);
  const configToggleRef = useRef<HTMLButtonElement | null>(null);
  const tabsStripRef = useRef<HTMLDivElement | null>(null);
  const [splitLayout, setSplitLayout] = useState<SplitLayout>(() => {
    try {
      return localStorage.getItem('k6lab.sandbox.layout') === 'vertical' ? 'vertical' : 'horizontal';
    } catch {
      return 'horizontal';
    }
  });

  // Параметры прогона
  const [fns, setFns] = useState<string[]>([]);
  const [execFn, setExecFn] = useState('default');
  const [vusStr, setVusStr] = useState('1');
  const [iterStr, setIterStr] = useState('1');
  const [maxDurStr, setMaxDurStr] = useState('300');
  const [httpDebug, setHttpDebug] = useState('');
  const [selectedFlags, setSelectedFlags] = useState<string[]>([]);
  const [envText, setEnvText] = useState('');

  // Сессия запуска и буфер логов
  const [activeSession, setActiveSession] = useState<{ id: string; seq: number } | null>(null);
  const activeSessionRef = useRef<{ id: string; seq: number } | null>(null);
  activeSessionRef.current = activeSession;
  const [starting, setStarting] = useState(false);
  const [running, setRunning] = useState(false);
  const logParserRef = useRef(createSandboxLogParserState());
  const [logSnapshot, setLogSnapshot] = useState<{
    entries: ParsedSandboxEntry[];
    counts: SandboxLogCounts;
    rawCount: number;
  }>({
    entries: [],
    counts: EMPTY_LOG_COUNTS,
    rawCount: 0,
  });
  const [logResetKey, setLogResetKey] = useState(0);
  const [exitInfo, setExitInfo] = useState<{ text: string; ok: boolean } | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const loadSeqRef = useRef(0);
  const runSeqRef = useRef(0);
  const fnInspectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fnInspectAbortRef = useRef<AbortController | null>(null);

  const { data: initData, isLoading } = useQuery({
    queryKey: ['sandbox-init'],
    queryFn: ({ signal }) => apiFetch('/api/v1/sandbox/init', { signal }),
  });

  const canRun = Boolean(initData?.k6Version) && Object.keys(files).length > 0;

  const liveStateRef = useRef({
    files,
    entry,
    execFn,
    fns,
    vusStr,
    iterStr,
    maxDurStr,
    httpDebug,
    selectedFlags,
    envText,
    starting,
    running,
    canRun,
  });
  liveStateRef.current = {
    files,
    entry,
    execFn,
    fns,
    vusStr,
    iterStr,
    maxDurStr,
    httpDebug,
    selectedFlags,
    envText,
    starting,
    running,
    canRun,
  };

  // Модальные окна
  const [newFileModal, setNewFileModal] = useState(false);
  const [newFileName, setNewFileName] = useState('');
  const [examplesModal, setExamplesModal] = useState(false);
  const [saveModal, setSaveModal] = useState(false);
  const [saveName, setSaveName] = useState('');
  const [saveDesc, setSaveDesc] = useState('');
  const [saveComment, setSaveComment] = useState('');
  const [saving, setSaving] = useState(false);

  const scheduleEntryFunctionInspect = useCallback((source: string | null, delayMs = 350) => {
    if (fnInspectTimerRef.current) {
      clearTimeout(fnInspectTimerRef.current);
      fnInspectTimerRef.current = null;
    }
    fnInspectAbortRef.current?.abort();
    fnInspectAbortRef.current = null;

    if (source == null) {
      setFns((prev) => (prev.length === 0 ? prev : []));
      if (liveStateRef.current.execFn !== 'default') {
        liveStateRef.current.execFn = 'default';
        setExecFn('default');
      }
      return;
    }

    fnInspectTimerRef.current = setTimeout(() => {
      fnInspectTimerRef.current = null;
      const ac = new AbortController();
      fnInspectAbortRef.current = ac;
      apiFetch('/api/v1/sandbox/functions', {
        method: 'POST',
        body: { source },
        signal: ac.signal,
      })
        .then((res) => {
          if (ac.signal.aborted) return;
          const list: string[] = res.functions || [];
          setFns((prev) => {
            if (prev.length === list.length && prev.every((item, idx) => item === list[idx])) {
              return prev;
            }
            return list;
          });
          if (liveStateRef.current.execFn !== 'default' && !list.includes(liveStateRef.current.execFn)) {
            liveStateRef.current.execFn = 'default';
            setExecFn('default');
          }
        })
        .catch(() => {});
    }, delayMs);
  }, []);

  useEffect(() => {
    return () => {
      if (fnInspectTimerRef.current) clearTimeout(fnInspectTimerRef.current);
      fnInspectAbortRef.current?.abort();
    };
  }, []);

  const toggleSplitLayout = useCallback(() => {
    setSplitLayout((prev) => {
      const next: SplitLayout = prev === 'horizontal' ? 'vertical' : 'horizontal';
      try {
        localStorage.setItem('k6lab.sandbox.layout', next);
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const handleChangeHttpDebug = useCallback((next: string) => {
    liveStateRef.current.httpDebug = next;
    setHttpDebug(next);
  }, []);

  const stopActiveSessionSilently = useCallback((resetUi = false) => {
    const sess = activeSessionRef.current;
    ++runSeqRef.current;
    activeSessionRef.current = null;
    if (sess) {
      const { token, header } = getCsrf();
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (token) headers[header] = token;
      fetch(`/api/v1/sandbox/${sess.id}/stop`, {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        keepalive: true,
      }).catch(() => {});
    }
    if (resetUi) {
      setActiveSession(null);
      setRunning(false);
      setStarting(false);
    }
  }, []);

  useEffect(() => {
    const onPageHide = () => stopActiveSessionSilently(false);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      stopActiveSessionSilently(false);
    };
  }, [stopActiveSessionSilently]);

  const applyExampleTemplate = useCallback(
    (tpl: ScriptExampleTemplate) => {
      stopActiveSessionSilently(true);
      ++loadSeqRef.current;
      const nextFiles: Record<string, SbFile> = {};
      const nextContents: Record<string, string> = {};
      for (const [p, content] of Object.entries(tpl.files)) {
        nextFiles[p] = { text: content, b64: null };
        nextContents[p] = content;
      }
      fileContentsRef.current = nextContents;
      const envStr = Object.entries(tpl.env)
        .map(([k, v]) => `${k}=${v}`)
        .join('\n');

      liveStateRef.current.files = nextFiles;
      liveStateRef.current.entry = tpl.entrypoint;
      liveStateRef.current.execFn = tpl.defaultExecFn || 'default';
      liveStateRef.current.envText = envStr;

      setExistingScript(null);
      setSelectedScriptId('');
      setFiles(nextFiles);
      setEditorSyncVersion((v) => v + 1);
      setEntry(tpl.entrypoint);
      setCurrentPath(tpl.entrypoint);
      setExecFn(tpl.defaultExecFn || 'default');
      setEnvText(envStr);
      setSaveName(tpl.suggestedName);
      setSaveDesc(tpl.title);
      setFileFilter('');
      dirtyRef.current = false;
      setDirty(false);
      setExamplesModal(false);
      toast.success(`Загружен пример: «${tpl.title}»`);
    },
    [stopActiveSessionSilently]
  );

  const preselectExample = searchParams.get('example') || '';

  const loadScriptById = useCallback(
    async (idStr: string) => {
      stopActiveSessionSilently(true);
      const mySeq = ++loadSeqRef.current;
      if (!idStr) {
        setExistingScript(null);
        const initFiles = { 'main.js': { text: DEFAULT_TEMPLATE, b64: null } };
        fileContentsRef.current = { 'main.js': DEFAULT_TEMPLATE };
        liveStateRef.current.files = initFiles;
        liveStateRef.current.entry = 'main.js';
        liveStateRef.current.execFn = 'default';
        liveStateRef.current.envText = '';
        setFiles(initFiles);
        setEditorSyncVersion((v) => v + 1);
        setEntry('main.js');
        setCurrentPath('main.js');
        setExecFn('default');
        setEnvText('');
        setFileFilter('');
        dirtyRef.current = false;
        setDirty(false);
        return;
      }
      try {
        const data = await apiFetch(`/api/v1/sandbox/script/${idStr}`);
        if (mySeq !== loadSeqRef.current) return;
        const nextFiles: Record<string, SbFile> = {};
        const nextContents: Record<string, string> = {};
        for (const f of data.files || []) {
          const txt = f.text ?? null;
          nextFiles[f.path] = { text: txt, b64: f.base64 ?? null };
          if (txt !== null) {
            nextContents[f.path] = txt;
          }
        }
        fileContentsRef.current = nextContents;
        const keys = Object.keys(nextFiles).sort();
        const ent =
          data.entrypoint && nextFiles[data.entrypoint]
            ? data.entrypoint
            : keys.find((k) => JS_EXT.test(k)) || keys[0] || 'main.js';
        const envStr = Object.entries(data.env || {})
          .map(([k, v]) => `${k}=${v}`)
          .join('\n');

        liveStateRef.current.files = nextFiles;
        liveStateRef.current.entry = ent;
        liveStateRef.current.execFn = 'default';
        liveStateRef.current.envText = envStr;

        setExistingScript({
          id: data.id,
          name: data.name,
          version: data.version ?? data.versionNumber,
        });
        setFiles(nextFiles);
        setEditorSyncVersion((v) => v + 1);
        setEntry(ent);
        setCurrentPath(ent);
        setExecFn('default');
        setEnvText(envStr);
        setFileFilter('');
        dirtyRef.current = false;
        setDirty(false);
      } catch (err: any) {
        if (mySeq === loadSeqRef.current) toast.error(err.message);
      }
    },
    [stopActiveSessionSilently]
  );

  useEffect(() => {
    if (preselectId) {
      void loadScriptById(preselectId);
    } else if (preselectExample) {
      const found = SCRIPT_EXAMPLES.find((ex) => ex.id === preselectExample);
      if (found) applyExampleTemplate(found);
    }
  }, [preselectId, preselectExample, loadScriptById, applyExampleTemplate]);

  useEffect(() => {
    const entryMeta = files[entry];
    const isBin = entryMeta && entryMeta.text === null && entryMeta.b64 !== null;
    const src = !entryMeta || isBin ? null : (fileContentsRef.current[entry] ?? entryMeta.text ?? null);
    scheduleEntryFunctionInspect(src, 200);
  }, [entry, files, scheduleEntryFunctionInspect]);

  // Опрос логов песочницы с паузой в фоновой вкладке, AbortController и адаптивным интервалом (350ms -> 1000ms)
  useEffect(() => {
    if (!activeSession) return;
    const { id: sid, seq } = activeSession;
    let cancelled = false;
    let nextIdx = 0;
    let sawErrorLine = false;
    let idleStreak = 0;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    let currentAbort: AbortController | null = null;
    let inFlight = false;

    const clearTimer = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
    };

    const scheduleNext = (delayMs: number) => {
      clearTimer();
      if (cancelled || seq !== runSeqRef.current) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      timerId = setTimeout(() => {
        timerId = null;
        void poll();
      }, delayMs);
    };

    const poll = async () => {
      if (cancelled || seq !== runSeqRef.current || inFlight) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;

      inFlight = true;
      const ac = new AbortController();
      currentAbort = ac;
      let hadNewLines = false;

      try {
        const chunk = await apiFetch(`/api/v1/sandbox/${sid}/log?from=${nextIdx}`, {
          signal: ac.signal,
        });
        if (cancelled || ac.signal.aborted || seq !== runSeqRef.current) return;
        if (chunk.lines?.length) {
          hadNewLines = true;
          idleStreak = 0;
          if (chunk.lines.some((ln: any) => String(ln.level || '').toUpperCase() === 'ERROR')) {
            sawErrorLine = true;
          }
          const parser = logParserRef.current;
          appendSandboxLogLines(parser, chunk.lines);
          setLogSnapshot({
            entries: parser.entries,
            counts: parser.counts,
            rawCount: parser.rawCount,
          });
        } else {
          idleStreak++;
        }
        nextIdx = chunk.next ?? nextIdx;
        if (chunk.done) {
          setRunning(false);
          const ok = chunk.exitCode === 0 && !chunk.note && !sawErrorLine;
          const label =
            chunk.note ||
            (chunk.exitCode === 0
              ? sawErrorLine
                ? 'Завершено с ошибками (код 0)'
                : 'Код 0 · ОК'
              : chunk.exitCode === 99
                ? 'Пороги k6 не пройдены (99)'
                : `Код выхода: ${chunk.exitCode}`);
          setExitInfo({ text: label, ok });
          return;
        }
      } catch (err: any) {
        if (cancelled || ac.signal.aborted || err?.name === 'AbortError' || seq !== runSeqRef.current) {
          return;
        }
        setRunning(false);
        setExitInfo({ text: err?.message || 'Сессия завершена', ok: false });
        return;
      } finally {
        if (currentAbort === ac) {
          currentAbort = null;
        }
        inFlight = false;
      }

      if (!cancelled && seq === runSeqRef.current) {
        const nextDelay = hadNewLines ? 350 : Math.min(1000, 350 + idleStreak * 150);
        scheduleNext(nextDelay);
      }
    };

    const onVisibilityChange = () => {
      if (cancelled || seq !== runSeqRef.current) return;
      if (document.visibilityState === 'hidden') {
        clearTimer();
      } else {
        idleStreak = 0;
        clearTimer();
        void poll();
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    void poll();

    return () => {
      cancelled = true;
      clearTimer();
      currentAbort?.abort();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [activeSession]);

  const parseEnvFromText = (raw: string) => {
    const out: Record<string, string> = {};
    raw.split(/\r?\n/).forEach((line) => {
      const t = line.trim();
      if (!t || t.startsWith('#')) return;
      const eq = t.indexOf('=');
      if (eq > 0) out[t.slice(0, eq).trim()] = t.slice(eq + 1);
    });
    return out;
  };

  const buildPayloadFiles = (map: Record<string, SbFile>) =>
    Object.entries(map).map(([path, f]) => ({
      path,
      text: f.b64 !== null && f.text === null ? null : (fileContentsRef.current[path] ?? f.text),
      base64: f.b64,
    }));

  const handleRun = useCallback(async () => {
    const st = liveStateRef.current;
    if (st.starting || st.running || !st.canRun) return;

    const mySeq = ++runSeqRef.current;
    const vus = clampInt(st.vusStr, 1, 50, 1);
    const iterations = clampInt(st.iterStr, 1, 1000, 1);
    const maxDurationSec = clampInt(st.maxDurStr, 10, 3600, 300);
    setVusStr(String(vus));
    setIterStr(String(iterations));
    setMaxDurStr(String(maxDurationSec));

    const effectiveExec =
      st.execFn !== 'default' && st.fns.length > 0 && !st.fns.includes(st.execFn) ? 'default' : st.execFn;
    if (effectiveExec !== st.execFn) {
      setExecFn(effectiveExec);
    }

    const flags: string[] = [...st.selectedFlags];
    if (st.httpDebug) flags.push(st.httpDebug);

    setActiveSession(null);
    logParserRef.current = createSandboxLogParserState();
    setLogSnapshot({ entries: [], counts: EMPTY_LOG_COUNTS, rawCount: 0 });
    setLogResetKey((k) => k + 1);
    setExitInfo(null);
    setStarting(true);

    try {
      const res = await apiFetch('/api/v1/sandbox/run', {
        method: 'POST',
        body: {
          files: buildPayloadFiles(st.files),
          entrypoint: st.entry,
          exec: effectiveExec,
          vus,
          iterations,
          maxDurationSec,
          env: parseEnvFromText(st.envText),
          flags,
        },
      });
      if (mySeq !== runSeqRef.current) {
        if (res?.id) {
          void apiFetch(`/api/v1/sandbox/${res.id}/stop`, { method: 'POST' }).catch(() => {});
        }
        return;
      }
      setStarting(false);
      setRunning(true);
      setActiveSession({ id: res.id, seq: mySeq });
    } catch (err: any) {
      if (mySeq !== runSeqRef.current) return;
      setStarting(false);
      setRunning(false);
      toast.error(err.message);
    }
  }, []);

  const handleStop = useCallback(async () => {
    const sess = activeSessionRef.current;
    if (!sess) return;
    await apiFetch(`/api/v1/sandbox/${sess.id}/stop`, { method: 'POST' }).catch(() => {});
  }, []);

  const handleClearLog = useCallback(() => {
    logParserRef.current = createSandboxLogParserState();
    setLogSnapshot({ entries: [], counts: EMPTY_LOG_COUNTS, rawCount: 0 });
    setLogResetKey((k) => k + 1);
    setExitInfo(null);
  }, []);

  const handleOpenSaveModal = useCallback(() => {
    setSaveModal(true);
  }, []);

  const handleEditorChange = useCallback(
    (val: string) => {
      const path = currentPathRef.current;
      if (!path) return;
      fileContentsRef.current[path] = val;
      if (!dirtyRef.current) {
        dirtyRef.current = true;
        setDirty(true);
      }
      if (path === liveStateRef.current.entry) {
        scheduleEntryFunctionInspect(val, 400);
      }
    },
    [scheduleEntryFunctionInspect]
  );

  useEffect(() => {
    const strip = tabsStripRef.current;
    if (!strip) return;
    const activeEl = strip.querySelector<HTMLElement>('[data-active-tab="true"]');
    activeEl?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
  }, [currentPath]);

  useEffect(() => {
    if (!filesDrawerOpen && !configDrawerOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (openModalStack.length > 0) return;
      const target = e.target as Node | null;
      if (!target) return;
      if (
        filesDrawerOpen &&
        !filesDrawerRef.current?.contains(target) &&
        !filesToggleRef.current?.contains(target)
      ) {
        setFilesDrawerOpen(false);
      }
      if (
        configDrawerOpen &&
        !configDrawerRef.current?.contains(target) &&
        !configToggleRef.current?.contains(target)
      ) {
        setConfigDrawerOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || openModalStack.length > 0) return;
      if (filesDrawerOpen) {
        e.preventDefault();
        setFilesDrawerOpen(false);
      } else if (configDrawerOpen) {
        e.preventDefault();
        setConfigDrawerOpen(false);
      }
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [filesDrawerOpen, configDrawerOpen]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || openModalStack.length > 0) return;
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        if (!liveStateRef.current.canRun || liveStateRef.current.running || liveStateRef.current.starting) return;
        e.preventDefault();
        void handleRun();
      } else if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        !e.shiftKey &&
        (e.code === 'KeyS' || e.key === 's' || e.key === 'S' || e.key === 'ы' || e.key === 'Ы')
      ) {
        e.preventDefault();
        setSaveModal(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleRun]);

  const importLocalFiles = useCallback((fileList: FileList | File[]) => {
    const arr = Array.from(fileList);
    if (arr.length === 0) return;

    const valid: Array<{ file: File; cleanName: string }> = [];
    const oversizedNames: string[] = [];

    for (const f of arr) {
      const cleanName = f.name.replace(/^\/+/, '');
      if (!cleanName) continue;
      if (f.size > MAX_SANDBOX_IMPORT_BYTES) {
        oversizedNames.push(cleanName);
        continue;
      }
      valid.push({ file: f, cleanName });
    }

    if (oversizedNames.length > 0) {
      toast.warning(
        `Пропущены файлы крупнее 2 МБ (${oversizedNames.join(', ')}): для больших датасетов загрузите ZIP-архив версии скрипта.`
      );
    }
    if (valid.length === 0) return;

    const readSingle = ({ file: f, cleanName }: { file: File; cleanName: string }): Promise<[string, SbFile]> =>
      new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error(`Не удалось прочитать файл «${cleanName}»`));
        if (TEXT_EXT.test(cleanName)) {
          reader.onload = () => {
            const txt = String(reader.result ?? '');
            resolve([cleanName, { text: txt, b64: null, size: f.size }]);
          };
          reader.readAsText(f);
        } else {
          reader.onload = () => {
            const dataUrl = String(reader.result ?? '');
            const comma = dataUrl.indexOf(',');
            const b64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
            resolve([cleanName, { text: null, b64, size: f.size }]);
          };
          reader.readAsDataURL(f);
        }
      });

    void Promise.all(valid.map(readSingle))
      .then((loadedEntries) => {
        if (loadedEntries.length === 0) return;
        const next: Record<string, SbFile> = { ...liveStateRef.current.files };
        for (const [cleanName, sbFile] of loadedEntries) {
          next[cleanName] = sbFile;
          if (sbFile.text !== null) {
            fileContentsRef.current[cleanName] = sbFile.text;
          } else {
            delete fileContentsRef.current[cleanName];
          }
        }
        liveStateRef.current.files = next;
        setFiles(next);
        setEditorSyncVersion((v) => v + 1);
        setCurrentPath(loadedEntries[loadedEntries.length - 1][0]);
        dirtyRef.current = true;
        setDirty(true);
      })
      .catch((err: any) => {
        toast.error(err?.message || 'Ошибка чтения локального файла');
      });
  }, []);

  const deleteFile = (p: string) => {
    const copy = { ...liveStateRef.current.files };
    delete copy[p];
    delete fileContentsRef.current[p];
    liveStateRef.current.files = copy;
    const rem = Object.keys(copy).sort();
    setFiles(copy);
    if (currentPath === p) {
      setCurrentPath(rem[0] || '');
    }
    if (entry === p) {
      const nextEnt = rem.find((k) => JS_EXT.test(k)) || rem[0] || '';
      liveStateRef.current.entry = nextEnt;
      setEntry(nextEnt);
    }
    dirtyRef.current = true;
    setDirty(true);
  };

  const requestDeleteFile = async (p: string) => {
    if (Object.keys(liveStateRef.current.files).length <= 1) return;
    const target = liveStateRef.current.files[p];
    const liveTxt = fileContentsRef.current[p] ?? target?.text;
    const hasContent = Boolean(target?.b64) || Boolean(liveTxt && liveTxt.trim().length > 0);
    if (hasContent) {
      const ok = await confirm({
        title: 'Удалить файл из сценария?',
        message: `Файл «${p}» будет удалён из текущей рабочей области отладчика.`,
        confirmText: 'Удалить файл',
        variant: 'danger',
      });
      if (!ok) return;
    }
    deleteFile(p);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    const st = liveStateRef.current;
    try {
      const res = await apiFetch('/api/v1/sandbox/save', {
        method: 'POST',
        body: {
          scriptId: existingScript?.id ?? null,
          name: existingScript ? existingScript.name : saveName.trim(),
          description: saveDesc,
          entrypoint: st.entry,
          files: buildPayloadFiles(st.files),
          comment: saveComment,
          env: parseEnvFromText(st.envText),
        },
      });
      const verNum = res.version ?? res.versionNumber ?? 1;
      const savedName = res.name || res.scriptName || existingScript?.name || saveName.trim();
      setSaveModal(false);
      setSaveComment('');
      dirtyRef.current = false;
      setDirty(false);
      setExistingScript({ id: res.scriptId, name: savedName, version: verNum });
      setSelectedScriptId(String(res.scriptId));
      qc.invalidateQueries({ queryKey: ['sandbox-init'] });
      qc.invalidateQueries({ queryKey: ['scripts'] });
      qc.invalidateQueries({ queryKey: ['script', String(res.scriptId)] });
      qc.invalidateQueries({ queryKey: ['script-load', String(res.scriptId)] });
      qc.invalidateQueries({ queryKey: ['script-run-init', String(res.scriptId)] });
      toast.success(`Сохранено: «${savedName}» v${verNum}`, {
        action: {
          label: 'Открыть скрипт',
          onClick: () => navigate(`/scripts/${res.scriptId}`),
        },
      });
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };

  if (isLoading) return <Spinner label="Загрузка отладчика…" />;

  const fileKeys = Object.keys(files).sort();
  const filteredDrawerFiles = fileFilter.trim()
    ? fileKeys.filter((p) => p.toLowerCase().includes(fileFilter.trim().toLowerCase()))
    : fileKeys;
  const curFile = files[currentPath];
  const isBinary = Boolean(curFile && curFile.text === null && curFile.b64 !== null);
  const activeEditorValue = isBinary ? '' : (fileContentsRef.current[currentPath] ?? curFile?.text ?? '');
  const k6Flags: any[] = initData?.k6Flags || [];
  const envCount = Object.keys(parseEnvFromText(envText)).length;
  const activeFlagsCount = selectedFlags.length + (httpDebug ? 1 : 0);
  const configBadgeCount = envCount + activeFlagsCount;
  const isHorizontal = splitLayout === 'horizontal';

  return (
    <div className="space-y-2.5">
      {/* Компактная однострочная IDE-шапка */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200/95 bg-white px-3 py-2 dark:border-[#232e44] dark:bg-[#111723]">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <h1 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Отладка</h1>
          {initData?.k6Version ? (
            <Badge variant="neutral" className="font-mono">
              k6 {initData.k6Version}
            </Badge>
          ) : (
            <Badge variant="danger" dot>
              k6 не найден
            </Badge>
          )}

          <Select
            value={selectedScriptId}
            onChange={async (e) => {
              const v = e.target.value;
              if (v === selectedScriptId) return;
              const ok = await confirmDiscardIfDirty(dirty, confirm, {
                title: 'Несохранённые правки в отладчике',
                message:
                  'Текущие изменения файлов и переменных окружения в песочнице не сохранены. Переключить сценарий и потерять правки?',
                confirmText: 'Переключить без сохранения',
              });
              if (!ok) return;
              setSelectedScriptId(v);
              void loadScriptById(v);
            }}
            className="w-52 sm:w-60 h-8 text-xs"
          >
            <option value="">— новый скрипт (шаблон) —</option>
            {(initData?.scripts || []).map((s: any) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>

          {existingScript?.version != null && <Badge variant="info">v{existingScript.version}</Badge>}
          {dirty && (
            <Badge variant="warning" dot>
              Не сохранено
            </Badge>
          )}

          <Button variant="outline" size="xs" onClick={() => setExamplesModal(true)}>
            <BookOpen className="h-3.5 w-3.5" />
            Примеры
          </Button>

          {existingScript ? (
            <Link to={`/scripts/${existingScript.id}`}>
              <Button variant="ghost" size="xs">
                <ArrowLeft className="h-3 w-3" />
                К скрипту
              </Button>
            </Link>
          ) : (
            <Link to="/scripts">
              <Button variant="ghost" size="xs">
                Скрипты
              </Button>
            </Link>
          )}
        </div>

        {/* Компактные параметры запуска и основные действия */}
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="inline-flex items-center rounded-lg border border-slate-200 bg-slate-50/70 px-1.5 h-8 text-xs dark:border-[#2d3a54] dark:bg-[#0b0f18]">
            <span className="text-[11px] text-slate-400 mr-1 font-mono">fn:</span>
            <select
              value={execFn}
              onChange={(e) => {
                const val = e.target.value;
                liveStateRef.current.execFn = val;
                setExecFn(val);
              }}
              title="Экспортируемая функция для запуска (exec)"
              className="bg-transparent font-mono text-xs text-slate-800 dark:text-slate-100 focus:outline-none cursor-pointer max-w-32"
            >
              <option value="default" className="bg-white dark:bg-[#131a28]">
                default
              </option>
              {fns.map((fn) => (
                <option key={fn} value={fn} className="bg-white dark:bg-[#131a28]">
                  {fn}()
                </option>
              ))}
            </select>
          </div>

          <div className="inline-flex items-center divide-x divide-slate-200 rounded-lg border border-slate-200 bg-slate-50/70 h-8 text-xs dark:divide-[#243047] dark:border-[#2d3a54] dark:bg-[#0b0f18] tabular-nums">
            <label className="inline-flex items-center gap-1 px-2" title="Виртуальных пользователей (1–50)">
              <span className="text-[10px] uppercase text-slate-400">VU</span>
              <input
                type="number"
                min={1}
                max={50}
                value={vusStr}
                onChange={(e) => {
                  liveStateRef.current.vusStr = e.target.value;
                  setVusStr(e.target.value);
                }}
                onBlur={() => setVusStr(String(clampInt(vusStr, 1, 50, 1)))}
                className="w-8 bg-transparent text-center font-mono text-xs font-semibold text-slate-900 dark:text-slate-100 focus:outline-none"
              />
            </label>
            <label className="inline-flex items-center gap-1 px-2" title="Итераций (1–1000)">
              <span className="text-[10px] uppercase text-slate-400">Итер</span>
              <input
                type="number"
                min={1}
                max={1000}
                value={iterStr}
                onChange={(e) => {
                  liveStateRef.current.iterStr = e.target.value;
                  setIterStr(e.target.value);
                }}
                onBlur={() => setIterStr(String(clampInt(iterStr, 1, 1000, 1)))}
                className="w-10 bg-transparent text-center font-mono text-xs font-semibold text-slate-900 dark:text-slate-100 focus:outline-none"
              />
            </label>
            <label className="inline-flex items-center gap-1 px-2" title="Лимит времени прогона, сек (10–3600)">
              <span className="text-[10px] uppercase text-slate-400">Таймаут</span>
              <input
                type="number"
                min={10}
                max={3600}
                value={maxDurStr}
                onChange={(e) => {
                  liveStateRef.current.maxDurStr = e.target.value;
                  setMaxDurStr(e.target.value);
                }}
                onBlur={() => setMaxDurStr(String(clampInt(maxDurStr, 10, 3600, 300)))}
                className="w-11 bg-transparent text-center font-mono text-xs font-semibold text-slate-900 dark:text-slate-100 focus:outline-none"
              />
              <span className="text-[10px] text-slate-400">с</span>
            </label>
          </div>

          <Button
            ref={configToggleRef}
            variant={configDrawerOpen ? 'secondary' : 'outline'}
            size="sm"
            onClick={() => setConfigDrawerOpen((v) => !v)}
            title="Переменные окружения (ENV), HTTP-отладка и флаги k6"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            ENV / Флаги
            {configBadgeCount > 0 && (
              <span className="rounded bg-indigo-500/15 px-1.5 text-[10px] font-semibold text-indigo-700 dark:bg-indigo-500/30 dark:text-indigo-200 tabular-nums">
                {configBadgeCount}
              </span>
            )}
          </Button>

          {running ? (
            <Button variant="danger" size="sm" onClick={handleStop}>
              <Square className="h-3.5 w-3.5 fill-current" />
              Остановить
            </Button>
          ) : (
            <Button
              variant="success"
              size="sm"
              loading={starting}
              disabled={!canRun}
              onClick={handleRun}
              title="Запустить отладку сценария (Ctrl+Enter)"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              <span>Запустить отладку ({vusStr || '1'} VU)</span>
              <span className="hidden 2xl:inline font-mono text-[10px] opacity-85">(Ctrl+Enter)</span>
            </Button>
          )}

          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              if (!existingScript && !saveName) setSaveName('');
              setSaveModal(true);
            }}
            title="Сохранить сценарий (Ctrl+S)"
          >
            <Save className="h-3.5 w-3.5" />
            {existingScript ? 'Сохранить версию' : 'Сохранить в скрипт'}
          </Button>
        </div>
      </div>

      {!initData?.k6Version && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs text-rose-900 dark:border-rose-500/35 dark:bg-rose-500/10 dark:text-rose-200 flex items-center gap-2">
          <AlertTriangle className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400 shrink-0" />
          <span>
            Бинарный файл k6 не найден на сервере админки: загрузите его в разделе «Дистрибутивы» или задайте{' '}
            <code className="font-mono">K6LAB_K6_PATH</code>.
          </span>
        </div>
      )}

      {/* Выдвижная компактная панель ENV и флагов k6 */}
      {configDrawerOpen && (
        <div ref={configDrawerRef}>
          <Card className="p-3 text-xs">
            <div className="flex items-center justify-between gap-2 mb-2 pb-1.5 border-b border-slate-100 dark:border-[#1e283c]">
              <span className="font-semibold text-slate-800 dark:text-slate-100">
                Параметры запуска: переменные окружения и флаги k6
              </span>
              <button
                type="button"
                onClick={() => setConfigDrawerOpen(false)}
                title="Скрыть панель (Esc)"
                className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-[#1c263a] dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-3">
              <div className="lg:col-span-6 space-y-1">
                <div className="flex items-center justify-between">
                  <label className="font-semibold text-slate-700 dark:text-slate-200">
                    Переменные окружения (KEY=VALUE)
                  </label>
                  <span className="text-[11px] text-slate-400">
                    Поддерживаются секреты <code className="font-mono">{'${secret:NAME}'}</code>
                  </span>
                </div>
                <Textarea
                  rows={3}
                  value={envText}
                  onChange={(e) => {
                    liveStateRef.current.envText = e.target.value;
                    setEnvText(e.target.value);
                    dirtyRef.current = true;
                    setDirty(true);
                  }}
                  placeholder={'BASE_URL=http://stand.example\nAPI_USER=test'}
                  className="font-mono text-xs"
                />
              </div>

              <div className="lg:col-span-6 space-y-2">
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                    Инспекция HTTP-трафика
                  </label>
                  <Select
                    value={httpDebug}
                    onChange={(e) => handleChangeHttpDebug(e.target.value)}
                    className="h-8 text-xs"
                  >
                    <option value="">Выключена</option>
                    <option value="HTTP_DEBUG">Заголовки запросов и ответов (--http-debug)</option>
                    <option value="HTTP_DEBUG_FULL">Заголовки и тела (--http-debug=full)</option>
                  </Select>
                </div>

                {k6Flags.length > 0 && (
                  <div className="flex flex-wrap gap-x-4 gap-y-1.5 pt-0.5">
                    {k6Flags.map((fl: any) => {
                      const checked = selectedFlags.includes(fl.name);
                      return (
                        <label
                          key={fl.name}
                          title={fl.description}
                          className="inline-flex items-center gap-1.5 cursor-pointer"
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) => {
                              const next = e.target.checked
                                ? [...liveStateRef.current.selectedFlags, fl.name]
                                : liveStateRef.current.selectedFlags.filter((x) => x !== fl.name);
                              liveStateRef.current.selectedFlags = next;
                              setSelectedFlags(next);
                            }}
                            className="rounded border-slate-300"
                          />
                          <span className="font-medium text-slate-800 dark:text-slate-200">{fl.title}</span>
                          <code className="text-[10px] text-slate-400 font-mono">{fl.arg}</code>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </Card>
        </div>
      )}

      {/* Сплит-пространство: Monaco Editor + Консоль / HTTP-инспектор */}
      <div
        className={cn(
          'grid grid-cols-1 gap-2.5 items-start',
          isHorizontal ? 'xl:grid-cols-12' : 'grid-cols-1'
        )}
      >
        {/* Левая / верхняя панель: вкладки файлов + дерево + Monaco */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={(e) => {
            if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
            setDragOver(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            if (e.dataTransfer.files?.length) {
              importLocalFiles(e.dataTransfer.files);
            }
          }}
          className={cn(
            isHorizontal ? 'xl:col-span-7' : 'col-span-1',
            'rounded-xl border border-slate-200/95 bg-white dark:border-[#232e44] dark:bg-[#111723] overflow-hidden transition-colors',
            dragOver && 'border-indigo-500 ring-2 ring-indigo-500/20'
          )}
        >
          {/* Файловая панель вкладок редактора */}
          <div className="flex items-center gap-1.5 border-b border-slate-200 bg-slate-50/80 px-2 py-1 dark:border-[#1e283c] dark:bg-[#0e1420]">
            <button
              ref={filesToggleRef}
              type="button"
              aria-expanded={filesDrawerOpen}
              onClick={() => setFilesDrawerOpen((v) => !v)}
              title="Показать / скрыть дерево файлов и быстрый поиск"
              className={cn(
                'inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium shrink-0 cursor-pointer transition-colors',
                filesDrawerOpen
                  ? 'bg-indigo-600 text-white dark:bg-indigo-500'
                  : 'bg-white text-slate-700 ring-1 ring-inset ring-slate-200/90 hover:bg-slate-100 dark:bg-[#151d2c] dark:text-slate-200 dark:ring-[#25324a] dark:hover:bg-[#1c263a]'
              )}
            >
              <FolderTree className="h-3.5 w-3.5" />
              {fileKeys.length >= 6 && <span className="hidden sm:inline">Файлы</span>}
              <span
                className={cn(
                  'rounded px-1.5 text-[10px] font-semibold tabular-nums',
                  filesDrawerOpen
                    ? 'bg-white/20 text-white'
                    : 'bg-slate-100 text-slate-600 dark:bg-[#1e283d] dark:text-slate-300'
                )}
              >
                {fileKeys.length}
              </span>
              <ChevronDown className={cn('h-3 w-3 opacity-75 transition-transform', filesDrawerOpen && 'rotate-180')} />
            </button>

            <div
              ref={tabsStripRef}
              onWheel={(e) => {
                const strip = tabsStripRef.current;
                if (strip && Math.abs(e.deltaY) > Math.abs(e.deltaX) && strip.scrollWidth > strip.clientWidth) {
                  strip.scrollLeft += e.deltaY;
                }
              }}
              className="flex flex-1 items-center gap-1 overflow-x-auto scroll-smooth min-w-0 py-0.5"
            >
              {fileKeys.map((p) => {
                const active = p === currentPath;
                const isEnt = p === entry;
                const canBeEntry = JS_EXT.test(p);
                return (
                  <div
                    key={p}
                    data-active-tab={active ? 'true' : undefined}
                    onClick={() => setCurrentPath(p)}
                    title={p}
                    className={cn(
                      'group inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-mono shrink-0 cursor-pointer border transition-colors',
                      active
                        ? 'border-slate-200 bg-white text-slate-900 font-semibold shadow-2xs dark:border-[#2a3650] dark:bg-[#182134] dark:text-white'
                        : 'border-transparent text-slate-600 hover:bg-slate-200/50 dark:text-slate-400 dark:hover:bg-[#161e2e]'
                    )}
                  >
                    {canBeEntry && (
                      <button
                        type="button"
                        onClick={(ev) => {
                          ev.stopPropagation();
                          liveStateRef.current.entry = p;
                          setEntry(p);
                          dirtyRef.current = true;
                          setDirty(true);
                        }}
                        title={isEnt ? 'Основной файл запуска (entrypoint)' : 'Сделать основным файлом запуска'}
                        className="cursor-pointer"
                      >
                        <Star
                          className={cn(
                            'h-3 w-3',
                            isEnt
                              ? 'text-amber-500 fill-amber-500'
                              : 'text-slate-300 opacity-60 hover:opacity-100 hover:text-amber-400 dark:text-slate-600'
                          )}
                        />
                      </button>
                    )}
                    <span className="max-w-48 truncate">{p}</span>
                    {fileKeys.length > 1 && (
                      <button
                        type="button"
                        onClick={(ev) => {
                          ev.stopPropagation();
                          void requestDeleteFile(p);
                        }}
                        title={`Удалить файл ${p}`}
                        className="text-slate-400 hover:text-rose-500 cursor-pointer opacity-70 group-hover:opacity-100"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="flex items-center gap-1 shrink-0 pl-1.5 border-l border-slate-200 dark:border-[#1e283c]">
              <button
                type="button"
                onClick={() => setNewFileModal(true)}
                title="Создать новый файл"
                className="inline-flex items-center justify-center rounded-md p-1 text-slate-500 hover:bg-slate-200/70 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-[#1c263a] dark:hover:text-slate-100 cursor-pointer"
              >
                <FilePlus className="h-3.5 w-3.5" />
              </button>
              <label
                title="Импортировать локальные файлы (JS, JSON, CSV, сертификаты — до 2 МБ)"
                className="inline-flex items-center justify-center rounded-md p-1 text-slate-500 hover:bg-slate-200/70 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-[#1c263a] dark:hover:text-slate-100 cursor-pointer"
              >
                <Upload className="h-3.5 w-3.5" />
                <input
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files?.length) {
                      importLocalFiles(e.target.files);
                    }
                    e.target.value = '';
                  }}
                />
              </label>
              <span className="hidden md:inline font-mono text-[11px] text-slate-400 pl-1 pr-0.5">
                Ctrl+Enter · Ctrl+S
              </span>
            </div>
          </div>

          {/* Раскрываемый менеджер файлов проекта */}
          {filesDrawerOpen && (
            <div
              ref={filesDrawerRef}
              className="border-b border-slate-200 bg-slate-50/60 px-3 py-2.5 text-xs dark:border-[#1e283c] dark:bg-[#0d121d]"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    Файлов: <strong className="text-slate-800 dark:text-slate-200 tabular-nums">{fileKeys.length}</strong>{' '}
                    · ★ запуск: <code className="font-mono text-slate-700 dark:text-slate-200">{entry}</code>
                  </span>
                  {fileKeys.length >= 6 && (
                    <div className="relative w-52 sm:w-64">
                      <Search className="h-3 w-3 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <Input
                        autoFocus
                        value={fileFilter}
                        onChange={(e) => setFileFilter(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape' && fileFilter) {
                            e.preventDefault();
                            e.stopPropagation();
                            setFileFilter('');
                          }
                        }}
                        placeholder={`Фильтр файлов (${fileKeys.length})…`}
                        className="pl-7 pr-6 h-7 text-xs font-mono"
                      />
                      {fileFilter && (
                        <button
                          type="button"
                          onClick={() => setFileFilter('')}
                          title="Очистить фильтр (Esc)"
                          className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <Button variant="outline" size="xs" onClick={() => setNewFileModal(true)}>
                    <FilePlus className="h-3 w-3" />
                    Новый файл
                  </Button>
                  <button
                    type="button"
                    onClick={() => setFilesDrawerOpen(false)}
                    title="Скрыть список файлов (Esc)"
                    className="rounded-md p-1 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 dark:hover:bg-[#1c263a] dark:hover:text-slate-200 cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {filteredDrawerFiles.length === 0 ? (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-500 dark:border-[#243047] dark:bg-[#131a28] dark:text-slate-400">
                  <span>По запросу «{fileFilter}» файлы не найдены.</span>
                  <Button variant="outline" size="xs" onClick={() => setFileFilter('')}>
                    Сбросить фильтр
                  </Button>
                </div>
              ) : (
                <div className="flex flex-wrap gap-1.5 max-h-56 overflow-y-auto pr-0.5">
                  {filteredDrawerFiles.map((p) => {
                    const canBeEntry = JS_EXT.test(p);
                    const fObj = files[p];
                    const fIsBin = Boolean(fObj && fObj.text === null && fObj.b64 !== null);
                    return (
                      <div
                        key={p}
                        onClick={() => setCurrentPath(p)}
                        className={cn(
                          'inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-mono text-xs cursor-pointer transition-colors',
                          p === currentPath
                            ? 'border-indigo-300 bg-indigo-50 text-indigo-800 font-semibold dark:border-indigo-500/40 dark:bg-indigo-500/15 dark:text-indigo-200'
                            : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-[#243047] dark:bg-[#131a28] dark:text-slate-300 dark:hover:bg-[#182134]'
                        )}
                      >
                        {canBeEntry && (
                          <button
                            type="button"
                            onClick={(ev) => {
                              ev.stopPropagation();
                              liveStateRef.current.entry = p;
                              setEntry(p);
                              dirtyRef.current = true;
                              setDirty(true);
                            }}
                            title={p === entry ? 'Основной файл запуска' : 'Сделать основным файлом запуска'}
                            className="cursor-pointer"
                          >
                            <Star
                              className={cn(
                                'h-3 w-3',
                                p === entry ? 'text-amber-500 fill-amber-500' : 'text-slate-300 dark:text-slate-600'
                              )}
                            />
                          </button>
                        )}
                        <span>{p}</span>
                        {fIsBin && (
                          <span className="rounded bg-slate-100 px-1 text-[10px] font-sans text-slate-500 dark:bg-[#1e283d] dark:text-slate-400">
                            bin
                          </span>
                        )}
                        {fileKeys.length > 1 && (
                          <button
                            type="button"
                            onClick={(ev) => {
                              ev.stopPropagation();
                              void requestDeleteFile(p);
                            }}
                            title={`Удалить ${p}`}
                            className="text-slate-400 hover:text-rose-500 cursor-pointer"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {isBinary ? (
            <div className="p-12 text-center text-xs text-slate-500 dark:text-slate-400">
              Бинарный файл <code className="font-mono font-semibold">{currentPath}</code>
              {curFile?.size ? ` (${Math.ceil(curFile.size / 1024)} КБ)` : ''} — будет передан в рабочий каталог k6 при запуске.
            </div>
          ) : (
            <MonacoEditor
              value={activeEditorValue}
              syncVersion={editorSyncVersion}
              onChange={handleEditorChange}
              language={/\.json$/i.test(currentPath) ? 'json' : JS_EXT.test(currentPath) ? 'javascript' : 'plaintext'}
              height={isHorizontal ? 'calc(100vh - 200px)' : '46vh'}
              onSaveShortcut={handleOpenSaveModal}
              onRunShortcut={handleRun}
            />
          )}
        </div>

        {/* Правая / нижняя панель: структурированный вывод k6 и HTTP-инспектор */}
        <div className={isHorizontal ? 'xl:col-span-5' : 'col-span-1'}>
          <SandboxLogConsole
            entries={logSnapshot.entries}
            counts={logSnapshot.counts}
            rawLineCount={logSnapshot.rawCount}
            runResetKey={logResetKey}
            running={running}
            starting={starting}
            execFn={execFn}
            exitInfo={exitInfo}
            canRun={canRun}
            scriptName={existingScript?.name || 'sandbox'}
            httpDebug={httpDebug}
            splitLayout={splitLayout}
            onToggleSplitLayout={toggleSplitLayout}
            onChangeHttpDebug={handleChangeHttpDebug}
            onRun={handleRun}
            onStop={handleStop}
            onClearLog={handleClearLog}
          />
        </div>
      </div>

      {/* Модалка нового файла */}
      <Modal open={newFileModal} onClose={() => setNewFileModal(false)} title="Новый файл">
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            const p = newFileName.trim().replace(/^\/+/, '');
            if (!p) return;
            if (files[p]) {
              toast.error(`Файл «${p}» уже существует`);
              return;
            }
            fileContentsRef.current[p] = '';
            const next = { ...liveStateRef.current.files, [p]: { text: '', b64: null } };
            liveStateRef.current.files = next;
            setFiles(next);
            setEditorSyncVersion((v) => v + 1);
            setCurrentPath(p);
            dirtyRef.current = true;
            setDirty(true);
            setNewFileName('');
            setNewFileModal(false);
          }}
        >
          <Input
            autoFocus
            required
            value={newFileName}
            onChange={(e) => setNewFileName(e.target.value)}
            placeholder="helpers/auth.js"
            className="font-mono text-xs"
          />
          <div className="flex justify-end gap-2">
            <Button variant="outline" size="sm" onClick={() => setNewFileModal(false)}>
              Отмена
            </Button>
            <Button type="submit" size="sm">
              Создать
            </Button>
          </div>
        </form>
      </Modal>

      {/* Модалка сохранения скрипта/версии */}
      <Modal
        open={saveModal}
        onClose={() => setSaveModal(false)}
        title={existingScript ? `Сохранить новую версию «${existingScript.name}»` : 'Сохранить как новый скрипт'}
      >
        <form className="space-y-3" onSubmit={handleSave}>
          {!existingScript && (
            <>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Название скрипта *
                </label>
                <Input
                  autoFocus
                  required
                  value={saveName}
                  onChange={(e) => setSaveName(e.target.value)}
                  placeholder="my-k6-test"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Описание</label>
                <Input value={saveDesc} onChange={(e) => setSaveDesc(e.target.value)} />
              </div>
            </>
          )}
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
              Комментарий к версии
            </label>
            <Input
              autoFocus={!!existingScript}
              value={saveComment}
              onChange={(e) => setSaveComment(e.target.value)}
              placeholder="Правка в режиме отладки"
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="outline" size="sm" onClick={() => setSaveModal(false)}>
              Отмена
            </Button>
            <Button type="submit" size="sm" loading={saving}>
              Сохранить
            </Button>
          </div>
        </form>
      </Modal>

      {/* Галерея готовых примеров */}
      <Modal
        open={examplesModal}
        onClose={() => setExamplesModal(false)}
        title="Готовые примеры сценариев k6 / xk6"
        maxWidth="max-w-3xl"
      >
        <div className="space-y-3">
          <p className="text-xs text-slate-600 dark:text-slate-400">
            Все генераторы раскатываются с полной сборкой <code className="font-mono">xk6</code> (HTTP, gRPC, WebSocket, Kafka, PostgreSQL, MySQL, MQTT, SSE). Выберите шаблон для загрузки в редактор:
          </p>
          <div className="grid grid-cols-1 gap-2.5 max-h-[65vh] overflow-y-auto pr-1">
            {SCRIPT_EXAMPLES.map((ex) => {
              const fileNames = Object.keys(ex.files);
              const envKeys = Object.keys(ex.env);
              return (
                <div
                  key={ex.id}
                  className="rounded-xl border border-slate-200 bg-slate-50/60 p-3.5 hover:border-indigo-300 hover:bg-indigo-50/30 dark:border-[#232e44] dark:bg-[#0e1420] dark:hover:border-indigo-500/40 transition-colors"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="space-y-1 flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <Badge variant={ex.badgeVariant}>{ex.protocol}</Badge>
                        <span className="font-semibold text-sm text-slate-900 dark:text-slate-100">{ex.title}</span>
                      </div>
                      <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">{ex.summary}</p>
                      <div className="flex flex-wrap items-center gap-2 pt-1 text-[11px] text-slate-500 font-mono">
                        <span>Файлы: {fileNames.join(', ')}</span>
                        {envKeys.length > 0 && <span>· ENV: {envKeys.join(', ')}</span>}
                      </div>
                    </div>
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={async () => {
                        const ok = await confirmDiscardIfDirty(dirty, confirm, {
                          title: 'Несохранённые правки в отладчике',
                          message:
                            'Текущие изменения файлов и переменных окружения в песочнице не сохранены. Загрузить пример и потерять правки?',
                          confirmText: 'Загрузить пример',
                        });
                        if (!ok) return;
                        applyExampleTemplate(ex);
                      }}
                    >
                      Открыть пример
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </Modal>
    </div>
  );
}
