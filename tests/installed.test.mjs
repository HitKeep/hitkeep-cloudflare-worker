import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('starts the packed npm bin and keeps dry-run outside Wrangler and project files', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'hitkeep-worker-'));
  try {
    execFileSync('npm', ['pack', '--offline', '--silent', '--pack-destination', cwd]);
    const archive = readdirSync(cwd).find(file => file.endsWith('.tgz'));
    writeFileSync(join(cwd, 'package.json'), '{"private":true}');
    execFileSync('npm', ['install', '--offline', '--no-audit', '--no-fund', '--ignore-scripts', join(cwd, archive)], { cwd });
    const bin = join(cwd, 'node_modules/.bin/hitkeep-cloudflare-worker');
    const cli = join(cwd, 'node_modules/@hitkeep/cloudflare-worker/dist/cli.js');
    const env = { ...process.env, NODE_OPTIONS: '--import=' + new URL('./offline-issuer.mjs', import.meta.url) };
    const run = (cmd, args) => execFileSync(cmd, args, { cwd, env, encoding: 'utf8', timeout: 5000 });
    const help = run(process.execPath, [cli, '--help']);
    expect(help).toContain('Usage:');
    expect(run(bin, ['--help'])).toBe(help);
    expect(run(bin, ['init', '--help'])).toBe(help);
    expect(execFileSync('npm', ['exec', '--offline', '--', 'hitkeep-cloudflare-worker', '--help'], {
      cwd, encoding: 'utf8', timeout: 5000,
    })).toBe(help);

    const before = readdirSync(cwd);
    const output = run(bin, ['init', '--url', 'https://analytics.example/hitkeep/', '--pages', '--no-open', '--dry-run']);
    expect(output).toContain('HITKEEP_SITE_ID=fixture-site');
    expect(output).not.toContain('fixture-secret');
    expect(readdirSync(cwd)).toEqual(before);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);
