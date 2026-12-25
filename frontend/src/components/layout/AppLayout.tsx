import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { useAuth } from '@/context/AuthContext';
import { useTheme } from '@/context/ThemeContext';
import { RouteErrorBoundary } from '@/components/ui/RouteErrorBoundary';
import { Badge, Button, Input, Modal, Spinner, openModalStack, useOverlayStack } from '@/components/ui/primitives';
import { apiFetch } from '@/lib/api';
import { requestGuardedNavigate } from '@/hooks/useUnsavedChangesGuard';
import { cn, formatUrlHost } from '@/lib/utils';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeftRight,
  Bot,
  Box,
  Bug,
  CalendarClock,
  ChevronDown,
  CornerDownLeft,
  Eye,
  EyeOff,
  FileCode2,
  GitBranch,
  Home,
  KeyRound,
  Lock,
  LogOut,
  Menu,
  Monitor,
  Moon,
  PlayCircle,
  Plus,
  ScrollText,
  Search,
  Server,
  Settings,
  Sliders,
  Sun,
  Terminal,
  Users,
  Wrench,
  X,
} from 'lucide-react';

type NavGroup = 'Быстрый переход' | 'Навигация' | 'Интеграции' | 'Администрирование';

interface NavEntry {
  to: string;
  label: string;
  hint?: string;
  keywords?: string;
  icon: React.ReactNode;
  adminOnly?: boolean;
  editOnly?: boolean;
  group: NavGroup;
}

const PRIMARY_NAV: NavEntry[] = [
  { to: '/', label: 'Главная', keywords: 'dashboard overview сводка дашборд', icon: <Home className="h-3.5 w-3.5" />, group: 'Навигация' },
  { to: '/scripts', label: 'Скрипты', keywords: 'scripts js сценарии код тесты', icon: <FileCode2 className="h-3.5 w-3.5" />, group: 'Навигация' },
  { to: '/runs', label: 'Запуски', keywords: 'runs executions тесты прогоны метрики', icon: <PlayCircle className="h-3.5 w-3.5" />, group: 'Навигация' },
  { to: '/schedule', label: 'Расписание', keywords: 'schedule cron автозапуск таймер', icon: <CalendarClock className="h-3.5 w-3.5" />, group: 'Навигация' },
  { to: '/generators', label: 'Генераторы', keywords: 'generators nodes hosts агенты ноды сервера', icon: <Server className="h-3.5 w-3.5" />, group: 'Навигация' },
  { to: '/deployments', label: 'Операции', keywords: 'deployments operations install деплой установка', icon: <Wrench className="h-3.5 w-3.5" />, editOnly: true, group: 'Навигация' },
  { to: '/sandbox', label: 'Отладка', keywords: 'sandbox debug проверка песочница', icon: <Bug className="h-3.5 w-3.5" />, editOnly: true, group: 'Навигация' },
];

const CMDK_EXTRA_NAV: NavEntry[] = [
  {
    to: '/runs/compare',
    label: 'Сравнение запусков',
    keywords: 'compare diff сравнить запуски деградация эталон',
    icon: <ArrowLeftRight className="h-3.5 w-3.5" />,
    group: 'Навигация',
  },
  {
    to: '/scripts/new',
    label: 'Создать скрипт',
    keywords: 'new create script новый создать скрипт сценарий',
    icon: <Plus className="h-3.5 w-3.5" />,
    editOnly: true,
    group: 'Навигация',
  },
];

const MORE_NAV: NavEntry[] = [
  { to: '/git-repos', label: 'Git-репозитории', keywords: 'git repositories синхронизация ветки', icon: <GitBranch className="h-3.5 w-3.5" />, group: 'Интеграции' },
  { to: '/mcp', label: 'MCP и API-токены', keywords: 'mcp api tokens ключи интеграции', icon: <Bot className="h-3.5 w-3.5" />, group: 'Интеграции' },
  { to: '/secrets', label: 'Секреты', keywords: 'secrets env переменные пароли', icon: <KeyRound className="h-3.5 w-3.5" />, editOnly: true, group: 'Администрирование' },
  { to: '/ssh-credentials', label: 'SSH-учётки', keywords: 'ssh credentials ключи доступ', icon: <Terminal className="h-3.5 w-3.5" />, adminOnly: true, group: 'Администрирование' },
  { to: '/distributions', label: 'Дистрибутивы', keywords: 'distributions k6 бинарники архивы версии', icon: <Box className="h-3.5 w-3.5" />, adminOnly: true, group: 'Администрирование' },
  { to: '/tuning', label: 'Тюнинг ОС', keywords: 'os tuning sysctl ядро лимиты сеть', icon: <Sliders className="h-3.5 w-3.5" />, adminOnly: true, group: 'Администрирование' },
  { to: '/users', label: 'Пользователи', keywords: 'users roles аккаунты доступ права', icon: <Users className="h-3.5 w-3.5" />, adminOnly: true, group: 'Администрирование' },
  { to: '/settings', label: 'Настройки', keywords: 'settings config параметры система', icon: <Settings className="h-3.5 w-3.5" />, adminOnly: true, group: 'Администрирование' },
  { to: '/audit', label: 'Аудит', keywords: 'audit logs журнал действия события', icon: <ScrollText className="h-3.5 w-3.5" />, adminOnly: true, group: 'Администрирование' },
];

const MORE_GROUPS: Array<'Интеграции' | 'Администрирование'> = ['Интеграции', 'Администрирование'];

const THEME_OPTIONS = [
  { key: 'light', label: 'Светлая', title: 'Светлая тема', Icon: Sun },
  { key: 'dark', label: 'Тёмная', title: 'Тёмная тема', Icon: Moon },
  { key: 'system', label: 'Системная', title: 'Как в системе', Icon: Monitor },
] as const;

function parsePositiveIntId(rawDigits: string | undefined): string | null {
  if (!rawDigits || rawDigits.length > 15) return null;
  const num = Number(rawDigits);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  return String(num);
}

