// Preload only in the installed CLI subprocess. No listener, browser, network or Wrangler.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import http from 'node:http';
import readline from 'node:readline/promises';
import { syncBuiltinESMExports } from 'node:module';

const issuer = 'https://analytics.example/hitkeep';
let callback;
let warned = false;
let minted = false;
childProcess.spawn = (command, args) => {
  assert.ok(!process.argv.includes('--dry-run'), 'Dry run must not invoke Wrangler');
  assert.ok(minted, 'Set the secret only after the token has been issued');
  assert.equal(command, 'npx');
  assert.deepEqual(args, ['wrangler', 'pages', 'secret', 'put', 'HITKEEP_TOKEN', '--project-name', 'fixture-pages']);
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdin.on('finish', () => {
    assert.equal(child.stdin.read()?.toString(), 'fixture-secret-ingest\n');
    child.emit('close', 0);
  });
  return child;
};
http.createServer = handler => {
  callback = handler;
  return {
    on() {}, listen(_port, _host, ready) { ready(); }, address() { return { port: 12345 }; }, close() {},
  };
};
const choices = process.env.HITKEEP_TEST_SITE_CHOICES?.split(',');
if (choices?.[0]) {
  readline.createInterface = () => ({
    once() {},
    question: async () => {
      assert.ok(choices.length, 'No more site choices expected');
      return choices.shift();
    },
    close() { assert.equal(choices.length, 0, 'Re-prompt until a listed site is selected'); },
  });
}
syncBuiltinESMExports();

const log = console.log;
console.log = message => {
  if (message.includes('creates a site ingest token')) warned = true;
  const authorization = message.match(/https:\/\/analytics\.example\/hitkeep\/oauth\/authorize\?\S+/);
  if (authorization) {
    const params = new URL(authorization[0]).searchParams;
    assert.equal(params.get('resource'), issuer + '/api');
    callback({ url: '/callback?code=fixture&state=' + params.get('state') }, {
      writeHead(status) { assert.equal(status, 200); return this; }, end() {},
    });
  }
  if (message.includes('HITKEEP_SITE_ID=')) assert.ok(minted);
  log(message);
};

globalThis.fetch = async (url, init) => {
  assert.ok(warned, 'Show token creation warning before OAuth');
  switch (url) {
    case 'https://analytics.example/.well-known/oauth-authorization-server/hitkeep':
      return Response.json({ issuer, authorization_endpoint: issuer + '/oauth/authorize', token_endpoint: issuer + '/oauth/token' });
    case issuer + '/oauth/token':
      assert.equal(new URLSearchParams(init.body).get('resource'), issuer + '/api');
      return Response.json({ access_token: 'fixture-secret-access' });
    case issuer + '/api/integrations/sites':
      return Response.json([
        ...(choices ? [{ id: 'other-site', domain: 'other.example' }] : []),
        { id: 'fixture-site', domain: 'site.example' },
      ]);
    case issuer + '/api/integrations/sites/fixture-site/ingest-token':
      assert.equal(init.method, 'POST');
      minted = true;
      return Response.json({ token: 'fixture-secret-ingest', site_id: process.env.HITKEEP_TEST_WRONG_SITE ? 'other-site' : 'fixture-site' });
    default:
      assert.fail('Unexpected request');
  }
};
