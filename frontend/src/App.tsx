import React, { Suspense, lazy } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Toaster } from 'sonner';
import { Download, ExternalLink, RefreshCw, ShieldAlert } from 'lucide-react';
import { AuthProvider, useAuth } from '@/context/AuthContext';
import { ApiError } from '@/lib/api';
import { ThemeProvider, useTheme } from '@/context/ThemeContext';
import { ConfirmProvider } from '@/components/ui/ConfirmContext';
import { AppLayout } from '@/components/layout/AppLayout';
import { Button, Card, Spinner } from '@/components/ui/primitives';
import { formatUrlHost } from '@/lib/utils';
import { LoginPage } from '@/pages/LoginPage';

function lazyPage<T extends React.ComponentType<any>>(loader: () => Promise<{ default: T }>) {
  return lazy(() =>
    loader().catch((err) => {
      const msg = err?.message || String(err);
      throw new Error(
        window.location.protocol === 'https:'
          ? `Не удалось загрузить модуль интерфейса по HTTPS (вероятно, обновился TLS-сертификат сервера и требуется переподключение вкладки): ${msg}`
          : `Не удалось загрузить модуль интерфейса (возможно, сервер был обновлён): ${msg}`
      );
    })
  );
}

const DashboardPage = lazyPage(() => import('@/pages/DashboardPage').then((m) => ({ default: m.DashboardPage })));
const ScriptsListPage = lazyPage(() =>
  import('@/pages/scripts/ScriptsListPage').then((m) => ({ default: m.ScriptsListPage }))
);
const ScriptNewPage = lazyPage(() => import('@/pages/scripts/ScriptNewPage').then((m) => ({ default: m.ScriptNewPage })));
const ScriptDetailPage = lazyPage(() =>
  import('@/pages/scripts/ScriptDetailPage').then((m) => ({ default: m.ScriptDetailPage }))
);
const ScriptVersionPage = lazyPage(() =>
  import('@/pages/scripts/ScriptVersionPage').then((m) => ({ default: m.ScriptVersionPage }))
);
const ScriptEditorPage = lazyPage(() =>
  import('@/pages/scripts/ScriptEditorPage').then((m) => ({ default: m.ScriptEditorPage }))
);
const LoadStudioPage = lazyPage(() =>
  import('@/pages/scripts/LoadStudioPage').then((m) => ({ default: m.LoadStudioPage }))
);
const ChartsStudioPage = lazyPage(() =>
  import('@/pages/scripts/ChartsStudioPage').then((m) => ({ default: m.ChartsStudioPage }))
);
const ScriptRunPage = lazyPage(() => import('@/pages/runs/ScriptRunPage').then((m) => ({ default: m.ScriptRunPage })));
const RunsListPage = lazyPage(() => import('@/pages/runs/RunsListPage').then((m) => ({ default: m.RunsListPage })));
const RunsComparePage = lazyPage(() =>
  import('@/pages/runs/RunsComparePage').then((m) => ({ default: m.RunsComparePage }))
);
const RunDetailPage = lazyPage(() => import('@/pages/runs/RunDetailPage').then((m) => ({ default: m.RunDetailPage })));
const SchedulePage = lazyPage(() => import('@/pages/SchedulePage').then((m) => ({ default: m.SchedulePage })));
const SandboxPage = lazyPage(() => import('@/pages/SandboxPage').then((m) => ({ default: m.SandboxPage })));
const GitReposPage = lazyPage(() => import('@/pages/GitReposPage').then((m) => ({ default: m.GitReposPage })));
const GeneratorsListPage = lazyPage(() =>
  import('@/pages/generators/GeneratorsListPage').then((m) => ({ default: m.GeneratorsListPage }))
);
const GeneratorDetailPage = lazyPage(() =>
  import('@/pages/generators/GeneratorDetailPage').then((m) => ({ default: m.GeneratorDetailPage }))
);
const DeploymentsPage = lazyPage(() =>
  import('@/pages/deployments/DeploymentsPage').then((m) => ({ default: m.DeploymentsPage }))
);
const DeploymentDetailPage = lazyPage(() =>
  import('@/pages/deployments/DeploymentDetailPage').then((m) => ({ default: m.DeploymentDetailPage }))
);
const TuningPage = lazyPage(() => import('@/pages/TuningPage').then((m) => ({ default: m.TuningPage })));
const SecretsPage = lazyPage(() => import('@/pages/admin/SecretsPage').then((m) => ({ default: m.SecretsPage })));
const DistributionsPage = lazyPage(() =>
  import('@/pages/admin/DistributionsPage').then((m) => ({ default: m.DistributionsPage }))
);
const SshCredentialsPage = lazyPage(() =>
  import('@/pages/admin/SshCredentialsPage').then((m) => ({ default: m.SshCredentialsPage }))
);
const UsersPage = lazyPage(() => import('@/pages/admin/UsersPage').then((m) => ({ default: m.UsersPage })));
const SettingsPage = lazyPage(() => import('@/pages/admin/SettingsPage').then((m) => ({ default: m.SettingsPage })));
const AuditPage = lazyPage(() => import('@/pages/admin/AuditPage').then((m) => ({ default: m.AuditPage })));
const McpPage = lazyPage(() => import('@/pages/McpPage').then((m) => ({ default: m.McpPage })));

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 5_000,
      retry: (failureCount, error) => {
        if (
          error instanceof ApiError &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 408 &&
          error.status !== 429
        ) {
          return false;
        }
        return failureCount < 1;
      },
      refetchOnWindowFocus: false,
      refetchIntervalInBackground: false,
    },
  },
});

