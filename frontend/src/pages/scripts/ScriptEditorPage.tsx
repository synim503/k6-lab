import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, apiUpload, getCsrf } from '@/lib/api';
import { Badge, Button, Card, EmptyState, Input, openModalStack, Spinner, StatusDot } from '@/components/ui/primitives';
import { MonacoEditor } from '@/components/ui/MonacoEditor';
import { useConfirm } from '@/components/ui/ConfirmContext';
import { useAuth } from '@/context/AuthContext';
import { SCRIPT_EXAMPLES } from '@/data/scriptExamples';
import { confirmDiscardIfDirty, useUnsavedChangesGuard } from '@/hooks/useUnsavedChangesGuard';
import { cn, copyToClipboard, fmtBytes } from '@/lib/utils';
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
  RefreshCw,
  Save,
  Search,
  X,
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

type CopiedKind = 'code' | 'import' | null;

export function ScriptEditorPage() {
  const { id, vid } = useParams<{ id: string; vid: string }>();
  const { canEdit } = useAuth();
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

  const {
    data: verData,
    isLoading: verLoading,
    isError: verIsError,
    error: verError,
    refetch: refetchVer,
  } = useQuery({
    queryKey: ['script-version', id, effectiveVid],
    queryFn: () => apiFetch(`/api/v1/scripts/${id}/versions/${effectiveVid}`),
    enabled: !!id && !!effectiveVid,
    placeholderData: keepPreviousData,
  });

  const allFiles = useMemo<any[]>(() => verData?.version?.files || [], [verData?.version?.files]);
  const editableFiles = useMemo<any[]>(() => allFiles.filter(isEditableFile), [allFiles]);
  const treeFiles = useMemo<any[]>(
    () => (allFiles.length > 0 ? allFiles : editableFiles),
    [allFiles, editableFiles]
  );

  const activeFile = searchParams.get('file') || verData?.version?.entrypoint || editableFiles[0]?.path || '';

  const [fileQuery, setFileQuery] = useState('');
  const [fileReloadNonce, setFileReloadNonce] = useState(0);
  const [fileReadError, setFileReadError] = useState<string | null>(null);
  const [modifiedPaths, setModifiedPaths] = useState<Set<string>>(new Set());
  const initialSessionTextsRef = useRef<Map<string, string>>(new Map());
  const fileFilterRef = useRef<HTMLInputElement | null>(null);

  const filteredTreeFiles = useMemo(() => {
    const term = fileQuery.trim().toLowerCase();
    if (!term) return treeFiles;
    return treeFiles.filter((f) => String(f.path || '').toLowerCase().includes(term));
  }, [treeFiles, fileQuery]);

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
  const [copiedKind, setCopiedKind] = useState<CopiedKind>(null);
  const examplesRef = useRef<HTMLDivElement | null>(null);
  const helperRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastShortcutAtRef = useRef<number>(0);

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
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const markCopied = (kind: Exclude<CopiedKind, null>, text: string, toastMsg: string) => {
    void copyToClipboard(text).then((ok) => {
      if (!ok) {
        toast.error('Не удалось скопировать в буфер обмена');
        return;
      }
      setCopiedKind(kind);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedKind(null), 1800);
      toast.success(toastMsg);
    });
  };

  const syncModifiedPath = useCallback((filePath: string, currentText: string) => {
    if (!filePath) return;
    const baseText = initialSessionTextsRef.current.get(filePath);
    setModifiedPaths((prev) => {
      const differs = baseText !== undefined ? currentText !== baseText : true;
      if (differs && prev.has(filePath)) return prev;
      if (!differs && !prev.has(filePath)) return prev;
      const next = new Set(prev);
      if (differs) next.add(filePath);
      else next.delete(filePath);
      return next;
    });
  }, []);

  // Закрытие поповеров Примеры ▾ и admin.js ▾ по Escape (в capture-фазе, даже если фокус внутри Monaco) и клику снаружи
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
      if (e.key === 'Escape' && openModalStack.length === 0) {
        e.preventDefault();
        e.stopPropagation();
        setExamplesOpen(false);
        setHelperOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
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
          syncModifiedPath(targetPath, targetText);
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
  }, [navigate, qc, syncModifiedPath]);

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
      initialSessionTextsRef.current.clear();
      setModifiedPaths(new Set());
      setFileQuery('');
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
        initialSessionTextsRef.current.clear();
        setModifiedPaths(new Set());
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
    setFileReadError(null);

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
        if (!initialSessionTextsRef.current.has(activeFile)) {
          initialSessionTextsRef.current.set(activeFile, txt);
        }
        savedTextRef.current = txt;
        latestTextRef.current = txt;
        setCode(txt);
        setFileReadError(null);
        if (!pendingEditRef.current) {
          setStatus('saved');
        }
      } catch (err: any) {
        if (!cancelled) {
          const msg = err?.message || `Не удалось открыть файл ${activeFile}`;
          setFileReadError(msg);
          toast.error(msg);
        }
      } finally {
        if (!cancelled) setFileLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [id, fileSourceVid, activeFile, fileReloadNonce]);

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
    if (fileReadError) return;
    setCode(next);
    latestTextRef.current = next;
    syncModifiedPath(activeFile, next);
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

  const handleSaveNewVersion = useCallback(async () => {
    if (!id || !activeFile || !canEdit || fileLoading || fileReadError) return;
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
        initialSessionTextsRef.current.set(activeFile, currentText);
        setModifiedPaths(new Set());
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
        initialSessionTextsRef.current.set(activeFile, currentText);
        setModifiedPaths(new Set());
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
  }, [
    id,
    activeFile,
    canEdit,
    fileLoading,
    fileReadError,
    effectiveVid,
    versionComment,
    allFiles.length,
    verData?.version?.entrypoint,
    navigate,
    qc,
  ]);

  // Единый обработчик Ctrl+S / Cmd+S на всей странице редактора (никогда не открывает "Сохранить веб-страницу как…")
  const triggerKeyboardSave = useCallback(
    async (forceNewVersion = false) => {
      const now = Date.now();
      if (now - lastShortcutAtRef.current < 150) return;
      lastShortcutAtRef.current = now;

      if (!canEdit || fileLoading || manualSaving || fileReadError) return;

      if (forceNewVersion || versionComment.trim().length > 0) {
        await handleSaveNewVersion();
        return;
      }

      const hasUnsavedChanges =
        pendingEditRef.current !== null ||
        latestTextRef.current !== savedTextRef.current ||
        status === 'pending' ||
        status === 'error';

      if (hasUnsavedChanges) {
        if (!pendingEditRef.current && id && activeFile && latestTextRef.current !== savedTextRef.current) {
          pendingEditRef.current = {
            scriptId: id,
            vid: curVidRef.current || effectiveVid,
            path: activeFile,
            text: latestTextRef.current,
          };
        }
        const ok = await flushSave();
        if (ok) {
          const vNum = verNumber ?? verData?.version?.number;
          toast.success(vNum != null ? `Изменения сохранены (v${vNum})` : 'Изменения сохранены', {
            id: 'script-editor-save',
          });
        }
      } else {
        const vNum = verNumber ?? verData?.version?.number;
        toast.info(
          vNum != null
            ? `Все изменения уже сохранены в v${vNum} (Ctrl+Shift+S — создать новую версию)`
            : 'Все изменения уже сохранены',
          { id: 'script-editor-save' }
        );
      }
    },
    [
      canEdit,
      fileLoading,
      manualSaving,
      fileReadError,
      versionComment,
      handleSaveNewVersion,
      status,
      id,
      activeFile,
      effectiveVid,
      flushSave,
      verNumber,
      verData?.version?.number,
    ]
  );

  const triggerKeyboardSaveRef = useRef(triggerKeyboardSave);
  triggerKeyboardSaveRef.current = triggerKeyboardSave;

  useEffect(() => {
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if (openModalStack.length > 0) return;
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        (e.code === 'KeyS' || e.key === 's' || e.key === 'S' || e.key === 'ы' || e.key === 'Ы')
      ) {
        e.preventDefault();
        e.stopPropagation();
        void triggerKeyboardSaveRef.current(e.shiftKey);
      }
    };
    window.addEventListener('keydown', onGlobalKeyDown, true);
    return () => window.removeEventListener('keydown', onGlobalKeyDown, true);
  }, []);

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

  if (verIsError && !verData) {
    return (
      <Card>
        <EmptyState
          icon={<AlertTriangle className="h-5 w-5 text-rose-500" />}
          title="Не удалось загрузить редактор версии"
          description={(verError as Error)?.message || 'Версия не найдена или сервер временно недоступен.'}
          action={
            <div className="flex items-center gap-2">
              <Link to={id ? `/scripts/${id}` : '/scripts'}>
                <Button variant="outline" size="sm">
                  <ArrowLeft className="h-3.5 w-3.5" />
                  К скрипту
                </Button>
              </Link>
              <Button size="sm" onClick={() => void refetchVer()}>
                <RefreshCw className="h-3.5 w-3.5" />
                Повторить
              </Button>
            </div>
          }
        />
      </Card>
    );
  }

  if (!verData) return <Spinner label="Загрузка редактора…" />;

  const displayVersionNumber = verNumber ?? verData.version.number;
  const isSingleRootFile = allFiles.length <= 1 && !activeFile.includes('/');
  const modifiedCount = modifiedPaths.size;

  return (
    <div className="space-y-2.5">
      <ScriptHead script={verData.script} />

      {/* Компактная однострочная IDE-панель */}
      <div className="rounded-xl border border-slate-200/95 bg-white dark:border-[#232e44] dark:bg-[#111723] px-3 py-1.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Button variant="ghost" size="xs" onClick={handleBackToVersion} title="К инспекции версии">
            <ArrowLeft className="h-3.5 w-3.5" />
            <span className="font-mono tabular-nums">v{displayVersionNumber}</span>
          </Button>
          <span className="text-slate-300 dark:text-slate-700">|</span>
          <code
            title={activeFile}
            className="font-mono text-xs font-semibold text-indigo-600 dark:text-indigo-400 truncate max-w-[240px]"
          >
            {activeFile}
          </code>

          {status === 'saving' && (
            <Badge variant="info">
              <Loader2 className="h-3 w-3 animate-spin" />
              Сохранение…
            </Badge>
          )}
          {status === 'pending' && <Badge variant="warning">Изменено</Badge>}
          {status === 'saved' && !fileReadError && (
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

          {!fileReadError && (
            <Button
              variant="ghost"
              size="xs"
              title="Скопировать код текущего файла"
              onClick={() => markCopied('code', latestTextRef.current, `Код ${activeFile} скопирован`)}
            >
              {copiedKind === 'code' ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                  <span className="text-emerald-700 dark:text-emerald-300">Скопировано</span>
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" />
                  <span className="hidden xl:inline">Копировать</span>
                </>
              )}
            </Button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {/* Выпадающее меню шаблонов */}
          <div className="relative" ref={examplesRef}>
            <Button
              variant="ghost"
              size="xs"
              aria-haspopup="menu"
              aria-expanded={examplesOpen}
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
              <div
                role="menu"
                className="absolute right-0 mt-1.5 w-72 rounded-xl border border-slate-200 bg-white py-1 shadow-lg z-30 dark:border-[#2a3650] dark:bg-[#131a28]"
              >
                <div className="px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400 border-b border-slate-100 dark:border-[#222d43]">
                  Вставить шаблон сценария
                </div>
                {SCRIPT_EXAMPLES.map((ex) => (
                  <button
                    key={ex.id}
                    type="button"
                    role="menuitem"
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
              aria-haspopup="menu"
              aria-expanded={helperOpen}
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
              <div
                role="menu"
                className="absolute right-0 mt-1.5 w-64 rounded-xl border border-slate-200 bg-white py-1 shadow-lg z-30 dark:border-[#2a3650] dark:bg-[#131a28]"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    markCopied(
                      'import',
                      "import * as admin from './__admin/admin.js';",
                      'Строка импорта admin.js скопирована'
                    );
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#1c263a] cursor-pointer"
                >
                  {copiedKind === 'import' ? (
                    <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  ) : (
                    <Copy className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
                  )}
                  <div>
                    <div className="font-medium">
                      {copiedKind === 'import' ? 'Скопировано' : 'Скопировать import'}
                    </div>
                    <div className="text-[11px] font-mono text-slate-400">./__admin/admin.js</div>
                  </div>
                </button>
                <a
                  href="/api/v1/scripts/admin-helper"
                  download="admin.js"
                  role="menuitem"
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

          {isSingleRootFile && (
            <Input
              value={versionComment}
              onChange={(e) => setVersionComment(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleSaveNewVersion();
                } else if (e.key === 'Escape') {
                  (e.target as HTMLInputElement).blur();
                }
              }}
              title="Комментарий к новой версии (Enter — сохранить)"
              placeholder="Комментарий к версии…"
              className="h-7 w-40 sm:w-48 text-xs"
            />
          )}

          <Button
            variant="primary"
            size="xs"
            loading={manualSaving}
            disabled={fileLoading || Boolean(fileReadError) || !canEdit}
            onClick={() => void handleSaveNewVersion()}
            title="Зафиксировать новую версию скрипта (Ctrl+Shift+S)"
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
        <div className="rounded-lg border border-rose-200 bg-rose-50 dark:border-rose-500/35 dark:bg-rose-950/30 px-3 py-1.5 text-xs text-rose-700 dark:text-rose-200 flex items-center justify-between gap-2">
          <span>{errMsg}</span>
          <Button variant="outline" size="xs" onClick={() => void triggerKeyboardSave(false)}>
            Повторить сохранение
          </Button>
        </div>
      )}
      {warnMsg && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 dark:border-amber-500/35 dark:bg-amber-950/30 px-3 py-1.5 text-xs text-amber-800 dark:text-amber-200">
          {warnMsg}
        </div>
      )}

      {/* IDE Workspace: дерево файлов (масштабируется на 20+ файлов) + Monaco Editor */}
      <div className="rounded-xl border border-slate-200/95 dark:border-[#232e44] bg-white dark:bg-[#111723] overflow-hidden flex flex-col md:flex-row">
        <aside className="w-full md:w-60 lg:w-64 shrink-0 border-b md:border-b-0 md:border-r border-slate-200 dark:border-[#232e44] bg-slate-50/70 dark:bg-[#0d1320] flex flex-col">
          <div className="flex items-center justify-between px-3 py-2 border-b border-slate-200/80 dark:border-[#1e283c]">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 tabular-nums">
                Файлы ({fileQuery.trim() ? `${filteredTreeFiles.length}/${treeFiles.length}` : treeFiles.length})
              </span>
              {modifiedCount > 0 && (
                <span
                  title="Файлы, изменённые в текущей сессии редактирования"
                  className="inline-flex items-center gap-1 rounded bg-indigo-50 dark:bg-indigo-500/15 px-1.5 py-0 text-[10px] font-medium text-indigo-700 dark:text-indigo-300 tabular-nums"
                >
                  изм. {modifiedCount}
                </span>
              )}
            </div>
            {verData.version.hasFiles !== false && (
              <a
                href={`/scripts/${id}/versions/${effectiveVid}/download`}
                download
                title="Скачать ZIP-архив версии"
                className="text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400"
              >
                <Download className="h-3.5 w-3.5" />
              </a>
            )}
          </div>

          {treeFiles.length >= 6 && (
            <div className="px-2.5 py-1.5 border-b border-slate-200/70 dark:border-[#1e283c]">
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
                  placeholder="Фильтр файлов…"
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

          <div className="flex-1 overflow-y-auto max-h-44 md:max-h-[calc(100vh-250px)] divide-y divide-slate-100 dark:divide-[#172033]">
            {filteredTreeFiles.length === 0 ? (
              <div className="px-3 py-4 text-center text-xs text-slate-500 dark:text-slate-400 space-y-1">
                <div>Файлы не найдены</div>
                {fileQuery && (
                  <button
                    type="button"
                    onClick={() => setFileQuery('')}
                    className="text-indigo-600 dark:text-indigo-400 font-medium hover:underline cursor-pointer"
                  >
                    Сбросить фильтр
                  </button>
                )}
              </div>
            ) : (
              filteredTreeFiles.map((f) => {
                const editable = isEditableFile(f);
                const isSelected = f.path === activeFile;
                const isActiveUnsaved = isSelected && isDirty;
                const isModifiedInSession = modifiedPaths.has(f.path);

                if (!editable) {
                  return (
                    <div
                      key={f.path}
                      title={`${f.path} — бинарный файл (${fmtBytes(f.size)})`}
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
                    title={f.path}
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
                    <div className="flex items-center gap-1.5 shrink-0">
                      {isActiveUnsaved ? (
                        <span
                          title={
                            status === 'error'
                              ? 'Ошибка сохранения изменений'
                              : status === 'saving'
                              ? 'Сохранение…'
                              : 'Несохранённые изменения'
                          }
                          className="inline-flex items-center"
                        >
                          <StatusDot
                            tone={status === 'error' ? 'danger' : 'warning'}
                            pulse={status === 'saving'}
                          />
                        </span>
                      ) : isModifiedInSession ? (
                        <span title="Файл изменён в текущей сессии" className="inline-flex items-center">
                          <StatusDot tone="info" />
                        </span>
                      ) : null}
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
              })
            )}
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
          ) : fileReadError ? (
            <div className="flex items-center justify-center h-[calc(100vh-195px)] min-h-[420px]">
              <EmptyState
                icon={<AlertTriangle className="h-5 w-5 text-amber-500" />}
                title={`Не удалось открыть файл ${activeFile}`}
                description={fileReadError}
                action={
                  <div className="flex items-center gap-2">
                    <Button variant="outline" size="xs" onClick={() => setFileReloadNonce((n) => n + 1)}>
                      <RefreshCw className="h-3.5 w-3.5" />
                      Повторить
                    </Button>
                    {verData.version.hasFiles !== false && (
                      <a href={`/scripts/${id}/versions/${effectiveVid}/download`} download>
                        <Button size="xs">
                          <Download className="h-3.5 w-3.5" />
                          Скачать ZIP-архив
                        </Button>
                      </a>
                    )}
                  </div>
                }
              />
            </div>
          ) : (
            <MonacoEditor
              value={code}
              onChange={handleCodeChange}
              language={langForPath(activeFile)}
              height="calc(100vh - 195px)"
              onSaveShortcut={() => void triggerKeyboardSave(false)}
            />
          )}
        </div>
      </div>
    </div>
  );
}
