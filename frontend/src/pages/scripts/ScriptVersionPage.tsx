import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import { Badge, Button, Card, CardBody, CardHeader, EmptyState, Input, Spinner } from '@/components/ui/primitives';
import { useAuth } from '@/context/AuthContext';
import { ScriptHead } from './ScriptHead';
import { cn, copyToClipboard, fmtBytes, fmtDateTime } from '@/lib/utils';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Download,
  Eye,
  FileCode2,
  FileText,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Terminal,
  X,
} from 'lucide-react';
import { toast } from 'sonner';

const EDITABLE_DATA_EXT = /\.(csv|json|txt|tsv|xml|ya?ml|proto|pem|crt|cer|key|avsc|sql|graphql|gql|md|env|properties)$/i;
const JS_IDENT_RE = /^[A-Za-z_$][\w$]*$/;

const LARGE_PREVIEW_FILE_BYTES = 256 * 1024; // 256 КБ
const CODE_ROW_HEIGHT = 20; // leading-5 (1.25rem = 20px)
const CODE_VIRTUAL_THRESHOLD = 300;
const CODE_OVERSCAN_LINES = 30;

function isReadableVersionFile(f: any): boolean {
  if (!f) return false;
  return f.kind === 'SCRIPT' || (f.kind === 'DATA' && EDITABLE_DATA_EXT.test(String(f.path || '')));
}

type CopiedTarget = 'commit' | 'sha' | 'inspect' | 'code' | null;

