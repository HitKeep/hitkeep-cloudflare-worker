#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto';
import { accessSync, constants, existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import type { HitKeepMode } from './index.js';

export const DEFAULT_HITKEEP_URL = 'https://cloud.hitkeep.eu';
export const DEFAULT_CLIENT_ID =
  'https://raw.githubusercontent.com/HitKeep/hitkeep-cloudflare-worker/main/client-metadata.json';

export interface InitCliArgs {
  url: string;
  project?: string;
  mode: HitKeepMode;
  target?: 'pages' | 'worker';
  dryRun: boolean;
  noOpen: boolean;
}

export interface OAuthMetadata {
  authorization_endpoint: string;
  token_endpoint: string;
}

export interface IntegrationSite {
  id: string;
  domain: string;
}

export interface IngestTokenResponse {
  token: string;
  site_id?: string;
  name?: string;
}

export function generatePKCE(): { verifier: string; challenge: string; state: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(16).toString('base64url');
  return { verifier, challenge, state };
}

function issuerURLs(raw: string) {
  const match = /^https:\/\/([^/?#@\\%\s]+)(\/[^?#\\%\s]*)?$/.exec(raw);
  const issuer = new URL(raw);
  // Compare before URL normalization can hide dot segments or escaped paths.
  if (!match || issuer.port === '0' || issuer.pathname.includes('//') || (match[2] ?? '/') !== issuer.pathname) {
    throw new Error('Use a canonical HTTPS HitKeep URL with an optional unescaped deployment prefix.');
  }
  // HitKeep keeps explicit ports (including :443) in the resource identifier.
  const origin = `https://${match[1]!.toLowerCase()}`;
  const prefix = issuer.pathname.replace(/\/$/, '');
  return { base: origin + prefix, metadata: `${origin}/.well-known/oauth-authorization-server${prefix}` };
}

export function parseArgs(argv: string[]): { command: string; args: InitCliArgs } {
  const command = argv[0] ?? 'help';
  const args: InitCliArgs = {
    url: DEFAULT_HITKEEP_URL,
    mode: 'hybrid',
    dryRun: false,
    noOpen: false,
  };
  if (argv.includes('--help') || argv.includes('-h')) return { command: 'help', args };
  if (command !== 'init' && command !== 'help') throw new Error('Unknown command. Run hitkeep-cloudflare-worker --help for usage.');
  if (argv.includes('--worker') && argv.includes('--pages')) throw new Error('Passing both --worker and --pages is ambiguous. Choose one target.');
  for (let i = 1; i < argv.length; i++) {
    const flag = argv[i];
    if ((flag === '--url' || flag === '--project' || flag === '--mode') &&
        (!argv[i + 1]?.trim() || argv[i + 1]!.startsWith('-'))) {
      throw new Error(`Missing value for ${flag}`);
    }
    if (flag === '--url') {
      args.url = issuerURLs(argv[++i]!).base;
    } else if (flag === '--project') {
      args.project = argv[++i]!;
    } else if (flag === '--mode') {
      const m = argv[++i]!;
      if (m === 'hybrid' || m === 'ai-fetch' || m === 'server-only') {
        args.mode = m;
      } else {
        throw new Error(`Invalid --mode "${m}". Expected hybrid, ai-fetch, or server-only.`);
      }
    } else if (flag === '--pages') {
      args.target = 'pages';
    } else if (flag === '--worker') {
      args.target = 'worker';
    } else if (flag === '--dry-run') {
      args.dryRun = true;
    } else if (flag === '--no-open') {
      args.noOpen = true;
    } else {
      throw new Error('Unknown option. Run hitkeep-cloudflare-worker --help for usage.');
    }
  }
  return { command, args };
}

export function detectCloudflareTarget(cwd: string): 'pages' | 'worker' {
  if (
    existsSync(join(cwd, 'functions')) ||
    existsSync(join(cwd, 'astro.config.ts')) ||
    existsSync(join(cwd, 'astro.config.mjs')) ||
    existsSync(join(cwd, 'astro.config.js'))
  ) {
    return 'pages';
  }
  return 'worker';
}

export async function discoverOAuth(
  hitkeepUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<OAuthMetadata> {
  const { base, metadata } = issuerURLs(hitkeepUrl);
  const res = await fetchImpl(metadata, { redirect: 'error' });
  if (!res.ok) {
    throw new Error(`Failed to discover OAuth metadata (${res.status}) at ${base}`);
  }
  const data = (await res.json()) as Partial<OAuthMetadata> & { issuer?: string };
  if (data.issuer !== base || data.authorization_endpoint !== `${base}/oauth/authorize` ||
      data.token_endpoint !== `${base}/oauth/token`) {
    throw new Error('OAuth metadata does not match the HitKeep issuer');
  }
  return {
    authorization_endpoint: data.authorization_endpoint,
    token_endpoint: data.token_endpoint,
  };
}

export async function exchangeAuthorizationCode(params: {
  tokenEndpoint: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  clientId?: string;
  resource: string;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: params.code,
    redirect_uri: params.redirectUri,
    client_id: params.clientId ?? DEFAULT_CLIENT_ID,
    code_verifier: params.codeVerifier,
    resource: params.resource,
  });
  const res = await fetchImpl(params.tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!res.ok) {
    throw new Error(`OAuth token exchange failed (${res.status})`);
  }
  const data = (await res.json()) as { access_token?: string };
  if (!data.access_token) {
    throw new Error('OAuth token response missing access_token');
  }
  return data.access_token;
}

export async function listConsentedSites(
  hitkeepUrl: string,
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<IntegrationSite[]> {
  const base = hitkeepUrl.replace(/\/+$/, '');
  const res = await fetchImpl(`${base}/api/integrations/sites`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    throw new Error(`Failed to list consented sites (${res.status})`);
  }
  const data = (await res.json()) as IntegrationSite[] | { sites?: IntegrationSite[] };
  return Array.isArray(data) ? data : (data.sites ?? []);
}

export async function mintSiteIngestToken(params: {
  hitkeepUrl: string;
  siteId: string;
  accessToken: string;
  name: string;
  fetchImpl?: typeof fetch;
}): Promise<IngestTokenResponse> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const base = params.hitkeepUrl.replace(/\/+$/, '');
  const res = await fetchImpl(
    `${base}/api/integrations/sites/${encodeURIComponent(params.siteId)}/ingest-token`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: params.name }),
    },
  );
  if (!res.ok) {
    throw new Error(`Failed to mint site ingest token (${res.status})`);
  }
  const data = (await res.json()) as Partial<IngestTokenResponse>;
  if (!data.token) {
    throw new Error('Ingest token response missing token');
  }
  if (data.site_id != null && data.site_id !== params.siteId) {
    throw new Error('HitKeep returned a token for a different site. Check the new token in Settings → API Clients before retrying.');
  }
  return { token: data.token, site_id: data.site_id ?? params.siteId, name: data.name ?? params.name };
}

