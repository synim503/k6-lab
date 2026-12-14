import React, { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  Lock,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { Badge, Button, Card, CardBody, CardHeader, Spinner, Switch, Textarea } from '@/components/ui/primitives';

export interface TlsStatusResponse {
  enabled: boolean;
  active: boolean;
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
  serialHex: string;
  notBefore: string;
  notAfter: string;
  daysRemaining: number;
  sha256Fingerprint: string;
  caSubject: string;
  caNotAfter: string;
  caSha256Fingerprint: string;
  dnsSans: string[];
  ipSans: string[];
  extraSans: string[];
  autoDetectedSans: string[];
}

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

export function HttpsTlsCard() {
  const qc = useQueryClient();
  const [extraSansText, setExtraSansText] = useState('');
  const [rotateRootCa, setRotateRootCa] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [hydrated, setHydrated] = useState(false);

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

  const regenMut = useMutation({
    mutationFn: () => {
      const list = extraSansText
        .split(/[\n,;]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      return apiFetch<TlsStatusResponse & { hotReloaded?: boolean; rotatedRootCa?: boolean }>('/api/v1/tls/regenerate', {
        method: 'POST',
        body: {
          extraSans: list,
          rotateRootCa,
          includeCurrentHost: true,
        },
      });
    },
    onSuccess: (res) => {
      setExtraSansText((res.extraSans || []).join('\n'));
      setRotateRootCa(false);
      qc.invalidateQueries({ queryKey: ['tls-status'] });
      qc.invalidateQueries({ queryKey: ['mcp-info'] });
      toast.success(
        res.hotReloaded
          ? 'Сертификат перевыпущен на сервере и применён к HTTPS-порту без перезапуска'
          : 'Сертификат перевыпущен и сохранён на сервере'
      );
    },
    onError: (e: Error) => toast.error(e.message || 'Не удалось перевыпустить сертификат'),
  });

  if (isLoading && !data) {
    return <Spinner label="Загрузка параметров HTTPS и TLS-сертификатов…" />;
  }
  if (!data) return null;

  const isOnHttps = window.location.protocol === 'https:';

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
                  Встроенный HTTPS-сервер и автогенерация сертификатов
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
                {isOnHttps && (
                  <Badge variant="info">
                    <Lock className="h-3 w-3" />
                    Текущая сессия по HTTPS
                  </Badge>
                )}
              </div>
              <p className="text-xs text-slate-500 mt-0.5">
                Сервер сам выпускает локальный корневой центр сертификации (Root CA, 10 лет) и серверный SAN-сертификат (397 дней с автопродлением) в каталоге <code>{data.tlsDir}</code>.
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
              Скачать Root CA (k6-lab-root-ca.crt)
            </a>
            <a
              href={data.serverCertDownloadUrl}
              download="k6-lab-server.crt"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors"
            >
              <Download className="h-3.5 w-3.5" />
              Сертификат сервера (.crt)
            </a>
          </div>
        </CardHeader>

        <CardBody className="space-y-4">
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
              <div className="font-semibold text-slate-900 dark:text-slate-100">Серверный сертификат (Leaf TLS)</div>
              <div className="text-slate-600 dark:text-slate-300">
                <span className="text-slate-400">Subject:</span> <code className="break-all">{data.subject}</code>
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
              <div className="font-semibold text-slate-900 dark:text-slate-100">Локальный корневой центр (Root CA)</div>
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
          </div>
        </CardBody>
      </Card>

      {/* Перевыпуск сертификата с кастомными SAN без рестарта */}
      <Card>
        <CardHeader>
          <div className="font-semibold text-sm text-slate-900 dark:text-slate-100">
            Дополнительные имена / IP (SAN) и горячий перевыпуск сертификата
          </div>
          <p className="text-xs text-slate-500 mt-0.5">
            Сервер автоматически включает свои сетевые IP и системный FQDN. Если к стенду обращаются по внешнему DNS-алиасу, балансировщику или VIP, укажите их ниже и перевыпустите сертификат — он применится мгновенно без остановки тестов.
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
              onChange={(e) => setExtraSansText(e.target.value)}
            />
          </div>

          <Switch
            checked={rotateRootCa}
            onChange={setRotateRootCa}
            label="Также пересоздать корневой сертификат Root CA (включайте только при компрометации; иначе оставьте выключенным, чтобы ранее установленный k6-lab-root-ca.crt продолжал доверяться)"
          />

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <span className="text-[11px] text-slate-500">
              Файлы сохраняются в <code>{data.tlsDir}</code> и автоматически переносятся при обновлении <code>./install.sh</code>.
            </span>
            <Button size="sm" loading={regenMut.isPending} onClick={() => regenMut.mutate()}>
              <RefreshCw className="h-3.5 w-3.5" />
              Перевыпустить сертификат на сервере
            </Button>
          </div>
        </CardBody>
      </Card>

      {/* Краткая памятка по доверию Root CA на рабочей станции */}
      <Card>
        <CardHeader className="flex items-center gap-2">
          <Terminal className="h-4 w-4 text-slate-500" />
          <span className="font-semibold text-sm text-slate-900 dark:text-slate-100">
            Как убрать предупреждение браузера / IDE об автосгенерированном сертификате (один раз)
          </span>
        </CardHeader>
        <CardBody className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs text-slate-600 dark:text-slate-300">
          <div className="rounded-lg bg-slate-50 dark:bg-slate-900/60 p-3 space-y-1">
            <div className="font-semibold text-slate-800 dark:text-slate-100">Windows / macOS (браузеры Chrome, Edge)</div>
            <div>
              Скачайте <code>k6-lab-root-ca.crt</code> кнопкой выше:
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
