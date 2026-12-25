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

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const queryClient = useQueryClient();
  const initialBuildLabelRef = useRef<string | null>(null);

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
    setCsrf(data.csrfToken, data.csrfHeader);
    const authenticated = !!data.authenticated;
    const username = authenticated ? data.username || null : null;
    const role = resolveUserRole(data);
    const httpPort =
      typeof data.httpPort === 'number' && data.httpPort > 0 ? data.httpPort : readCachedHttpPort() || 8080;
    try {
      localStorage.setItem('k6lab.httpPort', String(httpPort));
    } catch {
      // ignore storage errors
    }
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
    setState({
      loading: false,
      authenticated,
      username,
      role,
      isAdmin: role === 'ADMIN',
      roles: data.roles || [],
      buildLabel: nextBuildLabel,
      httpsActive: !!data.httpsActive,
      httpsPort: typeof data.httpsPort === 'number' && data.httpsPort > 0 ? data.httpsPort : null,
      httpPort,
      connectionError: null,
    });
  }, []);

  const refreshAuth = useCallback(async () => {
    try {
      const data = await apiFetch('/api/v1/auth/me', { skipAuthRedirect: true, cache: 'no-store' });
      applyMe(data);
    } catch (err: any) {
      const isNetworkTlsOrGatewayFailure =
        !(err instanceof ApiError) ||
        err.status === 0 ||
        err.status === 502 ||
        err.status === 503 ||
        err.status === 504;
      setState((prev) =>
        isNetworkTlsOrGatewayFailure
          ? {
              ...prev,
              loading: false,
              connectionError: err?.message || 'Не удалось установить соединение с сервером k6-lab',
            }
          : {
              ...prev,
              loading: false,
              authenticated: false,
              username: null,
              role: null,
              isAdmin: false,
              connectionError: null,
            }
      );
    }
  }, [applyMe]);

  useEffect(() => {
    refreshAuth();
    const onUnauth = () => {
      setCsrf(null);
      queryClient.clear();
      setState((prev) => ({
        ...prev,
        authenticated: false,
        username: null,
        role: null,
        isAdmin: false,
      }));
      void refreshAuth();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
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
