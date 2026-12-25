import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckSquare,
  FileCode2,
  Layers,
  RotateCcw,
  Search,
  Square,
  Upload,
  Variable,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch, apiUpload } from '@/lib/api';
import { Badge, Button, Input, Modal, Switch, Textarea } from '@/components/ui/primitives';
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

export interface DashboardImportModalProps {
  open: boolean;
  onClose: () => void;
  scriptId: number | string;
  onImported?: (res: DashboardImportResult) => void;
}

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

interface DetectedPanelItem {
  key: string;
  title: string;
  section?: string;
  type: string;
  unit: string;
  queryCount: number;
}

interface DetectedVarItem {
  name: string;
  defaultValue: string;
  typeLabel: string;
}

interface DashboardInspection {
  formatLabel: string;
  formatVariant: 'info' | 'purple' | 'success' | 'neutral' | 'warning';
  dashboardTitle: string;
  panels: DetectedPanelItem[];
  variables: DetectedVarItem[];
  canFilterClassicJson: boolean;
  parseError?: string;
  parsedJson?: any;
}

const LARGE_RAW_TEXT_BYTES = 128 * 1024;
const EMPTY_PANELS: DetectedPanelItem[] = [];

function countLines(text: string): number {
  if (!text) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines++;
  }
  return lines;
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

function extractK6LabMetaFromParsed(parsed: any): K6LabDashboardMeta | null {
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
    } else if (!Array.isArray(dash.rows) && (dash.x_k6lab || Array.isArray(dash.targets))) {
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
}