// Предзагружаем JS-чанк текущего маршрута параллельно с проверкой /api/v1/auth/me (убирает последовательный waterfall)
if (typeof window !== 'undefined') {
  const p = window.location.pathname.replace(/^\/app(?=\/|$)/, '') || '/';
  if (p === '/' || p === '') void import('@/pages/DashboardPage');
  else if (p === '/scripts') void import('@/pages/scripts/ScriptsListPage');
  else if (p === '/scripts/new') void import('@/pages/scripts/ScriptNewPage');
  else if (/^\/scripts\/\d+\/load(\/|$)/.test(p)) void import('@/pages/scripts/LoadStudioPage');
  else if (/^\/scripts\/\d+\/charts(\/|$)/.test(p)) void import('@/pages/scripts/ChartsStudioPage');
  else if (/^\/scripts\/\d+\/run(\/|$)/.test(p)) void import('@/pages/runs/ScriptRunPage');
  else if (/^\/scripts\/\d+\/versions\/\d+\/edit(\/|$)/.test(p)) void import('@/pages/scripts/ScriptEditorPage');
  else if (/^\/scripts\/\d+\/versions\/\d+(\/|$)/.test(p)) void import('@/pages/scripts/ScriptVersionPage');
  else if (/^\/scripts\/\d+(\/|$)/.test(p)) void import('@/pages/scripts/ScriptDetailPage');
  else if (p === '/runs') void import('@/pages/runs/RunsListPage');
  else if (p.startsWith('/runs/compare')) void import('@/pages/runs/RunsComparePage');
  else if (/^\/runs\/\d+(\/|$)/.test(p)) void import('@/pages/runs/RunDetailPage');
  else if (p.startsWith('/schedule')) void import('@/pages/SchedulePage');
  else if (p.startsWith('/sandbox')) void import('@/pages/SandboxPage');
  else if (p === '/generators') void import('@/pages/generators/GeneratorsListPage');
  else if (/^\/generators\/\d+(\/|$)/.test(p)) void import('@/pages/generators/GeneratorDetailPage');
  else if (p === '/deployments') void import('@/pages/deployments/DeploymentsPage');
  else if (/^\/deployments\/\d+(\/|$)/.test(p)) void import('@/pages/deployments/DeploymentDetailPage');
  else if (p.startsWith('/tuning')) void import('@/pages/TuningPage');
  else if (p.startsWith('/settings')) void import('@/pages/admin/SettingsPage');
  else if (p.startsWith('/audit')) void import('@/pages/admin/AuditPage');
  else if (p.startsWith('/mcp')) void import('@/pages/McpPage');
}

function AdminRoute({ children }: { children: React.ReactElement }) {
  const { isAdmin } = useAuth();
  if (!isAdmin) return <Navigate to="/" replace />;
  return children;
}

function CanEditRoute({ children }: { children: React.ReactElement }) {
  const { canEdit } = useAuth();
  if (!canEdit) return <Navigate to="/" replace />;
  return children;
}

