import React, { useRef, useState } from 'react';
import { useAuth } from '@/context/AuthContext';
import { useTheme } from '@/context/ThemeContext';
import { Button, Card, Input } from '@/components/ui/primitives';
import { ApiError } from '@/lib/api';
import { cn, formatUrlHost } from '@/lib/utils';
import {
  AlertCircle,
  AlertTriangle,
  Download,
  Eye,
  EyeOff,
  Lock,
  Monitor,
  Moon,
  ShieldAlert,
  Sun,
  WifiOff,
} from 'lucide-react';

type LoginErrorKind = 'credentials' | 'forbidden' | 'network';

interface LoginErrorState {
  kind: LoginErrorKind;
  message: string;
}

function classifyLoginError(err: unknown): LoginErrorState {
  if (err instanceof ApiError) {
    const raw = (err.message || '').trim();
    const isGenericHttpMessage =
      !raw ||
      /^Ошибка запроса \(HTTP \d+\)$/i.test(raw) ||
      /^(unauthorized|bad credentials|forbidden)$/i.test(raw) ||
      raw === 'Сессия истекла, выполните вход повторно';

    if (err.status === 401) {
      return {
        kind: 'credentials',
        message: isGenericHttpMessage
          ? 'Неверный логин или пароль. Проверьте учётные данные и раскладку клавиатуры.'
          : raw,
      };
    }

    if (err.status === 403) {
      return {
        kind: 'forbidden',
        message: isGenericHttpMessage
          ? 'Доступ запрещён (HTTP 403): недостаточно прав для входа или учётная запись ограничена.'
          : raw,
      };
    }

    if (err.status === 429) {
      return {
        kind: 'forbidden',
        message: 'Слишком много попыток входа (HTTP 429). Подождите немного и попробуйте снова.',
      };
    }

    if (err.status === 0 || err.status === 502 || err.status === 503 || err.status === 504) {
      return {
        kind: 'network',
        message:
          err.status > 0
            ? `Сервер k6-lab временно недоступен или перезапускается (HTTP ${err.status}). Повторите попытку через несколько секунд.`
            : 'Не удалось связаться с сервером k6-lab. Проверьте сетевое подключение и доступность стенда.',
      };
    }

    return {
      kind: 'credentials',
      message: isGenericHttpMessage ? `Ошибка сервера при выполнении входа (HTTP ${err.status}).` : raw,
    };
  }

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return {
      kind: 'network',
      message: 'Отсутствует подключение к сети. Проверьте интернет или VPN-соединение со стендом.',
    };
  }

  if (typeof window !== 'undefined' && window.location.protocol === 'https:') {
    return {
      kind: 'network',
      message:
        'Не удалось связаться с сервером k6-lab по HTTPS. Проверьте доступность стенда и доверие браузера к TLS-сертификату.',
    };
  }

  return {
    kind: 'network',
    message: 'Нет связи с сервером k6-lab. Проверьте сетевое подключение и доступность стенда.',
  };
}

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
  const [showPassword, setShowPassword] = useState(false);
  const [capsLockOn, setCapsLockOn] = useState(false);
  const [errorState, setErrorState] = useState<LoginErrorState | null>(null);
  const [loading, setLoading] = useState(false);

  const usernameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);

  const syncCapsLock = (e: React.KeyboardEvent<HTMLInputElement> | React.MouseEvent<HTMLInputElement>) => {
    if (typeof e.getModifierState === 'function') {
      setCapsLockOn(e.getModifierState('CapsLock'));
    }
  };

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;

    const cleanUsername = username.trim();
    if (!cleanUsername) {
      setErrorState({ kind: 'credentials', message: 'Введите имя пользователя' });
      usernameRef.current?.focus();
      return;
    }
    if (!password) {
      setErrorState({ kind: 'credentials', message: 'Введите пароль' });
      passwordRef.current?.focus();
      return;
    }

    setErrorState(null);
    setLoading(true);
    try {
      await login(cleanUsername, password);
    } catch (err: unknown) {
      const classified = classifyLoginError(err);
      setErrorState(classified);
      if (classified.kind === 'credentials') {
        requestAnimationFrame(() => {
          passwordRef.current?.focus();
          passwordRef.current?.select();
        });
      }
    } finally {
      setLoading(false);
    }
  };

  const versionTag = buildLabel ? (buildLabel.startsWith('v') ? buildLabel : `v${buildLabel}`) : null;

  const ErrorIcon =
    errorState?.kind === 'network'
      ? WifiOff
      : errorState?.kind === 'forbidden'
        ? ShieldAlert
        : AlertCircle;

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
            aria-pressed={themeMode === mKey}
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

        {errorState && (
          <div
            role="alert"
            className={cn(
              'mb-4 flex items-start gap-2 rounded-lg border px-3 py-2 text-xs',
              errorState.kind === 'network'
                ? 'border-amber-200/90 bg-amber-50/90 text-amber-800 dark:border-amber-500/35 dark:bg-amber-500/12 dark:text-amber-200'
                : 'border-rose-200/90 bg-rose-50/90 text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300'
            )}
          >
            <ErrorIcon className="h-3.5 w-3.5 mt-0.5 shrink-0" />
            <span className="leading-relaxed">{errorState.message}</span>
          </div>
        )}

        <form onSubmit={onSubmit} noValidate className="space-y-3.5">
          <div>
            <label
              className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
              htmlFor="login-user"
            >
              Пользователь
            </label>
            <Input
              ref={usernameRef}
              id="login-user"
              name="username"
              type="text"
              autoFocus
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              disabled={loading}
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
            <div className="relative">
              <Input
                ref={passwordRef}
                id="login-pass"
                name="password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                disabled={loading}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                onKeyDown={syncCapsLock}
                onKeyUp={syncCapsLock}
                onClick={syncCapsLock}
                onBlur={() => setCapsLockOn(false)}
                placeholder="••••••••"
                className="pr-9"
                required
              />
              <button
                type="button"
                disabled={loading}
                onClick={() => {
                  setShowPassword((prev) => !prev);
                  passwordRef.current?.focus({ preventScroll: true });
                }}
                title={showPassword ? 'Скрыть пароль' : 'Показать пароль'}
                aria-label={showPassword ? 'Скрыть пароль' : 'Показать пароль'}
                aria-pressed={showPassword}
                className="absolute inset-y-0 right-0 flex w-9 items-center justify-center rounded-r-lg text-slate-400 hover:text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/40 disabled:opacity-50 dark:text-slate-500 dark:hover:text-slate-200 transition-colors cursor-pointer"
              >
                {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
            {capsLockOn && (
              <div
                role="status"
                aria-live="polite"
                className="mt-1.5 flex items-center gap-1.5 text-[11px] font-medium text-amber-700 dark:text-amber-300"
              >
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500 dark:text-amber-400" />
                <span>Включён Caps Lock — проверьте регистр символов</span>
              </div>
            )}
          </div>
          <div className="pt-1">
            <Button type="submit" className="w-full" size="lg" loading={loading} disabled={loading}>
              {loading ? 'Вход в систему…' : 'Войти'}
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
