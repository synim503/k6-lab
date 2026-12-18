import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { apiFetch } from '@/lib/api';
import { useAuth } from '@/context/AuthContext';
import { useConfirm } from '@/components/ui/ConfirmContext';
import { Badge, Button, Card, CardBody, CardHeader, Input, Spinner } from '@/components/ui/primitives';
import {
  ArrowLeft,
  Bot,
  Check,
  Copy,
  Download,
  Eye,
  KeyRound,
  Lock,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
} from 'lucide-react';

interface TokenDto {
  id: number;
  userId: number;
  username: string;
  userRole: string;
  name: string;
  tokenPrefix: string;
  maxRole: 'VIEWER' | 'USER' | 'ADMIN';
  effectiveRole: 'VIEWER' | 'USER' | 'ADMIN';
  expiresAt?: string | null;
  lastUsedAt?: string | null;
  lastUsedIp?: string | null;
  revokedAt?: string | null;
  createdAt: string;
  active: boolean;
}

interface McpToolDto {
  name: string;
  category: 'analytics' | 'runs' | 'constructor' | 'infra' | string;
  title: string;
  description: string;
  minRole: 'VIEWER' | 'USER' | 'ADMIN';
  readOnly: boolean;
  destructive: boolean;
  available: boolean;
  inputSchema: {
    properties?: Record<string, { type?: string; description?: string; enum?: string[] }>;
    required?: string[];
  };
  exampleArgs?: Record<string, unknown>;
}

interface McpInfoResponse {
  serverName: string;
  version: string;
  protocolVersion: string;
  streamableHttpUrl: string;
  sseUrl: string;
  httpsEnabled?: boolean;
  httpsActive?: boolean;
  httpsPort?: number;
  httpsStreamableUrl?: string;
  httpsSseUrl?: string;
  httpsAppUrl?: string;
  rootCaDownloadUrl?: string;
  tlsDnsSans?: string[];
  tlsIpSans?: string[];
  username: string;
  userRole: 'VIEWER' | 'USER' | 'ADMIN';
  allowedTokenRoles: ('VIEWER' | 'USER' | 'ADMIN')[];
  tokens: TokenDto[];
  tools: McpToolDto[];
  prompts: { name: string; title: string; description: string }[];
  resources: { uri: string; name: string; description: string; mimeType: string }[];
}

const ROLE_LABELS: Record<string, string> = {
  VIEWER: 'VIEWER · Только чтение и аналитика',
  USER: 'USER · Инженер НТ (запуски, скрипты, отчёты)',
  ADMIN: 'ADMIN · Полный доступ + инфраструктура',
};

const CATEGORY_META: Record<string, { label: string }> = {
  all: { label: 'Все инструменты' },
  analytics: { label: 'Аналитика и отчёты' },
  runs: { label: 'Управление запусками' },
  constructor: { label: 'Конструктор тестов' },
  infra: { label: 'Инфраструктура' },
};

function roleBadgeVariant(role: string) {
  if (role === 'ADMIN') return 'danger' as const;
  if (role === 'USER') return 'info' as const;
  return 'default' as const;
}

