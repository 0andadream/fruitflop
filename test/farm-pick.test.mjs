import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

const load = (f) => vm.runInNewContext(readFileSync(new URL(`../lib/${f}`, import.meta.url), 'utf8') + '\nglobalThis;', {});
const K = load('farm-pick.js').FruitFlopPick;
const FLOP = 10n ** 18n;
const flop = (n) => BigInt(Math.round(n * 1e6)) * 10n ** 12n;
const NOW = Date.parse('2026-12-11T12:00:00Z');
const MIN = 60_000;

const row = (miner, extra = {}) => ({
  miner, endpoint: `https://${miner}.example`, model: 'qwen/qwen3-8b', ready: true,
  minEscrowFlop: '0.8', maxTurns: 1, maxDurationSeconds: 1200, waiting: 0, inProgress: 10, ...extra
});
const hist = (miner, status, agoMin, escrow = String(flop(3.5))) => ({ miner, status, at: NOW - agoMin * MIN, escrow });

test('history turns into per-miner settled and bad counts; undecided and never-escrowed entries are ignored', () => {
  const s = K.statsFromHistory([
    hist('A', 'Settled', 30), hist('A', 'Settled', 60), hist('A', 'Failed', 90),
    hist('B', 'Stuck', 10), hist('B', 'Refunded', 20), hist('B', 'Pending', 5),
    hist('C', 'Failed', 15, '0'),
    hist('D', 'Failed', 60 * 60, String(flop(3.5)))      // older than 48 h
  ], NOW);
  assert.deepEqual({ ...s.A }, { settled: 2, bad: 1, lastBadAt: NOW - 90 * MIN });
  assert.equal(s.B.bad, 2);
  assert.equal(s.B.settled, 0);
  assert.equal(s.C, undefined);
  assert.equal(s.D, undefined);
});

test('weak means at least two tries with under half settled', () => {
  assert.equal(K.isWeak(undefined), false);
  assert.equal(K.isWeak({ settled: 0, bad: 1 }), false);
  assert.equal(K.isWeak({ settled: 0, bad: 2 }), true);
  assert.equal(K.isWeak({ settled: 1, bad: 1 }), false);
  assert.equal(K.isWeak({ settled: 1, bad: 3 }), true);
  assert.ok(K.settleRate({ settled: 3, bad: 0 }) > K.settleRate(undefined));
  assert.ok(K.settleRate({ settled: 0, bad: 2 }) < K.settleRate(undefined));
});

test('a miner that settled for this wallet outranks one that failed, whatever the load', () => {
  const stats = K.statsFromHistory([
    hist('m7', 'Settled', 40), hist('m7', 'Settled', 80),
    hist('m17', 'Refunded', 30), hist('m17', 'Stuck', 70)
  ], NOW);
  const r = K.rankMiners([row('m17', { inProgress: 1 }), row('m7', { inProgress: 40, waiting: 5 })],
    { model: 'qwen/qwen3-8b', now: NOW, stats });
  assert.deepEqual(Array.from(r, (c) => c.miner), ['m7', 'm17']);
  assert.equal(r[1].weak, true);
});

test('with no history the cheapest escrow wins, then the lighter load', () => {
  const r = K.rankMiners([
    row('x', { minEscrowFlop: '3.5' }), row('y', { minEscrowFlop: '0.8', inProgress: 30 }),
    row('z', { minEscrowFlop: '0.8', inProgress: 5, waiting: 1 })
  ], { model: 'qwen/qwen3-8b', now: NOW });
  assert.deepEqual(Array.from(r, (c) => c.miner), ['z', 'y', 'x']);
});

