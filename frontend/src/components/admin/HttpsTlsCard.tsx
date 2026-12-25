import { type ChangeEvent, type DragEvent, memo, useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  AlertCircle,
  Check,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FolderOpen,
  Lock,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Upload,
  X,
} from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { useAuth } from '@/context/AuthContext';
import { useConfirm } from '@/components/ui/ConfirmContext';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  Input,
  SegmentedControl,
  Spinner,
  Switch,
  Textarea,
} from '@/components/ui/primitives';
import { cn, copyToClipboard, formatUrlHost } from '@/lib/utils';

export type TlsMode = 'AUTO_CA' | 'CUSTOM_CA' | 'CUSTOM_SERVER_CERT';

export interface TlsStatusResponse {
  enabled: boolean;
  active: boolean;
  mode: TlsMode;
  chainLength?: number;
  httpsPort: number;
  bindError?: string | null;
  httpsOrigin: string;
  httpsAppUrl: string;
  httpsMcpUrl: string;
  httpsMcpSseUrl: string;
  rootCaDownloadUrl: string;
  serverCertDownloadUrl: string;
  tlsDir: string;
  rootCaFile: string;
  serverCertFile: string;
  subject: string;
  issuer: string;
  keyAlgorithm?: string;
  serialHex: string;
  notBefore: string;
  notAfter: string;
  daysRemaining: number;
  sha256Fingerprint: string;
  caSubject: string;
  caKeyAlgorithm?: string;
  caNotAfter: string;
  caSha256Fingerprint: string;
  dnsSans: string[];
  ipSans: string[];
  extraSans: string[];
  autoDetectedSans: string[];
  sanMatchesCurrentHost?: boolean;
  warnings?: string[];
}

const MAX_PEM_FILE_BYTES = 256 * 1024; // 256 КБ
const MAX_P12_FILE_BYTES = 5 * 1024 * 1024; // 5 МБ

const MODE_LABELS: Record<TlsMode, { label: string; variant: 'info' | 'success' | 'warning' }> = {
  AUTO_CA: { label: 'Авто-CA k6-lab', variant: 'info' },
  CUSTOM_CA: { label: 'Свой CA (автовыпуск SAN)', variant: 'success' },
  CUSTOM_SERVER_CERT: { label: 'Сертификат сервера', variant: 'warning' },
};

function fmtDate(iso?: string | null): string {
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

function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Не удалось прочитать файл'));
    reader.readAsText(file, 'utf-8');
  });
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || '');
      const comma = res.indexOf(',');
      resolve(comma >= 0 ? res.slice(comma + 1) : res);
    };
    reader.onerror = () => reject(new Error('Не удалось прочитать файл PKCS#12'));
    reader.readAsDataURL(file);
  });
}

