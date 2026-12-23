import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, apiUpload, getCsrf } from '@/lib/api';
import { Badge, Button, Input, Spinner } from '@/components/ui/primitives';
import { MonacoEditor } from '@/components/ui/MonacoEditor';
import { useConfirm } from '@/components/ui/ConfirmContext';
import { SCRIPT_EXAMPLES } from '@/data/scriptExamples';
import { confirmDiscardIfDirty, useUnsavedChangesGuard } from '@/hooks/useUnsavedChangesGuard';
import { cn, fmtBytes } from '@/lib/utils';
import { ScriptHead } from './ScriptHead';
import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  Bug,
  Check,
  ChevronDown,
  Copy,
  Download,
  FileCode2,
  FileText,
  Loader2,
  Lock,
  Save,
} from 'lucide-react';
import { toast } from 'sonner';

const EDITABLE_DATA_EXT = /\.(csv|json|txt|tsv|xml|ya?ml|proto|pem|crt|cer|key|avsc|sql|graphql|gql|md|env|properties)$/i;

function isEditableFile(f: any): boolean {
  if (!f) return false;
  return f.kind === 'SCRIPT' || (f.kind === 'DATA' && EDITABLE_DATA_EXT.test(String(f.path || '')));
}

function langForPath(p: string) {
  if (/\.json|\.avsc$/i.test(p)) return 'json';
  if (/\.xml$/i.test(p)) return 'xml';
  if (/\.ya?ml$/i.test(p)) return 'yaml';
  if (/\.sql$/i.test(p)) return 'sql';
  if (/\.md$/i.test(p)) return 'markdown';
  if (/\.(js|mjs|cjs|ts)$/i.test(p)) return 'javascript';
  return 'plaintext';
}

interface PendingEdit {
  scriptId: string;
  vid: string;
  path: string;
  text: string;
}