export function putWranglerSecret(params: {
  target: 'pages' | 'worker';
  secretName: string;
  secretValue: string;
  project?: string;
  cwd?: string;
  spawnImpl?: typeof spawn;
}): Promise<void> {
  const spawnImpl = params.spawnImpl ?? spawn;
  const wranglerArgs =
    params.target === 'pages'
      ? ['wrangler', 'pages', 'secret', 'put', params.secretName, ...(params.project ? ['--project-name', params.project] : [])]
      : ['wrangler', 'secret', 'put', params.secretName];

  return new Promise((resolve, reject) => {
    const child = spawnImpl('npx', wranglerArgs, {
      cwd: params.cwd ?? process.cwd(),
      stdio: ['pipe', 'inherit', 'inherit'],
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`wrangler exited with code ${code ?? 'unknown'}`));
    });
    // Pass secret strictly via stdin, never argv or logs.
    child.stdin?.write(`${params.secretValue}\n`);
    child.stdin?.end();
  });
}

function openBrowser(url: string): void {
  const cmd =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const cmdArgs = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  const child = spawn(cmd, cmdArgs, { stdio: 'ignore', detached: true });
  child.unref();
}

function waitForOAuthCallback(expectedState: string): Promise<{
  redirectUri: string;
  waitForCode: () => Promise<string>;
  close: () => void;
}> {
  return new Promise((resolve, reject) => {
    let settleCode: ((code: string) => void) | undefined;
    let failCode: ((err: Error) => void) | undefined;
    const codePromise = new Promise<string>((res, rej) => {
      settleCode = res;
      failCode = rej;
    });

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (parsed.pathname !== '/callback') {
        res.writeHead(404).end('Not Found');
        return;
      }
      const error = parsed.searchParams.get('error');
      const state = parsed.searchParams.get('state');
      const code = parsed.searchParams.get('code');
      if (error) {
        res.writeHead(400, { 'Content-Type': 'text/plain' }).end(`Authorization failed: ${error}`);
        failCode?.(new Error(`OAuth authorization failed: ${error}`));
        server.close();
        return;
      }
      if (!code || state !== expectedState) {
        res.writeHead(400, { 'Content-Type': 'text/plain' }).end('Invalid OAuth callback state or code.');
        failCode?.(new Error('Invalid OAuth callback state or code'));
        server.close();
        return;
      }
      res
        .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        .end('<!doctype html><html><body><h2>Authorization received</h2><p>Return to your terminal to finish setup.</p></body></html>');
      settleCode?.(code);
      server.close();
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind local OAuth callback port'));
        return;
      }
      resolve({
        redirectUri: `http://127.0.0.1:${addr.port}/callback`,
        waitForCode: () => codePromise,
        close: () => server.close(),
      });
    });
  });
}