export const HttpsTlsCard = memo(function HttpsTlsCard({ className }: { className?: string }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const { httpPort } = useAuth();

  const [extraSansText, setExtraSansText] = useState('');
  const [rotateRootCa, setRotateRootCa] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [httpsCertSwapped, setHttpsCertSwapped] = useState(false);

  const [importKind, setImportKind] = useState<'ca' | 'server'>('ca');
  const [importFormat, setImportFormat] = useState<'pem' | 'p12'>('pem');

  const [certPem, setCertPem] = useState('');
  const [certFileName, setCertFileName] = useState('');
  const [keyPem, setKeyPem] = useState('');
  const [keyFileName, setKeyFileName] = useState('');
  const [caChainPem, setCaChainPem] = useState('');
  const [caChainFileName, setCaChainFileName] = useState('');
  const [keyPassword, setKeyPassword] = useState('');
  const [showKeyPassword, setShowKeyPassword] = useState(false);

  const [p12FileName, setP12FileName] = useState('');
  const [p12Base64, setP12Base64] = useState('');
  const [p12Password, setP12Password] = useState('');
  const [showP12Password, setShowP12Password] = useState(false);

  const [dragSlot, setDragSlot] = useState<'cert' | 'key' | 'chain' | 'p12' | null>(null);
  const [regenError, setRegenError] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);

  const { data, isLoading } = useQuery<TlsStatusResponse>({
    queryKey: ['tls-status'],
    queryFn: ({ signal }) => apiFetch<TlsStatusResponse>('/api/v1/tls/status', { signal }),
  });

  useEffect(() => {
    if (data && !hydrated) {
      setExtraSansText((data.extraSans || []).join('\n'));
      setHydrated(true);
    }
  }, [data, hydrated]);

  const applyUpdatedTlsResponse = (res: TlsStatusResponse) => {
    qc.setQueryData(['tls-status'], res);
    if (window.location.protocol === 'https:') {
      setHttpsCertSwapped(true);
    } else {
      qc.invalidateQueries({ queryKey: ['tls-status'] });
      qc.invalidateQueries({ queryKey: ['mcp-info'] });
    }
  };

  const copyItem = async (key: string, val: string, label: string) => {
    const ok = await copyToClipboard(val);
    if (ok) {
      setCopiedKey(key);
      toast.success(label);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2000);
    } else {
      toast.error('Не удалось скопировать в буфер обмена');
    }
  };

  const parseExtraSansList = () =>
    extraSansText
      .split(/[\n,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);

  const regenMut = useMutation({
    mutationFn: () =>
      apiFetch<TlsStatusResponse & { hotReloaded?: boolean }>('/api/v1/tls/regenerate', {
        method: 'POST',
        body: {
          extraSans: parseExtraSansList(),
          rotateRootCa,
          includeCurrentHost: true,
        },
      }),
    onSuccess: (res) => {
      setRegenError(null);
      setExtraSansText((res.extraSans || []).join('\n'));
      setRotateRootCa(false);
      applyUpdatedTlsResponse(res);
      toast.success(
        res.hotReloaded
          ? 'Сертификат перевыпущен и применён к HTTPS-порту без перезапуска'
          : 'Сертификат перевыпущен и сохранён на сервере'
      );
    },
    onError: (e: Error) => {
      const msg = e.message || 'Не удалось перевыпустить сертификат';
      setRegenError(msg);
      toast.error(msg);
    },
  });

  const uploadCustomCaMut = useMutation({
    mutationFn: () =>
      apiFetch<TlsStatusResponse & { hotReloaded?: boolean }>('/api/v1/tls/custom-ca', {
        method: 'POST',
        body:
          importFormat === 'p12'
            ? {
                p12Base64,
                p12Password,
                extraSans: parseExtraSansList(),
                includeCurrentHost: true,
              }
            : {
                caCertPem: certPem.trim(),
                caKeyPem: keyPem.trim(),
                keyPassword: keyPassword || undefined,
                extraSans: parseExtraSansList(),
                includeCurrentHost: true,
              },
      }),
    onSuccess: (res) => {
      setImportError(null);
      setCertPem('');
      setCertFileName('');
      setKeyPem('');
      setKeyFileName('');
      setKeyPassword('');
      setShowKeyPassword(false);
      setP12Base64('');
      setP12FileName('');
      setP12Password('');
      setShowP12Password(false);
      setExtraSansText((res.extraSans || []).join('\n'));
      applyUpdatedTlsResponse(res);
      toast.success(
        res.hotReloaded
          ? 'CA установлен, SAN-сертификат сервера выпущен и применён без рестарта'
          : 'CA установлен и серверный сертификат выпущен'
      );
    },
    onError: (e: Error) => {
      const msg = e.message || 'Не удалось установить CA-сертификат';
      setImportError(msg);
      toast.error(msg);
    },
  });

  const uploadCustomServerMut = useMutation({
    mutationFn: () =>
      apiFetch<TlsStatusResponse & { hotReloaded?: boolean }>('/api/v1/tls/custom-server', {
        method: 'POST',
        body:
          importFormat === 'p12'
            ? {
                p12Base64,
                p12Password,
              }
            : {
                certPem: certPem.trim(),
                keyPem: keyPem.trim(),
                caChainPem: caChainPem.trim() || undefined,
                keyPassword: keyPassword || undefined,
              },
      }),
    onSuccess: (res) => {
      setImportError(null);
      setCertPem('');
      setCertFileName('');
      setKeyPem('');
      setKeyFileName('');
      setCaChainPem('');
      setCaChainFileName('');
      setKeyPassword('');
      setShowKeyPassword(false);
      setP12Base64('');
      setP12FileName('');
      setP12Password('');
      setShowP12Password(false);
      applyUpdatedTlsResponse(res);
      toast.success(
        res.hotReloaded
          ? 'Сертификат сервера установлен и применён к HTTPS-порту без перезапуска'
          : 'Сертификат сервера установлен'
      );
    },
    onError: (e: Error) => {
      const msg = e.message || 'Не удалось установить сертификат сервера';
      setImportError(msg);
      toast.error(msg);
    },
  });

  const resetAutoMut = useMutation({
    mutationFn: () =>
      apiFetch<TlsStatusResponse & { hotReloaded?: boolean }>('/api/v1/tls/reset-auto', {
        method: 'POST',
      }),
    onSuccess: (res) => {
      applyUpdatedTlsResponse(res);
      toast.success(
        res.hotReloaded
          ? 'Возвращён автогенерируемый локальный Root CA k6-lab (применён без рестарта)'
          : 'Возвращён автогенерируемый локальный Root CA k6-lab'
      );
    },
    onError: (e: Error) => toast.error(e.message || 'Не удалось сбросить режим сертификата'),
  });

  const applyTextFile = async (
    file: File,
    setter: (v: string) => void,
    nameSetter: (v: string) => void
  ) => {
    if (file.size > MAX_PEM_FILE_BYTES) {
      const msg = `Файл «${file.name}» слишком большой (${(file.size / 1024).toFixed(0)} КБ). Максимальный размер PEM/ключа — 256 КБ.`;
      setImportError(msg);
      toast.error(msg);
      return;
    }
    try {
      const txt = await readFileAsText(file);
      setter(txt);
      nameSetter(file.name);
      setImportError(null);
      toast.success(`Загружен файл ${file.name}`);
    } catch (err: any) {
      toast.error(err?.message || 'Ошибка чтения файла');
    }
  };

  const handleLoadTextFile = async (
    e: ChangeEvent<HTMLInputElement>,
    setter: (v: string) => void,
    nameSetter: (v: string) => void
  ) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    await applyTextFile(file, setter, nameSetter);
  };

  const applyP12File = async (file: File) => {
    if (file.size > MAX_P12_FILE_BYTES) {
      const msg = `Файл «${file.name}» слишком большой (${(file.size / (1024 * 1024)).toFixed(1)} МБ). Максимальный размер PKCS#12 (.p12 / .pfx) — 5 МБ.`;
      setImportError(msg);
      toast.error(msg);
      return;
    }
    try {
      const b64 = await readFileAsBase64(file);
      setP12Base64(b64);
      setP12FileName(file.name);
      setImportError(null);
      toast.success(`Выбран файл ${file.name}`);
    } catch (err: any) {
      toast.error(err?.message || 'Ошибка чтения PKCS#12 файла');
    }
  };

  const handleLoadP12File = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    await applyP12File(file);
  };

  const handleDropText = (
    e: DragEvent<HTMLDivElement>,
    setter: (v: string) => void,
    nameSetter: (v: string) => void
  ) => {
    e.preventDefault();
    setDragSlot(null);
    const file = e.dataTransfer.files?.[0];
    if (file) void applyTextFile(file, setter, nameSetter);
  };

  const handleDropP12 = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragSlot(null);
    const file = e.dataTransfer.files?.[0];
    if (file) void applyP12File(file);
  };

  if (isLoading && !data) {
    return (
      <div className={className}>
        <Spinner label="Загрузка параметров HTTPS и TLS-сертификатов…" />
      </div>
    );
  }
  if (!data) return null;

  const isOnHttps = window.location.protocol === 'https:';
  const modeMeta = MODE_LABELS[data.mode || 'AUTO_CA'] || MODE_LABELS.AUTO_CA;
  const linuxTrustSnippet = `curl -k "${data.httpsOrigin}${data.rootCaDownloadUrl}" -o k6-lab-root-ca.crt
export NODE_EXTRA_CA_CERTS="$PWD/k6-lab-root-ca.crt"
sudo cp k6-lab-root-ca.crt /usr/local/share/ca-certificates/ && sudo update-ca-certificates`;
  const httpsSwitchUrl = `${data.httpsOrigin}${window.location.pathname}${window.location.search}`;

  return (
    <div className={cn('space-y-4', className)}>
      {/* Шаг 1: Статус TLS-контура, скачивание Root CA и точки входа */}
      <Card>
        <CardHeader className="flex-wrap">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Контур HTTPS и активная цепочка TLS
              </span>
              <Badge variant={data.active ? 'success' : 'warning'} dot>
                {data.active ? `HTTPS :${data.httpsPort}` : data.enabled ? 'Не запущен' : 'Отключён'}
              </Badge>
              <Badge variant={modeMeta.variant}>{modeMeta.label}</Badge>
              {isOnHttps ? (
                <Badge variant="info" dot>
                  Текущая сессия HTTPS
                </Badge>
              ) : (
                <Badge variant="neutral">Текущая сессия HTTP</Badge>
              )}
            </div>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Каталог ключей на сервере: <code className="font-mono">{data.tlsDir}</code>
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!isOnHttps && data.active && (
              <a
                href={httpsSwitchUrl}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-emerald-300/90 bg-emerald-50/80 px-3 text-xs font-medium text-emerald-800 hover:bg-emerald-100/80 dark:border-emerald-500/35 dark:bg-emerald-500/15 dark:text-emerald-200 dark:hover:bg-emerald-500/25 transition-colors"
              >
                <Lock className="h-3.5 w-3.5" />
                Перейти на HTTPS (:{data.httpsPort})
              </a>
            )}
            <a
              href={data.rootCaDownloadUrl}
              download="k6-lab-root-ca.crt"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-indigo-600 px-3 text-xs font-medium text-white hover:bg-indigo-700 dark:bg-indigo-500 dark:hover:bg-indigo-400 transition-colors"
            >
              <Download className="h-3.5 w-3.5" />
              Root CA (.crt)
            </a>
            <a
              href={data.serverCertDownloadUrl}
              download="k6-lab-server.crt"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-200 dark:hover:bg-[#1d273b] transition-colors"
            >
              <Download className="h-3.5 w-3.5" />
              Цепочка (.crt)
            </a>
            {data.mode !== 'AUTO_CA' && (
              <Button
                variant="outline"
                size="sm"
                loading={resetAutoMut.isPending}
                onClick={async () => {
                  const ok = await confirm({
                    title: 'Вернуться к автогенерируемому CA k6-lab?',
                    message:
                      'Пользовательский сертификат будет заменён локальным Root CA и серверным SAN-сертификатом k6-lab без перезапуска сервера.',
                    confirmText: 'Сбросить на авто-CA',
                    variant: 'warning',
                  });
                  if (ok) resetAutoMut.mutate();
                }}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Вернуть авто-CA
              </Button>
            )}
          </div>
        </CardHeader>

        <CardBody className="space-y-4">
          {httpsCertSwapped && isOnHttps && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-indigo-50/80 px-3.5 py-2.5 text-xs text-indigo-950 ring-1 ring-inset ring-indigo-200/80 dark:bg-indigo-500/12 dark:text-indigo-200 dark:ring-indigo-400/30">
              <div>
                <strong>Сертификат на порту :{data.httpsPort} горячо обновлён.</strong> Переподключите вкладку, чтобы
                браузер установил TLS-соединение по новому сертификату.
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <Button
                  size="xs"
                  onClick={() =>
                    window.location.assign(`${window.location.origin}/app/settings?tab=https&_tls=${Date.now()}`)
                  }
                >
                  <RefreshCw className="h-3 w-3" />
                  Переподключить HTTPS
                </Button>
                <a
                  href={`http://${formatUrlHost(window.location.hostname)}${(httpPort || 8080) === 80 ? '' : ':' + (httpPort || 8080)}/app/settings?tab=https`}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-200"
                >
                  <ExternalLink className="h-3 w-3" />
                  HTTP (:{httpPort || 8080})
                </a>
              </div>
            </div>
          )}

          {data.bindError && (
            <div className="rounded-lg bg-rose-50/80 px-3.5 py-2.5 text-xs text-rose-800 ring-1 ring-inset ring-rose-200/80 dark:bg-rose-500/10 dark:text-rose-200 dark:ring-rose-400/25">
              <strong>Ошибка привязки порта:</strong> {data.bindError}. Порт настраивается через{' '}
              <code className="font-mono">./install.sh --https-port 9443</code> или{' '}
              <code className="font-mono">K6LAB_HTTPS_PORT</code> в <code className="font-mono">config/env.conf</code>.
            </div>
          )}

          {data.warnings && data.warnings.length > 0 && (
            <div className="space-y-1 rounded-lg bg-amber-50/80 px-3.5 py-2.5 text-xs text-amber-900 ring-1 ring-inset ring-amber-200/80 dark:bg-amber-500/10 dark:text-amber-200 dark:ring-amber-400/25">
              {data.warnings.map((w, idx) => (
                <div key={idx} className="flex items-start gap-2">
                  <ShieldAlert className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                  <span>{w}</span>
                </div>
              ))}
            </div>
          )}

          {/* Точки подключения HTTPS */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            <div className="flex items-center justify-between gap-3 rounded-lg border border-slate-200/90 bg-slate-50 px-3.5 py-2.5 dark:border-[#243047] dark:bg-[#0b0f18]">
              <div className="min-w-0">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Веб-интерфейс HTTPS
                </div>
                <div className="mt-0.5 truncate font-mono text-xs text-slate-900 dark:text-slate-100">
                  {data.httpsAppUrl}
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => void copyItem('https-app', data.httpsAppUrl, 'HTTPS URL интерфейса скопирован')}
                >
                  {copiedKey === 'https-app' ? (
                    <Check className="h-3 w-3 text-emerald-500" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  {copiedKey === 'https-app' ? 'Скопировано' : 'Копировать'}
                </Button>
                {data.active && (
                  <a
                    href={data.httpsAppUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-[#2d3a54] dark:bg-[#151d2c] dark:text-slate-200"
                  >
                    <ExternalLink className="h-3 w-3" />
                    Открыть
                  </a>
                )}
              </div>
            </div>

            <div className="flex items-center justify-between gap-3 rounded-lg border border-slate-200/90 bg-slate-50 px-3.5 py-2.5 dark:border-[#243047] dark:bg-[#0b0f18]">
              <div className="min-w-0">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  MCP Endpoint HTTPS (Streamable HTTP)
                </div>
                <div className="mt-0.5 truncate font-mono text-xs text-slate-900 dark:text-slate-100">
                  {data.httpsMcpUrl}
                </div>
              </div>
              <Button
                variant="outline"
                size="xs"
                onClick={() => void copyItem('https-mcp', data.httpsMcpUrl, 'HTTPS URL MCP скопирован')}
              >
                {copiedKey === 'https-mcp' ? (
                  <Check className="h-3 w-3 text-emerald-500" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
                {copiedKey === 'https-mcp' ? 'Скопировано' : 'Копировать'}
              </Button>
            </div>
          </div>

          {/* Метаданные Leaf и CA сертификатов */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 text-xs">
            <div className="rounded-lg border border-slate-200/90 p-3.5 space-y-2 dark:border-[#232e44]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-slate-900 dark:text-slate-100">
                  Сертификат сервера (Leaf TLS)
                </span>
                <div className="flex items-center gap-1.5">
                  {data.keyAlgorithm && <Badge variant="neutral">{data.keyAlgorithm}</Badge>}
                  <Badge variant={data.daysRemaining > 30 ? 'success' : 'warning'} dot>
                    {data.daysRemaining} дн.
                  </Badge>
                </div>
              </div>
              <dl className="space-y-1 text-slate-600 dark:text-slate-300">
                <div className="flex gap-2">
                  <dt className="w-20 shrink-0 text-slate-400 dark:text-slate-500">Subject</dt>
                  <dd className="font-mono text-[11px] break-all">{data.subject}</dd>
                </div>
                <div className="flex gap-2">
                  <dt className="w-20 shrink-0 text-slate-400 dark:text-slate-500">Issuer</dt>
                  <dd className="font-mono text-[11px] break-all">{data.issuer}</dd>
                </div>
                <div className="flex gap-2">
                  <dt className="w-20 shrink-0 text-slate-400 dark:text-slate-500">Период</dt>
                  <dd className="tabular-nums">
                    {fmtDate(data.notBefore)} — {fmtDate(data.notAfter)}
                  </dd>
                </div>
              </dl>
              <div className="flex items-center justify-between gap-2 rounded-md border border-slate-200/80 bg-slate-50 px-2.5 py-1.5 dark:border-[#243047] dark:bg-[#0b0f18]">
                <code className="font-mono text-[11px] text-slate-700 dark:text-slate-300 break-all">
                  {data.sha256Fingerprint}
                </code>
                <button
                  type="button"
                  onClick={() => void copyItem('leaf-fp', data.sha256Fingerprint, 'Отпечаток сервера скопирован')}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200 shrink-0 cursor-pointer"
                  title="Копировать SHA-256"
                >
                  {copiedKey === 'leaf-fp' ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-500" />
                      <span className="text-emerald-600 dark:text-emerald-400">Скопировано</span>
                    </>
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>
            </div>

            <div className="rounded-lg border border-slate-200/90 p-3.5 space-y-2 dark:border-[#232e44]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-slate-900 dark:text-slate-100">
                  {data.mode === 'CUSTOM_CA'
                    ? 'Пользовательский центр сертификации (Custom CA)'
                    : data.mode === 'CUSTOM_SERVER_CERT'
                      ? 'Выпускающий CA из цепочки'
                      : 'Локальный корневой центр (Auto Root CA)'}
                </span>
                {data.caKeyAlgorithm && <Badge variant="neutral">{data.caKeyAlgorithm}</Badge>}
              </div>
              <dl className="space-y-1 text-slate-600 dark:text-slate-300">
                <div className="flex gap-2">
                  <dt className="w-20 shrink-0 text-slate-400 dark:text-slate-500">Subject</dt>
                  <dd className="font-mono text-[11px] break-all">{data.caSubject}</dd>
                </div>
                <div className="flex gap-2">
                  <dt className="w-20 shrink-0 text-slate-400 dark:text-slate-500">Истекает</dt>
                  <dd className="tabular-nums">{fmtDate(data.caNotAfter)}</dd>
                </div>
              </dl>
              <div className="flex items-center justify-between gap-2 rounded-md border border-slate-200/80 bg-slate-50 px-2.5 py-1.5 dark:border-[#243047] dark:bg-[#0b0f18]">
                <code className="font-mono text-[11px] text-slate-700 dark:text-slate-300 break-all">
                  {data.caSha256Fingerprint}
                </code>
                <button
                  type="button"
                  onClick={() => void copyItem('ca-fp', data.caSha256Fingerprint, 'Отпечаток CA скопирован')}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200 shrink-0 cursor-pointer"
                  title="Копировать SHA-256"
                >
                  {copiedKey === 'ca-fp' ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-500" />
                      <span className="text-emerald-600 dark:text-emerald-400">Скопировано</span>
                    </>
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>
            </div>
          </div>

          {/* SAN */}
          <div className="space-y-1.5">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Активные Subject Alternative Names ({data.dnsSans.length + data.ipSans.length})
            </div>
            {data.dnsSans.length === 0 && data.ipSans.length === 0 ? (
              <div className="text-xs text-slate-500 dark:text-slate-400">В сертификате не указаны расширения SAN.</div>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {data.dnsSans.map((d) => (
                  <Badge key={`dns-${d}`} variant="info" className="font-mono">
                    DNS: {d}
                  </Badge>
                ))}
                {data.ipSans.map((ip) => (
                  <Badge key={`ip-${ip}`} variant="neutral" className="font-mono">
                    IP: {ip}
                  </Badge>
                ))}
              </div>
            )}
          </div>
        </CardBody>
      </Card>

      {/* Шаг 2: Генерация / перевыпуск SAN-сертификата */}
      <Card>
        <CardHeader className="flex-wrap">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                SAN-алиасы и горячий перевыпуск сертификата сервера
              </span>
              {data.mode === 'CUSTOM_SERVER_CERT' && (
                <Badge variant="warning">Управляется внешним УЦ</Badge>
              )}
            </div>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              {data.mode === 'CUSTOM_CA'
                ? 'Подписывает новый серверный SAN-сертификат вашим загруженным CA без остановки тестов.'
                : data.mode === 'CUSTOM_SERVER_CERT'
                  ? 'Для готового сертификата набор SAN фиксирован. Для автовыпуска загрузите свой CA с ключом или верните авто-CA.'
                  : 'Автоматически включает сетевые IP и FQDN узла плюс дополнительные DNS/IP-алиасы ниже.'}
            </p>
          </div>
        </CardHeader>
        <CardBody className="space-y-3">
          {regenError && (
            <div className="flex items-start gap-2 rounded-lg bg-rose-50/80 px-3 py-2 text-xs text-rose-800 ring-1 ring-inset ring-rose-200/80 dark:bg-rose-500/10 dark:text-rose-200 dark:ring-rose-400/25">
              <AlertCircle className="h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400 mt-0.5" />
              <span>{regenError}</span>
            </div>
          )}
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
              Дополнительные DNS-имена и IP (по одному в строке или через запятую, поддерживается{' '}
              <code className="font-mono">*.domain.corp</code>)
            </label>
            <Textarea
              rows={3}
              className="font-mono text-xs"
              placeholder={'k6lab.corp.internal\n*.load.corp\n10.20.30.40'}
              value={extraSansText}
              disabled={data.mode === 'CUSTOM_SERVER_CERT'}
              onChange={(e) => {
                setRegenError(null);
                setExtraSansText(e.target.value);
              }}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              {data.mode === 'AUTO_CA' ? (
                <Switch
                  checked={rotateRootCa}
                  onChange={setRotateRootCa}
                  label={
                    <span className="text-xs">
                      Ротировать корневой Root CA (потребуется заново установить{' '}
                      <code className="font-mono">k6-lab-root-ca.crt</code> на клиентах)
                    </span>
                  }
                />
              ) : (
                <span className="text-xs text-slate-500 dark:text-slate-400">
                  {data.mode === 'CUSTOM_CA'
                    ? 'Подпись выполняется вашим установленным CA без его замены.'
                    : `Хранилище: ${data.tlsDir}`}
                </span>
              )}
            </div>

            <Button
              size="sm"
              loading={regenMut.isPending}
              disabled={data.mode === 'CUSTOM_SERVER_CERT'}
              onClick={() => regenMut.mutate()}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {data.mode === 'CUSTOM_CA' ? 'Перевыпустить от вашего CA' : 'Перевыпустить сертификат'}
            </Button>
          </div>
        </CardBody>
      </Card>

      {/* Шаг 3: Загрузка своего CA или готового TLS-сертификата */}
      <Card>
        <CardHeader className="flex-wrap">
          <div className="min-w-0">
            <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Импорт корпоративного CA или готового TLS-сертификата
            </div>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              RSA и ECDSA (P-256/P-384/P-521), PEM (PKCS#8, PKCS#1, SEC1) и PKCS#12 (.p12 / .pfx). Применяется без
              перезапуска.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl
              size="xs"
              value={importKind}
              onChange={(v) => {
                setImportError(null);
                setImportKind(v);
              }}
              options={[
                { value: 'ca', label: 'Свой Root / Intermediate CA' },
                { value: 'server', label: 'Сертификат сервера' },
              ]}
            />
            <SegmentedControl
              size="xs"
              value={importFormat}
              onChange={(v) => {
                setImportError(null);
                setImportFormat(v);
              }}
              options={[
                { value: 'pem', label: 'PEM (.crt / .pem / .txt + .key)' },
                { value: 'p12', label: 'PKCS#12 (.p12 / .pfx)' },
              ]}
            />
          </div>
        </CardHeader>

        <CardBody className="space-y-3.5">
          <p className="text-xs text-slate-600 dark:text-slate-400">
            {importKind === 'ca'
              ? 'Загрузите сертификат и закрытый ключ вашего CA — платформа автоматически выпустит и будет продлевать серверный SAN-сертификат от него. Поддерживаются корпоративные текстовые PEM-выгрузки (.pem, .crt, .cer, .txt, перетаскивание файлов).'
              : 'Загрузите готовый серверный сертификат и закрытый ключ корпоративного УЦ (PKI / Vault / FreeIPA / AD CS). Поддерживаются файлы .pem, .crt, .cer, .key и корпоративные выгрузки published_pem.txt / chain_pem.txt (включая Drag & Drop).'}
          </p>

          {importError && (
            <div className="flex items-start gap-2 rounded-lg bg-rose-50/80 px-3.5 py-2.5 text-xs text-rose-800 ring-1 ring-inset ring-rose-200/80 dark:bg-rose-500/10 dark:text-rose-200 dark:ring-rose-400/25">
              <AlertCircle className="h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400 mt-0.5" />
              <span className="break-words">{importError}</span>
            </div>
          )}

          {importFormat === 'pem' ? (
            <div className="space-y-3">
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                <div
                  className={`space-y-1 rounded-lg transition-colors ${
                    dragSlot === 'cert' ? 'ring-2 ring-indigo-500 bg-indigo-50/40 dark:bg-indigo-500/10 p-1 -m-1' : ''
                  }`}
                  onDragOver={(e) => {
                    e.preventDefault();
                    if (dragSlot !== 'cert') setDragSlot('cert');
                  }}
                  onDragLeave={() => setDragSlot((prev) => (prev === 'cert' ? null : prev))}
                  onDrop={(e) => handleDropText(e, setCertPem, setCertFileName)}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
                      {importKind === 'ca' ? 'Сертификат CA (PEM)' : 'Сертификат сервера (PEM)'}{' '}
                      <span className="font-normal text-slate-400 dark:text-slate-500">
                        (.pem, .crt, .cer, .txt)
                      </span>
                    </label>
                    <div className="flex items-center gap-2">
                      {certFileName && (
                        <Badge variant="info" className="font-mono max-w-40 truncate" title={certFileName}>
                          {certFileName}
                        </Badge>
                      )}
                      {certPem && (
                        <button
                          type="button"
                          onClick={() => {
                            setCertPem('');
                            setCertFileName('');
                          }}
                          className="inline-flex items-center gap-0.5 text-[11px] text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 cursor-pointer"
                          title="Очистить поле сертификата"
                        >
                          <X className="h-3 w-3" />
                          Очистить
                        </button>
                      )}
                      <label className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer">
                        <FolderOpen className="h-3.5 w-3.5" />
                        <span>Из файла…</span>
                        <input
                          type="file"
                          accept=".pem,.crt,.cer,.key,.txt,text/plain"
                          className="hidden"
                          onChange={(e) => void handleLoadTextFile(e, setCertPem, setCertFileName)}
                        />
                      </label>
                    </div>
                  </div>
                  <Textarea
                    rows={5}
                    spellCheck={false}
                    className="font-mono text-[11px]"
                    placeholder={
                      '-----BEGIN CERTIFICATE-----\n... (вставьте PEM или перетащите .pem / .crt / .cer / published_pem.txt)\n-----END CERTIFICATE-----'
                    }
                    value={certPem}
                    onChange={(e) => {
                      setImportError(null);
                      setCertPem(e.target.value);
                    }}
                  />
                </div>

                <div
                  className={`space-y-1 rounded-lg transition-colors ${
                    dragSlot === 'key' ? 'ring-2 ring-indigo-500 bg-indigo-50/40 dark:bg-indigo-500/10 p-1 -m-1' : ''
                  }`}
                  onDragOver={(e) => {
                    e.preventDefault();
                    if (dragSlot !== 'key') setDragSlot('key');
                  }}
                  onDragLeave={() => setDragSlot((prev) => (prev === 'key' ? null : prev))}
                  onDrop={(e) => handleDropText(e, setKeyPem, setKeyFileName)}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
                      {importKind === 'ca' ? 'Закрытый ключ CA (PEM)' : 'Закрытый ключ сервера (PEM)'}{' '}
                      <span className="font-normal text-slate-400 dark:text-slate-500">(.key, .pem, .txt)</span>
                    </label>
                    <div className="flex items-center gap-2">
                      {keyFileName && (
                        <Badge variant="info" className="font-mono max-w-40 truncate" title={keyFileName}>
                          {keyFileName}
                        </Badge>
                      )}
                      {keyPem && (
                        <button
                          type="button"
                          onClick={() => {
                            setKeyPem('');
                            setKeyFileName('');
                          }}
                          className="inline-flex items-center gap-0.5 text-[11px] text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 cursor-pointer"
                          title="Очистить поле ключа"
                        >
                          <X className="h-3 w-3" />
                          Очистить
                        </button>
                      )}
                      <label className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer">
                        <FolderOpen className="h-3.5 w-3.5" />
                        <span>Из файла…</span>
                        <input
                          type="file"
                          accept=".key,.pem,.txt,.crt,.cer,text/plain"
                          className="hidden"
                          onChange={(e) => void handleLoadTextFile(e, setKeyPem, setKeyFileName)}
                        />
                      </label>
                    </div>
                  </div>
                  <Textarea
                    rows={5}
                    spellCheck={false}
                    className="font-mono text-[11px]"
                    placeholder={
                      '-----BEGIN PRIVATE KEY-----\n... (вставьте PEM или перетащите .key / .pem / .txt)\n-----END PRIVATE KEY-----'
                    }
                    value={keyPem}
                    onChange={(e) => {
                      setImportError(null);
                      setKeyPem(e.target.value);
                    }}
                  />
                </div>
              </div>

              {importKind === 'server' && (
                <div
                  className={`space-y-1 rounded-lg transition-colors ${
                    dragSlot === 'chain' ? 'ring-2 ring-indigo-500 bg-indigo-50/40 dark:bg-indigo-500/10 p-1 -m-1' : ''
                  }`}
                  onDragOver={(e) => {
                    e.preventDefault();
                    if (dragSlot !== 'chain') setDragSlot('chain');
                  }}
                  onDragLeave={() => setDragSlot((prev) => (prev === 'chain' ? null : prev))}
                  onDrop={(e) => handleDropText(e, setCaChainPem, setCaChainFileName)}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
                      Цепочка корневого / промежуточного CA (PEM, опционально){' '}
                      <span className="font-normal text-slate-400 dark:text-slate-500">
                        (.pem, .crt, .cer, .txt — например chain_pem.txt)
                      </span>
                    </label>
                    <div className="flex items-center gap-2">
                      {caChainFileName && (
                        <Badge variant="info" className="font-mono max-w-44 truncate" title={caChainFileName}>
                          {caChainFileName}
                        </Badge>
                      )}
                      {caChainPem && (
                        <button
                          type="button"
                          onClick={() => {
                            setCaChainPem('');
                            setCaChainFileName('');
                          }}
                          className="inline-flex items-center gap-0.5 text-[11px] text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 cursor-pointer"
                          title="Очистить цепочку CA"
                        >
                          <X className="h-3 w-3" />
                          Очистить
                        </button>
                      )}
                      <label className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer">
                        <FolderOpen className="h-3.5 w-3.5" />
                        <span>Из файла…</span>
                        <input
                          type="file"
                          accept=".pem,.crt,.cer,.txt,text/plain"
                          className="hidden"
                          onChange={(e) => void handleLoadTextFile(e, setCaChainPem, setCaChainFileName)}
                        />
                      </label>
                    </div>
                  </div>
                  <Textarea
                    rows={3}
                    spellCheck={false}
                    className="font-mono text-[11px]"
                    placeholder={
                      '-----BEGIN CERTIFICATE-----\n... (перетащите или выберите chain_pem.txt / ca-bundle.crt)\n-----END CERTIFICATE-----'
                    }
                    value={caChainPem}
                    onChange={(e) => {
                      setImportError(null);
                      setCaChainPem(e.target.value);
                    }}
                  />
                </div>
              )}

              <div className="max-w-sm">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Пароль закрытого ключа (если ключ зашифрован)
                </label>
                <div className="relative">
                  <Input
                    type={showKeyPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    placeholder="Не требуется для незашифрованного PEM"
                    value={keyPassword}
                    onChange={(e) => {
                      setImportError(null);
                      setKeyPassword(e.target.value);
                    }}
                    className="pr-8"
                  />
                  <button
                    type="button"
                    onClick={() => setShowKeyPassword((v) => !v)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                    title={showKeyPassword ? 'Скрыть пароль' : 'Показать пароль'}
                    aria-label={showKeyPassword ? 'Скрыть пароль' : 'Показать пароль'}
                  >
                    {showKeyPassword ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 items-end">
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  if (dragSlot !== 'p12') setDragSlot('p12');
                }}
                onDragLeave={() => setDragSlot((prev) => (prev === 'p12' ? null : prev))}
                onDrop={handleDropP12}
              >
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Контейнер PKCS#12 (<code className="font-mono">.p12</code> / <code className="font-mono">.pfx</code>)
                </label>
                <label
                  className={`flex h-8.5 items-center justify-between gap-2 rounded-lg border border-dashed px-3 text-xs cursor-pointer transition-colors ${
                    dragSlot === 'p12'
                      ? 'border-indigo-500 bg-indigo-50/60 dark:border-indigo-400 dark:bg-indigo-500/15'
                      : 'border-slate-300 bg-slate-50 hover:border-indigo-400 dark:border-[#2d3a54] dark:bg-[#0b0f18]'
                  }`}
                >
                  <span className="truncate text-slate-700 dark:text-slate-200">
                    {p12FileName ? `Файл: ${p12FileName}` : 'Выбрать или перетащить .p12 / .pfx…'}
                  </span>
                  <span className="inline-flex items-center gap-1 font-medium text-indigo-600 dark:text-indigo-400 shrink-0">
                    <FolderOpen className="h-3.5 w-3.5" />
                    Обзор
                  </span>
                  <input
                    type="file"
                    accept=".p12,.pfx,application/x-pkcs12"
                    className="hidden"
                    onChange={handleLoadP12File}
                  />
                </label>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Пароль хранилища PKCS#12
                </label>
                <div className="relative">
                  <Input
                    type={showP12Password ? 'text' : 'password'}
                    autoComplete="new-password"
                    placeholder="Пароль контейнера (если задан)"
                    value={p12Password}
                    onChange={(e) => {
                      setImportError(null);
                      setP12Password(e.target.value);
                    }}
                    className="pr-8"
                  />
                  <button
                    type="button"
                    onClick={() => setShowP12Password((v) => !v)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                    title={showP12Password ? 'Скрыть пароль' : 'Показать пароль'}
                    aria-label={showP12Password ? 'Скрыть пароль' : 'Показать пароль'}
                  >
                    {showP12Password ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </button>
                </div>
              </div>
            </div>
          )}

          <div className="flex justify-end pt-1">
            {importKind === 'ca' ? (
              <Button
                size="sm"
                loading={uploadCustomCaMut.isPending}
                disabled={importFormat === 'p12' ? !p12Base64 : !certPem.trim() || !keyPem.trim()}
                onClick={() => uploadCustomCaMut.mutate()}
              >
                <Upload className="h-3.5 w-3.5" />
                Установить CA и выпустить сертификат
              </Button>
            ) : (
              <Button
                size="sm"
                loading={uploadCustomServerMut.isPending}
                disabled={importFormat === 'p12' ? !p12Base64 : !certPem.trim() || !keyPem.trim()}
                onClick={() => uploadCustomServerMut.mutate()}
              >
                <Upload className="h-3.5 w-3.5" />
                Установить сертификат сервера
              </Button>
            )}
          </div>
        </CardBody>
      </Card>

      {/* Шаг 4: Доверие Root CA на рабочих станциях */}
      <Card>
        <CardHeader>
          <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            Установка доверия Root CA на рабочие станции и в ИИ-агенты
          </span>
          <Button
            variant="ghost"
            size="xs"
            onClick={() => void copyItem('linux-ca-cmd', linuxTrustSnippet, 'Команды установки CA скопированы')}
          >
            {copiedKey === 'linux-ca-cmd' ? (
              <Check className="h-3.5 w-3.5 text-emerald-500" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            {copiedKey === 'linux-ca-cmd' ? 'Скопировано' : 'Копировать команды Linux / Node'}
          </Button>
        </CardHeader>
        <CardBody className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
          <div className="rounded-lg border border-slate-200/90 bg-slate-50 p-3 space-y-1.5 dark:border-[#243047] dark:bg-[#0b0f18]">
            <div className="font-semibold text-slate-900 dark:text-slate-100">Windows / macOS</div>
            <p className="text-slate-600 dark:text-slate-400 leading-relaxed">
              Скачайте <code className="font-mono">k6-lab-root-ca.crt</code>. В Windows выполните{' '}
              <code className="font-mono text-slate-800 dark:text-slate-200">
                certutil -user -addstore Root k6-lab-root-ca.crt
              </code>{' '}
              или импортируйте в «Доверенные корневые центры сертификации». В macOS добавьте сертификат в Keychain с
              режимом «Всегда доверять».
            </p>
          </div>
          <div className="rounded-lg border border-slate-200/90 bg-slate-50 p-3 space-y-1.5 dark:border-[#243047] dark:bg-[#0b0f18]">
            <div className="font-semibold text-slate-900 dark:text-slate-100">
              Linux / Node.js / IDE (Cursor, Claude Code, Antigravity)
            </div>
            <pre className="font-mono text-[11px] whitespace-pre-wrap break-all text-slate-700 dark:text-slate-300 leading-relaxed">
              {linuxTrustSnippet}
            </pre>
          </div>
        </CardBody>
      </Card>
    </div>
  );
});
