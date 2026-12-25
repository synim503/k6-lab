import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, apiUploadWithProgress } from '@/lib/api';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  Input,
  PageHeader,
  SegmentedControl,
  Select,
  Textarea,
} from '@/components/ui/primitives';
import { HostKeyConfirmModal } from '@/components/shared/HostKeyConfirmModal';
import { SCRIPT_EXAMPLES } from '@/data/scriptExamples';
import { useAuth } from '@/context/AuthContext';
import { cn, copyToClipboard, fmtBytes } from '@/lib/utils';
import type { HostKeyPromptState } from '@/types/domain';
import {
  AlertTriangle,
  ArrowLeft,
  Bug,
  Check,
  Copy,
  Download,
  FileCode2,
  FileText,
  RefreshCw,
  Upload,
  X,
} from 'lucide-react';
import { toast } from 'sonner';

type CreationMode = 'upload' | 'git' | 'examples';

const ALLOWED_SCRIPT_EXT = /\.(tar\.gz|tgz|zip|js|mjs|cjs|ts)$/i;

function deriveScriptNameFromFilename(filename: string): string {
  return filename.replace(/\.(tar\.gz|tgz|zip|js|mjs|cjs|ts)$/i, '').trim();
}

export function ScriptNewPage() {
  const { canEdit } = useAuth();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [mode, setMode] = useState<CreationMode>('upload');
  const [selectedExampleId, setSelectedExampleId] = useState<string>(SCRIPT_EXAMPLES[0].id);
  const [exampleScriptName, setExampleScriptName] = useState<string>(SCRIPT_EXAMPLES[0].suggestedName);
  const [exampleNameEdited, setExampleNameEdited] = useState(false);
  const [previewFile, setPreviewFile] = useState<string>(SCRIPT_EXAMPLES[0].entrypoint);
  const [copiedPreview, setCopiedPreview] = useState(false);

  // Upload & Git shared name state
  const [name, setName] = useState('');
  const [nameManuallyEdited, setNameManuallyEdited] = useState(false);
  const [description, setDescription] = useState('');
  const [entrypoint, setEntrypoint] = useState('');
  const [comment, setComment] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  // Git state
  const [repoId, setRepoId] = useState<string>('');
  const [ref, setRef] = useState('main');
  const [gitEntrypoint, setGitEntrypoint] = useState('main.js');
  const [refs, setRefs] = useState<any[]>([]);
  const [loadingRefs, setLoadingRefs] = useState(false);
  const [hostKeyPrompt, setHostKeyPrompt] = useState<HostKeyPromptState | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      uploadAbortRef.current?.abort();
    };
  }, []);

  const { data: reposData } = useQuery({
    queryKey: ['git-repos'],
    queryFn: ({ signal }) => apiFetch('/api/v1/git-repos', { signal }),
    enabled: mode === 'git',
    staleTime: 30_000,
  });
  const repos: any[] = reposData?.items || [];

  const { data: scriptsCatalog } = useQuery({
    queryKey: ['scripts'],
    queryFn: ({ signal }) => apiFetch('/api/v1/scripts', { signal }),
    staleTime: 30_000,
  });

  const existingScriptNames = useMemo(() => {
    const map = new Map<string, { id: number; name: string }>();
    for (const s of scriptsCatalog?.items || []) {
      if (s?.name) {
        map.set(String(s.name).trim().toLowerCase(), { id: Number(s.id), name: String(s.name) });
      }
    }
    return map;
  }, [scriptsCatalog]);

  const activeCandidateName = mode === 'examples' ? exampleScriptName.trim() : name.trim();
  const duplicateScript = activeCandidateName
    ? existingScriptNames.get(activeCandidateName.toLowerCase()) || null
    : null;

  const handleModeChange = (nextMode: CreationMode) => {
    setMode(nextMode);
    setFormError(null);
  };

  const applySelectedFile = (f: File | null) => {
    setFormError(null);
    if (!f) {
      setFile(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }
    if (!ALLOWED_SCRIPT_EXT.test(f.name)) {
      setFormError(
        `Формат файла «${f.name}» не поддерживается. Выберите сценарий .js / .mjs / .ts или архив .zip / .tar.gz.`
      );
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }
    setFile(f);
    if (!name.trim() || !nameManuallyEdited) {
      const derived = deriveScriptNameFromFilename(f.name);
      if (derived) {
        setName(derived);
        setNameManuallyEdited(false);
      }
    }
  };

  const handleLoadRefs = async (idStr: string) => {
    if (!idStr) return;
    setLoadingRefs(true);
    setFormError(null);
    try {
      const res = await apiFetch(`/api/v1/git-repos/${idStr}/refresh`, { method: 'POST' });
      setRefs(res.refs || []);
      if (res.refs?.length > 0 && !ref) {
        setRef(res.refs[0].name);
      }
    } catch (err: any) {
      if (err?.data?.hostKeyRequired) {
        setHostKeyPrompt(err.data);
      } else {
        const msg = err?.message || 'Не удалось обновить список веток репозитория';
        setFormError(msg);
        toast.error(msg);
      }
    } finally {
      setLoadingRefs(false);
    }
  };

  const onUploadSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setFormError(null);
    if (!file) {
      const msg = 'Выберите файл сценария (.js, .mjs, .ts) или архив (.zip, .tar.gz)';
      setFormError(msg);
      toast.error(msg);
      return;
    }
    const cleanName = name.trim();
    if (!cleanName) {
      const msg = 'Укажите название скрипта';
      setFormError(msg);
      toast.error(msg);
      return;
    }
    if (duplicateScript) {
      const msg = `Скрипт с именем «${duplicateScript.name}» уже существует — укажите другое название`;
      setFormError(msg);
      toast.error(msg);
      return;
    }
    setSubmitting(true);
    setUploadPct(0);
    const ac = new AbortController();
    uploadAbortRef.current = ac;
    try {
      const fd = new FormData();
      fd.append('name', cleanName);
      fd.append('description', description);
      fd.append('entrypoint', entrypoint.trim());
      fd.append('comment', comment);
      fd.append('file', file);
      const res = await apiUploadWithProgress('/api/v1/scripts', fd, {
        signal: ac.signal,
        onProgress: (loaded, total) => {
          if (total > 0) {
            setUploadPct(Math.min(100, Math.round((loaded / total) * 100)));
          }
        },
      });
      qc.invalidateQueries({ queryKey: ['scripts'] });
      toast.success('Скрипт создан');
      navigate(`/scripts/${res.scriptId}`);
    } catch (err: any) {
      if (err?.name === 'AbortError') return;
      const msg = err?.message || 'Не удалось создать скрипт';
      setFormError(msg);
      toast.error(msg);
    } finally {
      if (uploadAbortRef.current === ac) {
        uploadAbortRef.current = null;
      }
      setSubmitting(false);
      setUploadPct(null);
    }
  };

  const onGitSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setFormError(null);
    const cleanName = name.trim();
    if (!cleanName) {
      const msg = 'Укажите название скрипта';
      setFormError(msg);
      toast.error(msg);
      return;
    }
    if (duplicateScript) {
      const msg = `Скрипт с именем «${duplicateScript.name}» уже существует — укажите другое название`;
      setFormError(msg);
      toast.error(msg);
      return;
    }
    if (!repoId) {
      const msg = 'Выберите Git-репозиторий';
      setFormError(msg);
      toast.error(msg);
      return;
    }
    if (!ref.trim()) {
      const msg = 'Укажите ветку, тег или коммит';
      setFormError(msg);
      toast.error(msg);
      return;
    }
    if (!gitEntrypoint.trim()) {
      const msg = 'Укажите путь к главному файлу (entrypoint) в репозитории';
      setFormError(msg);
      toast.error(msg);
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiFetch('/api/v1/scripts/git', {
        method: 'POST',
        body: {
          name: cleanName,
          repoId: Number(repoId),
          ref: ref.trim(),
          entrypoint: gitEntrypoint.trim(),
          comment,
        },
      });
      qc.invalidateQueries({ queryKey: ['scripts'] });
      toast.success('Скрипт импортирован из Git');
      navigate(`/scripts/${res.scriptId}`);
    } catch (err: any) {
      if (err?.data?.hostKeyRequired) {
        setHostKeyPrompt(err.data);
      } else {
        const msg = err?.message || 'Не удалось импортировать скрипт из Git';
        setFormError(msg);
        toast.error(msg);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const isArchiveSelected = Boolean(file && /\.(zip|tar\.gz|tgz)$/i.test(file.name));
  const selectedExample = SCRIPT_EXAMPLES.find((ex) => ex.id === selectedExampleId) || SCRIPT_EXAMPLES[0];
  const exampleFiles = Object.keys(selectedExample.files);
  const activePreviewFile = selectedExample.files[previewFile] ? previewFile : selectedExample.entrypoint;
  const activePreviewCode = selectedExample.files[activePreviewFile] || '';
  const activePreviewLineCount = useMemo(() => activePreviewCode.split('\n').length, [activePreviewCode]);
  const exampleEnvEntries = Object.entries(selectedExample.env || {});

  const handleCopyPreview = () => {
    void copyToClipboard(activePreviewCode).then((ok) => {
      if (!ok) {
        toast.error('Не удалось скопировать код примера');
        return;
      }
      setCopiedPreview(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedPreview(false), 1800);
      toast.success(`Код ${activePreviewFile} скопирован`);
    });
  };

  const onCreateFromExample = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setFormError(null);
    const cleanName = exampleScriptName.trim();
    if (!cleanName) {
      const msg = 'Укажите название скрипта';
      setFormError(msg);
      toast.error(msg);
      return;
    }
    if (duplicateScript) {
      const msg = `Скрипт с именем «${duplicateScript.name}» уже существует — укажите другое название`;
      setFormError(msg);
      toast.error(msg);
      return;
    }
    setSubmitting(true);
    try {
      const filesPayload = Object.entries(selectedExample.files).map(([path, text]) => ({
        path,
        text,
        base64: null,
      }));
      const res = await apiFetch('/api/v1/sandbox/save', {
        method: 'POST',
        body: {
          scriptId: null,
          name: cleanName,
          description: selectedExample.summary,
          entrypoint: selectedExample.entrypoint,
          files: filesPayload,
          comment: `Создано из примера «${selectedExample.protocol}»`,
          env: selectedExample.env,
        },
      });
      qc.invalidateQueries({ queryKey: ['scripts'] });
      toast.success('Скрипт создан из шаблона');
      navigate(`/scripts/${res.scriptId}`);
    } catch (err: any) {
      const msg = err?.message || 'Не удалось создать скрипт из шаблона';
      setFormError(msg);
      toast.error(msg);
    } finally {
      setSubmitting(false);
    }
  };

  const errorBanner = formError ? (
    <div
      role="alert"
      className="rounded-lg border border-rose-200 bg-rose-50/90 dark:border-rose-500/35 dark:bg-rose-950/30 px-3.5 py-2.5 text-xs text-rose-800 dark:text-rose-200 flex items-start justify-between gap-2"
    >
      <div className="flex items-start gap-2 min-w-0">
        <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
        <span className="break-words select-text">{formError}</span>
      </div>
      <button
        type="button"
        onClick={() => setFormError(null)}
        className="text-rose-400 hover:text-rose-700 dark:hover:text-rose-100 shrink-0 cursor-pointer"
        aria-label="Скрыть ошибку"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  ) : null;

  const duplicateWarning = duplicateScript ? (
    <p className="mt-1 text-[11px] text-amber-700 dark:text-amber-300 flex items-center gap-1">
      <AlertTriangle className="h-3 w-3 shrink-0" />
      <span>
        Скрипт{' '}
        <Link to={`/scripts/${duplicateScript.id}`} className="font-semibold underline">
          {duplicateScript.name}
        </Link>{' '}
        уже есть в каталоге — выберите уникальное имя.
      </span>
    </p>
  ) : null;

  return (
    <div className="max-w-3xl mx-auto space-y-4">
      <PageHeader
        breadcrumbs={
          <span className="inline-flex items-center gap-1.5">
            <Link to="/scripts" className="hover:text-indigo-600 dark:hover:text-indigo-400 transition-colors">
              Скрипты
            </Link>
            <span>/</span>
            <span className="text-slate-700 dark:text-slate-300">Новый скрипт</span>
          </span>
        }
        title="Новый скрипт"
        actions={
          <>
            <a href="/api/v1/scripts/admin-helper" download="admin.js">
              <Button variant="ghost" size="sm" title="Скачать вспомогательный модуль __admin/admin.js">
                <Download className="h-3.5 w-3.5" />
                admin.js
              </Button>
            </a>
            {canEdit && (
              <Link to="/sandbox">
                <Button variant="outline" size="sm">
                  <Bug className="h-3.5 w-3.5" />
                  Песочница
                </Button>
              </Link>
            )}
            <Link to="/scripts">
              <Button variant="ghost" size="sm">
                <ArrowLeft className="h-3.5 w-3.5" />
                К списку
              </Button>
            </Link>
          </>
        }
      >
        <SegmentedControl
          value={mode}
          onChange={handleModeChange}
          options={[
            { value: 'upload', label: 'Загрузка файла / ZIP' },
            { value: 'git', label: 'Из Git-репозитория' },
            { value: 'examples', label: 'Шаблоны и примеры', count: SCRIPT_EXAMPLES.length },
          ]}
        />
      </PageHeader>

      {mode === 'examples' ? (
        <Card>
          <CardHeader>
            <span className="font-semibold text-sm text-slate-900 dark:text-slate-100">
              Готовые шаблоны сценариев k6
            </span>
            <span className="text-xs text-slate-500 dark:text-slate-400">HTTP · Kafka · SQL · gRPC · CSV</span>
          </CardHeader>
          <CardBody>
            <form
              onSubmit={onCreateFromExample}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void onCreateFromExample(e);
                }
              }}
              className="space-y-4"
            >
              {errorBanner}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {SCRIPT_EXAMPLES.map((ex) => {
                  const active = ex.id === selectedExample.id;
                  const fCount = Object.keys(ex.files).length;
                  return (
                    <button
                      key={ex.id}
                      type="button"
                      onClick={() => {
                        setSelectedExampleId(ex.id);
                        if (!exampleNameEdited || !exampleScriptName.trim()) {
                          setExampleScriptName(ex.suggestedName);
                          setExampleNameEdited(false);
                        }
                        setPreviewFile(ex.entrypoint);
                        setCopiedPreview(false);
                        setFormError(null);
                      }}
                      className={cn(
                        'text-left rounded-lg border p-3 transition-colors cursor-pointer',
                        active
                          ? 'border-indigo-500 bg-indigo-50/70 ring-1 ring-indigo-500/50 dark:border-indigo-400 dark:bg-indigo-500/15'
                          : 'border-slate-200 bg-white hover:border-slate-300 dark:border-[#2d3a54] dark:bg-[#0d1320] dark:hover:border-[#3e5075]'
                      )}
                    >
                      <div className="flex items-center justify-between gap-2 mb-1">
                        <Badge variant={ex.badgeVariant}>{ex.protocol}</Badge>
                        <span className="text-[11px] font-mono text-slate-400 tabular-nums">
                          {fCount > 1 ? `${fCount} файла` : ex.entrypoint}
                        </span>
                      </div>
                      <div className="font-medium text-xs text-slate-900 dark:text-slate-100 leading-snug">
                        {ex.title}
                      </div>
                    </button>
                  );
                })}
              </div>

              <div className="rounded-lg border border-slate-200 dark:border-[#232e44] overflow-hidden">
                {/* Описание шаблона и преднастроенные переменные окружения */}
                <div className="bg-slate-50/80 dark:bg-[#151d2c] border-b border-slate-200 dark:border-[#232e44] px-3 py-2 space-y-1.5 text-xs">
                  <p className="text-slate-700 dark:text-slate-200 leading-relaxed">{selectedExample.summary}</p>
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                    <span>Операция:</span>
                    <code className="rounded bg-indigo-50 dark:bg-indigo-500/15 px-1.5 py-0.5 font-mono text-indigo-700 dark:text-indigo-300">
                      {selectedExample.defaultExecFn}()
                    </code>
                    {exampleEnvEntries.length > 0 && (
                      <>
                        <span className="ml-1">· ENV:</span>
                        {exampleEnvEntries.slice(0, 4).map(([k]) => (
                          <code
                            key={k}
                            className="rounded bg-slate-200/70 dark:bg-[#1e283d] px-1.5 py-0.5 font-mono text-slate-700 dark:text-slate-300"
                          >
                            {k}
                          </code>
                        ))}
                        {exampleEnvEntries.length > 4 && (
                          <span className="tabular-nums">+{exampleEnvEntries.length - 4}</span>
                        )}
                      </>
                    )}
                  </div>
                </div>

                {/* Быстрое переключение файлов шаблона + кнопка копирования */}
                <div className="flex flex-wrap items-center justify-between gap-2 bg-[#161b22] border-b border-slate-800 px-2.5 py-1.5">
                  <div className="flex flex-wrap items-center gap-1">
                    {exampleFiles.map((fp) => {
                      const isEntry = fp === selectedExample.entrypoint;
                      const isAct = fp === activePreviewFile;
                      const isScript = /\.(js|mjs|cjs|ts)$/i.test(fp);
                      return (
                        <button
                          key={fp}
                          type="button"
                          onClick={() => {
                            setPreviewFile(fp);
                            setCopiedPreview(false);
                          }}
                          className={cn(
                            'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-mono text-[11px] cursor-pointer transition-colors',
                            isAct
                              ? 'bg-indigo-600 text-white font-medium'
                              : 'text-slate-300 hover:bg-white/10 hover:text-white'
                          )}
                        >
                          {isScript ? (
                            <FileCode2 className="h-3 w-3 shrink-0" />
                          ) : (
                            <FileText className="h-3 w-3 shrink-0 opacity-75" />
                          )}
                          <span>{fp}</span>
                          {isEntry && exampleFiles.length > 1 && (
                            <span
                              className={cn(
                                'rounded px-1 text-[9px] uppercase font-sans font-semibold',
                                isAct ? 'bg-white/20 text-white' : 'bg-slate-700 text-slate-300'
                              )}
                            >
                              entry
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex items-center gap-2 text-[11px] text-slate-400 tabular-nums">
                    <span>{activePreviewLineCount} стр.</span>
                    <button
                      type="button"
                      onClick={handleCopyPreview}
                      className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-slate-300 hover:bg-white/10 hover:text-white cursor-pointer transition-colors"
                    >
                      {copiedPreview ? (
                        <>
                          <Check className="h-3 w-3 text-emerald-400" />
                          <span className="text-emerald-300">Скопировано</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3" />
                          <span>Копировать</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>

                <pre className="max-h-64 overflow-auto bg-[#0d1117] p-3 text-[11px] leading-relaxed font-mono text-slate-200 m-0">
                  {activePreviewCode}
                </pre>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Название нового скрипта *
                  </label>
                  {exampleNameEdited && exampleScriptName !== selectedExample.suggestedName && (
                    <button
                      type="button"
                      onClick={() => {
                        setExampleScriptName(selectedExample.suggestedName);
                        setExampleNameEdited(false);
                      }}
                      className="text-[11px] text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                    >
                      Подставить «{selectedExample.suggestedName}»
                    </button>
                  )}
                </div>
                <Input
                  required
                  value={exampleScriptName}
                  onChange={(e) => {
                    setExampleScriptName(e.target.value);
                    setExampleNameEdited(true);
                    if (formError) setFormError(null);
                  }}
                  placeholder={selectedExample.suggestedName}
                />
                {duplicateWarning}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <Link to={`/sandbox?example=${encodeURIComponent(selectedExample.id)}`}>
                  <Button type="button" variant="outline" size="sm">
                    <Bug className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                    Отладить в песочнице
                  </Button>
                </Link>
                <div className="flex items-center gap-2">
                  <Link to="/scripts">
                    <Button type="button" variant="outline" size="sm">
                      Отмена
                    </Button>
                  </Link>
                  <Button type="submit" size="sm" loading={submitting}>
                    Создать скрипт
                  </Button>
                </div>
              </div>
            </form>
          </CardBody>
        </Card>
      ) : mode === 'upload' ? (
        <Card>
          <CardHeader>
            <span className="font-semibold text-sm text-slate-900 dark:text-slate-100">
              Загрузка файла или архива
            </span>
            <span className="text-xs text-slate-500 dark:text-slate-400 font-mono">
              .js · .mjs · .ts · .zip · .tar.gz
            </span>
          </CardHeader>
          <CardBody>
            <form
              onSubmit={onUploadSubmit}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void onUploadSubmit(e);
                }
              }}
              className="space-y-3.5"
            >
              {errorBanner}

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
                  applySelectedFile(e.dataTransfer.files?.[0] || null);
                }}
                className={cn(
                  'rounded-xl border-2 border-dashed p-5 text-center transition-colors',
                  dragOver
                    ? 'border-indigo-500 bg-indigo-50/70 dark:bg-indigo-500/15'
                    : file
                      ? 'border-emerald-400/80 bg-emerald-50/30 dark:border-emerald-500/40 dark:bg-emerald-950/15'
                      : 'border-slate-300 bg-slate-50/50 hover:border-indigo-300 dark:border-[#2d3a54] dark:bg-[#0d1320]'
                )}
              >
                <label className="cursor-pointer flex flex-col items-center gap-1">
                  <Upload className="h-5 w-5 text-indigo-600 dark:text-indigo-400" />
                  <span className="text-sm font-medium text-slate-800 dark:text-slate-100 tabular-nums">
                    {file ? `${file.name} (${fmtBytes(file.size)})` : 'Перетащите файл сюда или выберите на диске'}
                  </span>
                  <span className="text-xs text-slate-500 dark:text-slate-400">
                    Многофайловые проекты с модулями и CSV упакуйте в <code>.zip</code> (модуль{' '}
                    <code>__admin/admin.js</code> подключается автоматически)
                  </span>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".js,.mjs,.cjs,.ts,.zip,.tar.gz,.tgz"
                    onChange={(e) => applySelectedFile(e.target.files?.[0] || null)}
                    className="hidden"
                  />
                </label>
                {file && (
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => applySelectedFile(null)}
                    className="mt-2 inline-flex items-center gap-1 rounded-md border border-slate-200 dark:border-[#2d3a54] bg-white dark:bg-[#151d2c] px-2 py-0.5 text-[11px] text-slate-600 hover:text-rose-600 dark:text-slate-300 dark:hover:text-rose-400 cursor-pointer disabled:opacity-50"
                  >
                    <X className="h-3 w-3" />
                    Убрать файл
                  </button>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Название скрипта *
                  </label>
                  <Input
                    required
                    value={name}
                    onChange={(e) => {
                      const val = e.target.value;
                      setName(val);
                      setNameManuallyEdited(val.trim().length > 0);
                      if (formError) setFormError(null);
                    }}
                    placeholder="checkout-api"
                  />
                  {duplicateWarning}
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Entrypoint {isArchiveSelected ? '(главный .js в архиве)' : '(опционально)'}
                  </label>
                  <Input
                    value={entrypoint}
                    onChange={(e) => {
                      setEntrypoint(e.target.value);
                      if (formError) setFormError(null);
                    }}
                    placeholder="Авто (main.js / index.js)"
                    className={cn('font-mono', isArchiveSelected && 'border-indigo-400 dark:border-indigo-400')}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Описание</label>
                  <Textarea
                    rows={1}
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        void onUploadSubmit(e);
                      }
                    }}
                    placeholder="Краткое назначение сценария"
                    className="min-h-[34px]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Комментарий к v1
                  </label>
                  <Input
                    value={comment}
                    onChange={(e) => setComment(e.target.value)}
                    placeholder="Первая загрузка"
                  />
                </div>
              </div>

              {submitting && uploadPct !== null && (
                <div className="rounded-lg border border-indigo-200/80 bg-indigo-50/50 dark:border-indigo-500/30 dark:bg-indigo-950/20 px-3 py-2 space-y-1.5 text-xs">
                  <div className="flex items-center justify-between text-slate-700 dark:text-slate-200 tabular-nums">
                    <span className="font-medium">
                      {uploadPct < 100
                        ? `Загрузка ${file ? `«${file.name}»` : 'файла'} на сервер…`
                        : 'Распаковка и проверка сценария k6…'}
                    </span>
                    <span className="font-mono font-semibold text-indigo-600 dark:text-indigo-400">{uploadPct}%</span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-[#1e283d]">
                    <div
                      className="h-full bg-indigo-600 dark:bg-indigo-400 transition-[width] duration-150"
                      style={{ width: `${uploadPct}%` }}
                    />
                  </div>
                </div>
              )}

              <div className="flex justify-end gap-2 pt-1">
                <Link to="/scripts">
                  <Button variant="outline" size="sm">
                    Отмена
                  </Button>
                </Link>
                <Button type="submit" size="sm" loading={submitting}>
                  {submitting && uploadPct !== null
                    ? uploadPct < 100
                      ? `Загрузка ${uploadPct}%…`
                      : 'Проверка k6…'
                    : 'Создать скрипт'}
                </Button>
              </div>
            </form>
          </CardBody>
        </Card>
      ) : (
        <Card>
          <CardHeader>
            <span className="font-semibold text-sm text-slate-900 dark:text-slate-100">
              Импорт из Git-репозитория
            </span>
            <Link to="/git-repos" className="text-xs text-indigo-600 dark:text-indigo-400 hover:underline">
              Настроить репозитории →
            </Link>
          </CardHeader>
          <CardBody>
            <form
              onSubmit={onGitSubmit}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void onGitSubmit(e);
                }
              }}
              className="space-y-3.5"
            >
              {errorBanner}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Название скрипта *
                  </label>
                  <Input
                    required
                    value={name}
                    onChange={(e) => {
                      const val = e.target.value;
                      setName(val);
                      setNameManuallyEdited(val.trim().length > 0);
                      if (formError) setFormError(null);
                    }}
                    placeholder="checkout-api"
                  />
                  {duplicateWarning}
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Git-репозиторий *
                  </label>
                  <div className="flex gap-2">
                    <Select
                      required
                      value={repoId}
                      onChange={(e) => {
                        const val = e.target.value;
                        setRepoId(val);
                        if (formError) setFormError(null);
                        const found = repos.find((r) => String(r.id) === val);
                        setRefs(found?.cachedRefs || []);
                        if (found?.name && (!name.trim() || !nameManuallyEdited)) {
                          setName(String(found.name).trim());
                          setNameManuallyEdited(false);
                        }
                      }}
                    >
                      <option value="">— выберите репозиторий —</option>
                      {repos.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.name} ({r.url})
                        </option>
                      ))}
                    </Select>
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      disabled={!repoId}
                      loading={loadingRefs}
                      onClick={() => handleLoadRefs(repoId)}
                      title="Обновить ветки и теги"
                      className="h-8.5 w-8.5 shrink-0"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Ветка, тег или коммит *
                  </label>
                  <Input
                    required
                    list="git-refs-datalist"
                    value={ref}
                    onChange={(e) => {
                      setRef(e.target.value);
                      if (formError) setFormError(null);
                    }}
                    placeholder="main"
                    className="font-mono"
                  />
                  <datalist id="git-refs-datalist">
                    {refs.map((r) => (
                      <option key={`${r.kind}-${r.name}`} value={r.name}>
                        {r.kind}: {r.commit?.slice(0, 8)}
                      </option>
                    ))}
                  </datalist>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Путь к entrypoint *
                  </label>
                  <Input
                    required
                    value={gitEntrypoint}
                    onChange={(e) => {
                      setGitEntrypoint(e.target.value);
                      if (formError) setFormError(null);
                    }}
                    placeholder="scripts/main.js"
                    className="font-mono"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Комментарий</label>
                <Input value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Импорт из Git" />
              </div>

              <div className="flex justify-end gap-2 pt-1">
                <Link to="/scripts">
                  <Button variant="outline" size="sm">
                    Отмена
                  </Button>
                </Link>
                <Button type="submit" size="sm" loading={submitting}>
                  Импортировать
                </Button>
              </div>
            </form>
          </CardBody>
        </Card>
      )}

      <HostKeyConfirmModal
        prompt={hostKeyPrompt}
        onClose={() => setHostKeyPrompt(null)}
        onUpdatePrompt={setHostKeyPrompt}
        onConfirmed={(res) => {
          if (res.refs) setRefs(res.refs);
          if (res.refreshError) {
            toast.warning(`Ключ подтверждён, но не удалось загрузить ветки: ${res.refreshError}`);
          } else {
            toast.success('Ключ хоста подтверждён — можно нажимать «Импортировать»');
          }
        }}
      />
    </div>
  );
}