function buildPagesMiddlewareTemplate(hitkeepUrl: string, siteId: string, mode: HitKeepMode): string {
  return `import { createHitKeepMiddleware } from '@hitkeep/cloudflare-worker';

interface Env {
  HITKEEP_URL?: string;
  HITKEEP_TOKEN: string;
  HITKEEP_SITE_ID?: string;
}

const hitkeep = createHitKeepMiddleware<Env>((env) => ({
  endpoint: env.HITKEEP_URL || ${JSON.stringify(hitkeepUrl)},
  token: env.HITKEEP_TOKEN,
  siteId: env.HITKEEP_SITE_ID || ${JSON.stringify(siteId)},
  mode: '${mode}',
}));

export const onRequest: PagesFunction<Env> = (context) =>
  hitkeep(context.request, context.env, context, () => context.next());
`;
}

function checkPagesDestination(cwd: string): void {
  const dir = join(cwd, 'functions');
  const parent = existsSync(dir) ? dir : cwd;
  if (!statSync(parent).isDirectory()) throw new Error('Expected functions to be a directory.');
  const existing = ['_middleware.ts', '_middleware.js'].map(name => join(dir, name)).find(existsSync);
  if (existing) {
    if (!statSync(existing).isFile()) throw new Error('Expected a regular middleware file at ' + existing);
    return;
  }
  try {
    accessSync(parent, constants.W_OK | constants.X_OK);
  } catch {
    throw new Error('Cannot create functions/_middleware.ts. Check the project directory permissions.');
  }
}

