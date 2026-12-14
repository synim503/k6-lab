import React, { useState } from 'react';
import { Upload } from 'lucide-react';
import { toast } from 'sonner';
import { apiUpload } from '@/lib/api';
import { Button, Modal, Switch, Textarea } from '@/components/ui/primitives';
import { PromSourceSelect } from '@/components/ui/PromSourceSelect';

export interface DashboardImportResult {
  ok: boolean;
  imported: number;
  newVariablesCount: number;
  skipped: string[];
  dashboardTitle: string;
  format?: string;
  templates: any[];
  variables: any[];
  message: string;
}

interface DashboardImportModalProps {
  open: boolean;
  onClose: () => void;
  scriptId: number | string;
  onImported?: (res: DashboardImportResult) => void;
}

/**
 * Модалка универсального импорта дашбордов разных версий в графики отчёта скрипта:
 * Grafana v4–v12 Classic JSON (panels и rows), Grafana 12 Schema v2 (v2alpha1 / v2beta1),
 * Grafana App Platform CRD (v1beta1) и Grizzly, VictoriaMetrics, Kubernetes ConfigMap / GrafanaDashboard,
 * Perses Dashboard, а также одиночная панель («Inspect → Panel JSON») — в JSON и YAML.
 */
export function DashboardImportModal({ open, onClose, scriptId, onImported }: DashboardImportModalProps) {
  const [rawText, setRawText] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [sourceId, setSourceId] = useState<number | null>(null);
  const [overwrite, setOverwrite] = useState(true);
  const [importing, setImporting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file && !rawText.trim()) {
      toast.error('Выберите файл дашборда (.json / .yaml) или вставьте текст');
      return;
    }
    setImporting(true);
    try {
      const fd = new FormData();
      if (file) fd.append('file', file);
      if (rawText.trim()) fd.append('json', rawText);
      if (sourceId != null && sourceId > 0) fd.append('sourceId', String(sourceId));
      fd.append('overwrite', String(overwrite));
      const res = await apiUpload<DashboardImportResult>(`/api/v1/scripts/${scriptId}/charts/import-grafana`, fd);
      setRawText('');
      setFile(null);
      onClose();
      onImported?.(res);
      toast.success(res.message);
    } catch (err: any) {
      toast.error(err?.message || 'Не удалось импортировать дашборд');
    } finally {
      setImporting(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="Импорт дашборда в графики отчёта (JSON / YAML)" maxWidth="max-w-2xl">
      <form className="space-y-3 text-xs" onSubmit={handleSubmit}>
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            const f = e.dataTransfer.files?.[0];
            if (f) setFile(f);
          }}
          className={`rounded-xl border-2 border-dashed p-3 text-center transition-colors ${
            dragOver
              ? 'border-indigo-500 bg-indigo-50/60 dark:bg-indigo-950/30'
              : 'border-slate-300 dark:border-[#323d56] bg-slate-50/40 dark:bg-[#121826]/50 hover:border-indigo-300'
          }`}
        >
          <label className="cursor-pointer flex flex-col items-center gap-1">
            <Upload className="h-5 w-5 text-indigo-600 dark:text-indigo-400" />
            <span className="font-medium text-slate-700 dark:text-slate-200">
              {file
                ? `Выбран файл: ${file.name} (${Math.max(1, Math.round(file.size / 1024))} КБ)`
                : 'Перетащите файл дашборда (.json, .yaml, .yml) сюда или нажмите для выбора'}
            </span>
            <input
              type="file"
              accept=".json,.yaml,.yml,application/json,application/x-yaml,text/yaml"
              onChange={(e) => setFile(e.target.files?.[0] || null)}
              className="hidden"
            />
          </label>
          {file && (
            <button
              type="button"
              onClick={() => setFile(null)}
              className="mt-1 text-[11px] text-rose-600 hover:underline cursor-pointer"
            >
              Сбросить выбранный файл
            </button>
          )}
        </div>

        <Textarea
          rows={7}
          value={rawText}
          onChange={(e) => setRawText(e.target.value)}
          placeholder="Или вставьте JSON / YAML экспортированного дашборда либо отдельной панели (Inspect → Panel JSON)…"
          className="font-mono text-xs"
        />

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 dark:border-[#2c3955] bg-slate-50/70 dark:bg-[#131a29] px-3 py-2">
          <Switch
            checked={overwrite}
            onChange={setOverwrite}
            label={<span className="text-xs">Обновлять графики с совпадающим названием</span>}
          />
          <PromSourceSelect value={sourceId} onChange={setSourceId} />
        </div>

        <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
          Поддерживаются все версии дашбордов: <strong>Grafana v4–v12</strong> (Classic JSON, старый формат{' '}
          <code>rows</code>, библиотечные панели, экспорт с <code>__inputs</code>, ответы API),{' '}
          <strong>Grafana 12 Schema v2</strong> (<code>v2alpha1</code> / <code>v2beta1</code>),{' '}
          <strong>App Platform CRD / Grizzly</strong>, плагин <strong>VictoriaMetrics</strong>,{' '}
          <strong>Kubernetes ConfigMap / GrafanaDashboard</strong>, <strong>Perses</strong> и JSON отдельных панелей.
          Интервалы (<code>$__rate_interval</code>, <code>$__interval</code>) автоматически приводятся к{' '}
          <code>{'{range}'}</code>.
        </p>

        <div className="flex justify-end gap-2">
          <Button variant="outline" size="sm" onClick={onClose}>
            Отмена
          </Button>
          <Button type="submit" size="sm" loading={importing}>
            Импортировать
          </Button>
        </div>
      </form>
    </Modal>
  );
}
