import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, apiUpload } from '@/lib/api';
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
import { cn, fmtBytes } from '@/lib/utils';
import type { HostKeyPromptState } from '@/types/domain';
import { ArrowLeft, Bug, Download, RefreshCw, Upload } from 'lucide-react';
import { toast } from 'sonner';

type CreationMode = 'upload' | 'git' | 'examples';

export function ScriptNewPage() {
  const { canEdit } = useAuth();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [mode, setMode] = useState<CreationMode>('upload');
  const [selectedExampleId, setSelectedExampleId] = useState<string>(SCRIPT_EXAMPLES[0].id);
  const [exampleScriptName, setExampleScriptName] = useState<string>(SCRIPT_EXAMPLES[0].suggestedName);
  const [previewFile, setPreviewFile] = useState<string>(SCRIPT_EXAMPLES[0].entrypoint);

  // Upload state
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [entrypoint, setEntrypoint] = useState('');
  const [comment, setComment] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  // Git state
  const [repoId, setRepoId] = useState<string>('');
  const [ref, setRef] = useState('main');
  const [gitEntrypoint, setGitEntrypoint] = useState('main.js');
  const [refs, setRefs] = useState<any[]>([]);
  const [loadingRefs, setLoadingRefs] = useState(false);
  const [hostKeyPrompt, setHostKeyPrompt] = useState<HostKeyPromptState | null>(null);

  const { data: reposData } = useQuery({
    queryKey: ['git-repos'],
    queryFn: () => apiFetch('/api/v1/git-repos'),
  });
  const repos: any[] = reposData?.items || [];

  const applySelectedFile = (f: File | null) => {
    setFile(f);
    if (f && !name.trim()) {
      setName(f.name.replace(/\.(zip|js|mjs|ts)$/i, ''));
    }
  };

  const handleLoadRefs = async (idStr: string) => {
    if (!idStr) return;
    setLoadingRefs(true);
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
        toast.error(err.message);
      }
    } finally {
      setLoadingRefs(false);
    }
  };

  const onUploadSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file) {
      toast.error('Выберите .js или .zip файл');
      return;
    }
    setSubmitting(true);
    try {
      const fd = new FormData();
      fd.append('name', name.trim());
      fd.append('description', description);
      fd.append('entrypoint', entrypoint.trim());
      fd.append('comment', comment);
      fd.append('file', file);
      const res = await apiUpload('/api/v1/scripts', fd);
      qc.invalidateQueries({ queryKey: ['scripts'] });
      toast.success('Скрипт создан');
      navigate(`/scripts/${res.scriptId}`);
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const onGitSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!repoId) {
      toast.error('Выберите Git-репозиторий');
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiFetch('/api/v1/scripts/git', {
        method: 'POST',
        body: {
          name: name.trim(),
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
        toast.error(err.message);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const isZipSelected = !!file?.name.toLowerCase().endsWith('.zip');
  const selectedExample = SCRIPT_EXAMPLES.find((ex) => ex.id === selectedExampleId) || SCRIPT_EXAMPLES[0];
  const exampleFiles = Object.keys(selectedExample.files);
  const activePreviewFile = selectedExample.files[previewFile] ? previewFile : selectedExample.entrypoint;

  const onCreateFromExample = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!exampleScriptName.trim()) {
      toast.error('Укажите название скрипта');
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
          name: exampleScriptName.trim(),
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
      toast.error(err.message);
    } finally {
      setSubmitting(false);
    }
  };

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
          onChange={setMode}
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
            <span className="text-xs text-slate-500 dark:text-slate-400">HTTP · Kafka · SQL · gRPC</span>
          </CardHeader>
          <CardBody>
            <form onSubmit={onCreateFromExample} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {SCRIPT_EXAMPLES.map((ex) => {
                  const active = ex.id === selectedExample.id;
                  return (
                    <button
                      key={ex.id}
                      type="button"
                      onClick={() => {
                        setSelectedExampleId(ex.id);
                        setExampleScriptName(ex.suggestedName);
                        setPreviewFile(ex.entrypoint);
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
                          {Object.keys(ex.files).length > 1
                            ? `${Object.keys(ex.files).length} ф.`
                            : ex.entrypoint}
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
                <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 dark:bg-[#151d2c] border-b border-slate-200 dark:border-[#232e44] px-3 py-1.5 text-xs">
                  <span className="text-slate-600 dark:text-slate-300 line-clamp-1 flex-1">
                    {selectedExample.summary}
                  </span>
                  {exampleFiles.length > 1 && (
                    <div className="flex items-center gap-1 shrink-0">
                      {exampleFiles.map((fp) => (
                        <button
                          key={fp}
                          type="button"
                          onClick={() => setPreviewFile(fp)}
                          className={cn(
                            'rounded px-2 py-0.5 font-mono text-[11px] cursor-pointer transition-colors',
                            fp === activePreviewFile
                              ? 'bg-indigo-600 text-white'
                              : 'text-slate-600 dark:text-slate-400 hover:bg-slate-200/70 dark:hover:bg-[#1e283d]'
                          )}
                        >
                          {fp}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <pre className="max-h-56 overflow-auto bg-[#0d1117] p-3 text-[11px] leading-relaxed font-mono text-slate-200 m-0">
                  {selectedExample.files[activePreviewFile]}
                </pre>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Название нового скрипта *
                </label>
                <Input
                  required
                  value={exampleScriptName}
                  onChange={(e) => setExampleScriptName(e.target.value)}
                  placeholder="kafka-events-load"
                />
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
            <span className="text-xs text-slate-500 dark:text-slate-400 font-mono">.js · .mjs · .ts · .zip</span>
          </CardHeader>
          <CardBody>
            <form onSubmit={onUploadSubmit} className="space-y-3.5">
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  applySelectedFile(e.dataTransfer.files?.[0] || null);
                }}
                className={cn(
                  'rounded-xl border-2 border-dashed p-5 text-center transition-colors',
                  dragOver
                    ? 'border-indigo-500 bg-indigo-50/70 dark:bg-indigo-500/15'
                    : 'border-slate-300 bg-slate-50/50 hover:border-indigo-300 dark:border-[#2d3a54] dark:bg-[#0d1320]'
                )}
              >
                <label className="cursor-pointer flex flex-col items-center gap-1">
                  <Upload className="h-5 w-5 text-indigo-600 dark:text-indigo-400" />
                  <span className="text-sm font-medium text-slate-800 dark:text-slate-100">
                    {file ? `${file.name} (${fmtBytes(file.size)})` : 'Перетащите файл сюда или выберите на диске'}
                  </span>
                  <span className="text-xs text-slate-500 dark:text-slate-400">
                    Многофайловые проекты с модулями и CSV упакуйте в <code>.zip</code> (модуль{' '}
                    <code>__admin/admin.js</code> подключается автоматически)
                  </span>
                  <input
                    type="file"
                    accept=".js,.mjs,.ts,.zip"
                    onChange={(e) => applySelectedFile(e.target.files?.[0] || null)}
                    className="hidden"
                  />
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Название скрипта *
                  </label>
                  <Input
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="checkout-api"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Entrypoint {isZipSelected ? '(главный файл в .zip)' : '(опционально)'}
                  </label>
                  <Input
                    value={entrypoint}
                    onChange={(e) => setEntrypoint(e.target.value)}
                    placeholder="Авто (main.js / index.js)"
                    className={cn('font-mono', isZipSelected && 'border-indigo-400 dark:border-indigo-400')}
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

              <div className="flex justify-end gap-2 pt-1">
                <Link to="/scripts">
                  <Button variant="outline" size="sm">
                    Отмена
                  </Button>
                </Link>
                <Button type="submit" size="sm" loading={submitting}>
                  Создать скрипт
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
            <form onSubmit={onGitSubmit} className="space-y-3.5">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Название скрипта *
                  </label>
                  <Input required value={name} onChange={(e) => setName(e.target.value)} placeholder="checkout-api" />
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
                        const found = repos.find((r) => String(r.id) === val);
                        if (found?.cachedRefs) setRefs(found.cachedRefs);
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
                    onChange={(e) => setRef(e.target.value)}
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
                    onChange={(e) => setGitEntrypoint(e.target.value)}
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
