import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContactServer } from '../server/contact/handler.ts';
import { createLimiter } from '../server/contact/limits.ts';
import { buildConfirmation, buildNotice } from '../server/contact/mail.ts';
import { createResend } from '../server/contact/resend.ts';
import { validateContactBrief } from '../src/utils/contact-brief.ts';
import { phoneDigits } from '../src/utils/contact-sanitize.ts';

const OWNER = 'owner@example.com';
const RECORDED = JSON.parse(readFileSync(new URL('./fixtures/contact-mail.json', import.meta.url), 'utf8'));

const HOUR = 3_600_000;
const NOON = Date.UTC(2026, 11, 12, 12);

function clockedLimiter(start = NOON) {
  let now = start;
  const limiter = createLimiter(() => now);
  return { reserve: (email, ip) => limiter.reserve({ email, ip }), setNow: (ms) => (now = ms) };
}

test('limits stop the 4th per e-mail, 6th per ip and 21st per day', () => {
  const byEmail = clockedLimiter();
  for (let i = 0; i < 3; i += 1) assert.ok(byEmail.reserve('ana@example.com', `10.0.0.${i}`));
  assert.equal(byEmail.reserve('ana@example.com', '10.0.0.9'), null);
  assert.ok(byEmail.reserve('bia@example.com', '10.0.0.9'), 'another visitor still gets through');

  const byIp = clockedLimiter();
  for (let i = 0; i < 5; i += 1) assert.ok(byIp.reserve(`lead${i}@example.com`, '10.0.0.1'));
  assert.equal(byIp.reserve('lead5@example.com', '10.0.0.1'), null);
  assert.ok(byIp.reserve('lead5@example.com', '10.0.0.2'));

  const byDay = clockedLimiter(Date.UTC(2026, 11, 12, 0));
  for (let i = 0; i < 20; i += 1) {
    byDay.setNow(Date.UTC(2026, 11, 12, i));
    assert.ok(byDay.reserve(`lead${i}@example.com`, `10.0.0.${i}`));
  }
  byDay.setNow(Date.UTC(2026, 11, 12, 23, 59, 59));
  assert.equal(byDay.reserve('late@example.com', '10.0.1.1'), null);
  byDay.setNow(Date.UTC(2026, 11, 13, 0));
  assert.ok(byDay.reserve('late@example.com', '10.0.1.1'), 'the daily cap restarts at 00:00 UTC');
});

test('the hourly window slides and survives midnight', () => {
  const limiter = clockedLimiter();
  assert.ok(limiter.reserve('ana@example.com', '10.0.0.1'));
  limiter.setNow(NOON + 59 * 60_000);
  assert.ok(limiter.reserve('ana@example.com', '10.0.0.1'));
  assert.ok(limiter.reserve('ana@example.com', '10.0.0.1'));
  assert.equal(limiter.reserve('ana@example.com', '10.0.0.1'), null);
  limiter.setNow(NOON + HOUR);
  assert.ok(limiter.reserve('ana@example.com', '10.0.0.1'), 'only the first brief left the last hour');
  assert.equal(limiter.reserve('ana@example.com', '10.0.0.1'), null);

  const night = clockedLimiter(Date.UTC(2026, 11, 12, 23, 50));
  for (let i = 0; i < 3; i += 1) assert.ok(night.reserve('ana@example.com', '10.0.0.1'));
  night.setNow(Date.UTC(2026, 11, 13, 0, 10));
  assert.equal(night.reserve('ana@example.com', '10.0.0.1'), null, 'a new UTC day does not clear the last hour');
});

test('a released slot is free again', () => {
  const limiter = clockedLimiter();
  const releases = [1, 2, 3].map(() => limiter.reserve('ana@example.com', '10.0.0.1'));
  assert.equal(limiter.reserve('ana@example.com', '10.0.0.1'), null);
  releases[1]();
  releases[1]();
  assert.ok(limiter.reserve('ana@example.com', '10.0.0.1'));
  assert.equal(limiter.reserve('ana@example.com', '10.0.0.1'), null, 'releasing twice frees one slot only');
});

