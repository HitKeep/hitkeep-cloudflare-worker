import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_CLIENT_ID,
  discoverOAuth,
  exchangeAuthorizationCode,
  generatePKCE,
  listConsentedSites,
  mintSiteIngestToken,
  parseArgs,
  putWranglerSecret,
  trackingInstructions,
} from './cli';

describe('@hitkeep/cloudflare-worker CLI', () => {
  it('generates valid S256 PKCE verifier, challenge, and state', () => {
    const pkce = generatePKCE();
    expect(pkce.verifier.length).toBeGreaterThanOrEqual(40);
    expect(pkce.challenge.length).toBeGreaterThanOrEqual(40);
    expect(pkce.state.length).toBeGreaterThanOrEqual(20);
    expect(pkce.verifier).not.toBe(pkce.challenge);
  });

  it.each(['worker', 'pages'] as const)('explains how to finish tracker setup for %s', target => {
    const integration = target === 'worker' ? 'withHitKeep' : 'createHitKeepMiddleware';
    const hybrid = trackingInstructions(target, 'hybrid');
    expect(hybrid).toContain(integration);
    expect(hybrid).toContain('/hk/hk.js?v=');
    expect(hybrid.indexOf(integration)).toBeLessThan(hybrid.indexOf('/hk/hk.js'));
    expect(hybrid).toContain('consent');
    const server = trackingInstructions(target, 'server-only');
    expect(server).toContain('server-only');
    expect(server).toContain('duplicate pageviews');
    expect(server).not.toContain('/hk/hk.js');
    const ai = trackingInstructions(target, 'ai-fetch');
    expect(ai).toContain('ai-fetch');
    expect(ai).toContain('browser tracker');
    expect(ai).not.toContain('/hk/hk.js');
  });

  it('parses init flags cleanly and rejects invalid modes', () => {
    const parsed = parseArgs([
      'init',
      '--url',
      'https://analytics.example.com/',
      '--project',
      'pascalebeier',
      '--mode',
      'ai-fetch',
      '--pages',
      '--dry-run',
    ]);
    expect(parsed.command).toBe('init');
    expect(parsed.args).toEqual({
      url: 'https://analytics.example.com',
      project: 'pascalebeier',
      mode: 'ai-fetch',
      target: 'pages',
      dryRun: true,
      noOpen: false,
    });
    expect(() => parseArgs(['init', '--mode', 'bogus'])).toThrow(/Invalid --mode/);
    expect(() => parseArgs(['init', '--project', '--dry-run'])).toThrow();
    expect(() => parseArgs(['init', '--dryrun'])).toThrow();
    expect(parseArgs(['init', '--help']).command).toBe('help');
    expect(() => parseArgs(['setup'])).toThrow(/Unknown command/);
    expect(() => parseArgs(['init', '--worker', '--pages'])).toThrow(/both/);
    expect(() => parseArgs(['init', '--pages', '--worker'])).toThrow(/both/);
    expect(() => parseArgs(['init', '--project', '  '])).toThrow(/project/);
    expect(() => parseArgs(['init', '--site', 'other'])).toThrow(/Unknown option/);
    expect(parseArgs(['init', '--url', 'https://EXAMPLE.test:443/prefix/']).args.url).toBe('https://example.test:443/prefix');
  });

  it.each([
    ['https://analytics.example', ''],
    ['https://analytics.example/', ''],
    ['https://analytics.example/hitkeep', '/hitkeep'],
    ['https://analytics.example/hitkeep/', '/hitkeep'],
    ['https://analytics.example/team/hitkeep/', '/team/hitkeep'],
  ])('discovers the publisher metadata for %s', async (url, prefix) => {
    const issuer = 'https://analytics.example' + prefix;
    const endpoints = { authorization_endpoint: issuer + '/oauth/authorize', token_endpoint: issuer + '/oauth/token' };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ issuer, ...endpoints }));
    expect(await discoverOAuth(url, fetchMock)).toEqual(endpoints);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://analytics.example/.well-known/oauth-authorization-server' + prefix);
  });

  it.each(['http://example.test', 'https://user@example.test', 'https://example.test/../x',
    'https://example.test/a//b', 'https://example.test/%2fadmin', 'https://example.test/?query', 'https://example.test/#',
  ])('rejects ambiguous or insecure issuers before discovery', async (url) => {
    const fetchMock = vi.fn<typeof fetch>();
    await expect(discoverOAuth(url, fetchMock)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['issuer', 'authorization_endpoint', 'token_endpoint'])('rejects mismatched %s metadata', async (field) => {
    const issuer = 'https://analytics.example/hitkeep';
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      issuer, authorization_endpoint: issuer + '/oauth/authorize', token_endpoint: issuer + '/oauth/token',
      [field]: 'https://other.example/hitkeep',
    }));
    await expect(discoverOAuth(issuer, fetchMock)).rejects.toThrow(/issuer/);
  });

  it('discovers OAuth endpoints, exchanges code, lists consented sites, and mints a site ingest token', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            issuer: 'https://cloud.hitkeep.eu',
            authorization_endpoint: 'https://cloud.hitkeep.eu/oauth/authorize',
            token_endpoint: 'https://cloud.hitkeep.eu/oauth/token',
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: 'oauth_access_123' }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify([{ id: 'site-uuid-1', domain: 'pascalebeier.de' }]), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ token: 'hk_live_scoped_secret', site_id: 'site-uuid-1', name: 'Cloudflare Pages' }),
          { status: 201 },
        ),
      );

    const meta = await discoverOAuth('https://cloud.hitkeep.eu/', fetchMock);
    expect(meta.authorization_endpoint).toBe('https://cloud.hitkeep.eu/oauth/authorize');

    const accessToken = await exchangeAuthorizationCode({
      tokenEndpoint: meta.token_endpoint,
      code: 'auth_code_xyz',
      redirectUri: 'http://127.0.0.1:54321/callback',
      codeVerifier: 'verifier_abc',
      resource: 'https://cloud.hitkeep.eu/api',
      fetchImpl: fetchMock,
    });
    expect(accessToken).toBe('oauth_access_123');
    expect(String(fetchMock.mock.calls[1]![1]?.body)).toContain(`client_id=${encodeURIComponent(DEFAULT_CLIENT_ID)}`);

    const sites = await listConsentedSites('https://cloud.hitkeep.eu', accessToken, fetchMock);
    expect(sites).toEqual([{ id: 'site-uuid-1', domain: 'pascalebeier.de' }]);

    const minted = await mintSiteIngestToken({
      hitkeepUrl: 'https://cloud.hitkeep.eu',
      siteId: 'site-uuid-1',
      accessToken,
      name: 'Cloudflare Pages (pascalebeier.de)',
      fetchImpl: fetchMock,
    });
    expect(minted.token).toBe('hk_live_scoped_secret');
    expect(fetchMock.mock.calls[3]![0]).toBe(
      'https://cloud.hitkeep.eu/api/integrations/sites/site-uuid-1/ingest-token',
    );
  });

  it('pipes HITKEEP_TOKEN via stdin to wrangler and never exposes it on argv', async () => {
    const stdin = new PassThrough();
    const chunks: string[] = [];
    stdin.on('data', (c) => chunks.push(String(c)));

    const spawnMock = vi.fn(() => {
      const proc = new EventEmitter() as EventEmitter & { stdin: PassThrough };
      proc.stdin = stdin;
      setTimeout(() => proc.emit('close', 0), 5);
      return proc;
    });

    await putWranglerSecret({
      target: 'pages',
      secretName: 'HITKEEP_TOKEN',
      secretValue: 'hk_super_secret_token',
      project: 'pascalebeier-de',
      spawnImpl: spawnMock as unknown as typeof import('node:child_process').spawn,
    });

    const [cmd, args] = spawnMock.mock.calls[0]!;
    expect(cmd).toBe('npx');
    expect(args).toEqual(['wrangler', 'pages', 'secret', 'put', 'HITKEEP_TOKEN', '--project-name', 'pascalebeier-de']);
    expect(args.join(' ')).not.toContain('hk_super_secret_token');
    expect(chunks.join('')).toBe('hk_super_secret_token\n');
  });
});