function extractK6LabMeta(rawInput: string): K6LabDashboardMeta | null {
  const trimmed = rawInput.replace(/^\uFEFF/, '').trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null;
  try {
    return extractK6LabMetaFromParsed(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

function countPanelQueries(p: any): number {
  const pType = String(p?.type || '').toLowerCase();
  const rawTargets = Array.isArray(p?.targets) ? p.targets : [];
  const active = rawTargets.filter((t: any) => t && !t.hide && !t.disabled);
  if (['text', 'news', 'dashlist', 'alertlist', 'annolist'].includes(pType) && active.length === 0) {
    return 0;
  }
  const withExpr = active.filter((t: any) => {
    const expr = t.expr ?? t.promql ?? t.query ?? t.rawSql;
    return typeof expr === 'string' && expr.trim().length > 0;
  });
  return withExpr.length > 0 ? withExpr.length : active.length;
}

function extractClassicVarDefault(v: any, k6Vars: Record<string, string>): string {
  const name = String(v?.name || '').trim();
  if (name && Object.prototype.hasOwnProperty.call(k6Vars, name)) {
    return k6Vars[name];
  }
  const curVal = v?.current?.value;
  if (Array.isArray(curVal)) {
    const filtered = curVal.filter((x) => x !== '$__all');
    if (filtered.length > 0) return filtered.map(String).join('|');
    if (curVal.includes('$__all')) return String(v?.allValue || '.*');
  } else if (curVal !== undefined && curVal !== null && curVal !== '$__all') {
    return String(curVal);
  } else if (curVal === '$__all') {
    return String(v?.allValue || '.*');
  }
  if ((v?.type === 'constant' || v?.type === 'custom') && typeof v?.query === 'string' && !v.query.includes(',')) {
    return v.query.trim();
  }
  if (Array.isArray(v?.options) && v.options.length > 0) {
    const firstOpt = v.options.find((o: any) => o && o.value && o.value !== '$__all');
    if (firstOpt) return String(firstOpt.value);
  }
  return '';
}

/**
 * Единый детерминированный обход Classic Grafana / VictoriaMetrics / k6-lab JSON:
 * используется как для извлечения списка панелей (без клонирования дерева при keepKeys === undefined),
 * так и для фильтрации отмеченных панелей перед отправкой.
 */
function walkClassicJsonStructure(parsedRoot: any, keepKeys?: Set<string>): {
  filteredRoot: any;
  panels: DetectedPanelItem[];
} {
  const buildFiltered = keepKeys !== undefined;
  let seq = 0;
  const panels: DetectedPanelItem[] = [];

  const walkPanelList = (list: any[], initialSection: string): any[] => {
    let activeSection = initialSection;
    const out: any[] = [];

    for (const item of list) {
      if (!item || typeof item !== 'object') {
        if (buildFiltered && !keepKeys) out.push(item);
        continue;
      }
      const isRow =
        String(item.type || '').toLowerCase() === 'row' ||
        (Array.isArray(item.panels) && !Array.isArray(item.targets));

      if (isRow) {
        const rowTitle = String(item.title || '').trim() || activeSection;
        activeSection = rowTitle;
        if (Array.isArray(item.panels) && item.panels.length > 0) {
          const nextNested = walkPanelList(item.panels, rowTitle);
          if (buildFiltered && nextNested.length > 0) {
            out.push({ ...item, panels: nextNested });
          }
        }
        continue;
      }

      const key = `panel-${++seq}`;
      const title = String(item.title || `Панель #${seq}`).trim();
      const unit = String(item.fieldConfig?.defaults?.unit || item.yaxes?.[0]?.format || item.format || '').trim();
      const queryCount = countPanelQueries(item);
      panels.push({
        key,
        title,
        section: activeSection || undefined,
        type: String(item.type || 'timeseries'),
        unit,
        queryCount,
      });

      if (buildFiltered && keepKeys.has(key)) {
        out.push(item);
      }
    }

    return out;
  };

  if (Array.isArray(parsedRoot)) {
    const filteredList = walkPanelList(parsedRoot, '');
    return {
      filteredRoot: buildFiltered ? filteredList : parsedRoot,
      panels,
    };
  }

  const hasDashboardWrapper = Boolean(parsedRoot.dashboard && typeof parsedRoot.dashboard === 'object');
  const sourceDash = hasDashboardWrapper ? parsedRoot.dashboard : parsedRoot;

  if (!buildFiltered) {
    if (Array.isArray(sourceDash.panels)) {
      walkPanelList(sourceDash.panels, '');
    } else if (!Array.isArray(sourceDash.rows) && Array.isArray(sourceDash.targets)) {
      walkPanelList([sourceDash], '');
    }
    if (Array.isArray(sourceDash.rows)) {
      for (const r of sourceDash.rows) {
        if (r && Array.isArray(r.panels)) {
          walkPanelList(r.panels, String(r.title || '').trim());
        }
      }
    }
    return {
      filteredRoot: parsedRoot,
      panels,
    };
  }

  const dash = { ...sourceDash };

  if (Array.isArray(dash.panels)) {
    dash.panels = walkPanelList(dash.panels, '');
  } else if (!Array.isArray(dash.rows) && Array.isArray(dash.targets)) {
    const singleRes = walkPanelList([dash], '');
    return {
      filteredRoot: singleRes[0] || { ...dash, targets: [] },
      panels,
    };
  }

  if (Array.isArray(dash.rows)) {
    const nextRows: any[] = [];
    for (const r of dash.rows) {
      if (r && Array.isArray(r.panels)) {
        const sec = String(r.title || '').trim();
        const nextRowPanels = walkPanelList(r.panels, sec);
        if (nextRowPanels.length > 0) {
          nextRows.push({ ...r, panels: nextRowPanels });
        }
      }
    }
    dash.rows = nextRows;
  }

  return {
    filteredRoot: hasDashboardWrapper ? { ...parsedRoot, dashboard: dash } : dash,
    panels,
  };
}

function extractClassicVariables(dash: any, rootObj: any): DetectedVarItem[] {
  const k6Vars: Record<string, string> = {};
  const mergeK6 = (src: any) => {
    if (src && typeof src === 'object') {
      for (const [k, v] of Object.entries(src)) {
        if (k) k6Vars[k] = String(v ?? '');
      }
    }
  };
  mergeK6(rootObj?.x_k6lab?.variables || rootObj?.x_k6lab?.scriptVariables);
  mergeK6(dash?.x_k6lab?.variables || dash?.x_k6lab?.scriptVariables);

  const seen = new Set<string>();
  const vars: DetectedVarItem[] = [];
  const rawList = Array.isArray(dash?.templating?.list) ? dash.templating.list : [];

  for (const v of rawList) {
    if (!v || typeof v !== 'object') continue;
    const vType = String(v.type || 'query').toLowerCase();
    if (vType === 'datasource' || vType === 'adhoc') continue;
    const vName = String(v.name || '').trim();
    if (!vName || seen.has(vName)) continue;
    seen.add(vName);
    vars.push({
      name: vName,
      defaultValue: extractClassicVarDefault(v, k6Vars),
      typeLabel: vType,
    });
  }

  for (const [k, val] of Object.entries(k6Vars)) {
    if (!seen.has(k)) {
      seen.add(k);
      vars.push({
        name: k,
        defaultValue: val,
        typeLabel: 'k6-lab',
      });
    }
  }

  return vars;
}

function formatJsonSyntaxError(text: string, err: unknown): string {
  const rawMsg = err instanceof Error ? err.message : String(err ?? '');
  let locLabel = '';

  const lineColMatch = rawMsg.match(/line\s+(\d+)\s+column\s+(\d+)/i);
  const posMatch = rawMsg.match(/position\s+(\d+)/i);

  if (lineColMatch) {
    locLabel = ` (строка ${lineColMatch[1]}, столбец ${lineColMatch[2]})`;
  } else if (posMatch) {
    const pos = Math.max(0, Math.min(text.length, Number(posMatch[1]) || 0));
    let line = 1;
    let lastNewline = -1;
    for (let i = 0; i < pos; i++) {
      if (text.charCodeAt(i) === 10) {
        line++;
        lastNewline = i;
      }
    }
    const col = pos - lastNewline;
    locLabel = ` (строка ${line}, столбец ${col})`;
  }

  const hasTrailingComma = /,\s*[}\]]/.test(text);
  const hint = hasTrailingComma
    ? ' Проверьте лишнюю запятую перед «}» или «]».'
    : ' Проверьте парность скобок и кавычек.';

  return `Синтаксическая ошибка JSON${locLabel}: ${rawMsg}.${hint}`;
}

function validateYamlManifest(trimmed: string): string | null {
  const lines = trimmed.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (/^\s*#/.test(ln)) continue;
    if (/^ *\t+/.test(ln)) {
      return `Синтаксическая ошибка YAML (строка ${i + 1}): символы табуляции (Tab) недопустимы для отступов в YAML — используйте пробелы.`;
    }
  }

  const hasYamlKeyVal = /^\s*[A-Za-z0-9_.-]+\s*:(?:\s|$)/m.test(trimmed);
  if (!hasYamlKeyVal) {
    return 'Не удалось распознать JSON или YAML дашборда: текст не содержит объекта JSON ({…}) или полей YAML (ключ: значение).';
  }

  const hasDashboardKeys =
    /^\s*(?:apiVersion|kind|dashboard|panels|rows|spec|data|elements|targets|title)\s*:/m.test(trimmed);
  if (!hasDashboardKeys) {
    return 'В YAML не обнаружены секции дашборда (panels, spec, data, dashboard). Проверьте корректность манифеста.';
  }

  return null;
}

function inspectDashboardInput(text: string, fileName?: string): DashboardInspection | null {
  const trimmed = text.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('```')) {
    return {
      formatLabel: 'Markdown-блок',
      formatVariant: 'warning',
      dashboardTitle: fileName || '',
      panels: [],
      variables: [],
      canFilterClassicJson: false,
      parseError: 'Обнаружено обрамление Markdown (```). Вставьте чистый JSON или YAML без обёртки кода.',
    };
  }

  if (/^<!doctype\s+html\b|^<html\b/i.test(trimmed)) {
    return {
      formatLabel: 'HTML вместо дашборда',
      formatVariant: 'warning',
      dashboardTitle: fileName || '',
      panels: [],
      variables: [],
      canFilterClassicJson: false,
      parseError:
        'Вставлена HTML-страница вместо JSON/YAML дашборда. В Grafana откройте Share → Export → View JSON / Save to file.',
    };
  }

  if (/^https?:\/\/\S+$/i.test(trimmed)) {
    return {
      formatLabel: 'URL-ссылка',
      formatVariant: 'warning',
      dashboardTitle: fileName || '',
      panels: [],
      variables: [],
      canFilterClassicJson: false,
      parseError:
        'Вставлена ссылка URL вместо содержимого файла. Экспортируйте JSON или YAML дашборда из Grafana (Share → Export).',
    };
  }

  if (/^"[A-Za-z0-9_.-]+"\s*:/.test(trimmed)) {
    return {
      formatLabel: 'Неполный JSON',
      formatVariant: 'warning',
      dashboardTitle: fileName || '',
      panels: [],
      variables: [],
      canFilterClassicJson: false,
      parseError:
        'Похоже на фрагмент JSON без внешних фигурных скобок { … }. Скопируйте полный JSON дашборда или панели.',
    };
  }

  const looksLikeJson = trimmed[0] === '{' || trimmed[0] === '[';
  if (looksLikeJson) {
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object') {
        return {
          formatLabel: 'Неизвестный JSON',
          formatVariant: 'warning',
          dashboardTitle: fileName || '',
          panels: [],
          variables: [],
          canFilterClassicJson: false,
          parseError: 'JSON должен быть объектом дашборда или массивом панелей',
        };
      }

      // 1. Grafana 12 Schema v2 (v2alpha1 / v2beta1)
      if (
        !Array.isArray(parsed) &&
        (String(parsed.apiVersion || '').includes('dashboard.grafana.app/v2') ||
          (parsed.kind === 'Dashboard' && parsed.spec?.elements && typeof parsed.spec.elements === 'object'))
      ) {
        const elements = parsed.spec?.elements || {};
        const panels: DetectedPanelItem[] = [];
        let idx = 0;
        for (const [elKey, el] of Object.entries<any>(elements)) {
          if (!el || typeof el !== 'object') continue;
          if (el.kind && el.kind !== 'Panel') continue;
          const queries = el.spec?.data?.spec?.queries || el.spec?.queries || [];
          panels.push({
            key: `v2-${++idx}`,
            title: String(el.spec?.title || el.title || elKey),
            type: String(el.spec?.vizConfig?.kind || 'panel'),
            unit: String(el.spec?.vizConfig?.spec?.fieldConfig?.defaults?.unit || ''),
            queryCount: Array.isArray(queries) ? queries.length : 1,
          });
        }
        const rawVars = Array.isArray(parsed.spec?.variables) ? parsed.spec.variables : [];
        const variables: DetectedVarItem[] = rawVars
          .map((v: any) => {
            const sp = v?.spec || v;
            const nm = String(sp?.name || '').trim();
            if (!nm) return null;
            const cur = sp?.current?.value;
            return {
              name: nm,
              defaultValue: cur != null && cur !== '$__all' ? String(cur) : '',
              typeLabel: String(v?.kind || 'var').replace(/Variable$/i, '').toLowerCase(),
            };
          })
          .filter(Boolean) as DetectedVarItem[];

        return {
          formatLabel: `Grafana 12 (${parsed.apiVersion || 'Schema v2'})`,
          formatVariant: 'purple',
          dashboardTitle: String(parsed.spec?.title || parsed.metadata?.name || ''),
          panels,
          variables,
          canFilterClassicJson: false,
          parsedJson: parsed,
        };
      }

      // 2. Kubernetes ConfigMap
      if (!Array.isArray(parsed) && parsed.kind === 'ConfigMap' && parsed.data && typeof parsed.data === 'object') {
        return {
          formatLabel: 'Kubernetes ConfigMap',
          formatVariant: 'info',
          dashboardTitle: String(parsed.metadata?.name || fileName || ''),
          panels: [],
          variables: [],
          canFilterClassicJson: false,
          parsedJson: parsed,
        };
      }

      // 3. Perses Dashboard
      if (
        !Array.isArray(parsed) &&
        (parsed.kind === 'PersesDashboard' ||
          (parsed.spec?.panels &&
            !Array.isArray(parsed.spec.panels) &&
            typeof parsed.spec.panels === 'object' &&
            Array.isArray(parsed.spec?.layouts)))
      ) {
        const panels: DetectedPanelItem[] = Object.entries<any>(parsed.spec?.panels || {}).map(([k, p], i) => ({
          key: `perses-${i + 1}`,
          title: String(p?.spec?.display?.name || k),
          type: String(p?.spec?.plugin?.kind || 'TimeSeriesChart'),
          unit: '',
          queryCount: Array.isArray(p?.spec?.queries) ? p.spec.queries.length : 1,
        }));
        return {
          formatLabel: 'Perses Dashboard',
          formatVariant: 'purple',
          dashboardTitle: String(parsed.spec?.display?.name || parsed.metadata?.name || ''),
          panels,
          variables: [],
          canFilterClassicJson: false,
          parsedJson: parsed,
        };
      }

      // 4. Grafana App Platform CRD / Grizzly (spec.json или spec.panels)
      if (!Array.isArray(parsed) && parsed.apiVersion && parsed.kind && parsed.spec) {
        if (typeof parsed.spec.json === 'string') {
          const nested = inspectDashboardInput(parsed.spec.json, fileName);
          if (nested) {
            return {
              ...nested,
              formatLabel: `${parsed.kind} CRD`,
              formatVariant: 'info',
              canFilterClassicJson: false,
              parsedJson: parsed,
            };
          }
        }
        if (Array.isArray(parsed.spec.panels)) {
          const { panels } = walkClassicJsonStructure(parsed.spec);
          return {
            formatLabel: `${parsed.kind} (${parsed.apiVersion})`,
            formatVariant: 'info',
            dashboardTitle: String(parsed.spec.title || parsed.metadata?.name || ''),
            panels,
            variables: extractClassicVariables(parsed.spec, parsed),
            canFilterClassicJson: false,
            parsedJson: parsed,
          };
        }
      }

      // 5. Classic Grafana v4–v12 / VictoriaMetrics / k6-lab Export / Single Panel JSON
      const dash = !Array.isArray(parsed) && parsed.dashboard && typeof parsed.dashboard === 'object' ? parsed.dashboard : parsed;
      const isK6Export = Boolean(!Array.isArray(parsed) && (parsed.x_k6lab || dash?.x_k6lab));
      const isSinglePanel = !Array.isArray(parsed) && !Array.isArray(dash?.panels) && !Array.isArray(dash?.rows) && Array.isArray(dash?.targets);
      const rawLower = trimmed.slice(0, 12000).toLowerCase();
      const isVictoria = rawLower.includes('victoriametrics');

      const { panels } = walkClassicJsonStructure(parsed);
      const variables = Array.isArray(parsed) ? [] : extractClassicVariables(dash, parsed);

      const hasClassicPanelsContainer =
        Array.isArray(parsed) ||
        Array.isArray(dash?.panels) ||
        Array.isArray(dash?.rows) ||
        isSinglePanel ||
        isK6Export;

      if (!hasClassicPanelsContainer && panels.length === 0) {
        return {
          formatLabel: 'Панели не найдены',
          formatVariant: 'warning',
          dashboardTitle: Array.isArray(parsed) ? '' : String(dash?.title || fileName || ''),
          panels: [],
          variables: [],
          canFilterClassicJson: false,
          parseError:
            'В JSON не найдены панели дашборда (panels / rows / targets). Убедитесь, что вставлен экспорт дашборда или панели Grafana.',
        };
      }

      let formatLabel = 'Grafana Classic JSON';
      let formatVariant: DashboardInspection['formatVariant'] = 'success';
      if (isK6Export) {
        formatLabel = 'k6-lab Dashboard JSON';
        formatVariant = 'info';
      } else if (isSinglePanel) {
        formatLabel = 'Grafana Panel JSON';
        formatVariant = 'neutral';
      } else if (isVictoria) {
        formatLabel = 'VictoriaMetrics / Grafana JSON';
        formatVariant = 'purple';
      } else if (dash?.schemaVersion) {
        formatLabel = `Grafana JSON (schema v${dash.schemaVersion})`;
        formatVariant = 'success';
      }

      return {
        formatLabel,
        formatVariant,
        dashboardTitle: Array.isArray(parsed) ? '' : String(dash?.title || ''),
        panels,
        variables,
        canFilterClassicJson: panels.length > 1,
        parsedJson: parsed,
      };
    } catch (err: any) {
      return {
        formatLabel: 'Ошибка JSON',
        formatVariant: 'warning',
        dashboardTitle: fileName || '',
        panels: [],
        variables: [],
        canFilterClassicJson: false,
        parseError: formatJsonSyntaxError(trimmed, err),
      };
    }
  }

  // YAML манифесты (Grafana v2 YAML, CRD, ConfigMap, Grizzly, Perses)
  const yamlError = validateYamlManifest(trimmed);
  if (yamlError) {
    return {
      formatLabel: 'Ошибка формата',
      formatVariant: 'warning',
      dashboardTitle: fileName || '',
      panels: [],
      variables: [],
      canFilterClassicJson: false,
      parseError: yamlError,
    };
  }

  const head = trimmed.slice(0, 4000);
  const titleMatch = head.match(/^\s*(?:title|name):\s*["']?([^"'\r\n]+)["']?/m);
  let yamlLabel = 'YAML манифест дашборда';
  if (/dashboard\.grafana\.app\/v2/i.test(head)) yamlLabel = 'Grafana 12 Schema v2 (YAML)';
  else if (/kind:\s*ConfigMap/i.test(head)) yamlLabel = 'Kubernetes ConfigMap (YAML)';
  else if (/kind:\s*GrafanaDashboard/i.test(head)) yamlLabel = 'GrafanaDashboard CRD (YAML)';
  else if (/kind:\s*PersesDashboard/i.test(head)) yamlLabel = 'Perses Dashboard (YAML)';

  return {
    formatLabel: yamlLabel,
    formatVariant: 'info',
    dashboardTitle: titleMatch?.[1]?.trim() || fileName || '',
    panels: [],
    variables: [],
    canFilterClassicJson: false,
  };
}