test('a new limiter starts empty', () => {
  const before = clockedLimiter();
  for (let i = 0; i < 3; i += 1) before.reserve('ana@example.com', '10.0.0.1');
  assert.equal(before.reserve('ana@example.com', '10.0.0.1'), null);
  assert.ok(clockedLimiter().reserve('ana@example.com', '10.0.0.1'));
});

test('notice goes to the inbox with the owner in bcc and the visitor as reply-to', () => {
  const { brief, locale } = RECORDED['pt-br'];
  const notice = buildNotice(brief, locale, false, OWNER);
  assert.equal(notice.from, 'Formulário brinu.xyz <site@brinu.xyz>');
  assert.deepEqual(notice.to, ['contato@brinu.xyz']);
  assert.deepEqual(notice.bcc, [OWNER]);
  assert.equal(notice.reply_to, 'ana@example.com');
  const { bcc, ...visible } = notice;
  assert.doesNotMatch(JSON.stringify(visible), /owner@example\.com/, 'a reply-all never reaches the owner address');
});

test('notice matches the recorded script output', () => {
  for (const [name, { brief, locale, flagged, notice }] of Object.entries(RECORDED)) {
    const { subject, text } = buildNotice(brief, locale, flagged, OWNER);
    assert.deepEqual({ subject, text }, notice, name);
  }
});

test('confirmation is sent from and replies to contato', () => {
  const { brief, locale } = RECORDED.en;
  const mail = buildConfirmation(brief, locale);
  assert.equal(mail.from, 'Brinu // Bruno Dinis <contato@brinu.xyz>');
  assert.equal(mail.reply_to, 'contato@brinu.xyz');
  assert.deepEqual(mail.to, ['ana@example.com']);
  assert.equal(mail.bcc, undefined);
});

test('confirmation matches the recorded script output', () => {
  const recorded = Object.entries(RECORDED).filter(([, sample]) => sample.confirmation);
  assert.equal(recorded.length, 6);
  for (const [name, { brief, locale, confirmation }] of recorded) {
    const { subject, text, html } = buildConfirmation(brief, locale);
    assert.deepEqual({ subject, text, html }, confirmation, name);
  }
});

const hangingFetch = (_url, init) =>
  new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));

test('resend client posts the payload with the key', async () => {
  const calls = [];
  const send = createResend('re_secret', async (url, init) => {
    calls.push({ url, init });
    return new Response('{"id":"1"}');
  });
  const payload = buildConfirmation(RECORDED.en.brief, 'en');
  await send(payload, 1000);
  const [{ url, init }] = calls;
  assert.equal(url, 'https://api.resend.com/emails');
  assert.equal(init.method, 'POST');
  assert.deepEqual(init.headers, { Authorization: 'Bearer re_secret', 'Content-Type': 'application/json' });
  assert.deepEqual(JSON.parse(init.body), payload);
});

test('resend client failures name the reason and nothing else', async () => {
  const payload = buildConfirmation(RECORDED.en.brief, 'en');
  const failWith = (fetchImpl) => createResend('re_secret', fetchImpl)(payload, 20).then(() => 'sent', (error) => error.message);
  assert.equal(await failWith(async () => new Response('{"message":"ana@example.com"}', { status: 429 })), 'http 429');
  assert.equal(await failWith(async () => new Response('', { status: 500 })), 'http 500');
  assert.equal(await failWith(async () => Promise.reject(new TypeError('re_secret ana@example.com'))), 'network');
  assert.equal(await failWith(hangingFetch), 'timeout');
});

const VALID = {
  name: 'Ana Souza',
  company: 'Hana Studio',
  email: 'Ana@Example.com',
  phone: '+55 16 99123-4567',
  services: ['web-system', 'site'],
  budget: '8k-15k',
  deadline: '1-3-months',
  message: 'Preciso de um painel interno com login e relatórios.',
  website: '',
};