function fmtDateTime(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function McpPage() {
  const { isAdmin } = useAuth();
  const confirm = useConfirm();
  const qc = useQueryClient();

  const [showAllUsersTokens, setShowAllUsersTokens] = useState(false);
  const [tokenName, setTokenName] = useState('');
  const [tokenRole, setTokenRole] = useState<'VIEWER' | 'USER' | 'ADMIN'>('USER');
  const [expiresDays, setExpiresDays] = useState<string>('90');
  const [freshRawToken, setFreshRawToken] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [preferHttps, setPreferHttps] = useState<boolean>(true);

  const [clientTab, setClientTab] = useState<'antigravity' | 'cursor' | 'claude' | 'sse' | 'curl'>('antigravity');
  const [toolCategory, setToolCategory] = useState<string>('all');
  const [toolSearch, setToolSearch] = useState('');
  const [selectedToolName, setSelectedToolName] = useState<string>('k6lab_overview');
  const [playgroundArgsText, setPlaygroundArgsText] = useState<string>('{}');
  const [playgroundResult, setPlaygroundResult] = useState<{
    tool: string;
    elapsedMs: number;
    text: string;
    error?: boolean;
    structured?: Record<string, unknown> | null;
  } | null>(null);

  const { data, isLoading, error, refetch, isFetching } = useQuery<McpInfoResponse>({
    queryKey: ['mcp-info', showAllUsersTokens],
    queryFn: () => apiFetch<McpInfoResponse>(`/api/v1/mcp/info?allTokens=${showAllUsersTokens}`),
  });

  useEffect(() => {
    if (data?.allowedTokenRoles?.length) {
      const defRole = data.allowedTokenRoles.includes('USER')
        ? 'USER'
        : data.allowedTokenRoles[data.allowedTokenRoles.length - 1];
      setTokenRole(defRole);
    }
  }, [data?.allowedTokenRoles]);

  const selectedTool = useMemo(
    () => data?.tools?.find((t) => t.name === selectedToolName) || data?.tools?.[0] || null,
    [data?.tools, selectedToolName]
  );

  useEffect(() => {
    if (selectedTool) {
      setPlaygroundArgsText(JSON.stringify(selectedTool.exampleArgs || {}, null, 2));
      setPlaygroundResult(null);
    }
  }, [selectedTool?.name]);

  const copyText = async (key: string, text: string, msg = 'Скопировано в буфер обмена') => {
    let copied = false;
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        copied = true;
      } catch {
        copied = false;
      }
    }
    if (!copied) {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        copied = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch {
        copied = false;
      }
    }
    if (copied) {
      setCopiedKey(key);
      toast.success(msg);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2000);
    } else {
      toast.error('Не удалось скопировать текст');
    }
  };

  const createTokenMut = useMutation({
    mutationFn: () =>
      apiFetch<{ ok: boolean; token: TokenDto; rawToken: string }>('/api/v1/mcp/tokens', {
        method: 'POST',
        body: {
          name: tokenName.trim(),
          maxRole: tokenRole,
          expiresInDays: Number(expiresDays) > 0 ? Number(expiresDays) : null,
        },
      }),
    onSuccess: (res) => {
      setFreshRawToken(res.rawToken);
      setTokenName('');
      toast.success('API-токен выпущен — скопируйте его, повторно секрет не отображается');
      qc.invalidateQueries({ queryKey: ['mcp-info'] });
    },
    onError: (err: any) => toast.error(err?.message || 'Не удалось создать токен'),
  });

  const revokeTokenMut = useMutation({
    mutationFn: (id: number) =>
      apiFetch<{ ok: boolean }>(`/api/v1/mcp/tokens/${id}/revoke`, {
        method: 'POST',
      }),
    onSuccess: () => {
      toast.success('API-токен отозван');
      qc.invalidateQueries({ queryKey: ['mcp-info'] });
    },
    onError: (err: any) => toast.error(err?.message || 'Не удалось отозвать токен'),
  });

  const playgroundMut = useMutation({
    mutationFn: async ({ toolName, argsText }: { toolName: string; argsText: string }) => {
      if (!toolName) throw new Error('Выберите инструмент');
      let parsed: unknown = {};
      const trimmed = argsText.trim();
      if (trimmed) {
        try {
          parsed = JSON.parse(trimmed);
        } catch (e: any) {
          throw new Error('Некорректный JSON аргументов: ' + (e?.message || 'ошибка синтаксиса'));
        }
      }
      return apiFetch<{
        ok: boolean;
        isError?: boolean;
        tool: string;
        elapsedMs: number;
        text: string;
        structured?: Record<string, unknown> | null;
      }>('/api/v1/mcp/playground', {
        method: 'POST',
        body: {
          tool: toolName,
          arguments: parsed,
        },
      });
    },
    onSuccess: (res, vars) => {
      if (selectedTool?.name && selectedTool.name !== vars.toolName) return;
      const toolReportedFailure =
        Boolean(res.isError) ||
        Boolean(res.structured && typeof res.structured === 'object' && 'ok' in res.structured && res.structured.ok === false);
      setPlaygroundResult({
        tool: res.tool || vars.toolName,
        elapsedMs: res.elapsedMs,
        text: res.text,
        error: toolReportedFailure,
        structured: res.structured || null,
      });
    },
    onError: (err: any, vars) => {
      if (!selectedTool?.name || selectedTool.name === vars.toolName) {
        setPlaygroundResult({
          tool: vars.toolName,
          elapsedMs: 0,
          text: err?.message || 'Ошибка вызова инструмента',
          error: true,
        });
      }
      toast.error(`${vars.toolName}: ${err?.message || 'Ошибка вызова инструмента'}`);
    },
  });

  const filteredTools = useMemo(() => {
    const all = data?.tools || [];
    const q = toolSearch.trim().toLowerCase();
    return all.filter((t) => {
      if (toolCategory !== 'all' && t.category !== toolCategory) return false;
      if (!q) return true;
      return (
        t.name.toLowerCase().includes(q) ||
        t.title.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q)
      );
    });
  }, [data?.tools, toolCategory, toolSearch]);

  const categoryCounts = useMemo(() => {
    const counts: Record<string, number> = { all: data?.tools?.length || 0 };
    for (const t of data?.tools || []) {
      counts[t.category] = (counts[t.category] || 0) + 1;
    }
    return counts;
  }, [data?.tools]);

  if (error) {
    return (
      <Card className="p-6 max-w-xl mx-auto mt-6 space-y-4">
        <div className="space-y-1">
          <div className="text-base font-semibold text-rose-700">
            Не удалось загрузить параметры MCP и API-токенов
          </div>
          <div className="text-xs text-slate-600">{(error as Error)?.message || String(error)}</div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" loading={isFetching} onClick={() => void refetch()}>
            <RefreshCw className="h-3.5 w-3.5" />
            Повторить
          </Button>
          <Link to="/">
            <Button variant="outline" size="sm">
              <ArrowLeft className="h-3.5 w-3.5" />
              На главную
            </Button>
          </Link>
        </div>
      </Card>
    );
  }

  if (isLoading || !data) {
    return <Spinner label="Загрузка параметров встроенного MCP-сервера…" />;
  }

  const hasHttpsEndpoint = !!data.httpsActive && !!data.httpsStreamableUrl;
  const useHttps = hasHttpsEndpoint && preferHttps;
  const httpUrl = useHttps
    ? data.httpsStreamableUrl!
    : data.streamableHttpUrl || `${window.location.origin}/mcp`;
  const sseUrl = useHttps
    ? data.httpsSseUrl || data.httpsStreamableUrl!.replace(/\/mcp$/, '/mcp/sse')
    : data.sseUrl || `${window.location.origin}/mcp/sse`;
  const curlTlsFlag = useHttps ? '--cacert k6-lab-root-ca.crt ' : '';
  const tokenPlaceholder = freshRawToken || 'k6lab_<ВАШ_API_ТОКЕН>';
  const availableCount = data.tools.filter((t) => t.available).length;

  const clientSnippets: Record<typeof clientTab, { title: string; hint: string; code: string }> = {
    antigravity: {
      title: 'Antigravity (~/.gemini/config/mcp_config.json)',
      hint: 'Подключение по современному транспорту Streamable HTTP (/mcp) с заголовком Authorization.',
      code: JSON.stringify(
        {
          mcpServers: {
            'k6-lab': {
              serverUrl: httpUrl,
              headers: {
                Authorization: `Bearer ${tokenPlaceholder}`,
              },
            },
          },
        },
        null,
        2
      ),
    },
    cursor: {
      title: 'Cursor / Windsurf (.cursor/mcp.json)',
      hint: 'Положите файл в корень проекта (.cursor/mcp.json) или в глобальные настройки MCP в IDE.',
      code: JSON.stringify(
        {
          mcpServers: {
            'k6-lab': {
              url: httpUrl,
              headers: {
                Authorization: `Bearer ${tokenPlaceholder}`,
              },
            },
          },
        },
        null,
        2
      ),
    },
    claude: {
      title: 'Claude Code CLI / VS Code',
      hint: 'Выполните команду в терминале для глобальной регистрации (-s user) удалённого HTTP MCP-сервера k6-lab.',
      code: `claude mcp add -s user --transport http k6-lab "${httpUrl}" --header "Authorization: Bearer ${tokenPlaceholder}"`,
    },
    sse: {
      title: 'Continue / клиенты HTTP+SSE (2024-11-05)',
      hint: 'Для клиентов, использующих классический двухканальный транспорт SSE (/mcp/sse).',
      code: JSON.stringify(
        {
          mcpServers: {
            'k6-lab': {
              transport: 'sse',
              url: sseUrl,
              headers: {
                Authorization: `Bearer ${tokenPlaceholder}`,
              },
            },
          },
        },
        null,
        2
      ),
    },
    curl: {
      title: 'Быстрая проверка из терминала (cURL)',
      hint: useHttps
        ? 'Скачайте k6-lab-root-ca.crt (или используйте -k для пропуска проверки самоподписанного CA).'
        : 'Прямой JSON-RPC 2.0 запрос списка доступных инструментов или сводки стенда.',
      code: `curl -sS ${curlTlsFlag}-X POST "${httpUrl}" \\\n  -H "Authorization: Bearer ${tokenPlaceholder}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"k6lab_overview","arguments":{}}}'`,
    },
  };

  const activeSnippet = clientSnippets[clientTab];

  return (
    <div className="space-y-4">
      {/* Шапка раздела */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <span className="inline-flex h-10 w-10 items-center justify-center rounded-xl bg-indigo-50 text-indigo-600 ring-1 ring-inset ring-indigo-100 dark:bg-indigo-500/15 dark:text-indigo-300 dark:ring-indigo-400/30 shrink-0">
            <Bot className="h-5 w-5" />
          </span>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">Встроенный MCP-сервер и API-токены</h1>
              <Badge variant="success">Встроен в k6-lab</Badge>
              <Badge variant="info">MCP {data.protocolVersion}</Badge>
              {hasHttpsEndpoint && (
                <Badge variant="success">
                  <ShieldCheck className="h-3 w-3" />
                  HTTPS :{data.httpsPort}
                </Badge>
              )}
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Прямое подключение ИИ-агентов и IDE к скриптам, песочнице k6, запускам, SLA ступеней, PromQL-источникам и отчётам без внешних прокси.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          {hasHttpsEndpoint && (
            <div className="inline-flex items-center rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 p-0.5">
              <button
                type="button"
                onClick={() => setPreferHttps(true)}
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer transition-colors ${
                  useHttps
                    ? 'bg-emerald-600 text-white'
                    : 'text-slate-600 dark:text-slate-300 hover:text-slate-900'
                }`}
              >
                <Lock className="h-3 w-3" />
                HTTPS (:{data.httpsPort})
              </button>
              <button
                type="button"
                onClick={() => setPreferHttps(false)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer transition-colors ${
                  !useHttps
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-600 dark:text-slate-300 hover:text-slate-900'
                }`}
              >
                HTTP
              </button>
            </div>
          )}
          {data.rootCaDownloadUrl && (
            <a
              href={data.rootCaDownloadUrl}
              download="k6-lab-root-ca.crt"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700"
              title="Скачать автосгенерированный корневой сертификат CA сервера"
            >
              <Download className="h-3.5 w-3.5" />
              Root CA (.crt)
            </a>
          )}
          {isAdmin && (
            <Link
              to="/settings?tab=https"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700"
              title="Управление SAN и перевыпуск сертификата сервера"
            >
              <Settings className="h-3.5 w-3.5" />
              Сертификаты HTTPS
            </Link>
          )}
          <Badge variant={roleBadgeVariant(data.userRole)}>
            Ваша роль: {data.userRole} ({availableCount}/{data.tools.length} инстр.)
          </Badge>
        </div>
      </div>

      {/* Адреса встроенного MCP-сервера */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <Card className="p-3.5 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-indigo-600 dark:text-indigo-400">
              Streamable HTTP (рекомендуется)
            </div>
            <div className="font-mono text-xs text-slate-900 dark:text-slate-100 truncate mt-0.5">{httpUrl}</div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              Единая точка `POST /mcp` · Antigravity, Cursor, Claude Code, MCP SDK
            </div>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void copyText('http-url', httpUrl, 'URL Streamable HTTP скопирован')}
          >
            {copiedKey === 'http-url' ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
            Копировать
          </Button>
        </Card>

        <Card className="p-3.5 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
              HTTP + SSE (совместимость 2024-11-05)
            </div>
            <div className="font-mono text-xs text-slate-900 dark:text-slate-100 truncate mt-0.5">{sseUrl}</div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              Поток `GET /mcp/sse` + `POST /mcp/messages` · также токен подходит к REST `/api/v1/**`
            </div>
          </div>
          <Button variant="outline" size="sm" onClick={() => void copyText('sse-url', sseUrl, 'URL SSE скопирован')}>
            {copiedKey === 'sse-url' ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
            Копировать
          </Button>
        </Card>
      </div>

      {/* Блок 1: Выпуск и управление API-токенами */}
      <Card>
        <CardHeader>
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
            <span className="text-sm font-semibold">Персональные API-токены</span>
            <Badge variant="default">{data.tokens.filter((t) => t.active).length} активных</Badge>
          </div>
          {isAdmin && (
            <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={showAllUsersTokens}
                onChange={(e) => setShowAllUsersTokens(e.target.checked)}
              />
              <span>Показать токены всех пользователей</span>
            </label>
          )}
        </CardHeader>
        <CardBody className="space-y-3.5">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!tokenName.trim()) {
                toast.error('Укажите название токена (например, Antigravity или Cursor)');
                return;
              }
              createTokenMut.mutate();
            }}
            className="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-end"
          >
            <div className="md:col-span-5">
              <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                Название токена (клиент / назначение)
              </label>
              <Input
                value={tokenName}
                onChange={(e) => setTokenName(e.target.value)}
                placeholder="Например: Antigravity IDE, Аналитик SLA, CI-пайплайн"
                maxLength={120}
              />
            </div>
            <div className="md:col-span-4">
              <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                Предел прав токена
              </label>
              <select
                value={tokenRole}
                onChange={(e) => setTokenRole(e.target.value as 'VIEWER' | 'USER' | 'ADMIN')}
                className="h-9 w-full rounded-lg border border-slate-300 dark:border-[#344262] bg-white dark:bg-[#0f1626] px-2.5 text-xs text-slate-900 dark:text-slate-100"
              >
                {data.allowedTokenRoles.map((r) => (
                  <option key={r} value={r}>
                    {ROLE_LABELS[r] || r}
                  </option>
                ))}
              </select>
            </div>
            <div className="md:col-span-2">
              <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                Срок действия
              </label>
              <select
                value={expiresDays}
                onChange={(e) => setExpiresDays(e.target.value)}
                className="h-9 w-full rounded-lg border border-slate-300 dark:border-[#344262] bg-white dark:bg-[#0f1626] px-2.5 text-xs text-slate-900 dark:text-slate-100"
              >
                <option value="7">7 дней</option>
                <option value="30">30 дней</option>
                <option value="90">90 дней</option>
                <option value="365">1 год</option>
                <option value="0">Бессрочно</option>
              </select>
            </div>
            <div className="md:col-span-1">
              <Button type="submit" className="w-full" loading={createTokenMut.isPending}>
                <Plus className="h-4 w-4" />
                Создать
              </Button>
            </div>
          </form>

          {freshRawToken && (
            <div className="rounded-xl border border-emerald-300 bg-emerald-50/90 dark:border-emerald-500/50 dark:bg-emerald-950/35 p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-emerald-950 dark:text-emerald-200 flex items-center gap-1.5">
                  <Sparkles className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                  Новый токен выпущен — сохраните его сейчас (в БД хранится только SHA-256 хеш, токен уже подставлен в примеры ниже)
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    variant="success"
                    size="xs"
                    onClick={() => void copyText('fresh-tok', freshRawToken, 'Секрет API-токена скопирован')}
                  >
                    {copiedKey === 'fresh-tok' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                    Скопировать токен
                  </Button>
                  <Button variant="ghost" size="xs" onClick={() => setFreshRawToken(null)}>
                    Скрыть
                  </Button>
                </div>
              </div>
              <code className="block rounded-lg bg-white dark:bg-[#0c1220] border border-emerald-200 dark:border-emerald-800 px-3 py-2 font-mono text-xs text-slate-900 dark:text-emerald-200 break-all select-all">
                {freshRawToken}
              </code>
            </div>
          )}

          <div className="overflow-x-auto border border-slate-200 dark:border-[#2a3652] rounded-lg">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 dark:bg-[#192235] text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-[#2a3652]">
                <tr>
                  <th className="px-3 py-2 text-left font-medium">Название</th>
                  <th className="px-3 py-2 text-left font-medium">Префикс</th>
                  {showAllUsersTokens && isAdmin && <th className="px-3 py-2 text-left font-medium">Владелец</th>}
                  <th className="px-3 py-2 text-left font-medium">Права</th>
                  <th className="px-3 py-2 text-left font-medium">Создан / Истекает</th>
                  <th className="px-3 py-2 text-left font-medium">Последний вызов</th>
                  <th className="px-3 py-2 text-left font-medium">Статус</th>
                  <th className="px-3 py-2 text-right font-medium">Действия</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-[#232e47]">
                {data.tokens.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="px-3 py-4 text-center text-slate-400">
                      У вас пока нет выпущенных API-токенов. Создайте токен выше для подключения ИИ-агента.
                    </td>
                  </tr>
                ) : (
                  data.tokens.map((t) => (
                    <tr key={t.id} className={!t.active ? 'opacity-55' : 'hover:bg-slate-50/70 dark:hover:bg-[#192236]/50'}>
                      <td className="px-3 py-2 font-semibold text-slate-900 dark:text-slate-100">{t.name}</td>
                      <td className="px-3 py-2 font-mono text-slate-600 dark:text-slate-300">{t.tokenPrefix}…</td>
                      {showAllUsersTokens && isAdmin && (
                        <td className="px-3 py-2 font-medium">{t.username}</td>
                      )}
                      <td className="px-3 py-2">
                        <Badge variant={roleBadgeVariant(t.effectiveRole)}>{t.effectiveRole}</Badge>
                      </td>
                      <td className="px-3 py-2 text-slate-500">
                        <div>{fmtDateTime(t.createdAt)}</div>
                        <div className="text-[11px]">
                          {t.expiresAt ? `до ${fmtDateTime(t.expiresAt)}` : 'бессрочный'}
                        </div>
                      </td>
                      <td className="px-3 py-2 text-slate-500">
                        {t.lastUsedAt ? (
                          <>
                            <div>{fmtDateTime(t.lastUsedAt)}</div>
                            {t.lastUsedIp && <div className="font-mono text-[10px]">{t.lastUsedIp}</div>}
                          </>
                        ) : (
                          'ещё не использовался'
                        )}
                      </td>
                      <td className="px-3 py-2">
                        {t.revokedAt ? (
                          <Badge variant="default">отозван</Badge>
                        ) : t.active ? (
                          <Badge variant="success">активен</Badge>
                        ) : (
                          <Badge variant="warning">истёк</Badge>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right">
                        {!t.revokedAt && (
                          <Button
                            variant="ghost"
                            size="xs"
                            loading={revokeTokenMut.isPending && revokeTokenMut.variables === t.id}
                            className="text-rose-600 hover:text-rose-700"
                            onClick={async () => {
                              const ok = await confirm({
                                title: 'Отозвать API-токен?',
                                message: `Токен «${t.name}» (${t.tokenPrefix}…) немедленно перестанет работать во всех подключённых MCP-клиентах.`,
                                confirmText: 'Отозвать',
                                variant: 'danger',
                              });
                              if (ok) revokeTokenMut.mutate(t.id);
                            }}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            Отозвать
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </CardBody>
      </Card>

      {/* Блок 2: Готовые конфиги подключения для агентов */}
      <Card>
        <CardHeader className="flex-wrap">
          <div className="flex items-center gap-2">
            <Terminal className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
            <span className="text-sm font-semibold">Быстрое подключение клиента</span>
          </div>
          <div className="inline-flex flex-wrap rounded-lg border border-slate-200 dark:border-[#2e3b59] bg-slate-100/80 dark:bg-[#111726] p-0.5 gap-0.5">
            {(
              [
                ['antigravity', 'Antigravity'],
                ['cursor', 'Cursor / Windsurf'],
                ['claude', 'Claude Code'],
                ['sse', 'Continue (SSE)'],
                ['curl', 'cURL'],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                onClick={() => setClientTab(k)}
                className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer transition-colors ${
                  clientTab === k
                    ? 'bg-indigo-600 text-white shadow-2xs'
                    : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </CardHeader>
        <CardBody className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">{activeSnippet.title}</div>
              <div className="text-[11px] text-slate-500">{activeSnippet.hint}</div>
            </div>
            <Button
              variant="outline"
              size="xs"
              onClick={() => void copyText(`snip-${clientTab}`, activeSnippet.code, 'Конфигурация скопирована')}
            >
              {copiedKey === `snip-${clientTab}` ? (
                <Check className="h-3.5 w-3.5 text-emerald-600" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              Копировать конфиг
            </Button>
          </div>
          <pre className="rounded-xl bg-slate-950 text-slate-100 p-3.5 text-xs font-mono overflow-x-auto leading-relaxed">
            {activeSnippet.code}
          </pre>
        </CardBody>
      </Card>

      {/* Блок 3: Каталог 27 MCP-инструментов + живая песочница проверки */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
        {/* Левая колонка: список инструментов */}
        <Card className="xl:col-span-7 overflow-hidden">
          <CardHeader className="flex-wrap gap-2">
            <div className="flex flex-wrap items-center gap-1">
              {Object.entries(CATEGORY_META).map(([catKey, meta]) => (
                <button
                  key={catKey}
                  type="button"
                  onClick={() => setToolCategory(catKey)}
                  className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer transition-colors ${
                    toolCategory === catKey
                      ? 'bg-indigo-600 text-white'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-[#222d44]'
                  }`}
                >
                  {meta.label}{' '}
                  <span className="opacity-75 font-mono text-[10px]">({categoryCounts[catKey] || 0})</span>
                </button>
              ))}
            </div>
            <div className="relative w-full sm:w-56 ml-auto">
              <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <Input
                value={toolSearch}
                onChange={(e) => setToolSearch(e.target.value)}
                placeholder="Поиск инструмента…"
                className="h-8 pl-8 text-xs"
              />
            </div>
          </CardHeader>

          <div className="divide-y divide-slate-100 dark:divide-[#232e47] max-h-[640px] overflow-y-auto">
            {filteredTools.map((tool) => {
              const isSelected = selectedTool?.name === tool.name;
              return (
                <div
                  key={tool.name}
                  onClick={() => setSelectedToolName(tool.name)}
                  className={`p-3 cursor-pointer transition-colors ${
                    isSelected
                      ? 'bg-indigo-50/85 dark:bg-indigo-950/35 border-l-4 border-l-indigo-600'
                      : 'hover:bg-slate-50/80 dark:hover:bg-[#192236]/50'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <code className="font-mono text-xs font-bold text-indigo-700 dark:text-indigo-300">
                        {tool.name}
                      </code>
                      <span className="text-xs font-medium text-slate-800 dark:text-slate-200">— {tool.title}</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {tool.readOnly ? (
                        <Badge variant="default">
                          <Eye className="h-3 w-3 mr-0.5 inline" />
                          чтение
                        </Badge>
                      ) : tool.destructive ? (
                        <Badge variant="warning">управление</Badge>
                      ) : (
                        <Badge variant="info">запись</Badge>
                      )}
                      <Badge variant={roleBadgeVariant(tool.minRole)}>{tool.minRole}+</Badge>
                      {!tool.available && (
                        <span title="Недоступно для вашей текущей роли">
                          <Lock className="h-3.5 w-3.5 text-slate-400" />
                        </span>
                      )}
                    </div>
                  </div>
                  <p className="text-xs text-slate-600 dark:text-slate-400 mt-1 leading-relaxed">{tool.description}</p>
                </div>
              );
            })}
          </div>
        </Card>

        {/* Правая колонка: Интерактивная проверка выбранного MCP-инструмента */}
        <Card className="xl:col-span-5 sticky top-18">
          <CardHeader>
            <div className="min-w-0">
              <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                <Play className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
                <span className="truncate">Проверка инструмента: {selectedTool?.name}</span>
              </div>
              <div className="text-[11px] text-slate-500 truncate mt-0.5">{selectedTool?.title}</div>
            </div>
            {selectedTool && (
              <Button
                variant="primary"
                size="sm"
                disabled={!selectedTool.available}
                loading={playgroundMut.isPending}
                onClick={() => playgroundMut.mutate({ toolName: selectedTool.name, argsText: playgroundArgsText })}
              >
                <Play className="h-3.5 w-3.5 fill-current" />
                Выполнить
              </Button>
            )}
          </CardHeader>

          {selectedTool && (
            <CardBody className="space-y-3">
              {!selectedTool.available && (
                <div className="rounded-lg border border-amber-300 bg-amber-50 dark:border-amber-700 dark:bg-amber-950/35 px-3 py-2 text-xs text-amber-900 dark:text-amber-200 flex items-center gap-2">
                  <ShieldAlert className="h-4 w-4 shrink-0" />
                  <span>Для вызова этого инструмента требуется роль {selectedTool.minRole}.</span>
                </div>
              )}

              {/* Схема параметров */}
              {selectedTool.inputSchema?.properties &&
                Object.keys(selectedTool.inputSchema.properties).length > 0 && (
                  <div className="space-y-1">
                    <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">Параметры схемы:</div>
                    <div className="rounded-lg border border-slate-200 dark:border-[#2a3652] bg-slate-50/70 dark:bg-[#101624] p-2.5 max-h-40 overflow-y-auto space-y-1.5 text-[11px]">
                      {Object.entries(selectedTool.inputSchema.properties).map(([pName, pMeta]) => {
                        const isReq = selectedTool.inputSchema.required?.includes(pName);
                        return (
                          <div key={pName} className="leading-snug">
                            <code className="font-mono font-semibold text-indigo-700 dark:text-indigo-300">
                              {pName}
                            </code>
                            <span className="text-slate-400 font-mono"> ({pMeta.type || 'object'})</span>
                            {isReq && <span className="text-rose-600 font-semibold ml-1">*</span>}
                            {pMeta.description && (
                              <span className="text-slate-600 dark:text-slate-400"> — {pMeta.description}</span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                    Аргументы вызова (JSON)
                  </label>
                  <button
                    type="button"
                    onClick={() =>
                      setPlaygroundArgsText(JSON.stringify(selectedTool.exampleArgs || {}, null, 2))
                    }
                    className="text-[11px] text-indigo-600 hover:underline cursor-pointer"
                  >
                    Сбросить пример
                  </button>
                </div>
                <textarea
                  rows={5}
                  value={playgroundArgsText}
                  onChange={(e) => setPlaygroundArgsText(e.target.value)}
                  spellCheck={false}
                  className="w-full rounded-lg border border-slate-300 dark:border-[#344262] bg-white dark:bg-[#0c1220] p-2.5 font-mono text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                />
              </div>

              {playgroundResult && (
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                    <span className="font-semibold text-slate-600 dark:text-slate-300">
                      Ответ `{playgroundResult.tool}`
                      {playgroundResult.elapsedMs > 0 ? ` · ${playgroundResult.elapsedMs} мс` : ''}
                    </span>
                    <div className="flex items-center gap-2.5">
                      {!playgroundResult.error &&
                        playgroundResult.structured &&
                        typeof playgroundResult.structured.fileName === 'string' &&
                        (typeof playgroundResult.structured.contentBase64 === 'string' ||
                          typeof playgroundResult.structured.content === 'string' ||
                          typeof playgroundResult.structured.downloadPath === 'string') && (
                          <button
                            type="button"
                            onClick={() => {
                              const st = playgroundResult.structured!;
                              const fname = String(st.fileName || 'report');
                              const mime = String(st.mimeType || 'application/octet-stream');
                              if (typeof st.contentBase64 === 'string') {
                                const bin = atob(st.contentBase64);
                                const bytes = new Uint8Array(bin.length);
                                for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
                                const blob = new Blob([bytes], { type: mime });
                                const url = URL.createObjectURL(blob);
                                const a = document.createElement('a');
                                a.href = url;
                                a.download = fname;
                                document.body.appendChild(a);
                                a.click();
                                a.remove();
                                URL.revokeObjectURL(url);
                              } else if (typeof st.content === 'string') {
                                const blob = new Blob([st.content], { type: mime });
                                const url = URL.createObjectURL(blob);
                                const a = document.createElement('a');
                                a.href = url;
                                a.download = fname;
                                document.body.appendChild(a);
                                a.click();
                                a.remove();
                                URL.revokeObjectURL(url);
                              } else if (typeof st.downloadPath === 'string') {
                                window.open(st.downloadPath, '_blank', 'noopener,noreferrer');
                              }
                            }}
                            className="inline-flex items-center gap-1 font-semibold text-emerald-600 dark:text-emerald-400 hover:underline cursor-pointer"
                          >
                            <Download className="h-3.5 w-3.5" />
                            Скачать файл
                          </button>
                        )}
                      <button
                        type="button"
                        onClick={() => void copyText('pg-out', playgroundResult.text, 'Ответ скопирован')}
                        className="text-indigo-600 hover:underline cursor-pointer"
                      >
                        Копировать ответ
                      </button>
                    </div>
                  </div>
                  <pre
                    className={`rounded-xl p-3 text-xs font-mono overflow-auto max-h-80 leading-relaxed ${
                      playgroundResult.error
                        ? 'bg-rose-950 text-rose-200 border border-rose-700'
                        : 'bg-slate-950 text-emerald-200'
                    }`}
                  >
                    {playgroundResult.text}
                  </pre>
                </div>
              )}
            </CardBody>
          )}
        </Card>
      </div>
    </div>
  );
}
