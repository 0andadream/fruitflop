import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

const W = vm.runInNewContext(readFileSync(new URL('../lib/farm-watchdog.js', import.meta.url), 'utf8') + '\nglobalThis;', {}).FruitFlopWatchdog;
const T0 = Date.parse('2026-12-11T08:43:38Z');

test('watchdog says nothing before about 3 minutes', () => {
  assert.equal(W.WARN_AFTER_MS, 180000);
  assert.equal(W.watchdogMessage({ startedAt: T0, now: T0 }), null);
  assert.equal(W.watchdogMessage({ startedAt: T0, now: T0 + 179000 }), null);
  assert.equal(W.watchdogMessage({}), null);
});

test('after 3 minutes with no verified turn it names the refund time', () => {
  const m = W.watchdogMessage({ startedAt: T0, now: T0 + 180000 });
  assert.equal(m.phase, 'waiting');
  assert.match(m.text, /^No verified turn yet/);
  assert.match(m.text, /Refundable at \d{1,2}[:.]\d{2}/);
  assert.equal(m.refundAt, T0 + 1200 * 2000, 'estimate errs late: 2 s per block');
});

test('a refund time from the chain check is used when known', () => {
  const chain = T0 + 35 * 60000;
  const m = W.watchdogMessage({ startedAt: T0, now: T0 + 5 * 60000, refundAt: chain });
  assert.equal(m.refundAt, chain);
  assert.ok(m.text.includes(W.formatLocalTime(chain)));
});

test('after the deadline it points to the Reclaim escrow button', () => {
  const m = W.watchdogMessage({ startedAt: T0, now: T0 + 41 * 60000 });
  assert.equal(m.phase, 'refundable');
  assert.match(m.text, /^No verified turn yet/);
  assert.match(m.text, /Reclaim escrow/);
  const byChain = W.watchdogMessage({ startedAt: T0, now: T0 + 4 * 60000, refundable: true });
  assert.equal(byChain.phase, 'refundable');
  assert.match(byChain.text, /Reclaim escrow/);
});