async function startService(t, { send, now } = {}) {
  const sent = [];
  const timeouts = [];
  const logs = [];
  const server = createContactServer({
    send: async (payload, timeoutMs) => {
      timeouts.push(timeoutMs);
      await send?.(payload, timeoutMs);
      sent.push(payload);
    },
    limiter: createLimiter(now),
    ownerEmail: OWNER,
    log: (line) => logs.push(JSON.parse(line)),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/api/contact`;
  const request = (init) => fetch(url, init);
  const post = async (body, headers = {}) => {
    const response = await request({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/json');
    return response.json();
  };
  const notices = () => sent.filter((mail) => mail.from.includes('site@'));
  const confirmations = () => sent.filter((mail) => mail.from.includes('contato@'));
  return { request, post, sent, timeouts, logs, notices, confirmations };
}

const isNotice = (payload) => payload.from.includes('site@');

test('service answers ok after both sends', async (t) => {
  const service = await startService(t);
  assert.deepEqual(await service.post(VALID), { ok: true });
  assert.equal(service.sent.length, 2);
  const [notice, confirmation] = service.sent;
  assert.equal(notice.subject, 'Nova proposta: Ana Souza // Hana Studio');
  assert.equal(notice.reply_to, 'ana@example.com');
  assert.deepEqual(notice.bcc, [OWNER]);
  assert.match(notice.text, /^Nome: Ana Souza\nEmpresa: Hana Studio\nE-mail: ana@example\.com\nWhatsApp: \(16\) 99123-4567\n/);
  assert.deepEqual(confirmation.to, ['ana@example.com']);
  assert.deepEqual(service.logs, [{ outcome: 'sent', detail: '' }]);
});

test('confirmation never carries the owner address', async (t) => {
  const service = await startService(t);
  for (const locale of ['pt-br', 'en']) await service.post({ ...VALID, locale });
  assert.equal(service.confirmations().length, 2);
  for (const mail of service.confirmations()) assert.doesNotMatch(JSON.stringify(mail), /owner@example\.com/);
});

test('confirmation and notice follow the visitor locale', async (t) => {
  const service = await startService(t);
  await service.post({ ...VALID, locale: 'en' });
  assert.equal(service.confirmations()[0].subject, '[Brinu] Transmission confirmed: I got your brief');
  assert.match(service.notices()[0].text, /^Idioma do visitante: Inglês \(en\) — responder em inglês$/m);
  for (const [i, locale] of ['pt-br', undefined, 'fr', 42].entries()) {
    await service.post({ ...VALID, email: `v${i}@example.com`, locale }, { 'X-Forwarded-For': `10.0.0.${i}` });
    assert.match(service.confirmations().at(-1).subject, /Transmissão confirmada/, String(locale));
    assert.match(service.notices().at(-1).text, /^Idioma do visitante: Português \(pt-br\)$/m, String(locale));
  }
});

test('invalid briefs are refused without mailing', async (t) => {
  const service = await startService(t);
  const invalid = [
    'not json',
    '',
    '[]',
    'null',
    {},
    { ...VALID, name: 'A' },
    { ...VALID, name: 'x'.repeat(81) },
    { ...VALID, email: '' },
    { ...VALID, email: 'ana@example' },
    { ...VALID, email: `${'a'.repeat(250)}@x.com` },
    { ...VALID, phone: '16 9912' },
    { ...VALID, phone: '123456789012' },
    { ...VALID, phone: '', preferWhatsapp: true },
    { ...VALID, services: [] },
    { ...VALID, services: ['hacker'] },
    { ...VALID, services: 'web-system' },
    { ...VALID, message: 'curto demais' },
    { ...VALID, message: 'x'.repeat(2001) },
    { ...VALID, name: String.fromCharCode(0x200b).repeat(5) },
  ];
  for (const body of invalid) {
    assert.deepEqual(await service.post(body), { ok: false, code: 'invalid' }, JSON.stringify(body).slice(0, 60));
  }
  assert.equal(service.sent.length, 0);
  assert.deepEqual(service.logs[0], { outcome: 'invalid', detail: 'body' });
  assert.deepEqual(service.logs.at(-2), { outcome: 'invalid', detail: 'message' });
});

test('hostile text reaches the mail sanitized', async (t) => {
  const service = await startService(t);
  const hostile = {
    ...VALID,
    name: `Ana <script>x</script>\r\nBcc: evil@x.com${String.fromCharCode(0x202e)}`,
    company: `Hana${String.fromCharCode(0)}\nStudio`,
    budget: 'free',
    deadline: 42,
    message: `Linha um <b>negrito</b>\r\n\r\n\r\n\r\n\r\nLinha dois${String.fromCharCode(0x200b)} final ok`,
  };
  assert.deepEqual(await service.post(hostile), { ok: true });
  const [notice, confirmation] = service.sent;
  assert.equal(notice.subject, 'Nova proposta: Ana scriptx/script Bcc: evil@x.com // Hana Studio');
  assert.match(notice.text, /^Orçamento: A combinar$/m);
  assert.match(notice.text, /^Prazo: Flexível$/m);
  assert.ok(notice.text.endsWith('Linha um bnegrito/b\n\n\nLinha dois final ok'));
  assert.doesNotMatch(confirmation.html, /<script|<b>/);
});

test('only a real boolean turns the whatsapp preference on', async (t) => {
  const service = await startService(t);
  await service.post({ ...VALID, preferWhatsapp: true });
  assert.match(service.notices()[0].text, /^WhatsApp: \(16\) 99123-4567\nRetorno preferido: WhatsApp$/m);
  await service.post({ ...VALID, phone: '', preferWhatsapp: 'true' });
  assert.match(service.notices()[1].text, /^Retorno preferido: E-mail$/m);
});

test('filled honeypot sends only the flagged notice', async (t) => {
  const service = await startService(t);
  for (const [i, website] of ['https://autofill.example', 1, 0, true, false, ['x'], {}, ' '].entries()) {
    const before = service.sent.length;
    const reply = await service.post({ ...VALID, email: `trap${i}@example.com`, website }, { 'X-Forwarded-For': `10.0.0.${i}` });
    assert.deepEqual(reply, { ok: true });
    assert.equal(service.sent.length, before + 1, JSON.stringify(website));
    assert.equal(service.sent.at(-1).subject, '[Portfolio][Possível spam] Nova proposta: Ana Souza // Hana Studio');
    assert.match(service.sent.at(-1).text, /campo anti-bot veio preenchido/);
  }
  assert.deepEqual(service.confirmations(), []);
  assert.equal(service.logs.at(-1).outcome, 'sent-flagged');

  await service.post({ ...VALID, website: null }, { 'X-Forwarded-For': '10.0.1.1' });
  assert.equal(service.notices().at(-1).subject, 'Nova proposta: Ana Souza // Hana Studio', 'a null honeypot is a person');
});

test('filled honeypot with an invalid brief is dropped', async (t) => {
  const service = await startService(t);
  assert.deepEqual(await service.post({ website: 'x' }), { ok: true });
  assert.deepEqual(await service.post({ ...VALID, email: 'nope', website: 'x' }), { ok: true });
  assert.equal(service.sent.length, 0);
  assert.deepEqual(service.logs.at(-1), { outcome: 'dropped-honeypot', detail: 'email' });
});

test('service refuses the brief past the limit without mailing', async (t) => {
  const service = await startService(t);
  for (let i = 0; i < 3; i += 1) assert.deepEqual(await service.post(VALID), { ok: true });
  assert.deepEqual(await service.post({ ...VALID, email: 'ANA@example.com' }), { ok: false, code: 'rate-limited' });
  assert.equal(service.notices().length, 3);
  assert.equal(service.logs.at(-1).outcome, 'rate-limited');
});

test('the visitor address is the last forwarded entry', async (t) => {
  const service = await startService(t);
  for (let i = 0; i < 5; i += 1) {
    await service.post({ ...VALID, email: `a${i}@example.com` }, { 'X-Forwarded-For': `1.1.1.${i}, 10.0.0.1` });
  }
  const reply = await service.post({ ...VALID, email: 'a5@example.com' }, { 'X-Forwarded-For': '9.9.9.9, 10.0.0.1' });
  assert.deepEqual(reply, { ok: false, code: 'rate-limited' });
  assert.deepEqual(await service.post({ ...VALID, email: 'a5@example.com' }, { 'X-Forwarded-For': '10.0.0.1, 10.0.0.2' }), { ok: true });
});

test('other methods answer 405', async (t) => {
  const service = await startService(t);
  for (const method of ['GET', 'PUT', 'DELETE', 'OPTIONS', 'HEAD']) {
    const response = await service.request({ method });
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get('allow'), 'POST');
  }
});

test('other content types answer 415', async (t) => {
  const service = await startService(t);
  for (const type of ['text/plain;charset=utf-8', 'application/x-www-form-urlencoded', 'application/json-patch+json']) {
    const response = await service.request({ method: 'POST', headers: { 'Content-Type': type }, body: JSON.stringify(VALID) });
    assert.equal(response.status, 415, type);
  }
  assert.equal(service.sent.length, 0);
  assert.deepEqual(await service.post(VALID, { 'Content-Type': 'Application/JSON; charset=utf-8' }), { ok: true });
});

test('oversized bodies answer 413', async (t) => {
  const service = await startService(t);
  const padded = (bytes) => JSON.stringify(VALID).padEnd(bytes);
  const headers = { 'Content-Type': 'application/json' };
  const limit = 32 * 1024 - 3;
  assert.equal(Buffer.byteLength(padded(limit)), 32 * 1024 - 2, 'the sample has one two-byte character');
  assert.deepEqual(await service.post(padded(limit)), { ok: true });

  for (const bytes of [32 * 1024 + 1, 5_000_000]) {
    const sized = await service.request({ method: 'POST', headers, body: padded(bytes) });
    assert.equal(sized.status, 413, `${bytes} with length`);
    const chunked = await service.request({ method: 'POST', headers, body: new Blob([padded(bytes)]).stream(), duplex: 'half' });
    assert.equal(chunked.status, 413, `${bytes} chunked`);
  }
  assert.equal(service.sent.length, 2);
});

test('simultaneous briefs never exceed a limit', async (t) => {
  const service = await startService(t, { send: () => new Promise((resolve) => setTimeout(resolve, 20)) });
  const replies = await Promise.all(Array.from({ length: 10 }, () => service.post(VALID)));
  assert.equal(replies.filter((reply) => reply.ok).length, 3);
  assert.equal(replies.filter((reply) => reply.code === 'rate-limited').length, 7);
  assert.equal(service.notices().length, 3);
});

test('failed notice gives the slot back', async (t) => {
  let down = true;
  const service = await startService(t, { send: async () => { if (down) throw new Error('http 429'); } });
  for (let i = 0; i < 6; i += 1) assert.deepEqual(await service.post(VALID), { ok: false, code: 'server-error' });
  down = false;
  for (let i = 0; i < 3; i += 1) assert.deepEqual(await service.post(VALID), { ok: true });
  assert.deepEqual(await service.post(VALID), { ok: false, code: 'rate-limited' });
});

test('failed or slow notice answers server-error', async (t) => {
  for (const [fetchImpl, detail] of [
    [async () => new Response('', { status: 429 }), 'http 429'],
    [async () => new Response('', { status: 500 }), 'http 500'],
    [hangingFetch, 'timeout'],
  ]) {
    const send = createResend('re_secret', fetchImpl);
    const service = await startService(t, { send: (payload, timeoutMs) => send(payload, timeoutMs / 400) });
    assert.deepEqual(await service.post(VALID), { ok: false, code: 'server-error' });
    assert.deepEqual(service.timeouts, [8000], 'one attempt, 8 s, no confirmation');
    assert.deepEqual(service.logs, [{ outcome: 'mail-error', detail }]);
  }
});

test('failed confirmation still answers ok', async (t) => {
  for (const [fetchImpl, detail] of [
    [async () => new Response('', { status: 422 }), 'http 422'],
    [hangingFetch, 'timeout'],
  ]) {
    const send = createResend('re_secret', fetchImpl);
    const service = await startService(t, {
      send: async (payload, timeoutMs) => { if (!isNotice(payload)) await send(payload, timeoutMs / 250); },
    });
    assert.deepEqual(await service.post(VALID), { ok: true });
    assert.deepEqual(service.timeouts, [8000, 5000]);
    assert.deepEqual(service.logs, [{ outcome: 'sent-unconfirmed', detail }]);
  }
});

test('log lines carry no personal data', async (t) => {
  let fail = false;
  const send = createResend('re_secret', async () => {
    if (fail) throw new Error('ana@example.com re_secret');
    return new Response('{}');
  });
  const service = await startService(t, { send });
  const headers = { 'X-Forwarded-For': '203.0.113.7' };
  await service.post(VALID, headers);
  await service.post({ ...VALID, website: 'x' }, headers);
  await service.post({ ...VALID, message: 'curta', name: 'A' }, headers);
  await service.post('Ana Souza ana@example.com', headers);
  fail = true;
  await service.post(VALID, headers);
  fail = false;
  await service.post(VALID, headers);
  await service.post(VALID, headers);
  await service.request({ method: 'GET' });
  assert.deepEqual(service.logs.map(({ outcome }) => outcome), [
    'sent', 'sent-flagged', 'invalid', 'invalid', 'mail-error', 'sent', 'rate-limited', 'refused',
  ], 'one line per request');
  assert.deepEqual(service.logs[2], { outcome: 'invalid', detail: 'name,message' });
  assert.doesNotMatch(JSON.stringify(service.logs), /ana|souza|99123|painel|203\.0|re_secret|owner/i);
});

test('own domain addresses get no confirmation', async (t) => {
  const service = await startService(t);
  assert.deepEqual(await service.post({ ...VALID, email: 'Contato@Brinu.xyz' }), { ok: true });
  assert.equal(service.notices().length, 1);
  assert.equal(service.confirmations().length, 0);
  await service.post({ ...VALID, email: 'ana@notbrinu.xyz' });
  assert.equal(service.confirmations().length, 1);
});

test('a repeated brief is sent again', async (t) => {
  const service = await startService(t);
  await service.post(VALID);
  await service.post(VALID);
  assert.equal(service.notices().length, 2);
  assert.deepEqual(service.notices()[0], service.notices()[1]);
});

test('service accepts every phone format the form accepts', async (t) => {
  const phones = [
    '',
    '16 99123-4567',
    '(16) 3333-4444',
    '+55 16 99123-4567',
    '+55 0 16 9912-3456',
    '+55 0 16 9912-345',
    '+55 00 16 99123456',
    '0055 0 16 99123-456',
    '0055 16 99123-4567',
    '016 99123-4567',
    '00 16 99123 4567',
    '5516991234567',
    '55 16 3333 4444',
    '+5516991234567',
    '016991234567',
  ];
  const service = await startService(t);
  let accepted = 0;
  for (const [i, phone] of phones.entries()) {
    assert.equal(phoneDigits(phoneDigits(phone)), phoneDigits(phone), `phoneDigits is idempotent for ${phone}`);
    const checked = validateContactBrief({ ...VALID, email: `p${i}@example.com`, phone });
    if (!checked.ok) continue;
    accepted += 1;
    assert.deepEqual(await service.post({ ...checked.brief, website: '', locale: 'pt-br' }, { 'X-Forwarded-For': `10.0.0.${i}` }), { ok: true }, phone);
    const digits = checked.brief.phone;
    const lines = service.notices().at(-1).text.split('\n');
    if (digits) assert.ok(lines.includes(`WhatsApp: (${digits.slice(0, 2)}) ${digits.slice(2, -4)}-${digits.slice(-4)}`), phone);
    else assert.ok(!lines.some((line) => line.startsWith('WhatsApp')));
  }
  assert.ok(accepted >= 10, `${accepted} accepted`);
});

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function bundleOutsideTheRepo(t) {
  execFileSync('npm', ['run', 'build:contact'], { cwd: ROOT, stdio: 'ignore' });
  assert.deepEqual(readdirSync(join(ROOT, 'dist-contact')), ['contact.mjs']);
  const dir = mkdtempSync(join(tmpdir(), 'brinu-contact-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  copyFileSync(join(ROOT, 'dist-contact/contact.mjs'), join(dir, 'contact.mjs'));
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

test('bundle runs alone and listens only on loopback', async (t) => {
  const cwd = bundleOutsideTheRepo(t);
  const port = await freePort();
  const child = spawn(process.execPath, ['contact.mjs'], {
    cwd,
    env: { RESEND_API_KEY: 're_secret', OWNER_EMAIL: OWNER, PORT: String(port) },
  });
  t.after(() => child.kill());
  const ask = (host) =>
    fetch(`http://${host}:${port}/api/contact`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });

  let reply;
  for (let i = 0; i < 50 && !reply; i += 1) {
    reply = await ask('127.0.0.1').catch(() => new Promise((resolve) => setTimeout(resolve, 100)));
  }
  assert.deepEqual(await reply.json(), { ok: false, code: 'invalid' });

  const external = Object.values(networkInterfaces()).flat().find((net) => net.family === 'IPv4' && !net.internal);
  if (external) await assert.rejects(ask(external.address), 'the service answers outside loopback');
});

test('a restart lets the brief being sent finish', async (t) => {
  const port = await freePort();
  const slowResend = 'data:text/javascript,globalThis.fetch = async () => { await new Promise((done) => setTimeout(done, 400)); return new Response("{}"); };';
  const child = spawn(process.execPath, ['--import', slowResend, join(ROOT, 'server/contact/main.ts')], {
    env: { RESEND_API_KEY: 're_secret', OWNER_EMAIL: OWNER, PORT: String(port) },
  });
  t.after(() => child.kill('SIGKILL'));
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  const exited = once(child, 'exit');
  const send = (body) => fetch(`http://127.0.0.1:${port}/api/contact`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  for (let i = 0; i < 50; i += 1) {
    if (await send('{}').catch(() => null)) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const pending = send(JSON.stringify(VALID));
  await new Promise((resolve) => setTimeout(resolve, 200));
  child.kill('SIGTERM');
  assert.deepEqual(await (await pending).json(), { ok: true });
  assert.deepEqual(await exited, [0, null]);
  assert.match(output, /"outcome":"sent"/);
});

test('missing variable stops the service by name', (t) => {
  const cwd = bundleOutsideTheRepo(t);
  const full = { RESEND_API_KEY: 're_secret', OWNER_EMAIL: OWNER };
  for (const name of Object.keys(full)) {
    for (const value of [undefined, '']) {
      const { [name]: _omitted, ...rest } = full;
      const env = value === undefined ? rest : { ...rest, [name]: value };
      const { status, stdout, stderr } = spawnSync(process.execPath, ['contact.mjs'], { cwd, env, encoding: 'utf8', timeout: 10_000 });
      assert.equal(status, 1, name);
      assert.equal(stderr.trim(), `Missing environment variable: ${name}`);
      assert.equal(stdout, '');
    }
  }
});
