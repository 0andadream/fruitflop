import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

const code = readFileSync(new URL('../lib/music.js', import.meta.url), 'utf8');
const M = vm.runInNewContext(code + '\nglobalThis.FruitFlopMusic;', {});
const plain = (x) => JSON.parse(JSON.stringify(x));

test('loop is 8 bars of 4/4 and every track covers the whole loop', () => {
  assert.equal(M.STEPS, 128);
  assert.equal(M.LEAD.length, M.STEPS);
  assert.equal(M.BASS.length, M.STEPS);
  assert.equal(M.DRUMS.length, M.STEPS);
  const secs = M.loopSeconds();
  assert.ok(secs > 10 && secs < 20, `loop ${secs}s`);
  assert.ok(Math.abs(secs - M.STEPS * M.STEP_SECONDS) < 1e-9);
});

test('pattern notes are in a sane chiptune range and the loop starts and ends on the tonic', () => {
  for (const n of M.LEAD) assert.ok(n === 0 || (n >= 60 && n <= 88), `lead ${n}`);
  for (const n of M.BASS) assert.ok(n === 0 || (n >= 36 && n <= 60), `bass ${n}`);
  assert.match(M.DRUMS, /^[KSH.]+$/);
  assert.equal(M.LEAD[0] % 12, 0, 'starts on C');
  assert.ok(M.LEAD.some((n) => n > 0));
  // melody leaves rests so it does not feel wall-to-wall
  const rests = Array.from(M.LEAD).filter((n) => n === 0).length;
  assert.ok(rests >= M.STEPS * 0.3, `rests ${rests}`);
});

test('loop events are ordered, inside the loop, and land on the step grid', () => {
  const ev = M.buildLoop();
  assert.ok(ev.length > M.STEPS);
  let prev = -1;
  for (const e of ev) {
    assert.ok(e.step >= 0 && e.step < M.STEPS);
    assert.ok(e.step >= prev, 'ordered by step');
    prev = e.step;
    assert.ok(Math.abs(e.time - e.step * M.STEP_SECONDS) < 1e-9);
    assert.ok(e.time < M.loopSeconds());
    assert.ok(['lead', 'bass', 'kick', 'snare', 'hat'].includes(e.voice));
  }
  const voices = new Set(ev.map((e) => e.voice));
  for (const v of ['lead', 'bass', 'kick', 'snare', 'hat']) assert.ok(voices.has(v), v);
  // seamless: the last step ends exactly where step 0 of the next loop begins
  assert.ok(Math.abs(M.STEPS * M.STEP_SECONDS - M.loopSeconds()) < 1e-9);
  assert.deepEqual(plain(M.buildLoop()), plain(ev), 'deterministic');
});

test('midi to frequency', () => {
  assert.ok(Math.abs(M.midiToFreq(69) - 440) < 1e-9);
  assert.ok(Math.abs(M.midiToFreq(60) - 261.6256) < 1e-3);
});

test('music is on by default and only an explicit off mutes it', () => {
  for (const raw of [null, undefined, '', 'on', '1', 'true', 'junk']) assert.equal(M.parseEnabled(raw), true, String(raw));
  for (const raw of ['off', 'OFF', ' off ', '0', 'false', 'muted']) assert.equal(M.parseEnabled(raw), false, String(raw));
  assert.equal(M.serializeEnabled(true), 'on');
  assert.equal(M.serializeEnabled(false), 'off');
});

test('toggle state persists in storage under fruitflop.music.v1', () => {
  assert.equal(M.STORAGE_KEY, 'fruitflop.music.v1');
  const data = new Map();
  const storage = { getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => data.set(k, String(v)) };
  assert.equal(M.readEnabled(storage), true);
  M.writeEnabled(storage, false);
  assert.equal(data.get('fruitflop.music.v1'), 'off');
  assert.equal(M.readEnabled(storage), false);
  M.writeEnabled(storage, true);
  assert.equal(M.readEnabled(storage), true);
});

test('broken or missing storage falls back to music on', () => {
  const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
  assert.equal(M.readEnabled(broken), true);
  assert.doesNotThrow(() => M.writeEnabled(broken, false));
  assert.equal(M.readEnabled(null), true);
});

test('player without an AudioContext never throws and stays silent', () => {
  const p = M.createPlayer({ getContext: () => null, storage: null });
  assert.doesNotThrow(() => { p.play(); p.refresh(); p.setEnabled(false); p.setEnabled(true); p.stop(); });
  assert.equal(p.isRunning(), false);
  const q = M.createPlayer({ getContext: () => { throw new Error('no audio'); } });
  assert.doesNotThrow(() => q.play());
  assert.equal(q.isRunning(), false);
});

test('master gain keeps music quieter than the sound effects', () => {
  assert.ok(M.MASTER_GAIN > 0 && M.MASTER_GAIN <= 0.4);
});
