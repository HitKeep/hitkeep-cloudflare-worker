# `@hitkeep/cloudflare-worker` (Beta)

Zero-dependency, drop-in Cloudflare Workers integration for [HitKeep](https://hitkeep.com) analytics.

- **Non-blocking:** all ingest calls run inside `ctx.waitUntil(...)` with a 3s abort timeout and fail-open error handling (0 ms added TTFB).
- **Browser and crawler data:** defaults to `hybrid` mode so you can keep `hk.js` for Visible Time, Web Vitals, and clicks while the Worker adds AI-crawler tracking and first-party proxying.
- **Privacy-first:** strips query strings on `4xx`/`5xx` server pageviews, respects `DNT: 1`, and forwards `CF-Connecting-IP` transiently without storing raw IPs.

## Install (Beta)

```bash
npm install @hitkeep/cloudflare-worker@beta
# or directly from GitHub while beta npm publishing is being enabled:
npm install github:HitKeep/hitkeep-cloudflare-worker
```

## Upgrading a hybrid proxy from before beta.5

**Change the script URL once when you deploy the updated Worker.** Older responses could carry `max-age=31536000, immutable`. Updating the Worker leaves existing browser and edge copies in place.

1. Replace the existing script’s `src` in your shared HTML with `/hk/hk.js?v=20261211`. Use an unused version and keep it stable. Keep your own proxy prefix and tracker options.
2. Refresh cached HTML. If a custom cache key ignores query strings, include `v` in the key or purge the affected script at the edge. Returning browsers still need the new URL.
3. In the Network panel, check the new script response for `visible-time`. With visible time enabled, leave the page in view for a few seconds and switch tabs. Look for `POST /hk/ingest/visible-time` with status `202`. Confirm the data in HitKeep before marking the gap as resolved.

## Quick Start (1-Command OAuth Setup)

```bash
npx @hitkeep/cloudflare-worker@beta init --url https://cloud.hitkeep.eu
```

This opens HitKeep's OAuth consent screen in your browser, lets you pick a site, mints a revocable site-scoped ingest token, pipes `HITKEEP_TOKEN` directly into `wrangler secret put` (never printed or committed), and scaffolds `functions/_middleware.ts` for Cloudflare Pages.

## Quick Start: Wrap an Existing Worker

```ts
import { withHitKeep } from '@hitkeep/cloudflare-worker';

interface Env {
  HITKEEP_URL: string;     // e.g. "https://cloud.hitkeep.com"
  HITKEEP_TOKEN: string;   // API client token (secret)
  HITKEEP_SITE_ID: string; // Site UUID (for AI-crawler fetches)
}

const app: ExportedHandler<Env> = {
  async fetch(request, env, ctx) {
    return new Response('Hello from my Worker', {
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  },
};

export default withHitKeep(app, (env) => ({
  endpoint: env.HITKEEP_URL,
  token: env.HITKEEP_TOKEN,
  siteId: env.HITKEEP_SITE_ID,
  mode: 'hybrid', // default
}));
```

In hybrid mode, replace the existing tracker tag on your site. Keep any tracker options you already use.

```html
<script defer src="/hk/hk.js?v=20261211"></script>
```

`hk.js` automatically derives `/hk/ingest`, `/hk/ingest/event`, `/hk/ingest/web-vitals`, and `/hk/ingest/visible-time` from its own URL — no extra attributes required.

The Worker reports matching page requests such as `OAI-SearchBot` through AI fetch ingest. If a crawler also runs JavaScript, the proxy forwards the browser POST with its original `User-Agent`. Preserve that header in custom middleware so HitKeep can distinguish crawler traffic from visits.

## Modes

| Mode | Use when | What the Worker does |
|---|---|---|
| `'hybrid'` *(default)* | You use `hk.js` in the browser | Tracks AI crawlers (`POST /api/sites/{id}/ingest/ai-fetch`) + proxies `/hk/hk.js` & `/hk/ingest*` first-party. Optional `trackServerErrors: true` for `5xx` fallback. |
| `'ai-fetch'` | You already use a HitKeep Cloud custom tracking domain | Tracks AI crawlers only (`ai_fetches` table). Zero overlap with `hk.js`. |
| `'server-only'` | You do **not** load `hk.js` | Tracks HTML pageviews (`POST /api/ingest/server/pageview`) + AI crawlers. Skips assets, redirects, prefetch, JSON/API, and `DNT: 1`. |

## Standalone Proxy Worker (No Existing Worker Code)

```ts
import { createHitKeepProxyWorker } from '@hitkeep/cloudflare-worker';

export default createHitKeepProxyWorker((env: {
  HITKEEP_URL: string;
  HITKEEP_TOKEN: string;
  HITKEEP_SITE_ID: string;
}) => ({
  endpoint: env.HITKEEP_URL,
  token: env.HITKEEP_TOKEN,
  siteId: env.HITKEEP_SITE_ID,
  mode: 'hybrid',
}));
```

## Composable Middleware (Hono / Pages Functions / Custom Routers)

```ts
import { createHitKeepMiddleware } from '@hitkeep/cloudflare-worker';

const hitkeep = createHitKeepMiddleware({
  endpoint: 'https://cloud.hitkeep.com',
  token: '...',
  siteId: '...',
  mode: 'hybrid',
});

// Inside your handler:
return hitkeep(request, env, ctx, () => handleRequest(request, env, ctx));
```

## License

MIT
