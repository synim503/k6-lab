import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  Input,
  Modal,
  PageHeader,
  SegmentedControl,
  Select,
  Spinner,
  Switch,
} from '@/components/ui/primitives';
import { useConfirm } from '@/components/ui/ConfirmContext';
import { HostKeyConfirmModal } from '@/components/shared/HostKeyConfirmModal';
import { useAuth } from '@/context/AuthContext';
import { useUnsavedChangesGuard } from '@/hooks/useUnsavedChangesGuard';
import { copyToClipboard, fmtShortDate } from '@/lib/utils';
import type { HostKeyPromptState } from '@/types/domain';
import {
  AlertCircle,
  ArchiveRestore,
  Check,
  CheckCircle2,
  CloudUpload,
  Copy,
  Eye,
  EyeOff,
  GitBranch,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Search,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';

type RepoAuthFilter = 'ALL' | 'SSH' | 'HTTPS_TOKEN' | 'NONE';

const REFS_PAGE_STEP = 150;

interface GitRepoRowProps {
  r: any;
  isBackupRepo: boolean;
  bkBranch: string;
  isAdmin: boolean;
  isCopied: boolean;
  isRefreshing: boolean;
  isDeleting: boolean;
  onCopyUrl: (id: number, url: string) => void;
  onRefresh: (repo: any) => void;
  onEdit: (repo: any) => void;
  onDelete: (repo: any) => void;
}

const GitRepoTableRow = memo(function GitRepoTableRow({
  r,
  isBackupRepo,
  bkBranch,
  isAdmin,
  isCopied,
  isRefreshing,
  isDeleting,
  onCopyUrl,
  onRefresh,
  onEdit,
  onDelete,
}: GitRepoRowProps) {
  const defaultRef =
    isBackupRepo && bkBranch
      ? bkBranch
      : r.cachedRefs?.find((rf: any) => rf.name === 'main' || rf.name === 'master')?.name ||
        r.cachedRefs?.[0]?.name ||
        null;

  return (
    <tr className="cv-row hover:bg-slate-50/70 dark:hover:bg-[#161f33]/70 transition-colors">
      <td className="px-4 py-3 font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap">
        <div className="flex items-center gap-2">
          <span>{r.name}</span>
          {isBackupRepo && (
            <Badge variant="info" dot>
              бэкап
            </Badge>
          )}
        </div>
      </td>
      <td className="px-3 py-3 max-w-md">
        <div className="flex items-center gap-1.5 min-w-0">
          <code className="font-mono text-xs text-slate-700 dark:text-slate-300 truncate">{r.url}</code>
          <button
            type="button"
            onClick={() => onCopyUrl(r.id, r.url)}
            className="inline-flex items-center gap-1 text-[11px] font-sans text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 shrink-0 cursor-pointer"
            title="Копировать URL"
          >
            {isCopied ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-500" />
                <span className="text-emerald-600 dark:text-emerald-400 font-medium">Скопировано</span>
              </>
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
          </button>
        </div>
        {r.subdir && (
          <div className="mt-0.5 font-mono text-[11px] text-slate-400 dark:text-slate-500">/{r.subdir}</div>
        )}
      </td>
      <td className="px-3 py-3 whitespace-nowrap">
        <div className="flex items-center gap-1.5">
          {defaultRef && (
            <code className="rounded border border-slate-200/80 bg-slate-50 px-1.5 py-0.5 font-mono text-[11px] text-slate-700 dark:border-[#243047] dark:bg-[#0b0f18] dark:text-slate-300">
              {defaultRef}
            </code>
          )}
          <span className="text-slate-400 dark:text-slate-500 tabular-nums">
            {r.cachedRefs?.length || 0} refs
          </span>
        </div>
      </td>
      <td className="px-3 py-3 whitespace-nowrap">
        {r.authType === 'SSH' ? (
          <Badge variant="info" dot>
            SSH-ключ
          </Badge>
        ) : r.authType === 'HTTPS_TOKEN' ? (
          <Badge variant="purple" dot={!!r.hasToken}>
            {r.hasToken ? 'HTTPS · токен' : 'HTTPS'}
          </Badge>
        ) : (
          <Badge variant="neutral">Без авторизации</Badge>
        )}
      </td>
      <td className="px-3 py-3 text-slate-500 dark:text-slate-400 tabular-nums whitespace-nowrap">
        {fmtShortDate(r.updatedAt)}
      </td>
      <td className="px-4 py-3 text-right whitespace-nowrap">
        <div className="inline-flex items-center gap-1">
          <Button variant="outline" size="xs" loading={isRefreshing} onClick={() => onRefresh(r)}>
            <RefreshCw className="h-3 w-3" />
            Проверить ({r.cachedRefs?.length || 0})
          </Button>
          {isAdmin && (
            <>
              <Button variant="ghost" size="xs" title="Редактировать" onClick={() => onEdit(r)}>
                <Pencil className="h-3.5 w-3.5" />
              </Button>
              <Button
                variant="ghost"
                size="xs"
                title="Удалить"
                loading={isDeleting}
                onClick={() => onDelete(r)}
              >
                <Trash2 className="h-3.5 w-3.5 text-rose-500" />
              </Button>
            </>
          )}
        </div>
      </td>
    </tr>
  );
});

export function GitReposPage() {
  const { isAdmin, canEdit } = useAuth();
  const location = useLocation();
  const confirm = useConfirm();
  const qc = useQueryClient();

  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const [authFilter, setAuthFilter] = useState<RepoAuthFilter>('ALL');
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const [copiedRefKey, setCopiedRefKey] = useState<string | null>(null);

  const [editModal, setEditModal] = useState<any | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  const [showRepoToken, setShowRepoToken] = useState(false);

  const [refsModal, setRefsModal] = useState<{ repo: any; refs: any[] } | null>(null);
  const [refsSearch, setRefsSearch] = useState('');
  const deferredRefsSearch = useDeferredValue(refsSearch);
  const [refsLimit, setRefsLimit] = useState(REFS_PAGE_STEP);

  const [hostKeyPrompt, setHostKeyPrompt] = useState<HostKeyPromptState | null>(null);
  const [refreshingIds, setRefreshingIds] = useState<Record<number, boolean>>({});

  // Git Backup config state
  const [bkRepoId, setBkRepoId] = useState<string>('');
  const [bkBranch, setBkBranch] = useState<string>('main');
  const [bkSubdir, setBkSubdir] = useState<string>('');
  const [bkAutoSync, setBkAutoSync] = useState<boolean>(false);
  const [bkPruneDeleted, setBkPruneDeleted] = useState<boolean>(false);
  const bkHydratedRef = useRef(false);
  const [bkHydrated, setBkHydrated] = useState(false);

  // Restore modal state
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [remoteScripts, setRemoteScripts] = useState<any[]>([]);
  const [selectedSlugs, setSelectedSlugs] = useState<Set<string>>(new Set());
  const [overwriteExisting, setOverwriteExisting] = useState<boolean>(true);
  const [inspectingRemote, setInspectingRemote] = useState<boolean>(false);
  const [pushingAll, setPushingAll] = useState<boolean>(false);
  const [restoring, setRestoring] = useState<boolean>(false);

  const { data, isLoading } = useQuery({
    queryKey: ['git-repos'],
    queryFn: ({ signal }) => apiFetch('/api/v1/git-repos', { signal }),
  });

  const { data: bkData } = useQuery({
    queryKey: ['git-backup'],
    queryFn: ({ signal }) => apiFetch('/api/v1/git-backup', { signal }),
    enabled: isAdmin,
    refetchInterval: 30000,
    refetchIntervalInBackground: false,
  });

  const applyBackupConfigFromServer = useCallback((c: any) => {
    setBkRepoId(c.repoId != null ? String(c.repoId) : '');
    setBkBranch(c.branch || 'main');
    setBkSubdir(c.subdir || '');
    setBkAutoSync(Boolean(c.autoSync));
    setBkPruneDeleted(Boolean(c.pruneDeleted));
  }, []);

  const isBackupDirty = useMemo(() => {
    if (!isAdmin || !bkHydrated || !bkData?.config) return false;
    const c = bkData.config;
    const rawRepoId = c.repoId != null ? String(c.repoId) : '';
    const srvRepoId =
      rawRepoId && Array.isArray(data?.items) && !data.items.some((r: any) => String(r.id) === rawRepoId)
        ? ''
        : rawRepoId;
    const srvBranch = c.branch || 'main';
    const srvSubdir = c.subdir || '';
    const srvAutoSync = Boolean(c.autoSync);
    const srvPruneDeleted = Boolean(c.pruneDeleted);
    return (
      bkRepoId !== srvRepoId ||
      bkBranch !== srvBranch ||
      bkSubdir !== srvSubdir ||
      bkAutoSync !== srvAutoSync ||
      bkPruneDeleted !== srvPruneDeleted
    );
  }, [isAdmin, bkHydrated, bkData?.config, data?.items, bkRepoId, bkBranch, bkSubdir, bkAutoSync, bkPruneDeleted]);

  const isBackupDirtyRef = useRef(false);
  isBackupDirtyRef.current = isBackupDirty;

  useUnsavedChangesGuard(isBackupDirty);

  useEffect(() => {
    if (!bkData?.config) return;
    if (!bkHydratedRef.current) {
      bkHydratedRef.current = true;
      setBkHydrated(true);
      applyBackupConfigFromServer(bkData.config);
      return;
    }
    if (!isBackupDirtyRef.current) {
      applyBackupConfigFromServer(bkData.config);
    }
  }, [bkData, applyBackupConfigFromServer]);

  useEffect(() => {
    if (!bkRepoId || !Array.isArray(data?.items)) return;
    if (!data.items.some((r: any) => String(r.id) === bkRepoId)) {
      setBkRepoId('');
    }
  }, [data?.items, bkRepoId]);

  const openRefsDialog = useCallback((repo: any, refs: any[]) => {
    setRefsSearch('');
    setRefsLimit(REFS_PAGE_STEP);
    setRefsModal({ repo, refs });
  }, []);

  const handleCopyUrl = useCallback((id: number, url: string) => {
    void copyToClipboard(url).then((ok) => {
      if (!ok) {
        toast.error('Не удалось скопировать URL');
        return;
      }
      setCopiedId(id);
      toast.success('URL репозитория скопирован');
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800);
    });
  }, []);

  const handleRefresh = useCallback(
    async (repo: any, silentSuccessModal = false) => {
      if (!canEdit) {
        openRefsDialog(repo, repo.cachedRefs || []);
        return;
      }
      setRefreshingIds((prev) => ({ ...prev, [repo.id]: true }));
      try {
        const res = await apiFetch(`/api/v1/git-repos/${repo.id}/refresh`, { method: 'POST' });
        qc.invalidateQueries({ queryKey: ['git-repos'] });
        if (!silentSuccessModal) {
          openRefsDialog(repo, res.refs || []);
        } else {
          toast.success(`Доступ к «${repo.name}» проверен: веток и тегов ${res.refs?.length || 0}`);
        }
      } catch (err: any) {
        if (err?.data?.hostKeyRequired) {
          setHostKeyPrompt(err.data);
        } else {
          toast.error(err.message);
        }
      } finally {
        setRefreshingIds((prev) => {
          if (!prev[repo.id]) return prev;
          const next = { ...prev };
          delete next[repo.id];
          return next;
        });
      }
    },
    [canEdit, openRefsDialog, qc]
  );

  const saveMut = useMutation({
    mutationFn: (payload: any) => apiFetch('/api/v1/git-repos', { method: 'POST', body: payload }),
    onSuccess: (res) => {
      setEditModal(null);
      setModalError(null);
      setShowRepoToken(false);
      qc.invalidateQueries({ queryKey: ['git-repos'] });
      qc.invalidateQueries({ queryKey: ['git-backup'] });
      toast.success('Репозиторий сохранён — проверяем подключение…');
      if (res?.repo) {
        void handleRefresh(res.repo, true);
      }
    },
    onError: (err: any) => {
      const msg = err?.message || 'Не удалось сохранить репозиторий';
      setModalError(msg);
      toast.error(msg);
    },
  });

  const delMut = useMutation({
    mutationFn: (id: number) => apiFetch(`/api/v1/git-repos/${id}/delete`, { method: 'POST' }),
    onSuccess: (_res, deletedId) => {
      if (bkRepoId === String(deletedId)) {
        setBkRepoId('');
      }
      qc.invalidateQueries({ queryKey: ['git-repos'] });
      if (isAdmin) {
        qc.invalidateQueries({ queryKey: ['git-backup'] });
      }
      toast.success('Репозиторий удалён');
    },
    onError: (err: any) => toast.error(err.message),
  });

  const syncBackupConfigFromServer = useCallback(
    async (res?: any) => {
      isBackupDirtyRef.current = false;
      if (res?.config) {
        applyBackupConfigFromServer(res.config);
      }
      try {
        const fresh = await apiFetch('/api/v1/git-backup');
        isBackupDirtyRef.current = false;
        if (fresh?.config) {
          applyBackupConfigFromServer(fresh.config);
        }
        qc.setQueryData(['git-backup'], fresh);
      } catch {
        qc.invalidateQueries({ queryKey: ['git-backup'] });
      }
    },
    [applyBackupConfigFromServer, qc]
  );

  const saveBackupCfgMut = useMutation({
    mutationFn: () =>
      apiFetch('/api/v1/git-backup/config', {
        method: 'POST',
        body: {
          repoId: bkRepoId ? Number(bkRepoId) : null,
          branch: bkBranch.trim() || 'main',
          subdir: bkSubdir.trim(),
          autoSync: bkAutoSync,
          pruneDeleted: bkPruneDeleted,
        },
      }),
    onSuccess: async (res: any) => {
      await syncBackupConfigFromServer(res);
      toast.success('Настройки Git-бэкапа сохранены');
    },
    onError: (err: any) => toast.error(err.message),
  });

  const handlePushAllBackup = async () => {
    if (!bkRepoId) {
      toast.error('Сначала выберите Git-репозиторий для хранения бэкапов');
      return;
    }
    setPushingAll(true);
    try {
      let cfgRes: any = null;
      if (isAdmin) {
        cfgRes = await apiFetch('/api/v1/git-backup/config', {
          method: 'POST',
          body: {
            repoId: Number(bkRepoId),
            branch: bkBranch.trim() || 'main',
            subdir: bkSubdir.trim(),
            autoSync: bkAutoSync,
            pruneDeleted: bkPruneDeleted,
          },
        });
        isBackupDirtyRef.current = false;
        if (cfgRes?.config) {
          applyBackupConfigFromServer(cfgRes.config);
        }
      }
      const res = await apiFetch('/api/v1/git-backup/push-all', {
        method: 'POST',
        body: {
          repoId: Number(bkRepoId),
          branch: bkBranch.trim() || 'main',
          subdir: bkSubdir.trim(),
          pruneDeleted: bkPruneDeleted,
        },
      });
      if (isAdmin) {
        await syncBackupConfigFromServer(cfgRes);
      } else {
        qc.invalidateQueries({ queryKey: ['git-backup'] });
      }
      qc.invalidateQueries({ queryKey: ['git-repos'] });
      toast.success(res.outcome?.message || 'Бэкап скриптов в Git завершён');
    } catch (err: any) {
      if (err?.data?.hostKeyRequired) {
        setHostKeyPrompt(err.data);
      } else {
        toast.error(err.message);
      }
    } finally {
      setPushingAll(false);
    }
  };

  const handleOpenRestore = async () => {
    if (!bkRepoId) {
      toast.error('Выберите Git-репозиторий с резервной копией');
      return;
    }
    setInspectingRemote(true);
    try {
      const res = await apiFetch('/api/v1/git-backup/inspect', {
        method: 'POST',
        body: {
          repoId: Number(bkRepoId),
          branch: bkBranch.trim() || 'main',
          subdir: bkSubdir.trim(),
        },
      });
      const list = res.scripts || [];
      setRemoteScripts(list);
      setSelectedSlugs(new Set(list.map((s: any) => s.slug)));
      setRestoreOpen(true);
    } catch (err: any) {
      if (err?.data?.hostKeyRequired) {
        setHostKeyPrompt(err.data);
      } else {
        toast.error(err.message);
      }
    } finally {
      setInspectingRemote(false);
    }
  };

  const handleExecuteRestore = async () => {
    if (selectedSlugs.size === 0) {
      toast.error('Отметьте хотя бы один скрипт для восстановления');
      return;
    }
    setRestoring(true);
    try {
      const res = await apiFetch('/api/v1/git-backup/restore', {
        method: 'POST',
        body: {
          repoId: Number(bkRepoId),
          branch: bkBranch.trim() || 'main',
          subdir: bkSubdir.trim(),
          slugs: Array.from(selectedSlugs),
          overwriteExisting,
        },
      });
      const o = res.outcome || {};
      setRestoreOpen(false);
      qc.invalidateQueries({ queryKey: ['scripts'] });
      toast.success(
        `Восстановлено: создано ${o.created || 0}, обновлено ${o.updated || 0}, профилей ${o.profilesRestored || 0}, графиков ${o.chartsRestored || 0}`
      );
    } catch (err: any) {
      if (err?.data?.hostKeyRequired) {
        setHostKeyPrompt(err.data);
      } else {
        toast.error(err.message);
      }
    } finally {
      setRestoring(false);
    }
  };

  const openRepoModal = useCallback((initial: any) => {
    setModalError(null);
    setShowRepoToken(false);
    setEditModal(initial);
  }, []);

  const handleEditRepoRow = useCallback(
    (r: any) => {
      openRepoModal({
        id: r.id,
        name: r.name,
        url: r.url,
        authType: r.authType,
        token: '',
        hasToken: r.hasToken,
        sshCredentialId: r.sshCredentialId || '',
        subdir: r.subdir || '',
        clearToken: false,
      });
    },
    [openRepoModal]
  );

  const handleDeleteRepoRow = useCallback(
    async (r: any) => {
      const ok = await confirm({
        title: 'Удалить репозиторий?',
        message: `Удалить «${r.name}»? Уже загруженные версии скриптов сохранятся.`,
        confirmText: 'Удалить',
        variant: 'danger',
      });
      if (ok) delMut.mutate(r.id);
    },
    [confirm, delMut]
  );

  const handleRefreshRepoRow = useCallback(
    (r: any) => {
      void handleRefresh(r);
    },
    [handleRefresh]
  );

  const handleCopyRef = useCallback((key: string, val: string) => {
    void copyToClipboard(val).then((ok) => {
      if (!ok) {
        toast.error('Не удалось скопировать');
        return;
      }
      setCopiedRefKey(key);
      toast.success(`Скопировано: ${val}`);
      setTimeout(() => setCopiedRefKey((prev) => (prev === key ? null : prev)), 1800);
    });
  }, []);

  const items: any[] = data?.items || [];
  const sshCreds: any[] = data?.sshCredentials || [];
  const bkCfg = bkData?.config || {};

  const authCounts = useMemo(() => {
    let ssh = 0;
    let https = 0;
    let none = 0;
    for (const i of items) {
      if (i.authType === 'SSH') ssh++;
      else if (i.authType === 'HTTPS_TOKEN') https++;
      else none++;
    }
    return { total: items.length, ssh, https, none };
  }, [items]);

  const filteredItems = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    return items.filter((r) => {
      if (authFilter !== 'ALL' && r.authType !== authFilter) return false;
      if (!q) return true;
      return (
        String(r.name || '').toLowerCase().includes(q) ||
        String(r.url || '').toLowerCase().includes(q) ||
        String(r.subdir || '').toLowerCase().includes(q)
      );
    });
  }, [items, authFilter, deferredSearch]);

  const allModalRefs = refsModal?.refs || [];
  const filteredModalRefs = useMemo(() => {
    const q = deferredRefsSearch.trim().toLowerCase();
    if (!q) return allModalRefs;
    return allModalRefs.filter(
      (rf: any) =>
        String(rf.name || '').toLowerCase().includes(q) ||
        String(rf.kind || '').toLowerCase().includes(q) ||
        String(rf.commit || '').toLowerCase().includes(q)
    );
  }, [allModalRefs, deferredRefsSearch]);

  const visibleModalRefs = useMemo(
    () => (filteredModalRefs.length > refsLimit ? filteredModalRefs.slice(0, refsLimit) : filteredModalRefs),
    [filteredModalRefs, refsLimit]
  );

  useEffect(() => {
    if (isLoading || location.hash !== '#backup') return;
    const frame = requestAnimationFrame(() => {
      document.getElementById('backup')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    return () => cancelAnimationFrame(frame);
  }, [isLoading, location.hash]);

  if (isLoading && !data) return <Spinner label="Загрузка Git-репозиториев…" />;

  return (
    <div className="space-y-4">
      <PageHeader
        title="Git-репозитории"
        badge={
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="neutral">{items.length}</Badge>
            {bkCfg.lastStatus === 'OK' && (
              <Badge variant="success" dot>
                Бэкап синхронизирован
              </Badge>
            )}
            {bkCfg.lastStatus === 'UP_TO_DATE' && (
              <Badge variant="info" dot>
                Бэкап актуален
              </Badge>
            )}
            {bkCfg.lastStatus === 'ERROR' && (
              <Badge variant="danger" dot>
                Ошибка бэкапа
              </Badge>
            )}
          </div>
        }
        actions={
          isAdmin ? (
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={!bkRepoId}
                loading={inspectingRemote}
                onClick={() => void handleOpenRestore()}
              >
                <ArchiveRestore className="h-3.5 w-3.5" />
                Восстановить из Git…
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={!bkRepoId}
                loading={pushingAll}
                onClick={() => void handlePushAllBackup()}
              >
                <CloudUpload className="h-3.5 w-3.5" />
                Бэкап скриптов ({bkData?.localScriptCount ?? 0})
              </Button>
              <Button
                size="sm"
                onClick={() =>
                  openRepoModal({
                    id: null,
                    name: '',
                    url: '',
                    authType: 'NONE',
                    token: '',
                    sshCredentialId: '',
                    subdir: '',
                    clearToken: false,
                  })
                }
              >
                <Plus className="h-4 w-4" />
                Добавить репозиторий
              </Button>
            </>
          ) : undefined
        }
      />

      {items.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <SegmentedControl<RepoAuthFilter>
            size="xs"
            value={authFilter}
            onChange={setAuthFilter}
            options={[
              { value: 'ALL', label: 'Все', count: authCounts.total },
              { value: 'SSH', label: 'SSH', count: authCounts.ssh },
              { value: 'HTTPS_TOKEN', label: 'HTTPS Token', count: authCounts.https },
              { value: 'NONE', label: 'Без авторизации', count: authCounts.none },
            ]}
          />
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
              placeholder="Поиск по названию или URL…"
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

      {/* Таблица репозиториев */}
      <Card className="overflow-hidden">
        {items.length === 0 ? (
          <EmptyState
            icon={<GitBranch className="h-5 w-5" />}
            title="Git-репозитории не добавлены"
            description="Подключите репозиторий по SSH или HTTPS для импорта сценариев k6 и резервного копирования скриптов."
            action={
              isAdmin ? (
                <Button
                  size="sm"
                  onClick={() =>
                    openRepoModal({
                      id: null,
                      name: '',
                      url: '',
                      authType: 'NONE',
                      token: '',
                      sshCredentialId: '',
                      subdir: '',
                      clearToken: false,
                    })
                  }
                >
                  <Plus className="h-4 w-4" />
                  Добавить репозиторий
                </Button>
              ) : undefined
            }
          />
        ) : filteredItems.length === 0 ? (
          <EmptyState
            icon={<Search className="h-5 w-5" />}
            title="Ничего не найдено по фильтру"
            description="Измените фильтр авторизации или поисковый запрос."
            action={
              <Button
                variant="outline"
                size="xs"
                onClick={() => {
                  setSearch('');
                  setAuthFilter('ALL');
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
                  <th className="px-4 py-2.5 text-left font-semibold">Репозиторий</th>
                  <th className="px-3 py-2.5 text-left font-semibold">URL / Каталог</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Ветка / Refs</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Авторизация</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Обновлён</th>
                  <th className="px-4 py-2.5 text-right font-semibold">Действия</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                {filteredItems.map((r) => (
                  <GitRepoTableRow
                    key={r.id}
                    r={r}
                    isBackupRepo={bkCfg.repoId === r.id}
                    bkBranch={bkBranch}
                    isAdmin={isAdmin}
                    isCopied={copiedId === r.id}
                    isRefreshing={Boolean(refreshingIds[r.id])}
                    isDeleting={delMut.isPending && delMut.variables === r.id}
                    onCopyUrl={handleCopyUrl}
                    onRefresh={handleRefreshRepoRow}
                    onEdit={handleEditRepoRow}
                    onDelete={handleDeleteRepoRow}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Конфигурация резервного копирования скриптов в Git */}
      <Card id="backup" className="scroll-mt-16">
        <CardHeader className="flex-wrap">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Резервное копирование скриптов в Git
            </span>
            {bkCfg.autoSync && (
              <Badge variant="purple" dot>
                Автосинхронизация
              </Badge>
            )}
            {isBackupDirty && (
              <Badge variant="warning" dot>
                Не сохранено
              </Badge>
            )}
          </div>
          {isAdmin && (
            <div className="flex items-center gap-1.5">
              {isBackupDirty && bkData?.config && (
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={saveBackupCfgMut.isPending}
                  onClick={() => applyBackupConfigFromServer(bkData.config)}
                >
                  <Undo2 className="h-3 w-3" />
                  Отменить
                </Button>
              )}
              <Button
                variant={isBackupDirty ? 'primary' : 'outline'}
                size="xs"
                disabled={!isBackupDirty}
                loading={saveBackupCfgMut.isPending}
                onClick={() => saveBackupCfgMut.mutate()}
              >
                <Save className="h-3 w-3" />
                Сохранить параметры бэкапа
              </Button>
            </div>
          )}
        </CardHeader>
        <CardBody className="space-y-3.5">
          <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
            <div className="md:col-span-5">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Целевой репозиторий
              </label>
              <Select
                disabled={!isAdmin}
                value={bkRepoId}
                onChange={(e) => setBkRepoId(e.target.value)}
              >
                <option value="">— не выбран —</option>
                {items.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name} ({r.url})
                  </option>
                ))}
              </Select>
            </div>
            <div className="md:col-span-3">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Ветка бэкапа
              </label>
              <Input
                disabled={!isAdmin}
                value={bkBranch}
                onChange={(e) => setBkBranch(e.target.value)}
                placeholder="main"
                className="font-mono text-xs"
              />
            </div>
            <div className="md:col-span-4">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Подкаталог (опционально)
              </label>
              <Input
                disabled={!isAdmin}
                value={bkSubdir}
                onChange={(e) => setBkSubdir(e.target.value)}
                placeholder="backups/k6-lab"
                className="font-mono text-xs"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-5 pt-0.5">
            <Switch
              disabled={!isAdmin || !bkRepoId}
              checked={bkAutoSync}
              onChange={setBkAutoSync}
              label={<span className="text-xs">Фоновая автосинхронизация изменений</span>}
            />
            <Switch
              disabled={!isAdmin || !bkRepoId}
              checked={bkPruneDeleted}
              onChange={setBkPruneDeleted}
              label={<span className="text-xs">Удалять из ветки каталоги удалённых скриптов</span>}
            />
          </div>

          {(bkCfg.lastSyncAt || bkCfg.lastMessage) && (
            <div
              className={`flex flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-2 text-xs ring-1 ring-inset ${
                bkCfg.lastStatus === 'ERROR'
                  ? 'bg-rose-50/80 text-rose-800 ring-rose-200/80 dark:bg-rose-500/10 dark:text-rose-200 dark:ring-rose-400/25'
                  : 'bg-slate-50 text-slate-700 ring-slate-200/90 dark:bg-[#0b0f18] dark:text-slate-300 dark:ring-[#243047]'
              }`}
            >
              <div className="flex items-center gap-2 min-w-0">
                {bkCfg.lastStatus !== 'ERROR' && (
                  <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500 shrink-0" />
                )}
                <span className="break-words">{bkCfg.lastMessage || 'Синхронизировано'}</span>
              </div>
              <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400 shrink-0 tabular-nums">
                {bkCfg.lastCommit && <span className="mr-2">{String(bkCfg.lastCommit).slice(0, 8)}</span>}
                {bkCfg.lastSyncAt && <span>{fmtShortDate(bkCfg.lastSyncAt)}</span>}
              </div>
            </div>
          )}
        </CardBody>
      </Card>

      {/* Модалка восстановления скриптов из Git */}
      {restoreOpen && (
        <Modal
          open={true}
          onClose={() => setRestoreOpen(false)}
          title={`Восстановление скриптов из Git (${bkBranch || 'main'})`}
          maxWidth="max-w-3xl"
          footer={
            remoteScripts.length > 0 ? (
              <>
                <Button variant="outline" size="sm" onClick={() => setRestoreOpen(false)}>
                  Отмена
                </Button>
                {isAdmin && (
                  <Button
                    size="sm"
                    loading={restoring}
                    disabled={selectedSlugs.size === 0}
                    onClick={() => void handleExecuteRestore()}
                  >
                    <ArchiveRestore className="h-3.5 w-3.5" />
                    Восстановить выбранные ({selectedSlugs.size})
                  </Button>
                )}
              </>
            ) : undefined
          }
        >
          <div className="space-y-3 text-xs">
            {remoteScripts.length === 0 ? (
              <div className="py-8 text-center text-slate-500 dark:text-slate-400">
                В выбранной ветке не обнаружено снимков в формате{' '}
                <code className="font-mono">scripts/*/k6lab-script.json</code>.
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-slate-600 dark:text-slate-300 tabular-nums">
                    Найдено в ветке: <strong>{remoteScripts.length}</strong> · выбрано:{' '}
                    <strong>{selectedSlugs.size}</strong>
                  </span>
                  <div className="flex items-center gap-1.5">
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() => setSelectedSlugs(new Set(remoteScripts.map((s) => s.slug)))}
                    >
                      Выбрать все
                    </Button>
                    <Button variant="ghost" size="xs" onClick={() => setSelectedSlugs(new Set())}>
                      Снять все
                    </Button>
                  </div>
                </div>

                <div className="max-h-80 overflow-y-auto rounded-lg border border-slate-200/90 divide-y divide-slate-100 dark:border-[#243047] dark:divide-[#1e283c]">
                  {remoteScripts.map((rs) => {
                    const checked = selectedSlugs.has(rs.slug);
                    return (
                      <label
                        key={rs.slug}
                        className="cv-row flex items-center justify-between gap-3 px-3.5 py-2.5 hover:bg-slate-50/70 dark:hover:bg-[#161f33]/70 cursor-pointer"
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) => {
                              const next = new Set(selectedSlugs);
                              if (e.target.checked) next.add(rs.slug);
                              else next.delete(rs.slug);
                              setSelectedSlugs(next);
                            }}
                          />
                          <div className="min-w-0">
                            <div className="font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2 flex-wrap">
                              <span>{rs.name}</span>
                              {!rs.existsLocally ? (
                                <Badge variant="success" dot>
                                  новый
                                </Badge>
                              ) : rs.filesMissingLocally ? (
                                <Badge variant="danger" dot>
                                  нет файлов
                                </Badge>
                              ) : rs.codeDiffers ? (
                                <Badge variant="warning" dot>
                                  изменён
                                </Badge>
                              ) : (
                                <Badge variant="neutral">совпадает</Badge>
                              )}
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate tabular-nums">
                              <code className="font-mono">{rs.entrypoint || 'auto'}</code> · файлов: {rs.fileCount} ·
                              профилей: {rs.profileCount} · графиков: {rs.chartCount}
                            </div>
                          </div>
                        </div>
                        <code className="font-mono text-[11px] text-slate-400 shrink-0">scripts/{rs.slug}</code>
                      </label>
                    );
                  })}
                </div>

                <div className="rounded-lg border border-slate-200/90 bg-slate-50 p-3 dark:border-[#243047] dark:bg-[#0b0f18]">
                  <Switch
                    checked={overwriteExisting}
                    onChange={setOverwriteExisting}
                    label={
                      <span className="text-xs">
                        Обновлять существующие скрипты (новая версия при отличии кода + синхронизация профилей и графиков)
                      </span>
                    }
                  />
                </div>
              </>
            )}
          </div>
        </Modal>
      )}

      {/* Модалка создания / редактирования репозитория */}
      {editModal && (
        <Modal
          open={true}
          onClose={() => setEditModal(null)}
          title={editModal.id ? 'Редактировать Git-репозиторий' : 'Новый Git-репозиторий'}
          footer={
            <>
              <Button variant="outline" size="sm" onClick={() => setEditModal(null)}>
                Отмена
              </Button>
              <Button
                type="submit"
                form="git-repo-form"
                size="sm"
                loading={saveMut.isPending}
                disabled={
                  !editModal.name?.trim() ||
                  !editModal.url?.trim() ||
                  (editModal.authType === 'SSH' && !editModal.sshCredentialId)
                }
              >
                Сохранить
              </Button>
            </>
          }
        >
          <form
            id="git-repo-form"
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (
                saveMut.isPending ||
                !editModal.name?.trim() ||
                !editModal.url?.trim() ||
                (editModal.authType === 'SSH' && !editModal.sshCredentialId)
              ) {
                return;
              }
              saveMut.mutate({
                ...editModal,
                name: editModal.name.trim(),
                url: editModal.url.trim(),
                subdir: (editModal.subdir || '').trim(),
                token: (editModal.token || '').trim(),
                sshCredentialId: editModal.sshCredentialId ? Number(editModal.sshCredentialId) : null,
              });
            }}
          >
            <button type="submit" className="sr-only" tabIndex={-1} aria-hidden="true" />
            {modalError && (
              <div className="flex items-start gap-2 rounded-lg bg-rose-50/80 px-3 py-2 text-xs text-rose-800 ring-1 ring-inset ring-rose-200/80 dark:bg-rose-500/10 dark:text-rose-200 dark:ring-rose-400/25">
                <AlertCircle className="h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400 mt-0.5" />
                <span>{modalError}</span>
              </div>
            )}
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Название *</label>
              <Input
                autoFocus
                required
                value={editModal.name}
                onChange={(e) => {
                  setModalError(null);
                  setEditModal({ ...editModal, name: e.target.value });
                }}
                placeholder="k6-scenarios"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                URL репозитория *
              </label>
              <Input
                required
                value={editModal.url}
                onChange={(e) => {
                  setModalError(null);
                  setEditModal({ ...editModal, url: e.target.value });
                }}
                onBlur={() => setEditModal((prev: any) => (prev ? { ...prev, url: (prev.url || '').trim() } : prev))}
                placeholder="git@git.corp:team/k6-tests.git или https://..."
                className="font-mono text-xs"
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Авторизация
                </label>
                <Select
                  value={editModal.authType}
                  onChange={(e) => {
                    setModalError(null);
                    setEditModal({ ...editModal, authType: e.target.value });
                  }}
                >
                  <option value="NONE">Без авторизации</option>
                  <option value="HTTPS_TOKEN">HTTPS Token</option>
                  <option value="SSH">SSH-учётка</option>
                </Select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Подкаталог (subdir)
                </label>
                <Input
                  value={editModal.subdir}
                  onChange={(e) => {
                    setModalError(null);
                    setEditModal({ ...editModal, subdir: e.target.value });
                  }}
                  placeholder="Опционально"
                  className="font-mono text-xs"
                />
              </div>
            </div>

            {editModal.authType === 'HTTPS_TOKEN' && (
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Токен доступа {editModal.hasToken && '(пусто — оставить текущий)'}
                </label>
                <div className="relative">
                  <Input
                    type={showRepoToken ? 'text' : 'password'}
                    value={editModal.token}
                    onChange={(e) => {
                      setModalError(null);
                      setEditModal({ ...editModal, token: e.target.value });
                    }}
                    placeholder="glpat-... / ghp_..."
                    className="pr-8"
                  />
                  <button
                    type="button"
                    onClick={() => setShowRepoToken((v) => !v)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                    title={showRepoToken ? 'Скрыть токен' : 'Показать токен'}
                    aria-label={showRepoToken ? 'Скрыть токен' : 'Показать токен'}
                  >
                    {showRepoToken ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </button>
                </div>
              </div>
            )}

            {editModal.authType === 'SSH' && (
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  SSH-учётка *
                </label>
                <Select
                  required
                  value={editModal.sshCredentialId}
                  onChange={(e) => {
                    setModalError(null);
                    setEditModal({ ...editModal, sshCredentialId: e.target.value });
                  }}
                >
                  <option value="">— выберите —</option>
                  {sshCreds.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.username})
                    </option>
                  ))}
                </Select>
                {sshCreds.length === 0 && (
                  <p className="mt-1 text-[11px] text-amber-700 dark:text-amber-300">
                    Нет созданных SSH-учёток — сначала добавьте ключ в разделе «SSH-учётки».
                  </p>
                )}
              </div>
            )}
          </form>
        </Modal>
      )}

      {/* Модалка веток и тегов с поиском и ограничением рендера до 150 */}
      {refsModal && (
        <Modal
          open={true}
          onClose={() => setRefsModal(null)}
          title={`Ветки и теги · ${refsModal.repo?.name || ''}`}
        >
          <div className="space-y-2.5 text-xs">
            {allModalRefs.length > 0 && (
              <div className="flex items-center justify-between gap-2">
                <div className="relative flex-1">
                  <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <Input
                    value={refsSearch}
                    onChange={(e) => {
                      setRefsSearch(e.target.value);
                      setRefsLimit(REFS_PAGE_STEP);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape' && refsSearch) {
                        e.preventDefault();
                        e.stopPropagation();
                        setRefsSearch('');
                        setRefsLimit(REFS_PAGE_STEP);
                      }
                    }}
                    placeholder="Поиск ветки, тега или SHA…"
                    className="h-8 pl-8 pr-7 text-xs font-mono"
                  />
                  {refsSearch && (
                    <button
                      type="button"
                      onClick={() => {
                        setRefsSearch('');
                        setRefsLimit(REFS_PAGE_STEP);
                      }}
                      className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-[#1e283d] dark:hover:text-slate-200 cursor-pointer"
                      title="Очистить поиск (Esc)"
                      aria-label="Очистить поиск"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
                <span className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums shrink-0">
                  {visibleModalRefs.length} из {filteredModalRefs.length}
                </span>
              </div>
            )}

            <div className="max-h-80 overflow-y-auto divide-y divide-slate-100 dark:divide-[#1e283c]">
              {visibleModalRefs.map((rf: any) => {
                const refKey = `${rf.kind}-${rf.name}`;
                return (
                  <div key={refKey} className="cv-row py-2 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <Badge variant={rf.kind === 'branch' ? 'info' : 'neutral'}>{rf.kind}</Badge>
                      <span className="font-mono font-medium text-slate-900 dark:text-slate-100 truncate">
                        {rf.name}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleCopyRef(refKey, rf.name)}
                        className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-300 shrink-0 cursor-pointer"
                        title="Копировать имя ветки / тега"
                      >
                        {copiedRefKey === refKey ? (
                          <>
                            <Check className="h-3 w-3 text-emerald-500" />
                            <span className="text-emerald-600 dark:text-emerald-400 font-medium">Скопировано</span>
                          </>
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                      </button>
                    </div>
                    <code className="font-mono text-slate-400 dark:text-slate-500 shrink-0">
                      {rf.commit?.slice(0, 10)}
                    </code>
                  </div>
                );
              })}

              {allModalRefs.length === 0 ? (
                <div className="py-6 text-center text-slate-400 dark:text-slate-500">Ветки и теги не найдены</div>
              ) : filteredModalRefs.length === 0 ? (
                <div className="py-6 text-center text-slate-400 dark:text-slate-500">
                  По запросу «{refsSearch}» совпадений нет
                </div>
              ) : null}
            </div>

            {filteredModalRefs.length > refsLimit && (
              <div className="pt-1 flex justify-center">
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => setRefsLimit((prev) => prev + REFS_PAGE_STEP)}
                >
                  Показать ещё ({Math.min(REFS_PAGE_STEP, filteredModalRefs.length - refsLimit)} из{' '}
                  {filteredModalRefs.length - refsLimit})
                </Button>
              </div>
            )}
          </div>
        </Modal>
      )}

      <HostKeyConfirmModal
        prompt={hostKeyPrompt}
        onClose={() => setHostKeyPrompt(null)}
        onUpdatePrompt={setHostKeyPrompt}
        onConfirmed={(res) => {
          qc.invalidateQueries({ queryKey: ['git-repos'] });
          if (res.refreshError) {
            toast.warning(`Ключ подтверждён, но не удалось загрузить ветки: ${res.refreshError}`);
          } else {
            toast.success(`Ключ хоста подтверждён (веток и тегов: ${res.refs?.length || 0})`);
          }
        }}
      />
    </div>
  );
}
