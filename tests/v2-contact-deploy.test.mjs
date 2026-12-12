import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContactServer } from '../server/contact/handler.ts';
import { createLimiter } from '../server/contact/limits.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CADDY_IMAGE = 'caddy:2.10.2';
const JSON_HEADERS = { 'Content-Type': 'application/json' };
const VALID = {
  name: 'Ana Souza',
  email: 'ana@example.com',
  services: ['site'],
  message: 'Preciso de um painel interno com login e relatórios.',
};

const read = (path) => readFileSync(join(ROOT, path), 'utf8');
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function temporaryFolder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'brinu-deploy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  return port;
}

async function until(attempt, tries = 80) {
  for (let i = 0; i < tries; i += 1) {
    const value = await attempt().catch(() => null);
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('gave up waiting');
}

async function startCaddy(t) {
  const [sitePort, servicePort] = [await freePort(), await freePort()];
  const dir = temporaryFolder(t);
  mkdirSync(join(dir, 'www/brinu/releases/abc'), { recursive: true });
  mkdirSync(join(dir, 'www/brinu/contact'));
  writeFileSync(join(dir, 'www/brinu/releases/abc/index.html'), 'home');
  writeFileSync(join(dir, 'www/brinu/releases/abc/404.html'), 'missing');
  writeFileSync(join(dir, 'www/brinu/contact/abc.mjs'), 'SERVICE_SOURCE');
  symlinkSync('/var/www/brinu/releases/abc', join(dir, 'www/brinu/current'));
  symlinkSync('/var/www/brinu/contact/abc.mjs', join(dir, 'www/brinu/contact/current.mjs'));
  const local = read('deploy/Caddyfile')
    .replace(/^www\.brinu\.xyz \{[\s\S]*?^\}\n/m, '')
    .replace(/^brinu\.xyz \{/m, `http://127.0.0.1:${sitePort} {`)
    .replace('127.0.0.1:8787', `127.0.0.1:${servicePort}`);
  writeFileSync(join(dir, 'Caddyfile'), `{\n\tadmin off\n}\n\n${local}`);

  const id = docker('create', '--network', 'host', CADDY_IMAGE, 'sh', '-c', 'mkdir -p /var/log/caddy && caddy run --config /etc/caddy/Caddyfile --adapter caddyfile').trim();
  t.after(() => docker('rm', '-f', id));
  docker('cp', join(dir, 'Caddyfile'), `${id}:/etc/caddy/Caddyfile`);
  docker('cp', join(dir, 'www'), `${id}:/var/www`);
  docker('start', id);
  const site = `http://127.0.0.1:${sitePort}`;
  await until(async () => (await fetch(`${site}/`)).ok);

  const startService = async () => {
    const server = createContactServer({ send: async () => {}, limiter: createLimiter(), ownerEmail: 'owner@example.com', log: () => {} });
    server.listen(servicePort, '127.0.0.1');
    await once(server, 'listening');
    const stop = () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    t.after(stop);
    return stop;
  };
  const post = (body, headers = {}) => fetch(`${site}/api/contact`, { method: 'POST', headers: { ...JSON_HEADERS, ...headers }, body });
  return { site, post, startService };
}

test('every answer through caddy is no-store', async (t) => {
  const { site, post, startService } = await startCaddy(t);
  const down = await post('{}');
  assert.equal(down.status, 502);
  assert.equal(down.headers.get('cache-control'), 'no-store');
  assert.equal((await fetch(`${site}/`)).status, 200, 'the site stays up without the service');

  await startService();
  const answers = [
    [await post('{}'), 200],
    [await post(JSON.stringify(VALID)), 200],
    [await fetch(`${site}/api/contact`), 405],
    [await post('{}', { 'Content-Type': 'text/plain' }), 415],
  ];
  for (const [answer, status] of answers) {
    assert.equal(answer.status, status);
    assert.equal(answer.headers.get('cache-control'), 'no-store');
  }
  assert.deepEqual(await (await post(JSON.stringify(VALID))).json(), { ok: true });
});

test('caddy passes the 413 of an oversized body', async (t) => {
  const { post, startService } = await startCaddy(t);
  await startService();
  const big = 'a'.repeat(5_000_000);
  for (let i = 0; i < 20; i += 1) {
    const answer = await post(big);
    assert.equal(answer.status, 413, `try ${i + 1}`);
    assert.equal(answer.headers.get('cache-control'), 'no-store');
  }
});

test('caddy never serves the service file', async (t) => {
  const { site } = await startCaddy(t);
  for (const path of ['/contact/abc.mjs', '/contact/current.mjs', '/../contact/current.mjs', '/%2e%2e/contact/current.mjs', '/..%2fcontact/current.mjs', '/contact.mjs', '/api/contact/current.mjs']) {
    const body = execFileSync('curl', ['-s', '--path-as-is', '-w', '\n%{http_code}', `${site}${path}`], { encoding: 'utf8' });
    assert.doesNotMatch(body, /SERVICE_SOURCE/, path);
    assert.doesNotMatch(body, /\n200$/, path);
  }
});

test('caddy replaces a forged client address', async (t) => {
  const { post, startService } = await startCaddy(t);
  await startService();
  const codes = [];
  for (let i = 0; i < 6; i += 1) {
    const answer = await post(JSON.stringify({ ...VALID, email: `v${i}@example.com` }), { 'X-Forwarded-For': `203.0.113.${i}` });
    codes.push((await answer.json()).code ?? 'ok');
  }
  assert.deepEqual(codes, ['ok', 'ok', 'ok', 'ok', 'ok', 'rate-limited']);
});