interface DashboardPanelRowProps {
  panel: DetectedPanelItem;
  checked: boolean;
  selectable: boolean;
  onToggle: (panelKey: string, checked: boolean) => void;
}

const DashboardPanelRow = React.memo(function DashboardPanelRow({
  panel,
  checked,
  selectable,
  onToggle,
}: DashboardPanelRowProps) {
  const noQueries = panel.queryCount === 0;
  return (
    <label
      className={`flex items-center justify-between gap-2 px-3 py-1.5 transition-colors ${
        selectable ? 'cursor-pointer hover:bg-slate-50 dark:hover:bg-[#161f31]' : ''
      } ${noQueries ? 'opacity-55' : ''}`}
    >
      <div className="flex items-center gap-2 min-w-0 flex-1">
        {selectable && (
          <input
            type="checkbox"
            checked={checked}
            onChange={(e) => onToggle(panel.key, e.target.checked)}
            className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500/30"
          />
        )}
        {panel.section && (
          <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.2 text-[10px] font-medium text-slate-500 dark:bg-[#1c263a] dark:text-slate-400 max-w-[9rem] truncate">
            {panel.section}
          </span>
        )}
        <span className="font-medium text-slate-800 dark:text-slate-100 truncate">
          {panel.title}
        </span>
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        {panel.unit && <Badge variant="neutral">{panel.unit}</Badge>}
        <Badge variant={noQueries ? 'warning' : 'default'}>
          {panel.queryCount} запр.
        </Badge>
      </div>
    </label>
  );
});

function DashboardImportModalInner({ open, onClose, scriptId, onImported }: DashboardImportModalProps) {
  const [rawText, setRawText] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [fileContent, setFileContent] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [sourceId, setSourceId] = useState<number | null>(null);
  const [overwrite, setOverwrite] = useState(true);
  const [importing, setImporting] = useState(false);

  const [panelSearch, setPanelSearch] = useState('');
  const [selectedPanelKeys, setSelectedPanelKeys] = useState<Set<string>>(new Set());
  const [varOverrides, setVarOverrides] = useState<Record<string, string>>({});
  const [touchedVars, setTouchedVars] = useState<Set<string>>(new Set());
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const rawTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  const resetModalState = useCallback(() => {
    setRawText('');
    setFile(null);
    setFileContent('');
    setDragOver(false);
    setSourceId(null);
    setOverwrite(true);
    setImporting(false);
    setPanelSearch('');
    setSelectedPanelKeys(new Set());
    setVarOverrides({});
    setTouchedVars(new Set());
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }, []);

  useEffect(() => {
    if (!open) {
      resetModalState();
    }
  }, [open, resetModalState]);

  const handleCloseModal = useCallback(() => {
    if (importing) return;
    resetModalState();
    onClose();
  }, [importing, resetModalState, onClose]);

  const handleFileSelect = async (nextFile: File | null) => {
    setFile(nextFile);
    if (!nextFile) {
      setFileContent('');
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
      return;
    }
    setRawText('');
    try {
      const txt = await nextFile.text();
      setFileContent(txt);
    } catch {
      setFileContent('');
    }
  };

  const activeText = rawText.trim() ? rawText : fileContent;

  const inspection = useMemo(
    () => inspectDashboardInput(activeText, file?.name),
    [activeText, file?.name]
  );

  useEffect(() => {
    if (!inspection) {
      setSelectedPanelKeys(new Set());
      setVarOverrides({});
      setTouchedVars(new Set());
      setPanelSearch('');
      return;
    }
    const defaultKeys = inspection.panels
      .filter((p) => p.queryCount > 0)
      .map((p) => p.key);
    setSelectedPanelKeys(
      new Set(defaultKeys.length > 0 ? defaultKeys : inspection.panels.map((p) => p.key))
    );
    const nextVars: Record<string, string> = {};
    for (const v of inspection.variables) {
      nextVars[v.name] = v.defaultValue;
    }
    setVarOverrides(nextVars);
    setTouchedVars(new Set());
    setPanelSearch('');
  }, [inspection]);

  const deferredPanelSearch = useDeferredValue(panelSearch);

  const filteredPanels = useMemo(() => {
    if (!inspection) return EMPTY_PANELS;
    const q = deferredPanelSearch.trim().toLowerCase();
    if (!q) return inspection.panels;
    return inspection.panels.filter(
      (p) =>
        p.title.toLowerCase().includes(q) ||
        (p.section && p.section.toLowerCase().includes(q)) ||
        p.type.toLowerCase().includes(q)
    );
  }, [inspection, deferredPanelSearch]);

  const handleTogglePanel = useCallback((panelKey: string, nextChecked: boolean) => {
    setSelectedPanelKeys((prev) => {
      if (prev.has(panelKey) === nextChecked) return prev;
      const next = new Set(prev);
      if (nextChecked) next.add(panelKey);
      else next.delete(panelKey);
      return next;
    });
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file && !rawText.trim()) {
      toast.error('Выберите файл дашборда (.json / .yaml) или вставьте текст');
      return;
    }
    if (inspection?.parseError) {
      toast.error(inspection.parseError);
      return;
    }
    if (inspection?.canFilterClassicJson && inspection.panels.length > 0 && selectedPanelKeys.size === 0) {
      toast.warning('Выберите хотя бы одну панель для импорта');
      return;
    }

    setImporting(true);
    try {
      let sourcePayloadText = rawText.trim();
      if (file && !sourcePayloadText) {
        sourcePayloadText = fileContent || (await file.text().catch(() => ''));
      }

      const isPartialPanelSelection =
        Boolean(inspection?.canFilterClassicJson) &&
        Boolean(sourcePayloadText) &&
        selectedPanelKeys.size < (inspection?.panels.length ?? 0);

      let effectivePayloadForImport = sourcePayloadText.replace(/^\uFEFF/, '');
      const cachedParsedObj =
        inspection?.parsedJson !== undefined && sourcePayloadText === activeText.trim()
          ? inspection.parsedJson
          : undefined;

      let k6Meta: K6LabDashboardMeta | null = null;
      if (isPartialPanelSelection) {
        const parsedObj = cachedParsedObj ?? JSON.parse(effectivePayloadForImport);
        const { filteredRoot } = walkClassicJsonStructure(parsedObj, selectedPanelKeys);
        k6Meta = extractK6LabMetaFromParsed(filteredRoot);
        effectivePayloadForImport = JSON.stringify(filteredRoot);
      } else if (cachedParsedObj !== undefined) {
        k6Meta = extractK6LabMetaFromParsed(cachedParsedObj);
      } else if (effectivePayloadForImport) {
        k6Meta = extractK6LabMeta(effectivePayloadForImport);
      }

      const fd = new FormData();
      if (isPartialPanelSelection) {
        fd.append('json', effectivePayloadForImport);
      } else {
        if (file) fd.append('file', file);
        if (rawText.trim()) fd.append('json', rawText);
      }
      if (sourceId != null && sourceId > 0) fd.append('sourceId', String(sourceId));
      fd.append('overwrite', String(overwrite));

      let res = await apiUpload<DashboardImportResult>(`/api/v1/scripts/${scriptId}/charts/import-grafana`, fd);

      // Применяем маппинг переменных (отредактированных пользователем или из x_k6lab) и расширенные x_k6lab метаданные панелей
      let latestTemplates = res.templates || [];
      let latestVariables = res.variables || [];

      const existingVarMap = new Map<string, string>();
      for (const v of latestVariables) {
        if (v?.name) existingVarMap.set(v.name, String(v.value ?? ''));
      }

      const desiredVars = new Map<string, { val: string; force: boolean }>();
      if (k6Meta) {
        for (const [vName, vVal] of Object.entries(k6Meta.scriptVariables)) {
          desiredVars.set(vName, { val: vVal, force: overwrite });
        }
      }
      for (const [vName, vVal] of Object.entries(varOverrides)) {
        if (touchedVars.has(vName)) {
          desiredVars.set(vName, { val: vVal, force: true });
        } else if (!desiredVars.has(vName) && vVal.trim() !== '') {
          desiredVars.set(vName, { val: vVal, force: false });
        }
      }

      for (const [vName, { val: vVal, force }] of desiredVars.entries()) {
        const curVal = existingVarMap.get(vName);
        if (curVal === undefined || (force && curVal !== vVal)) {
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

      if (k6Meta && k6Meta.panels.length > 0) {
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
      }

      res = {
        ...res,
        templates: latestTemplates,
        variables: latestVariables,
      };

      resetModalState();
      onClose();
      onImported?.(res);
      toast.success(res.message);
    } catch (err: any) {
      toast.error(err?.message || 'Не удалось импортировать дашборд');
    } finally {
      setImporting(false);
    }
  };

  const totalPanels = inspection?.panels.length ?? 0;
  const selectedCount = selectedPanelKeys.size;
  const rawLineCount = useMemo(() => countLines(rawText), [rawText]);
  const isLargeRawText = rawText.length > LARGE_RAW_TEXT_BYTES;

  return (
    <Modal
      open={open}
      onClose={handleCloseModal}
      title="Импорт дашборда в графики отчёта"
      maxWidth="max-w-3xl"
    >
      <form className="space-y-4 text-xs" onSubmit={handleSubmit}>
        {/* Шаг 1: Файл или вставка JSON / YAML */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              1. Источник дашборда (JSON / YAML)
            </span>
            <span className="text-[11px] text-slate-400 dark:text-slate-500">
              Grafana v4–v12 · Schema v2 · VictoriaMetrics · CRD / ConfigMap · Perses
            </span>
          </div>

          {file ? (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 dark:border-[#2d3a54] dark:bg-[#0d1320]">
              <div className="flex items-center gap-2 min-w-0">
                <FileCode2 className="h-4 w-4 shrink-0 text-indigo-500 dark:text-indigo-400" />
                <span className="font-medium text-slate-900 dark:text-slate-100 truncate">{file.name}</span>
                <span className="text-[11px] text-slate-400 tabular-nums shrink-0">
                  {Math.max(1, Math.round(file.size / 1024))} КБ
                </span>
              </div>
              <button
                type="button"
                onClick={() => handleFileSelect(null)}
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-slate-500 hover:bg-slate-200/60 hover:text-rose-600 dark:text-slate-400 dark:hover:bg-[#1c263a] dark:hover:text-rose-400 cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
                Сбросить файл
              </button>
            </div>
          ) : (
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
                if (f) handleFileSelect(f);
              }}
              className={`rounded-lg border border-dashed px-3 py-2.5 transition-colors ${
                dragOver
                  ? 'border-indigo-500 bg-indigo-50/50 dark:border-indigo-400 dark:bg-indigo-500/10'
                  : 'border-slate-300 bg-slate-50/40 hover:border-indigo-400 dark:border-[#2d3a54] dark:bg-[#0d1320]/60 dark:hover:border-[#3e5075]'
              }`}
            >
              <label className="flex items-center justify-center gap-2 cursor-pointer py-0.5">
                <Upload className="h-4 w-4 text-indigo-500 dark:text-indigo-400 shrink-0" />
                <span className="font-medium text-slate-700 dark:text-slate-200">
                  Перетащите файл <code className="font-mono text-[11px]">.json / .yaml / .yml</code> или выберите на диске
                </span>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".json,.yaml,.yml,application/json,application/x-yaml,text/yaml"
                  onChange={(e) => handleFileSelect(e.target.files?.[0] || null)}
                  className="hidden"
                />
              </label>
            </div>
          )}

          {!file && (
            <div className="space-y-1.5">
              {isLargeRawText ? (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-indigo-200/90 bg-indigo-50/50 px-3 py-2.5 dark:border-indigo-500/35 dark:bg-indigo-500/10">
                  <div className="flex items-center gap-2 min-w-0">
                    <FileCode2 className="h-4 w-4 shrink-0 text-indigo-500 dark:text-indigo-400" />
                    <span className="font-medium text-slate-900 dark:text-slate-100 tabular-nums">
                      Загружен JSON-дашборд ({Math.max(1, Math.round(rawText.length / 1024))} КБ, {rawLineCount} строк)
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:border-indigo-300 hover:text-indigo-700 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-200 dark:hover:border-indigo-400/50 dark:hover:text-indigo-300 cursor-pointer transition-colors"
                    >
                      <Upload className="h-3 w-3" />
                      Заменить
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setRawText('');
                        setPanelSearch('');
                        requestAnimationFrame(() => rawTextareaRef.current?.focus());
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-300 dark:hover:border-rose-500/50 dark:hover:bg-rose-500/15 dark:hover:text-rose-300 cursor-pointer transition-colors"
                    >
                      <X className="h-3 w-3" />
                      Очистить
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  {rawText.length > 0 && (
                    <div className="flex items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                      <span className="tabular-nums">
                        Вставлено: {rawLineCount} стр. · {Math.max(1, Math.round(rawText.length / 1024))} КБ
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setRawText('');
                          setPanelSearch('');
                          requestAnimationFrame(() => rawTextareaRef.current?.focus());
                        }}
                        className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-600 hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-300 dark:hover:border-rose-500/50 dark:hover:bg-rose-500/15 dark:hover:text-rose-300 cursor-pointer transition-colors"
                      >
                        <X className="h-3 w-3" />
                        Очистить
                      </button>
                    </div>
                  )}
                  <Textarea
                    ref={rawTextareaRef}
                    rows={inspection && totalPanels > 0 ? 4 : 6}
                    value={rawText}
                    onPaste={(e) => {
                      const pasted = e.clipboardData?.getData('text');
                      if (!pasted) return;
                      const el = e.currentTarget;
                      const selStart = el.selectionStart ?? rawText.length;
                      const selEnd = el.selectionEnd ?? selStart;
                      const nextLen = rawText.length - (selEnd - selStart) + pasted.length;
                      if (nextLen > LARGE_RAW_TEXT_BYTES) {
                        e.preventDefault();
                        const combined =
                          rawText.length === 0
                            ? pasted
                            : rawText.slice(0, selStart) + pasted + rawText.slice(selEnd);
                        setRawText(combined);
                      }
                    }}
                    onChange={(e) => setRawText(e.target.value)}
                    placeholder="Или вставьте JSON / YAML экспортированного дашборда либо отдельной панели (Inspect → Panel JSON)…"
                    className="font-mono text-xs leading-relaxed"
                  />
                </>
              )}
            </div>
          )}

          {/* Строка автоопределения формата и сводки дашборда */}
          {inspection && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200/90 bg-slate-50/60 px-3 py-1.5 dark:border-[#232e44] dark:bg-[#0d1320]">
              <div className="flex flex-wrap items-center gap-2 min-w-0">
                <Badge variant={inspection.formatVariant} dot>
                  {inspection.formatLabel}
                </Badge>
                {inspection.dashboardTitle && (
                  <span className="font-medium text-slate-800 dark:text-slate-200 truncate max-w-xs">
                    {inspection.dashboardTitle}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                {totalPanels > 0 && <span>Панелей: {totalPanels}</span>}
                {inspection.variables.length > 0 && <span>Переменных: {inspection.variables.length}</span>}
              </div>
            </div>
          )}

          {inspection?.parseError && (
            <div className="flex items-start justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50/70 px-3 py-2 text-rose-700 dark:border-rose-500/40 dark:bg-rose-500/10 dark:text-rose-200">
              <div className="flex items-start gap-2 min-w-0">
                <AlertCircle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                <span className="leading-relaxed">{inspection.parseError}</span>
              </div>
              {(rawText.length > 0 || file) && (
                <button
                  type="button"
                  onClick={() => {
                    if (file) handleFileSelect(null);
                    setRawText('');
                    requestAnimationFrame(() => rawTextareaRef.current?.focus());
                  }}
                  className="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium text-rose-700 hover:bg-rose-100 dark:text-rose-200 dark:hover:bg-rose-500/25 cursor-pointer"
                >
                  Очистить
                </button>
              )}
            </div>
          )}
        </div>

        {/* Шаг 2: Целевой источник Prometheus и режим перезаписи */}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200/90 bg-white px-3 py-2 dark:border-[#232e44] dark:bg-[#0f1522]">
          <Switch
            checked={overwrite}
            onChange={setOverwrite}
            label={<span className="text-xs">Обновлять графики с совпадающим названием</span>}
          />
          <PromSourceSelect value={sourceId} onChange={setSourceId} alwaysVisible />
        </div>

        {/* Шаг 3: Маппинг обнаруженных переменных ($var) */}
        {inspection && inspection.variables.length > 0 && (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                <Variable className="h-3.5 w-3.5 text-indigo-500 dark:text-indigo-400" />
                <span>Переменные дашборда ({inspection.variables.length})</span>
              </span>
              <span className="text-[11px] text-slate-400 dark:text-slate-500">
                значения по умолчанию для скрипта
              </span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-36 overflow-y-auto rounded-lg border border-slate-200/90 bg-slate-50/40 p-2.5 dark:border-[#232e44] dark:bg-[#0d1320]/70">
              {inspection.variables.map((v) => (
                <div
                  key={v.name}
                  className="flex items-center gap-1.5 rounded-md border border-slate-200/80 bg-white px-2 py-1 dark:border-[#243047] dark:bg-[#111723]"
                >
                  <code className="font-mono text-[11px] font-semibold text-indigo-600 dark:text-indigo-300 truncate max-w-[7.5rem]" title={`$${v.name} (${v.typeLabel})`}>
                    ${v.name}
                  </code>
                  <span className="text-slate-300 dark:text-slate-600">=</span>
                  <input
                    type="text"
                    value={varOverrides[v.name] ?? ''}
                    onChange={(e) => {
                      const val = e.target.value;
                      setVarOverrides((prev) => ({ ...prev, [v.name]: val }));
                      setTouchedVars((prev) => {
                        const next = new Set(prev);
                        next.add(v.name);
                        return next;
                      });
                    }}
                    placeholder="значение…"
                    className="min-w-0 flex-1 bg-transparent font-mono text-[11px] text-slate-800 placeholder:text-slate-400 focus:outline-none dark:text-slate-100 dark:placeholder:text-slate-500"
                  />
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Шаг 4: Выбор панелей дашборда */}
        {inspection && totalPanels > 0 && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  <Layers className="h-3.5 w-3.5 text-indigo-500 dark:text-indigo-400" />
                  <span>Панели дашборда</span>
                </span>
                <span className="rounded-md bg-indigo-50/80 px-2 py-0.5 text-[11px] font-medium text-indigo-700 tabular-nums dark:bg-indigo-500/15 dark:text-indigo-200">
                  {inspection.canFilterClassicJson
                    ? `Выбрано ${selectedCount} из ${totalPanels} панелей`
                    : `Всего панелей: ${totalPanels}`}
                </span>
                {deferredPanelSearch.trim() && (
                  <span className="text-[11px] text-slate-400 dark:text-slate-500 tabular-nums">
                    показано {filteredPanels.length}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {totalPanels > 3 && (
                  <div className="relative w-52">
                    <Search className="h-3 w-3 text-slate-400 absolute left-2.5 top-2 pointer-events-none" />
                    <Input
                      value={panelSearch}
                      onChange={(e) => setPanelSearch(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape' && panelSearch) {
                          e.preventDefault();
                          e.stopPropagation();
                          setPanelSearch('');
                        }
                      }}
                      placeholder="Фильтр панелей…"
                      className="h-7 pl-7 pr-7 text-[11px]"
                    />
                    {panelSearch && (
                      <button
                        type="button"
                        onClick={() => setPanelSearch('')}
                        aria-label="Очистить фильтр панелей"
                        title="Очистить фильтр"
                        className="absolute right-2 top-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                )}

                {inspection.canFilterClassicJson && (
                  <div className="inline-flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        const next = new Set(selectedPanelKeys);
                        filteredPanels.forEach((p) => {
                          if (p.queryCount > 0 || p.type.toLowerCase() !== 'text') next.add(p.key);
                        });
                        setSelectedPanelKeys(next);
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50 hover:text-slate-900 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-300 dark:hover:bg-[#1d273b] cursor-pointer"
                    >
                      <CheckSquare className="h-3 w-3 text-indigo-500" />
                      Выбрать все
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const next = new Set(selectedPanelKeys);
                        filteredPanels.forEach((p) => next.delete(p.key));
                        setSelectedPanelKeys(next);
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50 hover:text-slate-900 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-300 dark:hover:bg-[#1d273b] cursor-pointer"
                    >
                      <Square className="h-3 w-3 text-slate-400" />
                      Снять выбор
                    </button>
                  </div>
                )}
              </div>
            </div>

            <div className="max-h-52 overflow-y-auto rounded-lg border border-slate-200/90 divide-y divide-slate-100 bg-white dark:border-[#232e44] dark:divide-[#1e283c] dark:bg-[#0f1522]">
              {filteredPanels.map((p) => (
                <DashboardPanelRow
                  key={p.key}
                  panel={p}
                  checked={selectedPanelKeys.has(p.key)}
                  selectable={inspection.canFilterClassicJson}
                  onToggle={handleTogglePanel}
                />
              ))}

              {filteredPanels.length === 0 && (
                <div className="flex flex-col items-center justify-center gap-2 py-5 text-center text-[11px] text-slate-500 dark:text-slate-400">
                  <span>Нет панелей по запросу «{deferredPanelSearch}»</span>
                  {panelSearch && (
                    <button
                      type="button"
                      onClick={() => setPanelSearch('')}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:border-indigo-300 hover:text-indigo-700 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-200 dark:hover:border-indigo-400/50 dark:hover:text-indigo-300 cursor-pointer"
                    >
                      <RotateCcw className="h-3 w-3" />
                      Сбросить фильтр
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Подвал действий */}
        <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-100 dark:border-[#1e283c]">
          <span className="text-[11px] text-slate-400 dark:text-slate-500">
            Макросы <code className="font-mono">$__rate_interval</code> и <code className="font-mono">$__interval</code> приводятся к{' '}
            <code className="font-mono">{'{range}'}</code>
          </span>
          <div className="flex items-center gap-2 shrink-0">
            <Button variant="outline" size="sm" onClick={handleCloseModal}>
              Отмена
            </Button>
            <Button
              type="submit"
              size="sm"
              loading={importing}
              disabled={Boolean(inspection?.parseError) || (Boolean(inspection?.canFilterClassicJson) && totalPanels > 0 && selectedCount === 0)}
            >
              {inspection?.canFilterClassicJson && totalPanels > 0
                ? `Импортировать (${selectedCount})`
                : 'Импортировать'}
            </Button>
          </div>
        </div>
      </form>
    </Modal>
  );
}

export const DashboardImportModal = React.memo(function DashboardImportModal(
  props: DashboardImportModalProps
) {
  if (!props.open) return null;
  return <DashboardImportModalInner {...props} />;
});
