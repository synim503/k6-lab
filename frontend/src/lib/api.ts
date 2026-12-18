export class ApiError extends Error {
  status: number;
  data: unknown;

  constructor(message: string, status: number, data?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

let csrfToken: string | null = null;
let csrfHeader = 'X-CSRF-TOKEN';
let csrfInFlight: Promise<void> | null = null;

export function setCsrf(token: string | null | undefined, header?: string | null) {
  if (token !== undefined) csrfToken = token;
  if (header) csrfHeader = header;
}

function readCookieCsrfToken(): string | null {
  if (typeof document === 'undefined' || !document.cookie) return null;
  const parts = document.cookie.split(';');
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (name === 'XSRF-TOKEN') {
      try {
        const val = decodeURIComponent(part.slice(eq + 1).trim());
        if (val) return val;
      } catch {
        const val = part.slice(eq + 1).trim();
        if (val) return val;
      }
    }
  }
  return null;
}

function resolveCurrentCsrfToken(): string | null {
  return readCookieCsrfToken() || csrfToken;
}

export function getCsrf() {
  return { token: resolveCurrentCsrfToken(), header: csrfHeader };
}

async function ensureCsrf(forceRefresh = false): Promise<void> {
  if (!forceRefresh && resolveCurrentCsrfToken()) return;
  if (csrfInFlight) return csrfInFlight;
  csrfInFlight = (async () => {
    try {
      const res = await fetch('/api/v1/auth/csrf', {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      });
      if (res.ok) {
        const json = await res.json();
        setCsrf(json.csrfToken, json.csrfHeader);
      }
    } finally {
      csrfInFlight = null;
    }
  })();
  return csrfInFlight;
}

function isLikelyCsrfForbidden(data: unknown, hadSentCsrf: boolean): boolean {
  if (!hadSentCsrf) return true;
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    if (obj.csrf === true) return true;
    if (obj.csrf === false) return false;
    const code = typeof obj.code === 'string' ? obj.code : '';
    if (/csrf/i.test(code)) return true;
    const msg = `${typeof obj.error === 'string' ? obj.error : ''} ${typeof obj.message === 'string' ? obj.message : ''}`;
    if (/csrf/i.test(msg)) return true;
    // Обычный RBAC 403 ("Недостаточно прав") не должен вызывать сброс CSRF и повтор мутации
    return false;
  }
  if (typeof data === 'string') {
    return /csrf/i.test(data);
  }
  return false;
}

export interface ApiFetchOptions extends Omit<RequestInit, 'body'> {
  body?: unknown;
  rawBody?: BodyInit;
  skipAuthRedirect?: boolean;
  allowOkFalse?: boolean;
}

export async function apiFetch<T = any>(url: string, options: ApiFetchOptions = {}): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  const isMutating = method !== 'GET' && method !== 'HEAD';
  if (isMutating && !resolveCurrentCsrfToken()) {
    await ensureCsrf();
  }

  const buildHeaders = () => {
    const h = new Headers(options.headers || {});
    if (!h.has('Accept')) h.set('Accept', 'application/json');
    h.set('X-Requested-With', 'XMLHttpRequest');
    const tok = resolveCurrentCsrfToken();
    if (isMutating && tok) {
      h.set(csrfHeader, tok);
    }
    if (options.body !== undefined && options.rawBody === undefined && !h.has('Content-Type')) {
      h.set('Content-Type', 'application/json');
    }
    return h;
  };

  const payload: BodyInit | undefined =
    options.rawBody !== undefined
      ? options.rawBody
      : options.body !== undefined
        ? JSON.stringify(options.body)
        : undefined;

  const hadSentCsrf = Boolean(resolveCurrentCsrfToken());
  let res = await fetch(url, {
    ...options,
    method,
    headers: buildHeaders(),
    body: payload,
    credentials: 'same-origin',
  });

  const parseBody = async (response: Response) => {
    const ct = response.headers.get('content-type') || '';
    const isJson = ct.includes('application/json');
    return isJson ? await response.json().catch(() => null) : await response.text().catch(() => '');
  };

  const isHtmlLoginRedirect = (response: Response, bodyData: unknown) => {
    const ct = (response.headers.get('content-type') || '').toLowerCase();
    if (response.redirected) {
      try {
        const redirectedPath = new URL(response.url, window.location.origin).pathname;
        if (/\/login(\/|$)/.test(redirectedPath)) return true;
      } catch {
        if (response.url.includes('/login')) return true;
      }
    }
    if (ct.includes('text/html') && typeof bodyData === 'string' && /<form[^>]*login|name=["']username["']/i.test(bodyData)) {
      return true;
    }
    return false;
  };

  let data = await parseBody(res);

  // Автообновление протухшего CSRF-токена и повторный запрос 1 раз (но НЕ на обычный RBAC 403)
  if (isMutating && res.status === 403 && isLikelyCsrfForbidden(data, hadSentCsrf)) {
    csrfToken = null;
    await ensureCsrf(true);
    if (resolveCurrentCsrfToken()) {
      res = await fetch(url, {
        ...options,
        method,
        headers: buildHeaders(),
        body: payload,
        credentials: 'same-origin',
      });
      data = await parseBody(res);
    }
  }

  if (isHtmlLoginRedirect(res, data)) {
    if (!options.skipAuthRedirect) {
      window.dispatchEvent(new CustomEvent('k6:unauthorized'));
    }
    throw new ApiError('Сессия истекла, выполните вход повторно', 401);
  }

  if (res.status === 401 && !options.skipAuthRedirect) {
    window.dispatchEvent(new CustomEvent('k6:unauthorized'));
  }

  if (!res.ok) {
    const errMsg =
      (data && typeof data === 'object' && 'error' in data && typeof (data as any).error === 'string' && (data as any).error) ||
      (data && typeof data === 'object' && 'message' in data && typeof (data as any).message === 'string' && (data as any).message) ||
      `Ошибка запроса (HTTP ${res.status})`;
    throw new ApiError(errMsg, res.status, data);
  }

  if (typeof data === 'string' && /^\s*<!doctype html|^\s*<html/i.test(data)) {
    throw new ApiError('Сервер вернул HTML вместо JSON-ответа', res.status || 500);
  }

  if (!options.allowOkFalse && data && typeof data === 'object' && 'ok' in data && (data as any).ok === false) {
    const errMsg =
      (typeof (data as any).error === 'string' && (data as any).error) ||
      (typeof (data as any).message === 'string' && (data as any).message) ||
      'Ошибка выполнения операции';
    throw new ApiError(errMsg, res.status, data);
  }

  return data as T;
}

export async function apiPostForm<T = any>(url: string, params: Record<string, string | number | boolean | (string | number)[] | null | undefined>): Promise<T> {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) {
      for (const item of v) sp.append(k, String(item));
    } else {
      sp.append(k, String(v));
    }
  }
  return apiFetch<T>(url, {
    method: 'POST',
    rawBody: sp,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
    },
  });
}

export async function apiUpload<T = any>(url: string, formData: FormData, options: Omit<ApiFetchOptions, 'method' | 'rawBody' | 'body'> = {}): Promise<T> {
  const headers = new Headers(options.headers || {});
  if (!headers.has('Accept')) headers.set('Accept', 'application/json');
  return apiFetch<T>(url, {
    ...options,
    method: 'POST',
    rawBody: formData,
    headers,
  });
}
