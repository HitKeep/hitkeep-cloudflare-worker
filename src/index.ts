import { crawlerProducts } from './crawler-products.js';

export type HitKeepMode = 'hybrid' | 'ai-fetch' | 'server-only';

export interface HitKeepWorkerOptions {
  /** Base URL of your HitKeep instance, e.g. "https://cloud.hitkeep.com" or "https://analytics.example.com". */
  endpoint: string;
  /** HitKeep API client bearer token (requires `ingest:write` for pageviews/events and `PermSiteManageData` for AI fetches). */
  token?: string;
  /** HitKeep site UUID. Required for AI-crawler fetch ingestion (`POST /api/sites/{siteId}/ingest/ai-fetch`). */
  siteId?: string;
  /**
   * Integration mode:
   * - `'hybrid'` (default, recommended with `hk.js`): tracks AI crawlers + proxies `/hk/*` first-party script & ingest. Zero double-counting with `hk.js`.
   * - `'ai-fetch'`: tracks AI crawlers only (ideal if you already use a HitKeep Cloud custom tracking domain).
   * - `'server-only'`: tracks HTML pageviews server-side + AI crawlers (for sites without `hk.js`).
   */
  mode?: HitKeepMode;
  /** Path prefix for first-party proxy in `'hybrid'` mode. Defaults to `'/hk'`. Set to `false` to disable proxying. */
  proxyPrefix?: string | false;
  /**
   * When `true` in `'hybrid'` mode, also reports `5xx` HTML responses via `POST /api/ingest/server/pageview`
   * (where browser `hk.js` typically cannot execute). Defaults to `false`.
   */
  trackServerErrors?: boolean;
  /**
   * Controls which user agents are forwarded to `/ingest/ai-fetch`.
   * - `'auto'` (default): matches declared search and training crawlers, excluding assistants.
   * - `'all'`: forwards every request's user-agent to HitKeep for server-side classification.
   */
  aiUserAgents?: 'auto' | 'all';
  /** Path prefixes or regexes to skip for pageviews and AI fetches. */
  excludePaths?: ReadonlyArray<string | RegExp>;
  /** Set `true` to still track requests with `DNT: 1`. Defaults to `false`. */
  collectDnt?: boolean;
  /** Timeout in milliseconds for background HitKeep ingest calls. Defaults to `3000`. */
  timeoutMs?: number;
  /** Optional custom `fetch` implementation (useful in tests). */
  fetch?: typeof fetch;
  /** Optional error callback for diagnostics; never throws into origin responses. */
  onError?: (error: unknown, context: { kind: 'ai-fetch' | 'pageview' | 'event' | 'proxy' }) => void;
}

export type HitKeepOptionsProvider<Env = unknown> =
  | HitKeepWorkerOptions
  | ((env: Env, request: Request) => HitKeepWorkerOptions);

