import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { buildResume } from '../src/data/resume.ts';
import { DICTIONARIES } from '../src/i18n/dictionaries.ts';
import { runCommand } from '../src/utils/terminal/commands.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'dist');
const ADDRESS = 'contato@brinu.xyz';
const RESUME = join(DIST, 'curriculo-bruno-dinis.pdf');

const builtFiles = () => readdirSync(DIST, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));

test('connect-src lists no google host', () => {
  const pages = builtFiles().filter((file) => file.endsWith('.html'));
  assert.ok(pages.length > 0);
  for (const page of pages) {
    const directive = readFileSync(page, 'utf8').match(/connect-src ([^;"]*)/)?.[1];
    assert.equal(directive?.trim(), "'self' data:", page);
  }
});

const built = (path) => readFileSync(join(DIST, path), 'utf8');
const pdfText = () => execFileSync('pdftotext', [RESUME, '-'], { encoding: 'utf8' });

test('public places show the domain address', () => {
  const home = built('index.html');
  const mailtos = [...home.matchAll(/href="mailto:([^"?]+)/g)].map(([, address]) => address);
  assert.ok(mailtos.length >= 3, 'hero, contact card and footer');
  assert.deepEqual([...new Set(mailtos)], [ADDRESS]);
  assert.match(home, /"email":\s*"contato@brinu\.xyz"/, 'structured data');
  for (const locale of ['pt-br', 'en']) {
    assert.equal(DICTIONARIES[locale].dispatch.statusValue, ADDRESS);
    assert.ok(buildResume(locale).includes(ADDRESS));
    const terminal = JSON.stringify(runCommand('contact', locale));
    assert.deepEqual([...new Set(terminal.match(/[\w.]+@[\w.]+\w/g))], [ADDRESS]);
    assert.ok(terminal.includes(`mailto:${ADDRESS}`));
  }
});

test('resume pdf shows the domain address', () => {
  assert.ok(pdfText().includes(ADDRESS));
});

test('security.txt points to the domain address', () => {
  assert.match(built('.well-known/security.txt'), /^Contact: mailto:contato@brinu\.xyz$/m);
});

test('built site has no personal gmail', () => {
  for (const file of builtFiles()) assert.doesNotMatch(readFileSync(file, 'latin1'), /@gmail\.com/i, file);
  assert.doesNotMatch(pdfText(), /gmail/i);
});

test('domain address causes no horizontal overflow', async (t) => {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
  const server = createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://127.0.0.1');
    const file = join(DIST, pathname.endsWith('/') ? `${pathname}index.html` : pathname);
    if (!existsSync(file)) return void res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const executablePath = existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined;
  const browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  t.after(async () => {
    await browser.close();
    server.close();
  });

  for (const locale of ['pt-br', 'en']) {
    const context = await browser.newContext({ reducedMotion: 'reduce' });
    await context.addInitScript((value) => localStorage.setItem('brinu_locale', value), locale);
    const page = await context.newPage();
    for (const path of ['/', '/whoami/']) {
      for (const width of [320, 375, 768, 1024, 1440, 2560]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(`http://127.0.0.1:${server.address().port}${path}`, { waitUntil: 'load' });
        await page.evaluate(() => document.fonts.ready);
        const { scroll, client, shown, outside } = await page.evaluate((address) => {
          const root = document.documentElement;
          const links = [...document.querySelectorAll('a[href^="mailto:"]')].filter((link) => link.textContent.includes(address));
          return {
            scroll: root.scrollWidth,
            client: root.clientWidth,
            shown: links.length,
            outside: links.filter((link) => link.getBoundingClientRect().right > root.clientWidth).length,
          };
        }, ADDRESS);
        if (path === '/') assert.ok(shown > 0, 'the home page shows the address');
        assert.ok(scroll <= client, `${locale} ${path} @${width}: ${scroll} > ${client}`);
        assert.equal(outside, 0, `${locale} ${path} @${width}: the address leaves the screen`);
      }
    }
    await context.close();
  }
});

test('repository has no apps script reference', () => {
  const leftovers = new RegExp([['apps', 'script'].join('-'), ['script', 'google'].join('\\.')].join('|'), 'i');
  const tracked = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'src', 'tests', 'deploy', 'server', 'astro.config.mjs', 'README.md', '.github', 'public'], { cwd: ROOT, encoding: 'utf8' });
  const files = tracked.trim().split('\n').filter((file) => existsSync(join(ROOT, file)));
  assert.ok(files.length > 100);
  for (const file of files) assert.doesNotMatch(`${file}\n${readFileSync(join(ROOT, file), 'latin1')}`, leftovers, file);
  assert.equal(existsSync(join(ROOT, ['apps', 'script'].join('-'))), false);
});
