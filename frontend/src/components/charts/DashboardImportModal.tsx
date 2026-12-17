import React, { useState } from 'react';
import { Upload } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch, apiUpload } from '@/lib/api';
import { Button, Modal, Switch, Textarea } from '@/components/ui/primitives';
import { PromSourceSelect, normalizeSourceId } from '@/components/ui/PromSourceSelect';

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
interface K6LabPanelMeta {
  title: string;
  enabled?: boolean;
  sourceId?: number | null;
  variables?: Record<string, string>;
  targetSourceIds: (number | null | undefined)[];
}

interface K6LabDashboardMeta {
  scriptVariables: Record<string, string>;
  panels: K6LabPanelMeta[];
}

function collectRawPanelsForMeta(nodes: any[], acc: K6LabPanelMeta[]) {
  if (!Array.isArray(nodes)) return;
  for (const p of nodes) {
    if (!p || typeof p !== 'object') continue;
    if (String(p.type || '').toLowerCase() === 'row' || (Array.isArray(p.panels) && !Array.isArray(p.targets))) {
      collectRawPanelsForMeta(p.panels, acc);
      continue;
    }
    const px = p.x_k6lab && typeof p.x_k6lab === 'object' ? p.x_k6lab : null;
    const targets = Array.isArray(p.targets) ? p.targets.filter((t: any) => t && !t.hide && !t.disabled) : [];
    const hasTargetMeta = targets.some((t: any) => t.x_k6lab && typeof t.x_k6lab === 'object');
    if (!px && !hasTargetMeta) continue;

    const panelSourceId = px && 'sourceId' in px ? normalizeSourceId(px.sourceId) : undefined;
    const varsObj: Record<string, string> | undefined =
      px?.variables && typeof px.variables === 'object'
        ? Object.fromEntries(Object.entries(px.variables).map(([k, v]) => [k, String(v ?? '')]))
        : undefined;
    const targetSourceIds = targets.map((t: any) => {
      if (t.x_k6lab && typeof t.x_k6lab === 'object' && 'sourceId' in t.x_k6lab) {
        return normalizeSourceId(t.x_k6lab.sourceId);
      }
      return panelSourceId;
    });

    acc.push({
      title: String(p.title || '').trim(),
      enabled: typeof px?.enabled === 'boolean' ? px.enabled : undefined,
      sourceId: panelSourceId,
      variables: varsObj,
      targetSourceIds,
    });
  }
}

