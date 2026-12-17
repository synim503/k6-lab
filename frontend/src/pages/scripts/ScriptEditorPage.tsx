import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, getCsrf } from '@/lib/api';
import { Badge, Button, Spinner } from '@/components/ui/primitives';
import { MonacoEditor } from '@/components/ui/MonacoEditor';
import { useConfirm } from '@/components/ui/ConfirmContext';
import { confirmDiscardIfDirty, useUnsavedChangesGuard } from '@/hooks/useUnsavedChangesGuard';
import { ScriptHead } from './ScriptHead';
import { AlertTriangle, ArrowLeft, Check, Loader2 } from 'lucide-react';
import { toast } from 'sonner';

const EDITABLE_DATA_EXT = /\.(csv|json|txt|tsv|xml|ya?ml|proto|pem|crt|cer|key|avsc|sql|graphql|gql|md|env|properties)$/i;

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

  const editableFiles = useMemo<any[]>(() => {
    const raw = verData?.version?.files || [];
    return raw.filter(
      (f: any) => f.kind === 'SCRIPT' || (f.kind === 'DATA' && EDITABLE_DATA_EXT.test(String(f.path || '')))
    );
  }, [verData?.version?.files]);

  const activeFile = searchParams.get('file') || verData?.version?.entrypoint || editableFiles[0]?.path || '';

  const [code, setCode] = useState('');
  const [fileLoading, setFileLoading] = useState(true);
  const [verNumber, setVerNumber] = useState<number | null>(null);
  const [status, setStatus] = useState<'saved' | 'pending' | 'saving' | 'error'>('saved');
  const [savedTime, setSavedTime] = useState<string>('');
  const [warnMsg, setWarnMsg] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);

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
                `/scripts/${targetScriptId}/versions/${nextVid}/edit${currentOpenPath ? `?file=${encodeURIComponent(currentOpenPath)}` : ''}`,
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

  // Синхронизация vid и id из URL (например при навигации Назад/Вперёд между версиями скрипта)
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

  // Загрузка содержимого выбранного файла (строго ПОСЛЕ сброса таймера и сохранения предыдущего { vid, path })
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

  // Штатный flush при скрытии вкладки, keepalive (< 60 КБ) только при pagehide, и мгновенный flush при уходе в SPA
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

  if (verLoading && !verData) return <Spinner label="Загрузка редактора…" />;
  if (!verData) return <Spinner label="Загрузка редактора…" />;

  const hasDataFiles = editableFiles.some((f) => f.kind === 'DATA');

  return (
    <div className="space-y-3">
      <ScriptHead script={verData.script} />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 flex-wrap">
          <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
            Редактор: <code className="text-indigo-600 dark:text-indigo-400">{activeFile}</code>
          </h2>
          <span className="text-xs text-slate-400">версия {verNumber ?? verData.version.number}</span>

          {status === 'saving' && (
            <Badge variant="info">
              <Loader2 className="h-3 w-3 animate-spin" />
              Сохранение…
            </Badge>
          )}
          {status === 'pending' && <Badge variant="warning">Изменено…</Badge>}
          {status === 'saved' && (
            <Badge variant="success">
              <Check className="h-3 w-3" />
              {savedTime ? `Сохранено в ${savedTime}` : 'Сохранено'}
            </Badge>
          )}
          {status === 'error' && (
            <Badge variant="danger">
              <AlertTriangle className="h-3 w-3" />
              Ошибка сохранения
            </Badge>
          )}
        </div>

        <Button variant="outline" size="sm" onClick={handleBackToVersion}>
          <ArrowLeft className="h-3.5 w-3.5" />
          К версии
        </Button>
      </div>

      {(editableFiles.length > 1 || hasDataFiles) && (
        <div className="flex items-center gap-1.5 flex-wrap text-xs">
          <span className="text-slate-400 mr-1">Файлы:</span>
          {editableFiles.map((f) => {
            const isSelected = f.path === activeFile;
            return (
              <button
                key={f.path}
                type="button"
                onClick={() => handleSwitchFile(f.path)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 font-mono transition-colors cursor-pointer ${
                  isSelected
                    ? 'bg-indigo-600 text-white font-semibold'
                    : 'bg-white dark:bg-[#192132] border border-slate-200 dark:border-[#2c3955] text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                <span>{f.path}</span>
                {f.kind === 'DATA' && (
                  <span
                    className={`rounded px-1 py-0 font-sans text-[10px] font-semibold ${
                      isSelected
                        ? 'bg-white/20 text-white'
                        : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                    }`}
                  >
                    DATA
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {errMsg && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">{errMsg}</div>
      )}
      {warnMsg && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">{warnMsg}</div>
      )}

      {fileLoading ? (
        <Spinner label="Чтение файла…" />
      ) : (
        <MonacoEditor
          value={code}
          onChange={handleCodeChange}
          language={langForPath(activeFile)}
          height="68vh"
          onSaveShortcut={() => void flushSave()}
        />
      )}

      <div className="text-xs text-slate-400">
        Все правки сохраняются автоматически без кнопки «Сохранить» (в том числе при переключении вкладок). Сценарии, пороги и теги из <code>options</code> вырезаются при сохранении — нагрузка задаётся в разделе «Нагрузка и профили».
      </div>
    </div>
  );
}
