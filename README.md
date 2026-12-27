# HitKeep for Cloudflare Workers (beta)

Use `@hitkeep/cloudflare-worker` to forward AI crawler requests, proxy the browser tracker or record server-side pageviews. The [integration guide](https://hitkeep.com/guides/integrations/cloudflare-worker/) covers setup and privacy.

- **Background delivery.** Ingest requests run through `ctx.waitUntil(...)` and fail open on timeout.
- **Browser and crawler data.** The Worker defaults to `hybrid` mode so you can keep `hk.js` for Visible Time, Web Vitals, and clicks while the Worker adds AI-crawler tracking and first-party proxying.
- **Privacy.** By default the Worker strips query strings on `4xx`/`5xx` server pageviews, respects `DNT: 1`, and forwards `CF-Connecting-IP` transiently without storing raw IPs.

## Get started

```bash
npm install @hitkeep/cloudflare-worker@beta
```

## Upgrading a hybrid proxy from before beta.5

**Change the script URL once when you deploy the updated Worker.** Older responses could carry `max-age=31536000, immutable`. Updating the Worker leaves existing browser and edge copies in place.

1. Replace the existing script’s `src` in your shared HTML with `/hk/hk.js?v=20261211`. Use an unused version and keep it stable. Keep your own proxy prefix and tracker options.
2. Refresh cached HTML. If a custom cache key ignores query strings, include `v` in the key or purge the affected script at the edge. Returning browsers still need the new URL.
3. In the Network panel, check the new script response for `visible-time`. With visible time enabled, leave the page in view for a few seconds and switch tabs. Look for `POST /hk/ingest/visible-time` with status `202`. Confirm the data in HitKeep before marking the gap as resolved.

## Connect a site with OAuth

After installing the package, check the CLI with `--help`. Setup requires a canonical HTTPS HitKeep URL and a Wrangler session for the intended project. OAuth consent creates a revocable site ingest token. Setup passes it to Wrangler through stdin as `HITKEEP_TOKEN`. For Pages it creates `functions/_middleware.ts` unless a [JavaScript or TypeScript middleware file](https://developers.cloudflare.com/pages/functions/middleware/) already exists. If you have one, integrate HitKeep into the existing chain.

Before approving access, check the target and mode in the terminal and confirm the active Wrangler account. For Pages, pass `--pages --project YOUR_PROJECT`. For a Worker, pass `--worker` from its project directory. If you authorize several sites, enter the number beside the domain you want. Pressing Enter selects the first site. Invalid input prompts again. Ending input cancels the selection before a site token is created.

**`init --dry-run` still completes OAuth and creates a real token.** It skips Wrangler and file changes. Revoke the test token in **Settings → API Clients** afterwards. `--no-open` only disables automatically opening the consent URL.

For HitKeep Cloud, use the address of your region. The example uses the EU region. For the US, use `https://cloud.hitkeep.com`.

```bash
node node_modules/@hitkeep/cloudflare-worker/dist/cli.js --help
node node_modules/@hitkeep/cloudflare-worker/dist/cli.js init --url https://cloud.hitkeep.eu
```

The installed command also supports self-hosted sites with a deployment prefix. For `https://analytics.example/hitkeep/`, the CLI looks up `/.well-known/oauth-authorization-server/hitkeep` and requests the resource `https://analytics.example/hitkeep/api`.

```bash
npm exec -- hitkeep-cloudflare-worker --help
npm exec -- hitkeep-cloudflare-worker init --url https://analytics.example/hitkeep
```

## Wrap an existing Worker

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

For server-side pageviews, the Worker checks GET and HEAD requests. It skips empty 204 and 205 responses. When a response declares a content type, the media type must be `text/html` or `application/xhtml+xml`. A missing header still permits tracking. Set the correct content type on API responses.

### Crawler matching and privacy

The default `aiUserAgents: 'auto'` matches complete, case-insensitive crawler products such as `Claude-SearchBot/1.0`. The [Worker snapshot](https://github.com/HitKeep/hitkeep-cloudflare-worker/blob/v0.1.0-beta.6/src/crawler-products.ts) covers the 62 single-product search and training entries with `bot`, `crawl` or `spider` in [HitKeep’s December 16 catalog](https://github.com/HitKeep/hitkeep/blob/22055fc303ba61d77582ee5709730f43e9b8b5d2/aianalytics/default_ai_agents.json). A name in a URL or a longer product name does not match.

Matching crawlers only generate AI fetches. User-triggered assistants such as `ChatGPT-User`, `Perplexity-User` and `DuckAssistBot` remain eligible for ordinary pageviews. Choose `aiUserAgents: 'all'` only if you want HitKeep to classify every eligible request, including browsers. This also sends the path, host, user agent and available visitor address to AI ingest. The same pageview rules still apply. HitKeep may reject unrecognized agents, and forwarding alone does not confirm storage.

`excludePaths` skips AI fetches and server pageviews for matching origin paths. By default `DNT: 1` skips both signals even with `'all'` and returns `204` locally for proxied ingest POSTs. Tracker scripts still load. Set `collectDnt: true` to opt into forwarding these requests. Proxied requests retain the DNT header.

Use `onError(error, { kind })` for background ingest and proxy failures. The error reports an HTTP status when available and omits request and response contents. The Worker preserves origin responses even if the callback fails.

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

For Pages, add `--pages --project YOUR_PROJECT` to the setup command. Keep existing middleware and call the next handler once. Use the Wrangler secret for `HITKEEP_TOKEN` and set `HITKEEP_URL` and `HITKEEP_SITE_ID` as project variables.

Upgrading from beta.5? Install beta.8 to fix TS2739 and pass the Pages context directly. Setup preserves existing files. In previously generated code, make `HITKEEP_TOKEN: string` required to avoid TS2345 with `exactOptionalPropertyTypes`.

```ts
import { createHitKeepMiddleware } from '@hitkeep/cloudflare-worker';

interface Env {
  HITKEEP_URL: string;
  HITKEEP_SITE_ID: string;
  HITKEEP_TOKEN: string;
}

const hitkeep = createHitKeepMiddleware<Env>((env) => ({
  endpoint: env.HITKEEP_URL,
  token: env.HITKEEP_TOKEN,
  siteId: env.HITKEEP_SITE_ID,
  mode: 'hybrid',
}));

export const onRequest: PagesFunction<Env> = (context) =>
  hitkeep(context.request, context.env, context, () => context.next());
```

For Hono or another router, pass its execution context and a callback that returns the next response.

## Contributing

We welcome [AI-assisted contributions](https://github.com/HitKeep/.github/blob/main/CONTRIBUTING.md). Run `npm ci`, `npm run typecheck` and `npm test`. Mention the Worker mode you checked and remove tokens and visitor identifiers from examples.

The test suite packs and installs the local package offline. It checks the installed command, exercises dry run and type-checks the generated Pages middleware. The issuer and Wrangler are simulated locally.

## License

MIT
