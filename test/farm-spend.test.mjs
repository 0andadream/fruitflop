import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

const load = (f) => vm.runInNewContext(readFileSync(new URL(`../lib/${f}`, import.meta.url), 'utf8') + '\nglobalThis;', {});
const S = load('farm-spend.js').FruitFlopSpend;
const P = load('farm-prompts.js').FruitFlopPrompts;
const ESCROW = 3_500_000_000_000_000_000n;
const BASE = 1_000_000_000_000n;
const priceOf = (flopPerGn) => BigInt(Math.round(flopPerGn * 1e18));
const plan = (flopPerGn, extra = {}) => S.planTurn({ escrowRaw: ESCROW, pricePerGn: priceOf(flopPerGn), basePerTurn: BASE, questionChars: 80, ...extra });

test('G_n matches the SDK flop-meter formula for the Qwen3-8B arch (reference values)', () => {
  // Reference numbers from measuredGn() in @flop-labs/sdk 0.16.0 compute-channel/flop-meter.js
  assert.equal(S.gnFor(0, 1), 16n);
  assert.equal(S.gnFor(30, 150), 2958n);
  assert.equal(S.gnFor(400, 150), 9098n);
  assert.equal(S.gnFor(600, 150), 12451n);
  assert.equal(S.gnFor(1000, 150), 19228n);
  assert.equal(S.gnFor(2000, 16), 34222n);
});

test('prompt tokens cost about as much compute as generated tokens', () => {
  const a = S.gnFor(500, 0), b = S.gnFor(0, 500);
  assert.ok(a > 0n && b > 0n);
  assert.ok(Number(a) / Number(b) > 0.9 && Number(a) / Number(b) < 2.1);
});

test('the plan never goes over the escrow and lands near it when the price allows', () => {
  for (const price of [0.00015, 0.0002, 0.0003, 0.0004, 0.0006, 0.0008]) {
    const p = plan(price);
    assert.ok(p.predictedRaw <= ESCROW, `price ${price}: ${p.predictedFlop}`);
    assert.ok(p.predictedRaw <= (ESCROW * 880n) / 1000n + 1n, `88% target, price ${price}: ${p.predictedFlop}`);
    if (!p.capped) assert.ok(p.predictedFlop >= 3.0, `close to the escrow, price ${price}: ${p.predictedFlop}`);
    assert.equal(p.maxTokens, 150);
    assert.ok(p.padded && p.notesChars > 0);
  }
});

test('the worst case is checked with the same tariff the chain uses', () => {
  const p = plan(0.0003);
  assert.equal(p.predictedRaw, S.tariffRaw(BASE, priceOf(0.0003), p.worstGn));
  assert.equal(p.worstGn, S.gnFor(p.promptTokensEst, p.maxTokens));
});

test('a cheaper price asks for more notes, up to the cap', () => {
  const a = plan(0.0006), b = plan(0.0003), c = plan(0.00005);
  assert.ok(b.notesChars > a.notesChars);
  assert.ok(c.notesChars >= b.notesChars);
  assert.ok(c.capped && c.notesChars <= S.NOTES.length);
  assert.ok(c.promptTokensEst <= S.MAX_PROMPT_TOKENS);
});

test('a dear price removes the notes and then shrinks the answer cap instead of overshooting', () => {
  const dear = plan(0.001);
  assert.equal(dear.padded, false);
  assert.ok(dear.maxTokens <= 150 && dear.maxTokens >= S.MIN_MAX_TOKENS);
  assert.ok(dear.predictedRaw <= ESCROW);
  const dearer = plan(0.002);
  assert.ok(dearer.maxTokens < dear.maxTokens);
  assert.ok(dearer.predictedRaw <= ESCROW);
});

test('a price so high that no turn fits, or an unknown price, falls back to the plain prompt', () => {
  for (const bad of [plan(0.05), S.planTurn({ escrowRaw: ESCROW, pricePerGn: 0n, basePerTurn: BASE, questionChars: 80 }),
    S.planTurn({ escrowRaw: ESCROW, pricePerGn: null, basePerTurn: BASE, questionChars: 80 }),
    S.planTurn({ escrowRaw: 'junk', pricePerGn: 1n, basePerTurn: BASE, questionChars: 80 }),
    S.planTurn({})]) {
    assert.equal(bad.padded, false);
    assert.equal(bad.notesChars, 0);
    assert.equal(bad.maxTokens, 150);
    assert.ok(bad.reason);
  }
});

