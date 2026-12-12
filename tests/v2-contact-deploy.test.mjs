import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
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

function writeStub(dir, name, body) {
  mkdirSync(join(dir, 'bin'), { recursive: true });
  writeFileSync(join(dir, 'bin', name), `#!/usr/bin/env bash\necho "${name} $*" >> "${dir}/calls"\n${body}\n`, { mode: 0o755 });
}

function installService(t) {
  const dir = temporaryFolder(t);
  for (const path of ['etc/apt/sources.list.d', 'etc/apt/apt.conf.d', 'etc/systemd/system', 'etc/sudoers.d', 'usr/share/keyrings', 'var/www/brinu']) {
    mkdirSync(join(dir, path), { recursive: true });
  }
  for (const name of ['apt-get', 'systemctl', 'chown']) writeStub(dir, name, '');
  writeStub(dir, 'curl', 'echo key');
  writeStub(dir, 'gpg', 'cat > "${@: -1}"');
  writeStub(dir, 'install', 'args=(); while (($#)); do case "$1" in -o | -g) shift ;; *) args+=("$1") ;; esac; shift; done; exec /usr/bin/install "${args[@]}"');
  const script = read('deploy/contact-service.sh')
    .replace('$EUID -ne 0', '0 -ne 0')
    .replace(/(?<=[\s"=>])\/(etc|usr\/share|var\/www)\//g, `${dir}/$1/`);
  mkdirSync(join(dir, 'deploy'));
  writeFileSync(join(dir, 'deploy/contact-service.sh'), script);
  writeFileSync(join(dir, 'deploy/rollback.sh'), read('deploy/rollback.sh'));
  const run = () =>
    execFileSync('bash', [join(dir, 'deploy/contact-service.sh')], {
      env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}:/usr/sbin` },
      stdio: 'pipe',
    });
  run();
  return { dir, run, unit: readFileSync(join(dir, 'etc/systemd/system/brinu-contact.service'), 'utf8'), calls: () => readFileSync(join(dir, 'calls'), 'utf8') };
}

test('service binds loopback and the unit is unprivileged', async (t) => {
  const { dir, unit } = installService(t);
  assert.match(unit, /^DynamicUser=yes$/m);
  assert.doesNotMatch(unit, /^(User|Group|AmbientCapabilities)=/m);
  const verifiable = join(dir, 'brinu-contact.service');
  writeFileSync(verifiable, unit.replace('/usr/bin/node', process.execPath));
  const verified = spawnSync('systemd-analyze', ['verify', '--man=no', verifiable], { encoding: 'utf8' });
  assert.doesNotMatch(verified.stderr, /brinu-contact/);

  const port = await freePort();
  const child = spawn(process.execPath, [join(ROOT, 'server/contact/main.ts')], {
    env: { RESEND_API_KEY: 're_secret', OWNER_EMAIL: 'owner@example.com', PORT: String(port) },
  });
  t.after(() => child.kill());
  await until(() => fetch(`http://127.0.0.1:${port}/api/contact`));
  const external = Object.values(networkInterfaces()).flat().find((net) => net.family === 'IPv4' && !net.internal);
  assert.ok(external, 'this check needs a non-loopback address');
  await assert.rejects(fetch(`http://${external.address}:${port}/api/contact`));
});

test('unit restarts without a limit and is enabled at boot', (t) => {
  const { unit, calls } = installService(t);
  const [head, service, install] = unit.split(/^\[(?:Service|Install)\]$/m);
  assert.match(head, /^StartLimitIntervalSec=0$/m);
  assert.match(service, /^Restart=always$/m);
  assert.match(service, /^RestartSec=5$/m);
  assert.match(install, /^WantedBy=multi-user\.target$/m);
  assert.match(calls(), /^systemctl enable brinu-contact$/m);
});

test('deploy user can only restart the contact service', (t) => {
  const { dir } = installService(t);
  const file = join(dir, 'etc/sudoers.d/brinu-contact');
  assert.equal(readFileSync(file, 'utf8'), 'deploy ALL=(root) NOPASSWD: /usr/bin/systemctl restart brinu-contact\n');
  assert.equal(statSync(file).mode & 0o777, 0o440);
  assert.doesNotMatch(read('deploy/bootstrap.sh'), /sudoers|usermod/);
});

test('running the installer again keeps the key', (t) => {
  const { dir, run } = installService(t);
  const file = join(dir, 'etc/brinu-contact.env');
  assert.equal(readFileSync(file, 'utf8'), 'RESEND_API_KEY=\nOWNER_EMAIL=\n');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  writeFileSync(file, 'RESEND_API_KEY=kept\nOWNER_EMAIL=kept\n');
  run();
  assert.equal(readFileSync(file, 'utf8'), 'RESEND_API_KEY=kept\nOWNER_EMAIL=kept\n');
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

function releasedSite(t, releases) {
  const dir = temporaryFolder(t);
  const root = join(dir, 'brinu');
  mkdirSync(join(root, 'contact'), { recursive: true });
  for (const [age, { sha, service }] of releases.entries()) {
    mkdirSync(join(root, 'releases', sha), { recursive: true });
    const time = new Date(Date.now() - (age + 1) * 60_000);
    utimesSync(join(root, 'releases', sha), time, time);
    if (service) writeFileSync(join(root, 'contact', `${sha}.mjs`), service);
  }
  symlinkSync(join(root, 'releases', releases[0].sha), join(root, 'current'));
  if (releases[0].service) symlinkSync(join(root, 'contact', `${releases[0].sha}.mjs`), join(root, 'contact/current.mjs'));
  writeStub(dir, 'sudo', '');
  return {
    dir,
    root,
    env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}` },
    site: () => basename(readlinkSync(join(root, 'current'))),
    service: () => basename(readlinkSync(join(root, 'contact/current.mjs')), '.mjs'),
    calls: () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8') : ''),
  };
}

test('rollback switches the service of the target release', (t) => {
  const vm = releasedSite(t, [{ sha: 'new', service: 'good' }, { sha: 'old', service: 'good' }, { sha: 'before' }]);
  const script = join(vm.dir, 'rollback.sh');
  writeFileSync(script, read('deploy/rollback.sh').replace('/var/www/brinu', vm.root));
  const rollback = (...args) => execFileSync('bash', [script, ...args], { env: vm.env, stdio: 'pipe' });

  rollback();
  assert.deepEqual([vm.site(), vm.service()], ['old', 'old']);
  assert.equal(vm.calls(), 'sudo systemctl restart brinu-contact\n');

  rollback('before');
  assert.deepEqual([vm.site(), vm.service()], ['before', 'old'], 'a release without a service leaves it alone');
  assert.equal(vm.calls(), 'sudo systemctl restart brinu-contact\n');

  rollback('new');
  assert.deepEqual([vm.site(), vm.service()], ['new', 'new']);
});

const INVALID = '{"ok":false,"code":"invalid"}';
const workflow = () => read('.github/workflows/deploy.yml');
const dedent = (block) => block.replace(/^ {10}/gm, '');

function deployCommit(vm, sha, service) {
  mkdirSync(join(vm.root, 'releases', sha), { recursive: true });
  writeFileSync(join(vm.root, 'contact', `${sha}.mjs`), service);
  writeStub(vm.dir, 'curl', `grep -q good "${vm.root}/contact/current.mjs" && [[ "$*" == *http://127.0.0.1:8787/api/contact* ]] && printf '%s' '${INVALID}'`);
  const remote = dedent(workflow().match(/<<'EOF'\n([\s\S]*?\n) {10}EOF\n/)[1]);
  return spawnSync('bash', ['-s', '--', vm.root, sha, '2'], { input: remote, env: vm.env, encoding: 'utf8' });
}

test('workflow publishes the service of the commit and smoke tests it', (t) => {
  const steps = workflow();
  assert.ok(steps.includes('npm run build:contact'));
  assert.ok(steps.indexOf('npm run build:contact') < steps.indexOf('Configure SSH'));
  assert.match(steps, /rsync .* dist-contact\/contact\.mjs "\$\{target\}:\$\{SITE_ROOT\}\/contact\/\$\{GITHUB_SHA\}\.mjs"/);

  const vm = releasedSite(t, [{ sha: 'b', service: 'good' }, { sha: 'a', service: 'good' }]);
  writeStub(vm.dir, 'sudo', `readlink "${vm.root}/current" >> "${vm.dir}/site-at-restart"`);
  const { status, stderr } = deployCommit(vm, 'c', 'good');
  assert.equal(status, 0, stderr);
  assert.deepEqual([vm.site(), vm.service()], ['c', 'c']);
  assert.match(vm.calls(), /^sudo systemctl restart brinu-contact\ncurl /);
  assert.match(readFileSync(join(vm.dir, 'site-at-restart'), 'utf8'), /releases\/b\n$/, 'the site switches after the service');
  assert.deepEqual(readdirSync(join(vm.root, 'releases')).sort(), ['b', 'c']);
  assert.deepEqual(readdirSync(join(vm.root, 'contact')).sort(), ['b.mjs', 'c.mjs', 'current.mjs']);

  const smoke = dedent(steps.slice(steps.indexOf('- name: Smoke test')).split('run: |\n')[1]);
  const smokeWith = (reply) => {
    writeStub(vm.dir, 'curl', `case "$*" in *nao-existe*) printf 404 ;; *https://brinu.xyz/api/contact*) printf '%s' '${reply}' ;; esac`);
    return spawnSync('bash', ['-e', '-c', smoke], { env: vm.env }).status;
  };
  assert.equal(smokeWith(INVALID), 0);
  assert.notEqual(smokeWith(''), 0);
  assert.notEqual(smokeWith('{"ok":true}'), 0);
});

test('workflow keeps the site when the new service does not answer', (t) => {
  const vm = releasedSite(t, [{ sha: 'b', service: 'good' }, { sha: 'a' }]);
  const failed = deployCommit(vm, 'c', 'broken');
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /contact service did not answer/);
  assert.deepEqual([vm.site(), vm.service()], ['b', 'b']);
  assert.equal(vm.calls().match(/sudo systemctl restart brinu-contact/g).length, 2, 'the previous service is started again');
  assert.deepEqual(readdirSync(join(vm.root, 'releases')).sort(), ['a', 'b'], 'the failed release is no rollback target');

  const denied = releasedSite(t, [{ sha: 'b', service: 'good' }, { sha: 'a' }]);
  writeStub(denied.dir, 'sudo', 'exit 1');
  assert.equal(deployCommit(denied, 'c', 'good').status, 1);
  assert.deepEqual([denied.site(), denied.service()], ['b', 'b']);
  assert.deepEqual(readdirSync(join(denied.root, 'releases')).sort(), ['a', 'b'], 'a refused restart leaves no release behind either');

  const first = releasedSite(t, [{ sha: 'a' }]);
  assert.equal(deployCommit(first, 'b', 'broken').status, 1);
  assert.equal(first.site(), 'a');

  const again = releasedSite(t, [{ sha: 'a', service: 'good' }]);
  assert.equal(deployCommit(again, 'a', 'broken').status, 1);
  assert.ok(existsSync(join(again.root, 'releases/a')), 'the live release is never removed');
});

test('workflow pruning keeps the service of every kept release', (t) => {
  const vm = releasedSite(t, ['e', 'd', 'c', 'b'].map((sha) => ({ sha, service: 'good' })));
  assert.equal(deployCommit(vm, 'f', 'good').status, 0);
  assert.deepEqual(readdirSync(join(vm.root, 'releases')).sort(), ['e', 'f']);
  assert.deepEqual(readdirSync(join(vm.root, 'contact')).sort(), ['current.mjs', 'e.mjs', 'f.mjs']);
  assert.equal(vm.service(), 'f');
});
