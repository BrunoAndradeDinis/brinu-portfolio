import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createLimiter } from '../server/contact/limits.ts';
import { buildConfirmation, buildNotice } from '../server/contact/mail.ts';
import { createResend } from '../server/contact/resend.ts';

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
