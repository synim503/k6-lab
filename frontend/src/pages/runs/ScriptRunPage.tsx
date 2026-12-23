import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  AlertTriangle,
  Calendar,
  CalendarPlus,
  CheckCircle2,
  ChevronDown,
  Info,
  Layers,
  Pencil,
  Play,
  Server,
  Sliders,
} from 'lucide-react';
import { apiFetch } from '@/lib/api';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  Input,
  SegmentedControl,
  Select,
  Spinner,
  StatusDot,
  Switch,
  Textarea,
} from '@/components/ui/primitives';
import { BatchScheduleModal } from '@/components/schedule/BatchScheduleModal';
import { ScheduleTimeline, toLocalDatetimeValue } from '@/components/schedule/ScheduleTimeline';
import { cn, fmtDurationSec, groupProfilesByFolder } from '@/lib/utils';
import { ScriptHead } from '../scripts/ScriptHead';

type TimePreset = 'front' | 'back' | 'auto' | '+15m' | '+1h' | '22:00' | 'custom';

function extractGeneratorTags(g: any): string[] {
  if (Array.isArray(g?.tags)) {
    return g.tags.map((t: any) => String(t).trim()).filter(Boolean);
  }
  if (typeof g?.tags === 'string' && g.tags.trim()) {
    return g.tags
      .split(',')
      .map((t: string) => t.trim())
      .filter(Boolean);
  }
  return [];
}

function fmtRate(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  return n >= 100
    ? Math.round(n).toLocaleString('ru-RU')
    : (Math.round(n * 100) / 100).toLocaleString('ru-RU');
}

