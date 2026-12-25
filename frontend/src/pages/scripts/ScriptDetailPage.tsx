import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CategoryScale,
  Chart as ChartJS,
  Filler,
  Legend,
  LinearScale,
  LineElement,
  PointElement,
  Tooltip,
  type ChartOptions,
} from 'chart.js';
import { Line } from 'react-chartjs-2';
import { apiFetch, apiUploadWithProgress } from '@/lib/api';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  Input,
  KpiTile,
  Modal,
  SegmentedControl,
  Select,
  Spinner,
  StatusDot,
} from '@/components/ui/primitives';
import { HostKeyConfirmModal } from '@/components/shared/HostKeyConfirmModal';
import { useConfirm } from '@/components/ui/ConfirmContext';
import { useAuth } from '@/context/AuthContext';
import { useTheme } from '@/context/ThemeContext';
import { hexToRgba } from '@/lib/chartTheme';
import { ScriptHead } from './ScriptHead';
import {
  cn,
  conclusionVariant,
  fmtBytes,
  fmtDurationSec,
  fmtShortDate,
  runStatusMeta,
} from '@/lib/utils';
import type { HostKeyPromptState, ScriptTrendsResponse, TrendPointDto } from '@/types/domain';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Code2,
  Download,
  FileUp,
  GitBranch,
  GitCompare,
  Info,
  ListPlus,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  SlidersHorizontal,
  Square,
  TrendingUp,
  Upload,
  X,
} from 'lucide-react';
import { toast } from 'sonner';

ChartJS.register(CategoryScale, LinearScale, PointElement, LineElement, Filler, Tooltip, Legend);

type TrendMetricView = 'all' | 'rps' | 'latency';
type DetailBottomTab = 'versions' | 'operations';

const TERMINAL_RUN_STATUSES = new Set([
  'FINISHED',
  'SUCCEEDED',
  'FAILED',
  'STOPPED',
  'ABORTED',
  'CANCELLED',
]);

const ALLOWED_UPLOAD_EXT = /\.(tar\.gz|tgz|zip|js|mjs|cjs|ts)$/i;

function hasActiveScriptRuns(d: any): boolean {
  return (
    (d?.activeRuns?.length || 0) > 0 ||
    (d?.runs?.items || []).some((r: any) =>
      ['RUNNING', 'PREPARING', 'QUEUED', 'STOPPING'].includes(r.status)
    )
  );
}

function formatRunRowDuration(r: any): string {
  if (!r?.startedAt) return '—';
  const startMs = new Date(r.startedAt).getTime();
  if (Number.isNaN(startMs)) return '—';
  if (r.finishedAt) {
    const endMs = new Date(r.finishedAt).getTime();
    if (!Number.isNaN(endMs) && endMs >= startMs) {
      return fmtDurationSec(Math.max(1, Math.round((endMs - startMs) / 1000)));
    }
    return '—';
  }
  if (['RUNNING', 'STOPPING'].includes(String(r.status || ''))) {
    const liveSec = Math.max(1, Math.round((Date.now() - startMs) / 1000));
    return `${fmtDurationSec(liveSec)}…`;
  }
  return '—';
}

interface GitSyncNote {
  tone: 'success' | 'info' | 'danger';
  text: string;
}

