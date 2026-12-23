import React, { useState } from 'react';
import { useAuth } from '@/context/AuthContext';
import { useTheme } from '@/context/ThemeContext';
import { Button, Card, Input } from '@/components/ui/primitives';
import { cn, formatUrlHost } from '@/lib/utils';
import { AlertCircle, Download, Lock, Monitor, Moon, Sun } from 'lucide-react';

export function LoginPage() {
  const { login, buildLabel, httpsActive, httpsPort } = useAuth();
  const isHttp = typeof window !== 'undefined' && window.location.protocol === 'http:';
  const httpsTargetUrl =
    httpsActive && httpsPort && typeof window !== 'undefined'
      ? `https://${formatUrlHost(window.location.hostname)}${httpsPort === 443 ? '' : ':' + httpsPort}${window.location.pathname}${window.location.search}${window.location.hash}`
      : null;
  const { mode: themeMode, setMode: setThemeMode } = useTheme();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      await login(username, password);
    } catch (err: any) {
      setError(err?.message || 'Неверный логин или пароль');
    } finally {
      setLoading(false);
    }
  };

  const versionTag = buildLabel ? (buildLabel.startsWith('v') ? buildLabel : `v${buildLabel}`) : null;

  return (
    <div className="relative min-h-screen flex flex-col items-center justify-center bg-[#f8fafc] dark:bg-[#090d16] text-slate-900 dark:text-slate-100 p-4 overflow-hidden transition-colors">
      {/* Тонкая архитектурная сетка телеметрии (~3.5% прозрачности) */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 text-slate-900/[0.035] dark:text-slate-100/[0.035]"
        style={{
          backgroundImage:
            'linear-gradient(to right, currentColor 1px, transparent 1px), linear-gradient(to bottom, currentColor 1px, transparent 1px)',
          backgroundSize: '32px 32px',
          maskImage: 'radial-gradient(ellipse 75% 65% at 50% 45%, black 35%, transparent 100%)',
          WebkitMaskImage: 'radial-gradient(ellipse 75% 65% at 50% 45%, black 35%, transparent 100%)',
        }}
      />

      <div
        role="group"
        aria-label="Тема оформления"
        className="absolute top-4 right-4 z-10 inline-flex items-center gap-0.5 rounded-lg border border-slate-200/90 bg-white/90 p-0.5 shadow-2xs backdrop-blur-xs dark:border-[#232e44] dark:bg-[#111723]/90"
      >
        {(
          [
            ['light', 'Светлая тема', Sun],
            ['dark', 'Тёмная тема', Moon],
            ['system', 'Как в системе', Monitor],
          ] as const
        ).map(([mKey, mTitle, Icon]) => (
          <button
            key={mKey}
            type="button"
            onClick={() => setThemeMode(mKey)}
            title={mTitle}
            aria-label={mTitle}
            className={cn(
              'rounded-md p-1.5 transition-colors cursor-pointer',
              themeMode === mKey
                ? 'bg-slate-900 text-white dark:bg-[#1e283d] dark:text-white'
                : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
            )}
          >
            <Icon className="h-3.5 w-3.5" />
          </button>
        ))}
      </div>

      <Card className="relative z-10 w-full max-w-[380px] p-6 shadow-[0_8px_30px_rgba(15,23,42,0.06)] dark:shadow-[0_16px_48px_rgba(0,0,0,0.45)]">
        <div className="flex items-center gap-3 pb-4 mb-5 border-b border-slate-100 dark:border-[#1e283c]">
          <span className="inline-flex h-9 w-9 items-center justify-center rounded-lg bg-slate-900 text-white ring-1 ring-slate-950/10 dark:bg-slate-100 dark:text-slate-950 dark:ring-white/20 shrink-0">
            <svg viewBox="0 0 16 16" fill="none" className="h-4.5 w-4.5" aria-hidden="true">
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
          <div className="min-w-0">
            <h1 className="text-base font-semibold tracking-tight text-slate-900 dark:text-slate-50 leading-tight">
              k6-lab
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 truncate">
              Нагрузочное тестирование
            </p>
          </div>
        </div>

        {error && (
          <div
            role="alert"
            className="mb-4 flex items-start gap-2 rounded-lg border border-rose-200/90 bg-rose-50/90 px-3 py-2 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300"
          >
            <AlertCircle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
            <span className="leading-relaxed">{error}</span>
          </div>
        )}

        <form onSubmit={onSubmit} className="space-y-3.5">
          <div>
            <label
              className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
              htmlFor="login-user"
            >
              Пользователь
            </label>
            <Input
              id="login-user"
              autoFocus
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="admin"
              required
            />
          </div>
          <div>
            <label
              className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
              htmlFor="login-pass"
            >
              Пароль
            </label>
            <Input
              id="login-pass"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              required
            />
          </div>
          <div className="pt-1">
            <Button type="submit" className="w-full" size="lg" loading={loading}>
              Войти
            </Button>
          </div>
        </form>

        {httpsActive && (
          <div className="mt-5 pt-3.5 border-t border-slate-100 dark:border-[#1e283c] flex flex-wrap items-center justify-between gap-2 text-[11px]">
            {isHttp && httpsTargetUrl ? (
              <a
                href={httpsTargetUrl}
                className="inline-flex items-center gap-1 font-medium text-emerald-700 hover:text-emerald-800 dark:text-emerald-400 dark:hover:text-emerald-300 transition-colors"
              >
                <Lock className="h-3 w-3 shrink-0" />
                <span>Открыть по HTTPS (:{httpsPort})</span>
              </a>
            ) : (
              <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
                <Lock className="h-3 w-3 shrink-0" />
                <span>Защищённое соединение HTTPS</span>
              </span>
            )}
            <a
              href="/api/v1/tls/root-ca.crt"
              download="k6-lab-root-ca.crt"
              className="inline-flex items-center gap-1 text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200 transition-colors"
            >
              <Download className="h-3 w-3 shrink-0" />
              <span>Сертификат Root CA</span>
            </a>
          </div>
        )}
      </Card>

      {versionTag && (
        <div className="relative z-10 mt-4 font-mono text-[11px] text-slate-400 dark:text-slate-500">
          k6-lab · {versionTag}
        </div>
      )}
    </div>
  );
}