export async function runInit(args: InitCliArgs): Promise<void> {
  const cwd = process.cwd();
  const target = args.target ?? detectCloudflareTarget(cwd);
  if (args.project && target !== 'pages') throw new Error('Use --pages --project NAME for Pages or omit --project for a Worker.');
  if (target === 'pages' && !args.dryRun) checkPagesDestination(cwd);
  const project = args.project ? ` (${args.project})` : '';
  console.log(`Target: Cloudflare ${target === 'pages' ? 'Pages' : 'Worker'}${project} | Mode: ${args.mode}`);
  if (!args.dryRun) console.log('Check the Wrangler account and project before approving access.');
  console.log(args.dryRun
    ? '[dry-run] OAuth consent creates a site ingest token. Setup skips Wrangler and file writes. Revoke the test token in Settings → API Clients.'
    : 'After OAuth consent, setup creates a site ingest token and sets HITKEEP_TOKEN with Wrangler.' +
      (target === 'pages' ? ' It creates functions/_middleware.ts only when no TypeScript or JavaScript middleware exists.' : ''));
  const { verifier, challenge, state } = generatePKCE();
  const metadata = await discoverOAuth(args.url);
  const callback = await waitForOAuthCallback(state);
  const resource = `${args.url}/api`;

  const authUrl = new URL(metadata.authorization_endpoint);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', DEFAULT_CLIENT_ID);
  authUrl.searchParams.set('redirect_uri', callback.redirectUri);
  authUrl.searchParams.set('scope', 'sites:read ingest:write');
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('resource', resource);

  console.log(`\nAuthorize HitKeep in your browser:\n  ${authUrl.toString()}\n`);
  if (!args.noOpen) {
    openBrowser(authUrl.toString());
  }

  let code: string;
  try {
    code = await callback.waitForCode();
  } finally {
    callback.close();
  }

  const accessToken = await exchangeAuthorizationCode({
    tokenEndpoint: metadata.token_endpoint,
    code,
    redirectUri: callback.redirectUri,
    codeVerifier: verifier,
    resource,
  });

  const sites = await listConsentedSites(args.url, accessToken);
  if (sites.length === 0) {
    throw new Error('No HitKeep sites were consented during authorization.');
  }

  let selected = sites[0]!;
  if (sites.length > 1) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      console.log('Select a site:');
      sites.forEach((s, idx) => console.log(`  [${idx + 1}] ${s.domain} (${s.id})`));
      const closed = new Promise<never>((_, reject) => {
        rl.once('close', () => reject(new Error('Site selection cancelled. No site token was created.')));
      });
      for (;;) {
        const answer = (await Promise.race([rl.question('Site number [1]: '), closed])).trim();
        if (answer === '') break;
        if (/^[1-9][0-9]*$/.test(answer) && Number(answer) <= sites.length) {
          selected = sites[Number(answer) - 1]!;
          break;
        }
        console.log(`Enter a site number from 1 to ${sites.length} or press Enter for the first site.`);
      }
    } finally {
      rl.close();
    }
  }

  const label = args.project
    ? `Cloudflare ${target === 'pages' ? 'Pages' : 'Worker'} (${args.project})`
    : `Cloudflare ${target === 'pages' ? 'Pages' : 'Worker'} (${selected.domain})`;
  const minted = await mintSiteIngestToken({
    hitkeepUrl: args.url,
    siteId: selected.id,
    accessToken,
    name: label,
  });

  console.log(`\nConnected site: ${selected.domain} (${selected.id})`);

  if (args.dryRun) {
    console.log('\n[dry-run] Skipping wrangler secret upload and file scaffolding.');
    console.log(`  HITKEEP_URL=${args.url}`);
    console.log(`  HITKEEP_SITE_ID=${selected.id}`);
    console.log('  HITKEEP_TOKEN=<redacted>');
    return;
  }

  await putWranglerSecret({
    target,
    secretName: 'HITKEEP_TOKEN',
    secretValue: minted.token,
    project: args.project,
    cwd,
  });

  if (target === 'pages') {
    const functions = join(cwd, 'functions');
    const middlewarePath = join(functions, '_middleware.ts');
    const existing = [middlewarePath, join(functions, '_middleware.js')].find(existsSync);
    if (existing) {
      console.log(`Kept existing ${existing}. Add HitKeep to the chain if missing. Check the site, URL and mode before deploying.`);
    } else {
      mkdirSync(functions, { recursive: true });
      writeFileSync(middlewarePath, buildPagesMiddlewareTemplate(args.url, selected.id, args.mode), { flag: 'wx' });
      console.log(`Created ${middlewarePath}`);
    }
  }

  console.log('\nNext steps:');
  console.log(`  1. Ensure HITKEEP_URL=${args.url} and HITKEEP_SITE_ID=${selected.id} are set in your Cloudflare ${target === 'pages' ? 'Pages' : 'Worker'} vars.`);
  console.log(trackingInstructions(target, args.mode));
}

export function trackingInstructions(target: 'worker' | 'pages', mode: HitKeepMode): string {
  const integration = target === 'worker'
    ? `Setup left your code unchanged. Use withHitKeep for an existing handler or createHitKeepProxyWorker for a standalone proxy. Set mode to '${mode}'.`
    : `Check that your Pages middleware calls createHitKeepMiddleware with mode '${mode}'.`;
  const steps = [`  2. ${integration}`];
  if (mode === 'hybrid') {
    steps.push('  3. After deployment, verify that /hk/hk.js?v=20261211 serves JavaScript. Adjust the prefix if configured.');
    steps.push('     Update only the src of your existing tracker tag. Keep your consent checks and tracker options.');
    steps.push('     Upgrading from before beta.5? Use a new, stable v value and refresh cached HTML to bypass old immutable scripts.');
  } else if (mode === 'server-only') {
    steps.push('  3. Apply visitor preferences on the server. Leave hk.js off these pages to avoid duplicate pageviews.');
  } else {
    steps.push('  3. Keep your browser tracker for pageviews. This mode reports AI crawler requests only.');
  }
  return steps.join('\n');
}

async function main(): Promise<void> {
  const { command, args } = parseArgs(process.argv.slice(2));
  if (command === 'init') {
    await runInit(args);
    return;
  }
  console.log(`Usage:
  hitkeep-cloudflare-worker init [options]

Options:
  --help, -h           Print this help without starting setup
  --url <url>          HitKeep URL (default: ${DEFAULT_HITKEEP_URL})
  --project <name>     Cloudflare Pages project name
  --mode <mode>        hybrid | ai-fetch | server-only (default: hybrid)
  --pages              Force Cloudflare Pages target
  --worker             Force Cloudflare Workers target
  --dry-run            Run OAuth and create a real site token. Skip Wrangler and file writes.
  --no-open            Print OAuth URL instead of opening browser`);
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
