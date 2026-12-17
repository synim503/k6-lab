import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, getCsrf } from '@/lib/api';
import { Badge, Button, Spinner } from '@/components/ui/primitives';
import { MonacoEditor } from '@/components/ui/MonacoEditor';
import { useUnsavedChangesGuard } from '@/hooks/useUnsavedChangesGuard';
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

export function ScriptEditorPage() {
  const { id, vid } = useParams<{ id: string; vid: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const qc = useQueryClient();

  const [curVid, setCurVid] = useState<string>(vid || '');
  const [fileSourceVid, setFileSourceVid] = useState<string>(vid || '');
  const sessionVidRef = useRef<string | null>(null);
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

  const isDirty = status === 'pending' || status === 'saving';
  useUnsavedChangesGuard(isDirty);

  const savedTextRef = useRef('');
  const latestTextRef = useRef('');
  const activeFileRef = useRef(activeFile);
  const savingRef = useRef(false);
  const queuedRef = useRef(false);
  const inFlightPromiseRef = useRef<Promise<void> | null>(null);
  const unmountedRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  activeFileRef.current = activeFile;

  // Синхронизация vid и id из URL (например при навигации Назад/Вперёд между версиями скрипта)
  useEffect(() => {
    const nextVid = vid || '';
    const scriptChanged = prevRouteIdRef.current !== id;
    prevRouteIdRef.current = id;
    if (scriptChanged) {
      sessionVidRef.current = null;
      curVidRef.current = nextVid;
      setCurVid(nextVid);
      setVerNumber(null);
      setFileSourceVid(nextVid);
      return;
    }
    if (nextVid && nextVid !== curVidRef.current) {
      curVidRef.current = nextVid;
      setCurVid(nextVid);
      if (nextVid !== sessionVidRef.current) {
        sessionVidRef.current = null;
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

  const flushSave = useCallback(async (): Promise<void> => {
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

    const path = activeFileRef.current;
    const text = latestTextRef.current;
    if (!id || !curVidRef.current || !path) return;
    if (text === savedTextRef.current) return;

    const runSingleSave = async () => {
      savingRef.current = true;
      queuedRef.current = false;
      if (!unmountedRef.current) {
        setStatus('saving');
        setErrMsg(null);
      }

      const inPlace = sessionVidRef.current !== null && curVidRef.current === sessionVidRef.current;
      try {
        const res = await apiFetch(`/api/v1/scripts/${id}/versions/${curVidRef.current}/autosave`, {
          method: 'POST',
          body: { file: path, content: text, inPlace },
        });
        const nextVid = String(res.versionId);
        if (nextVid !== curVidRef.current) {
          sessionVidRef.current = nextVid;
          curVidRef.current = nextVid;
          if (!unmountedRef.current) {
            setCurVid(nextVid);
            if (res.versionNumber != null) setVerNumber(res.versionNumber);
            const currentOpenPath = activeFileRef.current || path;
            navigate(
              `/scripts/${id}/versions/${nextVid}/edit${currentOpenPath ? `?file=${encodeURIComponent(currentOpenPath)}` : ''}`,
              { replace: true }
            );
          }
        } else if (sessionVidRef.current === null) {
          sessionVidRef.current = nextVid;
        }

        if (!unmountedRef.current) {
          if (res.valid === false && res.invalidReason) {
            setWarnMsg(res.invalidReason);
          } else {
            setWarnMsg(null);
          }
        }

        if (activeFileRef.current === path) {
          savedTextRef.current = text;
        }
        if (!unmountedRef.current && latestTextRef.current === savedTextRef.current) {
          setSavedTime(
            new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
          );
          setStatus('saved');
        }
        qc.invalidateQueries({ queryKey: ['script', id] });
        qc.invalidateQueries({ queryKey: ['script-load', id] });
      } catch (err: any) {
        if (!unmountedRef.current) {
          setStatus('error');
          setErrMsg(err?.message || 'Ошибка автосохранения');
        }
        throw err;
      } finally {
        savingRef.current = false;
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

    if (!hadError && !unmountedRef.current && (queuedRef.current || latestTextRef.current !== savedTextRef.current)) {
      queuedRef.current = false;
      await flushSave();
    }
  }, [id, navigate, qc]);

  const flushSaveRef = useRef(flushSave);
  flushSaveRef.current = flushSave;

  // Загрузка содержимого выбранного файла
  useEffect(() => {
    const targetVid = curVidRef.current || fileSourceVid;
    if (!id || !targetVid || !activeFile) return;
    let cancelled = false;
    setFileLoading(true);
    apiFetch(`/api/v1/scripts/${id}/versions/${targetVid}/file?path=${encodeURIComponent(activeFile)}`)
      .then((res) => {
        if (cancelled) return;
        const txt = res.content ?? '';
        savedTextRef.current = txt;
        latestTextRef.current = txt;
        setCode(txt);
        setStatus('saved');
      })
      .catch((err: any) => {
        if (!cancelled) toast.error(err.message);
      })
      .finally(() => {
        if (!cancelled) setFileLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [id, fileSourceVid, activeFile]);

  // Штатный flush при скрытии вкладки, keepalive (< 60 КБ) только при pagehide, и мгновенный flush при уходе в SPA
  useEffect(() => {
    unmountedRef.current = false;
    const sendKeepalive = () => {
      const path = activeFileRef.current;
      const text = latestTextRef.current;
      if (!id || !curVidRef.current || !path || text === savedTextRef.current) return;
      const inPlace = sessionVidRef.current !== null && curVidRef.current === sessionVidRef.current;
      const bodyStr = JSON.stringify({ file: path, content: text, inPlace });
      const byteLen = new TextEncoder().encode(bodyStr).length;
      if (byteLen >= 60 * 1024) return;
      const { token, header } = getCsrf();
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };
      if (token) headers[header] = token;
      fetch(`/api/v1/scripts/${id}/versions/${curVidRef.current}/autosave`, {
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
      if (latestTextRef.current !== savedTextRef.current) {
        void flushSaveRef.current();
      }
    };
  }, [id]);

  const handleCodeChange = (next: string) => {
    setCode(next);
    latestTextRef.current = next;
    if (timerRef.current) clearTimeout(timerRef.current);
    if (next === savedTextRef.current) {
      if (!savingRef.current) setStatus('saved');
      return;
    }
    if (!savingRef.current) setStatus('pending');
    timerRef.current = setTimeout(() => {
      void flushSave();
    }, 700);
  };

  const handleSwitchFile = async (nextPath: string) => {
    if (nextPath === activeFile) return;
    await flushSave();
    setSearchParams({ file: nextPath }, { replace: true });
  };

  const handleBackToVersion = async () => {
    await flushSave();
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