test('calibration above 1 shrinks the next plan; it never makes it bolder', () => {
  const base = plan(0.0003);
  const cautious = plan(0.0003, { calibration: 1.25 });
  assert.ok(cautious.notesChars < base.notesChars);
  assert.ok(cautious.predictedRaw * 125n / 100n <= ESCROW);
  const bolder = plan(0.0003, { calibration: 0.7 }); // out of range input is treated as 1
  assert.equal(bolder.notesChars, base.notesChars);
});

test('calibration update and refusal', () => {
  assert.equal(S.updateCalibration(1, 10000, 11500), 1.15);
  assert.equal(S.updateCalibration(1, 10000, 8000), 1, 'a short answer must not make it bolder');
  assert.ok(S.updateCalibration(1.2, 10000, 8000) < 1.2 && S.updateCalibration(1.2, 10000, 8000) >= 1);
  assert.equal(S.updateCalibration(1, 10000, 100000), 2, 'clamped');
  assert.equal(S.updateCalibration(1, 0, 5), 1);
  assert.equal(S.calibrationAfterRefusal(1), 1.3);
  assert.equal(S.calibrationAfterRefusal(1.9), 2);
  assert.equal(S.parseCalibration(null), 1);
  assert.equal(S.parseCalibration('0.7'), 1);
  assert.equal(S.parseCalibration('1.4'), 1.4);
  assert.equal(S.parseCalibration('junk'), 1);
});

test('messages keep the farm question exactly, in its own user message', () => {
  const p = plan(0.0003);
  const q = "Is it not weird that if you divide 550 by 2 it doesn't give 225?";
  assert.ok(P.MAIN_PROMPTS.includes(q));
  const m = S.buildMessages(q, p, 3);
  assert.equal(m.length, 2);
  assert.equal(m[0].role, 'system');
  assert.equal(m[1].role, 'user');
  assert.equal(m[1].content, q);
  assert.ok(m[0].content.length > 500);
  assert.ok(!/\b(5[A-Za-z0-9]{46,}|0x[0-9a-fA-F]{40,})\b/.test(m[0].content), 'no addresses or hashes');
  assert.equal(S.buildMessages(q, plan(0.05), 0), null, 'unpadded plan sends the plain prompt');
});

test('notes are the planned size, end cleanly, and rotate with the offset', () => {
  for (const chars of [300, 1200, 1607, 3000, 5000]) {
    const n = S.buildNotes(chars, 0);
    assert.ok(n.length <= chars + 1 && n.length >= chars * 0.95, `${chars}: ${n.length}`);
    assert.match(n, /[.]$/);
  }
  assert.notEqual(S.buildNotes(800, 0), S.buildNotes(800, 4));
  assert.equal(S.buildNotes(0, 0), '');
  assert.equal(S.buildNotes(800, -3), S.buildNotes(800, S.NOTES.split('\n\n').length - 3));
});

test('estimated tokens for the real notes stay below the planned worst case (3.8 chars per token is a high estimate)', () => {
  const p = plan(0.0003);
  const text = S.buildNotes(p.notesChars, 0);
  const est = S.estimateTokens(text.length) + S.TEMPLATE_OVERHEAD_TOKENS + S.estimateTokens(80);
  assert.ok(est <= p.promptTokensEst + 2, `${est} vs ${p.promptTokensEst}`);
});

test('every farm prompt plans fine and prompt 13 is untouched', () => {
  assert.equal(P.MAIN_PROMPTS.length, 13);
  for (const q of P.MAIN_PROMPTS) {
    const p = plan(0.0003, { questionChars: q.length });
    assert.ok(p.predictedRaw <= ESCROW);
    const m = S.buildMessages(q, p, 0);
    assert.equal(m[1].content, q);
  }
  assert.equal(P.MAIN_PROMPTS[12], "Is it not weird that if you divide 550 by 2 it doesn't give 225?");
  assert.equal(P.FARM_MAX_TOKENS, 150);
});

test('expected spend: with the price implied by the 0.9 FLOP single short turn, the plan reaches about 3.1 FLOP', () => {
  // 0.9 FLOP for a turn of ~30 prompt + 150 generated tokens (2958 G_n)
  const price = (900_000_000_000_000_000n) / S.gnFor(30, 150);
  const p = S.planTurn({ escrowRaw: ESCROW, pricePerGn: price, basePerTurn: BASE, questionChars: 80 });
  assert.ok(p.predictedFlop >= 3.0 && p.predictedFlop <= 3.08, String(p.predictedFlop));
  assert.ok(p.notesChars > 1000 && p.notesChars < 2500, String(p.notesChars));
});
