import { describe, expect, it, vi } from 'vitest';
import {
  createHitKeepMiddleware,
  isAICrawlerUserAgent,
  trackEvent,
  withHitKeep,
} from './index';

function createExecCtx() {
  const tasks: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      tasks.push(promise);
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  return {
    ctx,
    flush: () => Promise.all(tasks),
  };
}

describe('@hitkeep/cloudflare-worker', () => {
  it('detects common AI crawler user agents', () => {
    expect(isAICrawlerUserAgent('Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.0')).toBe(true);
    expect(isAICrawlerUserAgent('ClaudeBot/1.0; +claudebot@anthropic.com')).toBe(true);
    expect(isAICrawlerUserAgent('PerplexityBot/1.0')).toBe(true);
    expect(isAICrawlerUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0')).toBe(false);
    expect(isAICrawlerUserAgent('')).toBe(false);
  });

  it('tracks AI crawler fetches in hybrid mode without sending duplicate pageviews for normal browsers', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 202 }));
    const worker = withHitKeep(
      {
        fetch: async () =>
          new Response('<html><body>Hello</body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8', 'content-length': '31' },
          }),
      },
      {
        endpoint: 'https://cloud.hitkeep.com/',
        token: 'hk_test_token',
        siteId: '11111111-1111-1111-1111-111111111111',
        mode: 'hybrid',
        fetch: fetchMock,
      },
    );

    // 1. Normal browser request -> no ai-fetch, no server pageview (hk.js handles it)
    const browserCtx = createExecCtx();
    const browserRes = await worker.fetch!(
      new Request('https://kitaatlas.de/berlin/kita-a', {
        headers: { 'user-agent': 'Mozilla/5.0 Chrome/131.0.0.0', 'cf-connecting-ip': '203.0.113.10' },
      }),
      {},
      browserCtx.ctx,
    );
    await browserCtx.flush();
    expect(browserRes.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();

    // 2. AI crawler request -> sends POST /api/sites/{siteId}/ingest/ai-fetch
    const botCtx = createExecCtx();
    const botRes = await worker.fetch!(
      new Request('https://kitaatlas.de/berlin/kita-a?ref=test', {
        headers: { 'user-agent': 'GPTBot/1.0', 'cf-connecting-ip': '198.51.100.7' },
      }),
      {},
      botCtx.ctx,
    );
    await botCtx.flush();
    expect(botRes.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [calledUrl, calledInit] = fetchMock.mock.calls[0]!;
    expect(calledUrl).toBe('https://cloud.hitkeep.com/api/sites/11111111-1111-1111-1111-111111111111/ingest/ai-fetch');
    expect((calledInit?.headers as Record<string, string>)['Authorization']).toBe('Bearer hk_test_token');
    expect((calledInit?.headers as Record<string, string>)['X-Forwarded-For']).toBe('198.51.100.7');
    const body = JSON.parse(String(calledInit?.body));
    expect(body).toMatchObject({
      path: '/berlin/kita-a',
      hostname: 'kitaatlas.de',
      status_code: 200,
      content_type: 'text/html; charset=utf-8',
      bytes_served: 31,
      user_agent: 'GPTBot/1.0',
    });
  });

  it('proxies first-party /hk/hk.js and /hk/ingest* and rejects unknown paths under /hk', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('/* hk.js */', { status: 200, headers: { 'content-type': 'application/javascript' } }),
    );
    const originFetch = vi.fn();
    const worker = withHitKeep(
      { fetch: originFetch },
      {
        endpoint: 'https://cloud.hitkeep.com',
        token: 'hk_proxy_token',
        mode: 'hybrid',
        fetch: fetchMock,
      },
    );

    const { ctx } = createExecCtx();
    const scriptRes = await worker.fetch!(
      new Request('https://kitaatlas.de/hk/hk.js', { headers: { 'cf-connecting-ip': '203.0.113.5' } }),
      {},
      ctx,
    );
    expect(scriptRes.status).toBe(200);
    expect(scriptRes.headers.get('cache-control')).toBe('private, max-age=60');
    expect(originFetch).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls[0]![0]).toBe('https://cloud.hitkeep.com/hk.js');

    const ingestRes = await worker.fetch!(
      new Request('https://kitaatlas.de/hk/ingest/visible-time', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'cf-connecting-ip': '203.0.113.5',
          'sec-ch-ua-mobile': '?1',
          'sec-ch-ua-platform': '"Android"',
          origin: 'https://kitaatlas.de',
        },
        body: JSON.stringify({ page_id: 'abc', ms: 1200 }),
      }),
      {},
      ctx,
    );
    expect(ingestRes.status).toBe(200);
    const [ingestUrl, ingestInit] = fetchMock.mock.calls[1]!;
    expect(ingestUrl).toBe('https://cloud.hitkeep.com/ingest/visible-time');
    expect((ingestInit?.headers as Headers).get('x-forwarded-for')).toBe('203.0.113.5');
    expect((ingestInit?.headers as Headers).get('x-hitkeep-visitor-ip')).toBe('203.0.113.5');
    expect((ingestInit?.headers as Headers).get('authorization')).toBe('Bearer hk_proxy_token');

    expect((ingestInit?.headers as Headers).get('sec-ch-ua-mobile')).toBe('?1');
    expect((ingestInit?.headers as Headers).get('sec-ch-ua-platform')).toBe('"Android"');
    expect(ingestInit?.cf).toBeUndefined();

    const blockedRes = await worker.fetch!(new Request('https://kitaatlas.de/hk/admin'), {}, ctx);
    expect(blockedRes.status).toBe(404);
  });

  it.each([
    ['GET', 200, 'public, max-age=31536000, immutable', 'no-store'],
    ['HEAD', 200, 'public, max-age=3600, s-maxage=86400', 'public, max-age=60, s-maxage=300'],
    ['GET', 200, 'private, max-age=10', 'private, max-age=10'],
    ['HEAD', 304, 'no-cache', 'no-cache'],
    ['GET', 200, 'no-store', 'no-store'],
    ['GET', 503, 'public, max-age=60', 'no-store'],
  ] as const)('bounds tracker caching for %s %i with %s', async (method, status, policy, expected) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, {
      status, headers: { 'cache-control': policy, etag: '"tracker"' },
    }));
    const proxy = createHitKeepMiddleware({ endpoint: 'https://analytics.example', token: 'site-token', fetch: fetchMock });
    const response = await proxy(new Request('https://site.example/hk/hk.js?v=2&ref=private', {
      method, headers: { 'if-none-match': '"old"', authorization: 'private', cookie: 'private' },
    }), {}, createExecCtx().ctx, vi.fn());
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://analytics.example/hk.js?v=2');
    expect(init?.cf?.cacheTtlByStatus).toEqual({ '100-599': -1 });
    const headers = new Headers(init?.headers);
    expect(headers.get('if-none-match')).toBe('"old"');
    expect(headers.has('authorization')).toBe(false);
    expect(headers.has('cookie')).toBe(false);
    expect(response.status).toBe(status);
    expect(response.headers.get('etag')).toBe('"tracker"');
    expect(response.headers.get('cache-control')).toBe(expected);
  });

  it('reports a search crawler once and preserves its HTTP identity when the tracker reports Chrome', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 202 }));
    const proxy = createHitKeepMiddleware({
      endpoint: 'https://analytics.example', token: 'site-token', siteId: 'test-site', fetch: fetchMock,
    });
    const browser = 'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36';
    const userAgent = browser + '; compatible; OAI-SearchBot/1.4; +https://openai.com/searchbot';
    const headers = { 'user-agent': userAgent, 'cf-connecting-ip': '198.51.100.7' };
    const { ctx, flush } = createExecCtx();
    const next = vi.fn(() => new Response('<p>Example</p>', { headers: { 'content-type': 'text/html' } }));
    await proxy(new Request('https://site.example/guide', { headers }), {}, ctx, next);
    await flush();
    const body = JSON.stringify({ path: '/guide', ua: browser });
    await proxy(new Request('https://site.example/hk/ingest', { method: 'POST', headers, body }), {}, ctx, next);
    await flush();
    expect(next).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [aiURL, ai] = fetchMock.mock.calls[0]!;
    expect(aiURL).toBe('https://analytics.example/api/sites/test-site/ingest/ai-fetch');
    expect(JSON.parse(String(ai?.body))).toMatchObject({ path: '/guide', user_agent: userAgent });
    const [url, ingest] = fetchMock.mock.calls[1]!;
    expect(url).toBe('https://analytics.example/ingest');
    expect(new Headers(ingest?.headers).get('user-agent')).toBe(userAgent);
    expect(await new Response(ingest?.body).text()).toBe(body);
  });

  it('only asserts a visitor IP supplied by the Cloudflare edge', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 202 }));
    const proxy = createHitKeepMiddleware({ endpoint: 'https://analytics.example', token: 'site-token', fetch: fetchMock });
    await proxy(new Request('https://site.example/hk/ingest', {
      method: 'POST', headers: { 'x-forwarded-for': '192.0.2.7', 'x-hitkeep-visitor-ip': '192.0.2.7' },
    }), {}, createExecCtx().ctx, vi.fn());
    const headers = new Headers(fetchMock.mock.calls[0]![1]?.headers);
    expect(headers.has('authorization')).toBe(false);
    expect(headers.has('x-forwarded-for')).toBe(false);
    expect(headers.has('x-hitkeep-visitor-ip')).toBe(false);
  });

  it('tracks HTML pageviews in server-only mode, skips static/prefetch/DNT, and strips query on 4xx/5xx', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 202 }));
    const middleware = createHitKeepMiddleware({
      endpoint: 'https://cloud.hitkeep.com',
      token: 'hk_srv_token',
      mode: 'server-only',
      excludePaths: ['/admin'],
      fetch: fetchMock,
    });

    const { ctx, flush } = createExecCtx();
    const htmlOk = () =>
      new Response('<html>ok</html>', { status: 200, headers: { 'content-type': 'text/html' } });

    // Valid HTML 200
    await middleware(
      new Request('https://kitaatlas.de/ratgeber?utm_source=google', {
        headers: {
          'user-agent': 'Mozilla/5.0',
          'cf-connecting-ip': '198.51.100.22',
          referer: 'https://www.google.de/',
          'accept-language': 'de-DE,de;q=0.9',
        },
      }),
      {},
      ctx,
      htmlOk,
    );

    // 404 with sensitive query token -> query must be stripped
    await middleware(
      new Request('https://kitaatlas.de/missing-kita?token=secret123', {
        headers: { 'user-agent': 'Mozilla/5.0', 'cf-connecting-ip': '198.51.100.22' },
      }),
      {},
      ctx,
      () => new Response('<html>404</html>', { status: 404, headers: { 'content-type': 'text/html' } }),
    );

    // Skipped cases: static asset, prefetch, DNT, excluded path, JSON response
    await middleware(
      new Request('https://kitaatlas.de/app.js', {
        headers: { 'user-agent': 'Mozilla/5.0', 'cf-connecting-ip': '198.51.100.22' },
      }),
      {},
      ctx,
      htmlOk,
    );
    await middleware(
      new Request('https://kitaatlas.de/prefetch-me', {
        headers: { 'user-agent': 'Mozilla/5.0', 'cf-connecting-ip': '198.51.100.22', 'sec-purpose': 'prefetch' },
      }),
      {},
      ctx,
      htmlOk,
    );
    await middleware(
      new Request('https://kitaatlas.de/dnt-page', {
        headers: { 'user-agent': 'Mozilla/5.0', 'cf-connecting-ip': '198.51.100.22', dnt: '1' },
      }),
      {},
      ctx,
      htmlOk,
    );
    await middleware(
      new Request('https://kitaatlas.de/admin/dashboard', {
        headers: { 'user-agent': 'Mozilla/5.0', 'cf-connecting-ip': '198.51.100.22' },
      }),
      {},
      ctx,
      htmlOk,
    );
    await middleware(
      new Request('https://kitaatlas.de/api/data', {
        headers: { 'user-agent': 'Mozilla/5.0', 'cf-connecting-ip': '198.51.100.22' },
      }),
      {},
      ctx,
      () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    );

    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const firstBody = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
    expect(firstBody).toMatchObject({
      url: 'https://kitaatlas.de/ratgeber?utm_source=google',
      visitor_ip: '198.51.100.22',
      referrer: 'https://www.google.de/',
      language: 'de-DE',
      status_code: 200,
    });

    const secondBody = JSON.parse(String(fetchMock.mock.calls[1]![1]?.body));
    expect(secondBody.url).toBe('https://kitaatlas.de/missing-kita');
    expect(secondBody.status_code).toBe(404);
  });

  it('fails open without affecting origin response when HitKeep is unreachable', async () => {
    const onError = vi.fn();
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new Error('network down'));
    const worker = withHitKeep<{ HITKEEP_URL: string; HITKEEP_TOKEN: string; HITKEEP_SITE_ID: string }>(
      { fetch: async () => new Response('ok', { status: 200 }) },
      (env) => ({
        endpoint: env.HITKEEP_URL,
        token: env.HITKEEP_TOKEN,
        siteId: env.HITKEEP_SITE_ID,
        mode: 'ai-fetch',
        fetch: fetchMock,
        onError,
      }),
    );

    const { ctx, flush } = createExecCtx();
    const res = await worker.fetch!(
      new Request('https://kitaatlas.de/', { headers: { 'user-agent': 'ClaudeBot/1.0' } }),
      {
        HITKEEP_URL: 'https://cloud.hitkeep.com',
        HITKEEP_TOKEN: 'tok',
        HITKEEP_SITE_ID: '11111111-1111-1111-1111-111111111111',
      },
      ctx,
    );
    await flush();
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('sends server-side custom events via trackEvent', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 202 }));
    await trackEvent({
      endpoint: 'https://cloud.hitkeep.com',
      token: 'hk_tok',
      url: 'https://kitaatlas.de/kontakt',
      name: 'lead_submitted',
      visitorIp: '198.51.100.22',
      userAgent: 'Mozilla/5.0',
      properties: { city: 'Berlin' },
      fetch: fetchMock,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://cloud.hitkeep.com/api/ingest/server/event');
    expect(JSON.parse(String(init?.body))).toMatchObject({
      name: 'lead_submitted',
      properties: { city: 'Berlin' },
    });
  });
});