function extractK6LabMeta(rawInput: string): K6LabDashboardMeta | null {
  const trimmed = rawInput.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object') return null;

    const scriptVariables: Record<string, string> = {};
    const mergeVars = (cand: any) => {
      if (cand && typeof cand === 'object') {
        for (const [k, v] of Object.entries(cand)) {
          if (k) scriptVariables[k] = String(v ?? '');
        }
      }
    };

    const panels: K6LabPanelMeta[] = [];
    if (Array.isArray(parsed)) {
      collectRawPanelsForMeta(parsed, panels);
    } else {
      const rootMeta = parsed.x_k6lab;
      const dash = parsed.dashboard && typeof parsed.dashboard === 'object' ? parsed.dashboard : parsed;
      const dashMeta = dash.x_k6lab;
      mergeVars(rootMeta?.variables || rootMeta?.scriptVariables);
      mergeVars(dashMeta?.variables || dashMeta?.scriptVariables);
      if (Array.isArray(dash.panels)) {
        collectRawPanelsForMeta(dash.panels, panels);
      } else if ( !Array.isArray(dash.rows) && (dash.x_k6lab || Array.isArray(dash.targets)) ) {
        collectRawPanelsForMeta([dash], panels);
      }
      if (Array.isArray(dash.rows)) {
        for (const r of dash.rows) {
          if (Array.isArray(r?.panels)) collectRawPanelsForMeta(r.panels, panels);
        }
      }
    }

    if (panels.length === 0 && Object.keys(scriptVariables).length === 0) {
      return null;
    }
    return { scriptVariables, panels };
  } catch {
    return null;
  }
}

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
      let rawJsonForMeta = rawText.trim();
      if (file && !rawJsonForMeta) {
        try {
          rawJsonForMeta = await file.text();
        } catch {
          rawJsonForMeta = '';
        }
      }
      const k6Meta = rawJsonForMeta ? extractK6LabMeta(rawJsonForMeta) : null;

      const fd = new FormData();
      if (file) fd.append('file', file);
      if (rawText.trim()) fd.append('json', rawText);
      if (sourceId != null && sourceId > 0) fd.append('sourceId', String(sourceId));
      fd.append('overwrite', String(overwrite));
      let res = await apiUpload<DashboardImportResult>(`/api/v1/scripts/${scriptId}/charts/import-grafana`, fd);

      // Дозаписываем расширенные x_k6lab метаданные (enabled, per-query sourceId, variables), если они присутствовали в JSON
      if (k6Meta) {
        let latestTemplates = res.templates || [];
        let latestVariables = res.variables || [];

        const existingVarMap = new Map<string, string>();
        for (const v of latestVariables) {
          if (v?.name) existingVarMap.set(v.name, String(v.value ?? ''));
        }
        for (const [vName, vVal] of Object.entries(k6Meta.scriptVariables)) {
          const curVal = existingVarMap.get(vName);
          if (curVal === undefined || (overwrite && curVal !== vVal)) {
            const vRes = await apiFetch(`/api/v1/scripts/${scriptId}/charts/variables/save`, {
              method: 'POST',
              body: { name: vName, value: vVal },
            });
            if (Array.isArray(vRes?.variables)) {
              latestVariables = vRes.variables;
              existingVarMap.set(vName, vVal);
            }
          }
        }

        const usedTemplateIds = new Set<number>();
        for (const pm of k6Meta.panels) {
          if (!pm.title) continue;
          const candidates = latestTemplates.filter(
            (t: any) =>
              !usedTemplateIds.has(t.id) &&
              (t.name === pm.title || (!overwrite && String(t.name || '').startsWith(`${pm.title} (`)))
          );
          const tpl = candidates.length > 0 ? candidates[candidates.length - 1] : null;
          if (!tpl) continue;
          usedTemplateIds.add(tpl.id);

          const nextEnabled = pm.enabled !== undefined ? pm.enabled : tpl.enabled !== false;
          const nextVars: Record<string, string> =
            pm.variables !== undefined
              ? pm.variables
              : Object.fromEntries(
                  Object.entries(tpl.variables || {}).map(([k, v]) => [k, String(v ?? '')])
                );
          const hasExplicitModalSource = sourceId != null && sourceId > 0;
          const nextQueries = (tpl.queries || []).map((q: any, qIdx: number) => {
            const metaSid = pm.targetSourceIds[qIdx];
            const effectiveSid = hasExplicitModalSource
              ? normalizeSourceId(sourceId)
              : metaSid !== undefined
                ? metaSid
                : pm.sourceId !== undefined
                  ? pm.sourceId
                  : normalizeSourceId(q.sourceId);
            return {
              promql: q.promql || '',
              legend: q.legend || '',
              sourceId: effectiveSid,
            };
          });

          const enabledChanged = Boolean(tpl.enabled !== false) !== nextEnabled;
          const varsChanged =
            pm.variables !== undefined &&
            JSON.stringify(tpl.variables || {}) !== JSON.stringify(nextVars);
          const sourceChanged = (tpl.queries || []).some(
            (q: any, qIdx: number) => normalizeSourceId(q.sourceId) !== nextQueries[qIdx]?.sourceId
          );

          if (enabledChanged || varsChanged || sourceChanged) {
            const sRes = await apiFetch(`/api/v1/scripts/${scriptId}/charts/save`, {
              method: 'POST',
              body: {
                id: tpl.id,
                name: tpl.name,
                unit: tpl.unit || '',
                enabled: nextEnabled,
                queries: nextQueries,
                variables: nextVars,
              },
            });
            if (Array.isArray(sRes?.templates)) {
              latestTemplates = sRes.templates;
            }
          }
        }

        res = {
          ...res,
          templates: latestTemplates,
          variables: latestVariables,
        };
      }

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
