import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('checks the packed CLI dry run and type-checks its Pages middleware', () => {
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
      cwd, encoding: 'utf8', timeout: 15000,
    })).toBe(help);

    const before = readdirSync(cwd);
    for (const target of [[], ['--worker']]) {
      expect(() => run(bin, ['init', ...target, '--project', 'fixture-pages', '--dry-run']))
        .toThrow(/--pages --project/);
    }
    const pages = ['init', '--url', 'https://analytics.example/hitkeep/', '--pages', '--project', 'fixture-pages', '--no-open'];
    const output = run(bin, [...pages, '--dry-run']);
    expect(output).toContain('HITKEEP_SITE_ID=fixture-site');
    expect(output).toContain('Target: Cloudflare Pages (fixture-pages)');
    expect(output.indexOf('Target: Cloudflare')).toBeLessThan(output.indexOf('Authorize HitKeep'));
    expect(() => execFileSync(bin, [...pages, '--dry-run'], {
      cwd, encoding: 'utf8', timeout: 5000, env: { ...env, HITKEEP_TEST_WRONG_SITE: '1' },
    })).toThrow(/different site/);
    expect(output).not.toContain('fixture-secret');

    const selected = execFileSync(bin, [...pages, '--dry-run'], {
      cwd, encoding: 'utf8', timeout: 5000,
      env: { ...env, HITKEEP_TEST_SITE_CHOICES: 'site.example,0,-1,2x,1.5,9, 2 ' },
    });
    expect(selected).toContain('HITKEEP_SITE_ID=fixture-site');
    expect(selected).not.toContain('fixture-secret');

    // An empty stdin is cancellation, distinct from pressing Enter for the default.
    expect(() => execFileSync(bin, [...pages, '--dry-run'], {
      cwd, encoding: 'utf8', input: '', timeout: 5000,
      env: { ...env, HITKEEP_TEST_SITE_CHOICES: '' },
    })).toThrow(/Site selection cancelled/);
    expect(readdirSync(cwd)).toEqual(before);

    const functions = join(cwd, 'functions');
    writeFileSync(functions, 'not a directory');
    expect(() => run(bin, pages)).toThrow(/Expected functions to be a directory/);
    rmSync(functions);
    mkdirSync(join(functions, '_middleware.ts'), { recursive: true });
    expect(() => run(bin, pages)).toThrow(/Expected a regular middleware file/);
    rmSync(functions, { recursive: true });

    expect(run(bin, pages)).not.toContain('fixture-secret');
    const middleware = join(cwd, 'functions', '_middleware.ts');
    const source = readFileSync(middleware, 'utf8');
    expect(source).toContain('export const onRequest');
    expect(source).not.toContain('fixture-secret');
    execFileSync(join('node_modules', '.bin', 'tsc'), [
      '--ignoreConfig', '--noEmit', '--strict', '--exactOptionalPropertyTypes', '--skipLibCheck',
      '--target', 'es2022', '--module', 'es2022', '--moduleResolution', 'bundler',
      '--types', '@cloudflare/workers-types', '--lib', 'es2022', middleware,
    ], { stdio: 'inherit' });

    const custom = source + '\n// Existing application middleware\n';
    writeFileSync(middleware, custom);
    run(bin, pages);
    expect(readFileSync(middleware, 'utf8')).toBe(custom);

    rmSync(middleware);
    const javascript = join(cwd, 'functions', '_middleware.js');
    const existing = 'export const onRequest = ({next}) => next();\n';
    writeFileSync(javascript, existing);
    expect(run(bin, pages)).toMatch(/Kept existing .*_middleware\.js/);
    expect(readdirSync(join(cwd, 'functions'))).toEqual(['_middleware.js']);
    expect(readFileSync(javascript, 'utf8')).toBe(existing);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);
