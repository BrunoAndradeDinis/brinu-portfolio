import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLimiter } from '../server/contact/limits.ts';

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
