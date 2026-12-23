import React, { useEffect, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { useAuth } from '@/context/AuthContext';
import { useTheme } from '@/context/ThemeContext';
import { RouteErrorBoundary } from '@/components/ui/RouteErrorBoundary';
import { Badge, Button, Input, Modal, openModalStack } from '@/components/ui/primitives';
import { apiFetch } from '@/lib/api';
import { requestGuardedNavigate } from '@/hooks/useUnsavedChangesGuard';
import { cn, formatUrlHost } from '@/lib/utils';
import {
  Bot,
  Box,
  Bug,
  CalendarClock,
  ChevronDown,
  CornerDownLeft,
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

interface NavEntry {
  to: string;
  label: string;
  keywords?: string;
  icon: React.ReactNode;
  adminOnly?: boolean;
  editOnly?: boolean;
  group: 'Навигация' | 'Интеграции' | 'Администрирование';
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
  const [changingPwd, setChangingPwd] = useState(false);

  const moreRef = useRef<HTMLDivElement>(null);
  const userRef = useRef<HTMLDivElement>(null);
  const cmdkListRef = useRef<HTMLDivElement>(null);

  const isNavAllowed = (n: NavEntry) => {
    if (n.adminOnly && !isAdmin) return false;
    if (n.editOnly && !canEdit) return false;
    return true;
  };

  const visiblePrimary = PRIMARY_NAV.filter(isNavAllowed);
  const visibleMore = MORE_NAV.filter(isNavAllowed);
  const allEntries = [...visiblePrimary, ...visibleMore];

  const isMoreRouteActive = visibleMore.some(
    (item) => location.pathname === item.to || location.pathname.startsWith(`${item.to}/`)
  );

  useEffect(() => {
    setMoreOpen(false);
    setUserOpen(false);
    setMobileOpen(false);
    setCmdkOpen(false);
  }, [location.pathname, location.search]);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (moreRef.current && !moreRef.current.contains(target)) {
        setMoreOpen(false);
      }
      if (userRef.current && !userRef.current.contains(target)) {
        setUserOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setMoreOpen(false);
        setUserOpen(false);
        setCmdkOpen((prev) => {
          if (!prev) {
            setCmdkQuery('');
            setCmdkIndex(0);
          }
          return !prev;
        });
      } else if (e.key === 'Escape') {
        if (e.defaultPrevented || openModalStack.length > 0) return;
        setCmdkOpen(false);
        setMoreOpen(false);
        setUserOpen(false);
        setMobileOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  const normalizedQuery = cmdkQuery.trim().toLowerCase();
  const filteredCmd = allEntries.filter((entry) => {
    if (!normalizedQuery) return true;
    return (
      entry.label.toLowerCase().includes(normalizedQuery) ||
      entry.group.toLowerCase().includes(normalizedQuery) ||
      entry.to.toLowerCase().includes(normalizedQuery) ||
      (entry.keywords ? entry.keywords.toLowerCase().includes(normalizedQuery) : false)
    );
  });

  const safeCmdkIndex = filteredCmd.length === 0 ? 0 : Math.min(cmdkIndex, filteredCmd.length - 1);

  useEffect(() => {
    if (!cmdkOpen || !cmdkListRef.current) return;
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
    setCmdkQuery('');
    setCmdkIndex(0);
    setCmdkOpen(true);
  };

  const openPasswordModal = () => {
    setUserOpen(false);
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setPwdOpen(true);
  };

  const handlePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentPassword) {
      toast.error('Введите текущий пароль');
      return;
    }
    if (newPassword.length < 4) {
      toast.error('Новый пароль должен содержать минимум 4 символа');
      return;
    }
    if (newPassword !== confirmPassword) {
      toast.error('Новый пароль и подтверждение не совпадают');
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
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
    } catch (err: any) {
      toast.error(err?.message || 'Не удалось сменить пароль');
    } finally {
      setChangingPwd(false);
    }
  };

  const roleBadgeVariant = isAdmin ? 'info' : isViewer ? 'warning' : 'success';

  const visibleMoreGroups = MORE_GROUPS.map((group) => ({
    group,
    items: visibleMore.filter((item) => item.group === group),
  })).filter((g) => g.items.length > 0);

  return (
    <div className="min-h-screen flex flex-col bg-[#f8fafc] dark:bg-[#090d16] text-slate-900 dark:text-slate-100 transition-colors">
      <header className="sticky top-0 z-40 bg-white/95 dark:bg-[#0d121d]/95 border-b border-slate-200/90 dark:border-[#1e283c] backdrop-blur-md">
        <div className="mx-auto flex h-13 max-w-[1600px] items-center justify-between px-4 gap-3">
          <div className="flex h-full items-center gap-3 min-w-0">
            <Link
              to="/"
              className="flex items-center gap-2 text-[14px] font-semibold text-slate-900 dark:text-slate-50 tracking-tight shrink-0 hover:opacity-90 transition-opacity"
            >
              <BrandGlyph />
              <span>k6-lab</span>
            </Link>

            <span className="hidden lg:block h-4 w-px bg-slate-200 dark:bg-[#222d43] shrink-0" aria-hidden="true" />

            <nav className="hidden lg:flex h-full items-center gap-0.5">
              {visiblePrimary.map((item) => (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.to === '/'}
                  className={({ isActive }) =>
                    cn(
                      'group relative inline-flex h-full items-center px-1 text-[13px] font-medium transition-colors',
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
                          'rounded-md px-2 py-1 transition-colors',
                          isActive
                            ? 'bg-slate-100/90 dark:bg-[#172033]'
                            : 'group-hover:bg-slate-100/70 dark:group-hover:bg-[#151d2e]'
                        )}
                      >
                        {item.label}
                      </span>
                      {isActive && (
                        <span className="absolute inset-x-2 bottom-0 h-[2px] rounded-t-full bg-indigo-600 dark:bg-indigo-400" />
                      )}
                    </>
                  )}
                </NavLink>
              ))}

              {visibleMore.length > 0 && (
                <div className="relative flex h-full items-center" ref={moreRef}>
                  <button
                    type="button"
                    aria-expanded={moreOpen}
                    aria-haspopup="menu"
                    onClick={() => {
                      setUserOpen(false);
                      setMoreOpen((v) => !v);
                    }}
                    className={cn(
                      'group relative inline-flex h-full items-center px-1 text-[13px] font-medium transition-colors cursor-pointer',
                      moreOpen || isMoreRouteActive
                        ? 'text-slate-950 dark:text-white'
                        : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                    )}
                  >
                    <span
                      className={cn(
                        'inline-flex items-center gap-1 rounded-md px-2 py-1 transition-colors',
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
                      <span className="absolute inset-x-2 bottom-0 h-[2px] rounded-t-full bg-indigo-600 dark:bg-indigo-400" />
                    )}
                  </button>

                  {moreOpen && (
                    <div
                      role="menu"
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

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={openCommandPalette}
              className="inline-flex h-8 items-center gap-2 rounded-lg border border-slate-200/90 bg-slate-50/80 px-2.5 text-xs text-slate-500 hover:border-slate-300 hover:bg-slate-100/80 hover:text-slate-800 dark:border-[#243049] dark:bg-[#131b2b] dark:text-slate-400 dark:hover:border-[#334466] dark:hover:text-slate-200 transition-colors cursor-pointer"
              title="Быстрый поиск и переход (Ctrl+K)"
            >
              <Search className="h-3.5 w-3.5 shrink-0" />
              <span className="hidden sm:inline">Поиск…</span>
              <kbd className="hidden md:inline-flex items-center rounded border border-slate-200/90 bg-white px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none text-slate-500 dark:border-[#2c3a57] dark:bg-[#0d121d] dark:text-slate-400">
                Ctrl+K
              </kbd>
            </button>

            {httpsJumpUrl && (
              <a
                href={httpsJumpUrl}
                className="hidden sm:inline-flex h-8 items-center gap-1.5 rounded-lg border border-emerald-200/90 bg-emerald-50/80 px-2.5 text-xs font-medium text-emerald-700 hover:bg-emerald-100/80 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300 dark:hover:bg-emerald-500/20 transition-colors tabular-nums"
                title="Переключиться на защищённый встроенный HTTPS-адрес сервера"
              >
                <Lock className="h-3 w-3 shrink-0" />
                <span>HTTPS :{httpsPort}</span>
              </a>
            )}

            <button
              type="button"
              onClick={cycleThemeMode}
              title={`Тема оформления: ${currentThemeOption.label} (нажмите для переключения)`}
              aria-label={`Тема оформления: ${currentThemeOption.label}`}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-[#182235] dark:hover:text-slate-100 transition-colors cursor-pointer"
            >
              <CurrentThemeIcon className="h-4 w-4" />
            </button>

            <div className="relative" ref={userRef}>
              <button
                type="button"
                aria-expanded={userOpen}
                aria-haspopup="menu"
                onClick={() => {
                  setMoreOpen(false);
                  setUserOpen((v) => !v);
                }}
                className={cn(
                  'inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs transition-colors cursor-pointer',
                  userOpen
                    ? 'border-slate-300 bg-slate-100 text-slate-900 dark:border-[#344669] dark:bg-[#1a2336] dark:text-white'
                    : 'border-slate-200/90 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-50 dark:border-[#243049] dark:bg-[#131b2b] dark:text-slate-200 dark:hover:border-[#334466] dark:hover:bg-[#182235]'
                )}
              >
                <span className="max-w-[110px] truncate font-medium">{username || 'user'}</span>
                {role && (
                  <Badge variant={roleBadgeVariant} className="hidden sm:inline-flex px-1.5 py-0 text-[10px] leading-4 uppercase">
                    {role}
                  </Badge>
                )}
                <ChevronDown
                  className={cn(
                    'h-3.5 w-3.5 text-slate-400 transition-transform duration-150',
                    userOpen && 'rotate-180'
                  )}
                />
              </button>

              {userOpen && (
                <div
                  role="menu"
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
                        logout();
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
              type="button"
              onClick={() => setMobileOpen((v) => !v)}
              className="lg:hidden inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-[#182235] cursor-pointer"
              aria-label="Меню навигации"
              aria-expanded={mobileOpen}
            >
              {mobileOpen ? <X className="h-4.5 w-4.5" /> : <Menu className="h-4.5 w-4.5" />}
            </button>
          </div>
        </div>

        {mobileOpen && (
          <div className="lg:hidden border-t border-slate-200/90 dark:border-[#1e283c] bg-white dark:bg-[#0d121d] px-4 py-3 space-y-3">
            <div className="grid grid-cols-2 gap-1">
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
                <div className="grid grid-cols-2 gap-1">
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
          </div>
        )}
      </header>

      <main className="mx-auto w-full max-w-[1600px] flex-1 px-4 py-5">
        <RouteErrorBoundary resetKey={location.pathname}>
          <Outlet />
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

      <Modal
        open={pwdOpen}
        onClose={() => setPwdOpen(false)}
        title="Сменить пароль"
        maxWidth="max-w-md"
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => setPwdOpen(false)} disabled={changingPwd}>
              Отмена
            </Button>
            <Button
              type="submit"
              form="change-password-form"
              size="sm"
              loading={changingPwd}
              disabled={!currentPassword || newPassword.length < 4 || newPassword !== confirmPassword}
            >
              Сохранить пароль
            </Button>
          </>
        }
      >
        <form id="change-password-form" onSubmit={handlePasswordSubmit} className="space-y-3.5">
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
              Текущий пароль *
            </label>
            <Input
              type="password"
              autoFocus
              required
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
              Новый пароль *
            </label>
            <Input
              type="password"
              required
              minLength={4}
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder="Минимум 4 символа"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
              Повторите новый пароль *
            </label>
            <Input
              type="password"
              required
              minLength={4}
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
            />
            {confirmPassword && newPassword !== confirmPassword && (
              <p className="text-[11px] text-rose-600 dark:text-rose-400 mt-1">Пароли не совпадают</p>
            )}
          </div>
        </form>
      </Modal>

      {cmdkOpen && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center pt-[13vh] px-4 bg-slate-950/45 dark:bg-black/70 backdrop-blur-[2px]"
          onMouseDown={() => setCmdkOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Быстрый переход"
            className="w-full max-w-lg rounded-xl border border-slate-200/95 dark:border-[#2a3650] bg-white dark:bg-[#131a28] shadow-2xl overflow-hidden"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2.5 border-b border-slate-100 dark:border-[#222d43] px-3.5 py-2.5">
              <Search className="h-4 w-4 text-slate-400 dark:text-slate-500 shrink-0" />
              <input
                autoFocus
                type="text"
                value={cmdkQuery}
                onChange={(e) => {
                  setCmdkQuery(e.target.value);
                  setCmdkIndex(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    if (filteredCmd.length > 0) {
                      setCmdkIndex((prev) => (prev + 1) % filteredCmd.length);
                    }
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    if (filteredCmd.length > 0) {
                      setCmdkIndex((prev) => (prev - 1 + filteredCmd.length) % filteredCmd.length);
                    }
                  } else if (e.key === 'Enter' && filteredCmd[safeCmdkIndex]) {
                    e.preventDefault();
                    const targetTo = filteredCmd[safeCmdkIndex].to;
                    setCmdkOpen(false);
                    void requestGuardedNavigate(targetTo, navigate);
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    setCmdkOpen(false);
                  }
                }}
                placeholder="Перейти к разделу: скрипты, запуски, генераторы, настройки…"
                className="w-full bg-transparent text-[13px] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none"
              />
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
                const isCurrentRoute =
                  item.to === '/'
                    ? location.pathname === '/'
                    : location.pathname === item.to || location.pathname.startsWith(`${item.to}/`);

                return (
                  <React.Fragment key={item.to}>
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
                      onMouseEnter={() => setCmdkIndex(idx)}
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
                <div className="py-8 text-center text-xs text-slate-400 dark:text-slate-500">
                  По запросу «{cmdkQuery.trim()}» разделов не найдено
                </div>
              )}
            </div>

            <div className="flex items-center justify-between gap-3 border-t border-slate-100 dark:border-[#222d43] bg-slate-50/70 dark:bg-[#0f1522] px-3.5 py-2 text-[11px] text-slate-400 dark:text-slate-500">
              <div className="flex items-center gap-3">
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
                    Esc
                  </kbd>
                  <span>закрыть</span>
                </span>
              </div>
              <span className="font-mono text-[10px] tabular-nums">{filteredCmd.length} разд.</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
