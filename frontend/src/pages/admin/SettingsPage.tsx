import { type MutableRefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  Activity,
  AlertCircle,
  Braces,
  CheckCircle2,
  Eye,
  EyeOff,
  Maximize2,
  RotateCcw,
  Save,
  Undo2,
  XCircle,
} from 'lucide-react';
import { apiFetch } from '@/lib/api';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  Input,
  KpiTile,
  Modal,
  openModalStack,
  PageHeader,
  SegmentedControl,
  Select,
  Spinner,
  StatusDot,
  Switch,
  Textarea,
} from '@/components/ui/primitives';
import { PromSourcesCard } from '@/components/admin/PromSourcesCard';
import { HttpsTlsCard } from '@/components/admin/HttpsTlsCard';
import { PROM_SOURCES_QUERY_KEY } from '@/components/ui/PromSourceSelect';
import { useUnsavedChangesGuard } from '@/hooks/useUnsavedChangesGuard';

interface DiagStep {
  name: string;
  ok: boolean;
  detail?: string;
}

interface SettingsResponse {
  prometheus: {
    rwUrl: string;
    queryUrl: string;
    authType: 'NONE' | 'BASIC' | 'BEARER';
    user: string;
    hasSecret: boolean;
    grafanaUrlTpl: string;
    histogramMode: 'CLASSIC' | 'NATIVE';
    pushIntervalSec: number;
  };
  diagnostics: {
    running: boolean;
    passed: boolean;
    last?: {
      ok: boolean;
      at?: string;
      generator?: string;
      summary?: string;
      steps?: DiagStep[];
    } | null;
    progress?: DiagStep[] | null;
  };
  connectedGenerators: { id: number; name: string }[];
  chartStyle: {
    theme: string;
    width: number;
    height: number;
    legend: string;
    stats: boolean;
    maxLegend: number;
    autoWidth: boolean;
    sortBy: string;
    sortDir: string;
    absoluteTime: boolean;
    skipWarmup: boolean;
  };
  limits: {
    logLinesPerSec: number;
    retentionLogDays: number;
    retentionMetricsDays: number;
    allowMetrics: string;
    essentialMetrics?: string[];
    onlyNeededHistograms: boolean;
    urlNameTag: boolean;
  };
  agentPort?: number;
  requireDiagnostics?: boolean;
  metricNamesJson: string;
}

type SettingsTab = 'prom' | 'https' | 'reports' | 'storage';
type SettingsSectionKey = 'prom' | 'charts' | 'names' | 'limits';

function normalizeSettingsTab(raw: string | null): SettingsTab {
  if (raw === 'https') return 'https';
  if (raw === 'reports' || raw === 'charts' || raw === 'names') return 'reports';
  if (raw === 'storage' || raw === 'limits') return 'storage';
  return 'prom';
}

