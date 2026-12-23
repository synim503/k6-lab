import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import { Badge, Button, Card, CardBody, CardHeader, EmptyState, Input, Spinner } from '@/components/ui/primitives';
import { useAuth } from '@/context/AuthContext';
import { ScriptHead } from './ScriptHead';
import { cn, fmtBytes, fmtDateTime } from '@/lib/utils';
import {
  AlertTriangle,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Download,
  FileCode2,
  FileText,
  Lock,
  Plus,
  RotateCcw,
  Terminal,
  X,
} from 'lucide-react';
import { toast } from 'sonner';

const EDITABLE_DATA_EXT = /\.(csv|json|txt|tsv|xml|ya?ml|proto|pem|crt|cer|key|avsc|sql|graphql|gql|md|env|properties)$/i;

function isReadableVersionFile(f: any): boolean {
  if (!f) return false;
  return f.kind === 'SCRIPT' || (f.kind === 'DATA' && EDITABLE_DATA_EXT.test(String(f.path || '')));
}

export function ScriptVersionPage() {
  const { id, vid } = useParams<{ id: string; vid: string }>();
  const { canEdit } = useAuth();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [newOp, setNewOp] = useState('');
  const [inspectOpen, setInspectOpen] = useState(false);
  const [selectedPath, setSelectedPath] = useState('');

  const { data, isLoading } = useQuery({
    queryKey: ['script-version', id, vid],
    queryFn: () => apiFetch(`/api/v1/scripts/${id}/versions/${vid}`),
  });

  const version = data?.version;
  const files: any[] = version?.files || [];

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

  const { data: fileContentData, isLoading: fileContentLoading } = useQuery({
    queryKey: ['script-version-file', id, vid, activePath],
    queryFn: () =>
      apiFetch(`/api/v1/scripts/${id}/versions/${vid}/file?path=${encodeURIComponent(activePath)}`),
    enabled: Boolean(id && vid && activePath && canReadActiveFile),
  });

  const codeLines = useMemo(() => {
    const raw = String(fileContentData?.content ?? '');
    return raw.split('\n');
  }, [fileContentData?.content]);

  const addOpMut = useMutation({
    mutationFn: (name: string) =>
      apiFetch(`/api/v1/scripts/${id}/versions/${vid}/operations`, { method: 'POST', body: { name } }),
    onSuccess: () => {
      setNewOp('');
      qc.invalidateQueries({ queryKey: ['script-version', id, vid] });
      qc.invalidateQueries({ queryKey: ['script-load', id] });
      qc.invalidateQueries({ queryKey: ['script', id] });
      qc.invalidateQueries({ queryKey: ['scripts'] });
      qc.invalidateQueries({ queryKey: ['script-run-init', id] });
      toast.success('Операция добавлена');
    },
    onError: (err: any) => toast.error(err.message),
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

  if (isLoading || !data) return <Spinner label="Загрузка версии…" />;

  const { script, version: v } = data;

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
          <span className="font-mono text-sm font-semibold text-slate-900 dark:text-slate-100">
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
              onClick={() => {
                navigator.clipboard?.writeText(v.commitHash);
                toast.info(`Скопирован коммит: ${v.commitHash}`);
              }}
              title="Скопировать полный хэш коммита"
              className="inline-flex items-center gap-1 rounded-md bg-indigo-50 dark:bg-indigo-500/15 border border-indigo-200 dark:border-indigo-400/30 px-2 py-0.5 font-mono text-[11px] text-indigo-700 dark:text-indigo-200 hover:bg-indigo-100 dark:hover:bg-indigo-500/25 cursor-pointer"
            >
              {v.commitHash.slice(0, 8)}
              <Copy className="h-3 w-3" />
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
            <a href={`/scripts/${script.id}/versions/${v.id}/download`}>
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
              <span className="font-semibold text-xs uppercase tracking-wider text-slate-600 dark:text-slate-300">
                Файлы ({files.length})
              </span>
              {v.sha256 && (
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard?.writeText(v.sha256);
                    toast.info('SHA-256 архива скопирован');
                  }}
                  title="Скопировать полный SHA-256"
                  className="inline-flex items-center gap-1 text-[11px] font-mono text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 cursor-pointer"
                >
                  {v.sha256.slice(0, 10)}…
                  <Copy className="h-3 w-3" />
                </button>
              )}
            </CardHeader>
            <CardBody className="p-0 max-h-72 overflow-y-auto">
              {files.length === 0 ? (
                <div className="px-4 py-6 text-center text-xs text-slate-400">Файлы отсутствуют</div>
              ) : (
                <div className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                  {files.map((f: any) => {
                    const readable = isReadableVersionFile(f);
                    const selected = f.path === activePath;
                    return (
                      <button
                        key={f.path}
                        type="button"
                        onClick={() => setSelectedPath(f.path)}
                        className={cn(
                          'w-full flex items-center justify-between gap-2 px-3 py-2 text-left text-xs transition-colors cursor-pointer',
                          selected
                            ? 'bg-indigo-50/90 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-200'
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
              <span className="font-semibold text-xs uppercase tracking-wider text-slate-600 dark:text-slate-300">
                Операции ({v.operations?.length || 0})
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
              <div className="flex flex-wrap gap-1.5">
                {(v.operations || []).map((op: any) => {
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
                {(!v.operations || v.operations.length === 0) && (
                  <span className="text-xs text-slate-400">Экспортируемые операции не найдены</span>
                )}
              </div>

              {canEdit && (
                <form
                  className="flex gap-1.5 pt-2 border-t border-slate-100 dark:border-[#1e283c]"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (newOp.trim()) addOpMut.mutate(newOp.trim());
                  }}
                >
                  <Input
                    value={newOp}
                    onChange={(e) => setNewOp(e.target.value)}
                    placeholder="Функция JS (напр. login)"
                    className="h-7.5 text-xs font-mono"
                  />
                  <Button type="submit" variant="outline" size="xs" loading={addOpMut.isPending}>
                    <Plus className="h-3.5 w-3.5" />
                    Добавить
                  </Button>
                </form>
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
                      onClick={() => {
                        navigator.clipboard?.writeText(v.inspectJson);
                        toast.success('JSON k6 inspect скопирован');
                      }}
                    >
                      <Copy className="h-3 w-3" />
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
              <code className="font-mono text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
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
              {canReadActiveFile && fileContentData?.content != null && (
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => {
                    navigator.clipboard?.writeText(String(fileContentData.content));
                    toast.success('Код файла скопирован');
                  }}
                >
                  <Copy className="h-3.5 w-3.5" />
                  Копировать
                </Button>
              )}
              {canEdit && canReadActiveFile && (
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
                  <a href={`/scripts/${script.id}/versions/${v.id}/download`}>
                    <Button variant="outline" size="xs">
                      <Download className="h-3.5 w-3.5" />
                      Скачать ZIP-архив
                    </Button>
                  </a>
                }
              />
            ) : fileContentLoading ? (
              <Spinner label="Чтение файла…" />
            ) : (
              <div className="max-h-[70vh] overflow-auto bg-[#0d1117] py-2.5 font-mono text-xs leading-5 text-slate-200">
                {codeLines.map((line, idx) => (
                  <div key={idx} className="flex hover:bg-white/[0.03]">
                    <span className="w-12 shrink-0 select-none pr-3 pl-2 text-right text-[11px] text-slate-600 tabular-nums">
                      {idx + 1}
                    </span>
                    <span className="whitespace-pre pr-4">{line || ' '}</span>
                  </div>
                ))}
              </div>
            )}
          </CardBody>
        </Card>
      </div>
    </div>
  );
}
