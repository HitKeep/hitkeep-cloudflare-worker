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
} from './cli';

describe('@hitkeep/cloudflare-worker CLI', () => {
  it('generates valid S256 PKCE verifier, challenge, and state', () => {
    const pkce = generatePKCE();
    expect(pkce.verifier.length).toBeGreaterThanOrEqual(40);
    expect(pkce.challenge.length).toBeGreaterThanOrEqual(40);
    expect(pkce.state.length).toBeGreaterThanOrEqual(20);
    expect(pkce.verifier).not.toBe(pkce.challenge);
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
  });

  it('discovers OAuth endpoints, exchanges code, lists consented sites, and mints a site ingest token', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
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