export interface TrackAIFetchInput {
  endpoint: string;
  siteId: string;
  token: string;
  path: string;
  hostname?: string;
  statusCode: number;
  contentType?: string;
  responseMs?: number;
  bytesServed?: number;
  userAgent: string;
  visitorIp?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export interface TrackPageviewInput {
  endpoint: string;
  token: string;
  url: string;
  visitorIp: string;
  userAgent: string;
  referrer?: string;
  language?: string;
  dnt?: boolean;
  statusCode?: number;
  timestamp?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export interface TrackEventInput {
  endpoint: string;
  token: string;
  url: string;
  name: string;
  visitorIp: string;
  userAgent: string;
  properties?: Record<string, unknown>;
  referrer?: string;
  dnt?: boolean;
  eventId?: string;
  timestamp?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

const STATIC_ASSET_EXT =
  /\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|eot|otf|mp4|webm|mp3|ogg|wav|pdf|zip|gz|br|xml|txt|json|webmanifest)$/i;

const ALLOWED_PROXY_GET_PATHS = new Set(['/hk.js', '/hk-vitals.js', '/hk-web-vitals.js']);
const ALLOWED_PROXY_POST_PATHS = new Set([
  '/ingest',
  '/ingest/event',
  '/ingest/web-vitals',
  '/ingest/visible-time',
]);

export function isAICrawlerUserAgent(userAgent: string | null | undefined): boolean {
  if (!userAgent || !/bot|crawl|spider/i.test(userAgent)) return false;
  for (const field of userAgent.toLowerCase().split(/[ \t;(),]+/)) {
    const product = field.split('/', 1)[0];
    if (product && crawlerProducts.has(product)) return true;
  }
  return false;
}

function normalizeEndpoint(endpoint: string): string {
  return endpoint.trim().replace(/\/+$/, '');
}

function normalizePrefix(prefix: string | false | undefined): string | null {
  if (prefix === false) return null;
  const raw = (prefix ?? '/hk').trim();
  if (!raw) return null;
  const withLeading = raw.startsWith('/') ? raw : `/${raw}`;
  return withLeading.replace(/\/+$/, '') || '/hk';
}

function isExcludedPath(pathname: string, rules?: ReadonlyArray<string | RegExp>): boolean {
  if (!rules || rules.length === 0) return false;
  for (const rule of rules) {
    if (typeof rule === 'string') {
      if (pathname === rule || pathname.startsWith(rule)) return true;
    } else {
      if (rule.global || rule.sticky) rule.lastIndex = 0;
      if (rule.test(pathname)) return true;
    }
  }
  return false;
}

function isSpeculativeRequest(headers: Headers): boolean {
  const candidates = [
    headers.get('purpose'),
    headers.get('sec-purpose'),
    headers.get('x-purpose'),
    headers.get('x-moz'),
  ];
  for (const value of candidates) {
    if (!value) continue;
    for (const token of value.split(/[;,]/)) {
      const normalized = token.trim().toLowerCase();
      if (normalized === 'prefetch' || normalized === 'prerender' || normalized === 'preview') {
        return true;
      }
    }
  }
  return false;
}

function getClientIP(headers: Headers): string {
  const cfIp = headers.get('cf-connecting-ip')?.trim();
  if (cfIp) return cfIp;
  const xff = headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  if (xff) return xff;
  return '';
}

function sanitizeURLForStatus(rawUrl: string, statusCode: number): string {
  try {
    const parsed = new URL(rawUrl);
    if (statusCode >= 400) {
      parsed.search = '';
      parsed.hash = '';
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

async function postJSON(
  url: string,
  body: Record<string, unknown>,
  headers: Record<string, string>,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function trackAIFetch(input: TrackAIFetchInput): Promise<Response> {
  const endpoint = normalizeEndpoint(input.endpoint);
  const url = `${endpoint}/api/sites/${encodeURIComponent(input.siteId)}/ingest/ai-fetch`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${input.token}`,
  };
  if (input.visitorIp) {
    headers['X-Forwarded-For'] = input.visitorIp;
    headers['X-HitKeep-Visitor-IP'] = input.visitorIp;
  }
  const payload: Record<string, unknown> = {
    path: input.path,
    status_code: input.statusCode,
    user_agent: input.userAgent,
  };
  if (input.hostname) payload.hostname = input.hostname;
  if (input.contentType) payload.content_type = input.contentType;
  if (typeof input.responseMs === 'number' && input.responseMs >= 0) {
    payload.response_ms = Math.round(input.responseMs);
  }
  if (typeof input.bytesServed === 'number' && input.bytesServed >= 0) {
    payload.bytes_served = Math.round(input.bytesServed);
  }
  return postJSON(url, payload, headers, input.timeoutMs ?? 3000, input.fetch ?? fetch);
}

export async function trackPageview(input: TrackPageviewInput): Promise<Response> {
  const endpoint = normalizeEndpoint(input.endpoint);
  const url = `${endpoint}/api/ingest/server/pageview`;
  const payload: Record<string, unknown> = {
    url: input.url,
    timestamp: input.timestamp ?? new Date().toISOString(),
    visitor_ip: input.visitorIp,
    user_agent: input.userAgent,
    dnt: Boolean(input.dnt),
  };
  if (input.referrer) payload.referrer = input.referrer;
  if (input.language) payload.language = input.language;
  if (typeof input.statusCode === 'number' && input.statusCode >= 100 && input.statusCode <= 599) {
    payload.status_code = input.statusCode;
  }
  return postJSON(
    url,
    payload,
    { Authorization: `Bearer ${input.token}` },
    input.timeoutMs ?? 3000,
    input.fetch ?? fetch,
  );
}

export async function trackEvent(input: TrackEventInput): Promise<Response> {
  const endpoint = normalizeEndpoint(input.endpoint);
  const url = `${endpoint}/api/ingest/server/event`;
  const payload: Record<string, unknown> = {
    url: input.url,
    timestamp: input.timestamp ?? new Date().toISOString(),
    visitor_ip: input.visitorIp,
    user_agent: input.userAgent,
    name: input.name,
    properties: input.properties ?? {},
    dnt: Boolean(input.dnt),
  };
  if (input.eventId) payload.event_id = input.eventId;
  if (input.referrer) payload.referrer = input.referrer;
  return postJSON(
    url,
    payload,
    { Authorization: `Bearer ${input.token}` },
    input.timeoutMs ?? 3000,
    input.fetch ?? fetch,
  );
}

async function reportFailure(
  options: HitKeepWorkerOptions,
  kind: 'ai-fetch' | 'pageview' | 'proxy',
  status?: number,
): Promise<void> {
  try {
    const message = status ? `HitKeep request failed (HTTP ${status})` : 'HitKeep request failed';
    await options.onError?.(new Error(message), { kind });
  } catch {
    // Diagnostics must never change the response or reject the background task.
  }
}

async function observeIngest(
  request: Promise<Response>,
  options: HitKeepWorkerOptions,
  kind: 'ai-fetch' | 'pageview',
): Promise<void> {
  try {
    const response = await request;
    if (!response.ok) return reportFailure(options, kind, response.status);
  } catch {
    return reportFailure(options, kind);
  }
}

async function handleFirstPartyProxy(
  request: Request,
  subpath: string,
  options: HitKeepWorkerOptions,
): Promise<Response> {
  const fetchImpl = options.fetch ?? fetch;
  const endpoint = normalizeEndpoint(options.endpoint);
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS' && ALLOWED_PROXY_POST_PATHS.has(subpath)) {
    const origin = request.headers.get('origin') ?? '*';
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '86400',
      },
    });
  }

  const isScript = (method === 'GET' || method === 'HEAD') && ALLOWED_PROXY_GET_PATHS.has(subpath);
  const allowed = isScript || (method === 'POST' && ALLOWED_PROXY_POST_PATHS.has(subpath));
  if (!allowed) {
    return new Response('Not Found', { status: 404 });
  }
  if (!isScript && !options.collectDnt && request.headers.get('dnt') === '1') {
    return new Response(null, { status: 204 });
  }

  const upstreamHeaders = new Headers();
  const forwardHeaderNames = [
    'content-type',
    'user-agent',
    'origin',
    'referer',
    'accept',
    'accept-language',
    'dnt',
    'purpose',
    'sec-purpose',
    ...(isScript ? ['if-none-match', 'if-modified-since'] : ['sec-ch-ua-mobile', 'sec-ch-ua-platform']),
  ];
  for (const name of forwardHeaderNames) {
    const value = request.headers.get(name);
    if (value) upstreamHeaders.set(name, value);
  }
  let upstreamURL = `${endpoint}${subpath}`;
  if (isScript) {
    // A versioned script tag also bypasses legacy immutable entries at the upstream CDN.
    const version = new URL(request.url).searchParams.get('v');
    if (version && /^[A-Za-z0-9._-]{1,64}$/.test(version)) upstreamURL += `?v=${version}`;
  } else {
    const clientIp = request.headers.get('cf-connecting-ip')?.trim();
    if (clientIp) {
      upstreamHeaders.set('X-Forwarded-For', clientIp);
      if (options.token) {
        upstreamHeaders.set('Authorization', `Bearer ${options.token}`);
        upstreamHeaders.set('X-HitKeep-Visitor-IP', clientIp);
      }
    }
  }

  try {
    const upstreamResponse = await fetchImpl(upstreamURL, {
      method,
      headers: upstreamHeaders,
      body: method === 'POST' ? request.body : undefined,
      // Re-fetch mutable scripts even when a previous release was cached as immutable.
      cf: isScript ? { cacheTtlByStatus: { '100-599': -1 } } : undefined,
    });
    const responseHeaders = new Headers(upstreamResponse.headers);
    const failed = !upstreamResponse.ok && !(isScript && upstreamResponse.status === 304);
    if (failed) void reportFailure(options, 'proxy', upstreamResponse.status);
    if (isScript) {
      const policy = responseHeaders.get('cache-control') ?? 'private, max-age=60';
      const bounded = policy.replace(/\b(s-maxage|max-age)\s*=\s*"?(\d+)"?/gi, (_, name: string, age: string) =>
        `${name}=${Math.min(Number(age), name.toLowerCase() === 's-maxage' ? 300 : 60)}`);
      responseHeaders.set('Cache-Control', failed || /\bimmutable\b/i.test(policy) ? 'no-store' : bounded);
    }
    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });
  } catch {
    void reportFailure(options, 'proxy');
    return new Response(null, { status: 502, headers: { 'Cache-Control': 'no-store' } });
  }
}

function shouldTrackHtmlPageview(
  request: Request,
  response: Response,
  url: URL,
): boolean {
  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (response.status === 204 || response.status === 205) return false;
  if (response.status >= 300 && response.status < 400) return false;
  if (STATIC_ASSET_EXT.test(url.pathname)) return false;
  if (isSpeculativeRequest(request.headers)) return false;

  const contentType = response.headers.get('content-type');
  if (!contentType) return true;
  const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase();
  return mediaType === 'text/html' || mediaType === 'application/xhtml+xml';
}

export function createHitKeepMiddleware<Env = unknown>(
  optionsOrFactory: HitKeepOptionsProvider<Env>,
) {
  return async function hitkeepMiddleware(
    request: Request,
    env: Env,
    ctx: Pick<ExecutionContext, 'waitUntil'>,
    next: () => Promise<Response> | Response,
  ): Promise<Response> {
    const options =
      typeof optionsOrFactory === 'function' ? optionsOrFactory(env, request) : optionsOrFactory;
    const mode: HitKeepMode = options.mode ?? 'hybrid';
    const url = new URL(request.url);
    const proxyPrefix = mode === 'hybrid' ? normalizePrefix(options.proxyPrefix) : null;

    if (proxyPrefix && (url.pathname === proxyPrefix || url.pathname.startsWith(`${proxyPrefix}/`))) {
      const subpath = url.pathname.slice(proxyPrefix.length) || '/';
      return handleFirstPartyProxy(request, subpath, options);
    }

    const startedAt = Date.now();
    const response = await next();
    const elapsedMs = Date.now() - startedAt;

    const dnt = request.headers.get('dnt') === '1';
    if (!options.endpoint || !options.token || (dnt && !options.collectDnt) ||
        isExcludedPath(url.pathname, options.excludePaths)) {
      return response;
    }

    const userAgent = request.headers.get('user-agent') ?? '';
    const crawler = isAICrawlerUserAgent(userAgent);
    const clientIp = getClientIP(request.headers);
    if (options.siteId && (crawler || options.aiUserAgents === 'all')) {
      const length = response.headers.get('content-length');
      const task = trackAIFetch({
        endpoint: options.endpoint,
        siteId: options.siteId,
        token: options.token,
        path: url.pathname,
        hostname: url.hostname,
        statusCode: response.status,
        contentType: response.headers.get('content-type') ?? undefined,
        responseMs: elapsedMs,
        bytesServed: length && /^\d+$/.test(length) ? Number.parseInt(length, 10) : undefined,
        userAgent,
        visitorIp: clientIp || undefined,
        timeoutMs: options.timeoutMs,
        fetch: options.fetch,
      });
      ctx.waitUntil(observeIngest(task, options, 'ai-fetch'));
    }

    const shouldReportPageview =
      mode === 'server-only' || (mode === 'hybrid' && options.trackServerErrors && response.status >= 500);

    if (shouldReportPageview && !crawler && clientIp && shouldTrackHtmlPageview(request, response, url)) {
      const task = trackPageview({
        endpoint: options.endpoint,
        token: options.token,
        url: sanitizeURLForStatus(request.url, response.status),
        visitorIp: clientIp,
        userAgent,
        referrer: request.headers.get('referer') ?? undefined,
        language: request.headers.get('accept-language')?.split(',')[0]?.trim() || undefined,
        dnt,
        statusCode: response.status,
        timeoutMs: options.timeoutMs,
        fetch: options.fetch,
      });
      ctx.waitUntil(observeIngest(task, options, 'pageview'));
    }

    return response;
  };
}

/**
 * Wraps any Cloudflare Worker `ExportedHandler` with HitKeep analytics.
 */
export function withHitKeep<Env = unknown>(
  handler: ExportedHandler<Env>,
  optionsOrFactory: HitKeepOptionsProvider<Env>,
): ExportedHandler<Env> {
  const middleware = createHitKeepMiddleware(optionsOrFactory);
  return {
    ...handler,
    async fetch(
      request: Request<unknown, IncomingRequestCfProperties<unknown>>,
      env: Env,
      ctx: ExecutionContext,
    ): Promise<Response> {
      if (!handler.fetch) {
        return new Response('Not Found', { status: 404 });
      }
      return middleware(request, env, ctx, () => handler.fetch!(request, env, ctx));
    },
  };
}

/**
 * Creates a standalone Cloudflare Worker that transparently proxies your origin
 * while adding HitKeep AI-crawler tracking, first-party `/hk/*` proxying, and optional server-side pageviews.
 */
export function createHitKeepProxyWorker<Env = unknown>(
  optionsOrFactory: HitKeepOptionsProvider<Env>,
): ExportedHandler<Env> {
  return withHitKeep<Env>(
    {
      fetch(request: Request): Promise<Response> {
        return fetch(request);
      },
    },
    optionsOrFactory,
  );
}