function ScriptRunPageInner() {
  const { id } = useParams<{ id: string }>();
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const qc = useQueryClient();

  const initialProf = searchParams.get('profile') || searchParams.get('profileId') || '';
  const fromRunParam = searchParams.get('fromRun') || '';

  const [mode, setMode] = useState<'now' | 'schedule'>(location.hash === '#schedule' ? 'schedule' : 'now');
  const [profileId, setProfileId] = useState<string>(initialProf);
  const [count, setCount] = useState<number>(1);
  const [countOverridden, setCountOverridden] = useState<boolean>(false);
  const [nowHosts, setNowHosts] = useState<number[]>([]);
  const [schHosts, setSchHosts] = useState<number[]>([]);
  const [httpDebug, setHttpDebug] = useState('');
  const [selectedFlags, setSelectedFlags] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
  const [liveControl, setLiveControl] = useState(false);
  const [liveStartPct, setLiveStartPct] = useState<number>(100);
  const [liveMaxPct, setLiveMaxPct] = useState<number>(200);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [showJsonPreview, setShowJsonPreview] = useState(false);

  // Schedule fields
  const [timePreset, setTimePreset] = useState<TimePreset>('auto');
  const [localRunAt, setLocalRunAt] = useState('');
  const [queuePos, setQueuePos] = useState<'' | 'front' | 'back'>('');
  const [shift, setShift] = useState(false);
  const [pctAllChip, setPctAllChip] = useState<number | null>(100);
  const [pctByOp, setPctByOp] = useState<Record<string, number>>({});
  const [envMode, setEnvMode] = useState<'script' | 'custom'>('script');
  const [envText, setEnvText] = useState('');

  const runInitUrl = useMemo(() => {
    const sp = new URLSearchParams();
    if (initialProf) sp.set('profile', initialProf);
    if (fromRunParam) sp.set('fromRun', fromRunParam);
    const qs = sp.toString();
    return `/api/v1/scripts/${id}/run-init${qs ? `?${qs}` : ''}`;
  }, [id, initialProf, fromRunParam]);

  const { data, isLoading } = useQuery({
    queryKey: ['script-run-init', id, initialProf, fromRunParam],
    queryFn: () => apiFetch(runInitUrl),
  });

  const hydratedScriptKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!data) return;
    const initKey = `${data.script?.id ?? id ?? ''}:${initialProf}:${fromRunParam}`;
    if (hydratedScriptKeyRef.current === initKey) return;
    hydratedScriptKeyRef.current = initKey;

    const pid = data.selectedProfileId != null ? String(data.selectedProfileId) : '';
    setProfileId(pid);
    const selProf = (data.profiles || []).find((p: any) => String(p.id) === pid);
    const profGenCount = selProf?.generatorCount != null ? Number(selProf.generatorCount) : null;
    setCount(Math.max(1, profGenCount || data.defaultCount || 1));
    setCountOverridden(false);
    const det = data.profileDetails?.[pid] || data.profileDetails?.[''] || {};
    setEnvText(det.envText || '');
    const nextPct: Record<string, number> = {};
    (det.opNames || []).forEach((n: string) => {
      nextPct[n] = 100;
    });
    setPctByOp(nextPct);
    setPctAllChip(100);
  }, [data, id, initialProf, fromRunParam]);

  useEffect(() => {
    setMode(location.hash === '#schedule' ? 'schedule' : 'now');
  }, [location.hash]);

  const switchMode = (nextMode: 'now' | 'schedule') => {
    setMode(nextMode);
    const hash = nextMode === 'schedule' ? '#schedule' : '';
    navigate({ pathname: location.pathname, search: location.search, hash }, { replace: true });
  };

  const handleProfileChange = (nextPid: string) => {
    setProfileId(nextPid);
    if (!countOverridden) {
      const selProf = (data?.profiles || []).find((p: any) => String(p.id) === String(nextPid));
      const nextGenCount = selProf?.generatorCount ?? data?.script?.generatorCount ?? data?.defaultCount ?? 1;
      setCount(Math.max(1, Number(nextGenCount) || 1));
    }
    const det = data?.profileDetails?.[nextPid] || data?.profileDetails?.[''] || {};
    if (envMode === 'script') {
      setEnvText(det.envText || '');
    }
    const nextPct: Record<string, number> = {};
    (det.opNames || []).forEach((n: string) => {
      nextPct[n] = 100;
    });
    setPctByOp(nextPct);
    setPctAllChip(100);
  };

  const applyTimePreset = (p: TimePreset) => {
    setTimePreset(p);
    if (p === 'front' || p === 'back') {
      setLocalRunAt('');
      setQueuePos(p);
      return;
    }
    setQueuePos('');
    if (p === 'auto') {
      setLocalRunAt('');
      return;
    }
    const d = new Date();
    if (p === '+15m') {
      d.setMinutes(d.getMinutes() + 15);
    } else if (p === '+1h') {
      d.setHours(d.getHours() + 1);
    } else if (p === '22:00') {
      d.setHours(22, 0, 0, 0);
      if (d <= new Date()) d.setDate(d.getDate() + 1);
    }
    setLocalRunAt(toLocalDatetimeValue(d.getTime()));
  };

  const activeHosts = mode === 'schedule' ? schHosts : nowHosts;
  const setActiveHosts = mode === 'schedule' ? setSchHosts : setNowHosts;
  const effectiveGenCount = activeHosts.length > 0 ? activeHosts.length : Math.max(1, count);

  const timelineUrl = useMemo(() => {
    if (!id || mode !== 'schedule') return undefined;
    const sp = new URLSearchParams();
    if (profileId) sp.set('profile', profileId);
    sp.set('count', String(effectiveGenCount));
    return `/api/v1/schedule/scripts/${id}/timeline?${sp.toString()}`;
  }, [id, mode, profileId, effectiveGenCount]);

  const generators: any[] = data?.generators || [];
  const profiles: any[] = data?.profiles || [];
  const profileDetails: Record<string, any> = data?.profileDetails || {};

  const selectedProfile = useMemo(
    () => profiles.find((p: any) => String(p.id) === String(profileId)),
    [profiles, profileId]
  );

  const activeDetail = useMemo(() => {
    return (
      profileDetails[profileId] ||
      profileDetails[''] || {
        title: 'Нагрузка скрипта',
        ops: [],
        errors: [],
        durationSec: 0,
        env: {},
      }
    );
  }, [profileDetails, profileId]);

  const allGeneratorTags = useMemo(() => {
    const set = new Set<string>();
    for (const g of generators) {
      for (const t of extractGeneratorTags(g)) {
        set.add(t);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'ru'));
  }, [generators]);

  // Smart detection of raw `externally-controlled` scenarios in active profile/plan
  const hasExternallyControlled = useMemo(() => {
    if ((activeDetail?.ops || []).some((o: any) => o?.executor === 'externally-controlled')) {
      return true;
    }
    const scenariosObj =
      activeDetail?.config?.scenarios ||
      activeDetail?.scenarios ||
      selectedProfile?.config?.scenarios ||
      selectedProfile?.scenarios ||
      data?.plan?.config?.scenarios;
    if (scenariosObj && typeof scenariosObj === 'object') {
      if (Object.values(scenariosObj).some((sc: any) => sc?.executor === 'externally-controlled')) {
        return true;
      }
    }
    const rawJson = activeDetail?.optionsJson || selectedProfile?.optionsJson || activeDetail?.k6OptionsJson;
    if (typeof rawJson === 'string' && rawJson.includes('externally-controlled')) {
      return true;
    }
    return false;
  }, [activeDetail, selectedProfile, data]);

  const effectiveLiveStartPct = Math.min(liveMaxPct, Math.max(1, Number(liveStartPct) || 1));

  // Calculated RPS and VU pool preview from active plan/profile details
  const planMetrics = useMemo(() => {
    const ops: any[] = activeDetail?.ops || [];
    let baseTotalRps = 0;
    let effectiveTotalRps = 0;
    let explicitBaseVus = 0;
    let maxSlaSec = 1;

    for (const o of ops) {
      const baseRate = Number(o?.ratePerSec) || 0;
      const opScale =
        mode === 'schedule' && pctByOp[o.name] != null && Number.isFinite(Number(pctByOp[o.name]))
          ? Number(pctByOp[o.name])
          : 100;
      const liveScale = liveControl ? effectiveLiveStartPct : 100;
      const combinedScale = (opScale * liveScale) / 100;

      baseTotalRps += baseRate * (opScale / 100);
      effectiveTotalRps += baseRate * (combinedScale / 100);

      const opVus = Number(o?.maxVUs ?? o?.preAllocatedVUs ?? o?.vus) || 0;
      explicitBaseVus += opVus;

      const slaSec = (Number(o?.slaThresholdMs) || 0) / 1000;
      if (slaSec > maxSlaSec) maxSlaSec = Math.min(10, slaSec);
    }

    const planBaseVus =
      Number(activeDetail?.maxVUs ?? activeDetail?.preAllocatedVUs ?? activeDetail?.vus ?? data?.plan?.maxVUs) ||
      explicitBaseVus;

    const ceilingTotalRps = baseTotalRps * (liveMaxPct / 100);
    const estimatedCeilingVus =
      planBaseVus > 0
        ? Math.max(effectiveGenCount, Math.ceil(planBaseVus * (liveMaxPct / 100)))
        : ceilingTotalRps > 0
          ? Math.max(effectiveGenCount * 2, Math.ceil(ceilingTotalRps * Math.max(1, maxSlaSec * 1.5)))
          : 0;

    const perGenCeilingVus =
      estimatedCeilingVus > 0 ? Math.max(1, Math.ceil(estimatedCeilingVus / effectiveGenCount)) : 0;

    return {
      opsCount: ops.length,
      baseTotalRps,
      effectiveTotalRps,
      ceilingTotalRps,
      estimatedCeilingVus,
      perGenCeilingVus,
      hasExplicitVus: planBaseVus > 0,
    };
  }, [activeDetail, data, mode, pctByOp, liveControl, effectiveLiveStartPct, liveMaxPct, effectiveGenCount]);

  if (isLoading || !data) return <Spinner label="Подготовка параметров запуска…" />;

  const {
    script,
    k6Flags = [],
    freeCount = 0,
    blockReason,
    autoSelectedProfile,
    pendingScheduleCount = 0,
  } = data;

  const parseCustomEnv = () => {
    if (envMode !== 'custom') return {};
    const out: Record<string, string> = {};
    envText.split(/\r?\n/).forEach((l) => {
      const t = l.trim();
      if (!t || t.startsWith('#')) return;
      const eq = t.indexOf('=');
      if (eq > 0) out[t.slice(0, eq).trim()] = t.slice(eq + 1);
    });
    return out;
  };

  const envCount =
    mode === 'schedule' && envMode === 'custom'
      ? Object.keys(parseCustomEnv()).length
      : Object.keys(activeDetail.env || {}).length;
  const changedOpsCount = mode === 'schedule' ? Object.values(pctByOp).filter((v) => Number(v) !== 100).length : 0;
  const activeFlagsCount = selectedFlags.length + (httpDebug ? 1 : 0);
  const customEnvActive = mode === 'schedule' && envMode === 'custom' ? 1 : 0;
  const customizationsCount = changedOpsCount + activeFlagsCount + customEnvActive;

  const loadEditUrl = `/scripts/${script.id}/load${profileId ? `?profile=${encodeURIComponent(profileId)}` : ''}`;

  const handleRunNow = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      const res = await apiFetch(`/api/v1/scripts/${id}/run`, {
        method: 'POST',
        body: {
          profileId: profileId ? Number(profileId) : null,
          count: nowHosts.length > 0 ? nowHosts.length : count,
          generatorIds: nowHosts,
          httpDebug,
          flags: selectedFlags,
          liveControl,
          liveStartPct: liveControl ? Math.min(liveMaxPct, liveStartPct) : null,
          liveMaxPct: liveControl ? liveMaxPct : null,
        },
      });
      toast.success(`Запуск #${res.runId} стартовал`);
      qc.invalidateQueries({ queryKey: ['runs'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
      qc.invalidateQueries({ queryKey: ['script', id] });
      qc.invalidateQueries({ queryKey: ['scripts'] });
      qc.invalidateQueries({ queryKey: ['generators'] });
      navigate(`/runs/${res.runId}`);
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      const parsedDate = localRunAt ? new Date(localRunAt) : null;
      const runAtIso = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate.toISOString() : null;
      const res = await apiFetch(`/api/v1/scripts/${id}/schedule`, {
        method: 'POST',
        body: {
          profileId: profileId ? Number(profileId) : null,
          runAt: queuePos ? null : runAtIso,
          queuePosition: queuePos || null,
          count: schHosts.length > 0 ? schHosts.length : count,
          generatorIds: schHosts,
          shift,
          intensityPct: pctByOp,
          envMode,
          env: parseCustomEnv(),
          httpDebug,
          flags: selectedFlags,
          liveControl,
          liveStartPct: liveControl ? effectiveLiveStartPct : null,
          liveMaxPct: liveControl ? liveMaxPct : null,
        },
      });
      qc.invalidateQueries({ queryKey: ['script-run-init', id] });
      qc.invalidateQueries({ queryKey: ['schedule-timeline'] });
      qc.invalidateQueries({ queryKey: ['schedule'] });
      qc.invalidateQueries({ queryKey: ['schedule-catalog-for-batch'] });
      toast.success(res.message || 'Запуск запланирован', {
        action: {
          label: 'Открыть расписание',
          onClick: () => navigate('/schedule'),
        },
      });
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const toggleTagGenerators = (tag: string) => {
    const matchingIds = generators
      .filter((g: any) => (mode === 'schedule' || g.availableForRuns) && extractGeneratorTags(g).includes(tag))
      .map((g: any) => g.id as number);
    if (matchingIds.length === 0) return;
    setActiveHosts((prev) => {
      const allSelected = matchingIds.every((gid) => prev.includes(gid));
      if (allSelected) {
        return prev.filter((gid) => !matchingIds.includes(gid));
      }
      return Array.from(new Set([...prev, ...matchingIds]));
    });
  };

  const blocked = Boolean(blockReason) || generators.length === 0 || (activeDetail.errors?.length || 0) > 0;
  const insufficientFreeNow = mode === 'now' && nowHosts.length === 0 && freeCount < count;
  const expectedProfileGens =
    selectedProfile?.generatorCount != null && Number(selectedProfile.generatorCount) > 0
      ? Number(selectedProfile.generatorCount)
      : null;
  const hasGenCountMismatch = expectedProfileGens !== null && effectiveGenCount !== expectedProfileGens;

  const scriptVersionLabel =
    script?.versionNumber != null
      ? `v${script.versionNumber}`
      : script?.currentVersion != null
        ? `v${script.currentVersion}`
        : null;

  const planPreviewJson = JSON.stringify(
    {
      scriptId: Number(script.id),
      profile: activeDetail.title || 'Нагрузка скрипта',
      generators: activeHosts.length > 0 ? { ids: activeHosts } : { autoCount: effectiveGenCount },
      controlMode: liveControl
        ? {
            type: 'live-per-method',
            startPct: effectiveLiveStartPct,
            maxCeilingPct: liveMaxPct,
            estimatedVuPool: planMetrics.estimatedCeilingVus || undefined,
          }
        : { type: 'profile-plan' },
      durationSec: activeDetail.durationSec || null,
      operations: (activeDetail.ops || []).map((o: any) => {
        const opScale =
          mode === 'schedule' && pctByOp[o.name] != null && Number.isFinite(Number(pctByOp[o.name]))
            ? Number(pctByOp[o.name])
            : 100;
        const liveScale = liveControl ? effectiveLiveStartPct : 100;
        const baseRate = Number(o.ratePerSec) || 0;
        return {
          name: o.name,
          exec: o.execFn,
          executor: liveControl ? 'live-arrival-rate' : o.executor || 'default',
          targetRps: baseRate > 0 ? Math.round(baseRate * ((opScale * liveScale) / 10000) * 100) / 100 : null,
          sla: o.slaThresholdMs ? `p${o.slaPercentile} <= ${Math.round(o.slaThresholdMs)}ms` : null,
        };
      }),
      flags: selectedFlags.length > 0 ? selectedFlags : undefined,
      httpDebug: httpDebug || undefined,
    },
    null,
    2
  );

  return (
    <div className="space-y-3.5">
      <ScriptHead script={script} />

      {blockReason && (
        <div className="rounded-xl border border-rose-200 bg-rose-50/90 px-4 py-2.5 text-xs font-medium text-rose-900 dark:border-rose-500/35 dark:bg-rose-500/10 dark:text-rose-200 flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0" />
          <span>{blockReason}</span>
        </div>
      )}

      {autoSelectedProfile && (
        <div className="rounded-xl border border-indigo-200 bg-indigo-50/80 px-4 py-2.5 text-xs text-indigo-900 dark:border-indigo-500/35 dark:bg-indigo-500/10 dark:text-indigo-200 flex items-center gap-2">
          <Info className="h-4 w-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
          <span>
            Базовая нагрузка скрипта не задана — автоматически выбран готовый профиль нагрузки.
          </span>
        </div>
      )}

      {activeDetail.errors?.length > 0 && (
        <div className="space-y-2">
          {activeDetail.errors.map((err: string, idx: number) => (
            <div
              key={idx}
              className="rounded-xl border border-rose-200 bg-rose-50/90 px-4 py-2.5 text-xs text-rose-900 dark:border-rose-500/35 dark:bg-rose-500/10 dark:text-rose-200 flex flex-wrap items-center justify-between gap-2"
            >
              <span className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0" />
                <span>{err}</span>
              </span>
              <Link to={loadEditUrl} className="font-semibold underline hover:no-underline">
                Открыть нагрузку →
              </Link>
            </div>
          ))}
        </div>
      )}

      {/* Верхняя панель режима запуска */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <SegmentedControl<'now' | 'schedule'>
          value={mode}
          onChange={switchMode}
          options={[
            {
              value: 'now',
              label: (
                <span className="inline-flex items-center gap-1.5">
                  <Play className="h-3.5 w-3.5 fill-current" />
                  Запустить сейчас
                </span>
              ),
            },
            {
              value: 'schedule',
              label: (
                <span className="inline-flex items-center gap-1.5">
                  <Calendar className="h-3.5 w-3.5" />
                  Запланировать запуск
                </span>
              ),
              count: pendingScheduleCount > 0 ? pendingScheduleCount : undefined,
            },
          ]}
        />

        <div className="flex flex-wrap items-center gap-2">
          {mode === 'schedule' && profiles.length > 0 && (
            <Button variant="secondary" size="sm" onClick={() => setBatchOpen(true)}>
              <Layers className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
              Пакет профилей ({profiles.length})
            </Button>
          )}
          <Link to="/schedule">
            <Button variant="outline" size="sm">
              <Calendar className="h-3.5 w-3.5" />
              Расписание и очередь
            </Button>
          </Link>
        </div>
      </div>

      {/* Двухколоночный экран запуска (8 / 4) */}
      <form
        id="script-launch-form"
        onSubmit={mode === 'now' ? handleRunNow : handleSchedule}
        className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start"
      >
        <div className="lg:col-span-8 space-y-3.5">
          {/* Блок расписания и таймлайна (только в режиме планирования) */}
          {mode === 'schedule' && (
            <Card>
              <CardHeader>
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
                  <Calendar className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                  <span>Окно запуска и таймлайн занятости</span>
                </div>
                {pendingScheduleCount > 0 && (
                  <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                    В очереди: <strong className="text-slate-800 dark:text-slate-200">{pendingScheduleCount}</strong> ·{' '}
                    <Link to="/schedule" className="text-indigo-600 dark:text-indigo-400 hover:underline">
                      открыть
                    </Link>
                  </span>
                )}
              </CardHeader>
              <CardBody className="space-y-3.5">
                <ScheduleTimeline
                  endpointUrl={timelineUrl}
                  defaultHours={6}
                  interactive
                  selectedLocalAt={localRunAt}
                  queuePosition={queuePos}
                  neededCount={count}
                  pickedGeneratorIds={schHosts}
                  onSelectLocalAt={(val) => {
                    setLocalRunAt(val);
                    setQueuePos('');
                    setTimePreset('custom');
                  }}
                />

                <div className="grid grid-cols-1 md:grid-cols-12 gap-3.5 items-start">
                  <div className="md:col-span-7 space-y-2">
                    <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200">
                      Время старта
                    </label>
                    <Input
                      type="datetime-local"
                      value={localRunAt}
                      onChange={(e) => {
                        setLocalRunAt(e.target.value);
                        setQueuePos('');
                        setTimePreset('custom');
                      }}
                      className="h-8 text-xs max-w-xs tabular-nums"
                    />
                    <div className="flex flex-wrap gap-1.5">
                      {(
                        [
                          ['front', 'В начало очереди'],
                          ['back', 'В конец очереди'],
                          ['auto', 'Ближайшее авто'],
                          ['+15m', '+15 мин'],
                          ['+1h', '+1 час'],
                          ['22:00', '22:00'],
                        ] as const
                      ).map(([key, label]) => (
                        <button
                          key={key}
                          type="button"
                          onClick={() => applyTimePreset(key)}
                          className={cn(
                            'rounded-md px-2.5 py-1 text-xs font-medium border transition-colors cursor-pointer',
                            timePreset === key
                              ? 'border-indigo-600 bg-indigo-600 text-white dark:border-indigo-500 dark:bg-indigo-500'
                              : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-200 dark:hover:bg-[#1d273b]'
                          )}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    <div className="text-xs text-indigo-600 dark:text-indigo-300 font-medium">
                      {queuePos === 'front'
                        ? 'Позиция: первым в очереди — сразу после завершения текущего теста.'
                        : queuePos === 'back'
                          ? 'Позиция: в конец очереди — после всех ожидающих прогонов.'
                          : !localRunAt
                            ? 'Ближайшее свободное окно генераторов подберётся автоматически.'
                            : `Запланировано на ${localRunAt.replace('T', ' ')}`}
                    </div>
                  </div>

                  <div className="md:col-span-5 rounded-lg border border-slate-200/90 bg-slate-50/70 p-3 dark:border-[#232e44] dark:bg-[#0d1320]">
                    <Switch
                      checked={shift}
                      onChange={setShift}
                      label={
                        <span className="text-xs font-medium text-slate-700 dark:text-slate-200">
                          Сдвигать старт раньше, если генераторы освободятся досрочно
                        </span>
                      }
                    />
                  </div>
                </div>
              </CardBody>
            </Card>
          )}

          {/* 1. Профиль и версия скрипта */}
          <Card>
            <CardHeader>
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
                <Layers className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                <span>Профиль и версия скрипта</span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="neutral">{scriptVersionLabel ? `Скрипт ${scriptVersionLabel}` : 'Текущая версия'}</Badge>
                <Link
                  to={loadEditUrl}
                  className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline"
                >
                  <Pencil className="h-3 w-3" />
                  Настроить профиль
                </Link>
              </div>
            </CardHeader>
            <CardBody className="space-y-3">
              <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
                <div className="md:col-span-8">
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <label className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                      Профиль нагрузки
                    </label>
                    {mode === 'schedule' && profiles.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setBatchOpen(true)}
                        className="text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                      >
                        Выбрать пакет профилей →
                      </button>
                    )}
                  </div>
                  <Select value={profileId} onChange={(e) => handleProfileChange(e.target.value)}>
                    <option value="">
                      {data.baseOk ? 'Нагрузка скрипта (базовая конфигурация)' : 'Нагрузка скрипта (не описана)'}
                    </option>
                    {groupProfilesByFolder<any>(profiles).map((grp) =>
                      grp.folder ? (
                        <optgroup key={grp.folder} label={`📁 ${grp.folder}`}>
                          {grp.items.map((p: any) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </optgroup>
                      ) : (
                        grp.items.map((p: any) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))
                      )
                    )}
                  </Select>
                </div>

                <div className="md:col-span-4">
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Сценарий / версия
                  </label>
                  <div className="flex h-8.5 items-center justify-between rounded-lg border border-slate-200 bg-slate-50/80 px-3 text-xs text-slate-700 dark:border-[#2d3a54] dark:bg-[#0d1320] dark:text-slate-200">
                    <span className="truncate font-medium" title={script.name}>
                      {script.name}
                    </span>
                    <span className="ml-2 font-mono text-[11px] text-slate-500 dark:text-slate-400 shrink-0 tabular-nums">
                      {scriptVersionLabel || `#${script.id}`}
                    </span>
                  </div>
                </div>
              </div>

              {/* Компактные сводные пилюли выбранного профиля */}
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                <Badge variant="neutral">Операций: {planMetrics.opsCount}</Badge>
                <Badge variant="neutral">
                  Длительность: {activeDetail.durationSec > 0 ? fmtDurationSec(activeDetail.durationSec) : '—'}
                </Badge>
                <Badge variant={planMetrics.baseTotalRps > 0 ? 'info' : 'neutral'}>
                  {planMetrics.baseTotalRps > 0
                    ? `План: ${fmtRate(planMetrics.baseTotalRps)} оп/с`
                    : 'Режим: по VU сценария'}
                </Badge>
                {expectedProfileGens !== null && (
                  <Badge variant="neutral">Расчёт профиля: {expectedProfileGens} ген.</Badge>
                )}
                <Badge variant="neutral">ENV: {envCount}</Badge>
              </div>
            </CardBody>
          </Card>

          {/* 2. Генераторы и политика распределения */}
          <Card>
            <CardHeader>
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
                <Server className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                <span>Генераторы и политика отказоустойчивости</span>
              </div>
              {generators.length > 0 && (
                <Badge
                  variant={freeCount >= effectiveGenCount ? 'success' : freeCount > 0 ? 'warning' : 'danger'}
                  dot
                >
                  свободно {freeCount} из {generators.length}
                </Badge>
              )}
            </CardHeader>
            <CardBody className="space-y-3">
              {generators.length === 0 ? (
                <div className="rounded-lg border border-rose-200 bg-rose-50/70 px-3.5 py-2.5 text-xs text-rose-900 dark:border-rose-500/35 dark:bg-rose-500/10 dark:text-rose-200">
                  Подключённых генераторов нет —{' '}
                  <Link to="/generators?add=1" className="font-semibold underline">
                    добавьте генератор нагрузки
                  </Link>
                  .
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <label className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                        Количество узлов:
                      </label>
                      <Input
                        type="number"
                        min={1}
                        max={Math.max(1, generators.length)}
                        value={effectiveGenCount}
                        readOnly={activeHosts.length > 0}
                        onChange={(e) => {
                          setCount(Math.max(1, Number(e.target.value) || 1));
                          setCountOverridden(true);
                        }}
                        className="h-8 w-24 text-xs font-mono tabular-nums"
                      />
                      <span className="text-xs text-slate-500 dark:text-slate-400">
                        {activeHosts.length > 0
                          ? 'фиксированный список узлов (нагрузка делится поровну)'
                          : 'автовыбор свободных онлайн-узлов · равномерная балансировка RPS'}
                      </span>
                    </div>

                    {activeHosts.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setActiveHosts([])}
                        className="text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                      >
                        Сбросить ручной выбор ({activeHosts.length})
                      </button>
                    )}
                  </div>

                  {hasGenCountMismatch && (
                    <div className="rounded-lg border border-amber-300/80 bg-amber-50/80 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/35 dark:bg-amber-500/10 dark:text-amber-200 flex flex-wrap items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5">
                        <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                        <span>
                          Профиль рассчитан на <strong className="tabular-nums">{expectedProfileGens}</strong> ген.,
                          сейчас выбрано <strong className="tabular-nums">{effectiveGenCount}</strong>.
                        </span>
                      </span>
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => {
                          setActiveHosts([]);
                          setCount(expectedProfileGens!);
                          setCountOverridden(false);
                        }}
                      >
                        Выставить {expectedProfileGens}
                      </Button>
                    </div>
                  )}

                  {/* Быстрый выбор по тегам или всем доступным */}
                  <div className="space-y-2 pt-0.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        Узлы генерации {activeHosts.length > 0 ? `(выбрано: ${activeHosts.length})` : '(автоподбор)'}
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {allGeneratorTags.map((tag) => {
                          const tagGenIds = generators
                            .filter(
                              (g: any) =>
                                (mode === 'schedule' || g.availableForRuns) && extractGeneratorTags(g).includes(tag)
                            )
                            .map((g: any) => g.id as number);
                          const allTagChecked =
                            tagGenIds.length > 0 && tagGenIds.every((gid) => activeHosts.includes(gid));
                          return (
                            <button
                              key={tag}
                              type="button"
                              disabled={tagGenIds.length === 0}
                              onClick={() => toggleTagGenerators(tag)}
                              className={cn(
                                'rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed',
                                allTagChecked
                                  ? 'border-indigo-500 bg-indigo-600 text-white dark:bg-indigo-500'
                                  : 'border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-300'
                              )}
                            >
                              #{tag}
                            </button>
                          );
                        })}
                        {generators.length > 1 && (
                          <button
                            type="button"
                            onClick={() => {
                              const avail = generators
                                .filter((g: any) => (mode === 'schedule' ? g.status === 'ONLINE' : g.availableForRuns))
                                .map((g: any) => g.id as number);
                              setActiveHosts(avail);
                            }}
                            className="rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] font-medium text-slate-600 hover:bg-slate-100 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-300 dark:hover:bg-[#1d273b] cursor-pointer"
                          >
                            Все доступные
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {generators.map((g: any) => {
                        const checked = activeHosts.includes(g.id);
                        const disabledInMode = mode === 'now' && !g.availableForRuns;
                        const isOnline = mode === 'now' ? Boolean(g.availableForRuns) : g.status === 'ONLINE';
                        const dotTone: 'success' | 'info' | 'danger' | 'warning' =
                          mode === 'now'
                            ? g.availableForRuns
                              ? 'success'
                              : g.busy
                                ? 'info'
                                : 'danger'
                            : g.status === 'ONLINE'
                              ? g.busy
                                ? 'info'
                                : 'success'
                              : 'danger';

                        const cpuVal = g.cpuPct ?? g.cpuLoadPct ?? g.cpuUsagePct;
                        const ramVal = g.ramPct ?? g.memPct ?? g.memoryUsagePct;
                        const tags = extractGeneratorTags(g);

                        return (
                          <label
                            key={g.id}
                            className={cn(
                              'flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs transition-colors',
                              disabledInMode
                                ? 'opacity-55 bg-slate-50/70 border-slate-200 dark:bg-[#0d1320] dark:border-[#1e283c] cursor-not-allowed'
                                : checked
                                  ? 'border-indigo-500 bg-indigo-50/70 text-slate-900 dark:border-indigo-400 dark:bg-indigo-500/15 dark:text-slate-50 cursor-pointer'
                                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-[#243047] dark:bg-[#131b2a] dark:text-slate-200 dark:hover:bg-[#192336] cursor-pointer'
                            )}
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={disabledInMode}
                                onChange={(e) =>
                                  setActiveHosts((prev) =>
                                    e.target.checked ? [...prev, g.id] : prev.filter((x) => x !== g.id)
                                  )
                                }
                                className="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 shrink-0"
                              />
                              <StatusDot tone={dotTone} pulse={Boolean(g.busy)} />
                              <span className="font-medium truncate">{g.name}</span>
                              {tags.slice(0, 2).map((t) => (
                                <span
                                  key={t}
                                  className="hidden xl:inline-block rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500 dark:bg-[#1e283d] dark:text-slate-400"
                                >
                                  {t}
                                </span>
                              ))}
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0 tabular-nums text-[11px]">
                              {cpuVal != null && (
                                <span className="text-slate-500 dark:text-slate-400">CPU {Math.round(Number(cpuVal))}%</span>
                              )}
                              {ramVal != null && (
                                <span className="text-slate-500 dark:text-slate-400">RAM {Math.round(Number(ramVal))}%</span>
                              )}
                              <span
                                className={cn(
                                  'font-medium',
                                  isOnline && !g.busy
                                    ? 'text-emerald-600 dark:text-emerald-400'
                                    : g.busy
                                      ? 'text-indigo-600 dark:text-indigo-300'
                                      : 'text-rose-600 dark:text-rose-400'
                                )}
                              >
                                {g.busy ? 'занят' : isOnline ? 'готов' : g.statusTitle || 'офлайн'}
                              </span>
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                </>
              )}
            </CardBody>
          </Card>

          {/* 3. Живое управление интенсивностью по методам (ПЕРВОКЛАССНАЯ СЕКЦИЯ) */}
          <Card
            className={cn(
              'transition-colors',
              liveControl
                ? 'border-indigo-400 bg-indigo-50/35 dark:border-indigo-500/60 dark:bg-indigo-950/20'
                : hasExternallyControlled
                  ? 'border-amber-300 dark:border-amber-500/45'
                  : ''
            )}
          >
            <CardBody className="space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1 min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Sliders className="h-4 w-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
                    <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Живое управление интенсивностью по методам
                    </span>
                    <Badge variant={liveControl ? 'info' : 'neutral'} dot={liveControl}>
                      {liveControl ? 'Активно: оп/с + Вкл/Выкл' : 'По плану профиля'}
                    </Badge>
                  </div>
                  <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                    Позволяет на лету менять целевой RPS (оп/с) и включать/выключать каждый метод отдельно прямо во
                    время теста (работает и на нескольких генераторах).
                  </p>
                </div>

                <Switch checked={liveControl} onChange={setLiveControl} />
              </div>

              {/* Умная контекстная подсказка для профилей с externally-controlled */}
              {hasExternallyControlled && !liveControl && (
                <div className="rounded-lg border border-amber-300/90 bg-amber-50/90 px-3 py-2.5 text-xs text-amber-950 dark:border-amber-500/40 dark:bg-amber-500/12 dark:text-amber-100 flex flex-wrap items-center justify-between gap-2.5">
                  <div className="flex items-start gap-2 min-w-0 flex-1">
                    <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                    <span>
                      В профиле обнаружен сценарий{' '}
                      <code className="rounded bg-amber-100 px-1 py-0.5 font-mono text-[11px] dark:bg-amber-950/70">
                        externally-controlled
                      </code>
                      : без этого режима k6 даёт только один общий счётчик VU, а включение «Живого управления по
                      методам» откроет индивидуальные ползунки оп/с и переключатели Вкл/Выкл для каждой операции.
                    </span>
                  </div>
                  <Button type="button" variant="warning" size="xs" onClick={() => setLiveControl(true)}>
                    Включить управление по методам
                  </Button>
                </div>
              )}

              {/* Раскрываемые параметры стартового уровня, потолка и расчёта пула VU */}
              {liveControl && (
                <div className="rounded-lg border border-indigo-200/80 bg-white/90 p-3 dark:border-indigo-500/30 dark:bg-[#0d1320] space-y-2.5">
                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
                    <div className="sm:col-span-3">
                      <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Стартовый уровень, %
                      </label>
                      <Input
                        type="number"
                        min={1}
                        max={liveMaxPct}
                        value={liveStartPct}
                        onChange={(e) => setLiveStartPct(Math.max(1, Number(e.target.value) || 1))}
                        className="h-8 text-xs font-mono tabular-nums"
                      />
                    </div>

                    <div className="sm:col-span-3">
                      <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Потолок (макс. запас VU), %
                      </label>
                      <Select
                        value={String(liveMaxPct)}
                        onChange={(e) => {
                          const nextMax = Number(e.target.value);
                          setLiveMaxPct(nextMax);
                          if (liveStartPct > nextMax) setLiveStartPct(nextMax);
                        }}
                        className="h-8 text-xs font-mono tabular-nums"
                      >
                        {[100, 150, 200, 300, 500, 1000].map((v) => (
                          <option key={v} value={v}>
                            {v}%
                          </option>
                        ))}
                      </Select>
                    </div>

                    <div className="sm:col-span-6 rounded-lg border border-slate-200/90 bg-slate-50/80 px-3 py-1.5 text-xs dark:border-[#232e44] dark:bg-[#131b2a] tabular-nums">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-slate-500 dark:text-slate-400">Диапазон RPS:</span>
                        <span className="font-semibold text-slate-900 dark:text-slate-100">
                          {planMetrics.baseTotalRps > 0
                            ? `${fmtRate(planMetrics.effectiveTotalRps)} → до ${fmtRate(planMetrics.ceilingTotalRps)} оп/с`
                            : `${effectiveLiveStartPct}% → до ${liveMaxPct}%`}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2 mt-0.5">
                        <span className="text-slate-500 dark:text-slate-400">
                          {planMetrics.hasExplicitVus ? 'Пул VU по плану:' : 'Резерв пула VU:'}
                        </span>
                        <span className="font-semibold text-indigo-700 dark:text-indigo-300">
                          {planMetrics.estimatedCeilingVus > 0
                            ? `~${planMetrics.estimatedCeilingVus} VU (${planMetrics.perGenCeilingVus} VU/ген.)`
                            : `множитель ${liveMaxPct}% на ${effectiveGenCount} ген.`}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    Под выбранный потолок k6 заранее резервирует пул VU на генераторах. Каждое изменение целевого темпа
                    во время прогона автоматически выделяется в отдельную ступень отчёта со своим расчётом SLA.
                  </div>
                </div>
              )}
            </CardBody>
          </Card>

          {/* 4. Тонкая подстройка перед стартом (прогрессивное раскрытие) */}
          <Card>
            <button
              type="button"
              onClick={() => setAdvancedOpen((prev) => !prev)}
              className="w-full flex items-center justify-between gap-3 px-4 py-3 text-left cursor-pointer hover:bg-slate-50/70 dark:hover:bg-[#151d2c] rounded-xl transition-colors"
            >
              <div className="flex flex-wrap items-center gap-2 min-w-0">
                <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Тонкая подстройка перед стартом
                </span>
                <span className="text-xs text-slate-500 dark:text-slate-400">
                  Масштаб операций %, ENV, флаги k6 и JSON-план
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {customizationsCount > 0 ? (
                  <Badge variant="warning">изменено: {customizationsCount}</Badge>
                ) : (
                  <Badge variant="neutral">по умолчанию</Badge>
                )}
                <ChevronDown
                  className={cn(
                    'h-4 w-4 text-slate-400 transition-transform',
                    advancedOpen && 'rotate-180'
                  )}
                />
              </div>
            </button>

            {advancedOpen && (
              <CardBody className="border-t border-slate-100 dark:border-[#1e283c] space-y-4 pt-3.5">
                {/* 4.1 Масштабирование операций (%) */}
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                      Масштаб интенсивности по операциям (%)
                    </span>
                    {mode === 'now' ? (
                      <button
                        type="button"
                        onClick={() => switchMode('schedule')}
                        className="text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                      >
                        Переключить в планирование для разового % по операциям →
                      </button>
                    ) : (
                      changedOpsCount > 0 && <Badge variant="warning">изменено: {changedOpsCount}</Badge>
                    )}
                  </div>

                  {mode === 'schedule' ? (
                    <div className="space-y-2 text-xs">
                      <div className="flex flex-wrap gap-1.5">
                        {[50, 80, 100, 120, 150, 200].map((v) => (
                          <button
                            key={v}
                            type="button"
                            onClick={() => {
                              const next: Record<string, number> = {};
                              Object.keys(pctByOp).forEach((k) => {
                                next[k] = v;
                              });
                              setPctByOp(next);
                              setPctAllChip(v);
                            }}
                            className={cn(
                              'rounded-md px-2.5 py-0.5 border font-medium tabular-nums cursor-pointer',
                              pctAllChip === v
                                ? 'border-indigo-600 bg-indigo-600 text-white dark:border-indigo-500 dark:bg-indigo-500'
                                : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-300'
                            )}
                          >
                            {v}%
                          </button>
                        ))}
                      </div>
                      {Object.keys(pctByOp).length === 0 ? (
                        <div className="text-slate-400 dark:text-slate-500">Операции в профиле не описаны.</div>
                      ) : (
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                          {Object.entries(pctByOp).map(([opName, val]) => (
                            <div
                              key={opName}
                              className="flex items-center rounded-lg border border-slate-200 dark:border-[#2d3a54] overflow-hidden bg-slate-50/70 dark:bg-[#0d1320]"
                            >
                              <span className="px-2.5 py-1 flex-1 truncate text-slate-700 dark:text-slate-200">
                                {opName}
                              </span>
                              <input
                                type="number"
                                min={1}
                                max={10000}
                                step="any"
                                value={val}
                                onChange={(e) => {
                                  setPctAllChip(null);
                                  setPctByOp((p) => ({ ...p, [opName]: Number(e.target.value) }));
                                }}
                                className="w-20 h-7 bg-white dark:bg-[#080c14] border-x border-slate-200 dark:border-[#2d3a54] px-2 text-right font-mono tabular-nums text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-indigo-500/40"
                              />
                              <span className="px-2 text-slate-500 dark:text-slate-400">%</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="text-xs text-slate-500 dark:text-slate-400">
                      При мгновенном старте используются базовые пропорции выбранного профиля (или используйте «Живое
                      управление по методам» выше для регулировки оп/с на лету).
                    </div>
                  )}
                </div>

                {/* 4.2 Переменные окружения (ENV) */}
                <div className="space-y-2 pt-3 border-t border-slate-100 dark:border-[#1e283c]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                      Переменные окружения (ENV: {envCount})
                    </span>
                    {mode === 'schedule' ? (
                      <SegmentedControl<'script' | 'custom'>
                        size="xs"
                        value={envMode}
                        onChange={(next) => {
                          setEnvMode(next);
                          if (next === 'script') setEnvText(activeDetail.envText || '');
                        }}
                        options={[
                          { value: 'script', label: 'Из профиля' },
                          { value: 'custom', label: 'Свои для запуска' },
                        ]}
                      />
                    ) : (
                      <Link
                        to={loadEditUrl}
                        className="text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline"
                      >
                        Редактировать ENV профиля →
                      </Link>
                    )}
                  </div>

                  <Textarea
                    rows={3}
                    disabled={mode !== 'schedule' || envMode !== 'custom'}
                    value={mode === 'schedule' ? envText : activeDetail.envText || ''}
                    onChange={(e) => setEnvText(e.target.value)}
                    placeholder="KEY=VALUE (по одной переменной на строку)"
                    className="font-mono text-xs"
                  />
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    Поддерживаются ссылки на хранилище секретов:{' '}
                    <code className="rounded bg-slate-100 px-1 py-0.5 font-mono dark:bg-[#1c263a]">
                      {'${secret:ИМЯ}'}
                    </code>
                    .
                  </div>
                </div>

                {/* 4.3 Параметры k6 и HTTP-отладка */}
                <div className="space-y-2.5 pt-3 border-t border-slate-100 dark:border-[#1e283c] text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-slate-800 dark:text-slate-200">
                      Параметры рантайма k6 и HTTP-отладка
                    </span>
                    {activeFlagsCount > 0 && <Badge variant="warning">активно: {activeFlagsCount}</Badge>}
                  </div>

                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                      Режим HTTP-трассировки
                    </label>
                    <Select
                      value={httpDebug}
                      onChange={(e) => setHttpDebug(e.target.value)}
                      className="max-w-md text-xs h-8"
                    >
                      <option value="">выключена</option>
                      <option value="headers">заголовки запросов и ответов (--http-debug)</option>
                      <option value="full">заголовки и тела (--http-debug=full)</option>
                    </Select>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                      Используйте только на малой интенсивности: генерирует большой поток логов.
                    </div>
                  </div>

                  {k6Flags.length > 0 && (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2 pt-1">
                      {k6Flags.map((fl: any) => (
                        <label
                          key={fl.name}
                          className="flex items-start gap-2 rounded-lg border border-slate-200/80 p-2.5 cursor-pointer hover:bg-slate-50 dark:border-[#243047] dark:hover:bg-[#151d2c]"
                        >
                          <input
                            type="checkbox"
                            checked={selectedFlags.includes(fl.name)}
                            onChange={(e) =>
                              setSelectedFlags((prev) =>
                                e.target.checked ? [...prev, fl.name] : prev.filter((x) => x !== fl.name)
                              )
                            }
                            className="mt-0.5 rounded border-slate-300 text-indigo-600"
                          />
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-semibold text-slate-800 dark:text-slate-100">{fl.title}</span>
                              <code className="text-[11px] text-slate-600 bg-slate-100 px-1 rounded dark:bg-[#1c263a] dark:text-slate-300">
                                {fl.arg}
                              </code>
                              {fl.changesLoad && <Badge variant="warning">меняет нагрузку</Badge>}
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                              {fl.description}
                            </div>
                          </div>
                        </label>
                      ))}
                    </div>
                  )}
                </div>

                {/* 4.4 JSON-превью итогового плана запуска */}
                <div className="pt-3 border-t border-slate-100 dark:border-[#1e283c]">
                  <button
                    type="button"
                    onClick={() => setShowJsonPreview((v) => !v)}
                    className="text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                  >
                    {showJsonPreview ? 'Скрыть JSON-превью плана k6' : 'Показать JSON-превью плана k6'}
                  </button>
                  {showJsonPreview && (
                    <pre className="mt-2 max-h-56 overflow-auto rounded-lg border border-slate-200 bg-slate-950 p-3 font-mono text-[11px] text-slate-200 dark:border-[#243047]">
                      {planPreviewJson}
                    </pre>
                  )}
                </div>
              </CardBody>
            )}
          </Card>
        </div>

        {/* Правая липкая колонка: Сводка запуска + проверка готовности + единый CTA */}
        <div className="lg:col-span-4 lg:sticky lg:top-16">
          <Card className="overflow-hidden">
            <CardHeader>
              <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">Сводка запуска</span>
              <Badge variant={mode === 'now' ? 'success' : 'info'} dot>
                {mode === 'now' ? 'Мгновенный старт' : 'В расписание'}
              </Badge>
            </CardHeader>

            <CardBody className="space-y-3 text-xs">
              <dl className="space-y-2 tabular-nums">
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500 dark:text-slate-400">Скрипт</dt>
                  <dd className="font-semibold text-slate-900 dark:text-slate-100 truncate max-w-[200px]" title={script.name}>
                    {script.name}
                    {scriptVersionLabel ? ` · ${scriptVersionLabel}` : ''}
                  </dd>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500 dark:text-slate-400">Профиль</dt>
                  <dd className="font-medium text-slate-800 dark:text-slate-200 truncate max-w-[200px]">
                    {activeDetail.title || 'Нагрузка скрипта'}
                  </dd>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500 dark:text-slate-400">Длительность</dt>
                  <dd className="font-semibold text-slate-900 dark:text-slate-100">
                    {activeDetail.durationSec > 0 ? fmtDurationSec(activeDetail.durationSec) : '—'}
                  </dd>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500 dark:text-slate-400">Пиковый / старт. RPS</dt>
                  <dd className="font-semibold text-slate-900 dark:text-slate-100">
                    {planMetrics.effectiveTotalRps > 0
                      ? `${fmtRate(planMetrics.effectiveTotalRps)} оп/с`
                      : 'По VU сценария'}
                  </dd>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500 dark:text-slate-400">Генераторы</dt>
                  <dd className="font-semibold text-slate-900 dark:text-slate-100">
                    {effectiveGenCount} {activeHosts.length > 0 ? '(вручную)' : '(авто)'}
                  </dd>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500 dark:text-slate-400">Режим управления</dt>
                  <dd>
                    <Badge variant={liveControl ? 'info' : 'neutral'} dot={liveControl}>
                      {liveControl
                        ? `Живое по методам (${effectiveLiveStartPct}%..${liveMaxPct}%)`
                        : 'По плану профиля'}
                    </Badge>
                  </dd>
                </div>
              </dl>
            </CardBody>

            {/* Список операций плана */}
            <ul className="divide-y divide-slate-100 dark:divide-[#1e283c] border-y border-slate-100 dark:border-[#1e283c] max-h-[36vh] overflow-y-auto text-xs">
              {!activeDetail.ops || activeDetail.ops.length === 0 ? (
                <li className="px-4 py-3 text-slate-400 dark:text-slate-500">Операции нагрузки не описаны</li>
              ) : (
                activeDetail.ops.map((o: any) => {
                  const opScalePct =
                    pctByOp[o.name] != null && Number.isFinite(Number(pctByOp[o.name])) && mode === 'schedule'
                      ? Number(pctByOp[o.name])
                      : 100;
                  const liveScalePct = liveControl ? effectiveLiveStartPct : 100;
                  const combinedScalePct = Math.round(((opScalePct * liveScalePct) / 100) * 100) / 100;
                  const baseRate = Number(o.ratePerSec) || 0;
                  const effectiveRate =
                    baseRate > 0 ? Math.round(baseRate * (combinedScalePct / 100) * 100) / 100 : 0;
                  return (
                    <li key={o.name} className="px-4 py-2 flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="font-medium text-slate-900 dark:text-slate-100 truncate">{o.name}</div>
                        <code className="text-[11px] text-slate-500 dark:text-slate-400">{o.execFn}</code>
                      </div>
                      <div className="text-right shrink-0 tabular-nums">
                        <div className="font-semibold text-slate-800 dark:text-slate-100 flex items-center justify-end gap-1">
                          <span>
                            {baseRate > 0
                              ? `${fmtRate(effectiveRate)} оп/с`
                              : liveControl
                                ? 'live оп/с'
                                : o.executor || '—'}
                          </span>
                          {(combinedScalePct !== 100 || liveControl) && (
                            <Badge
                              variant={combinedScalePct !== 100 ? 'warning' : 'info'}
                              className="px-1.5 py-0 text-[10px]"
                            >
                              {liveControl ? `live ${combinedScalePct}%` : `${combinedScalePct}%`}
                            </Badge>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">
                          p{o.slaPercentile} ≤ {Math.round(o.slaThresholdMs)} мс
                        </div>
                      </div>
                    </li>
                  );
                })
              )}
            </ul>

            {/* Контроль готовности (Gates) и единая кнопка старта */}
            <CardBody className="space-y-3">
              {blocked ? (
                <div className="rounded-lg border border-rose-200 bg-rose-50/80 px-3 py-2 text-xs text-rose-800 dark:border-rose-500/35 dark:bg-rose-500/10 dark:text-rose-200 flex items-start gap-2">
                  <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                  <span>
                    {generators.length === 0
                      ? 'Запуск заблокирован: нет подключённых генераторов.'
                      : blockReason || 'Устраните ошибки профиля нагрузки перед стартом.'}
                  </span>
                </div>
              ) : insufficientFreeNow ? (
                <div className="rounded-lg border border-amber-300 bg-amber-50/90 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/35 dark:bg-amber-500/10 dark:text-amber-200 space-y-1.5">
                  <div className="flex items-start gap-1.5 font-medium">
                    <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                    <span className="tabular-nums">
                      Свободно {freeCount} из требуемых {count} ген.
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => switchMode('schedule')}
                    className="text-xs font-semibold text-indigo-700 dark:text-indigo-300 hover:underline cursor-pointer"
                  >
                    Поставить запуск в очередь расписания →
                  </button>
                </div>
              ) : (
                <div className="flex items-center gap-2 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                  <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span>
                    {mode === 'now' ? 'Готов к запуску — ресурсы доступны' : 'Готов к постановке в расписание'}
                  </span>
                </div>
              )}

              <Button
                type="submit"
                variant="primary"
                size="lg"
                className="w-full"
                loading={submitting}
                disabled={blocked || insufficientFreeNow}
              >
                {mode === 'now' ? (
                  <>
                    <Play className="h-4 w-4 fill-current" />
                    Запустить тест
                  </>
                ) : (
                  <>
                    <CalendarPlus className="h-4 w-4" />
                    Запланировать запуск
                  </>
                )}
              </Button>

              <div className="flex items-center justify-between pt-0.5 text-xs">
                <Link
                  to={`/scripts/${script.id}`}
                  className="text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
                >
                  Отмена
                </Link>
                <Link
                  to={loadEditUrl}
                  className="inline-flex items-center gap-1 font-medium text-indigo-600 dark:text-indigo-400 hover:underline"
                >
                  <Pencil className="h-3 w-3" />
                  Изменить нагрузку
                </Link>
              </div>
            </CardBody>
          </Card>
        </div>
      </form>

      <BatchScheduleModal
        open={batchOpen}
        onClose={() => setBatchOpen(false)}
        defaultScriptId={Number(script.id)}
        preloadedGenerators={generators}
        onScheduled={() => {
          qc.invalidateQueries({ queryKey: ['script-run-init', id] });
          qc.invalidateQueries({ queryKey: ['schedule-timeline'] });
          qc.invalidateQueries({ queryKey: ['schedule'] });
          qc.invalidateQueries({ queryKey: ['schedule-catalog-for-batch'] });
        }}
      />
    </div>
  );
}

export function ScriptRunPage() {
  const { id } = useParams<{ id: string }>();
  return <ScriptRunPageInner key={id} />;
}