test('miners that failed in this tab, or never started, go last but stay available', () => {
  const r = K.rankMiners([row('a'), row('b'), row('c')], {
    model: 'qwen/qwen3-8b', now: NOW, failedAt: { a: NOW - 10 * MIN }, notStartedAt: { b: NOW - 2 * MIN }
  });
  assert.equal(r[0].miner, 'c');
  assert.deepEqual(Array.from(r.slice(1), (c) => c.cooling), [true, true]);
  const later = K.rankMiners([row('a')], { model: 'qwen/qwen3-8b', now: NOW, failedAt: { a: NOW - 46 * MIN } });
  assert.equal(later[0].cooling, false);
});

test('not ready, wrong model, no turns, short duration, bad or over-cap minimums are filtered out', () => {
  const r = K.rankMiners([
    row('ok'), row('down', { ready: false }), row('other', { model: 'qwen/qwen3-14b' }),
    row('noturn', { maxTurns: 0 }), row('short', { maxDurationSeconds: 300 }),
    row('junk', { minEscrowFlop: 'free' }), row('dear', { minEscrowFlop: '12' }),
    { miner: 'x' }, null
  ], { model: 'qwen/qwen3-8b', now: NOW, maxEscrowRaw: K.MAX_ESCROW_RAW });
  assert.deepEqual(Array.from(r, (c) => c.miner), ['ok']);
  assert.equal(K.rankMiners('nope', {}).length, 0);
});

test('minimum escrow parsing is exact and rounds up past 18 decimals', () => {
  assert.equal(K.minEscrowRaw({ minEscrowFlop: '0.8' }), flop(0.8));
  assert.equal(K.minEscrowRaw({ minEscrowFlop: 3.5 }), flop(3.5));
  assert.equal(K.minEscrowRaw({ minEscrowFlop: '0.0000000000000000011' }), 2n);
  assert.equal(K.minEscrowRaw({ minEscrowFlop: '0' }), null);
  assert.equal(K.minEscrowRaw({ minEscrowFlop: '-1' }), null);
  assert.equal(K.minEscrowRaw({}), null);
});

test('escrow spends the free balance minus the buffer, capped at 9.99 FLOP', () => {
  assert.equal(K.MAX_ESCROW_RAW, flop(9.99));
  assert.equal(K.chooseEscrow({ minRaw: flop(0.8), freeRaw: flop(10.39) }), flop(9.99));
  assert.equal(K.chooseEscrow({ minRaw: flop(0.8), freeRaw: flop(6.22) }), flop(6.22) - K.SPEND_BUFFER_RAW);
  assert.equal(K.chooseEscrow({ minRaw: flop(0.8), freeRaw: flop(50) }), flop(9.99));
});

test('escrow is never below the miner minimum and is refused when the balance cannot cover minimum plus buffer', () => {
  assert.equal(K.chooseEscrow({ minRaw: flop(3.5), freeRaw: flop(3.5) + K.SPEND_BUFFER_RAW }), flop(3.5));
  assert.equal(K.chooseEscrow({ minRaw: flop(3.5), freeRaw: flop(3.5) }), null);
  assert.equal(K.chooseEscrow({ minRaw: flop(3.5), freeRaw: flop(1) }), null);
  assert.equal(K.chooseEscrow({ minRaw: 0n, freeRaw: flop(5) }), null);
  assert.equal(K.chooseEscrow({ minRaw: 'x', freeRaw: flop(5) }), null);
});

test('queued sessions share the balance, and the escrow never leaves less than the buffer', () => {
  const two = K.chooseEscrow({ minRaw: flop(0.8), freeRaw: flop(10), sessions: 2 });
  assert.equal(two, (flop(10) - K.SPEND_BUFFER_RAW) / 2n);
  for (const free of [1, 2.5, 7, 9.99, 10.39, 25]) {
    for (const sessions of [1, 2, 3]) {
      const e = K.chooseEscrow({ minRaw: flop(0.8), freeRaw: flop(free), sessions });
      if (e !== null) assert.ok(e + K.SPEND_BUFFER_RAW <= flop(free) || e === flop(0.8), `${free}/${sessions}`);
    }
  }
});
