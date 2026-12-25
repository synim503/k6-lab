import { memo, useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { apiFetch } from '@/lib/api';
import { copyToClipboard, fmtBytes } from '@/lib/utils';
import { useAuth } from '@/context/AuthContext';
import { useConfirm } from '@/components/ui/ConfirmContext';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  Input,
  PageHeader,
  SegmentedControl,
  Select,
  Spinner,
  Switch,
  Textarea,
} from '@/components/ui/primitives';
import {
  AlertCircle,
  ArrowLeft,
  Braces,
  Check,
  Copy,
  Download,
  Lock,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings,
  ShieldAlert,
  Terminal,
  Trash2,
  X,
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

type ClientSnippetTab = 'cursor' | 'claude' | 'vscode' | 'antigravity' | 'curl';

const MAX_PLAYGROUND_PREVIEW_CHARS = 64 * 1024; // 64 КБ

const ROLE_LABELS: Record<string, string> = {
  VIEWER: 'VIEWER · Только чтение и аналитика',
  USER: 'USER · Запуски, скрипты, отчёты',
  ADMIN: 'ADMIN · Полный доступ + инфраструктура',
};

const CATEGORY_META: Record<string, string> = {
  all: 'Все',
  analytics: 'Аналитика',
  runs: 'Запуски',
  constructor: 'Конструктор',
  infra: 'Инфра',
};

function roleBadgeVariant(role: string) {
  if (role === 'ADMIN') return 'danger' as const;
  if (role === 'USER') return 'info' as const;
  return 'neutral' as const;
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

function triggerBlobDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const McpToolRow = memo(function McpToolRow({
  tool,
  isSelected,
  onSelect,
}: {
  tool: McpToolDto;
  isSelected: boolean;
  onSelect: (name: string) => void;
}) {
  return (
    <tr
      onClick={() => onSelect(tool.name)}
      className={`cv-row cursor-pointer transition-colors ${
        isSelected
          ? 'bg-indigo-50/80 dark:bg-indigo-500/15'
          : 'hover:bg-slate-50/70 dark:hover:bg-[#161f33]/70'
      }`}
    >
      <td className="px-3.5 py-2.5 whitespace-nowrap align-top">
        <code className="font-mono text-xs font-semibold text-indigo-700 dark:text-indigo-300">
          {tool.name}
        </code>
      </td>
      <td className="px-3 py-2.5 align-top max-w-md">
        <div
          className="truncate text-slate-800 dark:text-slate-200 font-medium"
          title={`${tool.title} — ${tool.description}`}
        >
          {tool.title}
        </div>
        <div
          className="truncate text-[11px] text-slate-500 dark:text-slate-400"
          title={tool.description}
        >
          {tool.description}
        </div>
      </td>
      <td className="px-3 py-2.5 whitespace-nowrap align-top">
        {tool.readOnly ? (
          <Badge variant="neutral">чтение</Badge>
        ) : tool.destructive ? (
          <Badge variant="warning">управление</Badge>
        ) : (
          <Badge variant="info">запись</Badge>
        )}
      </td>
      <td className="px-3.5 py-2.5 text-right whitespace-nowrap align-top">
        <span className="inline-flex items-center gap-1">
          {!tool.available && (
            <span title="Недоступно для вашей текущей роли">
              <Lock className="h-3 w-3 text-slate-400" />
            </span>
          )}
          <Badge variant={roleBadgeVariant(tool.minRole)}>{tool.minRole}+</Badge>
        </span>
      </td>
    </tr>
  );
});

const McpPlaygroundCard = memo(function McpPlaygroundCard({
  selectedTool,
}: {
  selectedTool: McpToolDto | null;
}) {
  const [playgroundArgsText, setPlaygroundArgsText] = useState<string>('{}');
  const [playgroundResult, setPlaygroundResult] = useState<{
    tool: string;
    elapsedMs: number;
    text: string;
    error?: boolean;
    structured?: Record<string, unknown> | null;
  } | null>(null);
  const [showFullOutput, setShowFullOutput] = useState(false);
  const [copiedOut, setCopiedOut] = useState(false);
  const [downloadingFile, setDownloadingFile] = useState(false);

  useEffect(() => {
    if (selectedTool) {
      setPlaygroundArgsText(JSON.stringify(selectedTool.exampleArgs || {}, null, 2));
      setPlaygroundResult(null);
      setShowFullOutput(false);
    }
  }, [selectedTool?.name]);

  const playgroundJsonError = useMemo(() => {
    const trimmed = playgroundArgsText.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed !== null && (typeof parsed !== 'object' || Array.isArray(parsed))) {
        return 'Аргументы MCP должны быть JSON-объектом {...}';
      }
      return null;
    } catch {
      return 'Некорректный JSON аргументов — проверьте синтаксис';
    }
  }, [playgroundArgsText]);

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
        Boolean(
          res.structured &&
            typeof res.structured === 'object' &&
            'ok' in res.structured &&
            res.structured.ok === false
        );
      setShowFullOutput(false);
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
        setShowFullOutput(false);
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

  const handleCopyOutput = async () => {
    if (!playgroundResult?.text) return;
    const ok = await copyToClipboard(playgroundResult.text);
    if (ok) {
      setCopiedOut(true);
      toast.success('Ответ скопирован');
      setTimeout(() => setCopiedOut(false), 2000);
    } else {
      toast.error('Не удалось скопировать ответ');
    }
  };

  const handleDownloadStructuredFile = async () => {
    const st = playgroundResult?.structured;
    if (!st || downloadingFile) return;
    const fname = String(st.fileName || 'report');
    const mime = String(st.mimeType || 'application/octet-stream');
    setDownloadingFile(true);
    try {
      if (typeof st.contentBase64 === 'string') {
        const cleanB64 = st.contentBase64.replace(/\s+/g, '');
        const blob = await (await fetch(`data:${mime};base64,${cleanB64}`)).blob();
        triggerBlobDownload(blob, fname);
      } else if (typeof st.content === 'string') {
        const blob = new Blob([st.content], { type: mime });
        triggerBlobDownload(blob, fname);
      } else if (typeof st.downloadPath === 'string') {
        window.open(st.downloadPath, '_blank', 'noopener,noreferrer');
      }
    } catch {
      toast.error('Не удалось подготовить файл для скачивания');
    } finally {
      setDownloadingFile(false);
    }
  };

  const handleDownloadFullJson = () => {
    if (!playgroundResult?.text) return;
    const blob = new Blob([playgroundResult.text], { type: 'application/json;charset=utf-8' });
    triggerBlobDownload(blob, `${playgroundResult.tool || 'mcp-output'}-${Date.now()}.json`);
  };

  const fullResultText = playgroundResult?.text || '';
  const isLargeOutput = fullResultText.length > MAX_PLAYGROUND_PREVIEW_CHARS;
  const displayedResultText = useMemo(() => {
    if (!isLargeOutput || showFullOutput) return fullResultText;
    return `${fullResultText.slice(0, MAX_PLAYGROUND_PREVIEW_CHARS)}\n\n… [Предпросмотр ограничен 64 КБ из ${fmtBytes(fullResultText.length)}]`;
  }, [fullResultText, isLargeOutput, showFullOutput]);

  return (
    <Card className="xl:col-span-5 sticky top-18">
      <CardHeader>
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100">
            <span className="truncate font-mono">{selectedTool?.name || 'Песочница MCP'}</span>
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
            {selectedTool?.title}
          </div>
        </div>
        {selectedTool && (
          <Button
            variant="primary"
            size="sm"
            disabled={!selectedTool.available || !!playgroundJsonError}
            loading={playgroundMut.isPending}
            title="Выполнить вызов инструмента (Ctrl+Enter)"
            onClick={() => playgroundMut.mutate({ toolName: selectedTool.name, argsText: playgroundArgsText })}
          >
            <Play className="h-3.5 w-3.5 fill-current" />
            Выполнить
          </Button>
        )}
      </CardHeader>

      {selectedTool && (
        <CardBody className="space-y-3">
          <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
            {selectedTool.description}
          </p>

          {!selectedTool.available && (
            <div className="flex items-center gap-2 rounded-lg bg-amber-50/80 px-3 py-2 text-xs text-amber-900 ring-1 ring-inset ring-amber-200/80 dark:bg-amber-500/10 dark:text-amber-200 dark:ring-amber-400/25">
              <ShieldAlert className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <span>Требуется роль {selectedTool.minRole}.</span>
            </div>
          )}

          {selectedTool.inputSchema?.properties &&
            Object.keys(selectedTool.inputSchema.properties).length > 0 && (
              <div className="space-y-1">
                <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                  Схема аргументов
                </div>
                <div className="max-h-36 overflow-y-auto rounded-lg border border-slate-200/90 bg-slate-50 p-2.5 space-y-1 text-[11px] dark:border-[#243047] dark:bg-[#0b0f18]">
                  {Object.entries(selectedTool.inputSchema.properties).map(([pName, pMeta]) => {
                    const isReq = selectedTool.inputSchema.required?.includes(pName);
                    return (
                      <div key={pName} className="leading-snug">
                        <code className="font-mono font-semibold text-indigo-700 dark:text-indigo-300">
                          {pName}
                        </code>
                        <span className="text-slate-400 font-mono"> ({pMeta.type || 'object'})</span>
                        {isReq && <span className="text-rose-500 font-semibold ml-1">*</span>}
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
            <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
              <label className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                JSON аргументов{' '}
                <span className="font-normal text-slate-400 dark:text-slate-500">(Ctrl+Enter — выполнить)</span>
              </label>
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  disabled={!!playgroundJsonError}
                  onClick={() => {
                    try {
                      const parsed = JSON.parse(playgroundArgsText.trim() || '{}');
                      setPlaygroundArgsText(JSON.stringify(parsed, null, 2));
                    } catch {
                      // ignore if invalid
                    }
                  }}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500 hover:text-indigo-600 disabled:opacity-40 dark:text-slate-400 dark:hover:text-indigo-400 cursor-pointer"
                >
                  <Braces className="h-3 w-3" />
                  Формат
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setPlaygroundArgsText(JSON.stringify(selectedTool.exampleArgs || {}, null, 2))
                  }
                  className="text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                >
                  Сбросить пример
                </button>
              </div>
            </div>
            <Textarea
              rows={5}
              value={playgroundArgsText}
              onChange={(e) => setPlaygroundArgsText(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault();
                  if (selectedTool.available && !playgroundMut.isPending && !playgroundJsonError) {
                    playgroundMut.mutate({ toolName: selectedTool.name, argsText: playgroundArgsText });
                  }
                }
              }}
              spellCheck={false}
              className={`font-mono text-xs ${playgroundJsonError ? 'border-rose-400 focus:border-rose-500 dark:border-rose-500/70' : ''}`}
            />
            {playgroundJsonError && (
              <div className="mt-1 flex items-center gap-1.5 text-[11px] text-rose-600 dark:text-rose-400">
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                <span>{playgroundJsonError}</span>
              </div>
            )}
          </div>

          {playgroundResult && (
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <span className="font-semibold text-slate-600 dark:text-slate-300 tabular-nums">
                  Ответ <code className="font-mono">{playgroundResult.tool}</code>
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
                        disabled={downloadingFile}
                        onClick={() => void handleDownloadStructuredFile()}
                        className="inline-flex items-center gap-1 font-semibold text-emerald-600 disabled:opacity-50 dark:text-emerald-400 hover:underline cursor-pointer"
                      >
                        <Download className="h-3.5 w-3.5" />
                        {downloadingFile ? 'Подготовка…' : 'Скачать файл'}
                      </button>
                    )}
                  <button
                    type="button"
                    onClick={() => void handleCopyOutput()}
                    className="inline-flex items-center gap-1 font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                  >
                    {copiedOut ? (
                      <>
                        <Check className="h-3 w-3 text-emerald-500" />
                        <span className="text-emerald-600 dark:text-emerald-400">Скопировано</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" />
                        <span>Копировать</span>
                      </>
                    )}
                  </button>
                </div>
              </div>

              {isLargeOutput && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/35 bg-amber-50/80 px-2.5 py-1.5 text-[11px] text-amber-900 dark:bg-amber-500/10 dark:text-amber-200">
                  <span className="tabular-nums">
                    Объём ответа: <strong>{fmtBytes(fullResultText.length)}</strong>
                    {!showFullOutput ? ' (предпросмотр 64 КБ)' : ''}
                  </span>
                  <div className="flex flex-wrap items-center gap-2.5">
                    <button
                      type="button"
                      onClick={handleDownloadFullJson}
                      className="inline-flex items-center gap-1 font-semibold text-indigo-700 hover:underline dark:text-indigo-300 cursor-pointer"
                    >
                      <Download className="h-3 w-3" />
                      Скачать полный JSON
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowFullOutput((v) => !v)}
                      className="font-semibold text-amber-950 hover:underline dark:text-amber-100 cursor-pointer"
                    >
                      {showFullOutput ? 'Свернуть до 64 КБ' : 'Показать полностью'}
                    </button>
                  </div>
                </div>
              )}

              <pre
                className={`rounded-lg p-3 text-xs font-mono overflow-auto max-h-80 leading-relaxed border ${
                  playgroundResult.error
                    ? 'bg-rose-950/90 text-rose-200 border-rose-700/70'
                    : 'bg-slate-950 text-emerald-200 border-slate-800'
                }`}
              >
                {displayedResultText}
              </pre>
            </div>
          )}
        </CardBody>
      )}
    </Card>
  );
});

