import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, getCsrf } from '@/lib/api';
import { Badge, Button, Card, Input, Modal, openModalStack, Select, Spinner, Textarea } from '@/components/ui/primitives';
import { useConfirm } from '@/components/ui/ConfirmContext';
import { confirmDiscardIfDirty, useUnsavedChangesGuard } from '@/hooks/useUnsavedChangesGuard';
import { MonacoEditor } from '@/components/ui/MonacoEditor';
import { SCRIPT_EXAMPLES, type ScriptExampleTemplate } from '@/data/scriptExamples';
import {
  appendSandboxLogLines,
  createSandboxLogParserState,
  formatEntriesForClipboard,
  getSandboxEntrySearchText,
  type ParsedSandboxEntry,
  type SandboxLogCounts,
} from '@/lib/k6LogFormatter';
import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  Bug,
  ChevronDown,
  ChevronRight,
  Clipboard,
  Download,
  Eraser,
  FilePlus,
  GripHorizontal,
  List,
  Maximize2,
  Minimize2,
  Play,
  Save,
  Search,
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

interface SbFile {
  text: string | null;
  b64: string | null;
  size?: number;
}

function clampInt(raw: string, min: number, max: number, fallback: number): number {
  const n = parseInt(String(raw).trim(), 10);
  if (Number.isNaN(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

const LOG_WINDOW_STEP = 400;
const EMPTY_LOG_COUNTS: SandboxLogCounts = createSandboxLogParserState().counts;
const LOG_CARD_CV_STYLE: React.CSSProperties = {
  contentVisibility: 'auto',
  containIntrinsicSize: '0 36px',
};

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
  onRun,
  onStop,
  onClearLog,
}: SandboxLogConsoleProps) {
  const [logFilter, setLogFilter] = useState<'ALL' | 'CONSOLE' | 'HTTP' | 'SUMMARY' | 'WARN' | 'ERROR'>('ALL');
  const [logSearch, setLogSearch] = useState('');
  const [logRawMode, setLogRawMode] = useState(false);
  const [logWrap, setLogWrap] = useState(true);
  const [logExpanded, setLogExpanded] = useState(false);
  const [logHeight, setLogHeight] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('k6lab.sandbox.logHeight'));
      if (Number.isFinite(saved) && saved >= 260 && saved <= 960) return saved;
    } catch {
      // ignore storage errors
    }
    return 460;
  });
  const [openHttpHeaders, setOpenHttpHeaders] = useState<Record<number, boolean>>({});
  const [visibleLimit, setVisibleLimit] = useState(LOG_WINDOW_STEP);

  const logBoxRef = useRef<HTMLDivElement | null>(null);
  const logHeightRef = useRef(logHeight);
  logHeightRef.current = logHeight;
  const autoScrollRef = useRef(true);
  const pendingPrependScrollRef = useRef<number | null>(null);

  useEffect(() => {
    setOpenHttpHeaders({});
    setVisibleLimit(LOG_WINDOW_STEP);
    autoScrollRef.current = true;
    pendingPrependScrollRef.current = null;
  }, [runResetKey]);

  useEffect(() => {
    setVisibleLimit(LOG_WINDOW_STEP);
  }, [logFilter, logSearch]);

  useEffect(() => {
    if (!logExpanded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (e.defaultPrevented || openModalStack.length > 0) return;
      e.preventDefault();
      setLogExpanded(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [logExpanded]);

  const handleLogScroll = useCallback(() => {
    const el = logBoxRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    autoScrollRef.current = distFromBottom <= 40;
  }, []);

  useLayoutEffect(() => {
    if (pendingPrependScrollRef.current !== null && logBoxRef.current) {
      const prevHeight = pendingPrependScrollRef.current;
      pendingPrependScrollRef.current = null;
      const delta = logBoxRef.current.scrollHeight - prevHeight;
      if (delta > 0) {
        logBoxRef.current.scrollTop += delta;
      }
    }
  }, [visibleLimit]);

  useEffect(() => {
    if (!autoScrollRef.current) return;
    const el = logBoxRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [entries, rawLineCount]);

  const startResizeLogHeight = useCallback((e: React.MouseEvent<HTMLDivElement>, direction: 1 | -1) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = logHeightRef.current;
    const onMove = (ev: MouseEvent) => {
      const delta = (ev.clientY - startY) * direction;
      const next = Math.max(260, Math.min(960, Math.round(startH + delta)));
      setLogHeight(next);
      try {
        localStorage.setItem('k6lab.sandbox.logHeight', String(next));
      } catch {
        // ignore
      }
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }, []);

  const filteredEntries = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    if (logFilter === 'ALL' && !q) {
      return entries;
    }
    return entries.filter((e) => {
      if (logFilter === 'CONSOLE' && e.kind !== 'console') return false;
      if (logFilter === 'HTTP' && e.kind !== 'http') return false;
      if (logFilter === 'SUMMARY' && e.kind !== 'summary') return false;
      if (logFilter === 'ERROR' && e.level !== 'ERROR') return false;
      if (logFilter === 'WARN' && e.level !== 'WARN' && e.level !== 'ERROR') return false;
      if (q && !getSandboxEntrySearchText(e).includes(q)) return false;
      return true;
    });
  }, [entries, logFilter, logSearch]);

  const { visibleEntries, hiddenCount } = useMemo(() => {
    if (filteredEntries.length <= visibleLimit) {
      return { visibleEntries: filteredEntries, hiddenCount: 0 };
    }
    let startIdx = filteredEntries.length - visibleLimit;
    while (
      startIdx > 0 &&
      filteredEntries[startIdx]?.kind === 'summary' &&
      filteredEntries[startIdx - 1]?.kind === 'summary'
    ) {
      startIdx--;
    }
    return {
      visibleEntries: filteredEntries.slice(startIdx),
      hiddenCount: startIdx,
    };
  }, [filteredEntries, visibleLimit]);

  const renderGroups = useMemo(() => {
    if (logRawMode) return [];
    const groups: (
      | { type: 'entry'; entry: ParsedSandboxEntry }
      | { type: 'summary-block'; entries: ParsedSandboxEntry[] }
    )[] = [];
    for (const entry of visibleEntries) {
      if (entry.kind === 'summary') {
        const prev = groups[groups.length - 1];
        if (prev && prev.type === 'summary-block') {
          prev.entries.push(entry);
        } else {
          groups.push({ type: 'summary-block', entries: [entry] });
        }
      } else {
        groups.push({ type: 'entry', entry });
      }
    }
    return groups;
  }, [visibleEntries, logRawMode]);

  const handleShowEarlier = useCallback(() => {
    if (logBoxRef.current) {
      pendingPrependScrollRef.current = logBoxRef.current.scrollHeight;
    }
    autoScrollRef.current = false;
    setVisibleLimit((prev) => prev + LOG_WINDOW_STEP);
  }, []);

  const handleShowAllEarlier = useCallback(() => {
    if (logBoxRef.current) {
      pendingPrependScrollRef.current = logBoxRef.current.scrollHeight;
    }
    autoScrollRef.current = false;
    setVisibleLimit(filteredEntries.length);
  }, [filteredEntries.length]);

  const copyCurrentLog = useCallback(() => {
    const text = logRawMode
      ? filteredEntries.map((e) => e.rawText).join('\n')
      : formatEntriesForClipboard(filteredEntries);
    navigator.clipboard.writeText(text);
    toast.success('Лог скопирован в буфер обмена');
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

  const nextStepCount = Math.min(LOG_WINDOW_STEP, hiddenCount);

  return (
    <>
      {logExpanded && (
        <div
          className="fixed inset-0 z-40 bg-slate-950/70 backdrop-blur-[1px]"
          onClick={() => setLogExpanded(false)}
        />
      )}

      <Card
        className={
          logExpanded
            ? 'fixed inset-3 z-50 flex flex-col overflow-hidden border-slate-700 bg-slate-950 text-slate-200 shadow-2xl'
            : 'flex flex-col overflow-hidden border-slate-800 bg-slate-950 text-slate-200'
        }
      >
        {!logExpanded && (
          <div
            onMouseDown={(e) => startResizeLogHeight(e, -1)}
            title="Потяните вверх/вниз для изменения высоты окна лога"
            className="group flex h-2 cursor-ns-resize items-center justify-center bg-slate-900/90 hover:bg-indigo-950/80 border-b border-slate-800/80 transition-colors"
          >
            <GripHorizontal className="h-3 w-3 text-slate-600 group-hover:text-indigo-400" />
          </div>
        )}

        <div
          onDoubleClick={() => setLogExpanded((v) => !v)}
          className="flex flex-wrap items-center gap-2 border-b border-slate-800 bg-slate-900/70 px-3 py-2 text-xs"
        >
          <span className="font-semibold text-slate-200 inline-flex items-center gap-1.5">
            <Terminal className="h-4 w-4 text-indigo-400" />
            Лог k6
          </span>

          <div className="inline-flex flex-wrap rounded-md border border-slate-700 overflow-hidden ml-1">
            {(
              [
                ['ALL', 'Все', 0],
                ['CONSOLE', 'Скрипт', counts.consoleCnt],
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
                  className={`inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium border-r last:border-r-0 border-slate-700 cursor-pointer transition-colors ${
                    active
                      ? key === 'ERROR'
                        ? 'bg-rose-600 text-white'
                        : 'bg-indigo-600 text-white'
                      : 'bg-slate-900 text-slate-400 hover:text-slate-200 hover:bg-slate-800/80'
                  }`}
                >
                  <span>{title}</span>
                  {cnt > 0 && key !== 'SUMMARY' && (
                    <span
                      className={`rounded-full px-1.5 text-[10px] leading-4 ${
                        active
                          ? 'bg-white/20 text-white'
                          : key === 'ERROR'
                            ? 'bg-rose-950 text-rose-300'
                            : key === 'WARN'
                              ? 'bg-amber-950 text-amber-300'
                              : 'bg-slate-800 text-slate-300'
                      }`}
                    >
                      {cnt}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="relative flex items-center">
            <Search className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-slate-500" />
            <input
              type="text"
              value={logSearch}
              onChange={(e) => setLogSearch(e.target.value)}
              placeholder="Поиск в логе…"
              className="h-7 w-40 sm:w-48 rounded-md border border-slate-700 bg-slate-900 pl-7 pr-6 text-[11px] text-slate-200 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
            />
            {logSearch && (
              <button
                type="button"
                onClick={() => setLogSearch('')}
                className="absolute right-1.5 text-slate-500 hover:text-slate-300 cursor-pointer"
                title="Сбросить поиск"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>

          {running ? (
            <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-sky-400 ml-1">
              <span className="h-2 w-2 rounded-full bg-sky-400 animate-pulse" />
              выполняется ({execFn})…
            </span>
          ) : (
            exitInfo && (
              <span
                className={`font-mono text-[11px] ml-1 px-2 py-0.5 rounded ${
                  exitInfo.ok
                    ? 'bg-emerald-950/70 text-emerald-300 border border-emerald-800/60'
                    : 'bg-amber-950/70 text-amber-300 border border-amber-800/60'
                }`}
              >
                {exitInfo.text}
              </span>
            )
          )}

          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            {logExpanded &&
              (running ? (
                <button
                  type="button"
                  onClick={onStop}
                  className="inline-flex items-center gap-1 rounded-md bg-rose-600 hover:bg-rose-500 px-2.5 py-1 text-[11px] font-semibold text-white cursor-pointer"
                >
                  <Square className="h-3 w-3 fill-current" />
                  Стоп
                </button>
              ) : (
                <button
                  type="button"
                  disabled={starting || !canRun}
                  onClick={onRun}
                  className="inline-flex items-center gap-1 rounded-md bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-2.5 py-1 text-[11px] font-semibold text-white cursor-pointer"
                >
                  <Play className="h-3 w-3 fill-current" />
                  Прогнать
                </button>
              ))}

            <button
              type="button"
              onClick={() => setLogRawMode((v) => !v)}
              title={
                logRawMode
                  ? 'Включён сырой вывод k6 (нажмите для структурированного форматирования)'
                  : 'Включено умное форматирование k6 (нажмите для просмотра сырого logfmt)'
              }
              className={`rounded-md border px-2 py-0.5 text-[11px] font-mono cursor-pointer transition-colors ${
                logRawMode
                  ? 'border-amber-700/70 bg-amber-950/60 text-amber-300'
                  : 'border-indigo-700/60 bg-indigo-950/50 text-indigo-300 hover:bg-indigo-900/50'
              }`}
            >
              {logRawMode ? 'RAW' : 'Формат'}
            </button>

            <button
              type="button"
              onClick={() => setLogWrap((v) => !v)}
              title={logWrap ? 'Перенос длинных строк включён' : 'Перенос длинных строк выключен'}
              className={`rounded p-1.5 cursor-pointer ${
                logWrap ? 'bg-slate-800 text-white' : 'text-slate-400 hover:bg-slate-800 hover:text-white'
              }`}
            >
              <WrapText className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              disabled={filteredEntries.length === 0}
              onClick={copyCurrentLog}
              title="Копировать лог"
              className="rounded p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white disabled:opacity-40 cursor-pointer"
            >
              <Clipboard className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              disabled={filteredEntries.length === 0}
              onClick={downloadCurrentLog}
              title="Скачать лог (.log)"
              className="rounded p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white disabled:opacity-40 cursor-pointer"
            >
              <Download className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={onClearLog}
              title="Очистить лог"
              className="rounded p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white cursor-pointer"
            >
              <Eraser className="h-3.5 w-3.5" />
            </button>

            <button
              type="button"
              onClick={() => setLogExpanded((v) => !v)}
              title={logExpanded ? 'Свернуть обратно (Esc)' : 'Развернуть окно лога на весь экран'}
              className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 hover:bg-slate-700 px-2.5 py-1 text-[11px] font-medium text-slate-100 cursor-pointer"
            >
              {logExpanded ? (
                <>
                  <Minimize2 className="h-3.5 w-3.5 text-indigo-400" />
                  <span>Свернуть</span>
                </>
              ) : (
                <>
                  <Maximize2 className="h-3.5 w-3.5 text-indigo-400" />
                  <span>Развернуть</span>
                </>
              )}
            </button>
          </div>
        </div>

        <div
          ref={logBoxRef}
          onScroll={handleLogScroll}
          style={logExpanded ? undefined : { height: `${logHeight}px` }}
          className={`${
            logExpanded ? 'flex-1 min-h-0' : ''
          } overflow-auto p-3 font-mono text-xs leading-relaxed`}
        >
          {filteredEntries.length === 0 ? (
            <div className="flex h-full min-h-32 items-center justify-center text-slate-500">
              {rawLineCount === 0
                ? 'Нажмите «Прогнать (Ctrl+Enter)», чтобы выполнить скрипт и увидеть структурированный вывод k6…'
                : 'Нет записей, подходящих под выбранный фильтр или поисковый запрос.'}
            </div>
          ) : (
            <>
              {hiddenCount > 0 && (
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-900/90 px-3 py-1.5 text-[11px] text-slate-400">
                  <span>
                    Показаны последние {visibleEntries.length} из {filteredEntries.length} записей (скрыто ранних: {hiddenCount})
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={handleShowEarlier}
                      className="rounded-md border border-indigo-700/70 bg-indigo-950/60 hover:bg-indigo-900/70 px-2.5 py-0.5 font-medium text-indigo-200 cursor-pointer transition-colors"
                    >
                      Показать ранние +{nextStepCount}
                    </button>
                    {hiddenCount > LOG_WINDOW_STEP && (
                      <button
                        type="button"
                        onClick={handleShowAllEarlier}
                        className="rounded-md border border-slate-700 bg-slate-800 hover:bg-slate-700 px-2 py-0.5 text-slate-300 cursor-pointer transition-colors"
                      >
                        Все ({hiddenCount})
                      </button>
                    )}
                  </div>
                </div>
              )}

              {logRawMode ? (
                <pre
                  className={`m-0 font-mono text-xs leading-5 ${
                    logWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'
                  }`}
                >
                  {visibleEntries.map((e) => (
                    <div
                      key={e.index}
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
              ) : (
                <div className="space-y-2">
                  {renderGroups.map((grp, gIdx) => {
                    if (grp.type === 'summary-block') {
                      return (
                        <div
                          key={`sum-${grp.entries[0]?.index ?? gIdx}`}
                          style={LOG_CARD_CV_STYLE}
                          className="rounded-lg border border-slate-800 bg-slate-900/75 px-3.5 py-2.5 overflow-x-auto"
                        >
                          <div className="mb-1.5 flex items-center justify-between border-b border-slate-800/80 pb-1 text-[11px] text-slate-400">
                            <span className="font-semibold text-indigo-300">Итоговая сводка метрик и проверок k6</span>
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
                      );
                    }

                    const e = grp.entry;

                    if (e.kind === 'command') {
                      return (
                        <div
                          key={e.index}
                          style={LOG_CARD_CV_STYLE}
                          className="flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-900/90 px-3 py-1.5 text-[11px] text-slate-300"
                        >
                          <span className="text-indigo-400 font-bold select-none">❯</span>
                          <span className={logWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'}>
                            {e.title.replace(/^\$\s*/, '')}
                          </span>
                        </div>
                      );
                    }

                    if (e.kind === 'system') {
                      return (
                        <div
                          key={e.index}
                          style={LOG_CARD_CV_STYLE}
                          className={`flex items-start gap-2 rounded-md px-2.5 py-1 text-[11px] ${
                            e.level === 'WARN'
                              ? 'bg-amber-950/30 text-amber-300 border border-amber-900/50'
                              : 'bg-slate-900/50 text-slate-400'
                          }`}
                        >
                          {e.timeShort && <span className="text-slate-500 shrink-0 tabular-nums">{e.timeShort}</span>}
                          <span className="rounded bg-slate-800 px-1.5 py-0.2 text-[10px] font-semibold text-slate-400 shrink-0">
                            k6
                          </span>
                          <span className={logWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'}>
                            {e.title}
                          </span>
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
                      return (
                        <div
                          key={e.index}
                          style={LOG_CARD_CV_STYLE}
                          className={`rounded-lg border px-3 py-1.5 ${
                            e.level === 'ERROR'
                              ? 'border-rose-900/60 bg-rose-950/20'
                              : e.level === 'WARN'
                                ? 'border-amber-900/50 bg-amber-950/15'
                                : 'border-slate-800/80 bg-slate-900/40'
                          }`}
                        >
                          <div className="flex items-start gap-2">
                            {e.timeShort && (
                              <span className="text-slate-500 text-[11px] shrink-0 tabular-nums pt-0.5">
                                {e.timeShort}
                              </span>
                            )}
                            <span
                              className={`rounded border px-1.5 py-0.2 text-[10px] font-semibold shrink-0 mt-0.5 ${badgeCls}`}
                            >
                              {badgeLabel}
                            </span>
                            {e.vu && (
                              <span className="text-[10px] text-slate-500 shrink-0 pt-0.5">VU#{e.vu}</span>
                            )}
                            <div className="min-w-0 flex-1 space-y-1.5">
                              {e.title && (
                                <div
                                  className={`${
                                    logWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre overflow-x-auto'
                                  } ${
                                    e.level === 'ERROR'
                                      ? 'text-rose-200'
                                      : e.level === 'WARN'
                                        ? 'text-amber-200'
                                        : 'text-slate-100'
                                  }`}
                                >
                                  {e.title}
                                </div>
                              )}
                              {e.jsonBlock && (
                                <pre
                                  className={`m-0 rounded-md border border-slate-800 bg-slate-950/90 px-3 py-2 text-[11px] leading-5 text-emerald-200 overflow-x-auto ${
                                    logWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'
                                  }`}
                                >
                                  {e.jsonBlock}
                                </pre>
                              )}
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

                      return (
                        <div key={e.index} style={LOG_CARD_CV_STYLE} className={`rounded-lg border p-2.5 space-y-2 ${statusBorder}`}>
                          <div className="flex flex-wrap items-center gap-2">
                            {e.timeShort && (
                              <span className="text-slate-500 text-[11px] tabular-nums">{e.timeShort}</span>
                            )}
                            <span className={`rounded border px-1.5 py-0.5 text-[10px] font-bold ${pillCls}`}>
                              {isReq ? '→ HTTP REQUEST' : `← HTTP RESPONSE${sc ? ` ${sc}` : ''}`}
                            </span>
                            <span className="font-semibold text-slate-100 break-all">{e.http.firstLine}</span>
                            <span className="ml-auto text-[11px] text-slate-400">
                              {[e.vu ? `VU #${e.vu}` : '', e.iter !== null ? `итер. ${e.iter}` : '']
                                .filter(Boolean)
                                .join(' · ')}
                            </span>
                          </div>

                          {e.http.headers.length > 0 && (
                            <div>
                              <button
                                type="button"
                                onClick={() =>
                                  setOpenHttpHeaders((prev) => ({ ...prev, [e.index]: !headersOpen }))
                                }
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
                                <div className="mt-1 rounded-md border border-slate-800/90 bg-slate-950/75 px-2.5 py-1.5 text-[11px] space-y-0.5">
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

                          {e.http.body && (
                            <div>
                              <div className="text-[10px] uppercase tracking-wider text-slate-400 mb-1">
                                Тело {e.http.isJsonBody ? '(JSON, отформатировано)' : `(${e.http.body.length} симв.)`}
                              </div>
                              <pre
                                className={`m-0 max-h-96 overflow-auto rounded-md border border-slate-800 bg-slate-950/90 px-3 py-2 text-[11px] leading-5 ${
                                  e.http.isJsonBody ? 'text-emerald-200' : 'text-slate-200'
                                } ${logWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'}`}
                              >
                                {e.http.body}
                              </pre>
                            </div>
                          )}
                        </div>
                      );
                    }

                    if (e.kind === 'error') {
                      const isErr = e.level === 'ERROR';
                      return (
                        <div
                          key={e.index}
                          style={LOG_CARD_CV_STYLE}
                          className={`rounded-lg border-l-4 border px-3 py-2 space-y-1 ${
                            isErr
                              ? 'border-rose-900/70 border-l-rose-500 bg-rose-950/30 text-rose-200'
                              : 'border-amber-900/70 border-l-amber-500 bg-amber-950/25 text-amber-200'
                          }`}
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            {e.timeShort && (
                              <span className="text-slate-400 text-[11px] tabular-nums">{e.timeShort}</span>
                            )}
                            <span
                              className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                                isErr ? 'bg-rose-600 text-white' : 'bg-amber-600 text-white'
                              }`}
                            >
                              {e.level}
                            </span>
                            <span className="font-semibold">{e.title}</span>
                          </div>
                          {e.body && (
                            <pre
                              className={`m-0 pt-1 text-[11px] leading-5 ${
                                isErr ? 'text-rose-200/95' : 'text-amber-200/95'
                              } ${logWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre overflow-x-auto'}`}
                            >
                              {e.body}
                            </pre>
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
                      );
                    }

                    return (
                      <div
                        key={e.index}
                        style={LOG_CARD_CV_STYLE}
                        className={`px-2 py-0.5 text-slate-200 ${
                          logWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'
                        }`}
                      >
                        {e.title}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>

        {!logExpanded && (
          <div
            onMouseDown={(e) => startResizeLogHeight(e, 1)}
            title="Потяните вниз/вверх для изменения высоты окна лога"
            className="group flex h-2.5 cursor-ns-resize items-center justify-center bg-slate-900/90 hover:bg-indigo-950/80 border-t border-slate-800/80 transition-colors"
          >
            <GripHorizontal className="h-3 w-3 text-slate-600 group-hover:text-indigo-400" />
          </div>
        )}
      </Card>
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
  const [currentPath, setCurrentPath] = useState('main.js');
  const [entry, setEntry] = useState('main.js');
  const [dirty, setDirty] = useState(false);

  useUnsavedChangesGuard(dirty);

  // Параметры прогона (строки для полей ввода, чтобы не мешать набору цифр)
  const [fns, setFns] = useState<string[]>([]);
  const [execFn, setExecFn] = useState('default');
  const [vusStr, setVusStr] = useState('1');
  const [iterStr, setIterStr] = useState('1');
  const [maxDurStr, setMaxDurStr] = useState('300');
  const [httpDebug, setHttpDebug] = useState('');
  const [selectedFlags, setSelectedFlags] = useState<string[]>([]);
  const [envText, setEnvText] = useState('');

  // Сессия запуска и инкрементальный буфер распарсенных логов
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

  // Синхронный ref актуального состояния, чтобы запуск по кнопке или Ctrl+Enter мгновенно видел последние изменения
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
      for (const [p, content] of Object.entries(tpl.files)) {
        nextFiles[p] = { text: content, b64: null };
      }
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
      setEntry(tpl.entrypoint);
      setCurrentPath(tpl.entrypoint);
      setExecFn(tpl.defaultExecFn || 'default');
      setEnvText(envStr);
      setSaveName(tpl.suggestedName);
      setSaveDesc(tpl.title);
      setDirty(false);
      setExamplesModal(false);
      toast.success(`Загружен пример: «${tpl.title}»`);
    },
    [stopActiveSessionSilently]
  );

  const preselectExample = searchParams.get('example') || '';

  const { data: initData, isLoading } = useQuery({
    queryKey: ['sandbox-init'],
    queryFn: () => apiFetch('/api/v1/sandbox/init'),
  });

  const loadScriptById = useCallback(
    async (idStr: string) => {
      stopActiveSessionSilently(true);
      const mySeq = ++loadSeqRef.current;
      if (!idStr) {
        setExistingScript(null);
        const initFiles = { 'main.js': { text: DEFAULT_TEMPLATE, b64: null } };
        liveStateRef.current.files = initFiles;
        liveStateRef.current.entry = 'main.js';
        liveStateRef.current.execFn = 'default';
        liveStateRef.current.envText = '';
        setFiles(initFiles);
        setEntry('main.js');
        setCurrentPath('main.js');
        setExecFn('default');
        setEnvText('');
        setDirty(false);
        return;
      }
      try {
        const data = await apiFetch(`/api/v1/sandbox/script/${idStr}`);
      if (mySeq !== loadSeqRef.current) return;
      const nextFiles: Record<string, SbFile> = {};
      for (const f of data.files || []) {
        nextFiles[f.path] = { text: f.text ?? null, b64: f.base64 ?? null };
      }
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
      setEntry(ent);
      setCurrentPath(ent);
      setExecFn('default');
      setEnvText(envStr);
      setDirty(false);
    } catch (err: any) {
      if (mySeq === loadSeqRef.current) toast.error(err.message);
    }
  }, [stopActiveSessionSilently]);

  useEffect(() => {
    if (preselectId) {
      loadScriptById(preselectId);
    } else if (preselectExample) {
      const found = SCRIPT_EXAMPLES.find((ex) => ex.id === preselectExample);
      if (found) applyExampleTemplate(found);
    }
  }, [preselectId, preselectExample, loadScriptById, applyExampleTemplate]);

  // Анализ экспортируемых функций основного файла (entrypoint)
  const entrySource = files[entry]?.text ?? null;
  useEffect(() => {
    if (entrySource == null) {
      setFns([]);
      if (liveStateRef.current.execFn !== 'default') {
        liveStateRef.current.execFn = 'default';
        setExecFn('default');
      }
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      apiFetch('/api/v1/sandbox/functions', {
        method: 'POST',
        body: { source: entrySource },
      })
        .then((res) => {
          if (cancelled) return;
          const list: string[] = res.functions || [];
          setFns(list);
          // Если выбранная ранее функция отсутствует в текущем файле — сбрасываем на default
          if (liveStateRef.current.execFn !== 'default' && !list.includes(liveStateRef.current.execFn)) {
            liveStateRef.current.execFn = 'default';
            setExecFn('default');
          }
        })
        .catch(() => {});
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [entrySource, entry]);

  // Поллинг логов ТОЛЬКО для конкретной новой сессии (без гонки со старым sessionId!)
  useEffect(() => {
    if (!activeSession) return;
    const { id: sid, seq } = activeSession;
    let cancelled = false;
    let nextIdx = 0;
    let sawErrorLine = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const poll = async () => {
      try {
        const chunk = await apiFetch(`/api/v1/sandbox/${sid}/log?from=${nextIdx}`);
        if (cancelled || seq !== runSeqRef.current) return;
        if (chunk.lines?.length) {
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
        }
        nextIdx = chunk.next ?? nextIdx;
        if (chunk.done) {
          setRunning(false);
          const ok = chunk.exitCode === 0 && !chunk.note && !sawErrorLine;
          const label =
            chunk.note ||
            (chunk.exitCode === 0
              ? sawErrorLine
                ? 'Завершено с ошибками в логе (код 0)'
                : 'Завершено успешно (код 0)'
              : chunk.exitCode === 99
                ? 'Пороги k6 не пройдены (код 99)'
                : `Код выхода: ${chunk.exitCode}`);
          setExitInfo({ text: label, ok });
          return;
        }
      } catch (err: any) {
        if (!cancelled && seq === runSeqRef.current) {
          setRunning(false);
          setExitInfo({ text: err?.message || 'Сессия завершена', ok: false });
        }
        return;
      }
      if (!cancelled && seq === runSeqRef.current) {
        timerId = setTimeout(poll, 300);
      }
    };

    poll();
    return () => {
      cancelled = true;
      if (timerId) clearTimeout(timerId);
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
      text: f.text,
      base64: f.b64,
    }));

  const handleRun = useCallback(async () => {
    const st = liveStateRef.current;
    if (st.starting || st.running) return;

    const mySeq = ++runSeqRef.current;
    // Нормализуем числовые поля и отражаем их в UI сразу при старте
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

    // Сбрасываем старую сессию ДО запроса, чтобы исключить чтение логов предыдущего запуска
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
      const next = {
        ...liveStateRef.current.files,
        [currentPath]: { text: val, b64: null },
      };
      liveStateRef.current.files = next;
      setFiles(next);
      setDirty(true);
    },
    [currentPath]
  );

  // Глобальные горячие клавиши Ctrl+Enter (прогнать) и Ctrl+S (сохранить)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || openModalStack.length > 0) return;
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        handleRun();
      } else if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S' || e.key === 'ы' || e.key === 'Ы')) {
        e.preventDefault();
        setSaveModal(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleRun]);

  const importLocalFiles = (fileList: FileList | File[]) => {
    const arr = Array.from(fileList);
    if (arr.length === 0) return;
    arr.forEach((f) => {
      const cleanName = f.name.replace(/^\/+/, '');
      if (!cleanName) return;
      if (TEXT_EXT.test(cleanName)) {
        const reader = new FileReader();
        reader.onload = () => {
          const txt = String(reader.result ?? '');
          const next = { ...liveStateRef.current.files, [cleanName]: { text: txt, b64: null, size: f.size } };
          liveStateRef.current.files = next;
          setFiles(next);
          setCurrentPath(cleanName);
          setDirty(true);
        };
        reader.readAsText(f);
      } else {
        const reader = new FileReader();
        reader.onload = () => {
          const dataUrl = String(reader.result ?? '');
          const comma = dataUrl.indexOf(',');
          const b64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
          const next = { ...liveStateRef.current.files, [cleanName]: { text: null, b64, size: f.size } };
          liveStateRef.current.files = next;
          setFiles(next);
          setCurrentPath(cleanName);
          setDirty(true);
        };
        reader.readAsDataURL(f);
      }
    });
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

  const curFile = files[currentPath];
  const isBinary = curFile && curFile.text === null && curFile.b64 !== null;
  const k6Flags: any[] = initData?.k6Flags || [];
  const activeFlagsCount = selectedFlags.length + (httpDebug ? 1 : 0);
  const canRun = Boolean(initData?.k6Version) && Object.keys(files).length > 0;

  return (
    <div className="space-y-3">
      {/* Верхняя панель: выбор скрипта, навигация и сохранение */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 flex-wrap">
          <h1 className="text-lg font-bold text-slate-900 flex items-center gap-2">
            <Bug className="h-5 w-5 text-indigo-600" />
            Отладка скрипта
          </h1>
          {initData?.k6Version ? (
            <Badge variant="default">k6 {initData.k6Version}</Badge>
          ) : (
            <Badge variant="danger">k6 не найден</Badge>
          )}
          <Select
            value={selectedScriptId}
            onChange={async (e) => {
              const v = e.target.value;
              if (v === selectedScriptId) return;
              const ok = await confirmDiscardIfDirty(dirty, confirm);
              if (!ok) return;
              setSelectedScriptId(v);
              void loadScriptById(v);
            }}
            className="w-64 h-8 text-xs"
          >
            <option value="">— новый скрипт (шаблон) —</option>
            {(initData?.scripts || []).map((s: any) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>
          {existingScript?.version != null && <Badge variant="info">база: v{existingScript.version}</Badge>}
          {dirty && <Badge variant="warning">Не сохранено</Badge>}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => setExamplesModal(true)}>
            <BookOpen className="h-3.5 w-3.5 text-indigo-600" />
            Примеры сценариев
          </Button>
          {existingScript && (
            <Link to={`/scripts/${existingScript.id}`}>
              <Button variant="outline" size="sm">
                <ArrowLeft className="h-3.5 w-3.5" />
                К скрипту
              </Button>
            </Link>
          )}
          <Link to="/scripts">
            <Button variant="outline" size="sm">
              <List className="h-3.5 w-3.5" />
              К скриптам
            </Button>
          </Link>
          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              if (!existingScript && !saveName) setSaveName('');
              setSaveModal(true);
            }}
          >
            <Save className="h-3.5 w-3.5" />
            {existingScript ? 'Сохранить новую версию' : 'Сохранить как скрипт'}
          </Button>
        </div>
      </div>

      {!initData?.k6Version && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-900 flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 text-rose-600 shrink-0" />
          <span>
            Бинарный файл k6 на сервере админки не найден: загрузите его в разделе «Дистрибутивы» или задайте переменную окружения{' '}
            <code className="font-mono bg-rose-100 px-1 rounded">K6LAB_K6_PATH</code>.
          </span>
        </div>
      )}

      {/* Рабочая область: Файлы + Запуск/Параметры | Редактор + Консоль */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-start">
        <div className="lg:col-span-3 space-y-3">
          {/* Карточка файлов с поддержкой Drag & Drop */}
          <Card
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              if (e.dataTransfer.files?.length) {
                importLocalFiles(e.dataTransfer.files);
              }
            }}
            className={`p-3 space-y-2 transition-colors ${
              dragOver ? 'border-indigo-500 bg-indigo-50/40' : ''
            }`}
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-700">Файлы</span>
              <div className="flex items-center gap-1">
                <Button variant="ghost" size="icon" title="Новый файл" onClick={() => setNewFileModal(true)}>
                  <FilePlus className="h-4 w-4" />
                </Button>
                <label
                  className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100 cursor-pointer"
                  title="Загрузить файлы"
                >
                  <Upload className="h-4 w-4" />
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
              </div>
            </div>

            <div className="space-y-1 max-h-44 overflow-y-auto">
              {Object.keys(files)
                .sort()
                .map((p) => {
                  const canBeEntry = JS_EXT.test(p);
                  return (
                    <div
                      key={p}
                      onClick={() => setCurrentPath(p)}
                      className={`flex items-center justify-between gap-1.5 rounded-lg px-2 py-1.5 text-xs font-mono cursor-pointer ${
                        p === currentPath
                          ? 'bg-indigo-50 text-indigo-700 font-semibold'
                          : 'text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      <button
                        type="button"
                        disabled={!canBeEntry}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          if (!canBeEntry) return;
                          liveStateRef.current.entry = p;
                          setEntry(p);
                          setDirty(true);
                        }}
                        title={canBeEntry ? 'Сделать основным файлом (entrypoint)' : 'Вспомогательный файл'}
                        className={canBeEntry ? 'cursor-pointer' : 'opacity-0 pointer-events-none'}
                      >
                        <Star
                          className={`h-3.5 w-3.5 ${
                            p === entry ? 'text-amber-500 fill-amber-500' : 'text-slate-300 hover:text-amber-400'
                          }`}
                        />
                      </button>
                      <span className="truncate flex-1" title={p}>
                        {p}
                      </span>
                      {Object.keys(files).length > 1 && (
                        <button
                          type="button"
                          onClick={(ev) => {
                            ev.stopPropagation();
                            const copy = { ...liveStateRef.current.files };
                            delete copy[p];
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
                            setDirty(true);
                          }}
                          title={`Удалить ${p}`}
                          className="text-slate-400 hover:text-rose-600 cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  );
                })}
            </div>
            <div className="text-[11px] text-slate-400 pt-1 border-t border-slate-100">
              ★ — основной файл. Перетащите сюда модули, CSV или сертификаты.
            </div>
          </Card>

          {/* Блок запуска и параметров: кнопка «Прогнать» прямо НАД параметрами! */}
          <Card className="p-3 space-y-3 text-xs">
            <div className="space-y-2 pb-2.5 border-b border-slate-100">
              <div className="flex items-center gap-2">
                {running ? (
                  <Button variant="danger" size="md" className="w-full" onClick={handleStop}>
                    <Square className="h-4 w-4 fill-current" />
                    Остановить прогон
                  </Button>
                ) : (
                  <Button
                    variant="success"
                    size="md"
                    className="w-full"
                    loading={starting}
                    disabled={!initData?.k6Version || Object.keys(files).length === 0}
                    onClick={handleRun}
                  >
                    <Play className="h-4 w-4 fill-current" />
                    Прогнать (Ctrl+Enter)
                  </Button>
                )}
              </div>
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-semibold text-slate-700">Параметры прогона</span>
                {running ? (
                  <Badge variant="info">выполняется…</Badge>
                ) : exitInfo ? (
                  <Badge variant={exitInfo.ok ? 'success' : 'warning'}>{exitInfo.text}</Badge>
                ) : (
                  <span className="text-slate-400">не запущено</span>
                )}
              </div>
            </div>

            <div>
              <label className="block text-slate-600 font-medium mb-1">Какую функцию запустить (exec)</label>
              <Select
                value={execFn}
                onChange={(e) => {
                  const val = e.target.value;
                  liveStateRef.current.execFn = val;
                  setExecFn(val);
                }}
                className="h-8 text-xs"
              >
                <option value="default">default (основная функция)</option>
                {fns.map((fn) => (
                  <option key={fn} value={fn}>
                    {fn}()
                  </option>
                ))}
              </Select>
              <div className="text-[11px] text-slate-400 mt-0.5">Список строится по основному файлу ({entry}).</div>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div>
                <label className="block text-slate-600 font-medium mb-1">VU</label>
                <Input
                  type="number"
                  min={1}
                  max={50}
                  value={vusStr}
                  onChange={(e) => {
                    liveStateRef.current.vusStr = e.target.value;
                    setVusStr(e.target.value);
                  }}
                  onBlur={() => setVusStr(String(clampInt(vusStr, 1, 50, 1)))}
                  className="h-8 text-xs"
                />
              </div>
              <div>
                <label className="block text-slate-600 font-medium mb-1" title="Итераций на каждый VU">
                  Итераций
                </label>
                <Input
                  type="number"
                  min={1}
                  max={1000}
                  value={iterStr}
                  onChange={(e) => {
                    liveStateRef.current.iterStr = e.target.value;
                    setIterStr(e.target.value);
                  }}
                  onBlur={() => setIterStr(String(clampInt(iterStr, 1, 1000, 1)))}
                  className="h-8 text-xs"
                />
              </div>
              <div>
                <label className="block text-slate-600 font-medium mb-1">Лимит, с</label>
                <Input
                  type="number"
                  min={10}
                  max={3600}
                  value={maxDurStr}
                  onChange={(e) => {
                    liveStateRef.current.maxDurStr = e.target.value;
                    setMaxDurStr(e.target.value);
                  }}
                  onBlur={() => setMaxDurStr(String(clampInt(maxDurStr, 10, 3600, 300)))}
                  className="h-8 text-xs"
                />
              </div>
            </div>

            <div>
              <label className="block text-slate-600 font-medium mb-1">Переменные окружения (KEY=VALUE)</label>
              <Textarea
                rows={3}
                value={envText}
                onChange={(e) => {
                  liveStateRef.current.envText = e.target.value;
                  setEnvText(e.target.value);
                  setDirty(true);
                }}
                placeholder={'BASE_URL=http://stand.example\nAPI_USER=test'}
                className="font-mono text-xs"
              />
              <div className="text-[11px] text-slate-400 mt-0.5">
                По одной на строку. Поддерживаются ссылки <code className="font-mono">{'${secret:NAME}'}</code> (в логе маскируются).
              </div>
            </div>

            <details className="pt-1 border-t border-slate-100">
              <summary className="flex items-center justify-between font-semibold text-slate-600 cursor-pointer select-none">
                <span>HTTP-отладка и флаги k6</span>
                {activeFlagsCount > 0 && <Badge variant="warning">активно: {activeFlagsCount}</Badge>}
              </summary>
              <div className="mt-2.5 space-y-2.5">
                <div>
                  <label className="block text-slate-600 mb-1">HTTP-отладка</label>
                  <Select
                    value={httpDebug}
                    onChange={(e) => {
                      liveStateRef.current.httpDebug = e.target.value;
                      setHttpDebug(e.target.value);
                    }}
                    className="h-8 text-xs"
                  >
                    <option value="">выключена</option>
                    <option value="HTTP_DEBUG">заголовки запросов и ответов (--http-debug)</option>
                    <option value="HTTP_DEBUG_FULL">заголовки и тела (--http-debug=full)</option>
                  </Select>
                </div>

                {k6Flags.length > 0 && (
                  <div className="space-y-1.5 pt-1">
                    {k6Flags.map((fl: any) => {
                      const checked = selectedFlags.includes(fl.name);
                      return (
                        <label key={fl.name} className="flex items-start gap-2 cursor-pointer">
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
                            className="mt-0.5 rounded border-slate-300"
                          />
                          <div>
                            <span className="font-medium text-slate-800">{fl.title}</span>{' '}
                            <code className="text-[11px] text-slate-500">{fl.arg}</code>
                            <div className="text-[11px] text-slate-400">{fl.description}</div>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>
            </details>
          </Card>
        </div>

        {/* Правая часть: Редактор кода + Вывод k6 */}
        <div className="lg:col-span-9 space-y-3">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between px-1 text-xs text-slate-500">
              <div className="flex items-center gap-2">
                <code className="font-mono font-semibold text-slate-800">{currentPath || '—'}</code>
                {currentPath === entry && <Badge variant="info">основной файл</Badge>}
              </div>
              <span>Ctrl+Enter — прогнать · Ctrl+S — сохранить</span>
            </div>

            {isBinary ? (
              <Card className="p-10 text-center text-xs text-slate-500">
                Бинарный файл <code className="font-mono">{currentPath}</code>
                {curFile?.size ? ` (${Math.ceil(curFile.size / 1024)} КБ)` : ''} — в текстовом редакторе не отображается, но будет передан в рабочий каталог k6.
              </Card>
            ) : (
              <MonacoEditor
                value={curFile?.text ?? ''}
                onChange={handleEditorChange}
                language={/\.json$/i.test(currentPath) ? 'json' : JS_EXT.test(currentPath) ? 'javascript' : 'plaintext'}
                height="50vh"
                onSaveShortcut={handleOpenSaveModal}
                onRunShortcut={handleRun}
              />
            )}
          </div>

          {/* Консоль вывода k6 (изолирована в React.memo, с инкрементальным парсингом и окном видимых записей) */}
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
            const next = { ...liveStateRef.current.files, [p]: { text: '', b64: null } };
            liveStateRef.current.files = next;
            setFiles(next);
            setCurrentPath(p);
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
                <label className="block text-xs font-medium text-slate-700 mb-1">Название скрипта *</label>
                <Input
                  autoFocus
                  required
                  value={saveName}
                  onChange={(e) => setSaveName(e.target.value)}
                  placeholder="my-k6-test"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Описание</label>
                <Input value={saveDesc} onChange={(e) => setSaveDesc(e.target.value)} />
              </div>
            </>
          )}
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Комментарий к версии</label>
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

      {/* Галерея готовых примеров с подробными комментариями */}
      <Modal
        open={examplesModal}
        onClose={() => setExamplesModal(false)}
        title="Готовые примеры сценариев с комментариями"
        maxWidth="max-w-3xl"
      >
        <div className="space-y-3">
          <p className="text-xs text-slate-600">
            Все генераторы по умолчанию раскатываются с полной сборкой <code>xk6</code> (HTTP, gRPC, WebSocket, Apache Kafka, PostgreSQL, MySQL, MQTT, SSE). Выберите шаблон — его код, дополнительные файлы и переменные окружения сразу откроются в редакторе:
          </p>
          <div className="grid grid-cols-1 gap-2.5 max-h-[65vh] overflow-y-auto pr-1">
            {SCRIPT_EXAMPLES.map((ex) => {
              const fileNames = Object.keys(ex.files);
              const envKeys = Object.keys(ex.env);
              return (
                <div
                  key={ex.id}
                  className="rounded-xl border border-slate-200 bg-slate-50/60 p-3.5 hover:border-indigo-300 hover:bg-indigo-50/30 transition-colors"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="space-y-1 flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <Badge variant={ex.badgeVariant}>{ex.protocol}</Badge>
                        <span className="font-semibold text-sm text-slate-900">{ex.title}</span>
                      </div>
                      <p className="text-xs text-slate-600 leading-relaxed">{ex.summary}</p>
                      <div className="flex flex-wrap items-center gap-2 pt-1 text-[11px] text-slate-500 font-mono">
                        <span>Файлы: {fileNames.join(', ')}</span>
                        {envKeys.length > 0 && <span>· ENV: {envKeys.join(', ')}</span>}
                      </div>
                    </div>
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={async () => {
                        const ok = await confirmDiscardIfDirty(dirty, confirm);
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
