// Unit tests for api/feedback.js. GitHub is mocked (globalThis.fetch); no network, no real issue.
import test from 'node:test';
import assert from 'node:assert/strict';
import handler, { looksSensitive, makeTitle, makeBody, resetRateLimit } from '../api/feedback.js';

const TOKEN = 'ghp_FAKE_TEST_TOKEN_not_real';
function call(body, { method = 'POST', headers = {}, raw } = {}) {
  return new Promise(resolve => {
    const req = { method, headers: { host: 'fruitflop.vercel.app', 'x-real-ip': '203.0.113.7', ...headers }, body: raw !== undefined ? raw : body };
    const res = { h: {}, status: 0, setHeader(k, v) { this.h[k] = v; }, writeHead(s, h) { this.status = s; Object.assign(this.h, h); },
      end(t) { resolve({ status: this.status, headers: this.h, json: t ? JSON.parse(t) : null }); } };
    handler(req, res);
  });
}
let calls;
function mockGithub(status = 201, payload = { number: 12 }) {
  calls = [];
  globalThis.fetch = async (url, init) => { calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    return { status, json: async () => payload }; };
}
test.beforeEach(() => { resetRateLimit(); process.env.FEEDBACK_GITHUB_TOKEN = TOKEN; delete process.env.FEEDBACK_GITHUB_REPO; mockGithub(); });

test('valid message files one issue with label, escaped body, server-side token', async () => {
  const r = await call({ message: 'Bug: slices reset\n[x](http://evil) @someone ```break```' });
  assert.equal(r.status, 200); assert.deepEqual(r.json, { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.github.com/repos/0andadream/fruitflop/issues');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ' + TOKEN);
  assert.deepEqual(calls[0].body.labels, ['feedback']);
  assert.equal(calls[0].body.title, 'Feedback: Bug: slices reset');
  assert.match(calls[0].body.body, /^````text\n/);           // fence longer than the ``` inside
  assert.ok(!JSON.stringify(r).includes(TOKEN));
});
test('title neutralises @mentions and control chars; body fences backticks', () => {
  assert.equal(makeTitle('hi @bob\u202e there'), 'Feedback: hi @\u200bbob there');
  assert.equal(makeTitle('x'.repeat(200)).length, 'Feedback: '.length + 60);
  assert.match(makeBody('a ````` b'), /^``````text\n/);
});
test('empty and whitespace messages are rejected, nothing filed', async () => {
  for (const m of ['', '   \n ', undefined, 5]) { const r = await call({ message: m }); assert.equal(r.status, 400); assert.equal(r.json.error, 'empty_message'); }
  assert.equal(calls.length, 0);
});
test('1500 cap: 1500 ok, 1501 rejected', async () => {
  assert.equal((await call({ message: 'a'.repeat(1500) })).status, 200);
  const r = await call({ message: 'a'.repeat(1501) });
  assert.equal(r.status, 400); assert.equal(r.json.error, 'message_too_long'); assert.equal(calls.length, 1);
});
test('honeypot filled: answers ok but files nothing', async () => {
  const r = await call({ message: 'hello', website: 'http://spam' });
  assert.equal(r.status, 200); assert.equal(calls.length, 0);
});
test('unknown fields refused', async () => {
  const r = await call({ message: 'hello', address: '5abc' }); assert.equal(r.status, 400); assert.equal(calls.length, 0);
});
test('missing token fails clearly (503) and does not call GitHub', async () => {
  delete process.env.FEEDBACK_GITHUB_TOKEN;
  const r = await call({ message: 'hello' });
  assert.equal(r.status, 503); assert.equal(r.json.error, 'not_configured'); assert.equal(calls.length, 0);
});
test('GitHub failure or network error -> 502, no detail leaked', async () => {
  mockGithub(401, { message: 'Bad credentials ' + TOKEN });
  let r = await call({ message: 'hello' });
  assert.equal(r.status, 502); assert.deepEqual(r.json, { ok: false, error: 'upstream_failed' });
  globalThis.fetch = async () => { throw new Error('boom ' + TOKEN); };
  r = await call({ message: 'hello' });
  assert.equal(r.status, 502); assert.ok(!JSON.stringify(r).includes(TOKEN));
});
test('per-IP limit: 4th message in the window is 429; another IP is fine', async () => {
  for (let i = 0; i < 3; i++) assert.equal((await call({ message: 'm' + i })).status, 200);
  const r = await call({ message: 'm4' });
  assert.equal(r.status, 429); assert.equal(r.json.error, 'rate_limited'); assert.ok(r.headers['Retry-After']);
  assert.equal((await call({ message: 'm5' }, { headers: { 'x-real-ip': '198.51.100.9' } })).status, 200);
});
test('sensitive-looking content is refused and never filed', async () => {
  const bad = ['my addr 5H4PGAjSKLghMjXkvBdTPuUUmatnzcf9t6yLgBbrRTx11mqT', '0x3750e5aa1f9361234f01a97d0d3b23561191b3fd',
    'key ' + 'ab'.repeat(32), '{"encoded":"abc","encoding":{"content":["pkcs8"]}}',
    'abandon ability able about above absent absorb abstract absurd abuse access accident'];
  for (const m of bad) { assert.equal(looksSensitive(m), true, m); const r = await call({ message: m }); assert.equal(r.status, 400); assert.equal(r.json.error, 'looks_sensitive'); }
  assert.equal(calls.length, 0);
  assert.equal(looksSensitive('The faucet button was confusing. Slices reset after a failed session, why?'), false);
});
test('method and origin checks', async () => {
  assert.equal((await call({}, { method: 'GET' })).status, 405);
  assert.equal((await call({}, { method: 'OPTIONS' })).status, 204);
  assert.equal((await call({ message: 'x' }, { headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await call({ message: 'x' }, { headers: { origin: 'https://fruitflop.vercel.app' } })).status, 200);
  assert.equal((await call(null, { raw: '{not json' })).status, 400);
  assert.equal((await call(null, { raw: JSON.stringify({ message: 'a' }) + ' '.repeat(9000) })).status, 413);
});
test('string JSON body is parsed (Vercel without auto-parse)', async () => {
  const r = await call(null, { raw: JSON.stringify({ message: 'hello' }) }); assert.equal(r.status, 200);
});
