import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError, apiFetch, setCsrf } from '@/lib/api';
import type { UserRole } from '@/types/domain';

export interface AuthUser {
  username: string;
  role: UserRole;
}

export interface AuthState {
  loading: boolean;
  authenticated: boolean;
  username: string | null;
  role: UserRole | null;
  user: AuthUser | null;
  isAdmin: boolean;
  isViewer: boolean;
  canEdit: boolean;
  roles: string[];
  buildLabel: string | null;
  httpsActive: boolean;
  httpsPort: number | null;
  httpPort: number | null;
  connectionError: string | null;
}

interface AuthContextValue extends AuthState {
  refreshAuth: () => Promise<void>;
  login: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

// Стартуем первичную проверку сессии сразу при загрузке JS-модуля параллельно с рендером React-дерева
let initialAuthFetchPromise: Promise<any> | null =
  typeof window !== 'undefined'
    ? apiFetch('/api/v1/auth/me', { skipAuthRedirect: true, cache: 'no-store' })
    : null;

function resolveUserRole(data: any): UserRole | null {
  if (!data?.authenticated) return null;
  const directRole = String(data.role || data.user?.role || '').toUpperCase();
  if (directRole === 'ADMIN' || directRole === 'USER' || directRole === 'VIEWER') {
    return directRole;
  }
  const roles: string[] = Array.isArray(data.roles) ? data.roles.map((r: any) => String(r).toUpperCase()) : [];
  if (data.isAdmin || roles.includes('ROLE_ADMIN') || roles.includes('ADMIN')) return 'ADMIN';
  if (roles.includes('ROLE_VIEWER') || roles.includes('VIEWER')) return 'VIEWER';
  if (roles.includes('ROLE_USER') || roles.includes('USER')) return 'USER';
  return 'USER';
}

function readCachedHttpPort(): number | null {
  try {
    const raw = localStorage.getItem('k6lab.httpPort');
    if (raw) {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0 && n <= 65535) return n;
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

const VISIBILITY_REFRESH_COOLDOWN_MS = 30_000;

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const queryClient = useQueryClient();
  const initialBuildLabelRef = useRef<string | null>(null);
  const refreshInFlightRef = useRef<Promise<void> | null>(null);
  const lastAuthCheckAtRef = useRef<number>(0);

  const [state, setState] = useState<Omit<AuthState, 'user' | 'isViewer' | 'canEdit'>>({
    loading: true,
    authenticated: false,
    username: null,
    role: null,
    isAdmin: false,
    roles: [],
    buildLabel: null,
    httpsActive: false,
    httpsPort: null,
    httpPort: readCachedHttpPort(),
    connectionError: null,
  });

  const applyMe = useCallback((data: any) => {
    lastAuthCheckAtRef.current = Date.now();
    setCsrf(data.csrfToken, data.csrfHeader);
    const authenticated = !!data.authenticated;
    const username = authenticated ? data.username || null : null;
    const role = resolveUserRole(data);
    const httpPort =
      typeof data.httpPort === 'number' && data.httpPort > 0 ? data.httpPort : readCachedHttpPort() || 8080;
    const nextBuildLabel: string | null = data.buildLabel || null;
    if (nextBuildLabel) {
      if (initialBuildLabelRef.current === null) {
        initialBuildLabelRef.current = nextBuildLabel;
      } else if (initialBuildLabelRef.current !== nextBuildLabel && typeof window !== 'undefined') {
        initialBuildLabelRef.current = nextBuildLabel;
        window.location.reload();
        return;
      }
    }
    const nextIsAdmin = role === 'ADMIN';
    const nextHttpsActive = !!data.httpsActive;
    const nextHttpsPort = typeof data.httpsPort === 'number' && data.httpsPort > 0 ? data.httpsPort : null;
    const nextRoles: string[] = Array.isArray(data.roles) ? data.roles : [];

    setState((prev) => {
      if (prev.httpPort !== httpPort) {
        try {
          localStorage.setItem('k6lab.httpPort', String(httpPort));
        } catch {
          // ignore storage errors
        }
      }
      const sameRoles =
        prev.roles.length === nextRoles.length && prev.roles.every((r, idx) => r === nextRoles[idx]);
      if (
        !prev.loading &&
        prev.authenticated === authenticated &&
        prev.username === username &&
        prev.role === role &&
        prev.isAdmin === nextIsAdmin &&
        sameRoles &&
        prev.buildLabel === nextBuildLabel &&
        prev.httpsActive === nextHttpsActive &&
        prev.httpsPort === nextHttpsPort &&
        prev.httpPort === httpPort &&
        prev.connectionError === null
      ) {
        return prev;
      }
      return {
        loading: false,
        authenticated,
        username,
        role,
        isAdmin: nextIsAdmin,
        roles: sameRoles ? prev.roles : nextRoles,
        buildLabel: nextBuildLabel,
        httpsActive: nextHttpsActive,
        httpsPort: nextHttpsPort,
        httpPort,
        connectionError: null,
      };
    });
  }, []);

  const refreshAuth = useCallback(async () => {
    if (refreshInFlightRef.current) {
      return refreshInFlightRef.current;
    }
    const run = (async () => {
      try {
        const pendingBoot = initialAuthFetchPromise;
        initialAuthFetchPromise = null;
        const data = pendingBoot
          ? await pendingBoot
          : await apiFetch('/api/v1/auth/me', { skipAuthRedirect: true, cache: 'no-store' });
        applyMe(data);
      } catch (err: any) {
        const isNetworkTlsOrGatewayFailure =
          !(err instanceof ApiError) ||
          err.status === 0 ||
          err.status === 502 ||
          err.status === 503 ||
          err.status === 504;
        setState((prev) => {
          if (isNetworkTlsOrGatewayFailure) {
            if (prev.authenticated && !prev.loading) {
              return prev;
            }
            const nextErr = err?.message || 'Не удалось установить соединение с сервером k6-lab';
            if (!prev.loading && prev.connectionError === nextErr) {
              return prev;
            }
            return {
              ...prev,
              loading: false,
              connectionError: nextErr,
            };
          }
          if (!prev.loading && !prev.authenticated && prev.connectionError === null) {
            return prev;
          }
          return {
            ...prev,
            loading: false,
            authenticated: false,
            username: null,
            role: null,
            isAdmin: false,
            connectionError: null,
          };
        });
      } finally {
        refreshInFlightRef.current = null;
      }
    })();
    refreshInFlightRef.current = run;
    return run;
  }, [applyMe]);

  useEffect(() => {
    void refreshAuth();
    const onUnauth = () => {
      if (refreshInFlightRef.current) return;
      setCsrf(null);
      queryClient.clear();
      setState((prev) =>
        !prev.authenticated && prev.username === null && prev.role === null
          ? prev
          : {
              ...prev,
              authenticated: false,
              username: null,
              role: null,
              isAdmin: false,
            }
      );
      void refreshAuth();
    };
    const onVisibility = () => {
      if (
        document.visibilityState === 'visible' &&
        Date.now() - lastAuthCheckAtRef.current >= VISIBILITY_REFRESH_COOLDOWN_MS
      ) {
        void refreshAuth();
      }
    };
    window.addEventListener('k6:unauthorized', onUnauth);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('k6:unauthorized', onUnauth);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [refreshAuth, queryClient]);

  const login = useCallback(
    async (username: string, password: string) => {
      queryClient.clear();
      const data = await apiFetch('/api/v1/auth/login', {
        method: 'POST',
        body: { username, password },
        skipAuthRedirect: true,
      });
      applyMe(data);
    },
    [applyMe, queryClient]
  );

  const logout = useCallback(async () => {
    try {
      const data = await apiFetch('/api/v1/auth/logout', {
        method: 'POST',
        skipAuthRedirect: true,
      });
      queryClient.clear();
      applyMe(data);
    } catch {
      setCsrf(null);
      queryClient.clear();
      setState((prev) => ({
        ...prev,
        authenticated: false,
        username: null,
        role: null,
        isAdmin: false,
      }));
    }
  }, [applyMe, queryClient]);

  const value = useMemo<AuthContextValue>(() => {
    const isViewer = state.role === 'VIEWER';
    const canEdit = state.role === 'ADMIN' || state.role === 'USER';
    const user: AuthUser | null =
      state.authenticated && state.username && state.role
        ? { username: state.username, role: state.role }
        : null;
    return {
      ...state,
      user,
      isViewer,
      canEdit,
      refreshAuth,
      login,
      logout,
    };
  }, [state, refreshAuth, login, logout]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