export function ScriptVersionPage() {
  const { id, vid } = useParams<{ id: string; vid: string }>();
  const { canEdit } = useAuth();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [newOp, setNewOp] = useState('');
  const [opError, setOpError] = useState<string | null>(null);
  const [opQuery, setOpQuery] = useState('');
  const [fileQuery, setFileQuery] = useState('');
  const [inspectOpen, setInspectOpen] = useState(false);
  const [selectedPath, setSelectedPath] = useState('');
  const [forcedLargePaths, setForcedLargePaths] = useState<Set<string>>(new Set());
  const [downloadingSingleFile, setDownloadingSingleFile] = useState(false);
  const [copiedTarget, setCopiedTarget] = useState<CopiedTarget>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fileFilterRef = useRef<HTMLInputElement | null>(null);

  // Виртуализация просмотрщика кода
  const codeScrollRef = useRef<HTMLDivElement | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const [codeScrollTop, setCodeScrollTop] = useState(0);
  const [codeViewportHeight, setCodeViewportHeight] = useState(640);

  useEffect(() => {
    setForcedLargePaths(new Set());
  }, [id, vid]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
    };
  }, []);

  const markCopied = (target: Exclude<CopiedTarget, null>, text: string, toastMsg?: string) => {
    void copyToClipboard(text).then((ok) => {
      if (!ok) {
        toast.error('Не удалось скопировать в буфер обмена');
        return;
      }
      setCopiedTarget(target);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedTarget(null), 1800);
      if (toastMsg) toast.success(toastMsg);
    });
  };

  const {
    data,
    isLoading,
    isError,
    error,
    refetch,
  } = useQuery({
    queryKey: ['script-version', id, vid],
    queryFn: ({ signal }) => apiFetch(`/api/v1/scripts/${id}/versions/${vid}`, { signal }),
  });

  const version = data?.version;
  const files: any[] = useMemo(() => version?.files || [], [version?.files]);

  const filteredFiles = useMemo(() => {
    const term = fileQuery.trim().toLowerCase();
    if (!term) return files;
    return files.filter((f) => String(f.path || '').toLowerCase().includes(term));
  }, [files, fileQuery]);

  const activePath = useMemo(() => {
    if (selectedPath && files.some((f) => f.path === selectedPath)) {
      return selectedPath;
    }
    if (version?.entrypoint && files.some((f) => f.path === version.entrypoint)) {
      return version.entrypoint;
    }
    const firstReadable = files.find((f) => isReadableVersionFile(f));
    return firstReadable?.path || files[0]?.path || '';
  }, [selectedPath, files, version?.entrypoint]);

  const activeFileObj = useMemo(() => files.find((f) => f.path === activePath) || null, [files, activePath]);
  const canReadActiveFile = Boolean(version?.hasFiles !== false && isReadableVersionFile(activeFileObj));
  const isLargeFileGuarded = Boolean(
    canReadActiveFile &&
      activeFileObj &&
      Number(activeFileObj.size) > LARGE_PREVIEW_FILE_BYTES &&
      !forcedLargePaths.has(activePath)
  );

  useEffect(() => {
    setCodeScrollTop(0);
    if (codeScrollRef.current) {
      codeScrollRef.current.scrollTop = 0;
      if (codeScrollRef.current.clientHeight > 0) {
        setCodeViewportHeight(codeScrollRef.current.clientHeight);
      }
    }
  }, [activePath, vid]);

  const {
    data: fileContentData,
    isLoading: fileContentLoading,
    isError: fileContentIsError,
    error: fileContentError,
    refetch: refetchFileContent,
  } = useQuery({
    queryKey: ['script-version-file', id, vid, activePath],
    queryFn: ({ signal }) =>
      apiFetch(`/api/v1/scripts/${id}/versions/${vid}/file?path=${encodeURIComponent(activePath)}`, { signal }),
    enabled: Boolean(id && vid && activePath && canReadActiveFile && !isLargeFileGuarded),
  });

  const codeLines = useMemo(() => {
    const raw = String(fileContentData?.content ?? '');
    return raw.split('\n');
  }, [fileContentData?.content]);

  useEffect(() => {
    if (codeScrollRef.current && codeScrollRef.current.clientHeight > 0) {
      setCodeViewportHeight(codeScrollRef.current.clientHeight);
    }
  }, [codeLines.length]);

  const handleCodeScroll = useCallback(() => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const el = codeScrollRef.current;
      if (!el) return;
      setCodeScrollTop(el.scrollTop);
      if (el.clientHeight > 0) {
        setCodeViewportHeight(el.clientHeight);
      }
    });
  }, []);

  const isVirtualized = codeLines.length > CODE_VIRTUAL_THRESHOLD;
  const { startIdx, endIdx, topSpacerHeight, bottomSpacerHeight } = useMemo(() => {
    if (!isVirtualized) {
      return {
        startIdx: 0,
        endIdx: codeLines.length,
        topSpacerHeight: 0,
        bottomSpacerHeight: 0,
      };
    }
    const firstIdx = Math.floor(codeScrollTop / CODE_ROW_HEIGHT);
    const visibleCount = Math.ceil(codeViewportHeight / CODE_ROW_HEIGHT);
    const s = Math.max(0, firstIdx - CODE_OVERSCAN_LINES);
    const e = Math.min(codeLines.length, firstIdx + visibleCount + CODE_OVERSCAN_LINES);
    return {
      startIdx: s,
      endIdx: e,
      topSpacerHeight: s * CODE_ROW_HEIGHT,
      bottomSpacerHeight: Math.max(0, (codeLines.length - e) * CODE_ROW_HEIGHT),
    };
  }, [isVirtualized, codeLines.length, codeScrollTop, codeViewportHeight]);

  const handleDownloadActiveFile = useCallback(async () => {
    if (!id || !vid || !activePath || downloadingSingleFile) return;
    const baseName = activePath.split('/').pop() || activePath;
    if (fileContentData?.content != null) {
      const blob = new Blob([String(fileContentData.content)], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = baseName;
      a.click();
      URL.revokeObjectURL(url);
      return;
    }
    setDownloadingSingleFile(true);
    try {
      const res = await apiFetch(`/api/v1/scripts/${id}/versions/${vid}/file?path=${encodeURIComponent(activePath)}`);
      const blob = new Blob([String(res?.content ?? '')], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = baseName;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      toast.info('Файл превышает лимит чтения в браузере — скачивается ZIP-архив версии');
      const a = document.createElement('a');
      a.href = `/scripts/${id}/versions/${vid}/download`;
      a.download = '';
      a.click();
    } finally {
      setDownloadingSingleFile(false);
    }
  }, [id, vid, activePath, downloadingSingleFile, fileContentData?.content]);

  const addOpMut = useMutation({
    mutationFn: (name: string) =>
      apiFetch(`/api/v1/scripts/${id}/versions/${vid}/operations`, { method: 'POST', body: { name } }),
    onSuccess: () => {
      setNewOp('');
      setOpError(null);
      qc.invalidateQueries({ queryKey: ['script-version', id, vid] });
      qc.invalidateQueries({ queryKey: ['script-load', id] });
      qc.invalidateQueries({ queryKey: ['script', id] });
      qc.invalidateQueries({ queryKey: ['scripts'] });
      qc.invalidateQueries({ queryKey: ['script-run-init', id] });
      toast.success('Операция добавлена');
    },
    onError: (err: any) => {
      const msg = err?.message || 'Не удалось добавить операцию';
      setOpError(msg);
      toast.error(msg);
    },
  });

  const delOpMut = useMutation({
    mutationFn: (name: string) =>
      apiFetch(`/api/v1/scripts/${id}/versions/${vid}/operations/delete`, { method: 'POST', body: { name } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['script-version', id, vid] });
      qc.invalidateQueries({ queryKey: ['script-load', id] });
      qc.invalidateQueries({ queryKey: ['script', id] });
      qc.invalidateQueries({ queryKey: ['scripts'] });
      qc.invalidateQueries({ queryKey: ['script-run-init', id] });
      toast.success('Ручная операция удалена');
    },
    onError: (err: any) => toast.error(err.message),
  });

  const rollbackMut = useMutation({
    mutationFn: () => apiFetch(`/api/v1/scripts/${id}/versions/${vid}/rollback`, { method: 'POST' }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['script', id] });
      qc.invalidateQueries({ queryKey: ['scripts'] });
      qc.invalidateQueries({ queryKey: ['script-load', id] });
      qc.invalidateQueries({ queryKey: ['script-run-init', id] });
      toast.success(`Создана активная версия v${res.version.number} из содержимого v${data?.version?.number}`);
      navigate(`/scripts/${id}/versions/${res.version.id}`);
    },
    onError: (err: any) => toast.error(err.message),
  });

  if (isLoading) return <Spinner label="Загрузка версии…" />;

  if (isError || !data) {
    return (
      <Card>
        <EmptyState
          icon={<AlertTriangle className="h-5 w-5 text-rose-500" />}
          title="Не удалось загрузить версию скрипта"
          description={(error as Error)?.message || 'Версия не найдена или сервер временно недоступен.'}
          action={
            <div className="flex items-center gap-2">
              <Link to={id ? `/scripts/${id}` : '/scripts'}>
                <Button variant="outline" size="sm">
                  <ArrowLeft className="h-3.5 w-3.5" />
                  К скрипту
                </Button>
              </Link>
              <Button size="sm" onClick={() => void refetch()}>
                <RefreshCw className="h-3.5 w-3.5" />
                Повторить
              </Button>
            </div>
          }
        />
      </Card>
    );
  }

  const { script, version: v } = data;
  const allOperations: any[] = v.operations || [];
  const filteredOperations = opQuery.trim()
    ? allOperations.filter((op: any) => String(op.name || '').toLowerCase().includes(opQuery.trim().toLowerCase()))
    : allOperations;

  const handleAddOperationSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newOp.trim();
    if (!trimmed) return;
    if (!JS_IDENT_RE.test(trimmed)) {
      setOpError('Имя операции должно быть корректным идентификатором JS-функции (например, createOrder)');
      return;
    }
    if (allOperations.some((op: any) => op.name === trimmed)) {
      setOpError(`Операция «${trimmed}» уже присутствует в этой версии`);
      return;
    }
    setOpError(null);
    addOpMut.mutate(trimmed);
  };

  return (
    <div className="space-y-3.5">
      <ScriptHead script={script} />

      {/* Компактная панель версии */}
      <div className="rounded-xl border border-slate-200/95 bg-white dark:border-[#232e44] dark:bg-[#111723] px-3.5 py-2 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2 text-xs min-w-0">
          <Link to={`/scripts/${script.id}`}>
            <Button variant="ghost" size="xs">
              <ArrowLeft className="h-3.5 w-3.5" />
              Версии
            </Button>
          </Link>
          <span className="text-slate-300 dark:text-slate-700">|</span>
          <span className="font-mono text-sm font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
            v{v.number}
          </span>
          <Badge variant="neutral">{v.sourceLabel}</Badge>
          {v.entrypoint && (
            <Badge variant="info" className="font-mono">
              {v.entrypoint}
            </Badge>
          )}
          {v.commitHash && (
            <button
              type="button"
              onClick={() => markCopied('commit', v.commitHash, `Скопирован коммит: ${v.commitHash}`)}
              title="Скопировать полный хэш коммита"
              className="inline-flex items-center gap-1 rounded-md bg-indigo-50 dark:bg-indigo-500/15 border border-indigo-200 dark:border-indigo-400/30 px-2 py-0.5 font-mono text-[11px] text-indigo-700 dark:text-indigo-200 hover:bg-indigo-100 dark:hover:bg-indigo-500/25 cursor-pointer transition-colors"
            >
              {copiedTarget === 'commit' ? (
                <>
                  <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                  <span className="font-sans font-medium text-emerald-700 dark:text-emerald-300">Скопировано</span>
                </>
              ) : (
                <>
                  <span>{v.commitHash.slice(0, 8)}</span>
                  <Copy className="h-3 w-3" />
                </>
              )}
            </button>
          )}
          {v.usesHelper && (
            <Badge variant="purple" className="font-mono">
              __admin/admin.js
            </Badge>
          )}
          <span className="hidden md:inline text-slate-400 dark:text-slate-500 tabular-nums">
            · {fmtDateTime(v.createdAt)} · {v.createdBy}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {v.hasFiles !== false && (
            <a href={`/scripts/${script.id}/versions/${v.id}/download`} download>
              <Button variant="outline" size="xs">
                <Download className="h-3.5 w-3.5" />
                Скачать ZIP
              </Button>
            </a>
          )}
          {canEdit && v.hasFiles !== false && (
            <Button
              variant="outline"
              size="xs"
              loading={rollbackMut.isPending}
              onClick={() => rollbackMut.mutate()}
              title="Создать новую активную версию из этой"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Сделать активной
            </Button>
          )}
          {canEdit && v.hasFiles !== false && (
            <Link
              to={`/scripts/${script.id}/versions/${v.id}/edit${
                activePath && canReadActiveFile ? `?file=${encodeURIComponent(activePath)}` : ''
              }`}
            >
              <Button variant="primary" size="xs">
                <Code2 className="h-3.5 w-3.5" />
                Открыть в редакторе
              </Button>
            </Link>
          )}
        </div>
      </div>

      {!v.validForModel && (
        <div className="rounded-xl border border-rose-200 bg-rose-50/90 dark:border-rose-500/35 dark:bg-rose-950/30 px-4 py-2.5 text-xs text-rose-800 dark:text-rose-200 flex items-start gap-2">
          <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
          <div>
            <b>Версия непригодна для запуска теста:</b> {v.invalidReason}
          </div>
        </div>
      )}

      {v.warnings?.map((w: string, i: number) => (
        <div
          key={i}
          className="rounded-xl border border-amber-200 bg-amber-50/90 dark:border-amber-500/35 dark:bg-amber-950/30 px-4 py-2 text-xs text-amber-900 dark:text-amber-200"
        >
          {w}
        </div>
      ))}

      {/* Разделённая IDE-инспекция: дерево файлов + k6 inspect слева, просмотр кода справа */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        <div className="lg:col-span-4 space-y-3.5">
          {/* Дерево файлов версии */}
          <Card className="overflow-hidden">
            <CardHeader className="py-2">
              <span className="font-semibold text-xs uppercase tracking-wider text-slate-600 dark:text-slate-300 tabular-nums">
                Файлы ({fileQuery.trim() ? `${filteredFiles.length}/${files.length}` : files.length})
              </span>
              {v.sha256 && (
                <button
                  type="button"
                  onClick={() => markCopied('sha', v.sha256, 'SHA-256 архива скопирован')}
                  title="Скопировать полный SHA-256"
                  className="inline-flex items-center gap-1 text-[11px] font-mono text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 cursor-pointer transition-colors"
                >
                  {copiedTarget === 'sha' ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-500" />
                      <span className="font-sans font-medium text-emerald-600 dark:text-emerald-400">Скопировано</span>
                    </>
                  ) : (
                    <>
                      <span>{v.sha256.slice(0, 10)}…</span>
                      <Copy className="h-3 w-3" />
                    </>
                  )}
                </button>
              )}
            </CardHeader>

            {files.length >= 6 && (
              <div className="px-2.5 py-1.5 border-b border-slate-100 dark:border-[#1e283c] bg-slate-50/60 dark:bg-[#0d1320]">
                <div className="relative">
                  <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-2 pointer-events-none" />
                  <Input
                    ref={fileFilterRef}
                    value={fileQuery}
                    onChange={(e) => setFileQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        if (fileQuery) {
                          e.preventDefault();
                          e.stopPropagation();
                          setFileQuery('');
                        } else {
                          fileFilterRef.current?.blur();
                        }
                      }
                    }}
                    placeholder="Быстрый фильтр файлов…"
                    className="h-7 pl-7.5 pr-6 text-xs font-mono"
                  />
                  {fileQuery && (
                    <button
                      type="button"
                      onClick={() => {
                        setFileQuery('');
                        fileFilterRef.current?.focus();
                      }}
                      className="absolute right-2 top-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                      aria-label="Очистить фильтр файлов"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>
            )}

            <CardBody className="p-0 max-h-96 overflow-y-auto">
              {files.length === 0 ? (
                <div className="px-4 py-6 text-center text-xs text-slate-400">Файлы отсутствуют</div>
              ) : filteredFiles.length === 0 ? (
                <div className="px-4 py-5 text-center text-xs text-slate-500 dark:text-slate-400 space-y-1.5">
                  <div>По запросу «{fileQuery.trim()}» файлы не найдены</div>
                  <button
                    type="button"
                    onClick={() => setFileQuery('')}
                    className="text-indigo-600 dark:text-indigo-400 font-medium hover:underline cursor-pointer"
                  >
                    Сбросить фильтр
                  </button>
                </div>
              ) : (
                <div className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                  {filteredFiles.map((f: any) => {
                    const readable = isReadableVersionFile(f);
                    const selected = f.path === activePath;
                    return (
                      <button
                        key={f.path}
                        type="button"
                        title={f.path}
                        onClick={() => setSelectedPath(f.path)}
                        className={cn(
                          'w-full flex items-center justify-between gap-2 px-3 py-2 text-left text-xs transition-colors cursor-pointer',
                          selected
                            ? 'bg-indigo-50/90 text-indigo-700 font-medium dark:bg-indigo-500/15 dark:text-indigo-200'
                            : 'text-slate-700 hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-[#161f31]'
                        )}
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          {readable ? (
                            f.kind === 'SCRIPT' ? (
                              <FileCode2 className="h-3.5 w-3.5 shrink-0 text-indigo-500 dark:text-indigo-400" />
                            ) : (
                              <FileText className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                            )
                          ) : (
                            <Lock className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                          )}
                          <span className="font-mono truncate">{f.path}</span>
                          {f.path === v.entrypoint && (
                            <span className="rounded bg-indigo-100 dark:bg-indigo-500/25 px-1 py-0 text-[10px] font-semibold text-indigo-700 dark:text-indigo-200 shrink-0">
                              entry
                            </span>
                          )}
                          {f.kind === 'DATA' && (
                            <span className="rounded bg-slate-100 dark:bg-[#1e283d] px-1 py-0 text-[10px] font-medium text-slate-500 dark:text-slate-400 shrink-0">
                              DATA
                            </span>
                          )}
                        </div>
                        <span className="font-mono text-[11px] text-slate-400 tabular-nums shrink-0">
                          {fmtBytes(f.size)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </CardBody>
          </Card>

          {/* Экспортируемые операции и k6 inspect */}
          <Card>
            <CardHeader className="py-2">
              <span className="font-semibold text-xs uppercase tracking-wider text-slate-600 dark:text-slate-300 tabular-nums">
                Операции ({opQuery.trim() ? `${filteredOperations.length}/${allOperations.length}` : allOperations.length})
              </span>
              {v.inspectStatus && (
                <Badge
                  variant={
                    v.inspectStatus === 'OK'
                      ? 'success'
                      : v.inspectStatus === 'FAILED'
                        ? 'danger'
                        : 'default'
                  }
                  dot
                >
                  inspect: {v.inspectStatus}
                </Badge>
              )}
            </CardHeader>
            <CardBody className="space-y-3 p-3.5">
              {allOperations.length >= 10 && (
                <div className="relative">
                  <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-2 pointer-events-none" />
                  <Input
                    value={opQuery}
                    onChange={(e) => setOpQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape' && opQuery) {
                        e.preventDefault();
                        e.stopPropagation();
                        setOpQuery('');
                      }
                    }}
                    placeholder="Поиск операции…"
                    className="h-7 pl-7.5 pr-6 text-xs font-mono"
                  />
                  {opQuery && (
                    <button
                      type="button"
                      onClick={() => setOpQuery('')}
                      className="absolute right-2 top-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                      aria-label="Очистить поиск операции"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              )}

              <div className="flex flex-wrap gap-1.5 max-h-56 overflow-y-auto">
                {filteredOperations.map((op: any) => {
                  const isManual = op.origin === 'MANUAL';
                  return (
                    <span
                      key={op.name}
                      className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 dark:border-[#2d3a54] bg-slate-50 dark:bg-[#151d2c] px-2 py-0.5 text-xs font-mono text-slate-800 dark:text-slate-200"
                    >
                      <span>{op.name}</span>
                      <span
                        className={cn(
                          'rounded px-1 py-0 font-sans text-[10px]',
                          isManual
                            ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-200'
                            : 'bg-emerald-100/80 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300'
                        )}
                      >
                        {isManual ? 'вручн.' : 'авто'}
                      </span>
                      {isManual && canEdit && (
                        <button
                          type="button"
                          disabled={delOpMut.isPending && delOpMut.variables === op.name}
                          onClick={() => delOpMut.mutate(op.name)}
                          className="text-slate-400 hover:text-rose-600 disabled:opacity-40 cursor-pointer"
                          title="Удалить ручную операцию"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      )}
                    </span>
                  );
                })}
                {allOperations.length === 0 && (
                  <span className="text-xs text-slate-400">Экспортируемые операции не найдены</span>
                )}
                {allOperations.length > 0 && filteredOperations.length === 0 && (
                  <span className="text-xs text-slate-400">Нет операций по запросу «{opQuery.trim()}»</span>
                )}
              </div>

              {canEdit && (
                <div className="pt-2 border-t border-slate-100 dark:border-[#1e283c] space-y-1.5">
                  <form className="flex gap-1.5" onSubmit={handleAddOperationSubmit}>
                    <Input
                      value={newOp}
                      onChange={(e) => {
                        setNewOp(e.target.value);
                        if (opError) setOpError(null);
                      }}
                      placeholder="Функция JS (напр. login)"
                      className="h-7.5 text-xs font-mono"
                    />
                    <Button type="submit" variant="outline" size="xs" loading={addOpMut.isPending}>
                      <Plus className="h-3.5 w-3.5" />
                      Добавить
                    </Button>
                  </form>
                  {opError && <p className="text-[11px] text-rose-600 dark:text-rose-400">{opError}</p>}
                </div>
              )}

              {v.inspectError && (
                <pre className="rounded-lg border border-rose-200 bg-rose-50 dark:border-rose-500/35 dark:bg-rose-950/30 p-2.5 font-mono text-[11px] text-rose-800 dark:text-rose-200 whitespace-pre-wrap break-words m-0">
                  {v.inspectError}
                </pre>
              )}

              {v.inspectJson && (
                <div className="border-t border-slate-100 dark:border-[#1e283c] pt-2">
                  <div className="flex items-center justify-between">
                    <button
                      type="button"
                      onClick={() => setInspectOpen((x) => !x)}
                      className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white cursor-pointer"
                    >
                      {inspectOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                      <Terminal className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                      <span>Отчёт k6 inspect (JSON)</span>
                    </button>
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() => markCopied('inspect', v.inspectJson, 'JSON k6 inspect скопирован')}
                    >
                      {copiedTarget === 'inspect' ? (
                        <>
                          <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                          <span className="text-emerald-700 dark:text-emerald-300">Скопировано</span>
                        </>
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                    </Button>
                  </div>
                  {inspectOpen && (
                    <pre className="mt-2 rounded-lg bg-[#0d1117] text-slate-200 p-2.5 font-mono text-[11px] max-h-56 overflow-auto m-0">
                      {v.inspectJson}
                    </pre>
                  )}
                </div>
              )}

              {(v.comment || v.gitBranch) && (
                <div className="border-t border-slate-100 dark:border-[#1e283c] pt-2 space-y-1 text-xs text-slate-500 dark:text-slate-400">
                  {v.gitBranch && (
                    <div>
                      Ветка Git: <code className="font-mono text-slate-800 dark:text-slate-200">{v.gitBranch}</code>
                    </div>
                  )}
                  {v.comment && (
                    <div>
                      Комментарий: <span className="text-slate-800 dark:text-slate-200">{v.comment}</span>
                    </div>
                  )}
                </div>
              )}
            </CardBody>
          </Card>
        </div>

        {/* Просмотрщик кода (Read-only) */}
        <Card className="lg:col-span-8 overflow-hidden">
          <CardHeader className="py-2 bg-slate-50/70 dark:bg-[#151d2c]">
            <div className="flex items-center gap-2 min-w-0">
              <FileCode2 className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
              <code
                title={activePath || undefined}
                className="font-mono text-xs font-semibold text-slate-900 dark:text-slate-100 truncate"
              >
                {activePath || 'Просмотр файла'}
              </code>
              {activeFileObj && (
                <span className="text-[11px] font-mono text-slate-400 tabular-nums shrink-0">
                  {fmtBytes(activeFileObj.size)}
                </span>
              )}
              <Badge variant="neutral">Только чтение</Badge>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {canReadActiveFile && !isLargeFileGuarded && !fileContentIsError && fileContentData?.content != null && (
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => markCopied('code', String(fileContentData.content), 'Код файла скопирован')}
                >
                  {copiedTarget === 'code' ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                      <span className="text-emerald-700 dark:text-emerald-300">Скопировано</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      <span>Копировать</span>
                    </>
                  )}
                </Button>
              )}
              {canEdit && canReadActiveFile && !fileContentIsError && (
                <Link to={`/scripts/${script.id}/versions/${v.id}/edit?file=${encodeURIComponent(activePath)}`}>
                  <Button variant="outline" size="xs">
                    <Code2 className="h-3.5 w-3.5" />
                    Редактировать
                  </Button>
                </Link>
              )}
            </div>
          </CardHeader>

          <CardBody className="p-0">
            {v.hasFiles === false ? (
              <EmptyState
                title="Архив этой версии отсутствует на диске"
                description="Загрузите новую версию скрипта для просмотра и редактирования файлов."
              />
            ) : !activeFileObj ? (
              <EmptyState title="В этой версии нет файлов" />
            ) : !canReadActiveFile ? (
              <EmptyState
                title={`Бинарный файл (${activeFileObj.path})`}
                description="Предпросмотр доступен только для скриптов и текстовых файлов данных."
                action={
                  <a href={`/scripts/${script.id}/versions/${v.id}/download`} download>
                    <Button variant="outline" size="xs">
                      <Download className="h-3.5 w-3.5" />
                      Скачать ZIP-архив
                    </Button>
                  </a>
                }
              />
            ) : isLargeFileGuarded ? (
              <div className="p-8 flex flex-col items-center justify-center text-center space-y-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-amber-50 text-amber-600 dark:bg-amber-500/15 dark:text-amber-400">
                  <FileText className="h-5 w-5" />
                </div>
                <div className="space-y-1 max-w-md">
                  <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Крупный файл ({fmtBytes(activeFileObj.size)})
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                    Автоматическая подгрузка файлов крупнее 256 КБ отключена для экономии трафика и мгновенного отклика интерфейса.
                  </p>
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                  <Button
                    variant="outline"
                    size="xs"
                    loading={downloadingSingleFile}
                    onClick={() => void handleDownloadActiveFile()}
                  >
                    <Download className="h-3.5 w-3.5" />
                    Скачать файл
                  </Button>
                  <Button
                    variant="primary"
                    size="xs"
                    onClick={() =>
                      setForcedLargePaths((prev) => {
                        const next = new Set(prev);
                        next.add(activePath);
                        return next;
                      })
                    }
                  >
                    <Eye className="h-3.5 w-3.5" />
                    Загрузить предпросмотр всё равно
                  </Button>
                </div>
              </div>
            ) : fileContentLoading ? (
              <Spinner label="Чтение файла…" />
            ) : fileContentIsError ? (
              <EmptyState
                icon={<AlertTriangle className="h-5 w-5 text-amber-500" />}
                title={`Не удалось отобразить файл ${activePath}`}
                description={
                  (fileContentError as Error)?.message ||
                  'Файл недоступен или превышает лимит веб-просмотра. Скачайте ZIP-архив версии.'
                }
                action={
                  <div className="flex items-center gap-2">
                    <Button variant="outline" size="xs" onClick={() => void refetchFileContent()}>
                      <RefreshCw className="h-3.5 w-3.5" />
                      Повторить
                    </Button>
                    <a href={`/scripts/${script.id}/versions/${v.id}/download`} download>
                      <Button size="xs">
                        <Download className="h-3.5 w-3.5" />
                        Скачать ZIP-архив
                      </Button>
                    </a>
                  </div>
                }
              />
            ) : (
              <div
                ref={codeScrollRef}
                onScroll={isVirtualized ? handleCodeScroll : undefined}
                className="max-h-[70vh] overflow-auto bg-[#0d1117] py-2.5 font-mono text-xs leading-5 text-slate-200"
              >
                <div style={{ minWidth: 'max-content' }}>
                  {topSpacerHeight > 0 && <div style={{ height: `${topSpacerHeight}px` }} aria-hidden="true" />}
                  {codeLines.slice(startIdx, endIdx).map((line, offset) => {
                    const idx = startIdx + offset;
                    return (
                      <div key={idx} className="flex h-5 leading-5 hover:bg-white/[0.03]">
                        <span className="min-w-12 shrink-0 select-none pr-3 pl-2 text-right text-[11px] text-slate-600 tabular-nums">
                          {idx + 1}
                        </span>
                        <span className="whitespace-pre pr-4">{line || ' '}</span>
                      </div>
                    );
                  })}
                  {bottomSpacerHeight > 0 && <div style={{ height: `${bottomSpacerHeight}px` }} aria-hidden="true" />}
                </div>
              </div>
            )}
          </CardBody>
        </Card>
      </div>
    </div>
  );
}