function resolveFallbackHttpOrigin(httpPort?: number | null): string {
  const port = httpPort && httpPort > 0 ? httpPort : 8080;
  const host = typeof window !== 'undefined' ? window.location.hostname : 'localhost';
  return `http://${formatUrlHost(host)}${port === 80 ? '' : ':' + port}`;
}

function buildHardReconnectUrl(): string {
  const url = new URL(window.location.href);
  url.searchParams.set('_tls', String(Date.now()));
  return url.toString();
}

function ConnectionRecoveryCard({
  title,
  detail,
  httpPort,
  onRetry,
}: {
  title: string;
  detail: string;
  httpPort?: number | null;
  onRetry?: () => void;
}) {
  const isHttps = typeof window !== 'undefined' && window.location.protocol === 'https:';
  const httpOrigin = resolveFallbackHttpOrigin(httpPort);
  const httpSettingsUrl = `${httpOrigin}/app/settings?tab=https`;
  const httpCaUrl = `${httpOrigin}/api/v1/tls/root-ca.crt`;

  const hardReconnect = () => {
    window.location.assign(buildHardReconnectUrl());
  };

  return (
    <div className="min-h-screen flex flex-col items-center justify-center bg-gradient-to-br from-slate-900 via-slate-900 to-indigo-950 p-4">
      <Card className="w-full max-w-lg p-6 shadow-2xl border-slate-800/20 space-y-4">
        <div className="flex items-start gap-3">
          <span className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-50 text-amber-600 ring-1 ring-inset ring-amber-200 dark:bg-amber-500/15 dark:text-amber-300">
            <ShieldAlert className="h-5 w-5" />
          </span>
          <div>
            <h1 className="text-base font-bold text-slate-900 dark:text-slate-100">{title}</h1>
            <p className="text-xs text-slate-600 dark:text-slate-300 mt-1 leading-relaxed">
              {isHttps
                ? 'Браузер отклонил фоновый HTTPS-запрос к серверу. Обычно это происходит сразу после загрузки или смены TLS-сертификата на порту ' +
                  (window.location.port || '8443') +
                  ', когда корневой CA ещё не добавлен в доверенные ОС или новому сертификату требуется повторное подтверждение в браузере.'
                : 'Сервер k6-lab временно недоступен или перезапускается.'}
            </p>
          </div>
        </div>

        <pre className="rounded-lg bg-slate-950 text-amber-200 p-3 text-[11px] font-mono whitespace-pre-wrap break-all max-h-36 overflow-auto">
          {detail}
        </pre>

        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={onRetry || hardReconnect}>
            <RefreshCw className="h-3.5 w-3.5" />
            {isHttps ? 'Переподключить HTTPS-вкладку' : 'Повторить подключение'}
          </Button>
          {isHttps && (
            <>
              <a
                href={httpSettingsUrl}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                Открыть настройки TLS по HTTP (:{httpPort || 8080})
              </a>
              <a
                href={httpCaUrl}
                download="k6-lab-root-ca.crt"
                className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 dark:border-indigo-500/40 bg-indigo-50 dark:bg-indigo-500/10 px-3 py-1.5 text-xs font-medium text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100"
              >
                <Download className="h-3.5 w-3.5" />
                Скачать Root CA
              </a>
            </>
          )}
        </div>
      </Card>
    </div>
  );
}

class RootErrorBoundary extends React.Component<{ children: React.ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      let cachedPort = 8080;
      try {
        const p = Number(localStorage.getItem('k6lab.httpPort'));
        if (p > 0) cachedPort = p;
      } catch {
        // ignore
      }
      return (
        <ConnectionRecoveryCard
          title="Требуется обновление вкладки интерфейса"
          detail={this.state.error.message || String(this.state.error)}
          httpPort={cachedPort}
        />
      );
    }
    return this.props.children;
  }
}

