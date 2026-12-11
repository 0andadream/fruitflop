import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

const code = readFileSync(new URL('../lib/farm-prompts.js', import.meta.url), 'utf8');
const P = vm.runInNewContext(code + '\nglobalThis.FruitFlopPrompts;', {});
const N = P.MAIN_PROMPTS.length;
const seeded = (seed) => () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };

test('pool has 13 prompts including the 550 / 2 one, exactly worded', () => {
  assert.equal(N, 13);
  assert.ok(P.MAIN_PROMPTS.includes("Is it not weird that if you divide 550 by 2 it doesn't give 225?"));
  assert.equal(new Set(P.MAIN_PROMPTS).size, N);
});

test('no repeat until the pool is exhausted, across several rounds', () => {
  const rng = seeded(7);
  let state = null, prev = -1;
  for (let round = 0; round < 6; round++) {
    const seen = new Set();
    for (let k = 0; k < N; k++) {
      // simulate a reload: state only travels through JSON, as localStorage does
      const pick = P.pickNext(N, JSON.parse(JSON.stringify(state)), rng);
      assert.ok(!seen.has(pick.index), `repeat inside round ${round}`);
      assert.notEqual(pick.index, prev, 'immediate repeat across reshuffle');
      seen.add(pick.index); prev = pick.index; state = pick.state;
    }
    assert.equal(seen.size, N);
  }
});

test('garbage or mismatched state starts a fresh round', () => {
  for (const bad of [null, 'x', 5, {}, { n: 99, used: [1, 2] }, { n: N, used: 'no' }, { n: N, used: [-1, 1.5, 'a', 999] }]) {
    const pick = P.pickNext(N, bad, () => 0);
    assert.ok(pick.index >= 0 && pick.index < N);
    assert.deepEqual(Array.from(pick.state.used), [pick.index]);
  }
});

test('rng edge values stay in range', () => {
  for (const r of [0, 0.9999999, 1, NaN, -1]) {
    const pick = P.pickNext(N, null, () => r);
    assert.ok(pick.index >= 0 && pick.index < N);
  }
});

test('follow-up avoids an immediate repeat and the cap stays short (150)', () => {
  for (let last = 0; last < P.FOLLOWUP_PROMPTS.length; last++)
    for (const r of [0, 0.5, 0.999]) assert.notEqual(P.pickFollowup(last, () => r).index, last);
  assert.equal(P.FARM_MAX_TOKENS, 150);
  assert.ok(P.FARM_MAX_TOKENS > 32 && P.FARM_MAX_TOKENS < 512);
});

test('every prompt but the 550 / 2 one asks for a short answer', () => {
  const matt = "Is it not weird that if you divide 550 by 2 it doesn't give 225?";
  assert.equal(P.MAIN_PROMPTS[N - 1], matt);
  for (const prompt of P.MAIN_PROMPTS) {
    if (prompt === matt) continue;
    assert.match(prompt, /\b(2-3 sentences|under 80 words)\b/, prompt);
    assert.ok(prompt.length <= 120, `prompt too long: ${prompt}`);
  }
});