export function ScriptEditorPage() {
  const { id, vid } = useParams<{ id: string; vid: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const confirm = useConfirm();
  const confirmRef = useRef(confirm);
  confirmRef.current = confirm;
  const qc = useQueryClient();

  const [curVid, setCurVid] = useState<string>(vid || '');
  const [fileSourceVid, setFileSourceVid] = useState<string>(vid || '');
  const sessionVidRef = useRef<string | null>(null);
  const forkedFromVidRef = useRef<string | null>(null);
  const prevRouteIdRef = useRef<string | undefined>(id);
  const curVidRef = useRef<string>(vid || '');
  curVidRef.current = curVid;

  const effectiveVid = curVid || vid || '';

  const { data: verData, isLoading: verLoading } = useQuery({
    queryKey: ['script-version', id, effectiveVid],
    queryFn: () => apiFetch(`/api/v1/scripts/${id}/versions/${effectiveVid}`),
    enabled: !!id && !!effectiveVid,
    placeholderData: keepPreviousData,
  });

  const allFiles = useMemo<any[]>(() => verData?.version?.files || [], [verData?.version?.files]);
  const editableFiles = useMemo<any[]>(() => allFiles.filter(isEditableFile), [allFiles]);

  const activeFile = searchParams.get('file') || verData?.version?.entrypoint || editableFiles[0]?.path || '';

  const [code, setCode] = useState('');
  const [fileLoading, setFileLoading] = useState(true);
  const [verNumber, setVerNumber] = useState<number | null>(null);
  const [status, setStatus] = useState<'saved' | 'pending' | 'saving' | 'error'>('saved');
  const [savedTime, setSavedTime] = useState<string>('');
  const [warnMsg, setWarnMsg] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const [versionComment, setVersionComment] = useState('');
  const [manualSaving, setManualSaving] = useState(false);
  const [examplesOpen, setExamplesOpen] = useState(false);
  const [helperOpen, setHelperOpen] = useState(false);
  const examplesRef = useRef<HTMLDivElement | null>(null);
  const helperRef = useRef<HTMLDivElement | null>(null);

  const savedTextRef = useRef('');
  const latestTextRef = useRef('');
  const pendingEditRef = useRef<PendingEdit | null>(null);
  const activeFileRef = useRef(activeFile);
  const idRef = useRef(id);
  idRef.current = id;
  const savingRef = useRef(false);
  const queuedRef = useRef(false);
  const inFlightPromiseRef = useRef<Promise<void> | null>(null);
  const unmountedRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  activeFileRef.current = activeFile;

  useEffect(() => {
    if (!examplesOpen && !helperOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (examplesOpen && examplesRef.current && !examplesRef.current.contains(e.target as Node)) {
        setExamplesOpen(false);
      }
      if (helperOpen && helperRef.current && !helperRef.current.contains(e.target as Node)) {
        setHelperOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setExamplesOpen(false);
        setHelperOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [examplesOpen, helperOpen]);

  const flushSave = useCallback(async (): Promise<boolean> => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    while (inFlightPromiseRef.current) {
      queuedRef.current = true;
      try {
        await inFlightPromiseRef.current;
      } catch {
        break;
      }
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    }

    const pending = pendingEditRef.current;
    if (!pending || !pending.scriptId || !pending.vid || !pending.path) {
      return pendingEditRef.current === null;
    }

    const targetScriptId = pending.scriptId;
    const targetPath = pending.path;
    const targetText = pending.text;
    const targetVid =
      targetScriptId === idRef.current &&
      pending.vid === forkedFromVidRef.current &&
      sessionVidRef.current !== null
        ? sessionVidRef.current
        : pending.vid;

    const runSingleSave = async () => {
      savingRef.current = true;
      queuedRef.current = false;
      if (!unmountedRef.current) {
        setStatus('saving');
        setErrMsg(null);
      }

      const inPlace =
        targetScriptId === idRef.current &&
        sessionVidRef.current !== null &&
        targetVid === sessionVidRef.current;
      try {
        const res = await apiFetch(`/api/v1/scripts/${targetScriptId}/versions/${targetVid}/autosave`, {
          method: 'POST',
          body: { file: targetPath, content: targetText, inPlace },
        });
        const nextVid = String(res.versionId);
        if (targetScriptId === idRef.current) {
          if (nextVid !== targetVid) {
            forkedFromVidRef.current = targetVid;
            sessionVidRef.current = nextVid;
            curVidRef.current = nextVid;
            if (
              pendingEditRef.current &&
              pendingEditRef.current.scriptId === targetScriptId &&
              pendingEditRef.current.vid === targetVid
            ) {
              pendingEditRef.current = { ...pendingEditRef.current, vid: nextVid };
            }
            if (!unmountedRef.current) {
              setCurVid(nextVid);
              if (res.versionNumber != null) setVerNumber(res.versionNumber);
              const currentOpenPath = activeFileRef.current || targetPath;
              navigate(
                `/scripts/${targetScriptId}/versions/${nextVid}/edit${
                  currentOpenPath ? `?file=${encodeURIComponent(currentOpenPath)}` : ''
                }`,
                { replace: true }
              );
            }
          } else if (sessionVidRef.current === null) {
            sessionVidRef.current = nextVid;
          }
        }

        if (!unmountedRef.current && targetScriptId === idRef.current) {
          if (res.valid === false && res.invalidReason) {
            setWarnMsg(res.invalidReason);
          } else {
            setWarnMsg(null);
          }
        }

        if (
          pendingEditRef.current &&
          pendingEditRef.current.scriptId === targetScriptId &&
          pendingEditRef.current.path === targetPath &&
          pendingEditRef.current.text === targetText
        ) {
          pendingEditRef.current = null;
        }

        if (targetScriptId === idRef.current && activeFileRef.current === targetPath) {
          savedTextRef.current = targetText;
        }
        if (!unmountedRef.current && pendingEditRef.current === null) {
          setSavedTime(
            new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
          );
          setStatus('saved');
        }
      } catch (err: any) {
        if (!unmountedRef.current) {
          setStatus('error');
          setErrMsg(err?.message || 'Ошибка автосохранения');
        }
        throw err;
      } finally {
        savingRef.current = false;
        qc.invalidateQueries({ queryKey: ['script-load', targetScriptId] });
        qc.invalidateQueries({ queryKey: ['script', targetScriptId] });
        qc.invalidateQueries({ queryKey: ['script-version', targetScriptId] });
        qc.invalidateQueries({ queryKey: ['scripts'] });
        qc.invalidateQueries({ queryKey: ['script-run-init', targetScriptId] });
      }
    };

    let hadError = false;
    const p = runSingleSave().catch(() => {
      hadError = true;
    });
    inFlightPromiseRef.current = p;
    await p;
    if (inFlightPromiseRef.current === p) {
      inFlightPromiseRef.current = null;
    }

    if (!hadError && !unmountedRef.current && (queuedRef.current || pendingEditRef.current !== null)) {
      queuedRef.current = false;
      return flushSave();
    }
    return pendingEditRef.current === null;
  }, [navigate, qc]);

  const flushSaveRef = useRef(flushSave);
  flushSaveRef.current = flushSave;

  const confirmDiscardFailedAutosave = useCallback(async (): Promise<boolean> => {
    const discard = await confirmDiscardIfDirty(true, confirmRef.current, {
      title: 'Изменения не сохранены на сервере',
      message: 'Автосохранение завершилось с ошибкой. Покинуть файл и потерять несохранённые правки?',
    });
    if (discard) {
      pendingEditRef.current = null;
      setErrMsg(null);
      setStatus('saved');
      return true;
    }
    return false;
  }, []);

  const isDirty = status === 'pending' || status === 'saving' || status === 'error';
  useUnsavedChangesGuard(isDirty, {
    onBeforeNavigate: async () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (await flushSaveRef.current()) {
        return true;
      }
      return confirmDiscardFailedAutosave();
    },
  });

  // Синхронизация vid и id из URL
  useEffect(() => {
    const nextVid = vid || '';
    const scriptChanged = prevRouteIdRef.current !== id;
    prevRouteIdRef.current = id;
    if (scriptChanged) {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (pendingEditRef.current) {
        void flushSaveRef.current();
      }
      sessionVidRef.current = null;
      forkedFromVidRef.current = null;
      curVidRef.current = nextVid;
      setCurVid(nextVid);
      setVerNumber(null);
      setFileSourceVid(nextVid);
      return;
    }
    if (nextVid && nextVid !== curVidRef.current) {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (pendingEditRef.current && nextVid !== sessionVidRef.current) {
        void flushSaveRef.current();
      }
      curVidRef.current = nextVid;
      setCurVid(nextVid);
      if (nextVid !== sessionVidRef.current) {
        sessionVidRef.current = null;
        forkedFromVidRef.current = null;
        setVerNumber(null);
        setFileSourceVid(nextVid);
      }
    }
  }, [id, vid]);

  useEffect(() => {
    if (verData?.version?.number != null && String(verData?.version?.id ?? '') === String(effectiveVid)) {
      setVerNumber(verData.version.number);
    }
  }, [verData, effectiveVid]);

  // Загрузка содержимого выбранного файла
  useEffect(() => {
    const requestedVid = curVidRef.current || fileSourceVid;
    if (!id || !requestedVid || !activeFile) return;
    let cancelled = false;
    setFileLoading(true);

    void (async () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (pendingEditRef.current) {
        try {
          await flushSaveRef.current();
        } catch {
          // ошибка уже отражена в статусе
        }
      } else if (inFlightPromiseRef.current) {
        try {
          await inFlightPromiseRef.current;
        } catch {
          // ignore
        }
      }
      if (cancelled) return;
      const targetVid = curVidRef.current || requestedVid;
      try {
        const res = await apiFetch(
          `/api/v1/scripts/${id}/versions/${targetVid}/file?path=${encodeURIComponent(activeFile)}`
        );
        if (cancelled) return;
        const txt = res.content ?? '';
        savedTextRef.current = txt;
        latestTextRef.current = txt;
        setCode(txt);
        if (!pendingEditRef.current) {
          setStatus('saved');
        }
      } catch (err: any) {
        if (!cancelled) toast.error(err.message);
      } finally {
        if (!cancelled) setFileLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [id, fileSourceVid, activeFile]);

  // Flush при скрытии вкладки и keepalive при pagehide
  useEffect(() => {
    unmountedRef.current = false;
    const sendKeepalive = () => {
      const pending = pendingEditRef.current;
      if (!pending || !pending.scriptId || !pending.vid || !pending.path) return;
      const targetVid =
        pending.scriptId === idRef.current &&
        pending.vid === forkedFromVidRef.current &&
        sessionVidRef.current !== null
          ? sessionVidRef.current
          : pending.vid;
      const inPlace =
        pending.scriptId === idRef.current &&
        sessionVidRef.current !== null &&
        targetVid === sessionVidRef.current;
      const bodyStr = JSON.stringify({ file: pending.path, content: pending.text, inPlace });
      const byteLen = new TextEncoder().encode(bodyStr).length;
      if (byteLen >= 60 * 1024) return;
      const { token, header } = getCsrf();
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };
      if (token) headers[header] = token;
      fetch(`/api/v1/scripts/${pending.scriptId}/versions/${targetVid}/autosave`, {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: bodyStr,
        keepalive: true,
      }).catch(() => {});
    };
    const onVis = () => {
      if (document.visibilityState === 'hidden') {
        void flushSaveRef.current();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('pagehide', sendKeepalive);
    return () => {
      unmountedRef.current = true;
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('pagehide', sendKeepalive);
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (pendingEditRef.current) {
        void flushSaveRef.current();
      }
    };
  }, []);

  const handleCodeChange = (next: string) => {
    setCode(next);
    latestTextRef.current = next;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (next === savedTextRef.current) {
      if (
        pendingEditRef.current &&
        pendingEditRef.current.scriptId === (id || '') &&
        pendingEditRef.current.path === activeFile
      ) {
        pendingEditRef.current = null;
      }
      if (!savingRef.current && !pendingEditRef.current) setStatus('saved');
      return;
    }
    pendingEditRef.current = {
      scriptId: id || '',
      vid: curVidRef.current || effectiveVid,
      path: activeFile,
      text: next,
    };
    if (!savingRef.current) setStatus('pending');
    timerRef.current = setTimeout(() => {
      void flushSave();
    }, 700);
  };

  const handleSwitchFile = async (nextPath: string) => {
    if (nextPath === activeFile) return;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (!(await flushSave())) {
      const discard = await confirmDiscardFailedAutosave();
      if (!discard) return;
    }
    setSearchParams({ file: nextPath }, { replace: true });
  };

  const handleBackToVersion = async () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (!(await flushSave())) {
      const discard = await confirmDiscardFailedAutosave();
      if (!discard) return;
    }
    navigate(`/scripts/${id}/versions/${curVidRef.current}`);
  };

  const handleOpenSandbox = async () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (!(await flushSave())) {
      const discard = await confirmDiscardFailedAutosave();
      if (!discard) return;
    }
    navigate(`/sandbox?script=${id}`);
  };

  const handleSaveNewVersion = async () => {
    if (!id || !activeFile) return;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    while (inFlightPromiseRef.current) {
      try {
        await inFlightPromiseRef.current;
      } catch {
        break;
      }
    }

    const currentVid = curVidRef.current || effectiveVid;
    const currentText = latestTextRef.current;
    const trimmedComment = versionComment.trim();
    const canUploadSingleFileWithComment =
      trimmedComment.length > 0 && allFiles.length <= 1 && !activeFile.includes('/');

    setManualSaving(true);
    setErrMsg(null);
    pendingEditRef.current = null;
    try {
      if (canUploadSingleFileWithComment) {
        const fd = new FormData();
        fd.append('file', new File([currentText], activeFile, { type: 'text/plain' }));
        fd.append('entrypoint', verData?.version?.entrypoint || activeFile);
        fd.append('comment', trimmedComment);
        const res = await apiUpload(`/api/v1/scripts/${id}/versions`, fd);
        const nextVid = String(res.version.id);
        forkedFromVidRef.current = currentVid;
        sessionVidRef.current = nextVid;
        curVidRef.current = nextVid;
        savedTextRef.current = currentText;
        setCurVid(nextVid);
        if (res.version.number != null) setVerNumber(res.version.number);
        setVersionComment('');
        setSavedTime(
          new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
        );
        setStatus('saved');
        navigate(`/scripts/${id}/versions/${nextVid}/edit?file=${encodeURIComponent(activeFile)}`, {
          replace: true,
        });
        toast.success(`Сохранена версия v${res.version.number}`);
      } else {
        const res = await apiFetch(`/api/v1/scripts/${id}/versions/${currentVid}/autosave`, {
          method: 'POST',
          body: { file: activeFile, content: currentText, inPlace: false },
        });
        const nextVid = String(res.versionId);
        forkedFromVidRef.current = currentVid;
        sessionVidRef.current = nextVid;
        curVidRef.current = nextVid;
        savedTextRef.current = currentText;
        setCurVid(nextVid);
        if (res.versionNumber != null) setVerNumber(res.versionNumber);
        setVersionComment('');
        setWarnMsg(res.valid === false && res.invalidReason ? res.invalidReason : null);
        setSavedTime(
          new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
        );
        setStatus('saved');
        navigate(`/scripts/${id}/versions/${nextVid}/edit?file=${encodeURIComponent(activeFile)}`, {
          replace: true,
        });
        toast.success(res.versionNumber != null ? `Сохранена версия v${res.versionNumber}` : 'Сохранена новая версия');
      }
      qc.invalidateQueries({ queryKey: ['script-load', id] });
      qc.invalidateQueries({ queryKey: ['script', id] });
      qc.invalidateQueries({ queryKey: ['script-version', id] });
      qc.invalidateQueries({ queryKey: ['scripts'] });
      qc.invalidateQueries({ queryKey: ['script-run-init', id] });
    } catch (err: any) {
      setStatus('error');
      setErrMsg(err?.message || 'Не удалось сохранить новую версию');
      toast.error(err?.message || 'Не удалось сохранить новую версию');
    } finally {
      setManualSaving(false);
    }
  };

  const handleApplyExample = async (exId: string) => {
    setExamplesOpen(false);
    const ex = SCRIPT_EXAMPLES.find((item) => item.id === exId);
    if (!ex) return;
    const templateCode = ex.files[ex.entrypoint] || Object.values(ex.files)[0] || '';
    if (latestTextRef.current.trim().length > 0) {
      const ok = await confirm({
        title: `Заменить содержимое ${activeFile}?`,
        message: `Текущий код файла «${activeFile}» будет заменён шаблоном «${ex.title}».`,
        confirmText: 'Заменить код',
        variant: 'warning',
      });
      if (!ok) return;
    }
    handleCodeChange(templateCode);
  };

  if (verLoading && !verData) return <Spinner label="Загрузка редактора…" />;
  if (!verData) return <Spinner label="Загрузка редактора…" />;

  const displayVersionNumber = verNumber ?? verData.version.number;

  return (
    <div className="space-y-2.5">
      <ScriptHead script={verData.script} />

      {/* Компактная однострочная IDE-панель */}
      <div className="rounded-xl border border-slate-200/95 bg-white dark:border-[#232e44] dark:bg-[#111723] px-3 py-1.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Button variant="ghost" size="xs" onClick={handleBackToVersion} title="К инспекции версии">
            <ArrowLeft className="h-3.5 w-3.5" />
            <span className="font-mono">v{displayVersionNumber}</span>
          </Button>
          <span className="text-slate-300 dark:text-slate-700">|</span>
          <code className="font-mono text-xs font-semibold text-indigo-600 dark:text-indigo-400 truncate max-w-[220px]">
            {activeFile}
          </code>

          {status === 'saving' && (
            <Badge variant="info">
              <Loader2 className="h-3 w-3 animate-spin" />
              Сохранение…
            </Badge>
          )}
          {status === 'pending' && <Badge variant="warning">Изменено</Badge>}
          {status === 'saved' && (
            <Badge variant="success">
              <Check className="h-3 w-3" />
              {savedTime ? savedTime : 'Сохранено'}
            </Badge>
          )}
          {status === 'error' && (
            <Badge variant="danger">
              <AlertTriangle className="h-3 w-3" />
              Ошибка
            </Badge>
          )}

          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            title="Скопировать код текущего файла"
            onClick={() => {
              navigator.clipboard?.writeText(latestTextRef.current);
              toast.success('Код скопирован');
            }}
          >
            <Copy className="h-3.5 w-3.5" />
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {/* Выпадающее меню шаблонов */}
          <div className="relative" ref={examplesRef}>
            <Button
              variant="ghost"
              size="xs"
              onClick={() => {
                setExamplesOpen((v) => !v);
                setHelperOpen(false);
              }}
            >
              <BookOpen className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
              <span className="hidden sm:inline">Примеры</span>
              <ChevronDown className="h-3 w-3 text-slate-400" />
            </Button>
            {examplesOpen && (
              <div className="absolute right-0 mt-1.5 w-72 rounded-xl border border-slate-200 bg-white py-1 shadow-lg z-30 dark:border-[#2a3650] dark:bg-[#131a28]">
                <div className="px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400 border-b border-slate-100 dark:border-[#222d43]">
                  Вставить шаблон сценария
                </div>
                {SCRIPT_EXAMPLES.map((ex) => (
                  <button
                    key={ex.id}
                    type="button"
                    onClick={() => void handleApplyExample(ex.id)}
                    className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#1c263a] cursor-pointer"
                  >
                    <span className="truncate font-medium">{ex.title}</span>
                    <Badge variant={ex.badgeVariant} className="shrink-0">
                      {ex.protocol}
                    </Badge>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Помощник admin.js */}
          <div className="relative" ref={helperRef}>
            <Button
              variant="ghost"
              size="xs"
              onClick={() => {
                setHelperOpen((v) => !v);
                setExamplesOpen(false);
              }}
              className="font-mono"
            >
              <span>admin.js</span>
              <ChevronDown className="h-3 w-3 text-slate-400" />
            </Button>
            {helperOpen && (
              <div className="absolute right-0 mt-1.5 w-64 rounded-xl border border-slate-200 bg-white py-1 shadow-lg z-30 dark:border-[#2a3650] dark:bg-[#131a28]">
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard?.writeText("import * as admin from './__admin/admin.js';");
                    setHelperOpen(false);
                    toast.success('Строка импорта admin.js скопирована');
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#1c263a] cursor-pointer"
                >
                  <Copy className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
                  <div>
                    <div className="font-medium">Скопировать import</div>
                    <div className="text-[11px] font-mono text-slate-400">./__admin/admin.js</div>
                  </div>
                </button>
                <a
                  href="/api/v1/scripts/admin-helper"
                  download="admin.js"
                  onClick={() => setHelperOpen(false)}
                  className="flex w-full items-center gap-2 px-3 py-2 text-xs text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#1c263a]"
                >
                  <Download className="h-3.5 w-3.5 text-slate-500 dark:text-slate-400 shrink-0" />
                  <div>
                    <div className="font-medium">Скачать admin.js</div>
                    <div className="text-[11px] text-slate-400">для локальной IDE</div>
                  </div>
                </a>
              </div>
            )}
          </div>

          <Input
            value={versionComment}
            onChange={(e) => setVersionComment(e.target.value)}
            disabled={allFiles.length > 1 || activeFile.includes('/')}
            title={
              allFiles.length > 1 || activeFile.includes('/')
                ? 'Для многофайловых проектов сохраняется полный снимок архива'
                : 'Комментарий к новой версии'
            }
            placeholder={
              allFiles.length > 1 || activeFile.includes('/') ? 'Снимок архива…' : 'Комментарий к версии…'
            }
            className="h-7 w-40 sm:w-48 text-xs"
          />

          <Button
            variant="primary"
            size="xs"
            loading={manualSaving}
            disabled={fileLoading}
            onClick={() => void handleSaveNewVersion()}
          >
            <Save className="h-3.5 w-3.5" />
            Сохранить новую версию
          </Button>

          <Button variant="outline" size="xs" onClick={() => void handleOpenSandbox()}>
            <Bug className="h-3.5 w-3.5" />
            <span className="hidden lg:inline">Отладить в песочнице</span>
          </Button>
        </div>
      </div>

      {errMsg && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 dark:border-rose-500/35 dark:bg-rose-950/30 px-3 py-1.5 text-xs text-rose-700 dark:text-rose-200">
          {errMsg}
        </div>
      )}
      {warnMsg && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 dark:border-amber-500/35 dark:bg-amber-950/30 px-3 py-1.5 text-xs text-amber-800 dark:text-amber-200">
          {warnMsg}
        </div>
      )}

      {/* IDE Workspace: дерево файлов + Monaco Editor на максимальную высоту */}
      <div className="rounded-xl border border-slate-200/95 dark:border-[#232e44] bg-white dark:bg-[#111723] overflow-hidden flex flex-col md:flex-row">
        <aside className="w-full md:w-52 lg:w-56 shrink-0 border-b md:border-b-0 md:border-r border-slate-200 dark:border-[#232e44] bg-slate-50/70 dark:bg-[#0d1320] flex flex-col">
          <div className="flex items-center justify-between px-3 py-2 border-b border-slate-200/80 dark:border-[#1e283c]">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Файлы ({allFiles.length || editableFiles.length})
            </span>
            {verData.version.hasFiles !== false && (
              <a
                href={`/scripts/${id}/versions/${effectiveVid}/download`}
                title="Скачать ZIP-архив версии"
                className="text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400"
              >
                <Download className="h-3.5 w-3.5" />
              </a>
            )}
          </div>

          <div className="flex-1 overflow-y-auto max-h-40 md:max-h-[calc(100vh-240px)] divide-y divide-slate-100 dark:divide-[#172033]">
            {(allFiles.length > 0 ? allFiles : editableFiles).map((f) => {
              const editable = isEditableFile(f);
              const isSelected = f.path === activeFile;
              if (!editable) {
                return (
                  <div
                    key={f.path}
                    title={`Бинарный файл (${fmtBytes(f.size)})`}
                    className="flex items-center justify-between gap-1.5 px-3 py-1.5 text-xs text-slate-400 dark:text-slate-500 opacity-60"
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <Lock className="h-3 w-3 shrink-0" />
                      <span className="font-mono truncate">{f.path}</span>
                    </div>
                    <span className="text-[10px] font-mono shrink-0">BIN</span>
                  </div>
                );
              }
              return (
                <button
                  key={f.path}
                  type="button"
                  onClick={() => void handleSwitchFile(f.path)}
                  className={cn(
                    'w-full flex items-center justify-between gap-1.5 px-3 py-2 text-left text-xs transition-colors cursor-pointer',
                    isSelected
                      ? 'bg-indigo-50 text-indigo-700 font-medium dark:bg-indigo-500/18 dark:text-indigo-200'
                      : 'text-slate-700 hover:bg-slate-100/80 dark:text-slate-300 dark:hover:bg-[#161f31]'
                  )}
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    {f.kind === 'DATA' ? (
                      <FileText className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                    ) : (
                      <FileCode2 className="h-3.5 w-3.5 shrink-0 text-indigo-500 dark:text-indigo-400" />
                    )}
                    <span className="font-mono truncate">{f.path}</span>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {f.path === verData.version.entrypoint && (
                      <span className="rounded bg-indigo-100 dark:bg-indigo-500/25 px-1 py-0 text-[10px] font-semibold text-indigo-700 dark:text-indigo-200">
                        entry
                      </span>
                    )}
                    {f.kind === 'DATA' && (
                      <span className="rounded bg-slate-200/70 dark:bg-[#1e283d] px-1 py-0 text-[10px] text-slate-600 dark:text-slate-300">
                        DATA
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>

          <div className="hidden md:block px-3 py-1.5 border-t border-slate-200/80 dark:border-[#1e283c] text-[11px] text-slate-400 dark:text-slate-500">
            Автосохранение · Ctrl+S
          </div>
        </aside>

        <div className="flex-1 min-w-0">
          {fileLoading ? (
            <div className="flex items-center justify-center h-[calc(100vh-195px)] min-h-[420px]">
              <Spinner label="Чтение файла…" />
            </div>
          ) : (
            <MonacoEditor
              value={code}
              onChange={handleCodeChange}
              language={langForPath(activeFile)}
              height="calc(100vh - 195px)"
              onSaveShortcut={() => void flushSave()}
            />
          )}
        </div>
      </div>
    </div>
  );
}
