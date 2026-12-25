import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  RotateCcw,
  Server,
  Sliders,
  X,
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

const INTERNAL_LIVE_ENV_KEYS = new Set([
  'K6LAB_LIVE_PLAN',
  'K6LAB_LIVE_PACING_MS',
  'K6LAB_WARMUP_END_MS',
]);

function formatEnvMap(envObj: Record<string, any> | null | undefined): string {
  if (!envObj || typeof envObj !== 'object') return '';
  return Object.entries(envObj)
    .filter(([k]) => Boolean(k) && !INTERNAL_LIVE_ENV_KEYS.has(k))
    .map(([k, v]) => `${k}=${v ?? ''}`)
    .join('\n');
}

function areEnvMapsEqual(
  a: Record<string, any> | null | undefined,
  b: Record<string, any> | null | undefined
): boolean {
  const entriesA = Object.entries(a || {}).filter(([k]) => Boolean(k) && !INTERNAL_LIVE_ENV_KEYS.has(k));
  const entriesB = Object.entries(b || {}).filter(([k]) => Boolean(k) && !INTERNAL_LIVE_ENV_KEYS.has(k));
  if (entriesA.length !== entriesB.length) return false;
  const mapB = new Map(entriesB.map(([k, v]) => [k, String(v ?? '')]));
  for (const [k, v] of entriesA) {
    if (!mapB.has(k) || mapB.get(k) !== String(v ?? '')) return false;
  }
  return true;
}

const EMPTY_LIST: any[] = [];
const EMPTY_PROFILE_DETAILS: Record<string, any> = {};

interface RunInitBundle {
  initData: any;
  fromRunBundle: {
    detail: any;
    schedItem: any;
    loadError: string | null;
  } | null;
}