function buildQuickJumpEntries(rawQuery: string, canEdit: boolean): NavEntry[] {
  const trimmed = rawQuery.trim();
  if (!trimmed) return [];

  const entries: NavEntry[] = [];

  // Прямой переход к запуску: "177", "#177", "run 177", "run #177", "запуск 177", "/runs/177"
  const runMatch = /^(?:#|(?:runs?|запуск)\s*#?\s*|\/?runs\/)?(\d+)$/i.exec(trimmed);
  if (runMatch) {
    const runId = parsePositiveIntId(runMatch[1]);
    if (runId) {
      entries.push({
        to: `/runs/${runId}`,
        label: `Перейти к запуску #${runId}`,
        hint: `/runs/${runId}`,
        icon: <PlayCircle className="h-3.5 w-3.5" />,
        group: 'Быстрый переход',
      });

      // Если введён просто номер ("177" или "#177"), вторым пунктом предлагаем скрипт с тем же ID
      if (/^#?\d+$/.test(trimmed)) {
        entries.push({
          to: `/scripts/${runId}`,
          label: `Перейти к скрипту #${runId}`,
          hint: `/scripts/${runId}`,
          icon: <FileCode2 className="h-3.5 w-3.5" />,
          group: 'Быстрый переход',
        });
      }
      return entries;
    }
  }

  // Прямой переход к скрипту: "script 12", "скрипт 12", "/scripts/12"
  const scriptMatch = /^(?:(?:scripts?|скрипт)\s*#?\s*|\/?scripts\/)(\d+)$/i.exec(trimmed);
  if (scriptMatch) {
    const scriptId = parsePositiveIntId(scriptMatch[1]);
    if (scriptId) {
      entries.push({
        to: `/scripts/${scriptId}`,
        label: `Перейти к скрипту #${scriptId}`,
        hint: `/scripts/${scriptId}`,
        icon: <FileCode2 className="h-3.5 w-3.5" />,
        group: 'Быстрый переход',
      });
      return entries;
    }
  }

  // Прямой переход к генератору: "gen 3", "generator 3", "генератор 3"
  const genMatch = /^(?:(?:gen(?:erators?)?|генератор)\s*#?\s*|\/?generators\/)(\d+)$/i.exec(trimmed);
  if (genMatch) {
    const genId = parsePositiveIntId(genMatch[1]);
    if (genId) {
      entries.push({
        to: `/generators/${genId}`,
        label: `Перейти к генератору #${genId}`,
        hint: `/generators/${genId}`,
        icon: <Server className="h-3.5 w-3.5" />,
        group: 'Быстрый переход',
      });
      return entries;
    }
  }

  // Прямой переход к операции деплоя: "deploy 8", "операция 8"
  if (canEdit) {
    const deployMatch = /^(?:(?:deploy(?:ments?)?|операци[яи])\s*#?\s*|\/?deployments\/)(\d+)$/i.exec(trimmed);
    if (deployMatch) {
      const deployId = parsePositiveIntId(deployMatch[1]);
      if (deployId) {
        entries.push({
          to: `/deployments/${deployId}`,
          label: `Перейти к операции #${deployId}`,
          hint: `/deployments/${deployId}`,
          icon: <Wrench className="h-3.5 w-3.5" />,
          group: 'Быстрый переход',
        });
      }
    }
  }

  return entries;
}

function BrandGlyph() {
  return (
    <span className="inline-flex h-6.5 w-6.5 items-center justify-center rounded-md bg-slate-900 text-white ring-1 ring-slate-950/10 dark:bg-slate-100 dark:text-slate-950 dark:ring-white/20 shrink-0">
      <svg viewBox="0 0 16 16" fill="none" className="h-3.5 w-3.5" aria-hidden="true">
        <path
          d="M3.5 2.75v10.5M3.5 8.25l5.25-4.75M6.25 6l6.25 7.25"
          stroke="currentColor"
          strokeWidth="1.85"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle cx="12.25" cy="3.75" r="1.35" fill="currentColor" />
      </svg>
    </span>
  );
}

export function AppLayout() {
  const { username, role, isAdmin, isViewer, canEdit, buildLabel, httpsActive, httpsPort, logout } = useAuth();
  const isPlainHttp = typeof window !== 'undefined' && window.location.protocol === 'http:';
  const httpsJumpUrl =
    isPlainHttp && httpsActive && httpsPort && typeof window !== 'undefined'
      ? `https://${formatUrlHost(window.location.hostname)}${httpsPort === 443 ? '' : ':' + httpsPort}${window.location.pathname}${window.location.search}${window.location.hash}`
      : null;
  const versionTag = buildLabel ? (buildLabel.startsWith('v') ? buildLabel : `v${buildLabel}`) : null;

  const { mode: themeMode, setMode: setThemeMode } = useTheme();
  const navigate = useNavigate();
  const location = useLocation();

  const [moreOpen, setMoreOpen] = useState(false);
  const [userOpen, setUserOpen] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [cmdkOpen, setCmdkOpen] = useState(false);
  const [cmdkQuery, setCmdkQuery] = useState('');
  const [cmdkIndex, setCmdkIndex] = useState(0);

  const [pwdOpen, setPwdOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showCurrentPwd, setShowCurrentPwd] = useState(false);
  const [showNewPwd, setShowNewPwd] = useState(false);
  const [pwdCapsLock, setPwdCapsLock] = useState(false);
  const [pwdError, setPwdError] = useState<string | null>(null);
  const [changingPwd, setChangingPwd] = useState(false);

  const headerRef = useRef<HTMLElement>(null);
  const moreRef = useRef<HTMLDivElement>(null);
  const userRef = useRef<HTMLDivElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const userBtnRef = useRef<HTMLButtonElement>(null);
  const mobileBtnRef = useRef<HTMLButtonElement>(null);
  const cmdkInputRef = useRef<HTMLInputElement>(null);
  const cmdkListRef = useRef<HTMLDivElement>(null);
  const currentPwdRef = useRef<HTMLInputElement>(null);
  const newPwdRef = useRef<HTMLInputElement>(null);
  const confirmPwdRef = useRef<HTMLInputElement>(null);

  const cmdkNavSourceRef = useRef<'keyboard' | 'pointer'>('keyboard');

  const closeCmdk = useCallback(() => setCmdkOpen(false), []);
  const isTopCmdkOverlay = useOverlayStack(cmdkOpen, closeCmdk);
  const isTopCmdkOverlayRef = useRef(isTopCmdkOverlay);
  isTopCmdkOverlayRef.current = isTopCmdkOverlay;

  const popoversStateRef = useRef({ moreOpen, userOpen, mobileOpen });
  popoversStateRef.current = { moreOpen, userOpen, mobileOpen };

  const isNavAllowed = useCallback(
    (n: NavEntry) => {
      if (n.adminOnly && !isAdmin) return false;
      if (n.editOnly && !canEdit) return false;
      return true;
    },
    [isAdmin, canEdit]
  );

  const visiblePrimary = useMemo(() => PRIMARY_NAV.filter(isNavAllowed), [isNavAllowed]);
  const visibleCmdkExtra = useMemo(() => CMDK_EXTRA_NAV.filter(isNavAllowed), [isNavAllowed]);
  const visibleMore = useMemo(() => MORE_NAV.filter(isNavAllowed), [isNavAllowed]);
  const allCmdkNavEntries = useMemo(
    () => [...visiblePrimary, ...visibleCmdkExtra, ...visibleMore],
    [visiblePrimary, visibleCmdkExtra, visibleMore]
  );

  const isMoreRouteActive = useMemo(
    () =>
      visibleMore.some(
        (item) => location.pathname === item.to || location.pathname.startsWith(`${item.to}/`)
      ),
    [visibleMore, location.pathname]
  );

  useEffect(() => {
    setMoreOpen(false);
    setUserOpen(false);
    setMobileOpen(false);
    setCmdkOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    const onDocPointerDown = (e: PointerEvent) => {
      const {
        moreOpen: isMore,
        userOpen: isUser,
        mobileOpen: isMobile,
      } = popoversStateRef.current;
      if (!isMore && !isUser && !isMobile) return;
      const target = e.target as Node | null;
      if (!target) return;
      if (isMore && moreRef.current && !moreRef.current.contains(target)) {
        setMoreOpen(false);
      }
      if (isUser && userRef.current && !userRef.current.contains(target)) {
        setUserOpen(false);
      }
      if (isMobile && headerRef.current && !headerRef.current.contains(target)) {
        setMobileOpen(false);
      }
    };

    const onKey = (e: KeyboardEvent) => {
      const isCmdkShortcut =
        (e.ctrlKey || e.metaKey) &&
        !e.shiftKey &&
        !e.altKey &&
        (e.key.toLowerCase() === 'k' || e.code === 'KeyK');

      if (isCmdkShortcut) {
        if (openModalStack.length > 0 && !isTopCmdkOverlayRef.current()) return;
        e.preventDefault();
        setMoreOpen(false);
        setUserOpen(false);
        setMobileOpen(false);
        setCmdkOpen((prev) => {
          if (!prev) {
            setCmdkQuery('');
            setCmdkIndex(0);
          }
          return !prev;
        });
        return;
      }

      if (e.key === 'Escape') {
        if (e.defaultPrevented || openModalStack.length > 0) return;
        const {
          moreOpen: isMore,
          userOpen: isUser,
          mobileOpen: isMobile,
        } = popoversStateRef.current;

        if (!isMore && !isUser && !isMobile) return;

        e.preventDefault();
        e.stopImmediatePropagation();

        if (isMore) {
          setMoreOpen(false);
          moreBtnRef.current?.focus({ preventScroll: true });
        }
        if (isUser) {
          setUserOpen(false);
          userBtnRef.current?.focus({ preventScroll: true });
        }
        if (isMobile) {
          setMobileOpen(false);
          mobileBtnRef.current?.focus({ preventScroll: true });
        }
      }
    };

    document.addEventListener('pointerdown', onDocPointerDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDocPointerDown);
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  useEffect(() => {
    if (!pwdOpen) return;
    const frame = requestAnimationFrame(() => {
      currentPwdRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [pwdOpen]);

  const normalizedQuery = cmdkQuery.trim().toLowerCase();
  const quickJumpEntries = useMemo(
    () => buildQuickJumpEntries(cmdkQuery, canEdit),
    [cmdkQuery, canEdit]
  );

  const filteredCmd = useMemo(() => {
    const matchingStatic = allCmdkNavEntries.filter((entry) => {
      if (!normalizedQuery) return true;
      return (
        entry.label.toLowerCase().includes(normalizedQuery) ||
        entry.group.toLowerCase().includes(normalizedQuery) ||
        entry.to.toLowerCase().includes(normalizedQuery) ||
        (entry.keywords ? entry.keywords.toLowerCase().includes(normalizedQuery) : false)
      );
    });
    return [...quickJumpEntries, ...matchingStatic];
  }, [allCmdkNavEntries, normalizedQuery, quickJumpEntries]);

  const safeCmdkIndex = filteredCmd.length === 0 ? 0 : Math.min(cmdkIndex, filteredCmd.length - 1);

  useEffect(() => {
    if (!cmdkOpen || !cmdkListRef.current || cmdkNavSourceRef.current !== 'keyboard') return;
    const activeEl = cmdkListRef.current.querySelector<HTMLElement>(`[data-cmdk-idx="${safeCmdkIndex}"]`);
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [safeCmdkIndex, cmdkOpen]);

  const cycleThemeMode = () => {
    const next = themeMode === 'light' ? 'dark' : themeMode === 'dark' ? 'system' : 'light';
    setThemeMode(next);
  };

  const currentThemeOption = THEME_OPTIONS.find((t) => t.key === themeMode) ?? THEME_OPTIONS[2];
  const CurrentThemeIcon = currentThemeOption.Icon;

  const openCommandPalette = () => {
    setMoreOpen(false);
    setUserOpen(false);
    setMobileOpen(false);
    setCmdkQuery('');
    setCmdkIndex(0);
    setCmdkOpen(true);
  };

  const resetPasswordState = useCallback(() => {
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setShowCurrentPwd(false);
    setShowNewPwd(false);
    setPwdCapsLock(false);
    setPwdError(null);
  }, []);

  const openPasswordModal = () => {
    setUserOpen(false);
    setMoreOpen(false);
    setMobileOpen(false);
    resetPasswordState();
    setPwdOpen(true);
  };

  const closePasswordModal = useCallback(() => {
    if (changingPwd) return;
    setPwdOpen(false);
    resetPasswordState();
  }, [changingPwd, resetPasswordState]);

  const syncPwdCapsLock = (e: React.KeyboardEvent<HTMLInputElement> | React.MouseEvent<HTMLInputElement>) => {
    if (typeof e.getModifierState === 'function') {
      setPwdCapsLock(e.getModifierState('CapsLock'));
    }
  };

  const handlePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (changingPwd) return;
    setPwdError(null);

    if (!currentPassword) {
      const msg = 'Введите текущий пароль';
      setPwdError(msg);
      currentPwdRef.current?.focus();
      return;
    }
    if (newPassword.length < 4) {
      const msg = 'Новый пароль должен содержать минимум 4 символа';
      setPwdError(msg);
      newPwdRef.current?.focus();
      return;
    }
    if (!confirmPassword) {
      const msg = 'Повторите новый пароль для подтверждения';
      setPwdError(msg);
      confirmPwdRef.current?.focus();
      return;
    }
    if (newPassword !== confirmPassword) {
      const msg = 'Новый пароль и подтверждение не совпадают';
      setPwdError(msg);
      confirmPwdRef.current?.focus();
      return;
    }

    setChangingPwd(true);
    try {
      await apiFetch('/api/v1/auth/password', {
        method: 'POST',
        body: { currentPassword, newPassword },
      });
      toast.success('Пароль успешно изменён');
      setPwdOpen(false);
      resetPasswordState();
    } catch (err: unknown) {
      const message = err instanceof Error && err.message ? err.message : 'Не удалось сменить пароль';
      setPwdError(message);
      toast.error(message);
    } finally {
      setChangingPwd(false);
    }
  };

  const handleCmdkDialogKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      cmdkNavSourceRef.current = 'keyboard';
      if (filteredCmd.length > 0) {
        setCmdkIndex((prev) => (prev + 1) % filteredCmd.length);
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      cmdkNavSourceRef.current = 'keyboard';
      if (filteredCmd.length > 0) {
        setCmdkIndex((prev) => (prev - 1 + filteredCmd.length) % filteredCmd.length);
      }
    } else if (e.key === 'Enter' && e.target === cmdkInputRef.current && filteredCmd[safeCmdkIndex]) {
      e.preventDefault();
      const targetTo = filteredCmd[safeCmdkIndex].to;
      setCmdkOpen(false);
      void requestGuardedNavigate(targetTo, navigate);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setCmdkOpen(false);
    }
  };

  const roleBadgeVariant = isAdmin ? 'info' : isViewer ? 'warning' : 'success';

  const visibleMoreGroups = useMemo(
    () =>
      MORE_GROUPS.map((group) => ({
        group,
        items: visibleMore.filter((item) => item.group === group),
      })).filter((g) => g.items.length > 0),
    [visibleMore]
  );

  return (
    <div className="min-h-screen flex flex-col bg-[#f8fafc] dark:bg-[#090d16] text-slate-900 dark:text-slate-100">
      <header
        ref={headerRef}
        className="sticky top-0 z-40 bg-white dark:bg-[#0d121d] border-b border-slate-200/90 dark:border-[#1e283c]"
      >
        <div className="mx-auto flex h-13 max-w-[1600px] items-center justify-between px-3 sm:px-4 gap-2 xl:gap-3">
          <div className="flex h-full items-center gap-2 xl:gap-3 min-w-0">
            <Link
              to="/"
              className="flex items-center gap-2 text-[14px] font-semibold text-slate-900 dark:text-slate-50 tracking-tight shrink-0 whitespace-nowrap hover:opacity-90 transition-opacity"
            >
              <BrandGlyph />
              <span>k6-lab</span>
            </Link>

            <span className="hidden lg:block h-4 w-px bg-slate-200 dark:bg-[#222d43] shrink-0" aria-hidden="true" />

            <nav aria-label="Основная навигация" className="hidden lg:flex h-full items-center gap-0 xl:gap-0.5 min-w-0">
              {visiblePrimary.map((item) => (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.to === '/'}
                  className={({ isActive }) =>
                    cn(
                      'group relative inline-flex h-full items-center px-0.5 xl:px-1 text-[12.5px] xl:text-[13px] font-medium whitespace-nowrap shrink-0 transition-colors',
                      isActive
                        ? 'text-slate-950 dark:text-white'
                        : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                    )
                  }
                >
                  {({ isActive }) => (
                    <>
                      <span
                        className={cn(
                          'rounded-md px-1.5 xl:px-2 py-1 transition-colors',
                          isActive
                            ? 'bg-slate-100/90 dark:bg-[#172033]'
                            : 'group-hover:bg-slate-100/70 dark:group-hover:bg-[#151d2e]'
                        )}
                      >
                        {item.label}
                      </span>
                      {isActive && (
                        <span className="absolute inset-x-1.5 xl:inset-x-2 bottom-0 h-[2px] rounded-t-full bg-indigo-600 dark:bg-indigo-400" />
                      )}
                    </>
                  )}
                </NavLink>
              ))}

              {visibleMore.length > 0 && (
                <div className="relative flex h-full items-center shrink-0" ref={moreRef}>
                  <button
                    ref={moreBtnRef}
                    type="button"
                    aria-expanded={moreOpen}
                    aria-haspopup="menu"
                    aria-controls="k6-more-nav-menu"
                    onClick={() => {
                      setUserOpen(false);
                      setMobileOpen(false);
                      setMoreOpen((v) => !v);
                    }}
                    className={cn(
                      'group relative inline-flex h-full items-center px-0.5 xl:px-1 text-[12.5px] xl:text-[13px] font-medium whitespace-nowrap transition-colors cursor-pointer',
                      moreOpen || isMoreRouteActive
                        ? 'text-slate-950 dark:text-white'
                        : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                    )}
                  >
                    <span
                      className={cn(
                        'inline-flex items-center gap-1 rounded-md px-1.5 xl:px-2 py-1 transition-colors',
                        moreOpen || isMoreRouteActive
                          ? 'bg-slate-100/90 dark:bg-[#172033]'
                          : 'group-hover:bg-slate-100/70 dark:group-hover:bg-[#151d2e]'
                      )}
                    >
                      <span>Ещё</span>
                      <ChevronDown
                        className={cn(
                          'h-3.5 w-3.5 text-slate-400 transition-transform duration-150',
                          moreOpen && 'rotate-180'
                        )}
                      />
                    </span>
                    {isMoreRouteActive && (
                      <span className="absolute inset-x-1.5 xl:inset-x-2 bottom-0 h-[2px] rounded-t-full bg-indigo-600 dark:bg-indigo-400" />
                    )}
                  </button>

                  {moreOpen && (
                    <div
                      id="k6-more-nav-menu"
                      role="menu"
                      aria-label="Дополнительные разделы"
                      className="absolute left-0 top-full mt-1.5 w-56 rounded-xl border border-slate-200/95 dark:border-[#26324b] bg-white dark:bg-[#131a28] p-1.5 text-slate-800 dark:text-slate-100 shadow-xl z-50"
                    >
                      {visibleMoreGroups.map((section, sectionIdx) => (
                        <div
                          key={section.group}
                          className={cn(
                            sectionIdx > 0 && 'mt-1 pt-1 border-t border-slate-100 dark:border-[#202b40]'
                          )}
                        >
                          <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                            {section.group}
                          </div>
                          {section.items.map((it) => (
                            <NavLink
                              key={it.to}
                              to={it.to}
                              role="menuitem"
                              onClick={() => setMoreOpen(false)}
                              className={({ isActive }) =>
                                cn(
                                  'flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-[13px] transition-colors',
                                  isActive
                                    ? 'bg-indigo-50/90 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300 font-medium'
                                    : 'text-slate-700 hover:bg-slate-100/80 dark:text-slate-200 dark:hover:bg-[#1a2336]'
                                )
                              }
                            >
                              <span className="text-slate-400 dark:text-slate-500 shrink-0">{it.icon}</span>
                              <span className="truncate">{it.label}</span>
                            </NavLink>
                          ))}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </nav>
          </div>

          <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
            <button
              type="button"
              onClick={openCommandPalette}
              aria-label="Быстрый поиск и переход по разделам и запускам (Ctrl+K)"
              className="inline-flex h-8 items-center gap-1.5 xl:gap-2 rounded-lg border border-slate-200/90 bg-slate-50/80 px-2 xl:px-2.5 text-xs text-slate-500 hover:border-slate-300 hover:bg-slate-100/80 hover:text-slate-800 dark:border-[#243049] dark:bg-[#131b2b] dark:text-slate-400 dark:hover:border-[#334466] dark:hover:text-slate-200 transition-colors cursor-pointer whitespace-nowrap"
              title="Быстрый поиск и переход по разделам или #ID запуска (Ctrl+K)"
            >
              <Search className="h-3.5 w-3.5 shrink-0" />
              <span className="hidden sm:inline lg:hidden min-[1380px]:inline">Поиск…</span>
              <kbd className="hidden sm:inline-flex items-center rounded border border-slate-200/90 bg-white px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none text-slate-500 dark:border-[#2c3a57] dark:bg-[#0d121d] dark:text-slate-400">
                Ctrl+K
              </kbd>
            </button>

            {httpsJumpUrl && (
              <a
                href={httpsJumpUrl}
                className="hidden sm:inline-flex h-8 items-center gap-1.5 rounded-lg border border-emerald-200/90 bg-emerald-50/80 px-2 xl:px-2.5 text-xs font-medium text-emerald-700 hover:bg-emerald-100/80 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300 dark:hover:bg-emerald-500/20 transition-colors tabular-nums whitespace-nowrap"
                title={`Переключиться на защищённый встроенный HTTPS-адрес сервера (порт ${httpsPort})`}
              >
                <Lock className="h-3 w-3 shrink-0" />
                <span>
                  HTTPS<span className="lg:hidden xl:inline"> :{httpsPort}</span>
                </span>
              </a>
            )}

            <button
              type="button"
              onClick={cycleThemeMode}
              title={`Тема оформления: ${currentThemeOption.label} (нажмите для переключения)`}
              aria-label={`Тема оформления: ${currentThemeOption.label}`}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-[#182235] dark:hover:text-slate-100 transition-colors cursor-pointer shrink-0"
            >
              <CurrentThemeIcon className="h-4 w-4" />
            </button>

            <div className="relative" ref={userRef}>
              <button
                ref={userBtnRef}
                type="button"
                aria-expanded={userOpen}
                aria-haspopup="menu"
                aria-controls="k6-user-menu"
                onClick={() => {
                  setMoreOpen(false);
                  setMobileOpen(false);
                  setUserOpen((v) => !v);
                }}
                className={cn(
                  'inline-flex h-8 items-center gap-1.5 rounded-lg border px-2 xl:px-2.5 text-xs transition-colors cursor-pointer whitespace-nowrap',
                  userOpen
                    ? 'border-slate-300 bg-slate-100 text-slate-900 dark:border-[#344669] dark:bg-[#1a2336] dark:text-white'
                    : 'border-slate-200/90 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-50 dark:border-[#243049] dark:bg-[#131b2b] dark:text-slate-200 dark:hover:border-[#334466] dark:hover:bg-[#182235]'
                )}
              >
                <span className="max-w-[80px] sm:max-w-[110px] lg:max-w-[84px] xl:max-w-[115px] truncate font-medium">
                  {username || 'user'}
                </span>
                {role && (
                  <Badge
                    variant={roleBadgeVariant}
                    className="hidden sm:inline-flex lg:hidden min-[1360px]:inline-flex px-1.5 py-0 text-[10px] leading-4 uppercase"
                  >
                    {role}
                  </Badge>
                )}
                <ChevronDown
                  className={cn(
                    'h-3.5 w-3.5 text-slate-400 transition-transform duration-150 shrink-0',
                    userOpen && 'rotate-180'
                  )}
                />
              </button>

              {userOpen && (
                <div
                  id="k6-user-menu"
                  role="menu"
                  aria-label="Меню пользователя"
                  className="absolute right-0 top-full mt-1.5 w-64 rounded-xl border border-slate-200/95 dark:border-[#26324b] bg-white dark:bg-[#131a28] p-1.5 text-slate-800 dark:text-slate-100 shadow-xl z-50"
                >
                  <div className="px-2.5 py-2 border-b border-slate-100 dark:border-[#202b40]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                        {username}
                      </span>
                      {role && (
                        <Badge variant={roleBadgeVariant} className="px-1.5 py-0 text-[10px] uppercase shrink-0">
                          {role}
                        </Badge>
                      )}
                    </div>
                    <div className="mt-0.5 font-mono text-[11px] text-slate-400 dark:text-slate-500">
                      k6-lab{versionTag ? ` · ${versionTag}` : ''}
                    </div>
                  </div>

                  <div className="px-2.5 py-2 border-b border-slate-100 dark:border-[#202b40]">
                    <div className="mb-1.5 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                      Тема оформления
                    </div>
                    <div
                      role="group"
                      aria-label="Тема оформления"
                      className="grid grid-cols-3 gap-0.5 rounded-lg border border-slate-200/80 bg-slate-100/80 p-0.5 dark:border-[#222d43] dark:bg-[#0c111b]"
                    >
                      {THEME_OPTIONS.map(({ key, label, title, Icon }) => {
                        const active = themeMode === key;
                        return (
                          <button
                            key={key}
                            type="button"
                            title={title}
                            aria-pressed={active}
                            onClick={() => setThemeMode(key)}
                            className={cn(
                              'inline-flex items-center justify-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium transition-colors cursor-pointer',
                              active
                                ? 'bg-white text-slate-900 shadow-2xs dark:bg-[#1e283d] dark:text-white'
                                : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
                            )}
                          >
                            <Icon className="h-3 w-3 shrink-0" />
                            <span className="truncate">{label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="pt-1 space-y-0.5">
                    <button
                      type="button"
                      role="menuitem"
                      onClick={openPasswordModal}
                      className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-slate-700 hover:bg-slate-100/80 dark:text-slate-200 dark:hover:bg-[#1a2336] transition-colors cursor-pointer"
                    >
                      <KeyRound className="h-3.5 w-3.5 text-slate-400 dark:text-slate-500 shrink-0" />
                      <span>Сменить пароль</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setUserOpen(false);
                        void logout();
                      }}
                      className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-500/12 transition-colors cursor-pointer"
                    >
                      <LogOut className="h-3.5 w-3.5 shrink-0" />
                      <span>Выйти</span>
                    </button>
                  </div>
                </div>
              )}
            </div>

            <button
              ref={mobileBtnRef}
              type="button"
              onClick={() => {
                setMoreOpen(false);
                setUserOpen(false);
                setMobileOpen((v) => !v);
              }}
              className="lg:hidden inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-[#182235] cursor-pointer shrink-0"
              aria-label="Меню навигации"
              aria-expanded={mobileOpen}
              aria-controls="k6-mobile-nav"
            >
              {mobileOpen ? <X className="h-4.5 w-4.5" /> : <Menu className="h-4.5 w-4.5" />}
            </button>
          </div>
        </div>

        {mobileOpen && (
          <nav
            id="k6-mobile-nav"
            aria-label="Мобильная навигация"
            className="lg:hidden max-h-[calc(100vh-3.5rem)] overflow-y-auto border-t border-slate-200/90 dark:border-[#1e283c] bg-white dark:bg-[#0d121d] px-4 py-3 space-y-3 shadow-lg"
          >
            <div className="grid grid-cols-1 min-[420px]:grid-cols-2 gap-1">
              {visiblePrimary.map((item) => (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.to === '/'}
                  onClick={() => setMobileOpen(false)}
                  className={({ isActive }) =>
                    cn(
                      'flex items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] transition-colors',
                      isActive
                        ? 'bg-slate-100 text-slate-950 font-medium dark:bg-[#182236] dark:text-white'
                        : 'text-slate-600 hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-[#141c2c]'
                    )
                  }
                >
                  <span className="text-slate-400 dark:text-slate-500 shrink-0">{item.icon}</span>
                  <span className="truncate">{item.label}</span>
                </NavLink>
              ))}
            </div>

            {visibleMoreGroups.map((section) => (
              <div key={section.group} className="pt-2 border-t border-slate-100 dark:border-[#1e283c]">
                <div className="px-1 pb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                  {section.group}
                </div>
                <div className="grid grid-cols-1 min-[420px]:grid-cols-2 gap-1">
                  {section.items.map((item) => (
                    <NavLink
                      key={item.to}
                      to={item.to}
                      onClick={() => setMobileOpen(false)}
                      className={({ isActive }) =>
                        cn(
                          'flex items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] transition-colors',
                          isActive
                            ? 'bg-slate-100 text-slate-950 font-medium dark:bg-[#182236] dark:text-white'
                            : 'text-slate-600 hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-[#141c2c]'
                        )
                      }
                    >
                      <span className="text-slate-400 dark:text-slate-500 shrink-0">{item.icon}</span>
                      <span className="truncate">{item.label}</span>
                    </NavLink>
                  ))}
                </div>
              </div>
            ))}

            {httpsJumpUrl && (
              <div className="pt-2 border-t border-slate-100 dark:border-[#1e283c]">
                <a
                  href={httpsJumpUrl}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400"
                >
                  <Lock className="h-3.5 w-3.5" />
                  <span>Перейти на HTTPS (:{httpsPort})</span>
                </a>
              </div>
            )}
          </nav>
        )}
      </header>

      <main className="mx-auto w-full max-w-[1600px] flex-1 px-4 py-5">
        <RouteErrorBoundary resetKey={`${location.pathname}${location.search}`}>
          <React.Suspense fallback={<Spinner label="Загрузка страницы…" />}>
            <Outlet />
          </React.Suspense>
        </RouteErrorBoundary>
      </main>

      <footer className="border-t border-slate-200/75 dark:border-[#192234] py-2.5 px-4">
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400 dark:text-slate-500">
          <span className="font-mono">k6-lab{versionTag ? ` · ${versionTag}` : ''}</span>
          <div className="flex items-center gap-3">
            {httpsJumpUrl ? (
              <a
                href={httpsJumpUrl}
                className="inline-flex items-center gap-1 text-emerald-700 hover:text-emerald-800 dark:text-emerald-400 dark:hover:text-emerald-300 transition-colors"
              >
                <Lock className="h-3 w-3" />
                <span>HTTPS :{httpsPort}</span>
              </a>
            ) : (
              httpsActive && (
                <span className="inline-flex items-center gap-1">
                  <Lock className="h-3 w-3 opacity-70" />
                  <span>TLS</span>
                </span>
              )
            )}
            <Link to="/mcp" className="hover:text-slate-600 dark:hover:text-slate-300 transition-colors">
              MCP API
            </Link>
          </div>
        </div>
      </footer>

      {pwdOpen && (
      <Modal
        open={pwdOpen}
        onClose={closePasswordModal}
        title="Сменить пароль"
        maxWidth="max-w-md"
        footer={
          <>
            <Button variant="outline" size="sm" onClick={closePasswordModal} disabled={changingPwd}>
              Отмена
            </Button>
            <Button type="submit" form="change-password-form" size="sm" loading={changingPwd} disabled={changingPwd}>
              Сохранить пароль
            </Button>
          </>
        }
      >
        <form id="change-password-form" onSubmit={handlePasswordSubmit} noValidate className="space-y-3.5">
          {pwdError && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-rose-200/90 bg-rose-50/90 px-3 py-2 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300"
            >
              <AlertCircle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
              <span className="leading-relaxed">{pwdError}</span>
            </div>
          )}

          <div>
            <label
              htmlFor="change-pwd-current"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
            >
              Текущий пароль *
            </label>
            <div className="relative">
              <Input
                ref={currentPwdRef}
                id="change-pwd-current"
                name="currentPassword"
                type={showCurrentPwd ? 'text' : 'password'}
                autoComplete="current-password"
                autoFocus
                required
                disabled={changingPwd}
                value={currentPassword}
                onChange={(e) => {
                  setCurrentPassword(e.target.value);
                  if (pwdError) setPwdError(null);
                }}
                onKeyDown={syncPwdCapsLock}
                onKeyUp={syncPwdCapsLock}
                onClick={syncPwdCapsLock}
                onBlur={() => setPwdCapsLock(false)}
                className="pr-9"
              />
              <button
                type="button"
                disabled={changingPwd}
                onClick={() => {
                  setShowCurrentPwd((prev) => !prev);
                  currentPwdRef.current?.focus({ preventScroll: true });
                }}
                title={showCurrentPwd ? 'Скрыть текущий пароль' : 'Показать текущий пароль'}
                aria-label={showCurrentPwd ? 'Скрыть текущий пароль' : 'Показать текущий пароль'}
                aria-pressed={showCurrentPwd}
                className="absolute inset-y-0 right-0 flex w-9 items-center justify-center rounded-r-lg text-slate-400 hover:text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/40 dark:text-slate-500 dark:hover:text-slate-200 transition-colors cursor-pointer"
              >
                {showCurrentPwd ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </div>

          <div>
            <label
              htmlFor="change-pwd-new"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
            >
              Новый пароль *
            </label>
            <div className="relative">
              <Input
                ref={newPwdRef}
                id="change-pwd-new"
                name="newPassword"
                type={showNewPwd ? 'text' : 'password'}
                autoComplete="new-password"
                required
                minLength={4}
                disabled={changingPwd}
                value={newPassword}
                onChange={(e) => {
                  setNewPassword(e.target.value);
                  if (pwdError) setPwdError(null);
                }}
                onKeyDown={syncPwdCapsLock}
                onKeyUp={syncPwdCapsLock}
                onClick={syncPwdCapsLock}
                onBlur={() => setPwdCapsLock(false)}
                placeholder="Минимум 4 символа"
                className="pr-9"
              />
              <button
                type="button"
                disabled={changingPwd}
                onClick={() => {
                  setShowNewPwd((prev) => !prev);
                  newPwdRef.current?.focus({ preventScroll: true });
                }}
                title={showNewPwd ? 'Скрыть новый пароль' : 'Показать новый пароль'}
                aria-label={showNewPwd ? 'Скрыть новый пароль' : 'Показать новый пароль'}
                aria-pressed={showNewPwd}
                className="absolute inset-y-0 right-0 flex w-9 items-center justify-center rounded-r-lg text-slate-400 hover:text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/40 dark:text-slate-500 dark:hover:text-slate-200 transition-colors cursor-pointer"
              >
                {showNewPwd ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
            {newPassword.length > 0 && newPassword.length < 4 && (
              <p className="text-[11px] text-amber-700 dark:text-amber-300 mt-1">
                Минимум 4 символа (введено: {newPassword.length})
              </p>
            )}
            {newPassword.length >= 4 && currentPassword && newPassword === currentPassword && (
              <p className="text-[11px] text-amber-700 dark:text-amber-300 mt-1">
                Новый пароль совпадает с текущим
              </p>
            )}
          </div>

          <div>
            <label
              htmlFor="change-pwd-confirm"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
            >
              Повторите новый пароль *
            </label>
            <Input
              ref={confirmPwdRef}
              id="change-pwd-confirm"
              name="confirmPassword"
              type={showNewPwd ? 'text' : 'password'}
              autoComplete="new-password"
              required
              minLength={4}
              disabled={changingPwd}
              value={confirmPassword}
              onChange={(e) => {
                setConfirmPassword(e.target.value);
                if (pwdError) setPwdError(null);
              }}
              onKeyDown={syncPwdCapsLock}
              onKeyUp={syncPwdCapsLock}
              onClick={syncPwdCapsLock}
              onBlur={() => setPwdCapsLock(false)}
              placeholder="Повторите новый пароль"
            />
            {confirmPassword && newPassword !== confirmPassword && (
              <p className="text-[11px] text-rose-600 dark:text-rose-400 mt-1">
                Новый пароль и подтверждение не совпадают
              </p>
            )}
          </div>

          {pwdCapsLock && (
            <div
              role="status"
              aria-live="polite"
              className="flex items-center gap-1.5 text-[11px] font-medium text-amber-700 dark:text-amber-300"
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500 dark:text-amber-400" />
              <span>Включён Caps Lock — проверьте регистр символов</span>
            </div>
          )}
        </form>
      </Modal>
      )}

      {cmdkOpen && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center pt-[12vh] px-4 bg-slate-950/50 dark:bg-black/70"
          onMouseDown={() => setCmdkOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Быстрый переход"
            className="w-full max-w-lg rounded-xl border border-slate-200/95 dark:border-[#2a3650] bg-white dark:bg-[#131a28] shadow-2xl overflow-hidden"
            onMouseDown={(e) => e.stopPropagation()}
            onKeyDown={handleCmdkDialogKeyDown}
          >
            <div className="flex items-center gap-2 border-b border-slate-100 dark:border-[#222d43] px-3.5 py-2.5">
              <Search className="h-4 w-4 text-slate-400 dark:text-slate-500 shrink-0" />
              <input
                ref={cmdkInputRef}
                autoFocus
                type="text"
                value={cmdkQuery}
                onChange={(e) => {
                  cmdkNavSourceRef.current = 'keyboard';
                  setCmdkQuery(e.target.value);
                  setCmdkIndex(0);
                }}
                placeholder="Раздел или #ID запуска (например: #177, запуск 177, скрипты)…"
                aria-label="Поиск раздела или переход по номеру запуска"
                className="w-full bg-transparent text-[13px] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none"
              />
              {cmdkQuery && (
                <button
                  type="button"
                  onClick={() => {
                    setCmdkQuery('');
                    setCmdkIndex(0);
                    cmdkInputRef.current?.focus({ preventScroll: true });
                  }}
                  title="Очистить запрос"
                  aria-label="Очистить запрос"
                  className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-[#1e283d] dark:hover:text-slate-200 cursor-pointer shrink-0"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
              <button
                type="button"
                onClick={() => setCmdkOpen(false)}
                className="rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-400 hover:text-slate-600 dark:border-[#2a3650] dark:bg-[#0d121d] dark:text-slate-500 dark:hover:text-slate-300 cursor-pointer shrink-0"
              >
                Esc
              </button>
            </div>

            <div ref={cmdkListRef} className="max-h-80 overflow-y-auto p-1.5">
              {filteredCmd.map((item, idx) => {
                const showGroupHeader = idx === 0 || item.group !== filteredCmd[idx - 1].group;
                const active = idx === safeCmdkIndex;
                const isQuickJump = item.group === 'Быстрый переход';
                const isCurrentRoute = isQuickJump
                  ? location.pathname === item.to
                  : item.to === '/'
                    ? location.pathname === '/'
                    : location.pathname === item.to || location.pathname.startsWith(`${item.to}/`);

                return (
                  <React.Fragment key={`${item.group}:${item.to}`}>
                    {showGroupHeader && (
                      <div
                        className={cn(
                          'px-2.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500',
                          idx === 0 ? 'pt-1' : 'pt-2.5'
                        )}
                      >
                        {item.group}
                      </div>
                    )}
                    <Link
                      to={item.to}
                      data-cmdk-idx={idx}
                      data-guarded-manual="true"
                      onMouseEnter={() => {
                        cmdkNavSourceRef.current = 'pointer';
                        if (idx !== safeCmdkIndex) setCmdkIndex(idx);
                      }}
                      onClick={(e) => {
                        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
                          setCmdkOpen(false);
                          return;
                        }
                        e.preventDefault();
                        setCmdkOpen(false);
                        void requestGuardedNavigate(item.to, navigate);
                      }}
                      className={cn(
                        'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] transition-colors cursor-pointer',
                        active
                          ? 'bg-indigo-50/90 text-indigo-700 dark:bg-indigo-500/18 dark:text-indigo-200'
                          : 'text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-[#192235]'
                      )}
                    >
                      <span
                        className={cn(
                          'shrink-0',
                          active ? 'text-indigo-600 dark:text-indigo-300' : 'text-slate-400 dark:text-slate-500'
                        )}
                      >
                        {item.icon}
                      </span>
                      <span className="font-medium truncate">{item.label}</span>
                      <span className="ml-auto flex items-center gap-2 shrink-0">
                        {item.hint && (
                          <span className="font-mono text-[11px] text-slate-400 dark:text-slate-500 tabular-nums">
                            {item.hint}
                          </span>
                        )}
                        {isCurrentRoute && (
                          <span className="text-[10px] font-medium text-slate-400 dark:text-slate-500">
                            Текущий
                          </span>
                        )}
                        {active && <CornerDownLeft className="h-3.5 w-3.5 opacity-70" />}
                      </span>
                    </Link>
                  </React.Fragment>
                );
              })}

              {filteredCmd.length === 0 && (
                <div className="py-7 px-4 text-center space-y-1">
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    По запросу «{cmdkQuery.trim()}» разделов не найдено
                  </div>
                  <div className="text-[11px] text-slate-400 dark:text-slate-500">
                    Для прямого перехода введите номер запуска, например: <span className="font-mono">#177</span> или{' '}
                    <span className="font-mono">запуск 177</span>
                  </div>
                </div>
              )}
            </div>

            <div className="flex items-center justify-between gap-3 border-t border-slate-100 dark:border-[#222d43] bg-slate-50/70 dark:bg-[#0f1522] px-3.5 py-2 text-[11px] text-slate-400 dark:text-slate-500">
              <div className="flex flex-wrap items-center gap-3">
                <span className="inline-flex items-center gap-1">
                  <kbd className="rounded border border-slate-200 bg-white px-1 py-0.5 font-mono text-[10px] leading-none text-slate-500 dark:border-[#28354e] dark:bg-[#151d2e] dark:text-slate-400">
                    ↑↓
                  </kbd>
                  <span>выбор</span>
                </span>
                <span className="inline-flex items-center gap-1">
                  <kbd className="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] leading-none text-slate-500 dark:border-[#28354e] dark:bg-[#151d2e] dark:text-slate-400">
                    Enter
                  </kbd>
                  <span>перейти</span>
                </span>
                <span className="inline-flex items-center gap-1">
                  <kbd className="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] leading-none text-slate-500 dark:border-[#28354e] dark:bg-[#151d2e] dark:text-slate-400">
                    #ID
                  </kbd>
                  <span>запуск</span>
                </span>
                <span className="inline-flex items-center gap-1">
                  <kbd className="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] leading-none text-slate-500 dark:border-[#28354e] dark:bg-[#151d2e] dark:text-slate-400">
                    Esc
                  </kbd>
                  <span>закрыть</span>
                </span>
              </div>
              <span className="font-mono text-[10px] tabular-nums shrink-0">{filteredCmd.length} п.</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