export function McpPage() {
  const { isAdmin } = useAuth();
  const confirm = useConfirm();
  const qc = useQueryClient();

  const [showAllUsersTokens, setShowAllUsersTokens] = useState(false);
  const [tokenName, setTokenName] = useState('');
  const [tokenRole, setTokenRole] = useState<'VIEWER' | 'USER' | 'ADMIN'>('USER');
  const [expiresDays, setExpiresDays] = useState<string>('90');
  const [freshRawToken, setFreshRawToken] = useState<string | null>(null);
  const [tokenCreateError, setTokenCreateError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [preferHttps, setPreferHttps] = useState<boolean>(true);

  const [clientTab, setClientTab] = useState<ClientSnippetTab>('cursor');
  const [toolCategory, setToolCategory] = useState<string>('all');
  const [toolSearch, setToolSearch] = useState('');
  const deferredToolSearch = useDeferredValue(toolSearch);
  const [selectedToolName, setSelectedToolName] = useState<string>('k6lab_overview');

  const { data, isLoading, error, refetch, isFetching } = useQuery<McpInfoResponse>({
    queryKey: ['mcp-info', showAllUsersTokens],
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) =>
      apiFetch<McpInfoResponse>(`/api/v1/mcp/info?allTokens=${showAllUsersTokens}`, { signal }),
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

  const handleSelectTool = useCallback((name: string) => {
    setSelectedToolName(name);
  }, []);

  const copyText = useCallback(async (key: string, text: string, msg = 'Скопировано в буфер обмена') => {
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedKey(key);
      toast.success(msg);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2000);
    } else {
      toast.error('Не удалось скопировать текст');
    }
  }, []);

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
      setTokenCreateError(null);
      setFreshRawToken(res.rawToken);
      setTokenName('');
      toast.success('API-токен выпущен — скопируйте его сейчас');
      qc.invalidateQueries({ queryKey: ['mcp-info'] });
    },
    onError: (err: any) => {
      const msg = err?.message || 'Не удалось создать токен';
      setTokenCreateError(msg);
      toast.error(msg);
    },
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

  const filteredTools = useMemo(() => {
    const all = data?.tools || [];
    const q = deferredToolSearch.trim().toLowerCase();
    return all.filter((t) => {
      if (toolCategory !== 'all' && t.category !== toolCategory) return false;
      if (!q) return true;
      return (
        t.name.toLowerCase().includes(q) ||
        t.title.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q)
      );
    });
  }, [data?.tools, toolCategory, deferredToolSearch]);

  const categoryCounts = useMemo(() => {
    const counts: Record<string, number> = { all: data?.tools?.length || 0 };
    for (const t of data?.tools || []) {
      counts[t.category] = (counts[t.category] || 0) + 1;
    }
    return counts;
  }, [data?.tools]);

  const hasHttpsEndpoint = !!data?.httpsActive && !!data?.httpsStreamableUrl;
  const useHttps = hasHttpsEndpoint && preferHttps;
  const httpUrl = useHttps
    ? data!.httpsStreamableUrl!
    : data?.streamableHttpUrl || `${window.location.origin}/mcp`;
  const sseUrl = useHttps
    ? data!.httpsSseUrl || data!.httpsStreamableUrl!.replace(/\/mcp$/, '/mcp/sse')
    : data?.sseUrl || `${window.location.origin}/mcp/sse`;
  const curlTlsFlag = useHttps ? '--cacert k6-lab-root-ca.crt ' : '';
  const tokenPlaceholder = freshRawToken || 'k6lab_<ВАШ_API_ТОКЕН>';

  const clientSnippets = useMemo<Record<ClientSnippetTab, { file: string; hint: string; code: string }>>(
    () => ({
      cursor: {
        file: '.cursor/mcp.json · ~/.codeium/windsurf/mcp_config.json',
        hint: 'Streamable HTTP транспорт с заголовком Authorization.',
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
        file: 'Claude Code CLI · Claude Desktop',
        hint: 'Регистрация удалённого HTTP MCP-сервера в глобальном профиле пользователя (-s user).',
        code: `claude mcp add -s user --transport http k6-lab "${httpUrl}" --header "Authorization: Bearer ${tokenPlaceholder}"`,
      },
      vscode: {
        file: 'GigaCode · VS Code (.vscode/mcp.json) · Continue (SSE)',
        hint: `Streamable HTTP (${httpUrl}) или классический SSE (${sseUrl}).`,
        code: JSON.stringify(
          {
            servers: {
              'k6-lab': {
                type: 'http',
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
      antigravity: {
        file: '~/.gemini/config/mcp_config.json',
        hint: 'Прямое подключение агента Antigravity по Streamable HTTP (поле serverUrl).',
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
      curl: {
        file: 'JSON-RPC 2.0 over HTTP · cURL',
        hint: useHttps
          ? 'Используйте скачанный k6-lab-root-ca.crt (или флаг -k для самоподписанного сертификата).'
          : 'Прямой вызов MCP-инструмента k6lab_overview; этот же Bearer-токен подходит к /api/v1/**.',
        code: `curl -sS ${curlTlsFlag}-X POST "${httpUrl}" \\\n  -H "Authorization: Bearer ${tokenPlaceholder}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"k6lab_overview","arguments":{}}}'`,
      },
    }),
    [httpUrl, sseUrl, tokenPlaceholder, useHttps, curlTlsFlag]
  );

  const availableCount = useMemo(
    () => (data?.tools ? data.tools.filter((t) => t.available).length : 0),
    [data?.tools]
  );
  const activeTokensCount = useMemo(
    () => (data?.tokens ? data.tokens.filter((t) => t.active).length : 0),
    [data?.tokens]
  );

  if (error && !data) {
    return (
      <Card className="p-6 max-w-xl mx-auto mt-6 space-y-4">
        <div className="space-y-1">
          <div className="text-base font-semibold text-rose-700 dark:text-rose-300">
            Не удалось загрузить параметры MCP-сервера
          </div>
          <div className="text-xs text-slate-600 dark:text-slate-400">{(error as Error)?.message || String(error)}</div>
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

  if (isLoading && !data) {
    return <Spinner label="Загрузка параметров MCP-сервера…" />;
  }
  if (!data) return null;

  const activeSnippet = clientSnippets[clientTab];

  return (
    <div className="space-y-4">
      <PageHeader
        title="MCP-сервер для ИИ-агентов"
        badge={
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="info">MCP {data.protocolVersion}</Badge>
            {hasHttpsEndpoint && (
              <Badge variant="success" dot>
                HTTPS :{data.httpsPort}
              </Badge>
            )}
            <Badge variant={roleBadgeVariant(data.userRole)}>
              {data.userRole} · {availableCount}/{data.tools.length} инстр.
            </Badge>
          </div>
        }
        actions={
          <>
            {hasHttpsEndpoint && (
              <SegmentedControl
                size="xs"
                value={useHttps ? 'https' : 'http'}
                onChange={(v) => setPreferHttps(v === 'https')}
                options={[
                  { value: 'https', label: `HTTPS :${data.httpsPort}` },
                  { value: 'http', label: 'HTTP' },
                ]}
              />
            )}
            {data.rootCaDownloadUrl && (
              <a
                href={data.rootCaDownloadUrl}
                download="k6-lab-root-ca.crt"
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-200 dark:hover:bg-[#1d273b] transition-colors"
              >
                <Download className="h-3.5 w-3.5" />
                Root CA (.crt)
              </a>
            )}
            {isAdmin && (
              <Link
                to="/settings?tab=https"
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-200 dark:hover:bg-[#1d273b] transition-colors"
              >
                <Settings className="h-3.5 w-3.5" />
                TLS / SAN
              </Link>
            )}
          </>
        }
      />

      {/* Точки подключения + конфигурация клиентов */}
      <Card>
        <CardBody className="space-y-4">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            <div className="flex items-center justify-between gap-3 rounded-lg border border-slate-200/90 bg-slate-50 px-3.5 py-2.5 dark:border-[#243047] dark:bg-[#0b0f18]">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-indigo-600 dark:text-indigo-400">
                    Streamable HTTP
                  </span>
                  <span className="text-[10px] text-slate-400 font-mono">POST /mcp</span>
                </div>
                <div className="mt-0.5 truncate font-mono text-xs font-medium text-slate-900 dark:text-slate-100">
                  {httpUrl}
                </div>
              </div>
              <Button
                variant="outline"
                size="xs"
                onClick={() => void copyText('http-url', httpUrl, 'URL Streamable HTTP скопирован')}
              >
                {copiedKey === 'http-url' ? (
                  <Check className="h-3 w-3 text-emerald-500" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
                {copiedKey === 'http-url' ? 'Скопировано' : 'Копировать'}
              </Button>
            </div>

            <div className="flex items-center justify-between gap-3 rounded-lg border border-slate-200/90 bg-slate-50 px-3.5 py-2.5 dark:border-[#243047] dark:bg-[#0b0f18]">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    HTTP + SSE (Legacy 2024-11-05)
                  </span>
                  <span className="text-[10px] text-slate-400 font-mono">GET /mcp/sse</span>
                </div>
                <div className="mt-0.5 truncate font-mono text-xs font-medium text-slate-900 dark:text-slate-100">
                  {sseUrl}
                </div>
              </div>
              <Button
                variant="outline"
                size="xs"
                onClick={() => void copyText('sse-url', sseUrl, 'URL SSE скопирован')}
              >
                {copiedKey === 'sse-url' ? (
                  <Check className="h-3 w-3 text-emerald-500" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
                {copiedKey === 'sse-url' ? 'Скопировано' : 'Копировать'}
              </Button>
            </div>
          </div>

          <div className="space-y-2.5 pt-1 border-t border-slate-100 dark:border-[#1e283c]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <SegmentedControl<ClientSnippetTab>
                size="xs"
                value={clientTab}
                onChange={setClientTab}
                options={[
                  { value: 'cursor', label: 'Cursor / Windsurf' },
                  { value: 'claude', label: 'Claude Code / Desktop' },
                  { value: 'vscode', label: 'GigaCode / VS Code' },
                  { value: 'antigravity', label: 'Antigravity' },
                  { value: 'curl', label: 'HTTP / cURL' },
                ]}
              />
              <div className="flex items-center gap-2">
                {freshRawToken && (
                  <Badge variant="success" dot>
                    Выпущенный токен подставлен
                  </Badge>
                )}
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => void copyText(`snip-${clientTab}`, activeSnippet.code, 'Конфигурация скопирована')}
                >
                  {copiedKey === `snip-${clientTab}` ? (
                    <Check className="h-3 w-3 text-emerald-500" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  {copiedKey === `snip-${clientTab}` ? 'Скопировано' : 'Копировать конфиг'}
                </Button>
              </div>
            </div>

            <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
              <code className="font-mono text-[11px] font-medium text-slate-700 dark:text-slate-300">
                {activeSnippet.file}
              </code>
              <span className="text-[11px] text-slate-500 dark:text-slate-400">{activeSnippet.hint}</span>
            </div>

            <pre className="rounded-lg border border-slate-200/90 bg-slate-50 p-3 font-mono text-xs text-slate-900 overflow-x-auto leading-relaxed dark:border-[#243047] dark:bg-[#0b0f18] dark:text-slate-100">
              {activeSnippet.code}
            </pre>
          </div>
        </CardBody>
      </Card>

      {/* Персональные API-токены */}
      <Card className="overflow-hidden">
        <CardHeader className="flex-wrap">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Персональные токены доступа (PAT)
            </span>
            <Badge variant={activeTokensCount > 0 ? 'success' : 'neutral'} dot={activeTokensCount > 0}>
              {activeTokensCount} активных
            </Badge>
          </div>
          {isAdmin && (
            <Switch
              checked={showAllUsersTokens}
              onChange={setShowAllUsersTokens}
              label={<span className="text-xs">Токены всех пользователей</span>}
            />
          )}
        </CardHeader>

        <CardBody className="space-y-3.5">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!tokenName.trim()) {
                toast.error('Укажите название токена');
                return;
              }
              createTokenMut.mutate();
            }}
            className="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-end"
          >
            <div className="md:col-span-5">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Назначение / клиент
              </label>
              <Input
                value={tokenName}
                onChange={(e) => {
                  setTokenCreateError(null);
                  setTokenName(e.target.value);
                }}
                placeholder="Cursor IDE, Claude Code, CI-пайплайн…"
                maxLength={120}
              />
            </div>
            <div className="md:col-span-4">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Предел полномочий
              </label>
              <Select
                value={tokenRole}
                onChange={(e) => setTokenRole(e.target.value as 'VIEWER' | 'USER' | 'ADMIN')}
              >
                {data.allowedTokenRoles.map((r) => (
                  <option key={r} value={r}>
                    {ROLE_LABELS[r] || r}
                  </option>
                ))}
              </Select>
            </div>
            <div className="md:col-span-2">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Срок действия
              </label>
              <Select value={expiresDays} onChange={(e) => setExpiresDays(e.target.value)}>
                <option value="7">7 дней</option>
                <option value="30">30 дней</option>
                <option value="90">90 дней</option>
                <option value="365">1 год</option>
                <option value="0">Бессрочно</option>
              </Select>
            </div>
            <div className="md:col-span-1">
              <Button type="submit" className="w-full" loading={createTokenMut.isPending}>
                <Plus className="h-4 w-4" />
                Выпустить
              </Button>
            </div>
          </form>

          {tokenCreateError && (
            <div className="flex items-start gap-2 rounded-lg bg-rose-50/80 px-3 py-2 text-xs text-rose-800 ring-1 ring-inset ring-rose-200/80 dark:bg-rose-500/10 dark:text-rose-200 dark:ring-rose-400/25">
              <AlertCircle className="h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400 mt-0.5" />
              <span>{tokenCreateError}</span>
            </div>
          )}

          {freshRawToken && (
            <div className="rounded-lg bg-amber-50/90 p-3.5 space-y-2.5 ring-2 ring-inset ring-amber-400/80 dark:bg-amber-500/12 dark:ring-amber-400/50">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="flex items-start gap-2 min-w-0">
                  <ShieldAlert className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400 mt-0.5" />
                  <div>
                    <div className="text-xs font-semibold text-amber-950 dark:text-amber-100">
                      Сохраните токен сейчас — после закрытия он больше не отобразится
                    </div>
                    <div className="text-[11px] text-amber-800/90 dark:text-amber-200/80 mt-0.5">
                      На сервере хранится только SHA-256 хеш. Токен также автоматически подставлен в примеры конфигурации клиентов выше.
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <Button
                    variant="success"
                    size="xs"
                    onClick={() => void copyText('fresh-tok', freshRawToken, 'API-токен скопирован')}
                  >
                    {copiedKey === 'fresh-tok' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                    {copiedKey === 'fresh-tok' ? 'Скопировано' : 'Скопировать токен'}
                  </Button>
                  <Button variant="ghost" size="xs" onClick={() => setFreshRawToken(null)}>
                    Скрыть
                  </Button>
                </div>
              </div>
              <div className="flex items-center justify-between gap-2 rounded-md border border-amber-300/90 bg-white px-3 py-2 dark:border-amber-400/35 dark:bg-[#0b0f18]">
                <code className="font-mono text-xs font-semibold text-slate-900 break-all select-all dark:text-emerald-200">
                  {freshRawToken}
                </code>
              </div>
            </div>
          )}

          <div className="overflow-x-auto rounded-lg border border-slate-200/90 dark:border-[#232e44]">
            <table className="w-full text-xs">
              <thead className="border-b border-slate-200/90 bg-slate-50/80 text-[11px] uppercase tracking-wider text-slate-500 dark:border-[#232e44] dark:bg-[#151d2e] dark:text-slate-400">
                <tr>
                  <th className="px-3.5 py-2.5 text-left font-semibold">Название</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Префикс</th>
                  {showAllUsersTokens && isAdmin && <th className="px-3 py-2.5 text-left font-semibold">Владелец</th>}
                  <th className="px-3 py-2.5 text-left font-semibold">Роль</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Создан / Срок</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Последнее обращение</th>
                  <th className="px-3 py-2.5 text-left font-semibold">Статус</th>
                  <th className="px-3.5 py-2.5 text-right font-semibold">Действие</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                {data.tokens.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="px-4 py-6 text-center text-slate-400 dark:text-slate-500">
                      API-токены ещё не выпущены. Создайте токен выше для авторизации MCP-клиентов.
                    </td>
                  </tr>
                ) : (
                  data.tokens.map((t) => (
                    <tr
                      key={t.id}
                      className={
                        !t.active
                          ? 'cv-row opacity-55'
                          : 'cv-row hover:bg-slate-50/70 dark:hover:bg-[#161f33]/70 transition-colors'
                      }
                    >
                      <td className="px-3.5 py-2.5 font-semibold text-slate-900 dark:text-slate-100">{t.name}</td>
                      <td className="px-3 py-2.5 font-mono text-slate-600 dark:text-slate-300">{t.tokenPrefix}…</td>
                      {showAllUsersTokens && isAdmin && (
                        <td className="px-3 py-2.5 font-medium text-slate-800 dark:text-slate-200">{t.username}</td>
                      )}
                      <td className="px-3 py-2.5">
                        <Badge variant={roleBadgeVariant(t.effectiveRole)}>{t.effectiveRole}</Badge>
                      </td>
                      <td className="px-3 py-2.5 text-slate-500 dark:text-slate-400 tabular-nums whitespace-nowrap">
                        <div>{fmtDateTime(t.createdAt)}</div>
                        <div className="text-[11px]">
                          {t.expiresAt ? `до ${fmtDateTime(t.expiresAt)}` : 'бессрочный'}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-slate-500 dark:text-slate-400 tabular-nums whitespace-nowrap">
                        {t.lastUsedAt ? (
                          <>
                            <div>{fmtDateTime(t.lastUsedAt)}</div>
                            {t.lastUsedIp && <div className="font-mono text-[10px]">{t.lastUsedIp}</div>}
                          </>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        {t.revokedAt ? (
                          <Badge variant="neutral">Отозван</Badge>
                        ) : t.active ? (
                          <Badge variant="success" dot>
                            Активен
                          </Badge>
                        ) : (
                          <Badge variant="warning" dot>
                            Истёк
                          </Badge>
                        )}
                      </td>
                      <td className="px-3.5 py-2.5 text-right whitespace-nowrap">
                        {!t.revokedAt && (
                          <Button
                            variant="ghost"
                            size="xs"
                            loading={revokeTokenMut.isPending && revokeTokenMut.variables === t.id}
                            className="text-rose-600 hover:text-rose-700 dark:text-rose-400"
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

      {/* Каталог инструментов k6lab_* + изолированная интерактивная песочница */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
        <Card className="xl:col-span-7 overflow-hidden">
          <CardHeader className="flex-wrap gap-2">
            <SegmentedControl
              size="xs"
              value={toolCategory}
              onChange={setToolCategory}
              options={Object.entries(CATEGORY_META).map(([catKey, label]) => ({
                value: catKey,
                label,
                count: categoryCounts[catKey] || 0,
              }))}
            />
            <div className="relative w-full sm:w-60 ml-auto">
              <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <Input
                value={toolSearch}
                onChange={(e) => setToolSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && toolSearch) {
                    e.preventDefault();
                    e.stopPropagation();
                    setToolSearch('');
                  }
                }}
                placeholder="Поиск k6lab_*…"
                className="h-8 pl-8 pr-7 text-xs"
              />
              {toolSearch && (
                <button
                  type="button"
                  onClick={() => setToolSearch('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-[#1e283d] dark:hover:text-slate-200 cursor-pointer"
                  title="Очистить поиск (Esc)"
                  aria-label="Очистить поиск"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </CardHeader>

          {filteredTools.length === 0 ? (
            <EmptyState
              icon={<Terminal className="h-5 w-5" />}
              title={data.tools.length > 0 ? 'Ничего не найдено по фильтру' : 'Инструменты не найдены'}
              description="Измените категорию или поисковый запрос."
              action={
                toolSearch || toolCategory !== 'all' ? (
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() => {
                      setToolSearch('');
                      setToolCategory('all');
                    }}
                  >
                    Сбросить фильтр
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <div className="max-h-[620px] overflow-y-auto overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="sticky top-0 z-10 border-b border-slate-200/90 bg-slate-50/95 text-[11px] uppercase tracking-wider text-slate-500 backdrop-blur-xs dark:border-[#232e44] dark:bg-[#151d2e]/95 dark:text-slate-400">
                  <tr>
                    <th className="px-3.5 py-2.5 text-left font-semibold">Инструмент</th>
                    <th className="px-3 py-2.5 text-left font-semibold">Описание</th>
                    <th className="px-3 py-2.5 text-left font-semibold">Режим</th>
                    <th className="px-3.5 py-2.5 text-right font-semibold">Роль</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-[#1e283c]">
                  {filteredTools.map((tool) => (
                    <McpToolRow
                      key={tool.name}
                      tool={tool}
                      isSelected={selectedTool?.name === tool.name}
                      onSelect={handleSelectTool}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <McpPlaygroundCard selectedTool={selectedTool} />
      </div>
    </div>
  );
}