function ScriptRunPageInner() {
  const { id } = useParams<{ id: string }>();
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const qc = useQueryClient();

  const initialProf = searchParams.get('profile') || searchParams.get('profileId') || '';
  const fromRunParam = (searchParams.get('fromRun') || '').trim();
  const hasValidFromRunId = /^\d+$/.test(fromRunParam) && Number(fromRunParam) > 0;

  const [mode, setMode] = useState<'now' | 'schedule'>(location.hash === '#schedule' ? 'schedule' : 'now');
  const [profileId, setProfileId] = useState<string>(initialProf);
  const [count, setCount] = useState<number>(1);
  const [countOverridden, setCountOverridden] = useState<boolean>(false);
  const [nowHosts, setNowHosts] = useState<number[]>([]);
  const [schHosts, setSchHosts] = useState<number[]>([]);
  const [httpDebug, setHttpDebug] = useState('');
  const [selectedFlags, setSelectedFlags] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [batchOpen, setBatchOpen] = useState(false);
  const [liveControl, setLiveControl] = useState(false);
  const [liveStartPct, setLiveStartPct] = useState<number>(100);
  const [liveStartInput, setLiveStartInput] = useState<string>('100');
  const [liveMaxPct, setLiveMaxPct] = useState<number>(200);
  const [liveMaxInput, setLiveMaxInput] = useState<string>('200');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [showJsonPreview, setShowJsonPreview] = useState(false);
  const [hydratedKey, setHydratedKey] = useState<string | null>(null);
  const [debouncedTimelineGenCount, setDebouncedTimelineGenCount] = useState<number>(1);
  const [restoredFromRunInfo, setRestoredFromRunInfo] = useState<{
    runId: number;
    hasScheduleOverrides: boolean;
  } | null>(null);

  const summaryErrorRef = useRef<HTMLDivElement | null>(null);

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

  // Параллельная загрузка run-init и /api/v1/runs/{fromRun} через Promise.all с подгрузкой /schedule только при реальной необходимости
  const { data: initBundle, isLoading } = useQuery<RunInitBundle>({
    queryKey: ['script-run-init', id, initialProf, fromRunParam],
    retry: hasValidFromRunId ? false : undefined,
    queryFn: async ({ signal }) => {
      if (!hasValidFromRunId) {
        const initData = await apiFetch(runInitUrl, { signal });
        return { initData, fromRunBundle: null };
      }

      const [initData, runRes] = await Promise.all([
        apiFetch(runInitUrl, { signal }),
        apiFetch(`/api/v1/runs/${fromRunParam}`, { signal }).then(
          (detail) => ({ detail, loadError: null as string | null }),
          (err: any) => {
            if (signal?.aborted || err?.name === 'AbortError') throw err;
            return {
              detail: null,
              loadError: (err?.message as string) || `Не удалось загрузить прогон #${fromRunParam}`,
            };
          }
        ),
      ]);

      let schedItem: any = null;
      const detail = runRes.detail;
      const schedId = detail?.run?.scheduleId;
      if (!initData?.fromRun && detail && schedId != null) {
        try {
          const cachedSched = qc.getQueryData<any>(['schedule']);
          const schedRes =
            cachedSched ??
            (await qc.fetchQuery({
              queryKey: ['schedule'],
              queryFn: ({ signal: s }) => apiFetch('/api/v1/schedule', { signal: s }),
              staleTime: 10_000,
            }));
          const items: any[] = schedRes?.items || [];
          schedItem =
            items.find((it) => Number(it.id) === Number(schedId)) ||
            items.find((it) => Number(it.runId) === Number(fromRunParam)) ||
            null;
        } catch (schedErr: any) {
          if (signal?.aborted || schedErr?.name === 'AbortError') throw schedErr;
          schedItem = null;
        }
      }

      return {
        initData,
        fromRunBundle: {
          detail,
          schedItem,
          loadError: runRes.loadError,
        },
      };
    },
  });

  const data = initBundle?.initData;
  const fromRunBundle = initBundle?.fromRunBundle ?? null;

  const currentInitKey = data
    ? `${data.script?.id ?? id ?? ''}:${initialProf}:${fromRunParam}:${fromRunBundle ? 'loaded' : 'none'}`
    : null;
  const isHydrated = Boolean(currentInitKey && hydratedKey === currentInitKey);

  const hydratedScriptKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!data || !currentInitKey) return;
    if (hydratedScriptKeyRef.current === currentInitKey) return;
    hydratedScriptKeyRef.current = currentInitKey;

    const profilesList: any[] = data.profiles || [];
    const gensList: any[] = data.generators || [];
    const knownGenIds = new Set(gensList.map((g: any) => Number(g.id)));
    const knownFlagNames = new Set((data.k6Flags || []).map((f: any) => String(f.name)));

    const rawFromRun = data.fromRun || null;
    const detail = fromRunBundle?.detail || null;
    const schedItem = fromRunBundle?.schedItem || null;
    const hasSourceRun = Boolean(rawFromRun || detail || schedItem);

    // 1. Resolve profileId
    let pid = data.selectedProfileId != null ? String(data.selectedProfileId) : '';
    if (hasSourceRun && !initialProf) {
      const candPid = rawFromRun?.profileId ?? schedItem?.profileId ?? detail?.run?.loadProfileId;
      const candName = rawFromRun?.profileName ?? schedItem?.profileName ?? detail?.run?.loadProfileName;
      if (candPid != null && candPid !== '') {
        const matched = profilesList.find((p: any) => String(p.id) === String(candPid));
        if (matched) pid = String(matched.id);
      } else if (candName) {
        const byName = profilesList.find((p: any) => String(p.name) === String(candName));
        if (byName) pid = String(byName.id);
      } else if (detail?.run && detail.run.loadProfileId == null && !detail.run.loadProfileName && data.baseOk) {
        pid = '';
      }
    }
    setProfileId(pid);

    const selProf = profilesList.find((p: any) => String(p.id) === pid);
    const profGenCount = selProf?.generatorCount != null ? Number(selProf.generatorCount) : null;
    const det = data.profileDetails?.[pid] || data.profileDetails?.[''] || {};

    // 2. Resolve generatorIds & count
    let restoredExplicitHosts: number[] = [];
    let restoredCount = Math.max(1, profGenCount || data.defaultCount || 1);
    let restoredCountOverridden = false;

    if (hasSourceRun) {
      const isPoolFromSched =
        schedItem &&
        schedItem.generatorCount != null &&
        (!Array.isArray(schedItem.generatorIds) || schedItem.generatorIds.length === 0);
      const isPoolFromInit = Boolean(rawFromRun?.poolMode);

      if (isPoolFromSched || isPoolFromInit) {
        const c = Number(rawFromRun?.count ?? schedItem?.generatorCount ?? restoredCount);
        restoredCount = Math.max(1, c || 1);
        restoredCountOverridden = true;
      } else {
        const rawIds: any[] =
          (Array.isArray(rawFromRun?.generatorIds) && rawFromRun.generatorIds.length > 0
            ? rawFromRun.generatorIds
            : null) ||
          (Array.isArray(schedItem?.generatorIds) && schedItem.generatorIds.length > 0
            ? schedItem.generatorIds
            : null) ||
          (Array.isArray(detail?.generators) && detail.generators.length > 0
            ? detail.generators.map((g: any) => g.generatorId ?? g.id)
            : null) ||
          (Array.isArray(detail?.snapshot?.generators)
            ? detail.snapshot.generators.map((g: any) => g.id)
            : []);

        const validIds = Array.from(
          new Set(
            rawIds
              .map((x) => Number(x))
              .filter((n) => Number.isFinite(n) && knownGenIds.has(n))
          )
        );

        if (validIds.length > 0) {
          restoredExplicitHosts = validIds;
          restoredCount = validIds.length;
          restoredCountOverridden = true;
        } else if (rawIds.length > 0) {
          restoredCount = Math.max(1, Math.min(gensList.length || 1, rawIds.length));
          restoredCountOverridden = true;
        }
      }
    }

    const initialEffectiveGenCount =
      restoredExplicitHosts.length > 0 ? restoredExplicitHosts.length : Math.max(1, restoredCount);

    setCount(restoredCount);
    setDebouncedTimelineGenCount(initialEffectiveGenCount);
    setCountOverridden(restoredCountOverridden);
    setNowHosts(restoredExplicitHosts);
    setSchHosts(restoredExplicitHosts);

    // 3. Resolve liveControl, liveStartPct, liveMaxPct
    const detHasEc =
      (det?.ops || []).some((o: any) => o?.executor === 'externally-controlled') ||
      (typeof det?.optionsJson === 'string' && det.optionsJson.includes('externally-controlled')) ||
      (typeof selProf?.optionsJson === 'string' && selProf.optionsJson.includes('externally-controlled')) ||
      Boolean(detail?.run?.isExternallyControlled);
    const lcSource = rawFromRun?.liveControl ?? schedItem?.liveControl ?? detail?.run?.liveControl;
    const isLiveEnabled =
      Boolean(lcSource) && lcSource !== false && (typeof lcSource !== 'object' || lcSource.enabled !== false);
    if (hasSourceRun && isLiveEnabled) {
      const rawMax = Number(rawFromRun?.liveMaxPct ?? lcSource?.maxPct ?? 200);
      const safeMax = Math.min(1000, Math.max(100, Number.isFinite(rawMax) ? Math.round(rawMax) : 200));

      let parsedWarnStart: number | null = null;
      const warnText = String(detail?.snapshot?.warnings?.[0] || '');
      const warnMatch = warnText.match(/старт\s+([\d.]+)%/i);
      if (warnMatch && Number.isFinite(Number(warnMatch[1]))) {
        parsedWarnStart = Number(warnMatch[1]);
      }

      const rawStart = Number(
        rawFromRun?.liveStartPct ??
          lcSource?.startPct ??
          parsedWarnStart ??
          detail?.steps?.[0]?.levelPct ??
          detail?.snapshot?.steps?.[0]?.levelPct ??
          lcSource?.levelPct ??
          100
      );
      const safeStart = Math.min(
        safeMax,
        Math.max(1, Number.isFinite(rawStart) ? Math.round(rawStart * 10) / 10 : 100)
      );

      setLiveControl(true);
      setLiveMaxPct(safeMax);
      setLiveMaxInput(String(safeMax));
      setLiveStartPct(safeStart);
      setLiveStartInput(String(safeStart));
    } else if (detHasEc) {
      setLiveControl(true);
    } else if (hasSourceRun) {
      setLiveControl(false);
    }

    // 4. Resolve ENV & intensityPct & flags
    let hasCustomEnv = false;
    const sourceEnv =
      rawFromRun?.env ??
      (schedItem?.env && Object.keys(schedItem.env).length > 0 ? schedItem.env : null) ??
      detail?.snapshot?.env ??
      null;

    if (hasSourceRun && sourceEnv && typeof sourceEnv === 'object') {
      const differsFromProfile = !areEnvMapsEqual(sourceEnv, det.env || {});
      if (differsFromProfile) {
        setEnvMode('custom');
        setEnvText(formatEnvMap(sourceEnv));
        hasCustomEnv = true;
      } else {
        setEnvMode('script');
        setEnvText(det.envText || '');
      }
    } else {
      setEnvMode('script');
      setEnvText(det.envText || '');
    }

    const nextPct: Record<string, number> = {};
    (det.opNames || []).forEach((n: string) => {
      nextPct[n] = 100;
    });

    let hasScaledOps = false;
    if (hasSourceRun) {
      const rawIntensity = rawFromRun?.intensityPct ?? schedItem?.intensity;
      if (rawIntensity && typeof rawIntensity === 'object' && Object.keys(rawIntensity).length > 0) {
        for (const [opName, pctVal] of Object.entries(rawIntensity)) {
          const n = Number(pctVal);
          if (opName in nextPct && Number.isFinite(n) && n >= 0) {
            const rounded = Math.round(n * 10) / 10;
            nextPct[opName] = rounded;
            if (Math.abs(rounded - 100) > 0.05) hasScaledOps = true;
          }
        }
      } else if (Array.isArray(detail?.snapshot?.operations) && Array.isArray(det.ops)) {
        const baseRateByOp = new Map<string, number>();
        for (const bo of det.ops) {
          if (bo?.name && Number(bo.ratePerSec) > 0) {
            baseRateByOp.set(String(bo.name), Number(bo.ratePerSec));
          }
        }
        for (const so of detail.snapshot.operations) {
          const opName = String(so?.name || '');
          const baseRate = baseRateByOp.get(opName);
          if (opName in nextPct && baseRate && baseRate > 0) {
            if (so.enabled === false) {
              nextPct[opName] = 0;
              hasScaledOps = true;
            } else if (Number.isFinite(Number(so.ratePerSec)) && Number(so.ratePerSec) >= 0) {
              const ratioPct = Math.round((Number(so.ratePerSec) / baseRate) * 1000) / 10;
              if (Math.abs(ratioPct - 100) > 0.2) {
                nextPct[opName] = ratioPct;
                hasScaledOps = true;
              }
            }
          }
        }
      }

      const rawFlags: string[] = Array.isArray(rawFromRun?.flags)
        ? rawFromRun.flags
        : Array.isArray(schedItem?.k6Flags)
          ? schedItem.k6Flags
          : Array.isArray(detail?.run?.k6Flags)
            ? detail.run.k6Flags
            : [];
      if (rawFlags.includes('HTTP_DEBUG_FULL') || rawFromRun?.httpDebug === 'full') {
        setHttpDebug('full');
      } else if (rawFlags.includes('HTTP_DEBUG') || rawFromRun?.httpDebug === 'headers') {
        setHttpDebug('headers');
      } else {
        setHttpDebug('');
      }
      setSelectedFlags(
        rawFlags
          .map((f) => String(f))
          .filter((f) => f !== 'HTTP_DEBUG' && f !== 'HTTP_DEBUG_FULL' && knownFlagNames.has(f))
      );
    }

    setPctByOp(nextPct);
    const pctVals = Object.values(nextPct);
    const uniformPct =
      pctVals.length > 0 && pctVals.every((v) => v === pctVals[0]) ? pctVals[0] : null;
    setPctAllChip(uniformPct != null && [50, 80, 100, 120, 150, 200].includes(uniformPct) ? uniformPct : null);

    setHydratedKey(currentInitKey);

    if (hasSourceRun) {
      const hasScheduleOverrides = hasCustomEnv || hasScaledOps;
      if (hasScheduleOverrides) {
        setAdvancedOpen(true);
        if (!location.hash) {
          setMode('schedule');
          setTimePreset('front');
          setQueuePos('front');
          setLocalRunAt('');
          navigate(
            { pathname: location.pathname, search: location.search, hash: '#schedule' },
            { replace: true }
          );
        }
      }
      setRestoredFromRunInfo({
        runId: Number(detail?.run?.id ?? fromRunParam),
        hasScheduleOverrides,
      });
    } else {
      setRestoredFromRunInfo(null);
    }
  }, [
    data,
    currentInitKey,
    initialProf,
    fromRunParam,
    fromRunBundle,
    location.hash,
    location.pathname,
    location.search,
    navigate,
  ]);

  useEffect(() => {
    setMode(location.hash === '#schedule' ? 'schedule' : 'now');
  }, [location.hash]);

  const activeHosts = mode === 'schedule' ? schHosts : nowHosts;
  const setActiveHosts = mode === 'schedule' ? setSchHosts : setNowHosts;
  const effectiveGenCount = activeHosts.length > 0 ? activeHosts.length : Math.max(1, count);

  const activeHostsSet = useMemo(() => new Set<number>(activeHosts), [activeHosts]);

  // Дебаунс effectiveGenCount на 200мс для ключа запроса таймлайна
  useEffect(() => {
    if (!isHydrated) return;
    if (debouncedTimelineGenCount === effectiveGenCount) return;
    const t = window.setTimeout(() => {
      setDebouncedTimelineGenCount(effectiveGenCount);
    }, 200);
    return () => window.clearTimeout(t);
  }, [isHydrated, effectiveGenCount, debouncedTimelineGenCount]);

  const switchMode = useCallback(
    (nextMode: 'now' | 'schedule') => {
      setSubmitError(null);
      setMode(nextMode);
      const hash = nextMode === 'schedule' ? '#schedule' : '';
      navigate({ pathname: location.pathname, search: location.search, hash }, { replace: true });
    },
    [location.pathname, location.search, navigate]
  );

  const handleProfileChange = (nextPid: string) => {
    setSubmitError(null);
    setProfileId(nextPid);
    if (!countOverridden) {
      const selProf = (data?.profiles || []).find((p: any) => String(p.id) === String(nextPid));
      const nextGenCount = Math.max(
        1,
        Number(selProf?.generatorCount ?? data?.script?.generatorCount ?? data?.defaultCount ?? 1) || 1
      );
      setCount(nextGenCount);
      if (activeHosts.length === 0) {
        setDebouncedTimelineGenCount(nextGenCount);
      }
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

  const applyTimePreset = useCallback((p: TimePreset) => {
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
  }, []);

  const handleSelectTimelineAt = useCallback((val: string) => {
    setLocalRunAt(val);
    setQueuePos('');
    setTimePreset('custom');
  }, []);

  const timelineUrl = useMemo(() => {
    if (!id || mode !== 'schedule' || !isHydrated) return undefined;
    const sp = new URLSearchParams();
    if (profileId) sp.set('profile', profileId);
    sp.set('count', String(debouncedTimelineGenCount));
    return `/api/v1/schedule/scripts/${id}/timeline?${sp.toString()}`;
  }, [id, mode, isHydrated, profileId, debouncedTimelineGenCount]);

  const generators: any[] = data?.generators || EMPTY_LIST;
  const profiles: any[] = data?.profiles || EMPTY_LIST;
  const profileDetails: Record<string, any> = data?.profileDetails || EMPTY_PROFILE_DETAILS;

  const groupedProfiles = useMemo(() => groupProfilesByFolder<any>(profiles), [profiles]);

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

  const tagsByGenId = useMemo(() => {
    const map = new Map<number, string[]>();
    for (const g of generators) {
      map.set(Number(g.id), extractGeneratorTags(g));
    }
    return map;
  }, [generators]);

  const allGeneratorTags = useMemo(() => {
    const set = new Set<string>();
    for (const tags of tagsByGenId.values()) {
      for (const t of tags) {
        set.add(t);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'ru'));
  }, [tagsByGenId]);

  const parsedCustomEnv = useMemo<Record<string, string>>(() => {
    if (envMode !== 'custom') return {};
    const out: Record<string, string> = {};
    envText.split(/\r?\n/).forEach((l) => {
      const t = l.trim();
      if (!t || t.startsWith('#')) return;
      const eq = t.indexOf('=');
      if (eq > 0) out[t.slice(0, eq).trim()] = t.slice(eq + 1);
    });
    return out;
  }, [envMode, envText]);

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

  useEffect(() => {
    if (hasExternallyControlled && !liveControl) {
      setLiveControl(true);
    }
  }, [hasExternallyControlled, liveControl]);

  const effectiveLiveEnabled = liveControl || hasExternallyControlled;

  const parsedMaxRaw = Number(liveMaxInput);
  const isLiveMaxInvalid =
    liveMaxInput.trim() === '' || !Number.isFinite(parsedMaxRaw) || parsedMaxRaw < 100 || parsedMaxRaw > 1000;
  const effectiveLiveMaxPct = Number.isFinite(parsedMaxRaw)
    ? Math.min(1000, Math.max(100, Math.round(parsedMaxRaw)))
    : Math.min(1000, Math.max(100, Math.round(Number(liveMaxPct) || 200)));

  const parsedStartRaw = Number(liveStartInput);
  const isLiveStartBelowMin = liveStartInput.trim() === '' || !Number.isFinite(parsedStartRaw) || parsedStartRaw < 1;
  const isLiveStartAboveMax = Number.isFinite(parsedStartRaw) && parsedStartRaw > effectiveLiveMaxPct;
  const effectiveLiveStartPct = Number.isFinite(parsedStartRaw)
    ? Math.min(effectiveLiveMaxPct, Math.max(1, Math.round(parsedStartRaw * 10) / 10))
    : Math.min(effectiveLiveMaxPct, Math.max(1, Number(liveStartPct) || 1));

  const applyLiveCeilingPreset = (nextMax: number) => {
    setSubmitError(null);
    const clampedMax = Math.min(1000, Math.max(100, Math.round(nextMax)));
    setLiveMaxPct(clampedMax);
    setLiveMaxInput(String(clampedMax));
    const curStart = Number(liveStartInput);
    if (Number.isFinite(curStart) && curStart > clampedMax) {
      setLiveStartPct(clampedMax);
      setLiveStartInput(String(clampedMax));
    }
  };

  // Calculated RPS and VU pool preview from active plan/profile details
  const planMetrics = useMemo(() => {
    const ops: any[] = activeDetail?.ops || [];
    let baseTotalRps = 0;
    let effectiveTotalRps = 0;
    let explicitBaseVus = 0;
    let maxSlaSec = 1;

    for (const o of ops) {
      const baseRate =
        Number(o?.ratePerSec) > 0
          ? Number(o.ratePerSec)
          : o?.executor === 'externally-controlled'
            ? Math.max(0, Number(o?.vus) || 0)
            : 0;
      const opScale =
        mode === 'schedule' && pctByOp[o.name] != null && Number.isFinite(Number(pctByOp[o.name]))
          ? Number(pctByOp[o.name])
          : 100;
      const liveScale = effectiveLiveEnabled ? effectiveLiveStartPct : 100;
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

    const ceilingTotalRps = baseTotalRps * (effectiveLiveMaxPct / 100);
    const estimatedCeilingVus =
      planBaseVus > 0
        ? Math.max(effectiveGenCount, Math.ceil(planBaseVus * (effectiveLiveMaxPct / 100)))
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
  }, [activeDetail, data, mode, pctByOp, effectiveLiveEnabled, effectiveLiveStartPct, effectiveLiveMaxPct, effectiveGenCount]);

  // Сериализация JSON-превью выполняется исключительно при раскрытом блоке тонкой настройки и включённом превью
  const planPreviewJson = useMemo(() => {
    if (!advancedOpen || !showJsonPreview || !data?.script) return '';
    return JSON.stringify(
      {
        scriptId: Number(data.script.id),
        profile: activeDetail.title || 'Нагрузка скрипта',
        generators: activeHosts.length > 0 ? { ids: activeHosts } : { autoCount: effectiveGenCount },
        controlMode: liveControl
          ? {
              type: 'live-per-method',
              startPct: effectiveLiveStartPct,
              maxCeilingPct: effectiveLiveMaxPct,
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
  }, [
    advancedOpen,
    showJsonPreview,
    data?.script,
    activeDetail,
    activeHosts,
    effectiveGenCount,
    liveControl,
    effectiveLiveStartPct,
    effectiveLiveMaxPct,
    planMetrics.estimatedCeilingVus,
    mode,
    pctByOp,
    selectedFlags,
    httpDebug,
  ]);

  if (isLoading || !data) {
    return <Spinner label="Подготовка параметров запуска…" />;
  }

  const {
    script,
    k6Flags = [],
    freeCount = 0,
    blockReason,
    autoSelectedProfile,
    pendingScheduleCount = 0,
  } = data;

  const envCount =
    mode === 'schedule' && envMode === 'custom'
      ? Object.keys(parsedCustomEnv).length
      : Object.keys(activeDetail.env || {}).length;
  const changedOpsCount = mode === 'schedule' ? Object.values(pctByOp).filter((v) => Number(v) !== 100).length : 0;
  const activeFlagsCount = selectedFlags.length + (httpDebug ? 1 : 0);
  const customEnvActive = mode === 'schedule' && envMode === 'custom' ? 1 : 0;
  const customizationsCount = changedOpsCount + activeFlagsCount + customEnvActive;

  const loadEditUrl = `/scripts/${script.id}/load${profileId ? `?profile=${encodeURIComponent(profileId)}` : ''}`;

  const anyScaledOps = Object.values(pctByOp).some((v) => Math.abs(Number(v) - 100) > 0.05);
  const allOpsZeroInSchedule =
    mode === 'schedule' &&
    Object.keys(pctByOp).length > 0 &&
    Object.values(pctByOp).every((v) => !Number.isFinite(Number(v)) || Number(v) <= 0);
  const liveControlNoOpsBlocked = effectiveLiveEnabled && planMetrics.baseTotalRps <= 0 && !hasExternallyControlled;

  const freeGeneratorIds = generators
    .filter((g: any) => Boolean(g.availableForRuns))
    .map((g: any) => Number(g.id));
  const freeGeneratorIdsSet = new Set<number>(freeGeneratorIds);
  const onlineGeneratorIds = generators
    .filter((g: any) => g.status === 'ONLINE')
    .map((g: any) => Number(g.id));

  const unavailableSelectedNow =
    mode === 'now' ? generators.filter((g: any) => activeHostsSet.has(g.id) && !g.availableForRuns) : [];
  const offlineSelectedSchedule =
    mode === 'schedule' ? generators.filter((g: any) => activeHostsSet.has(g.id) && g.status !== 'ONLINE') : [];

  const revealSummaryError = (msg: string) => {
    setSubmitError(msg);
    setTimeout(() => {
      summaryErrorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 30);
  };

  const handleRunNow = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitError(null);
    setLiveMaxPct(effectiveLiveMaxPct);
    setLiveMaxInput(String(effectiveLiveMaxPct));
    setLiveStartPct(effectiveLiveStartPct);
    setLiveStartInput(String(effectiveLiveStartPct));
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
          liveControl: effectiveLiveEnabled,
          liveStartPct: effectiveLiveEnabled ? effectiveLiveStartPct : null,
          liveMaxPct: effectiveLiveEnabled ? effectiveLiveMaxPct : null,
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
      const msg = err?.message || 'Не удалось запустить тест';
      revealSummaryError(msg);
      toast.error(msg);
    } finally {
      setSubmitting(false);
    }
  };

  const handleSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitError(null);
    setLiveMaxPct(effectiveLiveMaxPct);
    setLiveMaxInput(String(effectiveLiveMaxPct));
    setLiveStartPct(effectiveLiveStartPct);
    setLiveStartInput(String(effectiveLiveStartPct));
    setSubmitting(true);
    try {
      if (localRunAt && !queuePos) {
        const checkDate = new Date(localRunAt);
        if (Number.isNaN(checkDate.getTime())) {
          throw new Error('Указано некорректное время старта');
        }
      }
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
          env: parsedCustomEnv,
          httpDebug,
          flags: selectedFlags,
          liveControl: effectiveLiveEnabled,
          liveStartPct: effectiveLiveEnabled ? effectiveLiveStartPct : null,
          liveMaxPct: effectiveLiveEnabled ? effectiveLiveMaxPct : null,
        },
      });
      qc.invalidateQueries({ queryKey: ['script-run-init', id] });
      qc.invalidateQueries({ queryKey: ['schedule-timeline'] });
      qc.invalidateQueries({ queryKey: ['schedule'] });
      toast.success(res.message || 'Запуск запланирован', {
        action: {
          label: 'Открыть расписание',
          onClick: () => navigate('/schedule'),
        },
      });
    } catch (err: any) {
      const msg = err?.message || 'Не удалось запланировать запуск';
      revealSummaryError(msg);
      toast.error(msg);
    } finally {
      setSubmitting(false);
    }
  };

  const toggleTagGenerators = (tag: string) => {
    const matchingIds = generators
      .filter(
        (g: any) =>
          (mode === 'schedule' || g.availableForRuns) &&
          (tagsByGenId.get(Number(g.id)) || []).includes(tag)
      )
      .map((g: any) => g.id as number);
    if (matchingIds.length === 0) return;
    setActiveHosts((prev) => {
      const prevSet = new Set(prev);
      const allSelected = matchingIds.every((gid) => prevSet.has(gid));
      if (allSelected) {
        const matchSet = new Set(matchingIds);
        return prev.filter((gid) => !matchSet.has(gid));
      }
      return Array.from(new Set([...prev, ...matchingIds]));
    });
  };

  const profileErrors: string[] = activeDetail.errors || [];
  const exceedsClusterCount = activeHosts.length === 0 && generators.length > 0 && count > generators.length;
  const blocked =
    Boolean(blockReason) ||
    generators.length === 0 ||
    profileErrors.length > 0 ||
    allOpsZeroInSchedule ||
    liveControlNoOpsBlocked ||
    exceedsClusterCount ||
    unavailableSelectedNow.length > 0;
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

  return (
    <div className="space-y-3.5">
      <ScriptHead script={script} />

      {restoredFromRunInfo && (
        <div className="rounded-xl border border-indigo-200 bg-indigo-50/80 px-4 py-2.5 text-xs text-indigo-900 dark:border-indigo-500/35 dark:bg-indigo-500/10 dark:text-indigo-200 flex flex-wrap items-center justify-between gap-2">
          <span className="flex items-center gap-2">
            <RotateCcw className="h-4 w-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
            <span>
              Параметры запуска восстановлены из прогона{' '}
              <Link to={`/runs/${restoredFromRunInfo.runId}`} className="font-mono font-semibold underline hover:no-underline">
                #{restoredFromRunInfo.runId}
              </Link>
              {restoredFromRunInfo.hasScheduleOverrides
                ? ' (включая индивидуальные ENV / % операций).'
                : '.'}
            </span>
          </span>
          <Link
            to={`/runs/${restoredFromRunInfo.runId}`}
            className="font-medium text-indigo-700 dark:text-indigo-300 hover:underline"
          >
            Открыть исходный отчёт →
          </Link>
        </div>
      )}

      {fromRunBundle?.loadError && (
        <div className="rounded-xl border border-amber-300 bg-amber-50/90 px-4 py-2.5 text-xs text-amber-900 dark:border-amber-500/35 dark:bg-amber-500/10 dark:text-amber-200 flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0" />
          <span>
            Не удалось восстановить параметры прогона #{fromRunParam}: {fromRunBundle.loadError}. Загружены параметры
            профиля по умолчанию.
          </span>
        </div>
      )}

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
        noValidate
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
                  onSelectLocalAt={handleSelectTimelineAt}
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
                    {groupedProfiles.map((grp) =>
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
                          setSubmitError(null);
                          setCount(Math.max(1, Number(e.target.value) || 1));
                          setCountOverridden(true);
                        }}
                        className="h-8 w-24 text-xs font-mono tabular-nums"
                      />
                      <span className="text-xs text-slate-500 dark:text-slate-400">
                        {activeHosts.length > 0
                          ? 'фиксированный список узлов (нагрузка делится поровну)'
                          : `автовыбор ${effectiveGenCount} ген. из свободных онлайн-узлов · равномерная балансировка RPS`}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        disabled={
                          freeGeneratorIds.length === 0 ||
                          (activeHosts.length === freeGeneratorIds.length &&
                            freeGeneratorIds.every((gid) => activeHostsSet.has(gid)))
                        }
                        onClick={() => {
                          setSubmitError(null);
                          setActiveHosts(freeGeneratorIds);
                        }}
                        className="rounded-md border border-indigo-200 bg-indigo-50/80 px-2.5 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-100 disabled:opacity-45 disabled:cursor-not-allowed dark:border-indigo-500/35 dark:bg-indigo-500/15 dark:text-indigo-200 dark:hover:bg-indigo-500/25 cursor-pointer transition-colors"
                      >
                        Выбрать все свободные ({freeGeneratorIds.length})
                      </button>

                      {mode === 'schedule' && onlineGeneratorIds.length > freeGeneratorIds.length && (
                        <button
                          type="button"
                          onClick={() => {
                            setSubmitError(null);
                            setActiveHosts(onlineGeneratorIds);
                          }}
                          className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-200 dark:hover:bg-[#1d273b] cursor-pointer transition-colors"
                        >
                          Все онлайн ({onlineGeneratorIds.length})
                        </button>
                      )}

                      {activeHosts.length > 0 && (
                        <button
                          type="button"
                          onClick={() => {
                            setSubmitError(null);
                            setActiveHosts([]);
                          }}
                          className="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50 hover:text-rose-600 dark:border-[#2d3a54] dark:bg-[#131b2a] dark:text-slate-300 dark:hover:text-rose-300 cursor-pointer transition-colors"
                        >
                          Снять выбор ({activeHosts.length})
                        </button>
                      )}
                    </div>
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
                          setDebouncedTimelineGenCount(expectedProfileGens!);
                          setCountOverridden(false);
                        }}
                      >
                        Выставить {expectedProfileGens}
                      </Button>
                    </div>
                  )}

                  {/* Быстрый выбор по тегам */}
                  <div className="space-y-2 pt-0.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        Узлы генерации{' '}
                        {activeHosts.length > 0
                          ? `(выбрано вручную: ${activeHosts.length})`
                          : `(вручную: 0 → автоподбор ${effectiveGenCount} ген.)`}
                      </span>
                      {allGeneratorTags.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          {allGeneratorTags.map((tag) => {
                            const tagGenIds = generators
                              .filter(
                                (g: any) =>
                                  (mode === 'schedule' || g.availableForRuns) &&
                                  (tagsByGenId.get(Number(g.id)) || []).includes(tag)
                              )
                              .map((g: any) => g.id as number);
                            const allTagChecked =
                              tagGenIds.length > 0 && tagGenIds.every((gid) => activeHostsSet.has(gid));
                            return (
                              <button
                                key={tag}
                                type="button"
                                disabled={tagGenIds.length === 0}
                                onClick={() => {
                                  setSubmitError(null);
                                  toggleTagGenerators(tag);
                                }}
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
                        </div>
                      )}
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {generators.map((g: any) => {
                        const checked = activeHostsSet.has(g.id);
                        const unavailableInNow = mode === 'now' && !g.availableForRuns;
                        const lockCheckbox = unavailableInNow && !checked;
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
                        const tags = tagsByGenId.get(Number(g.id)) || EMPTY_LIST;

                        return (
                          <label
                            key={g.id}
                            className={cn(
                              'flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs transition-colors',
                              lockCheckbox
                                ? 'opacity-55 bg-slate-50/70 border-slate-200 dark:bg-[#0d1320] dark:border-[#1e283c] cursor-not-allowed'
                                : checked && unavailableInNow
                                  ? 'border-rose-400 bg-rose-50/70 text-slate-900 dark:border-rose-500/50 dark:bg-rose-500/15 dark:text-slate-50 cursor-pointer'
                                  : checked
                                    ? 'border-indigo-500 bg-indigo-50/70 text-slate-900 dark:border-indigo-400 dark:bg-indigo-500/15 dark:text-slate-50 cursor-pointer'
                                    : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-[#243047] dark:bg-[#131b2a] dark:text-slate-200 dark:hover:bg-[#192336] cursor-pointer'
                            )}
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={lockCheckbox}
                                onChange={(e) => {
                                  setSubmitError(null);
                                  setActiveHosts((prev) =>
                                    e.target.checked ? [...prev, g.id] : prev.filter((x) => x !== g.id)
                                  );
                                }}
                                className="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 shrink-0"
                              />
                              <StatusDot tone={dotTone} pulse={Boolean(g.busy)} />
                              <span className="font-medium truncate">{g.name}</span>
                              {tags.slice(0, 2).map((t: string) => (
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
              effectiveLiveEnabled
                ? 'border-indigo-400 bg-indigo-50/35 dark:border-indigo-500/60 dark:bg-indigo-950/20'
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
                    <Badge variant={effectiveLiveEnabled ? 'info' : 'neutral'} dot={effectiveLiveEnabled}>
                      {effectiveLiveEnabled ? 'Активно: оп/с + Вкл/Выкл' : 'По плану профиля'}
                    </Badge>
                    {hasExternallyControlled && (
                      <Badge variant="info">Авто для профиля</Badge>
                    )}
                  </div>
                  <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                    Позволяет на лету менять целевой RPS (оп/с) и включать/выключать каждый метод отдельно прямо во
                    время теста (работает и на нескольких генераторах).
                  </p>
                </div>

                <Switch
                  checked={effectiveLiveEnabled}
                  disabled={hasExternallyControlled}
                  onChange={setLiveControl}
                />
              </div>

              {/* Раскрываемые параметры стартового уровня, потолка и расчёта пула VU */}
              {effectiveLiveEnabled && (
                <div className="rounded-lg border border-indigo-200/80 bg-white/90 p-3 dark:border-indigo-500/30 dark:bg-[#0d1320] space-y-2.5">
                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
                    <div className="sm:col-span-3">
                      <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Стартовый уровень, % (1..{effectiveLiveMaxPct})
                      </label>
                      <Input
                        type="number"
                        min={1}
                        max={effectiveLiveMaxPct}
                        value={liveStartInput}
                        onChange={(e) => {
                          setSubmitError(null);
                          setLiveStartInput(e.target.value);
                          const n = Number(e.target.value);
                          if (Number.isFinite(n) && n >= 1) {
                            setLiveStartPct(n);
                          }
                        }}
                        onBlur={() => {
                          setLiveStartPct(effectiveLiveStartPct);
                          setLiveStartInput(String(effectiveLiveStartPct));
                        }}
                        className={cn(
                          'h-8 text-xs font-mono tabular-nums',
                          (isLiveStartAboveMax || isLiveStartBelowMin) &&
                            'border-amber-400 focus:border-amber-500 dark:border-amber-500/70'
                        )}
                      />
                    </div>

                    <div className="sm:col-span-3">
                      <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Потолок, % (100..1000)
                      </label>
                      <Input
                        type="number"
                        min={100}
                        max={1000}
                        step={10}
                        value={liveMaxInput}
                        onChange={(e) => {
                          setSubmitError(null);
                          setLiveMaxInput(e.target.value);
                          const n = Number(e.target.value);
                          if (Number.isFinite(n) && n >= 100 && n <= 1000) {
                            setLiveMaxPct(Math.round(n));
                          }
                        }}
                        onBlur={() => {
                          setLiveMaxPct(effectiveLiveMaxPct);
                          setLiveMaxInput(String(effectiveLiveMaxPct));
                          if (effectiveLiveStartPct > effectiveLiveMaxPct) {
                            setLiveStartPct(effectiveLiveMaxPct);
                            setLiveStartInput(String(effectiveLiveMaxPct));
                          }
                        }}
                        className={cn(
                          'h-8 text-xs font-mono tabular-nums',
                          isLiveMaxInvalid && 'border-amber-400 focus:border-amber-500 dark:border-amber-500/70'
                        )}
                      />
                    </div>

                    <div className="sm:col-span-6 rounded-lg border border-slate-200/90 bg-slate-50/80 px-3 py-1.5 text-xs dark:border-[#232e44] dark:bg-[#131b2a] tabular-nums">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-slate-500 dark:text-slate-400">Диапазон RPS:</span>
                        <span className="font-semibold text-slate-900 dark:text-slate-100">
                          {planMetrics.baseTotalRps > 0
                            ? `${fmtRate(planMetrics.effectiveTotalRps)} → до ${fmtRate(planMetrics.ceilingTotalRps)} оп/с`
                            : `${effectiveLiveStartPct}% → до ${effectiveLiveMaxPct}%`}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2 mt-0.5">
                        <span className="text-slate-500 dark:text-slate-400">
                          {planMetrics.hasExplicitVus ? 'Пул VU по плану:' : 'Резерв пула VU:'}
                        </span>
                        <span className="font-semibold text-indigo-700 dark:text-indigo-300">
                          {planMetrics.estimatedCeilingVus > 0
                            ? `~${planMetrics.estimatedCeilingVus} VU (${planMetrics.perGenCeilingVus} VU/ген.)`
                            : `множитель ${effectiveLiveMaxPct}% на ${effectiveGenCount} ген.`}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Быстрые пресеты потолка и старта */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Потолок:</span>
                      {[150, 200, 300, 500].map((v) => {
                        const active = !isLiveMaxInvalid && effectiveLiveMaxPct === v;
                        return (
                          <button
                            key={v}
                            type="button"
                            onClick={() => applyLiveCeilingPreset(v)}
                            className={cn(
                              'rounded-md border px-2 py-0.5 text-[11px] font-medium tabular-nums transition-colors cursor-pointer',
                              active
                                ? 'border-indigo-600 bg-indigo-600 text-white dark:border-indigo-500 dark:bg-indigo-500'
                                : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-200 dark:hover:bg-[#1d273b]'
                            )}
                          >
                            {v}%
                          </button>
                        );
                      })}
                      {[100, 1000].map((v) => {
                        const active = !isLiveMaxInvalid && effectiveLiveMaxPct === v;
                        return (
                          <button
                            key={v}
                            type="button"
                            onClick={() => applyLiveCeilingPreset(v)}
                            className={cn(
                              'rounded-md border px-2 py-0.5 text-[11px] font-medium tabular-nums transition-colors cursor-pointer',
                              active
                                ? 'border-indigo-600 bg-indigo-600 text-white dark:border-indigo-500 dark:bg-indigo-500'
                                : 'border-slate-200/80 bg-white text-slate-500 hover:bg-slate-50 dark:border-[#243047] dark:bg-[#111723] dark:text-slate-400'
                            )}
                          >
                            {v}%
                          </button>
                        );
                      })}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Старт:</span>
                      {[50, 100].map((v) => {
                        const active = !isLiveStartAboveMax && !isLiveStartBelowMin && effectiveLiveStartPct === v;
                        return (
                          <button
                            key={v}
                            type="button"
                            onClick={() => {
                              setSubmitError(null);
                              setLiveStartPct(v);
                              setLiveStartInput(String(v));
                              if (effectiveLiveMaxPct < v) {
                                applyLiveCeilingPreset(Math.max(100, v));
                              }
                            }}
                            className={cn(
                              'rounded-md border px-2 py-0.5 text-[11px] font-medium tabular-nums transition-colors cursor-pointer',
                              active
                                ? 'border-indigo-600 bg-indigo-600 text-white dark:border-indigo-500 dark:bg-indigo-500'
                                : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-200'
                            )}
                          >
                            {v}%
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {isLiveStartAboveMax && (
                    <div className="rounded-lg border border-amber-300 bg-amber-50/90 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/12 dark:text-amber-100 flex flex-wrap items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5">
                        <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                        <span>
                          Стартовый уровень (<strong className="tabular-nums">{parsedStartRaw}%</strong>) выше потолка (
                          <strong className="tabular-nums">{effectiveLiveMaxPct}%</strong>) — при отправке будет
                          ограничен до <strong>{effectiveLiveMaxPct}%</strong>.
                        </span>
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={() => {
                            setLiveStartPct(effectiveLiveMaxPct);
                            setLiveStartInput(String(effectiveLiveMaxPct));
                          }}
                        >
                          Старт = {effectiveLiveMaxPct}%
                        </Button>
                        {parsedStartRaw <= 1000 && (
                          <Button
                            type="button"
                            variant="secondary"
                            size="xs"
                            onClick={() => applyLiveCeilingPreset(Math.ceil(parsedStartRaw))}
                          >
                            Потолок = {Math.min(1000, Math.ceil(parsedStartRaw))}%
                          </Button>
                        )}
                      </div>
                    </div>
                  )}

                  {(isLiveMaxInvalid || isLiveStartBelowMin) && !isLiveStartAboveMax && (
                    <div className="rounded-lg border border-amber-300 bg-amber-50/90 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/12 dark:text-amber-100 flex flex-wrap items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5">
                        <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                        <span>
                          Допустимые границы: старт <strong>1..{effectiveLiveMaxPct}%</strong>, потолок{' '}
                          <strong>100..1000%</strong> (будет применено {effectiveLiveStartPct}% / {effectiveLiveMaxPct}
                          %).
                        </span>
                      </span>
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => {
                          setLiveMaxPct(effectiveLiveMaxPct);
                          setLiveMaxInput(String(effectiveLiveMaxPct));
                          setLiveStartPct(effectiveLiveStartPct);
                          setLiveStartInput(String(effectiveLiveStartPct));
                        }}
                      >
                        Применить {effectiveLiveStartPct}% / {effectiveLiveMaxPct}%
                      </Button>
                    </div>
                  )}

                  {liveControlNoOpsBlocked && (
                    <div className="rounded-lg border border-rose-200 bg-rose-50/90 px-3 py-2 text-xs text-rose-900 dark:border-rose-500/35 dark:bg-rose-500/10 dark:text-rose-200 flex items-start gap-2">
                      <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                      <span>
                        Для живого управления по методам в профиле нужна хотя бы одна операция с целевым темпом (оп/с &gt;
                        0). Отключите живой режим или задайте операции в настройках нагрузки.
                      </span>
                    </div>
                  )}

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
                      changedOpsCount > 0 && (
                        <div className="flex items-center gap-2">
                          <Badge variant="warning">изменено: {changedOpsCount}</Badge>
                          <button
                            type="button"
                            onClick={() => {
                              const next: Record<string, number> = {};
                              Object.keys(pctByOp).forEach((k) => {
                                next[k] = 100;
                              });
                              setPctByOp(next);
                              setPctAllChip(100);
                            }}
                            className="text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                          >
                            Сбросить 100%
                          </button>
                        </div>
                      )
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
                                min={0}
                                max={10000}
                                step="any"
                                value={val}
                                onChange={(e) => {
                                  setSubmitError(null);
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
                    {activeHosts.length > 0
                      ? `${activeHosts.length} (выбрано вручную)`
                      : `0 вручную → авто (${effectiveGenCount})`}
                  </dd>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500 dark:text-slate-400">Режим управления</dt>
                  <dd>
                    <Badge variant={effectiveLiveEnabled ? 'info' : 'neutral'} dot={effectiveLiveEnabled}>
                      {effectiveLiveEnabled
                        ? `Живое по методам (${effectiveLiveStartPct}%..${effectiveLiveMaxPct}%)`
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
                  const liveScalePct = effectiveLiveEnabled ? effectiveLiveStartPct : 100;
                  const combinedScalePct = Math.round(((opScalePct * liveScalePct) / 100) * 100) / 100;
                  const baseRate =
                    Number(o.ratePerSec) > 0
                      ? Number(o.ratePerSec)
                      : o?.executor === 'externally-controlled'
                        ? Math.max(0, Number(o?.vus) || 0)
                        : 0;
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
                              : effectiveLiveEnabled
                                ? '0 оп/с (выкл.)'
                                : o.executor || '—'}
                          </span>
                          {(combinedScalePct !== 100 || effectiveLiveEnabled) && (
                            <Badge
                              variant={combinedScalePct !== 100 ? 'warning' : 'info'}
                              className="px-1.5 py-0 text-[10px]"
                            >
                              {effectiveLiveEnabled ? `live ${combinedScalePct}%` : `${combinedScalePct}%`}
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

            {/* Контроль готовности (Gates), ошибки мутаций и единая кнопка старта */}
            <CardBody className="space-y-3">
              <div ref={summaryErrorRef} className="space-y-2">
                {submitError && (
                  <div
                    role="alert"
                    className="rounded-lg border border-rose-300 bg-rose-50/95 px-3 py-2 text-xs text-rose-900 dark:border-rose-500/45 dark:bg-rose-500/15 dark:text-rose-100 flex items-start justify-between gap-2"
                  >
                    <span className="flex items-start gap-2 min-w-0">
                      <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                      <span className="font-medium break-words">{submitError}</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => setSubmitError(null)}
                      aria-label="Скрыть ошибку"
                      className="text-rose-500 hover:text-rose-800 dark:text-rose-300 dark:hover:text-white shrink-0 cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}

                {mode === 'now' && (envMode === 'custom' || anyScaledOps) && (
                  <div className="rounded-lg border border-indigo-200 bg-indigo-50/85 px-3 py-2 text-xs text-indigo-900 dark:border-indigo-500/35 dark:bg-indigo-500/12 dark:text-indigo-200 space-y-1">
                    <div className="flex items-start gap-1.5">
                      <Info className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400 shrink-0 mt-0.5" />
                      <span>
                        Индивидуальные ENV / % по операциям применяются через очередь планировщика (мгновенный старт
                        использует настройки профиля).
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        switchMode('schedule');
                        applyTimePreset('front');
                      }}
                      className="text-xs font-semibold text-indigo-700 dark:text-indigo-300 hover:underline cursor-pointer"
                    >
                      Поставить первым в очередь с учётом переопределений →
                    </button>
                  </div>
                )}

                {blocked ? (
                  <div className="rounded-lg border border-rose-200 bg-rose-50/85 px-3 py-2.5 text-xs text-rose-900 dark:border-rose-500/35 dark:bg-rose-500/12 dark:text-rose-200 space-y-1.5">
                    {generators.length === 0 && (
                      <div className="flex items-start gap-2">
                        <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                        <span>
                          Запуск заблокирован: нет подключённых генераторов (
                          <Link to="/generators?add=1" className="font-semibold underline">
                            добавить
                          </Link>
                          ).
                        </span>
                      </div>
                    )}

                    {blockReason && (
                      <div className="flex items-start gap-2">
                        <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                        <span>{blockReason}</span>
                      </div>
                    )}

                    {profileErrors.map((errMsg, idx) => (
                      <div key={idx} className="flex items-start gap-2">
                        <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                        <span>
                          {errMsg}{' '}
                          <Link to={loadEditUrl} className="font-semibold underline hover:no-underline">
                            Исправить в профиле →
                          </Link>
                        </span>
                      </div>
                    ))}

                    {unavailableSelectedNow.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="flex items-start gap-2">
                          <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                          <span>
                            Среди выбранных генераторов есть занятые или офлайн:{' '}
                            <strong>{unavailableSelectedNow.map((g: any) => g.name).join(', ')}</strong> — мгновенный
                            запуск будет отклонён.
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 pl-6">
                          <button
                            type="button"
                            onClick={() =>
                              setNowHosts((prev) => prev.filter((gid) => freeGeneratorIdsSet.has(gid)))
                            }
                            className="font-semibold text-indigo-700 dark:text-indigo-300 hover:underline cursor-pointer"
                          >
                            Убрать недоступные
                          </button>
                          <span className="text-slate-400">·</span>
                          <button
                            type="button"
                            onClick={() => switchMode('schedule')}
                            className="font-semibold text-indigo-700 dark:text-indigo-300 hover:underline cursor-pointer"
                          >
                            В очередь расписания →
                          </button>
                        </div>
                      </div>
                    )}

                    {exceedsClusterCount && (
                      <div className="flex items-start justify-between gap-2">
                        <span className="flex items-start gap-2">
                          <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                          <span>
                            Запрошено <strong>{count}</strong> ген., но в системе подключено всего{' '}
                            <strong>{generators.length}</strong>.
                          </span>
                        </span>
                        <button
                          type="button"
                          onClick={() => setCount(generators.length)}
                          className="font-semibold underline shrink-0 cursor-pointer"
                        >
                          Выставить {generators.length}
                        </button>
                      </div>
                    )}

                    {allOpsZeroInSchedule && (
                      <div className="flex items-start gap-2">
                        <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                        <span>Все операции масштабированы в 0% — задайте интенсивность &gt; 0% хотя бы для одной.</span>
                      </div>
                    )}

                    {liveControlNoOpsBlocked && (
                      <div className="flex items-start gap-2">
                        <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                        <span>
                          Живое управление требует хотя бы одну операцию с целевым RPS &gt; 0 (отключите живой режим или
                          настройте профиль).
                        </span>
                      </div>
                    )}
                  </div>
                ) : insufficientFreeNow ? (
                  <div className="rounded-lg border border-amber-300 bg-amber-50/90 px-3 py-2.5 text-xs text-amber-900 dark:border-amber-500/35 dark:bg-amber-500/10 dark:text-amber-200 space-y-1.5">
                    <div className="flex items-start gap-1.5 font-medium">
                      <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                      <span className="tabular-nums">
                        {freeCount === 0
                          ? `Вручную выбрано 0 ген. (автоподбор), но сейчас свободно 0 из ${generators.length} — мгновенный запуск будет отклонён сервером (не встаёт в очередь автоматически).`
                          : `В автоподборе требуется ${count} ген., но сейчас свободно только ${freeCount} — мгновенный запуск будет отклонён.`}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 pl-5">
                      {freeCount > 0 && (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              setCount(freeCount);
                              setCountOverridden(true);
                            }}
                            className="text-xs font-semibold text-amber-900 dark:text-amber-200 underline hover:no-underline cursor-pointer"
                          >
                            Запустить на {freeCount} ген.
                          </button>
                          <span className="text-amber-500">·</span>
                        </>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          switchMode('schedule');
                          applyTimePreset('front');
                        }}
                        className="text-xs font-semibold text-indigo-700 dark:text-indigo-300 hover:underline cursor-pointer"
                      >
                        Поставить в очередь расписания →
                      </button>
                    </div>
                  </div>
                ) : mode === 'schedule' && schHosts.length === 0 && freeCount === 0 ? (
                  <div className="rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200 flex items-start gap-2">
                    <Info className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                    <span>
                      {onlineGeneratorIds.length === 0
                        ? `Сейчас 0 онлайн-генераторов (из ${generators.length}): запуск не будет отклонён — он встанет в очередь расписания и стартует при выходе ${count} ген. в онлайн.`
                        : `Сейчас все онлайн-генераторы заняты (свободно 0): запуск встанет в очередь расписания и стартует автоматически после освобождения ${count} ген.`}
                    </span>
                  </div>
                ) : mode === 'schedule' && offlineSelectedSchedule.length > 0 ? (
                  <div className="rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200 flex items-start gap-2">
                    <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                    <span>
                      Среди выбранных узлов сейчас офлайн:{' '}
                      <strong>{offlineSelectedSchedule.map((g: any) => g.name).join(', ')}</strong>. Запуск встанет в
                      расписание, но к моменту старта узлы должны быть в сети.
                    </span>
                  </div>
                ) : (
                  <div className="flex items-center gap-2 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                    <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                    <span>
                      {mode === 'now'
                        ? nowHosts.length > 0
                          ? `Готов к запуску на ${nowHosts.length} выбранных ген.`
                          : `Готов к запуску — автоподбор ${count} из ${freeCount} свободных ген.`
                        : 'Готов к постановке в расписание'}
                    </span>
                  </div>
                )}
              </div>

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

      {batchOpen && (
        <BatchScheduleModal
          open={batchOpen}
          onClose={() => setBatchOpen(false)}
          defaultScriptId={Number(script.id)}
          preloadedGenerators={generators}
          onScheduled={() => {
            qc.invalidateQueries({ queryKey: ['script-run-init', id] });
            qc.invalidateQueries({ queryKey: ['schedule-timeline'] });
            qc.invalidateQueries({ queryKey: ['schedule'] });
          }}
        />
      )}
    </div>
  );
}

export function ScriptRunPage() {
  const { id } = useParams<{ id: string }>();
  return <ScriptRunPageInner key={id} />;
}