export function SettingsPage() {
  const qc = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const [tab, setTab] = useState<SettingsTab>(() => normalizeSettingsTab(searchParams.get('tab')));
  const [httpsVisited, setHttpsVisited] = useState<boolean>(
    () => normalizeSettingsTab(searchParams.get('tab')) === 'https'
  );
  const hydratedRef = useRef(false);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    const nextTab = normalizeSettingsTab(searchParams.get('tab'));
    setTab((prev) => (prev === nextTab ? prev : nextTab));
    if (nextTab === 'https') {
      setHttpsVisited(true);
    }
  }, [searchParams]);

  // Prometheus state
  const [rwUrl, setRwUrl] = useState('');
  const [queryUrl, setQueryUrl] = useState('');
  const [authType, setAuthType] = useState<'NONE' | 'BASIC' | 'BEARER'>('NONE');
  const [promUser, setPromUser] = useState('');
  const [promSecret, setPromSecret] = useState('');
  const [showPromSecret, setShowPromSecret] = useState(false);
  const [grafanaUrlTpl, setGrafanaUrlTpl] = useState('');
  const [histogramMode, setHistogramMode] = useState<'CLASSIC' | 'NATIVE'>('CLASSIC');
  const [pushIntervalSec, setPushIntervalSec] = useState(10);
  const [diagGenId, setDiagGenId] = useState('');

  // Chart style state
  const [theme, setTheme] = useState('DARK');
  const [width, setWidth] = useState(1100);
  const [height, setHeight] = useState(360);
  const [legend, setLegend] = useState('BOTTOM');
  const [stats, setStats] = useState(true);
  const [maxLegend, setMaxLegend] = useState(12);
  const [autoWidth, setAutoWidth] = useState(true);
  const [sortBy, setSortBy] = useState('MEAN');
  const [sortDir, setSortDir] = useState('DESC');
  const [absoluteTime, setAbsoluteTime] = useState(false);
  const [skipWarmup, setSkipWarmup] = useState(false);
  const [seriesCount, setSeriesCount] = useState<number>(6);
  const [naturalDim, setNaturalDim] = useState<{ w: number; h: number } | null>(null);
  const [zoomPreviewOpen, setZoomPreviewOpen] = useState(false);

  // Limits & storage state
  const [logLinesPerSec, setLogLinesPerSec] = useState(200);
  const [retentionLogDays, setRetentionLogDays] = useState(30);
  const [retentionMetricsDays, setRetentionMetricsDays] = useState(7);
  const [allowMetrics, setAllowMetrics] = useState('');
  const [onlyNeededHistograms, setOnlyNeededHistograms] = useState(true);
  const [urlNameTag, setUrlNameTag] = useState(true);

  // Metric names JSON
  const [metricNamesJson, setMetricNamesJson] = useState('{}');

  const { data, isLoading } = useQuery<SettingsResponse>({
    queryKey: ['settings'],
    queryFn: ({ signal }) => apiFetch('/api/v1/settings', { signal }),
    refetchInterval: (query) => (query.state.data?.diagnostics?.running ? 1500 : false),
    refetchIntervalInBackground: false,
  });

  const applyPromFromServer = useCallback((d: SettingsResponse) => {
    setRwUrl(d.prometheus.rwUrl ?? '');
    setQueryUrl(d.prometheus.queryUrl ?? '');
    setAuthType(d.prometheus.authType);
    setPromUser(d.prometheus.user ?? '');
    setPromSecret('');
    setGrafanaUrlTpl(d.prometheus.grafanaUrlTpl ?? '');
    setHistogramMode(d.prometheus.histogramMode);
    setPushIntervalSec(d.prometheus.pushIntervalSec);
  }, []);

  const applyChartsFromServer = useCallback((d: SettingsResponse) => {
    setTheme(d.chartStyle.theme === 'LIGHT' ? 'LIGHT' : 'DARK');
    setWidth(d.chartStyle.width);
    setHeight(d.chartStyle.height);
    setLegend(d.chartStyle.legend);
    setStats(d.chartStyle.stats);
    setMaxLegend(d.chartStyle.maxLegend);
    setAutoWidth(d.chartStyle.autoWidth);
    setSortBy(d.chartStyle.sortBy);
    setSortDir(d.chartStyle.sortDir);
    setAbsoluteTime(d.chartStyle.absoluteTime);
    setSkipWarmup(d.chartStyle.skipWarmup);
  }, []);

  const applyLimitsFromServer = useCallback((d: SettingsResponse) => {
    setLogLinesPerSec(d.limits.logLinesPerSec);
    setRetentionLogDays(d.limits.retentionLogDays);
    setRetentionMetricsDays(d.limits.retentionMetricsDays);
    setAllowMetrics(d.limits.allowMetrics ?? '');
    setOnlyNeededHistograms(d.limits.onlyNeededHistograms);
    setUrlNameTag(d.limits.urlNameTag);
  }, []);

  const applyNamesFromServer = useCallback((d: SettingsResponse) => {
    setMetricNamesJson(d.metricNamesJson || '{}');
  }, []);

  const applyServerStateToForms = useCallback(
    (d: SettingsResponse) => {
      applyPromFromServer(d);
      if (d.connectedGenerators.length > 0) {
        setDiagGenId((prev) => prev || String(d.connectedGenerators[0].id));
      }
      applyChartsFromServer(d);
      applyLimitsFromServer(d);
      applyNamesFromServer(d);
    },
    [applyPromFromServer, applyChartsFromServer, applyLimitsFromServer, applyNamesFromServer]
  );

  const isPromDirty = useMemo(() => {
    if (!data || !hydrated) return false;
    const p = data.prometheus;
    return (
      rwUrl !== (p.rwUrl ?? '') ||
      queryUrl !== (p.queryUrl ?? '') ||
      authType !== p.authType ||
      promUser !== (p.user ?? '') ||
      promSecret !== '' ||
      grafanaUrlTpl !== (p.grafanaUrlTpl ?? '') ||
      histogramMode !== p.histogramMode ||
      pushIntervalSec !== p.pushIntervalSec
    );
  }, [
    data,
    hydrated,
    rwUrl,
    queryUrl,
    authType,
    promUser,
    promSecret,
    grafanaUrlTpl,
    histogramMode,
    pushIntervalSec,
  ]);

  const isChartsDirty = useMemo(() => {
    if (!data || !hydrated) return false;
    const cs = data.chartStyle;
    const srvTheme = cs.theme === 'LIGHT' ? 'LIGHT' : 'DARK';
    return (
      theme !== srvTheme ||
      width !== cs.width ||
      height !== cs.height ||
      legend !== cs.legend ||
      stats !== cs.stats ||
      maxLegend !== cs.maxLegend ||
      autoWidth !== cs.autoWidth ||
      sortBy !== cs.sortBy ||
      sortDir !== cs.sortDir ||
      absoluteTime !== cs.absoluteTime ||
      skipWarmup !== cs.skipWarmup
    );
  }, [
    data,
    hydrated,
    theme,
    width,
    height,
    legend,
    stats,
    maxLegend,
    autoWidth,
    sortBy,
    sortDir,
    absoluteTime,
    skipWarmup,
  ]);

  const isLimitsDirty = useMemo(() => {
    if (!data || !hydrated) return false;
    const lim = data.limits;
    return (
      logLinesPerSec !== lim.logLinesPerSec ||
      retentionLogDays !== lim.retentionLogDays ||
      retentionMetricsDays !== lim.retentionMetricsDays ||
      allowMetrics !== (lim.allowMetrics ?? '') ||
      onlyNeededHistograms !== lim.onlyNeededHistograms ||
      urlNameTag !== lim.urlNameTag
    );
  }, [
    data,
    hydrated,
    logLinesPerSec,
    retentionLogDays,
    retentionMetricsDays,
    allowMetrics,
    onlyNeededHistograms,
    urlNameTag,
  ]);

  const isNamesDirty = useMemo(() => {
    if (!data || !hydrated) return false;
    return metricNamesJson !== (data.metricNamesJson || '{}');
  }, [data, hydrated, metricNamesJson]);

  const metricNamesError = useMemo(() => {
    const trimmed = metricNamesJson.trim();
    if (!trimmed) return 'Введите JSON-объект (например, {})';
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return 'Ожидается JSON-объект вида {"metric_key": "Человекочитаемое название"}';
      }
      return null;
    } catch {
      return 'Ошибка синтаксиса JSON — проверьте кавычки и запятые';
    }
  }, [metricNamesJson]);

  const handleFormatMetricNamesJson = () => {
    try {
      const parsed = JSON.parse(metricNamesJson.trim() || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        setMetricNamesJson(JSON.stringify(parsed, null, 2));
      }
    } catch {
      toast.error('Невозможно отформатировать: исправьте синтаксис JSON');
    }
  };

  const isPromDirtyRef = useRef(false);
  isPromDirtyRef.current = isPromDirty;
  const isChartsDirtyRef = useRef(false);
  isChartsDirtyRef.current = isChartsDirty;
  const isLimitsDirtyRef = useRef(false);
  isLimitsDirtyRef.current = isLimitsDirty;
  const isNamesDirtyRef = useRef(false);
  isNamesDirtyRef.current = isNamesDirty;

  const isReportsDirty = isChartsDirty || isNamesDirty;
  const isDirty = isPromDirty || isReportsDirty || isLimitsDirty;
  useUnsavedChangesGuard(isDirty);

  useEffect(() => {
    if (!data) return;
    if (!hydratedRef.current) {
      hydratedRef.current = true;
      setHydrated(true);
      applyServerStateToForms(data);
      return;
    }
    if (!diagGenId && data.connectedGenerators.length > 0) {
      setDiagGenId(String(data.connectedGenerators[0].id));
    }
    if (!isPromDirtyRef.current) applyPromFromServer(data);
    if (!isChartsDirtyRef.current) applyChartsFromServer(data);
    if (!isLimitsDirtyRef.current) applyLimitsFromServer(data);
    if (!isNamesDirtyRef.current) applyNamesFromServer(data);
  }, [
    data,
    diagGenId,
    applyServerStateToForms,
    applyPromFromServer,
    applyChartsFromServer,
    applyLimitsFromServer,
    applyNamesFromServer,
  ]);

  const invalidateDependentsSelectively = useCallback(
    (changedSections: ReadonlySet<SettingsSectionKey>) => {
      if (changedSections.has('prom')) {
        qc.invalidateQueries({ queryKey: PROM_SOURCES_QUERY_KEY });
      }
      if (changedSections.has('charts') || changedSections.has('names')) {
        qc.invalidateQueries({ queryKey: ['script-charts'] });
        qc.invalidateQueries({ queryKey: ['script-load'] });
      }
    },
    [qc]
  );

  const syncSectionAfterSave = async (
    sectionKey: SettingsSectionKey,
    applySection: (d: SettingsResponse) => void,
    dirtyRefToClear: MutableRefObject<boolean>,
    res?: any
  ) => {
    dirtyRefToClear.current = false;
    if (res && res.prometheus && res.chartStyle && res.limits) {
      applySection(res as SettingsResponse);
      qc.setQueryData(['settings'], res);
    } else {
      try {
        const fresh = await apiFetch<SettingsResponse>('/api/v1/settings');
        dirtyRefToClear.current = false;
        applySection(fresh);
        qc.setQueryData(['settings'], fresh);
      } catch {
        qc.invalidateQueries({ queryKey: ['settings'] });
      }
    }
    invalidateDependentsSelectively(new Set([sectionKey]));
  };

  const postPromSettings = () =>
    apiFetch('/api/v1/settings/prometheus', {
      method: 'POST',
      body: {
        rwUrl: rwUrl.trim(),
        queryUrl: queryUrl.trim(),
        authType,
        user: promUser.trim(),
        secret: promSecret || null,
        grafanaUrlTpl: grafanaUrlTpl.trim(),
        histogramMode,
        pushIntervalSec: Number(pushIntervalSec) || 10,
      },
    });

  const postChartSettings = () =>
    apiFetch('/api/v1/settings/report-charts', {
      method: 'POST',
      body: {
        theme,
        width: Number(width) || 1100,
        height: Number(height) || 360,
        legend,
        stats,
        maxLegend: Number(maxLegend) || 12,
        absoluteTime,
        autoWidth,
        sortBy,
        sortDir,
        skipWarmup,
      },
    });

  const postLimitsSettings = () =>
    apiFetch('/api/v1/settings/limits', {
      method: 'POST',
      body: {
        logLinesPerSec: Number(logLinesPerSec) || 200,
        retentionLogDays: Number(retentionLogDays) || 30,
        retentionMetricsDays: Number(retentionMetricsDays) || 7,
        allowMetrics,
        onlyNeededHistograms,
        urlNameTag,
      },
    });

  const postNamesSettings = () =>
    apiFetch('/api/v1/settings/metric-names', {
      method: 'POST',
      body: { json: metricNamesJson },
    });

  const promMut = useMutation({
    mutationFn: postPromSettings,
    onSuccess: async (res) => {
      toast.success('Параметры Prometheus сохранены');
      setPromSecret('');
      setShowPromSecret(false);
      await syncSectionAfterSave('prom', applyPromFromServer, isPromDirtyRef, res);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const diagMut = useMutation({
    mutationFn: (restart: boolean) =>
      apiFetch<{ ok: boolean; started?: boolean; restarted?: boolean; message?: string }>(
        '/api/v1/settings/diagnostics',
        {
          method: 'POST',
          body: { generatorId: Number(diagGenId), async: true, restart },
        }
      ),
    onMutate: (restart: boolean) => {
      qc.setQueryData<SettingsResponse>(['settings'], (old) =>
        old
          ? {
              ...old,
              diagnostics: {
                ...old.diagnostics,
                running: true,
                progress: [
                  {
                    name: 'Старт',
                    ok: true,
                    detail: restart ? 'Перезапуск проверки…' : 'Запуск проверки…',
                  },
                ],
              },
            }
          : old
      );
    },
    onSuccess: (r, restart) => {
      if (r.started === false) toast.info(r.message || 'Проверка уже выполняется');
      else if (r.restarted || restart) toast.info('Проверка перезапущена');
      else toast.info('Диагностика запущена — шаги обновляются в реальном времени');
      qc.invalidateQueries({ queryKey: ['settings'] });
    },
    onError: (e: Error) => {
      toast.error(e.message);
      qc.invalidateQueries({ queryKey: ['settings'] });
    },
  });

  const chartMut = useMutation({
    mutationFn: postChartSettings,
    onSuccess: async (res) => {
      toast.success('Параметры рендеринга отчётов сохранены');
      await syncSectionAfterSave('charts', applyChartsFromServer, isChartsDirtyRef, res);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const resetChartMut = useMutation({
    mutationFn: () => apiFetch('/api/v1/settings/report-charts/reset', { method: 'POST' }),
    onSuccess: async (res) => {
      toast.success('Стиль графиков сброшен к значениям по умолчанию');
      await syncSectionAfterSave('charts', applyChartsFromServer, isChartsDirtyRef, res);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const limitsMut = useMutation({
    mutationFn: postLimitsSettings,
    onSuccess: async (res) => {
      toast.success('Параметры хранения и фильтрации сохранены');
      await syncSectionAfterSave('limits', applyLimitsFromServer, isLimitsDirtyRef, res);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const namesMut = useMutation({
    mutationFn: postNamesSettings,
    onSuccess: async (res) => {
      toast.success('Словарь названий метрик сохранён');
      await syncSectionAfterSave('names', applyNamesFromServer, isNamesDirtyRef, res);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const handleSelectTab = useCallback(
    (next: SettingsTab) => {
      setTab(next);
      if (next === 'https') {
        setHttpsVisited(true);
      }
      setSearchParams(
        (prev) => {
          const sp = new URLSearchParams(prev);
          if (next === 'prom') sp.delete('tab');
          else sp.set('tab', next);
          return sp;
        },
        { replace: true }
      );
    },
    [setSearchParams]
  );

  const [savingAll, setSavingAll] = useState(false);

  const handleSaveAllDirty = async () => {
    if (!isDirty) return;
    if (isNamesDirty && metricNamesError) {
      handleSelectTab('reports');
      toast.error(`Словарь метрик: ${metricNamesError}`);
      return;
    }

    const dirtyProm = isPromDirty;
    const dirtyCharts = isChartsDirty;
    const dirtyNames = isNamesDirty;
    const dirtyLimits = isLimitsDirty;

    const tasks: Promise<{ key: SettingsSectionKey; res: any }>[] = [];
    if (dirtyProm) tasks.push(postPromSettings().then((res) => ({ key: 'prom', res })));
    if (dirtyCharts) tasks.push(postChartSettings().then((res) => ({ key: 'charts', res })));
    if (dirtyNames) tasks.push(postNamesSettings().then((res) => ({ key: 'names', res })));
    if (dirtyLimits) tasks.push(postLimitsSettings().then((res) => ({ key: 'limits', res })));

    if (tasks.length === 0) return;

    setSavingAll(true);
    try {
      const completed = await Promise.all(tasks);
      const savedKeys = new Set<SettingsSectionKey>(completed.map((c) => c.key));

      if (savedKeys.has('prom')) {
        isPromDirtyRef.current = false;
        setPromSecret('');
        setShowPromSecret(false);
      }
      if (savedKeys.has('charts')) isChartsDirtyRef.current = false;
      if (savedKeys.has('names')) isNamesDirtyRef.current = false;
      if (savedKeys.has('limits')) isLimitsDirtyRef.current = false;

      // Одиночное обновление снимка настроек после параллельного сохранения
      let fresh: SettingsResponse | null = null;
      if (
        completed.length === 1 &&
        completed[0].res &&
        completed[0].res.prometheus &&
        completed[0].res.chartStyle &&
        completed[0].res.limits
      ) {
        fresh = completed[0].res as SettingsResponse;
      } else {
        try {
          fresh = await apiFetch<SettingsResponse>('/api/v1/settings');
        } catch {
          qc.invalidateQueries({ queryKey: ['settings'] });
        }
      }

      if (fresh) {
        if (savedKeys.has('prom')) {
          isPromDirtyRef.current = false;
          applyPromFromServer(fresh);
        }
        if (savedKeys.has('charts')) {
          isChartsDirtyRef.current = false;
          applyChartsFromServer(fresh);
        }
        if (savedKeys.has('names')) {
          isNamesDirtyRef.current = false;
          applyNamesFromServer(fresh);
        }
        if (savedKeys.has('limits')) {
          isLimitsDirtyRef.current = false;
          applyLimitsFromServer(fresh);
        }
        qc.setQueryData(['settings'], fresh);
      }

      invalidateDependentsSelectively(savedKeys);
      toast.success('Настройки сохранены');
    } catch (e: any) {
      toast.error(e?.message || 'Ошибка при сохранении настроек');
      qc.invalidateQueries({ queryKey: ['settings'] });
    } finally {
      setSavingAll(false);
    }
  };

  const isAnyMutating =
    savingAll || promMut.isPending || chartMut.isPending || limitsMut.isPending || namesMut.isPending;

  const saveShortcutRef = useRef<() => void>(() => {});
  saveShortcutRef.current = () => {
    if (isDirty && !isAnyMutating) {
      void handleSaveAllDirty();
    }
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || openModalStack.length > 0) return;
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        !e.shiftKey &&
        (e.code === 'KeyS' || e.key.toLowerCase() === 's' || e.key.toLowerCase() === 'ы')
      ) {
        e.preventDefault();
        saveShortcutRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleRevertAllDirty = () => {
    if (!data) return;
    isPromDirtyRef.current = false;
    isChartsDirtyRef.current = false;
    isLimitsDirtyRef.current = false;
    isNamesDirtyRef.current = false;
    applyPromFromServer(data);
    applyChartsFromServer(data);
    applyLimitsFromServer(data);
    applyNamesFromServer(data);
    toast.info('Несохранённые изменения отменены');
  };

  const dirtySectionLabels = useMemo(() => {
    const list: string[] = [];
    if (isPromDirty) list.push('Prometheus');
    if (isChartsDirty) list.push('Графики');
    if (isNamesDirty) list.push('Словарь метрик');
    if (isLimitsDirty) list.push('Хранилище');
    return list;
  }, [isPromDirty, isChartsDirty, isNamesDirty, isLimitsDirty]);

  const rawPreviewUrl = useMemo(() => {
    const sp = new URLSearchParams({
      theme,
      width: String(width),
      height: String(height),
      legend,
      stats: String(stats),
      maxLegend: String(maxLegend),
      timeAxis: absoluteTime ? 'abs' : 'rel',
      autoWidth: String(autoWidth),
      sortBy,
      sortDir,
      skipWarmup: String(skipWarmup),
      seriesCount: String(seriesCount),
    });
    return `/api/v1/settings/report-charts/preview.png?${sp.toString()}`;
  }, [
    theme,
    width,
    height,
    legend,
    stats,
    maxLegend,
    absoluteTime,
    autoWidth,
    sortBy,
    sortDir,
    skipWarmup,
    seriesCount,
  ]);

  const [previewUrl, setPreviewUrl] = useState(rawPreviewUrl);
  const previewSyncedOnceRef = useRef(false);
  useEffect(() => {
    if (!previewSyncedOnceRef.current && data) {
      previewSyncedOnceRef.current = true;
      setPreviewUrl(rawPreviewUrl);
      return;
    }
    const timer = window.setTimeout(() => {
      setPreviewUrl(rawPreviewUrl);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [rawPreviewUrl, data]);

  if (isLoading && !data) return <Spinner label="Загрузка настроек платформы…" />;

  const diagRunning = !!data?.diagnostics?.running;

  return (
    <div className="space-y-4">
      <PageHeader
        title="Настройки платформы"
        badge={
          <div className="flex flex-wrap items-center gap-1.5">
            {data?.agentPort && <Badge variant="neutral">Агенты :{data.agentPort}</Badge>}
            <Badge
              variant={diagRunning ? 'info' : data?.diagnostics.passed ? 'success' : 'warning'}
              dot
              pulse={diagRunning}
            >
              {diagRunning
                ? 'Диагностика…'
                : data?.diagnostics.passed
                  ? 'Контур метрик подтверждён'
                  : 'Диагностика не подтверждена'}
            </Badge>
            {isDirty && (
              <Badge variant="warning" dot>
                Изменено: {dirtySectionLabels.join(', ')}
              </Badge>
            )}
          </div>
        }
        actions={
          <>
            {isDirty && (
              <Button variant="outline" size="sm" disabled={isAnyMutating} onClick={handleRevertAllDirty}>
                <Undo2 className="h-3.5 w-3.5" />
                Отменить изменения
              </Button>
            )}
            <Button
              variant="primary"
              size="sm"
              disabled={!isDirty}
              loading={isAnyMutating}
              title="Сохранить все изменённые разделы (Ctrl+S)"
              onClick={() => void handleSaveAllDirty()}
            >
              <Save className="h-3.5 w-3.5" />
              Сохранить настройки
              {isDirty && (
                <kbd className="ml-0.5 hidden sm:inline-block rounded bg-white/20 px-1.5 py-0.2 text-[10px] font-mono">
                  Ctrl+S
                </kbd>
              )}
            </Button>
          </>
        }
      >
        <SegmentedControl<SettingsTab>
          value={tab}
          onChange={handleSelectTab}
          options={[
            {
              value: 'prom',
              label: (
                <span className="inline-flex items-center gap-1.5">
                  <span>Prometheus и метрики</span>
                  {isPromDirty && <StatusDot tone="warning" className="h-1.5 w-1.5" />}
                </span>
              ),
            },
            {
              value: 'https',
              label: 'HTTPS и сертификаты',
            },
            {
              value: 'reports',
              label: (
                <span className="inline-flex items-center gap-1.5">
                  <span>Отчёты и выполнение</span>
                  {isReportsDirty && <StatusDot tone="warning" className="h-1.5 w-1.5" />}
                </span>
              ),
            },
            {
              value: 'storage',
              label: (
                <span className="inline-flex items-center gap-1.5">
                  <span>Хранилище и обслуживание</span>
                  {isLimitsDirty && <StatusDot tone="warning" className="h-1.5 w-1.5" />}
                </span>
              ),
            },
          ]}
        />
      </PageHeader>

      {/* Вкладка 1: Prometheus и метрики */}
      {tab === 'prom' && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            <Card className="lg:col-span-7">
              <CardHeader>
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Основной Prometheus / VictoriaMetrics
                  </span>
                  {isPromDirty && (
                    <Badge variant="warning" dot>
                      Не сохранено
                    </Badge>
                  )}
                </div>
                <Button
                  size="xs"
                  variant={isPromDirty ? 'primary' : 'outline'}
                  disabled={!isPromDirty}
                  loading={promMut.isPending}
                  onClick={() => promMut.mutate()}
                >
                  <Save className="h-3 w-3" />
                  Сохранить
                </Button>
              </CardHeader>
              <CardBody>
                <form
                  className="space-y-3.5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (isPromDirty && !promMut.isPending) {
                      promMut.mutate();
                    }
                  }}
                >
                  <button type="submit" className="sr-only" tabIndex={-1} aria-hidden="true" />
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Remote Write URL (запись с агентов k6)
                      </label>
                      <Input
                        value={rwUrl}
                        onChange={(e) => setRwUrl(e.target.value)}
                        onBlur={() => setRwUrl((v) => v.trim())}
                        placeholder="http://prometheus:9090/api/v1/write"
                        className="font-mono text-xs"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Query Base URL (чтение PromQL)
                      </label>
                      <Input
                        value={queryUrl}
                        onChange={(e) => setQueryUrl(e.target.value)}
                        onBlur={() => setQueryUrl((v) => v.trim())}
                        placeholder="http://prometheus:9090"
                        className="font-mono text-xs"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Авторизация
                      </label>
                      <Select
                        value={authType}
                        onChange={(e) => setAuthType(e.target.value as 'NONE' | 'BASIC' | 'BEARER')}
                      >
                        <option value="NONE">Без авторизации</option>
                        <option value="BASIC">Basic Auth</option>
                        <option value="BEARER">Bearer Token</option>
                      </Select>
                    </div>
                    {authType === 'BASIC' && (
                      <div>
                        <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                          Логин
                        </label>
                        <Input value={promUser} onChange={(e) => setPromUser(e.target.value)} />
                      </div>
                    )}
                    {authType !== 'NONE' && (
                      <div className={authType === 'BEARER' ? 'sm:col-span-2' : ''}>
                        <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                          {authType === 'BEARER' ? 'Bearer-токен' : 'Пароль'}{' '}
                          {data?.prometheus.hasSecret && (
                            <span className="font-normal text-slate-400">(пусто — не менять)</span>
                          )}
                        </label>
                        <div className="relative">
                          <Input
                            type={showPromSecret ? 'text' : 'password'}
                            value={promSecret}
                            onChange={(e) => setPromSecret(e.target.value)}
                            className="pr-8"
                          />
                          <button
                            type="button"
                            onClick={() => setShowPromSecret((v) => !v)}
                            className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                            title={showPromSecret ? 'Скрыть' : 'Показать'}
                            aria-label={showPromSecret ? 'Скрыть секрет' : 'Показать секрет'}
                          >
                            {showPromSecret ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Формат гистограмм k6
                      </label>
                      <Select
                        value={histogramMode}
                        onChange={(e) => setHistogramMode(e.target.value as 'CLASSIC' | 'NATIVE')}
                      >
                        <option value="CLASSIC">CLASSIC (_bucket)</option>
                        <option value="NATIVE">NATIVE Histograms</option>
                      </Select>
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Интервал отправки (5–60 с)
                      </label>
                      <Input
                        type="number"
                        min={5}
                        max={60}
                        value={pushIntervalSec}
                        onChange={(e) => setPushIntervalSec(Number(e.target.value))}
                        className="tabular-nums"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Шаблон ссылки Grafana
                      </label>
                      <Input
                        value={grafanaUrlTpl}
                        onChange={(e) => setGrafanaUrlTpl(e.target.value)}
                        onBlur={() => setGrafanaUrlTpl((v) => v.trim())}
                        placeholder="https://grafana/d/k6?var-testid={runId}"
                        className="font-mono text-xs"
                      />
                    </div>
                  </div>
                </form>
              </CardBody>
            </Card>

            <Card className="lg:col-span-5">
              <CardHeader>
                <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Сквозная проверка тракта метрик
                </span>
                <Badge
                  variant={diagRunning ? 'info' : data?.diagnostics.passed ? 'success' : 'warning'}
                  dot
                  pulse={diagRunning}
                >
                  {diagRunning ? 'Выполняется' : data?.diagnostics.passed ? 'Пройдена' : 'Не подтверждена'}
                </Badge>
              </CardHeader>
              <CardBody className="space-y-3">
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Неблокирующий тест: отправляет пробную метрику с онлайн-генератора в Remote Write и сверяет чтение по
                  Query API.
                </p>

                <div className="flex flex-col sm:flex-row gap-2">
                  <Select
                    value={diagGenId}
                    onChange={(e) => setDiagGenId(e.target.value)}
                    className="sm:flex-1"
                  >
                    <option value="">— Выберите онлайн-генератор —</option>
                    {data?.connectedGenerators.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.name}
                      </option>
                    ))}
                  </Select>
                  <div className="flex gap-1.5 shrink-0">
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={!diagGenId || diagRunning || diagMut.isPending}
                      loading={diagMut.isPending || diagRunning}
                      onClick={() => diagMut.mutate(false)}
                    >
                      <Activity className="h-3.5 w-3.5" />
                      {diagRunning ? 'Проверка…' : 'Проверить'}
                    </Button>
                    {diagRunning && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!diagGenId || diagMut.isPending}
                        title="Прервать текущую проверку и начать заново"
                        onClick={() => diagMut.mutate(true)}
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </div>
                </div>

                {diagRunning && (
                  <div className="rounded-lg border border-slate-200/90 bg-slate-50 p-3 space-y-2 text-xs dark:border-[#243047] dark:bg-[#0b0f18]">
                    <div className="flex items-center gap-2 font-medium text-indigo-700 dark:text-indigo-300">
                      <StatusDot tone="info" pulse />
                      <span>Выполняется фоновая проверка (30–60 с)…</span>
                    </div>
                    {(Array.isArray(data?.diagnostics?.progress) ? data!.diagnostics.progress! : []).map((s, idx) => (
                      <div key={idx} className="flex items-start gap-2">
                        {s.ok ? (
                          <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500 shrink-0 mt-0.5" />
                        ) : (
                          <XCircle className="h-3.5 w-3.5 text-rose-500 shrink-0 mt-0.5" />
                        )}
                        <div className="min-w-0">
                          <div className="font-medium text-slate-900 dark:text-slate-100">{s.name}</div>
                          {s.detail && (
                            <div className="text-slate-500 dark:text-slate-400 break-words">{s.detail}</div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {!diagRunning && data?.diagnostics.last && (
                  <div className="rounded-lg border border-slate-200/90 bg-slate-50 p-3 space-y-2 text-xs dark:border-[#243047] dark:bg-[#0b0f18]">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold text-slate-900 dark:text-slate-100">
                        {data.diagnostics.last.summary}
                      </span>
                      {data.diagnostics.last.at && (
                        <span className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                          {new Date(data.diagnostics.last.at).toLocaleString('ru-RU')}
                          {data.diagnostics.last.generator ? ` · ${data.diagnostics.last.generator}` : ''}
                        </span>
                      )}
                    </div>
                    {data.diagnostics.last.steps?.map((s, idx) => (
                      <div key={idx} className="flex items-start gap-2">
                        {s.ok ? (
                          <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500 shrink-0 mt-0.5" />
                        ) : (
                          <XCircle className="h-3.5 w-3.5 text-rose-500 shrink-0 mt-0.5" />
                        )}
                        <div className="min-w-0">
                          <div className="font-medium text-slate-800 dark:text-slate-200">{s.name}</div>
                          {s.detail && (
                            <div className="text-slate-500 dark:text-slate-400 break-words">{s.detail}</div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </CardBody>
            </Card>
          </div>

          <PromSourcesCard />
        </div>
      )}

      {/* Вкладка 2: HTTPS и сертификаты — остаётся смонтированной после первого открытия */}
      {(httpsVisited || tab === 'https') && (
        <HttpsTlsCard className={tab === 'https' ? '' : 'hidden'} />
      )}

      {/* Вкладка 3: Отчёты и выполнение */}
      {tab === 'reports' && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            <Card className="lg:col-span-5">
              <CardHeader>
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Рендеринг графиков отчёта (HTML / PDF / DOCX)
                  </span>
                  {isChartsDirty && (
                    <Badge variant="warning" dot>
                      Не сохранено
                    </Badge>
                  )}
                </div>
              </CardHeader>
              <CardBody className="space-y-3">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Тема оформления
                    </label>
                    <Select value={theme} onChange={(e) => setTheme(e.target.value)}>
                      <option value="DARK">Grafana Dark (Тёмная)</option>
                      <option value="LIGHT">Light (Светлая)</option>
                    </Select>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Положение легенды
                    </label>
                    <Select value={legend} onChange={(e) => setLegend(e.target.value)}>
                      <option value="BOTTOM">Снизу</option>
                      <option value="RIGHT">Справа</option>
                      <option value="LEFT">Слева</option>
                      <option value="NONE">Скрыть</option>
                    </Select>
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Ширина (px)
                    </label>
                    <Input
                      type="number"
                      value={width}
                      onChange={(e) => setWidth(Number(e.target.value))}
                      className="tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Высота (px)
                    </label>
                    <Input
                      type="number"
                      value={height}
                      onChange={(e) => setHeight(Number(e.target.value))}
                      className="tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Макс. серий
                    </label>
                    <Input
                      type="number"
                      value={maxLegend}
                      onChange={(e) => setMaxLegend(Number(e.target.value))}
                      className="tabular-nums"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Сортировка легенды
                    </label>
                    <Select value={sortBy} onChange={(e) => setSortBy(e.target.value)}>
                      <option value="NONE">По имени</option>
                      <option value="MAX">По Max</option>
                      <option value="MEAN">По Mean</option>
                      <option value="LAST">По Last</option>
                    </Select>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Направление
                    </label>
                    <Select value={sortDir} onChange={(e) => setSortDir(e.target.value)}>
                      <option value="DESC">По убыванию</option>
                      <option value="ASC">По возрастанию</option>
                    </Select>
                  </div>
                </div>

                <div className="space-y-2 pt-1">
                  <Switch
                    checked={stats}
                    onChange={setStats}
                    label="Таблица Min / Mean / Max / Last в легенде"
                  />
                  <Switch
                    checked={autoWidth}
                    onChange={setAutoWidth}
                    label="Авторасширение холста при длинных подписях серий"
                  />
                  <Switch
                    checked={absoluteTime}
                    onChange={setAbsoluteTime}
                    label="Абсолютное время ЧЧ:ММ на оси X вместо минут от старта"
                  />
                  <Switch
                    checked={skipWarmup}
                    onChange={setSkipWarmup}
                    label="Исключать участок прогрева (warmup) на графиках отчёта"
                  />
                </div>

                <div className="flex items-center justify-between pt-2.5 border-t border-slate-100 dark:border-[#1e283c]">
                  <Button
                    variant="outline"
                    size="xs"
                    loading={resetChartMut.isPending}
                    onClick={() => resetChartMut.mutate()}
                  >
                    <RotateCcw className="h-3 w-3" />
                    Сбросить по умолчанию
                  </Button>
                  <Button
                    size="xs"
                    variant={isChartsDirty ? 'primary' : 'outline'}
                    disabled={!isChartsDirty}
                    loading={chartMut.isPending}
                    onClick={() => chartMut.mutate()}
                  >
                    <Save className="h-3 w-3" />
                    Сохранить стиль
                  </Button>
                </div>
              </CardBody>
            </Card>

            <Card className="lg:col-span-7">
              <CardHeader>
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Предпросмотр серверного PNG-рендерера
                  </span>
                  {naturalDim && (
                    <Badge variant="neutral">
                      {naturalDim.w} × {naturalDim.h} px
                    </Badge>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <SegmentedControl
                    size="xs"
                    value={String(seriesCount)}
                    onChange={(v) => setSeriesCount(Number(v))}
                    options={[
                      { value: '4', label: '4 сер.' },
                      { value: '6', label: '6 сер.' },
                      { value: '12', label: '12 сер.' },
                    ]}
                  />
                  <Button variant="ghost" size="xs" onClick={() => setZoomPreviewOpen(true)} title="На весь экран">
                    <Maximize2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </CardHeader>
              <CardBody className="flex items-center justify-center bg-slate-50/70 dark:bg-[#0b0f18]">
                <img
                  src={previewUrl}
                  alt="Предпросмотр графика отчёта"
                  onClick={() => setZoomPreviewOpen(true)}
                  onLoad={(e) => {
                    const img = e.currentTarget;
                    if (img.naturalWidth && img.naturalHeight) {
                      setNaturalDim({ w: img.naturalWidth, h: img.naturalHeight });
                    }
                  }}
                  className="max-w-full rounded-lg border border-slate-200 dark:border-[#243047] cursor-zoom-in"
                />
              </CardBody>
            </Card>
          </div>

          {/* Словарь человекочитаемых имён метрик и параметры допуска запусков */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            <Card className="lg:col-span-8">
              <CardHeader>
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Словарь названий кастомных метрик в отчётах (JSON)
                  </span>
                  {isNamesDirty && (
                    <Badge variant="warning" dot>
                      Не сохранено
                    </Badge>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={!!metricNamesError}
                    onClick={handleFormatMetricNamesJson}
                    title="Отформатировать JSON с отступами"
                  >
                    <Braces className="h-3 w-3" />
                    Форматировать
                  </Button>
                  <Button
                    size="xs"
                    variant={isNamesDirty ? 'primary' : 'outline'}
                    disabled={!isNamesDirty || !!metricNamesError}
                    loading={namesMut.isPending}
                    onClick={() => namesMut.mutate()}
                  >
                    <Save className="h-3 w-3" />
                    Сохранить словарь
                  </Button>
                </div>
              </CardHeader>
              <CardBody className="space-y-2.5">
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Переопределяет отображаемые имена трендов и счётчиков k6 в сводных таблицах отчёта, например:{' '}
                  <code className="font-mono">{'{"gateway_latency": "Задержка API-шлюза, мс"}'}</code>
                </p>
                <Textarea
                  rows={7}
                  spellCheck={false}
                  className={`font-mono text-xs ${metricNamesError ? 'border-rose-400 focus:border-rose-500 dark:border-rose-500/70' : ''}`}
                  value={metricNamesJson}
                  onChange={(e) => setMetricNamesJson(e.target.value)}
                />
                {metricNamesError && (
                  <div className="flex items-center gap-1.5 text-xs text-rose-600 dark:text-rose-400">
                    <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                    <span>{metricNamesError}</span>
                  </div>
                )}
              </CardBody>
            </Card>

            <Card className="lg:col-span-4">
              <CardHeader>
                <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Режим выполнения тестов
                </span>
              </CardHeader>
              <CardBody className="space-y-3 text-xs">
                <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-200/90 bg-slate-50 px-3 py-2.5 dark:border-[#243047] dark:bg-[#0b0f18]">
                  <span className="text-slate-600 dark:text-slate-300">Допуск запусков по диагностике</span>
                  <Badge variant={data?.requireDiagnostics ? 'info' : 'warning'} dot>
                    {data?.requireDiagnostics ? 'Обязательна' : 'Отключена (dev)'}
                  </Badge>
                </div>
                <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-200/90 bg-slate-50 px-3 py-2.5 dark:border-[#243047] dark:bg-[#0b0f18]">
                  <span className="text-slate-600 dark:text-slate-300">Порт подключения агентов</span>
                  <code className="font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                    {data?.agentPort ?? '—'}
                  </code>
                </div>
                <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-200/90 bg-slate-50 px-3 py-2.5 dark:border-[#243047] dark:bg-[#0b0f18]">
                  <span className="text-slate-600 dark:text-slate-300">Активных онлайн-генераторов</span>
                  <code className="font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                    {data?.connectedGenerators.length ?? 0}
                  </code>
                </div>
              </CardBody>
            </Card>
          </div>
        </div>
      )}

      {/* Вкладка 4: Хранилище и обслуживание */}
      {tab === 'storage' && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <KpiTile
              label="Ротация логов"
              value={`${retentionLogDays} дн.`}
              meta="Автоочистка файлов логов запусков"
              tone="accent"
            />
            <KpiTile
              label="Хранение снимков"
              value={`${retentionMetricsDays} дн.`}
              meta="Локальные сводки результатов БД"
              tone="neutral"
            />
            <KpiTile
              label="Поток логов с агента"
              value={`${logLinesPerSec} стр/с`}
              meta="Защита от переполнения диска"
              tone="neutral"
            />
            <KpiTile
              label="Генераторы онлайн"
              value={data?.connectedGenerators.length ?? 0}
              meta={data?.agentPort ? `TCP/HTTP порт агентов :${data.agentPort}` : 'Подключённые узлы k6'}
              tone={(data?.connectedGenerators.length ?? 0) > 0 ? 'success' : 'warning'}
            />
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            <Card className="lg:col-span-5">
              <CardHeader>
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Политика хранения и ротации данных
                  </span>
                  {isLimitsDirty && (
                    <Badge variant="warning" dot>
                      Не сохранено
                    </Badge>
                  )}
                </div>
              </CardHeader>
              <CardBody className="space-y-3.5">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Хранение логов запусков на диске (дней)
                  </label>
                  <Input
                    type="number"
                    min={1}
                    value={retentionLogDays}
                    onChange={(e) => setRetentionLogDays(Number(e.target.value))}
                    className="tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Хранение снимков результатов и телеметрии в БД (дней)
                  </label>
                  <Input
                    type="number"
                    min={1}
                    value={retentionMetricsDays}
                    onChange={(e) => setRetentionMetricsDays(Number(e.target.value))}
                    className="tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Лимит приёма строк лога в секунду с одного агента
                  </label>
                  <Input
                    type="number"
                    min={10}
                    value={logLinesPerSec}
                    onChange={(e) => setLogLinesPerSec(Number(e.target.value))}
                    className="tabular-nums"
                  />
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                  Фоновое обслуживание автоматически очищает устаревшие логи и снимки старше указанного срока хранения.
                </p>
              </CardBody>
            </Card>

            <Card className="lg:col-span-7">
              <CardHeader>
                <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Фильтрация метрик и защита кардинальности TSDB
                </span>
                <Button
                  size="xs"
                  variant={isLimitsDirty ? 'primary' : 'outline'}
                  disabled={!isLimitsDirty}
                  loading={limitsMut.isPending}
                  onClick={() => limitsMut.mutate()}
                >
                  <Save className="h-3 w-3" />
                  Сохранить параметры
                </Button>
              </CardHeader>
              <CardBody className="space-y-3.5">
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Белый список метрик Remote Write (по одной маске на строку; пусто — отправлять все)
                  </label>
                  <Textarea
                    rows={5}
                    className="font-mono text-xs"
                    value={allowMetrics}
                    onChange={(e) => setAllowMetrics(e.target.value)}
                    placeholder={'k6_http_req_*\nk6_vus*\ncustom_metric_*'}
                  />
                  {data?.limits?.essentialMetrics && data.limits.essentialMetrics.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                      <span>Обязательные системные метрики (всегда включены):</span>
                      {data.limits.essentialMetrics.map((em) => (
                        <code
                          key={em}
                          className="rounded border border-slate-200/80 bg-slate-50 px-1.5 py-0.5 font-mono text-[11px] text-slate-700 dark:border-[#243047] dark:bg-[#0b0f18] dark:text-slate-300"
                        >
                          {em}
                        </code>
                      ))}
                    </div>
                  )}
                </div>

                <div className="space-y-2 pt-1">
                  <Switch
                    checked={onlyNeededHistograms}
                    onChange={setOnlyNeededHistograms}
                    label="Отправлять бакеты гистограмм только для метрик, используемых в отчёте и SLA"
                  />
                  <Switch
                    checked={urlNameTag}
                    onChange={setUrlNameTag}
                    label="Сохранять тег name (URL запроса) на HTTP-метриках (отключите при негруппированных динамических ID)"
                  />
                </div>
              </CardBody>
            </Card>
          </div>
        </div>
      )}

      {zoomPreviewOpen && (
        <Modal
          open={true}
          onClose={() => setZoomPreviewOpen(false)}
          title={`Предпросмотр рендерера${naturalDim ? ` (${naturalDim.w} × ${naturalDim.h} px)` : ''}`}
          maxWidth="max-w-6xl"
        >
          <img
            src={previewUrl}
            alt="Предпросмотр графика отчёта"
            className="w-full h-auto rounded-lg border border-slate-200 dark:border-[#243047]"
          />
        </Modal>
      )}
    </div>
  );
}
