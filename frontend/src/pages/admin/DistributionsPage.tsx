import { type DragEvent, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AlertCircle, Check, Copy, FolderOpen, Package, Search, Star, Trash2, Upload, X } from 'lucide-react';
import { apiFetch, apiUpload } from '@/lib/api';
import { fmtBytes, fmtDateTime } from '@/lib/utils';
import { useConfirm } from '@/components/ui/ConfirmContext';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  Modal,
  PageHeader,
  SegmentedControl,
  Select,
  Spinner,
  StatusDot,
  Switch,
} from '@/components/ui/primitives';

interface DistributionDto {
  id: number;
  kind: 'AGENT' | 'K6' | 'XK6' | 'JRE';
  kindTitle: string;
  label?: string | null;
  version: string;
  arch: string;
  archTitle: string;
  filename: string;
  sha256: string;
  sizeBytes: number;
  isDefault: boolean;
  uploadedBy?: string | null;
  createdAt: string;
}

type KindFilter = 'ALL' | 'AGENT' | 'K6';
type ArchFilter = 'ALL' | 'LINUX_AMD64' | 'LINUX_ARM64';

const MATRIX_SLOTS: {
  key: string;
  title: string;
  arch: 'LINUX_AMD64' | 'LINUX_ARM64';
  archLabel: string;
  matchKind: (k: DistributionDto['kind']) => boolean;
}[] = [
  {
    key: 'agent-amd64',
    title: 'Агент k6-lab',
    arch: 'LINUX_AMD64',
    archLabel: 'linux/amd64',
    matchKind: (k) => k === 'AGENT',
  },
  {
    key: 'agent-arm64',
    title: 'Агент k6-lab',
    arch: 'LINUX_ARM64',
    archLabel: 'linux/arm64',
    matchKind: (k) => k === 'AGENT',
  },
  {
    key: 'k6-amd64',
    title: 'Исполняемый k6 / xk6',
    arch: 'LINUX_AMD64',
    archLabel: 'linux/amd64',
    matchKind: (k) => k === 'K6' || k === 'XK6',
  },
  {
    key: 'k6-arm64',
    title: 'Исполняемый k6 / xk6',
    arch: 'LINUX_ARM64',
    archLabel: 'linux/arm64',
    matchKind: (k) => k === 'K6' || k === 'XK6',
  },
];