function ScriptDetailPageInner() {
  const { id } = useParams<{ id: string }>();
  const { canEdit } = useAuth();
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === 'dark';
  const navigate = useNavigate();
  const confirm = useConfirm();
  const qc = useQueryClient();

  const [page, setPage] = useState(0);
  const [size, setSize] = useState(20);
  const [statusFilter, setStatusFilter] = useState('');
  const [selectedRunIds, setSelectedRunIds] = useState<number[]>([]);
  const [trendProfile, setTrendProfile] = useState('');
  const [trendView, setTrendView] = useState<TrendMetricView>('all');
  const [bottomTab, setBottomTab] = useState<DetailBottomTab>('versions');
  const [opFilter, setOpFilter] = useState('');

  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadDragOver, setUploadDragOver] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const [gitOpen, setGitOpen] = useState(false);
  const [gitImportError, setGitImportError] = useState<string | null>(null);

  // Upload version state
  const [upFile, setUpFile] = useState<File | null>(null);
  const [upEntry, setUpEntry] = useState('');
  const [upComment, setUpComment] = useState('');
  const [uploading, setUploading] = useState(false);

  // Git import state
  const [gitRepoId, setGitRepoId] = useState('');
  const [gitRef, setGitRef] = useState('main');
  const [gitEntry, setGitEntry] = useState('');
  const [gitComment, setGitComment] = useState('');
  const [gitRefs, setGitRefs] = useState<any[]>([]);
  const [loadingGitRefs, setLoadingGitRefs] = useState(false);
  const [gitCommits, setGitCommits] = useState<any[] | null>(null);
  const [gitSyncNote, setGitSyncNote] = useState<GitSyncNote | null>(null);
  const [hostKeyPrompt, setHostKeyPrompt] = useState<HostKeyPromptState | null>(null);
  const [requeueingById, setRequeueingById] = useState<Record<number, 'front' | 'back' | undefined>>({});
  const [rollingBackVid, setRollingBackVid] = useState<number | null>(null);

  const {
    data,
    isLoading,
    isError,
    error,
    refetch,
  } = useQuery<any>({
    queryKey: ['script', id, page, size, statusFilter],
    queryFn: ({ signal }) => {
      const sp = new URLSearchParams({ page: String(page), size: String(size) });
      if (statusFilter) sp.set('status', statusFilter);
      return apiFetch(`/api/v1/scripts/${id}?${sp.toString()}`, { signal });
    },
    placeholderData: keepPreviousData,
    refetchInterval: (query) => (hasActiveScriptRuns(query.state.data) ? 5000 : 30_000),
    refetchIntervalInBackground: false,
  });

  const isScriptActive = hasActiveScriptRuns(data);
  const prevScriptActiveRef = useRef(false);
  useEffect(() => {
    if (prevScriptActiveRef.current && !isScriptActive) {
      qc.invalidateQueries({ queryKey: ['script-trends', id] });
    }
    prevScriptActiveRef.current = isScriptActive;
  }, [isScriptActive, qc, id]);

  // Тренды агрегируют только завершённые прогоны — не опрашиваем их каждые 15с во время активного прогона
  // (они автоматически инвалидируются в момент завершения активного прогона выше).
  const { data: trendsData, isLoading: trendsLoading } = useQuery<ScriptTrendsResponse>({
    queryKey: ['script-trends', id, trendProfile],
    queryFn: ({ signal }) => {
      const sp = new URLSearchParams({ limit: '30' });
      if (trendProfile) sp.set('profileName', trendProfile);
      return apiFetch(`/api/v1/scripts/${id}/trends?${sp.toString()}`, { signal });
    },
    enabled: Boolean(id),
    placeholderData: keepPreviousData,
    refetchInterval: false,
    refetchIntervalInBackground: false,
  });

  const gitLatestMut = useMutation({
    mutationFn: () => apiFetch(`/api/v1/scripts/${id}/git-latest`, { method: 'POST' }),
    onMutate: () => setGitSyncNote(null),
    onSuccess: (res) => {
      const prevVid = data?.latestVersion?.id != null ? Number(data.latestVersion.id) : null;
      const nextVid = res?.version?.id != null ? Number(res.version.id) : null;
      const shortCommit = res?.version?.commitHash ? String(res.version.commitHash).slice(0, 8) : '';
      const alreadyUpToDate = prevVid !== null && nextVid !== null && prevVid === nextVid;

      setGitCommits(null);
      qc.invalidateQueries({ queryKey: ['script', id] });
      qc.invalidateQueries({ queryKey: ['script-load', id] });
      qc.invalidateQueries({ queryKey: ['script-run-init', id] });
      qc.invalidateQueries({ queryKey: ['scripts'] });

      if (alreadyUpToDate) {
        const msg = `Ветка ${data?.script?.gitBranch || 'Git'} актуальна — новых коммитов нет (активна v${
          res.version.number
        }${shortCommit ? ` · ${shortCommit}` : ''})`;
        setGitSyncNote({ tone: 'info', text: msg });
        toast.info(msg);
      } else {
        const msg = `Подтянут новый коммит${shortCommit ? ` ${shortCommit}` : ''} → активирована версия v${
          res.version.number
        }`;
        setGitSyncNote({ tone: 'success', text: msg });
        toast.success(msg);
      }
    },
    onError: (err: any) => {
      if (err?.data?.hostKeyRequired) {
        setHostKeyPrompt(err.data);
      } else {
        const msg = err?.message || 'Не удалось подтянуть изменения из Git';
        setGitSyncNote({ tone: 'danger', text: msg });
        toast.error(msg);
      }
    },
  });

  const gitCheckMut = useMutation({
    mutationFn: () => apiFetch(`/api/v1/scripts/${id}/git-check`),
    onMutate: () => setGitSyncNote(null),
    onSuccess: (res) => {
      const commits = res?.commits || [];
      setGitCommits(commits);
      if (!commits.length) {
        setGitSyncNote({
          tone: 'info',
          text: `В ветке ${data?.script?.gitBranch || 'Git'} новых коммитов нет`,
        });
        toast.info('Новых коммитов в ветке нет');
      }
    },
    onError: (err: any) => {
      if (err?.data?.hostKeyRequired) {
        setHostKeyPrompt(err.data);
      } else {
        const msg = err?.message || 'Не удалось проверить ветку Git';
        setGitSyncNote({ tone: 'danger', text: msg });
        toast.error(msg);
      }
    },
  });

  const stopActiveMut = useMutation({
    mutationFn: () => apiFetch(`/api/v1/scripts/${id}/stop`, { method: 'POST' }),
    onSuccess: (res) => {
      toast.info(`Остановлено активных запусков: ${res.stopped}`);
      qc.invalidateQueries({ queryKey: ['script', id] });
      qc.invalidateQueries({ queryKey: ['runs'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
    },
    onError: (err: any) => toast.error(err.message),
  });

  const requeueMut = useMutation({
    mutationFn: ({ runId, position }: { runId: number; position: 'front' | 'back' }) =>
      apiFetch(`/api/v1/runs/${runId}/requeue`, { method: 'POST', body: { position } }),
    onMutate: ({ runId, position }) => {
      setRequeueingById((prev) => ({ ...prev, [runId]: position }));
    },
    onSuccess: (res) => {
      toast.success(res.message || 'Прогон добавлен в очередь');
      qc.invalidateQueries({ queryKey: ['script', id] });
      qc.invalidateQueries({ queryKey: ['runs'] });
      qc.invalidateQueries({ queryKey: ['schedule'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
    },
    onError: (err: any) => toast.error(err.message),
    onSettled: (_data, _err, vars) => {
      setRequeueingById((prev) => {
        const next = { ...prev };
        delete next[vars.runId];
        return next;
      });
    },
  });

  const rollbackVerMut = useMutation({
    mutationFn: (vid: number) => apiFetch(`/api/v1/scripts/${id}/versions/${vid}/rollback`, { method: 'POST' }),
    onMutate: (vid) => setRollingBackVid(vid),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['script', id] });
      qc.invalidateQueries({ queryKey: ['scripts'] });
      qc.invalidateQueries({ queryKey: ['script-load', id] });
      qc.invalidateQueries({ queryKey: ['script-run-init', id] });
      toast.success(`Активирована версия v${res.version.number}`);
    },
    onError: (err: any) => toast.error(err.message),
    onSettled: () => setRollingBackVid(null),
  });

  const toggleSelectRun = useCallback((runId: number) => {
    setSelectedRunIds((prev) => {
      if (prev.includes(runId)) return prev.filter((x) => x !== runId);
      if (prev.length >= 6) {
        toast.warning('Для сравнения можно выбрать не более 6 прогонов');
        return prev;
      }
      return [...prev, runId];
    });
  }, []);

  const handleStopActiveRuns = useCallback(async () => {
    const count = data?.activeRuns?.length || 1;
    const ok = await confirm({
      title: 'Остановить активные прогоны скрипта?',
      message: `Будет отправлена команда остановки для всех активных прогонов (${count}) этого скрипта.`,
      confirmText: 'Остановить',
      variant: 'danger',
    });
    if (ok) stopActiveMut.mutate();
  }, [confirm, data?.activeRuns?.length, stopActiveMut]);

  const sortedTrendPoints = useMemo<TrendPointDto[]>(() => {
    const pts = trendsData?.points || [];
    return [...pts].sort((a, b) => {
      const ta = a.startedAt ? new Date(a.startedAt).getTime() : 0;
      const tb = b.startedAt ? new Date(b.startedAt).getTime() : 0;
      if (ta && tb && ta !== tb) return ta - tb;
      return a.runId - b.runId;
    });
  }, [trendsData]);

  const trendLabels = useMemo(
    () =>
      sortedTrendPoints.map(
        (pt) =>
          `${pt.baseline ? '★ ' : ''}#${pt.runId}${pt.versionNumber != null ? ` · v${pt.versionNumber}` : ''}`
      ),
    [sortedTrendPoints]
  );

  const rpsTrendChartData = useMemo(() => {
    return {
      labels: trendLabels,
      datasets: [
        {
          label: 'maxOkRps',
          data: sortedTrendPoints.map((pt) => (pt.maxOkRps != null ? Number(pt.maxOkRps) : null)),
          borderColor: '#10b981',
          backgroundColor: hexToRgba('#10b981', 0.14),
          fill: true,
          borderWidth: 2,
          tension: 0.2,
          pointRadius: sortedTrendPoints.map((pt) => (pt.baseline ? 6.5 : 3)),
          pointHoverRadius: sortedTrendPoints.map((pt) => (pt.baseline ? 8.5 : 5)),
          pointBackgroundColor: sortedTrendPoints.map((pt) => (pt.baseline ? '#fbbf24' : '#10b981')),
          pointBorderColor: sortedTrendPoints.map((pt) => (pt.baseline ? '#b45309' : '#10b981')),
          pointBorderWidth: sortedTrendPoints.map((pt) => (pt.baseline ? 2 : 1.5)),
        },
        {
          label: 'Средний RPS',
          data: sortedTrendPoints.map((pt) => (pt.avgRps != null ? Number(pt.avgRps) : null)),
          borderColor: '#6366f1',
          backgroundColor: hexToRgba('#6366f1', 0.08),
          borderWidth: 1.8,
          borderDash: [4, 3],
          tension: 0.2,
          pointRadius: sortedTrendPoints.map((pt) => (pt.baseline ? 6 : 2.8)),
          pointHoverRadius: sortedTrendPoints.map((pt) => (pt.baseline ? 8 : 4.5)),
          pointBackgroundColor: sortedTrendPoints.map((pt) => (pt.baseline ? '#fbbf24' : '#6366f1')),
          pointBorderColor: sortedTrendPoints.map((pt) => (pt.baseline ? '#b45309' : '#6366f1')),
          pointBorderWidth: sortedTrendPoints.map((pt) => (pt.baseline ? 2 : 1.5)),
        },
      ],
    };
  }, [trendLabels, sortedTrendPoints]);

  const latencyTrendChartData = useMemo(() => {
    return {
      labels: trendLabels,
      datasets: [
        {
          label: 'p95, мс',
          data: sortedTrendPoints.map((pt) => (pt.p95Ms != null ? Number(pt.p95Ms) : null)),
          borderColor: '#f59e0b',
          backgroundColor: hexToRgba('#f59e0b', 0.12),
          fill: true,
          borderWidth: 2,
          tension: 0.2,
          yAxisID: 'y',
          pointRadius: sortedTrendPoints.map((pt) => (pt.baseline ? 6.5 : 3)),
          pointHoverRadius: sortedTrendPoints.map((pt) => (pt.baseline ? 8.5 : 5)),
          pointBackgroundColor: sortedTrendPoints.map((pt) => (pt.baseline ? '#fbbf24' : '#f59e0b')),
          pointBorderColor: sortedTrendPoints.map((pt) => (pt.baseline ? '#78350f' : '#f59e0b')),
          pointBorderWidth: sortedTrendPoints.map((pt) => (pt.baseline ? 2 : 1.5)),
        },
        {
          label: 'p99, мс',
          data: sortedTrendPoints.map((pt) => (pt.p99Ms != null ? Number(pt.p99Ms) : null)),
          borderColor: '#8b5cf6',
          backgroundColor: hexToRgba('#8b5cf6', 0.06),
          borderWidth: 1.8,
          borderDash: [4, 3],
          tension: 0.2,
          yAxisID: 'y',
          pointRadius: sortedTrendPoints.map((pt) => (pt.baseline ? 6 : 2.8)),
          pointHoverRadius: sortedTrendPoints.map((pt) => (pt.baseline ? 8 : 4.5)),
          pointBackgroundColor: sortedTrendPoints.map((pt) => (pt.baseline ? '#fbbf24' : '#8b5cf6')),
          pointBorderColor: sortedTrendPoints.map((pt) => (pt.baseline ? '#78350f' : '#8b5cf6')),
        },
        {
          label: '% ошибок',
          data: sortedTrendPoints.map((pt) => (pt.errorPct != null ? Number(pt.errorPct) : null)),
          borderColor: '#ef4444',
          backgroundColor: hexToRgba('#ef4444', 0.1),
          borderWidth: 1.8,
          tension: 0.2,
          yAxisID: 'y1',
          pointRadius: sortedTrendPoints.map((pt) => (pt.baseline ? 6 : 2.8)),
          pointHoverRadius: sortedTrendPoints.map((pt) => (pt.baseline ? 8 : 4.5)),
          pointBackgroundColor: sortedTrendPoints.map((pt) => (pt.baseline ? '#fbbf24' : '#ef4444')),
          pointBorderColor: sortedTrendPoints.map((pt) => (pt.baseline ? '#78350f' : '#ef4444')),
        },
      ],
    };
  }, [trendLabels, sortedTrendPoints]);

  const rpsTrendOptions = useMemo<ChartOptions<'line'>>(() => {
    const tickColor = isDark ? '#9fb0c9' : '#64748b';
    const gridColor = isDark ? 'rgba(148, 163, 184, 0.12)' : 'rgba(226, 232, 240, 0.85)';
    return {
      animation: { duration: 180 },
      responsive: true,
      maintainAspectRatio: false,
      spanGaps: true,
      interaction: { mode: 'index', intersect: false },
      onClick: (_evt, elements) => {
        const idx = elements?.[0]?.index;
        if (idx != null && sortedTrendPoints[idx]) {
          navigate(`/runs/${sortedTrendPoints[idx].runId}`);
        }
      },
      scales: {
        x: {
          grid: { color: gridColor },
          ticks: { color: tickColor, font: { size: 10 }, maxRotation: 35 },
        },
        y: {
          beginAtZero: true,
          grid: { color: gridColor },
          ticks: { color: tickColor, font: { size: 11 } },
          title: { display: true, text: 'оп/с', color: tickColor, font: { size: 11, weight: 500 } },
        },
      },
      plugins: {
        legend: {
          display: true,
          position: 'bottom',
          labels: {
            color: isDark ? '#e2e8f0' : '#334155',
            boxWidth: 10,
            boxHeight: 10,
            padding: 12,
            font: { size: 11, weight: 500 },
          },
        },
        tooltip: {
          backgroundColor: isDark ? 'rgba(10, 14, 22, 0.96)' : 'rgba(15, 23, 42, 0.94)',
          titleColor: '#f8fafc',
          bodyColor: '#e2e8f0',
          padding: 10,
          cornerRadius: 8,
          callbacks: {
            afterTitle: (items) => {
              const idx = items?.[0]?.dataIndex;
              const pt = idx != null ? sortedTrendPoints[idx] : undefined;
              if (!pt) return '';
              const parts: string[] = [];
              if (pt.baseline) parts.push('★ Эталонный прогон');
              if (pt.profileName) parts.push(`Профиль: ${pt.profileName}`);
              if (pt.conclusion) parts.push(`Вердикт: ${pt.conclusion}`);
              if (pt.startedAt) parts.push(`Дата: ${fmtShortDate(pt.startedAt)}`);
              return parts.join('\n');
            },
          },
        },
      },
    };
  }, [isDark, sortedTrendPoints, navigate]);

  const latencyTrendOptions = useMemo<ChartOptions<'line'>>(() => {
    const tickColor = isDark ? '#9fb0c9' : '#64748b';
    const gridColor = isDark ? 'rgba(148, 163, 184, 0.12)' : 'rgba(226, 232, 240, 0.85)';
    return {
      animation: { duration: 180 },
      responsive: true,
      maintainAspectRatio: false,
      spanGaps: true,
      interaction: { mode: 'index', intersect: false },
      onClick: (_evt, elements) => {
        const idx = elements?.[0]?.index;
        if (idx != null && sortedTrendPoints[idx]) {
          navigate(`/runs/${sortedTrendPoints[idx].runId}`);
        }
      },
      scales: {
        x: {
          grid: { color: gridColor },
          ticks: { color: tickColor, font: { size: 10 }, maxRotation: 35 },
        },
        y: {
          type: 'linear',
          position: 'left',
          beginAtZero: true,
          grid: { color: gridColor },
          ticks: { color: tickColor, font: { size: 11 } },
          title: { display: true, text: 'p95 / p99, мс', color: tickColor, font: { size: 11, weight: 500 } },
        },
        y1: {
          type: 'linear',
          position: 'right',
          beginAtZero: true,
          suggestedMax: 5,
          grid: { drawOnChartArea: false },
          ticks: { color: '#ef4444', font: { size: 11 }, callback: (v) => `${v}%` },
          title: { display: true, text: '% ошибок', color: '#ef4444', font: { size: 11, weight: 500 } },
        },
      },
      plugins: {
        legend: {
          display: true,
          position: 'bottom',
          labels: {
            color: isDark ? '#e2e8f0' : '#334155',
            boxWidth: 10,
            boxHeight: 10,
            padding: 12,
            font: { size: 11, weight: 500 },
          },
        },
        tooltip: {
          backgroundColor: isDark ? 'rgba(10, 14, 22, 0.96)' : 'rgba(15, 23, 42, 0.94)',
          titleColor: '#f8fafc',
          bodyColor: '#e2e8f0',
          padding: 10,
          cornerRadius: 8,
          callbacks: {
            afterTitle: (items) => {
              const idx = items?.[0]?.dataIndex;
              const pt = idx != null ? sortedTrendPoints[idx] : undefined;
              if (!pt) return '';
              const parts: string[] = [];
              if (pt.baseline) parts.push('★ Эталонный прогон');
              if (pt.profileName) parts.push(`Профиль: ${pt.profileName}`);
              if (pt.conclusion) parts.push(`Вердикт: ${pt.conclusion}`);
              return parts.join('\n');
            },
          },
        },
      },
    };
  }, [isDark, sortedTrendPoints, navigate]);

  const fetchRefsForRepo = async (ridStr: string) => {
    if (!ridStr) return;
    setLoadingGitRefs(true);
    setGitImportError(null);
    try {
      const res = await apiFetch(`/api/v1/git-repos/${ridStr}/refresh`, { method: 'POST' });
      setGitRefs(res.refs || []);
    } catch (err: any) {
      if (err?.data?.hostKeyRequired) {
        setHostKeyPrompt(err.data);
      } else {
        const msg = err?.message || 'Не удалось обновить ветки';
        setGitImportError(msg);
        toast.error(msg);
      }
      const repo = (data?.gitRepos || []).find((r: any) => String(r.id) === ridStr);
      setGitRefs(repo?.cachedRefs || []);
    } finally {
      setLoadingGitRefs(false);
    }
  };

  const applyUploadFile = (f: File | null) => {
    setUploadError(null);
    if (!f) {
      setUpFile(null);
      return;
    }
    if (!ALLOWED_UPLOAD_EXT.test(f.name)) {
      setUploadError('Поддерживаются файлы .js, .mjs, .cjs, .ts, .zip и .tar.gz');
      return;
    }
    setUpFile(f);
  };

  const latestEntrypoint = data?.latestVersion?.entrypoint || '';

  const openUploadModal = useCallback(() => {
    setUploadError(null);
    setUpFile(null);
    setUpEntry(latestEntrypoint);
    setUpComment('');
    setUploadPct(null);
    setUploadOpen(true);
  }, [latestEntrypoint]);

  const headScript = useMemo(() => {
    if (!data?.script) return null;
    return {
      ...data.script,
      latestVersion: data.latestVersion ?? null,
      hasActiveRun: isScriptActive,
    };
  }, [data?.script, data?.latestVersion, isScriptActive]);

  const headRightActions = useMemo(() => {
    if (!canEdit || !data?.script) return undefined;
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <Button variant="outline" size="sm" onClick={openUploadModal}>
          <FileUp className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Новая версия</span>
        </Button>
        <Link to={`/scripts/${data.script.id}/run`}>
          <Button variant="primary" size="sm">
            <Play className="h-3.5 w-3.5 fill-current" />
            Запустить
          </Button>
        </Link>
      </div>
    );
  }, [canEdit, data?.script, openUploadModal]);

  if (isLoading && !data) return <Spinner label="Загрузка скрипта…" />;

  if (isError && !data) {
    return (
      <Card>
        <EmptyState
          icon={<AlertTriangle className="h-5 w-5 text-rose-500" />}
          title="Не удалось загрузить скрипт"
          description={(error as Error)?.message || 'Скрипт не найден или сервер временно недоступен.'}
          action={
            <div className="flex items-center gap-2">
              <Link to="/scripts">
                <Button variant="outline" size="sm">
                  <ArrowLeft className="h-3.5 w-3.5" />
                  К списку скриптов
                </Button>
              </Link>
              <Button size="sm" onClick={() => void refetch()}>
                <RefreshCw className="h-3.5 w-3.5" />
                Повторить
              </Button>
            </div>
          }
        />
      </Card>
    );
  }

  if (!data || !headScript) return <Spinner label="Загрузка скрипта…" />;

  const {
    script,
    latestVersion,
    versions = [],
    missingFiles = [],
    loadDefined,
    profiles = [],
    recentProfiles = [],
    activeOperations = [],
    activeRuns = [],
    runs,
    gitRepos = [],
  } = data;

  const enabledOpsCount = activeOperations.filter((o: any) => o.enabled !== false).length;

  const quickProfiles = (() => {
    const seen = new Set<number>();
    const out: any[] = [];
    for (const p of recentProfiles) {
      if (p?.id != null && !seen.has(Number(p.id))) {
        seen.add(Number(p.id));
        out.push(p);
      }
    }
    for (const p of profiles) {
      if (p?.id != null && !seen.has(Number(p.id))) {
        seen.add(Number(p.id));
        out.push(p);
      }
    }
    return out;
  })();

  const runItems: any[] = runs?.items || [];
  const latestTwoComparableIds: number[] = (() => {
    const terminal = runItems.filter((r) => TERMINAL_RUN_STATUSES.has(String(r.status || '')));
    if (terminal.length >= 2) {
      return [terminal[0].id, terminal[1].id];
    }
    return runItems.slice(0, 2).map((r) => r.id);
  })();

  const filteredOperations = opFilter.trim()
    ? activeOperations.filter((op: any) => {
        const term = opFilter.trim().toLowerCase();
        return (
          String(op.name || '').toLowerCase().includes(term) ||
          String(op.execFn || '').toLowerCase().includes(term) ||
          String(op.executor || '').toLowerCase().includes(term)
        );
      })
    : activeOperations;

  const openGitImportModal = () => {
    if (!gitRepos.length) {
      navigate('/git-repos');
      return;
    }
    const initRepo = script.gitRepoId ? String(script.gitRepoId) : String(gitRepos[0].id);
    setGitRepoId(initRepo);
    setGitRef(script.gitBranch || 'main');
    setGitEntry(script.gitEntrypoint || latestVersion?.entrypoint || 'main.js');
    setGitComment('');
    setGitImportError(null);
    const repoObj = gitRepos.find((r: any) => String(r.id) === initRepo);
    setGitRefs(repoObj?.cachedRefs || []);
    setGitOpen(true);
  };

  const singleTrendPoint = sortedTrendPoints.length === 1 ? sortedTrendPoints[0] : null;

  return (
    <div className="space-y-4">
      <ScriptHead script={headScript} rightActions={headRightActions} />

      {/* Активный прогон */}
      {activeRuns.length > 0 && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50/80 dark:border-emerald-500/30 dark:bg-emerald-950/25 px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2 text-xs text-emerald-950 dark:text-emerald-200">
            <StatusDot tone="success" pulse />
            <span className="font-semibold">Выполняется:</span>
            {activeRuns.map((ar: any) => (
              <Link
                key={ar.id}
                to={`/runs/${ar.id}`}
                className="inline-flex items-center gap-1 rounded-md bg-white dark:bg-[#151d2c] border border-emerald-200 dark:border-emerald-500/30 px-2 py-0.5 font-mono font-semibold tabular-nums text-emerald-700 dark:text-emerald-300 hover:underline"
              >
                #{ar.id} ({ar.status}){ar.loadProfileName ? ` · ${ar.loadProfileName}` : ''} →
              </Link>
            ))}
          </div>
          {canEdit && (
            <Button variant="danger" size="xs" loading={stopActiveMut.isPending} onClick={handleStopActiveRuns}>
              <Square className="h-3 w-3 fill-current" />
              Остановить
            </Button>
          )}
        </div>
      )}

      {missingFiles.length > 0 && (
        <div className="rounded-xl border border-amber-200 bg-amber-50/80 dark:border-amber-500/30 dark:bg-amber-950/25 px-4 py-2 text-xs text-amber-900 dark:text-amber-200 flex items-center gap-2 tabular-nums">
          <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0" />
          <span>
            У старых версий ({missingFiles.length}) отсутствует zip-архив на диске — загрузите свежую версию перед запуском.
          </span>
        </div>
      )}

      {/* Компактная полоса метрик и метаданных */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiTile
          label="Активная версия"
          tone="accent"
          value={latestVersion ? <span className="font-mono tabular-nums">v{latestVersion.number}</span> : '—'}
          meta={
            latestVersion ? (
              <span className="font-mono truncate block" title={latestVersion.entrypoint}>
                {latestVersion.entrypoint} · {latestVersion.sourceLabel}
              </span>
            ) : (
              'Нет загруженных версий'
            )
          }
          rightSlot={
            latestVersion ? (
              <Link
                to={`/scripts/${script.id}/versions/${latestVersion.id}`}
                className="text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:underline"
              >
                Детали →
              </Link>
            ) : undefined
          }
        />

        <KpiTile
          label="Операции сценария"
          value={enabledOpsCount}
          meta={`экспорт в JS: ${latestVersion?.operationsCount ?? 0}`}
          rightSlot={
            activeOperations.length > 0 ? (
              <button
                type="button"
                onClick={() => setBottomTab('operations')}
                className="text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
              >
                SLA →
              </button>
            ) : undefined
          }
        />

        <KpiTile
          label="Профили нагрузки"
          value={profiles.length > 0 ? profiles.length : loadDefined ? 'База' : '0'}
          meta={`генераторов: ${script.generatorCount}`}
          rightSlot={
            <Link
              to={`/scripts/${script.id}/load`}
              className="text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:underline"
            >
              Настроить →
            </Link>
          }
        />

        <KpiTile
          label="Прогоны"
          tone={activeRuns.length > 0 ? 'success' : 'neutral'}
          activePulse={activeRuns.length > 0}
          value={runs.totalElements}
          meta={
            runItems[0]
              ? `посл. #${runItems[0].id} · ${fmtShortDate(runItems[0].startedAt || runItems[0].queuedAt)}`
              : 'запусков не было'
          }
        />
      </div>

      {/* Единая компактная строка: Git-синхронизация и быстрый запуск профилей */}
      {((script.gitRepoId && script.gitBranch) || (canEdit && gitRepos.length > 0) || quickProfiles.length > 0) && (
        <div className="rounded-xl border border-slate-200/95 bg-white dark:border-[#232e44] dark:bg-[#111723] px-4 py-2.5 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <GitBranch className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
              {script.gitRepoId && script.gitBranch ? (
                <>
                  <span className="text-slate-600 dark:text-slate-300">
                    Git:{' '}
                    <b className="text-slate-900 dark:text-slate-100">
                      {script.gitRepoName || `#${script.gitRepoId}`}
                    </b>
                  </span>
                  <Badge variant="info" className="font-mono">
                    {script.gitBranch}
                  </Badge>
                  {script.gitEntrypoint && (
                    <code className="text-slate-500 dark:text-slate-400 font-mono">{script.gitEntrypoint}</code>
                  )}
                  {canEdit && (
                    <div className="flex flex-wrap items-center gap-1.5 ml-1">
                      <Button
                        variant="outline"
                        size="xs"
                        loading={gitCheckMut.isPending}
                        onClick={() => gitCheckMut.mutate()}
                      >
                        <RefreshCw className="h-3 w-3" />
                        Проверить
                      </Button>
                      <Button
                        variant="secondary"
                        size="xs"
                        loading={gitLatestMut.isPending}
                        onClick={() => gitLatestMut.mutate()}
                      >
                        Подтянуть из Git
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={openGitImportModal}
                        title="Изменить ветку или импортировать коммит из Git"
                      >
                        <Settings2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  )}
                </>
              ) : (
                canEdit &&
                gitRepos.length > 0 && (
                  <button
                    type="button"
                    onClick={openGitImportModal}
                    className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium cursor-pointer"
                  >
                    Привязать и импортировать из Git →
                  </button>
                )
              )}
            </div>

            {quickProfiles.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-slate-400 dark:text-slate-500">Профили:</span>
                {quickProfiles.slice(0, 5).map((p: any) => {
                  const encodedPid = encodeURIComponent(String(p.id));
                  return (
                    <span
                      key={p.id}
                      className="inline-flex items-center rounded-md border border-slate-200 dark:border-[#2d3a54] bg-slate-50 dark:bg-[#151d2c] overflow-hidden"
                    >
                      <Link
                        to={`/scripts/${script.id}/load?profile=${encodedPid}`}
                        className="px-2 py-0.5 font-medium text-slate-700 dark:text-slate-200 hover:text-indigo-600 dark:hover:text-indigo-400"
                        title={
                          p.lastRunAt
                            ? `Открыть в Студии нагрузки · Посл. запуск: ${fmtShortDate(p.lastRunAt)}`
                            : 'Открыть профиль в Студии нагрузки'
                        }
                      >
                        {p.folder ? `${p.folder}/${p.name}` : p.name}
                      </Link>
                      {canEdit && (
                        <Link
                          to={`/scripts/${script.id}/run?profile=${encodedPid}`}
                          title={`Запустить профиль «${p.name}»`}
                          aria-label={`Запустить профиль ${p.name}`}
                          className="border-l border-slate-200 dark:border-[#2d3a54] px-1.5 py-0.5 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-500/15 transition-colors"
                        >
                          <Play className="h-2.5 w-2.5 fill-current" />
                        </Link>
                      )}
                    </span>
                  );
                })}
                {quickProfiles.length > 5 && (
                  <Link
                    to={`/scripts/${script.id}/load`}
                    className="text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:underline tabular-nums"
                  >
                    +{quickProfiles.length - 5} ещё →
                  </Link>
                )}
              </div>
            )}
          </div>

          {gitSyncNote && (
            <div
              className={cn(
                'border-t border-slate-100 dark:border-[#1e283c] pt-2 flex items-center justify-between gap-2 text-xs',
                gitSyncNote.tone === 'danger'
                  ? 'text-rose-700 dark:text-rose-300'
                  : gitSyncNote.tone === 'success'
                    ? 'text-emerald-700 dark:text-emerald-300'
                    : 'text-slate-600 dark:text-slate-300'
              )}
            >
              <div className="flex items-center gap-1.5 min-w-0">
                {gitSyncNote.tone === 'danger' ? (
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                ) : gitSyncNote.tone === 'success' ? (
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <Info className="h-3.5 w-3.5 text-indigo-500 shrink-0" />
                )}
                <span className="break-words">{gitSyncNote.text}</span>
              </div>
              <button
                type="button"
                onClick={() => setGitSyncNote(null)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 shrink-0 cursor-pointer"
                aria-label="Скрыть статус Git"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {gitCommits && gitCommits.length > 0 && (
            <div className="border-t border-slate-100 dark:border-[#1e283c] pt-2 space-y-1">
              <div className="flex items-center justify-between text-[11px] font-semibold text-slate-600 dark:text-slate-300 tabular-nums">
                <span>Новые коммиты в ветке ({gitCommits.length})</span>
                <button
                  type="button"
                  onClick={() => setGitCommits(null)}
                  className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                >
                  Скрыть
                </button>
              </div>
              {gitCommits.slice(0, 6).map((c) => (
                <div key={c.hash} className="text-xs text-slate-600 dark:text-slate-300 flex items-center gap-2">
                  <code className="font-mono text-indigo-600 dark:text-indigo-400">{c.hash.slice(0, 8)}</code>
                  <span className="truncate flex-1">{c.message}</span>
                  <span className="text-slate-400 shrink-0">{c.author}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Тренды производительности */}
      <Card>
        <CardHeader className="flex-wrap">
          <div className="flex items-center gap-2">
            <TrendingUp className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
            <span className="font-semibold text-sm text-slate-900 dark:text-slate-100">
              Тренды производительности
            </span>
            {sortedTrendPoints.length >= 2 && (
              <span className="text-xs text-slate-400 dark:text-slate-500 tabular-nums">
                · {sortedTrendPoints.length} прог. (★ — эталон)
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {sortedTrendPoints.length >= 2 && (
              <SegmentedControl
                size="xs"
                value={trendView}
                onChange={setTrendView}
                options={[
                  { value: 'all', label: 'Все' },
                  { value: 'rps', label: 'RPS' },
                  { value: 'latency', label: 'Отклик и ошибки' },
                ]}
              />
            )}
            {((trendsData?.profiles?.length || 0) > 0 || Boolean(trendProfile)) && (
              <Select
                value={trendProfile}
                onChange={(e) => setTrendProfile(e.target.value)}
                className="h-7.5 text-xs w-44"
              >
                <option value="">Все профили</option>
                {(trendsData?.profiles || []).map((prof) => (
                  <option key={prof} value={prof}>
                    {prof}
                  </option>
                ))}
              </Select>
            )}
          </div>
        </CardHeader>
        <CardBody className={sortedTrendPoints.length < 2 ? 'py-3' : undefined}>
          {trendsLoading && !trendsData ? (
            <div className="py-2 text-center text-xs text-slate-400">Загрузка трендов…</div>
          ) : sortedTrendPoints.length < 2 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
              <div className="flex flex-wrap items-center gap-1.5">
                <Info className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                {singleTrendPoint ? (
                  <span>
                    Для построения графиков тренда нужен минимум 2 завершённых прогона — сейчас доступен только отчёт{' '}
                    <Link
                      to={`/runs/${singleTrendPoint.runId}`}
                      className="font-mono font-semibold text-indigo-600 dark:text-indigo-400 hover:underline"
                    >
                      #{singleTrendPoint.runId}
                    </Link>
                    {singleTrendPoint.avgRps != null ? ` (ср. ${Number(singleTrendPoint.avgRps).toFixed(1)} оп/с` : ''}
                    {singleTrendPoint.avgRps != null && singleTrendPoint.p95Ms != null
                      ? `, p95 ${Math.round(Number(singleTrendPoint.p95Ms))} мс)`
                      : singleTrendPoint.avgRps != null
                        ? ')'
                        : ''}
                    .
                  </span>
                ) : trendProfile ? (
                  <span>
                    Для профиля «{trendProfile}» пока нет завершённых прогонов (для графика тренда требуется минимум 2).
                  </span>
                ) : (
                  <span>
                    Для построения динамики RPS, p95/p99 и ошибок требуется минимум 2 завершённых прогона скрипта.
                  </span>
                )}
              </div>
              {trendProfile && (
                <Button variant="ghost" size="xs" onClick={() => setTrendProfile('')}>
                  Показать все профили
                </Button>
              )}
            </div>
          ) : (
            <div
              className={cn(
                'grid grid-cols-1 gap-4',
                trendView === 'all' &&
                  'lg:grid-cols-2 lg:gap-6 lg:divide-x lg:divide-slate-100 dark:lg:divide-[#1e283c]'
              )}
            >
              {(trendView === 'all' || trendView === 'rps') && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-slate-700 dark:text-slate-300">
                      Интенсивность (maxOkRps и средний RPS)
                    </span>
                    <span className="text-[11px] text-slate-400">клик по точке → отчёт</span>
                  </div>
                  <div className="h-52">
                    <Line data={rpsTrendChartData} options={rpsTrendOptions} />
                  </div>
                </div>
              )}

              {(trendView === 'all' || trendView === 'latency') && (
                <div className={cn('space-y-2', trendView === 'all' && 'lg:pl-6')}>
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-slate-700 dark:text-slate-300">
                      Время отклика (p95 / p99, мс) и % ошибок
                    </span>
                    <span className="text-[11px] text-slate-400">клик по точке → отчёт</span>
                  </div>
                  <div className="h-52">
                    <Line data={latencyTrendChartData} options={latencyTrendOptions} />
                  </div>
                </div>
              )}
            </div>
          )}
        </CardBody>
      </Card>

      {/* Панель сравнения выбранных прогонов (активируется при выборе ≥ 2 прогонов) */}
      {selectedRunIds.length >= 2 && (
        <div className="sticky top-14 z-30 rounded-xl border border-indigo-300 dark:border-indigo-500/40 bg-indigo-50/95 dark:bg-[#141c2e]/95 backdrop-blur px-4 py-2 shadow-sm flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <GitCompare className="h-4 w-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
            <span className="font-semibold text-slate-900 dark:text-slate-100">Выбрано для сравнения:</span>
            <div className="flex flex-wrap items-center gap-1">
              {selectedRunIds.map((sid) => (
                <span
                  key={sid}
                  className="inline-flex items-center gap-1 rounded-md border border-indigo-200 dark:border-indigo-500/35 bg-white dark:bg-[#1c263a] px-2 py-0.5 font-mono text-[11px] font-semibold tabular-nums text-indigo-700 dark:text-indigo-200"
                >
                  #{sid}
                  <button
                    type="button"
                    onClick={() => toggleSelectRun(sid)}
                    className="text-slate-400 hover:text-rose-600 cursor-pointer"
                    aria-label={`Убрать #${sid}`}
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="xs" onClick={() => setSelectedRunIds([])}>
              Сбросить выбор
            </Button>
            <Button
              variant="primary"
              size="xs"
              className="tabular-nums"
              onClick={() => navigate(`/runs/compare?ids=${selectedRunIds.join(',')}`)}
            >
              <GitCompare className="h-3.5 w-3.5" />
              Сравнить выбранные ({selectedRunIds.length})
            </Button>
          </div>
        </div>
      )}

      {/* Последние прогоны скрипта */}
      <Card className="overflow-hidden">
        <CardHeader className="flex-wrap">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-sm text-slate-900 dark:text-slate-100">
              Последние прогоны скрипта
            </span>
            <Badge variant="neutral">{runs.totalElements}</Badge>
            {selectedRunIds.length === 1 && (
              <span className="inline-flex items-center gap-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                · выбран #{selectedRunIds[0]} (отметьте ещё 1 для сравнения)
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {latestTwoComparableIds.length === 2 &&
              !(
                selectedRunIds.length === 2 &&
                selectedRunIds[0] === latestTwoComparableIds[0] &&
                selectedRunIds[1] === latestTwoComparableIds[1]
              ) && (
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => setSelectedRunIds(latestTwoComparableIds)}
                  title={`Выбрать прогоны #${latestTwoComparableIds[0]} и #${latestTwoComparableIds[1]} для сравнения`}
                >
                  <GitCompare className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                  Выбрать последние 2
                </Button>
              )}
            {selectedRunIds.length > 0 && (
              <Button variant="ghost" size="xs" onClick={() => setSelectedRunIds([])}>
                <X className="h-3.5 w-3.5" />
                Сбросить выбор
              </Button>
            )}
            <Select
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setPage(0);
              }}
              className="h-7.5 text-xs w-38"
            >
              <option value="">Все статусы</option>
              <option value="RUNNING">Выполняется</option>
              <option value="QUEUED">В очереди</option>
              <option value="FINISHED">Завершён</option>
              <option value="FAILED">Ошибка</option>
              <option value="ABORTED">Прерван</option>
            </Select>
            <Select
              value={String(size)}
              onChange={(e) => {
                setSize(Number(e.target.value));
                setPage(0);
              }}
              className="h-7.5 text-xs w-18 tabular-nums"
            >
              <option value="10">10</option>
              <option value="20">20</option>
              <option value="50">50</option>
            </Select>
          </div>
        </CardHeader>
        <CardBody className="p-0">
          {runItems.length === 0 ? (
            <EmptyState
              title={statusFilter ? 'Прогоны с выбранным статусом не найдены' : 'Прогонов пока нет'}
              action={
                statusFilter ? (
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() => {
                      setStatusFilter('');
                      setPage(0);
                    }}
                  >
                    Сбросить фильтр статуса
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-slate-50/80 dark:bg-[#151d2c] text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400 border-b border-slate-200/90 dark:border-[#232e44]">
                    <tr>
                      <th className="w-10 px-3 py-2 text-center font-semibold" title="Выбор для сравнения (до 6)">
                        Сравн.
                      </th>
                      <th className="text-left font-semibold px-3 py-2">Прогон</th>
                      <th className="text-left font-semibold px-3 py-2">Статус / Вердикт</th>
                      <th className="text-left font-semibold px-3 py-2">Профиль</th>
                      <th className="text-left font-semibold px-3 py-2">Длительность</th>
                      <th className="text-left font-semibold px-3 py-2">Запущен</th>
                      <th className="text-right font-semibold px-4 py-2">Действия</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                    {runItems.map((r: any) => {
                      const st = runStatusMeta(r.status, r.thresholdsFailed);
                      const isSelected = selectedRunIds.includes(r.id);
                      return (
                        <tr
                          key={r.id}
                          className={cn(
                            'hover:bg-slate-50/70 dark:hover:bg-[#161f31]/70 transition-colors',
                            isSelected && 'bg-indigo-50/50 dark:bg-indigo-950/25'
                          )}
                        >
                          <td
                            onClick={() => toggleSelectRun(r.id)}
                            title="Выбрать прогон для сравнения (от 2 до 6)"
                            className="px-3 py-2 text-center cursor-pointer select-none"
                          >
                            <input
                              type="checkbox"
                              checked={isSelected}
                              onClick={(e) => e.stopPropagation()}
                              onChange={() => toggleSelectRun(r.id)}
                              aria-label={`Выбрать прогон #${r.id} для сравнения`}
                              className="h-3.5 w-3.5 rounded border-slate-300 dark:border-slate-600 text-indigo-600 focus:ring-indigo-500 cursor-pointer"
                            />
                          </td>

                          <td className="px-3 py-2 whitespace-nowrap tabular-nums">
                            <div className="flex items-center gap-1.5">
                              <Link
                                to={`/runs/${r.id}`}
                                className="font-mono font-semibold text-slate-900 dark:text-slate-100 hover:text-indigo-600 dark:hover:text-indigo-400"
                              >
                                #{r.id}
                              </Link>
                              {r.baseline && <Badge variant="warning">★ Эталон</Badge>}
                            </div>
                          </td>

                          <td className="px-3 py-2 whitespace-nowrap">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <Badge variant={st.variant} dot>
                                {st.label}
                              </Badge>
                              {r.conclusion && (
                                <Badge variant={conclusionVariant(r.conclusion)}>{r.conclusion}</Badge>
                              )}
                            </div>
                            {r.stopReason && (
                              <div
                                title={r.stopReason}
                                className="text-[11px] text-slate-400 truncate max-w-[200px] mt-0.5"
                              >
                                {r.stopReason}
                              </div>
                            )}
                          </td>

                          <td className="px-3 py-2 whitespace-nowrap text-xs">
                            {r.loadProfileName ? (
                              <Badge variant="info">{r.loadProfileName}</Badge>
                            ) : (
                              <span className="text-slate-400 dark:text-slate-500">Базовый</span>
                            )}
                          </td>

                          <td className="px-3 py-2 whitespace-nowrap text-xs text-slate-600 dark:text-slate-300 tabular-nums">
                            {formatRunRowDuration(r)}
                          </td>

                          <td className="px-3 py-2 whitespace-nowrap text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                            <div>{fmtShortDate(r.startedAt || r.queuedAt)}</div>
                            {r.createdBy && <div className="text-[11px] text-slate-400">{r.createdBy}</div>}
                          </td>

                          <td className="px-4 py-2 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1">
                              {canEdit && (
                                <>
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    loading={requeueingById[r.id] === 'back'}
                                    disabled={Boolean(requeueingById[r.id])}
                                    title="Поставить такой же прогон в конец очереди"
                                    onClick={() => requeueMut.mutate({ runId: r.id, position: 'back' })}
                                  >
                                    <RotateCcw className="h-3.5 w-3.5" />
                                    <span className="hidden xl:inline">В очередь</span>
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    className="h-7 w-7"
                                    loading={requeueingById[r.id] === 'front'}
                                    disabled={Boolean(requeueingById[r.id])}
                                    title="В начало очереди (сразу после текущего)"
                                    onClick={() => requeueMut.mutate({ runId: r.id, position: 'front' })}
                                  >
                                    <ListPlus className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                                  </Button>
                                  <Link
                                    to={`/scripts/${script.id}/run?fromRun=${r.id}`}
                                    title={`Изменить параметры прогона #${r.id} и запустить…`}
                                    aria-label={`Изменить параметры прогона #${r.id} и запустить`}
                                  >
                                    <Button variant="ghost" size="icon" className="h-7 w-7">
                                      <SlidersHorizontal className="h-3.5 w-3.5 text-slate-500 hover:text-indigo-600 dark:text-slate-400 dark:hover:text-indigo-300" />
                                    </Button>
                                  </Link>
                                </>
                              )}
                              <Link to={`/runs/${r.id}`}>
                                <Button variant="outline" size="xs">
                                  Отчёт
                                </Button>
                              </Link>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {runs.totalPages > 1 && (
                <div className="flex items-center justify-between border-t border-slate-100 dark:border-[#1e283c] px-4 py-2.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                  <span>
                    Стр. {runs.page + 1} из {runs.totalPages}
                  </span>
                  <div className="flex gap-1">
                    <Button
                      variant="outline"
                      size="xs"
                      disabled={runs.page <= 0}
                      onClick={() => setPage((p) => p - 1)}
                      aria-label="Предыдущая страница"
                    >
                      <ChevronLeft className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      variant="outline"
                      size="xs"
                      disabled={runs.page + 1 >= runs.totalPages}
                      onClick={() => setPage((p) => p + 1)}
                      aria-label="Следующая страница"
                    >
                      <ChevronRight className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </CardBody>
      </Card>

      {/* История версий (vN) и сводка операций / SLA */}
      <Card className="overflow-hidden">
        <CardHeader className="flex-wrap">
          <SegmentedControl
            size="xs"
            value={bottomTab}
            onChange={setBottomTab}
            options={[
              { value: 'versions', label: 'История версий', count: versions.length },
              { value: 'operations', label: 'Операции и SLA', count: activeOperations.length },
            ]}
          />

          <div className="flex flex-wrap items-center gap-1.5">
            {bottomTab === 'versions' && canEdit && (
              <>
                <Button variant="outline" size="xs" onClick={openUploadModal}>
                  <FileUp className="h-3.5 w-3.5" />
                  Загрузить файл
                </Button>
                {gitRepos.length > 0 && (
                  <Button variant="outline" size="xs" onClick={openGitImportModal}>
                    <GitBranch className="h-3.5 w-3.5" />
                    Из Git
                  </Button>
                )}
              </>
            )}
            {bottomTab === 'operations' && (
              <>
                {activeOperations.length >= 8 && (
                  <div className="relative w-44">
                    <Search className="h-3 w-3 text-slate-400 absolute left-2.5 top-2 pointer-events-none" />
                    <Input
                      value={opFilter}
                      onChange={(e) => setOpFilter(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape' && opFilter) {
                          e.preventDefault();
                          e.stopPropagation();
                          setOpFilter('');
                        }
                      }}
                      placeholder="Фильтр операций…"
                      className="h-7 pl-7 pr-6 text-xs"
                    />
                    {opFilter && (
                      <button
                        type="button"
                        onClick={() => setOpFilter('')}
                        className="absolute right-2 top-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                        aria-label="Очистить фильтр операций"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                )}
                <Link to={`/scripts/${script.id}/load`}>
                  <Button variant="outline" size="xs">
                    Настроить профили и SLA →
                  </Button>
                </Link>
              </>
            )}
          </div>
        </CardHeader>

        <CardBody className="p-0">
          {bottomTab === 'versions' ? (
            versions.length === 0 ? (
              <EmptyState title="Версий пока нет" />
            ) : (
              <div className="overflow-x-auto max-h-[460px] overflow-y-auto">
                <table className="w-full text-sm">
                  <thead className="bg-slate-50/80 dark:bg-[#151d2c] text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400 border-b border-slate-200/90 dark:border-[#232e44] sticky top-0 z-10">
                    <tr>
                      <th className="text-left font-semibold px-4 py-2">Версия</th>
                      <th className="text-left font-semibold px-3 py-2">Entrypoint / Источник</th>
                      <th className="text-left font-semibold px-3 py-2">Операции / Размер</th>
                      <th className="text-left font-semibold px-3 py-2">Комментарий</th>
                      <th className="text-left font-semibold px-3 py-2">Создана</th>
                      <th className="text-right font-semibold px-4 py-2">Действия</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                    {versions.map((v: any, idx: number) => (
                      <tr
                        key={v.id}
                        className="hover:bg-slate-50/70 dark:hover:bg-[#161f31]/70 transition-colors"
                      >
                        <td className="px-4 py-2.5 whitespace-nowrap tabular-nums">
                          <div className="flex items-center gap-1.5">
                            <Link
                              to={`/scripts/${script.id}/versions/${v.id}`}
                              className="font-mono font-semibold text-slate-900 dark:text-slate-100 hover:text-indigo-600 dark:hover:text-indigo-400"
                            >
                              v{v.number}
                            </Link>
                            {idx === 0 && (
                              <Badge variant="success" dot>
                                Активна
                              </Badge>
                            )}
                            {!v.validForModel && <Badge variant="warning">Опции</Badge>}
                            {v.hasFiles === false && <Badge variant="danger">Нет zip</Badge>}
                          </div>
                        </td>

                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <div className="flex items-center gap-1.5">
                            <code className="font-mono text-xs text-slate-700 dark:text-slate-200">
                              {v.entrypoint}
                            </code>
                            <Badge variant="neutral">{v.sourceLabel}</Badge>
                          </div>
                        </td>

                        <td className="px-3 py-2.5 whitespace-nowrap text-xs text-slate-600 dark:text-slate-300 tabular-nums">
                          {v.operationsCount} оп. · {fmtBytes(v.sizeBytes)}
                        </td>

                        <td className="px-3 py-2.5 text-xs text-slate-600 dark:text-slate-300 max-w-xs">
                          <span className="line-clamp-1" title={v.comment || undefined}>
                            {v.comment || '—'}
                          </span>
                        </td>

                        <td className="px-3 py-2.5 whitespace-nowrap text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                          {fmtShortDate(v.createdAt)}
                          {v.createdBy ? ` · ${v.createdBy}` : ''}
                        </td>

                        <td className="px-4 py-2.5 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1">
                            {canEdit && idx > 0 && v.hasFiles !== false && (
                              <Button
                                variant="ghost"
                                size="xs"
                                loading={rollingBackVid === v.id}
                                onClick={() => rollbackVerMut.mutate(v.id)}
                                title={`Создать новую активную версию из v${v.number}`}
                              >
                                <RotateCcw className="h-3.5 w-3.5" />
                                Сделать активной
                              </Button>
                            )}
                            {canEdit && v.hasFiles !== false && (
                              <Link to={`/scripts/${script.id}/versions/${v.id}/edit`} title="Редактировать код">
                                <Button variant="ghost" size="xs">
                                  <Code2 className="h-3.5 w-3.5" />
                                  <span className="hidden xl:inline">Код</span>
                                </Button>
                              </Link>
                            )}
                            {v.hasFiles !== false && (
                              <a
                                href={`/scripts/${script.id}/versions/${v.id}/download`}
                                download
                                title="Скачать ZIP"
                              >
                                <Button variant="ghost" size="icon" className="h-7 w-7">
                                  <Download className="h-3.5 w-3.5" />
                                </Button>
                              </a>
                            )}
                            <Link to={`/scripts/${script.id}/versions/${v.id}`}>
                              <Button variant="outline" size="xs">
                                Детали
                              </Button>
                            </Link>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          ) : activeOperations.length === 0 ? (
            <EmptyState
              title="Базовая нагрузка и операции ещё не настроены"
              description="Откройте раздел «Нагрузка и профили», чтобы задать исполнители k6 и пороги SLA."
              action={
                <Link to={`/scripts/${script.id}/load`}>
                  <Button variant="outline" size="xs">
                    Перейти к настройке нагрузки
                  </Button>
                </Link>
              }
            />
          ) : filteredOperations.length === 0 ? (
            <EmptyState
              title="Операции по фильтру не найдены"
              action={
                <Button variant="outline" size="xs" onClick={() => setOpFilter('')}>
                  Сбросить фильтр
                </Button>
              }
            />
          ) : (
            <div className="overflow-x-auto max-h-[460px] overflow-y-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50/80 dark:bg-[#151d2c] text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400 border-b border-slate-200/90 dark:border-[#232e44] sticky top-0 z-10">
                  <tr>
                    <th className="text-left font-semibold px-4 py-2">Сценарий</th>
                    <th className="text-left font-semibold px-3 py-2">JS-функция</th>
                    <th className="text-left font-semibold px-3 py-2">Исполнитель k6</th>
                    <th className="text-left font-semibold px-4 py-2">Пороги SLA</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                  {filteredOperations.map((op: any, idx: number) => (
                    <tr key={`${op.name}-${idx}`} className={op.enabled === false ? 'opacity-50' : ''}>
                      <td className="px-4 py-2.5 font-semibold text-slate-900 dark:text-slate-100">
                        <div className="flex items-center gap-1.5">
                          <span>{op.name}</span>
                          {op.enabled === false && <Badge variant="neutral">Выкл</Badge>}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 font-mono text-indigo-600 dark:text-indigo-400">{op.execFn}()</td>
                      <td className="px-3 py-2.5 font-mono text-slate-600 dark:text-slate-300 tabular-nums">
                        {op.executor}
                        {op.ratePerSec != null && Number(op.ratePerSec) > 0 ? ` · ${op.ratePerSec} оп/с` : ''}
                      </td>
                      <td className="px-4 py-2.5 text-slate-600 dark:text-slate-300 tabular-nums">
                        p{op.slaPercentile || 95} ≤ {op.slaThresholdMs ?? 1000} мс · ошибки ≤ {op.maxErrorPct ?? 1}%
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardBody>
      </Card>

      {/* Модалка загрузки новой версии с Drag & Drop и прогрессом */}
      <Modal open={uploadOpen} onClose={() => setUploadOpen(false)} title="Загрузить новую версию">
        <form
          className="space-y-3"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!upFile) {
              setUploadError('Выберите файл .js, .ts или .zip');
              toast.error('Выберите файл .js или .zip');
              return;
            }
            setUploading(true);
            setUploadPct(0);
            setUploadError(null);
            try {
              const fd = new FormData();
              fd.append('file', upFile);
              fd.append('entrypoint', upEntry.trim());
              fd.append('comment', upComment);
              const res = await apiUploadWithProgress(`/api/v1/scripts/${script.id}/versions`, fd, {
                onProgress: (loaded, total) => {
                  if (total > 0) {
                    setUploadPct(Math.min(100, Math.round((loaded / total) * 100)));
                  }
                },
              });
              toast.success(`Загружена версия v${res.version.number}`);
              setUploadOpen(false);
              setUpFile(null);
              setUpComment('');
              qc.invalidateQueries({ queryKey: ['script', id] });
              qc.invalidateQueries({ queryKey: ['script-load', id] });
              qc.invalidateQueries({ queryKey: ['script-run-init', id] });
              qc.invalidateQueries({ queryKey: ['scripts'] });
            } catch (err: any) {
              const msg = err?.message || 'Не удалось загрузить новую версию';
              setUploadError(msg);
              toast.error(msg);
            } finally {
              setUploading(false);
              setUploadPct(null);
            }
          }}
        >
          {uploadError && (
            <div
              role="alert"
              className="rounded-lg border border-rose-200 bg-rose-50 dark:border-rose-500/35 dark:bg-rose-950/30 px-3 py-2 text-xs text-rose-800 dark:text-rose-200 flex items-start gap-2"
            >
              <AlertTriangle className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
              <span className="break-words">{uploadError}</span>
            </div>
          )}

          <div
            onDragOver={(e) => {
              e.preventDefault();
              setUploadDragOver(true);
            }}
            onDragLeave={(e) => {
              if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
              setUploadDragOver(false);
            }}
            onDrop={(e) => {
              e.preventDefault();
              setUploadDragOver(false);
              applyUploadFile(e.dataTransfer.files?.[0] || null);
            }}
            className={cn(
              'rounded-xl border-2 border-dashed p-4 text-center transition-colors',
              uploadDragOver
                ? 'border-indigo-500 bg-indigo-50/60 dark:bg-indigo-500/15'
                : 'border-slate-300 bg-slate-50/40 hover:border-indigo-300 dark:border-[#2d3a54] dark:bg-[#0d1320]'
            )}
          >
            <label className="cursor-pointer flex flex-col items-center gap-1 text-xs">
              <Upload className="h-5 w-5 text-indigo-600 dark:text-indigo-400" />
              <span className="font-medium text-slate-700 dark:text-slate-200 tabular-nums">
                {upFile
                  ? `Выбран файл: ${upFile.name} (${fmtBytes(upFile.size)})`
                  : 'Перетащите .js / .ts / .zip сюда или нажмите для выбора'}
              </span>
              <input
                type="file"
                accept=".js,.mjs,.cjs,.ts,.zip,.tar.gz,.tgz"
                onChange={(e) => applyUploadFile(e.target.files?.[0] || null)}
                className="hidden"
              />
            </label>
            {upFile && (
              <button
                type="button"
                onClick={() => setUpFile(null)}
                className="mt-1.5 inline-flex items-center gap-1 text-[11px] text-slate-500 hover:text-rose-600 dark:text-slate-400 dark:hover:text-rose-400 cursor-pointer"
              >
                <X className="h-3 w-3" />
                Очистить выбор
              </button>
            )}
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
              Entrypoint {upFile?.name.toLowerCase().endsWith('.zip') ? '(главный файл в .zip)' : '(необязательно)'}
            </label>
            <Input
              value={upEntry}
              onChange={(e) => setUpEntry(e.target.value)}
              placeholder={latestVersion?.entrypoint || 'main.js'}
              className="font-mono"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Комментарий</label>
            <Input value={upComment} onChange={(e) => setUpComment(e.target.value)} placeholder="Что изменилось" />
          </div>
          {uploading && uploadPct !== null && (
            <div className="space-y-1 text-xs">
              <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 tabular-nums">
                <span>{uploadPct < 100 ? 'Загрузка файла…' : 'Проверка сценария k6…'}</span>
                <span>{uploadPct}%</span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-[#1e283d]">
                <div
                  className="h-full bg-indigo-600 dark:bg-indigo-400 transition-[width] duration-150"
                  style={{ width: `${uploadPct}%` }}
                />
              </div>
            </div>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="outline" size="sm" onClick={() => setUploadOpen(false)}>
              Отмена
            </Button>
            <Button type="submit" size="sm" loading={uploading}>
              {uploading && uploadPct !== null ? `Загрузка ${uploadPct}%` : 'Загрузить версию'}
            </Button>
          </div>
        </form>
      </Modal>

      {/* Модалка импорта версии из Git */}
      <Modal open={gitOpen} onClose={() => setGitOpen(false)} title="Импортировать версию из Git">
        <form
          className="space-y-3"
          onSubmit={async (e) => {
            e.preventDefault();
            setUploading(true);
            setGitImportError(null);
            try {
              const res = await apiFetch(`/api/v1/scripts/${script.id}/git-import`, {
                method: 'POST',
                body: {
                  repoId: Number(gitRepoId),
                  ref: gitRef.trim(),
                  entrypoint: gitEntry.trim(),
                  comment: gitComment,
                },
              });
              toast.success(`Импортирована версия v${res.version.number}`);
              setGitOpen(false);
              qc.invalidateQueries({ queryKey: ['script', id] });
              qc.invalidateQueries({ queryKey: ['script-load', id] });
              qc.invalidateQueries({ queryKey: ['script-run-init', id] });
              qc.invalidateQueries({ queryKey: ['scripts'] });
            } catch (err: any) {
              if (err?.data?.hostKeyRequired) {
                setHostKeyPrompt(err.data);
              } else {
                const msg = err?.message || 'Не удалось импортировать версию из Git';
                setGitImportError(msg);
                toast.error(msg);
              }
            } finally {
              setUploading(false);
            }
          }}
        >
          {gitImportError && (
            <div
              role="alert"
              className="rounded-lg border border-rose-200 bg-rose-50 dark:border-rose-500/35 dark:bg-rose-950/30 px-3 py-2 text-xs text-rose-800 dark:text-rose-200 flex items-start gap-2"
            >
              <AlertTriangle className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
              <span className="break-words">{gitImportError}</span>
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Репозиторий</label>
            <div className="flex gap-2">
              <Select
                required
                value={gitRepoId}
                onChange={(e) => {
                  const val = e.target.value;
                  setGitRepoId(val);
                  const found = gitRepos.find((r: any) => String(r.id) === val);
                  setGitRefs(found?.cachedRefs || []);
                }}
              >
                {gitRepos.map((r: any) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </Select>
              <Button
                type="button"
                variant="outline"
                disabled={!gitRepoId}
                loading={loadingGitRefs}
                onClick={() => fetchRefsForRepo(gitRepoId)}
                title="Обновить список веток и тегов"
              >
                <RefreshCw className="h-4 w-4" />
              </Button>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Ветка / тег / коммит
              </label>
              <Input
                required
                list="script-git-refs-list"
                value={gitRef}
                onChange={(e) => setGitRef(e.target.value)}
                className="font-mono"
              />
              <datalist id="script-git-refs-list">
                {gitRefs.map((r: any) => (
                  <option key={`${r.kind}-${r.name}`} value={r.name}>
                    {r.kind}: {r.commit?.slice(0, 8)}
                  </option>
                ))}
              </datalist>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Entrypoint</label>
              <Input
                required
                value={gitEntry}
                onChange={(e) => setGitEntry(e.target.value)}
                className="font-mono"
              />
            </div>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Комментарий</label>
            <Input value={gitComment} onChange={(e) => setGitComment(e.target.value)} />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="outline" size="sm" onClick={() => setGitOpen(false)}>
              Отмена
            </Button>
            <Button type="submit" size="sm" loading={uploading}>
              Импортировать
            </Button>
          </div>
        </form>
      </Modal>

      <HostKeyConfirmModal
        prompt={hostKeyPrompt}
        onClose={() => setHostKeyPrompt(null)}
        onUpdatePrompt={setHostKeyPrompt}
        onConfirmed={(res) => {
          if (res?.refs) setGitRefs(res.refs);
          qc.invalidateQueries({ queryKey: ['script', id] });
          if (res?.refreshError) {
            toast.warning(`Ключ подтверждён, но не удалось загрузить ветки: ${res.refreshError}`);
          } else {
            toast.success('Ключ SSH-хоста подтверждён');
          }
        }}
      />
    </div>
  );
}

export function ScriptDetailPage() {
  const { id } = useParams<{ id: string }>();
  return <ScriptDetailPageInner key={id} />;
}
