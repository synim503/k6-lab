import React, { Suspense, lazy } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Toaster } from 'sonner';
import { AuthProvider, useAuth } from '@/context/AuthContext';
import { ThemeProvider, useTheme } from '@/context/ThemeContext';
import { ConfirmProvider } from '@/components/ui/ConfirmContext';
import { AppLayout } from '@/components/layout/AppLayout';
import { Spinner } from '@/components/ui/primitives';

const LoginPage = lazy(() => import('@/pages/LoginPage').then((m) => ({ default: m.LoginPage })));
const DashboardPage = lazy(() => import('@/pages/DashboardPage').then((m) => ({ default: m.DashboardPage })));
const ScriptsListPage = lazy(() =>
  import('@/pages/scripts/ScriptsListPage').then((m) => ({ default: m.ScriptsListPage }))
);
const ScriptNewPage = lazy(() => import('@/pages/scripts/ScriptNewPage').then((m) => ({ default: m.ScriptNewPage })));
const ScriptDetailPage = lazy(() =>
  import('@/pages/scripts/ScriptDetailPage').then((m) => ({ default: m.ScriptDetailPage }))
);
const ScriptVersionPage = lazy(() =>
  import('@/pages/scripts/ScriptVersionPage').then((m) => ({ default: m.ScriptVersionPage }))
);
const ScriptEditorPage = lazy(() =>
  import('@/pages/scripts/ScriptEditorPage').then((m) => ({ default: m.ScriptEditorPage }))
);
const LoadStudioPage = lazy(() =>
  import('@/pages/scripts/LoadStudioPage').then((m) => ({ default: m.LoadStudioPage }))
);
const ChartsStudioPage = lazy(() =>
  import('@/pages/scripts/ChartsStudioPage').then((m) => ({ default: m.ChartsStudioPage }))
);
const ScriptRunPage = lazy(() => import('@/pages/runs/ScriptRunPage').then((m) => ({ default: m.ScriptRunPage })));
const RunsListPage = lazy(() => import('@/pages/runs/RunsListPage').then((m) => ({ default: m.RunsListPage })));
const RunsComparePage = lazy(() =>
  import('@/pages/runs/RunsComparePage').then((m) => ({ default: m.RunsComparePage }))
);
const RunDetailPage = lazy(() => import('@/pages/runs/RunDetailPage').then((m) => ({ default: m.RunDetailPage })));
const SchedulePage = lazy(() => import('@/pages/SchedulePage').then((m) => ({ default: m.SchedulePage })));
const SandboxPage = lazy(() => import('@/pages/SandboxPage').then((m) => ({ default: m.SandboxPage })));
const GitReposPage = lazy(() => import('@/pages/GitReposPage').then((m) => ({ default: m.GitReposPage })));
const GeneratorsListPage = lazy(() =>
  import('@/pages/generators/GeneratorsListPage').then((m) => ({ default: m.GeneratorsListPage }))
);
const GeneratorDetailPage = lazy(() =>
  import('@/pages/generators/GeneratorDetailPage').then((m) => ({ default: m.GeneratorDetailPage }))
);
const DeploymentsPage = lazy(() =>
  import('@/pages/deployments/DeploymentsPage').then((m) => ({ default: m.DeploymentsPage }))
);
const DeploymentDetailPage = lazy(() =>
  import('@/pages/deployments/DeploymentDetailPage').then((m) => ({ default: m.DeploymentDetailPage }))
);
const TuningPage = lazy(() => import('@/pages/TuningPage').then((m) => ({ default: m.TuningPage })));
const SecretsPage = lazy(() => import('@/pages/admin/SecretsPage').then((m) => ({ default: m.SecretsPage })));
const DistributionsPage = lazy(() =>
  import('@/pages/admin/DistributionsPage').then((m) => ({ default: m.DistributionsPage }))
);
const SshCredentialsPage = lazy(() =>
  import('@/pages/admin/SshCredentialsPage').then((m) => ({ default: m.SshCredentialsPage }))
);
const UsersPage = lazy(() => import('@/pages/admin/UsersPage').then((m) => ({ default: m.UsersPage })));
const SettingsPage = lazy(() => import('@/pages/admin/SettingsPage').then((m) => ({ default: m.SettingsPage })));
const AuditPage = lazy(() => import('@/pages/admin/AuditPage').then((m) => ({ default: m.AuditPage })));
const McpPage = lazy(() => import('@/pages/McpPage').then((m) => ({ default: m.McpPage })));

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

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

function AuthenticatedRoutes() {
  const { loading, authenticated } = useAuth();

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-[#0b1120]">
        <Spinner label="Проверка сессии…" />
      </div>
    );
  }

  if (!authenticated) {
    return (
      <Suspense
        fallback={
          <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-[#0b1120]">
            <Spinner label="Загрузка…" />
          </div>
        }
      >
        <LoginPage />
      </Suspense>
    );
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
          <Route path="secrets" element={<SecretsPage />} />

          {/* Генераторы и операции */}
          <Route path="generators" element={<GeneratorsListPage />} />
          <Route path="generators/:id" element={<GeneratorDetailPage />} />
          <Route path="deployments" element={<DeploymentsPage />} />
          <Route path="deployments/:id" element={<DeploymentDetailPage />} />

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
    </ThemeProvider>
  );
}