export function DistributionsPage() {
  const qc = useQueryClient();
  const confirm = useConfirm();

  const [kindFilter, setKindFilter] = useState<KindFilter>('ALL');
  const [archFilter, setArchFilter] = useState<ArchFilter>('ALL');
  const [search, setSearch] = useState('');
  const [copiedId, setCopiedId] = useState<number | null>(null);

  const [uploadOpen, setUploadOpen] = useState(false);
  const [kind, setKind] = useState<'AGENT' | 'K6' | 'XK6'>('XK6');
  const [arch, setArch] = useState<'LINUX_AMD64' | 'LINUX_ARM64'>('LINUX_AMD64');
  const [version, setVersion] = useState('');
  const [label, setLabel] = useState('');
  const [makeDefault, setMakeDefault] = useState(true);
  const [file, setFile] = useState<File | null>(null);
  const [draggingFile, setDraggingFile] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const { data, isLoading } = useQuery<{ items: DistributionDto[] }>({
    queryKey: ['distributions'],
    queryFn: () => apiFetch('/api/v1/distributions'),
  });

  const uploadMut = useMutation({
    mutationFn: () => {
      if (!file) throw new Error('Выберите бинарный файл или архив');
      const fd = new FormData();
      fd.append('kind', kind);
      fd.append('arch', arch);
      fd.append('version', version.trim());
      fd.append('label', label.trim());
      fd.append('makeDefault', String(makeDefault));
      fd.append('file', file);
      return apiUpload('/api/v1/distributions', fd);
    },
    onSuccess: () => {
      toast.success('Дистрибутив загружен');
      setModalError(null);
      setUploadOpen(false);
      setVersion('');
      setLabel('');
      setFile(null);
      qc.invalidateQueries({ queryKey: ['distributions'] });
      qc.invalidateQueries({ queryKey: ['generators'] });
      qc.invalidateQueries({ queryKey: ['generator'] });
    },
    onError: (e: Error) => {
      setModalError(e.message || 'Не удалось загрузить дистрибутив');
      toast.error(e.message);
    },
  });

  const defaultMut = useMutation({
    mutationFn: (id: number) => apiFetch(`/api/v1/distributions/${id}/default`, { method: 'POST' }),
    onSuccess: () => {
      toast.success('Назначен дистрибутивом по умолчанию');
      qc.invalidateQueries({ queryKey: ['distributions'] });
      qc.invalidateQueries({ queryKey: ['generators'] });
      qc.invalidateQueries({ queryKey: ['generator'] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const deleteMut = useMutation({
    mutationFn: (id: number) => apiFetch(`/api/v1/distributions/${id}/delete`, { method: 'POST' }),
    onSuccess: () => {
      toast.success('Дистрибутив удалён');
      qc.invalidateQueries({ queryKey: ['distributions'] });
      qc.invalidateQueries({ queryKey: ['generators'] });
      qc.invalidateQueries({ queryKey: ['generator'] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const handleCopySha = async (d: DistributionDto) => {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(d.sha256);
      } else {
        const ta = document.createElement('textarea');
        ta.value = d.sha256;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setCopiedId(d.id);
      toast.success('SHA-256 скопирован');
      setTimeout(() => setCopiedId((prev) => (prev === d.id ? null : prev)), 1800);
    } catch {
      toast.error('Не удалось скопировать SHA-256');
    }
  };

  const openUploadModal = (preset?: { kind?: 'AGENT' | 'K6' | 'XK6'; arch?: 'LINUX_AMD64' | 'LINUX_ARM64' }) => {
    setModalError(null);
    setDraggingFile(false);
    if (preset?.kind) setKind(preset.kind);
    if (preset?.arch) setArch(preset.arch);
    setUploadOpen(true);
  };

  const applyPickedFile = (picked: File | null) => {
    setFile(picked);
    setModalError(null);
    if (!picked) return;
    const fname = picked.name;
    if (/arm64|aarch64/i.test(fname)) {
      setArch('LINUX_ARM64');
    } else if (/amd64|x86_64/i.test(fname)) {
      setArch('LINUX_AMD64');
    }
    if (/agent/i.test(fname)) {
      setKind('AGENT');
    } else if (/xk6/i.test(fname)) {
      setKind('XK6');
    }
    if (!version.trim()) {
      const cleaned = fname
        .replace(/\.(tar\.gz|tgz|zip|bin)$/i, '')
        .replace(/[-_](linux|amd64|arm64|aarch64|x86_64)/gi, '');
      const verMatch = cleaned.match(/v?(\d+\.\d+(?:\.\d+)?(?:-[a-zA-Z0-9._]+)?)/);
      if (verMatch?.[1]) {
        setVersion(verMatch[1]);
      }
    }
  };

  const handleFileDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDraggingFile(false);
    const dropped = e.dataTransfer.files?.[0] || null;
    if (dropped) applyPickedFile(dropped);
  };

  const allItems = data?.items || [];

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allItems.filter((d) => {
      if (kindFilter === 'AGENT' && d.kind !== 'AGENT') return false;
      if (kindFilter === 'K6' && d.kind !== 'K6' && d.kind !== 'XK6') return false;
      if (archFilter !== 'ALL' && d.arch !== archFilter) return false;
      if (!q) return true;
      return (
        d.version.toLowerCase().includes(q) ||
        String(d.label || '').toLowerCase().includes(q) ||
        d.filename.toLowerCase().includes(q) ||
        d.sha256.toLowerCase().includes(q)
      );
    });
  }, [allItems, kindFilter, archFilter, search]);

  if (isLoading && !data) return <Spinner label="Загрузка дистрибутивов…" />;

  return (
    <div className="space-y-4">
      <PageHeader
        title="Дистрибутивы агента и k6"
        badge={<Badge variant="neutral">{allItems.length}</Badge>}
        actions={
          <Button size="sm" onClick={() => openUploadModal()}>
            <Upload className="h-3.5 w-3.5" />
            Загрузить дистрибутив
          </Button>
        }
      />

      {/* Матрица активных сборок по ОС / архитектуре */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        {MATRIX_SLOTS.map((slot) => {
          const activeDef =
            allItems.find((d) => slot.matchKind(d.kind) && d.arch === slot.arch && d.isDefault) ||
            allItems.find((d) => slot.matchKind(d.kind) && d.arch === slot.arch) ||
            null;
          return (
            <div
              key={slot.key}
              className="rounded-xl border border-slate-200/95 bg-white px-3.5 py-3 dark:border-[#232e44] dark:bg-[#111723]"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  {slot.title}
                </span>
                <code className="rounded border border-slate-200/80 bg-slate-50 px-1.5 py-0.5 font-mono text-[10px] text-slate-600 dark:border-[#243047] dark:bg-[#0b0f18] dark:text-slate-300">
                  {slot.archLabel}
                </code>
              </div>
              <div className="mt-1.5 flex items-center gap-2">
                <StatusDot tone={activeDef ? 'success' : 'warning'} />
                <span className="font-mono text-sm font-semibold text-slate-900 dark:text-slate-100 tabular-nums truncate">
                  {activeDef ? activeDef.version : 'Не загружен'}
                </span>
              </div>
              <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                <span className="truncate">
                  {activeDef
                    ? `${activeDef.label ? `${activeDef.label} · ` : ''}${fmtBytes(activeDef.sizeBytes)}`
                    : 'Офлайн-раскатка недоступна'}
                </span>
                {!activeDef && (
                  <button
                    type="button"
                    onClick={() =>
                      openUploadModal({
                        kind: slot.key.startsWith('agent') ? 'AGENT' : 'XK6',
                        arch: slot.arch,
                      })
                    }
                    className="font-medium text-indigo-600 hover:underline dark:text-indigo-400 shrink-0 cursor-pointer"
                  >
                    Загрузить
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Панель фильтрации */}
      {allItems.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl<KindFilter>
              size="xs"
              value={kindFilter}
              onChange={setKindFilter}
              options={[
                { value: 'ALL', label: 'Все сборки', count: allItems.length },
                {
                  value: 'AGENT',
                  label: 'Агент k6-lab',
                  count: allItems.filter((d) => d.kind === 'AGENT').length,
                },
                {
                  value: 'K6',
                  label: 'k6 / xk6',
                  count: allItems.filter((d) => d.kind === 'K6' || d.kind === 'XK6').length,
                },
              ]}
            />
            <SegmentedControl<ArchFilter>
              size="xs"
              value={archFilter}
              onChange={setArchFilter}
              options={[
                { value: 'ALL', label: 'Все арх.' },
                { value: 'LINUX_AMD64', label: 'linux/amd64' },
                { value: 'LINUX_ARM64', label: 'linux/arm64' },
              ]}
            />
          </div>
          <div className="relative w-full sm:w-72">
            <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && search) {
                  e.preventDefault();
                  e.stopPropagation();
                  setSearch('');
                }
              }}
              placeholder="Поиск по версии, метке или файлу…"
              className="h-8 pl-8 pr-7 text-xs"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-[#1e283d] dark:hover:text-slate-200 cursor-pointer"
                title="Очистить поиск (Esc)"
                aria-label="Очистить поиск"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      )}

      <Card className="overflow-hidden">
        {allItems.length === 0 ? (
          <EmptyState
            icon={<Package className="h-5 w-5" />}
            title="Дистрибутивы не загружены"
            description="Загрузите бинарные сборки k6 (xk6) и агента k6-lab для автоматической SSH-установки на генераторы."
            action={
              <Button size="sm" onClick={() => openUploadModal()}>
                <Upload className="h-3.5 w-3.5" />
                Загрузить файл
              </Button>
            }
          />
        ) : filteredItems.length === 0 ? (
          <EmptyState
            icon={<Search className="h-5 w-5" />}
            title="Ничего не найдено по фильтру"
            description="Измените фильтры типа/архитектуры или поисковый запрос."
            action={
              <Button
                variant="outline"
                size="xs"
                onClick={() => {
                  setSearch('');
                  setKindFilter('ALL');
                  setArchFilter('ALL');
                }}
              >
                Сбросить фильтры
              </Button>
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="border-b border-slate-200/90 bg-slate-50/80 text-[11px] uppercase tracking-wider text-slate-500 dark:border-[#232e44] dark:bg-[#151d2e] dark:text-slate-400">
                <tr>
                  <th className="px-4 py-2.5 text-left font-semibold">Тип</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Версия / Метка</th>
                  <th className="px-3 py-2.5 text-left font-semibold">ОС / Арх.</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Файл / SHA-256</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Размер</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Загружен</th>
                  <th className="px-4 py-2.5 text-right font-semibold">Действия</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                {filteredItems.map((d) => (
                  <tr
                    key={d.id}
                    className="hover:bg-slate-50/70 dark:hover:bg-[#161f33]/70 transition-colors"
                  >
                    <td className="px-4 py-2.5 whitespace-nowrap">
                      <Badge
                        variant={
                          d.kind === 'AGENT'
                            ? 'info'
                            : d.kind === 'XK6'
                              ? 'purple'
                              : d.kind === 'JRE'
                                ? 'warning'
                                : 'neutral'
                        }
                      >
                        {d.kindTitle}
                      </Badge>
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                          {d.version}
                        </span>
                        {d.isDefault && (
                          <Badge variant="success" dot>
                            По умолчанию
                          </Badge>
                        )}
                      </div>
                      {d.label && (
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">{d.label}</div>
                      )}
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <Badge variant="neutral" className="font-mono">
                        {d.archTitle}
                      </Badge>
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="font-mono text-slate-800 dark:text-slate-200">{d.filename}</div>
                      <button
                        type="button"
                        onClick={() => void handleCopySha(d)}
                        title={`Скопировать SHA-256: ${d.sha256}`}
                        className="mt-0.5 inline-flex items-center gap-1 font-mono text-[11px] text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-300 cursor-pointer"
                      >
                        <span>{d.sha256.slice(0, 16)}…</span>
                        {copiedId === d.id ? (
                          <>
                            <Check className="h-3 w-3 text-emerald-500" />
                            <span className="font-sans font-medium text-emerald-600 dark:text-emerald-400">
                              Скопировано
                            </span>
                          </>
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                      </button>
                    </td>
                    <td className="px-3 py-2.5 font-mono text-slate-600 dark:text-slate-300 tabular-nums whitespace-nowrap">
                      {fmtBytes(d.sizeBytes)}
                    </td>
                    <td className="px-3 py-2.5 text-slate-500 dark:text-slate-400 tabular-nums whitespace-nowrap">
                      <div>{fmtDateTime(d.createdAt)}</div>
                      {d.uploadedBy && <div className="text-[11px]">{d.uploadedBy}</div>}
                    </td>
                    <td className="px-4 py-2.5 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1">
                        {!d.isDefault && (
                          <Button
                            variant="ghost"
                            size="xs"
                            loading={defaultMut.isPending && defaultMut.variables === d.id}
                            onClick={() => defaultMut.mutate(d.id)}
                          >
                            <Star className="h-3.5 w-3.5 text-amber-500" />
                            По умолч.
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="xs"
                          loading={deleteMut.isPending && deleteMut.variables === d.id}
                          onClick={async () => {
                            const ok = await confirm({
                              title: 'Удалить дистрибутив',
                              message: `Удалить сборку ${d.kindTitle} ${d.version} (${d.archTitle})?`,
                              confirmText: 'Удалить',
                              variant: 'danger',
                            });
                            if (ok) deleteMut.mutate(d.id);
                          }}
                        >
                          <Trash2 className="h-3.5 w-3.5 text-rose-500" />
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Modal
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        title="Загрузить дистрибутив"
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => setUploadOpen(false)}>
              Отмена
            </Button>
            <Button
              type="submit"
              form="dist-upload-form"
              size="sm"
              disabled={!version.trim() || !file || (kind === 'XK6' && !label.trim())}
              loading={uploadMut.isPending}
            >
              Загрузить
            </Button>
          </>
        }
      >
        <form
          id="dist-upload-form"
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!version.trim() || !file || (kind === 'XK6' && !label.trim()) || uploadMut.isPending) return;
            uploadMut.mutate();
          }}
        >
          <button type="submit" className="sr-only" tabIndex={-1} aria-hidden="true" />
          {modalError && (
            <div className="flex items-start gap-2 rounded-lg bg-rose-50/80 px-3 py-2 text-xs text-rose-800 ring-1 ring-inset ring-rose-200/80 dark:bg-rose-500/10 dark:text-rose-200 dark:ring-rose-400/25">
              <AlertCircle className="h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400 mt-0.5" />
              <span>{modalError}</span>
            </div>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Тип *</label>
              <Select
                value={kind}
                onChange={(e) => {
                  setModalError(null);
                  setKind(e.target.value as 'AGENT' | 'K6' | 'XK6');
                }}
              >
                <option value="XK6">k6 с расширениями (xk6)</option>
                <option value="K6">Базовый k6 (без расширений)</option>
                <option value="AGENT">Агент k6-lab</option>
              </Select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Архитектура *
              </label>
              <Select
                value={arch}
                onChange={(e) => {
                  setModalError(null);
                  setArch(e.target.value as 'LINUX_AMD64' | 'LINUX_ARM64');
                }}
              >
                <option value="LINUX_AMD64">linux/amd64</option>
                <option value="LINUX_ARM64">linux/arm64</option>
              </Select>
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Версия *</label>
              <Input
                autoFocus
                value={version}
                onChange={(e) => {
                  setModalError(null);
                  setVersion(e.target.value);
                }}
                placeholder="1.7.1-ext"
                className="font-mono text-xs"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Метка сборки {kind === 'XK6' ? '*' : '(опц.)'}
              </label>
              <Input
                value={label}
                onChange={(e) => {
                  setModalError(null);
                  setLabel(e.target.value);
                }}
                placeholder="Kafka + SQL + MQTT"
              />
            </div>
          </div>
          <div
            onDragOver={(e) => {
              e.preventDefault();
              if (!draggingFile) setDraggingFile(true);
            }}
            onDragLeave={() => setDraggingFile(false)}
            onDrop={handleFileDrop}
          >
            <div className="flex items-center justify-between gap-2 mb-1">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                Исполняемый бинарный файл или <code className="font-mono">.tar.gz</code> *
              </label>
              {file && (
                <button
                  type="button"
                  onClick={() => setFile(null)}
                  className="inline-flex items-center gap-0.5 text-[11px] text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 cursor-pointer"
                >
                  <X className="h-3 w-3" />
                  Сбросить файл
                </button>
              )}
            </div>
            <label
              className={`flex items-center justify-between gap-2 rounded-lg border border-dashed px-3 py-2.5 text-xs cursor-pointer transition-colors ${
                draggingFile
                  ? 'border-indigo-500 bg-indigo-50/60 dark:border-indigo-400 dark:bg-indigo-500/15'
                  : 'border-slate-300 bg-slate-50 hover:border-indigo-400 dark:border-[#2d3a54] dark:bg-[#0b0f18]'
              }`}
            >
              <span className="truncate text-slate-700 dark:text-slate-200">
                {file ? `${file.name} (${fmtBytes(file.size)})` : 'Выберите или перетащите бинарный файл / .tar.gz…'}
              </span>
              <span className="inline-flex items-center gap-1 font-medium text-indigo-600 dark:text-indigo-400 shrink-0">
                <FolderOpen className="h-3.5 w-3.5" />
                Обзор
              </span>
              <input
                type="file"
                className="hidden"
                onChange={(e) => {
                  applyPickedFile(e.target.files?.[0] || null);
                  e.target.value = '';
                }}
              />
            </label>
          </div>
          <Switch
            checked={makeDefault}
            onChange={setMakeDefault}
            label={<span className="text-xs">Назначить версией по умолчанию для выбранной архитектуры</span>}
          />
        </form>
      </Modal>
    </div>
  );
}
