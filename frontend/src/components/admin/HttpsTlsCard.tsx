import React, { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  FileKey2,
  FolderOpen,
  Lock,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Upload,
} from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { useAuth } from '@/context/AuthContext';
import { useConfirm } from '@/components/ui/ConfirmContext';
import { Badge, Button, Card, CardBody, CardHeader, Input, Spinner, Switch, Textarea } from '@/components/ui/primitives';
import { formatUrlHost } from '@/lib/utils';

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

const MODE_LABELS: Record<TlsMode, { label: string; variant: 'info' | 'success' | 'warning' }> = {
  AUTO_CA: { label: 'Авто-CA k6-lab', variant: 'info' },
  CUSTOM_CA: { label: 'Свой CA (автовыпуск SAN от вашего CA)', variant: 'success' },
  CUSTOM_SERVER_CERT: { label: 'Свой готовый сертификат сервера', variant: 'warning' },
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

async function copyWithFallback(text: string): Promise<boolean> {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fallback below
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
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

export function HttpsTlsCard() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const { httpPort } = useAuth();

  const [extraSansText, setExtraSansText] = useState('');
  const [rotateRootCa, setRotateRootCa] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [httpsCertSwapped, setHttpsCertSwapped] = useState(false);

  // Состояние импорта своего CA / готового сертификата сервера
  const [importKind, setImportKind] = useState<'ca' | 'server'>('ca');
  const [importFormat, setImportFormat] = useState<'pem' | 'p12'>('pem');

  const [certPem, setCertPem] = useState('');
  const [keyPem, setKeyPem] = useState('');
  const [caChainPem, setCaChainPem] = useState('');
  const [keyPassword, setKeyPassword] = useState('');

  const [p12FileName, setP12FileName] = useState('');
  const [p12Base64, setP12Base64] = useState('');
  const [p12Password, setP12Password] = useState('');

  const { data, isLoading } = useQuery<TlsStatusResponse>({
    queryKey: ['tls-status'],
    queryFn: () => apiFetch<TlsStatusResponse>('/api/v1/tls/status'),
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
    const ok = await copyWithFallback(val);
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
      setExtraSansText((res.extraSans || []).join('\n'));
      setRotateRootCa(false);
      applyUpdatedTlsResponse(res);
      toast.success(
        res.hotReloaded
          ? 'Сертификат перевыпущен на сервере и применён к HTTPS-порту без перезапуска'
          : 'Сертификат перевыпущен и сохранён на сервере'
      );
    },
    onError: (e: Error) => toast.error(e.message || 'Не удалось перевыпустить сертификат'),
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
                caCertPem: certPem,
                caKeyPem: keyPem,
                keyPassword: keyPassword || undefined,
                extraSans: parseExtraSansList(),
                includeCurrentHost: true,
              },
      }),
    onSuccess: (res) => {
      setCertPem('');
      setKeyPem('');
      setKeyPassword('');
      setP12Base64('');
      setP12FileName('');
      setP12Password('');
      setExtraSansText((res.extraSans || []).join('\n'));
      applyUpdatedTlsResponse(res);
      toast.success(
        res.hotReloaded
          ? 'Ваш CA установлен, серверный SAN-сертификат выпущен от вашего CA и применён без рестарта'
          : 'Ваш CA установлен и серверный сертификат выпущен'
      );
    },
    onError: (e: Error) => toast.error(e.message || 'Не удалось установить CA-сертификат'),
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
                certPem,
                keyPem,
                caChainPem: caChainPem || undefined,
                keyPassword: keyPassword || undefined,
              },
      }),
    onSuccess: (res) => {
      setCertPem('');
      setKeyPem('');
      setCaChainPem('');
      setKeyPassword('');
      setP12Base64('');
      setP12FileName('');
      setP12Password('');
      applyUpdatedTlsResponse(res);
      toast.success(
        res.hotReloaded
          ? 'Сертификат сервера установлен и горячо применён к HTTPS-порту без перезапуска'
          : 'Сертификат сервера установлен'
      );
    },
    onError: (e: Error) => toast.error(e.message || 'Не удалось установить сертификат сервера'),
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

  const handleLoadTextFile = async (e: React.ChangeEvent<HTMLInputElement>, setter: (v: string) => void) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const txt = await readFileAsText(file);
      setter(txt);
      toast.success(`Загружен файл ${file.name}`);
    } catch (err: any) {
      toast.error(err?.message || 'Ошибка чтения файла');
    }
  };

  const handleLoadP12File = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const b64 = await readFileAsBase64(file);
      setP12Base64(b64);
      setP12FileName(file.name);
      toast.success(`Выбран файл ${file.name}`);
    } catch (err: any) {
      toast.error(err?.message || 'Ошибка чтения PKCS#12 файла');
    }
  };

  if (isLoading && !data) {
    return <Spinner label="Загрузка параметров HTTPS и TLS-сертификатов…" />;
  }
  if (!data) return null;

  const isOnHttps = window.location.protocol === 'https:';
  const modeMeta = MODE_LABELS[data.mode || 'AUTO_CA'] || MODE_LABELS.AUTO_CA;

  return (
    <div className="space-y-4">
      {/* Статус HTTPS и прямые адреса */}
      <Card>
        <CardHeader className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-50 text-emerald-600 ring-1 ring-inset ring-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:ring-emerald-400/30">
              <ShieldCheck className="h-4 w-4" />
            </span>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-sm text-slate-900 dark:text-slate-100">
                  Встроенный HTTPS-сервер и управление TLS / CA сертификатами
                </span>
                {data.active ? (
                  <Badge variant="success">
                    <CheckCircle2 className="h-3 w-3" />
                    Активен (:{data.httpsPort})
                  </Badge>
                ) : (
                  <Badge variant="warning">
                    <ShieldAlert className="h-3 w-3" />
                    {data.enabled ? 'Не запущен' : 'Отключён'}
                  </Badge>
                )}
                <Badge variant={modeMeta.variant}>{modeMeta.label}</Badge>
                {isOnHttps && (
                  <Badge variant="info">
                    <Lock className="h-3 w-3" />
                    Текущая сессия по HTTPS
                  </Badge>
                )}
              </div>
              <p className="text-xs text-slate-500 mt-0.5">
                Хранилище сертификатов на сервере: <code>{data.tlsDir}</code> (сохраняется при обновлениях <code>./install.sh</code>).
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <a
              href={data.rootCaDownloadUrl}
              download="k6-lab-root-ca.crt"
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white shadow-2xs hover:bg-indigo-700 transition-colors"
            >
              <Download className="h-3.5 w-3.5" />
              Скачать CA (k6-lab-root-ca.crt)
            </a>
            <a
              href={data.serverCertDownloadUrl}
              download="k6-lab-server.crt"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors"
            >
              <Download className="h-3.5 w-3.5" />
              Цепочка сервера (.crt)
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
                      'Загруженный пользовательский сертификат будет заменён новым локальным Root CA и серверным SAN-сертификатом k6-lab без перезапуска сервера.',
                    confirmText: 'Сбросить на авто-CA',
                    variant: 'warning',
                  });
                  if (ok) resetAutoMut.mutate();
                }}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Вернуть авто-CA k6-lab
              </Button>
            )}
          </div>
        </CardHeader>

        <CardBody className="space-y-4">
          {httpsCertSwapped && isOnHttps && (
            <div className="rounded-lg border border-indigo-300 bg-indigo-50 dark:border-indigo-500/40 dark:bg-indigo-950/40 px-3.5 py-2.5 text-xs text-indigo-950 dark:text-indigo-200 flex flex-wrap items-center justify-between gap-3">
              <div>
                <strong>TLS-сертификат на порту :{data.httpsPort} горячо обновлён.</strong> Переподключите текущую HTTPS-вкладку, чтобы браузер установил соединение уже по новому сертификату (или откройте панель по HTTP :{httpPort || 8080}).
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <Button
                  size="sm"
                  onClick={() => window.location.assign(`${window.location.origin}/app/settings?tab=https&_tls=${Date.now()}`)}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Переподключить HTTPS-вкладку
                </Button>
                <a
                  href={`http://${formatUrlHost(window.location.hostname)}${(httpPort || 8080) === 80 ? '' : ':' + (httpPort || 8080)}/app/settings?tab=https`}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  HTTP (:{httpPort || 8080})
                </a>
              </div>
            </div>
          )}

          {data.warnings && data.warnings.length > 0 && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 dark:border-amber-500/40 dark:bg-amber-950/30 px-3.5 py-2.5 text-xs text-amber-900 dark:text-amber-200 space-y-1">
              {data.warnings.map((w, idx) => (
                <div key={idx} className="flex items-start gap-2">
                  <ShieldAlert className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                  <span>{w}</span>
                </div>
              ))}
            </div>
          )}

          {data.bindError && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 dark:border-amber-500/40 dark:bg-amber-950/30 px-3.5 py-2.5 text-xs text-amber-900 dark:text-amber-200">
              <strong>Внимание:</strong> {data.bindError}. Изменить порт можно через <code>./install.sh --https-port 9443</code> или переменную <code>K6LAB_HTTPS_PORT</code> в <code>config/env.conf</code>.
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            <div className="rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-50/70 dark:bg-slate-900/50 p-3 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-emerald-700 dark:text-emerald-400">
                  HTTPS веб-интерфейс k6-lab
                </div>
                <div className="font-mono text-xs text-slate-900 dark:text-slate-100 truncate mt-0.5">
                  {data.httpsAppUrl}
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void copyItem('https-app', data.httpsAppUrl, 'HTTPS-адрес веб-интерфейса скопирован')}
                >
                  {copiedKey === 'https-app' ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                </Button>
                {data.active && (
                  <a
                    href={data.httpsAppUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700"
                    title="Открыть по HTTPS"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    Открыть
                  </a>
                )}
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-50/70 dark:bg-slate-900/50 p-3 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-indigo-600 dark:text-indigo-400">
                  HTTPS адрес встроенного MCP-сервера
                </div>
                <div className="font-mono text-xs text-slate-900 dark:text-slate-100 truncate mt-0.5">
                  {data.httpsMcpUrl}
                </div>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void copyItem('https-mcp', data.httpsMcpUrl, 'HTTPS-адрес MCP скопирован')}
              >
                {copiedKey === 'https-mcp' ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                Копировать
              </Button>
            </div>
          </div>

          {/* Детали выпущенных сертификатов и SAN */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 text-xs">
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-3 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-slate-900 dark:text-slate-100">Активный сертификат сервера (Leaf TLS)</span>
                {data.keyAlgorithm && <Badge variant="neutral">{data.keyAlgorithm}</Badge>}
              </div>
              <div className="text-slate-600 dark:text-slate-300">
                <span className="text-slate-400">Subject:</span> <code className="break-all">{data.subject}</code>
              </div>
              <div className="text-slate-600 dark:text-slate-300">
                <span className="text-slate-400">Issuer:</span> <code className="break-all">{data.issuer}</code>
              </div>
              <div className="text-slate-600 dark:text-slate-300">
                <span className="text-slate-400">Действителен:</span> {fmtDate(data.notBefore)} — {fmtDate(data.notAfter)}{' '}
                <Badge variant={data.daysRemaining > 30 ? 'success' : 'warning'}>осталось {data.daysRemaining} дн.</Badge>
              </div>
              <div className="text-slate-600 dark:text-slate-300">
                <span className="text-slate-400">SHA-256:</span>{' '}
                <code className="text-[11px] break-all">{data.sha256Fingerprint}</code>
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-3 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-slate-900 dark:text-slate-100">
                  {data.mode === 'CUSTOM_CA'
                    ? 'Ваш центр сертификации (Custom CA)'
                    : data.mode === 'CUSTOM_SERVER_CERT'
                      ? 'Корневой / выпускающий CA из цепочки'
                      : 'Локальный корневой центр (Auto Root CA)'}
                </span>
                {data.caKeyAlgorithm && <Badge variant="neutral">{data.caKeyAlgorithm}</Badge>}
              </div>
              <div className="text-slate-600 dark:text-slate-300">
                <span className="text-slate-400">Subject:</span> <code className="break-all">{data.caSubject}</code>
              </div>
              <div className="text-slate-600 dark:text-slate-300">
                <span className="text-slate-400">Действителен до:</span> {fmtDate(data.caNotAfter)}
              </div>
              <div className="text-slate-600 dark:text-slate-300">
                <span className="text-slate-400">SHA-256:</span>{' '}
                <code className="text-[11px] break-all">{data.caSha256Fingerprint}</code>
              </div>
            </div>
          </div>

          <div className="space-y-2">
            <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">
              Включённые в сертификат адреса Subject Alternative Name (DNS и IP)
            </div>
            {data.dnsSans.length === 0 && data.ipSans.length === 0 ? (
              <div className="text-xs text-slate-500">В загруженном сертификате не указаны расширения SAN.</div>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {data.dnsSans.map((d) => (
                  <Badge key={`dns-${d}`} variant="info">
                    DNS: {d}
                  </Badge>
                ))}
                {data.ipSans.map((ip) => (
                  <Badge key={`ip-${ip}`} variant="neutral">
                    IP: {ip}
                  </Badge>
                ))}
              </div>
            )}
          </div>
        </CardBody>
      </Card>

      {/* Загрузка своего CA-сертификата или готового корпоративного сертификата сервера */}
      <Card>
        <CardHeader className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 font-semibold text-sm text-slate-900 dark:text-slate-100">
              <FileKey2 className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
              <span>Добавить свой CA-сертификат или готовый сертификат сервера</span>
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              Поддерживаются ключи RSA и ECDSA (P-256/P-384/P-521), форматы PEM (PKCS#8, PKCS#1, SEC1, в том числе с паролем) и PKCS#12 (<code>.p12</code> / <code>.pfx</code>). Применяется мгновенно без рестарта сервера.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-100/80 dark:bg-slate-800 p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setImportKind('ca')}
                className={`rounded-md px-3 py-1 font-medium cursor-pointer transition-colors ${
                  importKind === 'ca'
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-600 dark:text-slate-300 hover:text-slate-900'
                }`}
              >
                Свой CA (сертификат + ключ CA)
              </button>
              <button
                type="button"
                onClick={() => setImportKind('server')}
                className={`rounded-md px-3 py-1 font-medium cursor-pointer transition-colors ${
                  importKind === 'server'
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-600 dark:text-slate-300 hover:text-slate-900'
                }`}
              >
                Готовый сертификат сервера
              </button>
            </div>

            <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-100/80 dark:bg-slate-800 p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setImportFormat('pem')}
                className={`rounded-md px-2.5 py-1 font-medium cursor-pointer transition-colors ${
                  importFormat === 'pem'
                    ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                    : 'text-slate-600 dark:text-slate-300'
                }`}
              >
                PEM (.crt + .key)
              </button>
              <button
                type="button"
                onClick={() => setImportFormat('p12')}
                className={`rounded-md px-2.5 py-1 font-medium cursor-pointer transition-colors ${
                  importFormat === 'p12'
                    ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                    : 'text-slate-600 dark:text-slate-300'
                }`}
              >
                PKCS#12 (.p12 / .pfx)
              </button>
            </div>
          </div>
        </CardHeader>

        <CardBody className="space-y-3.5">
          {importKind === 'ca' ? (
            <div className="rounded-lg bg-indigo-50/70 dark:bg-indigo-950/30 border border-indigo-200/70 dark:border-indigo-500/30 px-3 py-2 text-xs text-indigo-950 dark:text-indigo-200">
              <strong>Режим «Свой CA»:</strong> вы загружаете ваш корневой или промежуточный CA вместе с закрытым ключом CA. Сервер <code>k6-lab</code> автоматически выпустит от вашего CA серверный TLS-сертификат со всеми DNS-именами и IP-адресами стенда (и будет продлевать его от вашего CA). Все ПК в компании, где ваш CA уже добавлен в доверенные, сразу откроют <code>https://…:{data.httpsPort}</code> без предупреждений.
            </div>
          ) : (
            <div className="rounded-lg bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 px-3 py-2 text-xs text-slate-700 dark:text-slate-300">
              <strong>Режим «Готовый сертификат сервера»:</strong> используйте, если корпоративный УЦ (PKI / Vault / FreeIPA / AD CS) выдал вам готовый сертификат и закрытый ключ для этого сервера без передачи ключа самого CA. Вы также можете приложить сертификат корпоративного CA (цепочку), чтобы клиенты могли скачивать его со стенда.
            </div>
          )}

          {importFormat === 'pem' ? (
            <div className="space-y-3">
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
                      {importKind === 'ca'
                        ? 'Сертификат вашего CA (или цепочка Intermediate + Root CA в PEM)'
                        : 'Сертификат сервера (PEM)'}
                    </label>
                    <label className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer">
                      <FolderOpen className="h-3.5 w-3.5" />
                      <span>Из файла…</span>
                      <input
                        type="file"
                        accept=".crt,.pem,.cer,text/plain"
                        className="hidden"
                        onChange={(e) => void handleLoadTextFile(e, setCertPem)}
                      />
                    </label>
                  </div>
                  <Textarea
                    rows={6}
                    className="font-mono text-[11px]"
                    placeholder={'-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----'}
                    value={certPem}
                    onChange={(e) => setCertPem(e.target.value)}
                  />
                </div>

                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
                      {importKind === 'ca' ? 'Закрытый ключ вашего CA (PEM)' : 'Закрытый ключ сервера (PEM)'}
                    </label>
                    <label className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer">
                      <FolderOpen className="h-3.5 w-3.5" />
                      <span>Из файла…</span>
                      <input
                        type="file"
                        accept=".key,.pem,text/plain"
                        className="hidden"
                        onChange={(e) => void handleLoadTextFile(e, setKeyPem)}
                      />
                    </label>
                  </div>
                  <Textarea
                    rows={6}
                    className="font-mono text-[11px]"
                    placeholder={'-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----'}
                    value={keyPem}
                    onChange={(e) => setKeyPem(e.target.value)}
                  />
                </div>
              </div>

              {importKind === 'server' && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
                      Сертификат корпоративного CA / промежуточная цепочка (PEM, необязательно — если ещё не включён выше)
                    </label>
                    <label className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer">
                      <FolderOpen className="h-3.5 w-3.5" />
                      <span>Из файла…</span>
                      <input
                        type="file"
                        accept=".crt,.pem,.cer,text/plain"
                        className="hidden"
                        onChange={(e) => void handleLoadTextFile(e, setCaChainPem)}
                      />
                    </label>
                  </div>
                  <Textarea
                    rows={4}
                    className="font-mono text-[11px]"
                    placeholder={'-----BEGIN CERTIFICATE-----\n... (корневой / промежуточный CA)\n-----END CERTIFICATE-----'}
                    value={caChainPem}
                    onChange={(e) => setCaChainPem(e.target.value)}
                  />
                </div>
              )}

              <div className="max-w-sm">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Пароль закрытого ключа (только если PEM-ключ зашифрован)
                </label>
                <Input
                  type="password"
                  autoComplete="new-password"
                  placeholder="Оставьте пустым для незашифрованного ключа"
                  value={keyPassword}
                  onChange={(e) => setKeyPassword(e.target.value)}
                />
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 items-end">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Файл хранилища PKCS#12 (<code>.p12</code> / <code>.pfx</code>)
                </label>
                <label className="flex items-center justify-between gap-2 rounded-lg border border-dashed border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/50 px-3 py-2 text-xs cursor-pointer hover:border-indigo-400">
                  <span className="truncate text-slate-700 dark:text-slate-200">
                    {p12FileName ? `Выбран: ${p12FileName}` : 'Нажмите, чтобы выбрать .p12 или .pfx файл…'}
                  </span>
                  <span className="inline-flex items-center gap-1 font-medium text-indigo-600 dark:text-indigo-400 shrink-0">
                    <FolderOpen className="h-3.5 w-3.5" />
                    Обзор
                  </span>
                  <input type="file" accept=".p12,.pfx,application/x-pkcs12" className="hidden" onChange={handleLoadP12File} />
                </label>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Пароль хранилища PKCS#12
                </label>
                <Input
                  type="password"
                  autoComplete="new-password"
                  placeholder="Пароль от .p12 / .pfx (если задан)"
                  value={p12Password}
                  onChange={(e) => setP12Password(e.target.value)}
                />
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
                Установить свой CA и выпустить сертификат сервера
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

      {/* Перевыпуск сертификата с кастомными SAN без рестарта (доступен для AUTO_CA и CUSTOM_CA) */}
      <Card>
        <CardHeader>
          <div className="font-semibold text-sm text-slate-900 dark:text-slate-100">
            Дополнительные имена / IP (SAN) и горячий перевыпуск серверного сертификата
          </div>
          <p className="text-xs text-slate-500 mt-0.5">
            {data.mode === 'CUSTOM_CA'
              ? 'Сервер подпишет новый SAN-сертификат вашим загруженным CA и применит его без остановки тестов.'
              : data.mode === 'CUSTOM_SERVER_CERT'
                ? 'В режиме готового сертификата сервера набор SAN фиксирован внутри загруженного сертификата. Чтобы выпускать SAN-сертификаты на сервере, загрузите свой CA с ключом или верните авто-CA k6-lab.'
                : 'Сервер автоматически включает свои сетевые IP и системный FQDN. Укажите дополнительные DNS-алиасы или VIP ниже и перевыпустите сертификат без остановки тестов.'}
          </p>
        </CardHeader>
        <CardBody className="space-y-3">
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
              Дополнительные DNS-имена или IP-адреса (по одному в строке или через запятую, поддерживаются wildcard <code>*.domain.corp</code>)
            </label>
            <Textarea
              rows={3}
              className="font-mono text-xs"
              placeholder={'k6lab.corp.internal\n*.esrt.sber.ru\n10.20.30.40'}
              value={extraSansText}
              disabled={data.mode === 'CUSTOM_SERVER_CERT'}
              onChange={(e) => setExtraSansText(e.target.value)}
            />
          </div>

          {data.mode === 'AUTO_CA' && (
            <Switch
              checked={rotateRootCa}
              onChange={setRotateRootCa}
              label="Также пересоздать корневой сертификат Root CA (включайте только при компрометации; иначе оставьте выключенным, чтобы ранее установленный k6-lab-root-ca.crt продолжал доверяться)"
            />
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <span className="text-[11px] text-slate-500">
              {data.mode === 'CUSTOM_CA'
                ? 'Подпись выполняется вашим установленным CA без его замены.'
                : `Файлы хранятся в ${data.tlsDir}.`}
            </span>
            <Button
              size="sm"
              loading={regenMut.isPending}
              disabled={data.mode === 'CUSTOM_SERVER_CERT'}
              onClick={() => regenMut.mutate()}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {data.mode === 'CUSTOM_CA'
                ? 'Перевыпустить сертификат сервера от вашего CA'
                : 'Перевыпустить сертификат на сервере'}
            </Button>
          </div>
        </CardBody>
      </Card>

      {/* Краткая памятка по доверию Root CA на рабочей станции */}
      <Card>
        <CardHeader className="flex items-center gap-2">
          <Terminal className="h-4 w-4 text-slate-500" />
          <span className="font-semibold text-sm text-slate-900 dark:text-slate-100">
            Как добавить корневой сертификат CA на рабочую станцию или в ИИ-агент
          </span>
        </CardHeader>
        <CardBody className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs text-slate-600 dark:text-slate-300">
          <div className="rounded-lg bg-slate-50 dark:bg-slate-900/60 p-3 space-y-1">
            <div className="font-semibold text-slate-800 dark:text-slate-100">Windows / macOS (браузеры Chrome, Edge)</div>
            <div>
              Если вы используете корпоративный CA, который уже установлен в организации, ничего делать не нужно. Иначе скачайте <code>k6-lab-root-ca.crt</code>:
              <ul className="list-disc pl-4 mt-1 space-y-0.5">
                <li>
                  <strong>Windows:</strong> двойной клик → Установить сертификат → <em>Доверенные корневые центры сертификации</em> (или{' '}
                  <code>certutil -user -addstore Root k6-lab-root-ca.crt</code>).
                </li>
                <li>
                  <strong>macOS:</strong> добавьте в «Связка ключей» (System/Login) → Всегда доверять.
                </li>
              </ul>
            </div>
          </div>
          <div className="rounded-lg bg-slate-50 dark:bg-slate-900/60 p-3 space-y-1">
            <div className="font-semibold text-slate-800 dark:text-slate-100">Linux / ИИ-агенты (Node.js, Cursor, Antigravity, cURL)</div>
            <pre className="font-mono text-[11px] whitespace-pre-wrap break-all text-slate-700 dark:text-slate-200 mt-1">
              {`curl -k "${data.httpsOrigin}${data.rootCaDownloadUrl}" -o k6-lab-root-ca.crt\n# Для Node/IDE:\nexport NODE_EXTRA_CA_CERTS="$PWD/k6-lab-root-ca.crt"\n# Для Linux ОС:\nsudo cp k6-lab-root-ca.crt /usr/local/share/ca-certificates/ && sudo update-ca-certificates`}
            </pre>
          </div>
        </CardBody>
      </Card>
    </div>
  );
}