function AuthenticatedRoutes() {
  const { loading, authenticated, connectionError, httpPort, refreshAuth } = useAuth();

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-[#0b1120]">
        <Spinner label="Проверка сессии…" />
      </div>
    );
  }

  if (!authenticated && connectionError) {
    return (
      <ConnectionRecoveryCard
        title={
          typeof window !== 'undefined' && window.location.protocol === 'https:'
            ? 'Не удалось проверить сессию по HTTPS после смены сертификата'
            : 'Нет связи с сервером k6-lab'
        }
        detail={connectionError}
        httpPort={httpPort}
        onRetry={() => {
          if (typeof window !== 'undefined' && window.location.protocol === 'https:') {
            window.location.assign(buildHardReconnectUrl());
          } else {
            void refreshAuth();
          }
        }}
      />
    );
  }

  if (!authenticated) {
    return <LoginPage />;
  }

  return (
    <Suspense fallback={<Spinner label="Загрузка страницы…" />}>
      <Routes>
        <Route element={<AppLayout />}>
          <Route index element={<DashboardPage />} />

          {/* Скрипты, редактор, нагрузка и графики */}
          <Route path="scripts" element={<ScriptsListPage />} />
          <Route
            path="scripts/new"
            element={
              <CanEditRoute>
                <ScriptNewPage />
              </CanEditRoute>
            }
          />
          <Route path="scripts/:id" element={<ScriptDetailPage />} />
          <Route path="scripts/:id/versions/:vid" element={<ScriptVersionPage />} />
          <Route
            path="scripts/:id/versions/:vid/edit"
            element={
              <CanEditRoute>
                <ScriptEditorPage />
              </CanEditRoute>
            }
          />
          <Route path="scripts/:id/load" element={<LoadStudioPage />} />
          <Route path="scripts/:id/charts" element={<ChartsStudioPage />} />
          <Route
            path="scripts/:id/run"
            element={
              <CanEditRoute>
                <ScriptRunPage />
              </CanEditRoute>
            }
          />

          {/* Запуски, сравнение, результаты и расписание */}
          <Route path="runs" element={<RunsListPage />} />
          <Route path="runs/compare" element={<RunsComparePage />} />
          <Route path="runs/:id" element={<RunDetailPage />} />
          <Route path="schedule" element={<SchedulePage />} />

          {/* Интеграции */}
          <Route path="mcp" element={<McpPage />} />
          <Route path="git-repos" element={<GitReposPage />} />
          <Route
            path="secrets"
            element={
              <CanEditRoute>
                <SecretsPage />
              </CanEditRoute>
            }
          />

          {/* Генераторы и операции */}
          <Route path="generators" element={<GeneratorsListPage />} />
          <Route path="generators/:id" element={<GeneratorDetailPage />} />
          <Route
            path="deployments"
            element={
              <CanEditRoute>
                <DeploymentsPage />
              </CanEditRoute>
            }
          />
          <Route
            path="deployments/:id"
            element={
              <CanEditRoute>
                <DeploymentDetailPage />
              </CanEditRoute>
            }
          />

          {/* Отладчик (доступен инженерам НТ USER и администраторам ADMIN) */}
          <Route
            path="sandbox"
            element={
              <CanEditRoute>
                <SandboxPage />
              </CanEditRoute>
            }
          />

          {/* Разделы администратора */}
          <Route
            path="tuning"
            element={
              <AdminRoute>
                <TuningPage />
              </AdminRoute>
            }
          />
          <Route
            path="distributions"
            element={
              <AdminRoute>
                <DistributionsPage />
              </AdminRoute>
            }
          />
          <Route
            path="ssh-credentials"
            element={
              <AdminRoute>
                <SshCredentialsPage />
              </AdminRoute>
            }
          />
          <Route
            path="users"
            element={
              <AdminRoute>
                <UsersPage />
              </AdminRoute>
            }
          />
          <Route
            path="settings"
            element={
              <AdminRoute>
                <SettingsPage />
              </AdminRoute>
            }
          />
          <Route
            path="audit"
            element={
              <AdminRoute>
                <AuditPage />
              </AdminRoute>
            }
          />

          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </Suspense>
  );
}

function ThemedToaster() {
  const { resolvedTheme } = useTheme();
  return <Toaster theme={resolvedTheme} position="bottom-right" richColors closeButton />;
}

export default function App() {
  return (
    <ThemeProvider>
      <RootErrorBoundary>
        <QueryClientProvider client={queryClient}>
          <AuthProvider>
            <ConfirmProvider>
              <BrowserRouter basename="/app">
                <AuthenticatedRoutes />
              </BrowserRouter>
              <ThemedToaster />
            </ConfirmProvider>
          </AuthProvider>
        </QueryClientProvider>
      </RootErrorBoundary>
    </ThemeProvider>
  );
}
