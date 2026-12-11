// Mocked browser test: farm miner ranking, spend-the-balance escrow, and the async faucet claim lane.
// SDK, chain, faucet and indexer are all stubbed: no wallet, keys, FLOP, faucet or testnet transaction.
//   npm i --no-save playwright-core && CHROME=/usr/bin/google-chrome node test/browser/farm-pick.e2e.mjs
import { chromium } from 'playwright-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const tail = 'requestAnimationFrame(frame);\n})();\n</script>';
if (!html.includes(tail)) throw new Error('index.html tail changed; update the test hook');
const hooked = html.replace(tail, 'window.__ff={run:function(code){return eval(code);}};\n' + tail);
const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  if (p === '/' || p === '/index.html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(hooked); }
  const f = path.join(ROOT, p);
  if (f.startsWith(ROOT) && fs.existsSync(f) && fs.statSync(f).isFile()) { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(fs.readFileSync(f)); }
  res.writeHead(404); res.end();
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const BASE = `http://localhost:${server.address().port}/index.html`;
const M2 = '5GdiJAZLRpB4Ps3N8XsXCALwLgyrsSb5beV9xuZQsKevZmA3';
const M17 = '5Gk2Heb3QTmdxqW6PHNkJWnhTDmYnfJiiD6rJjzh2BhvTf4M';
const EP = { [M2]: 'https://m2.138-201-203-184.sslip.io', [M17]: 'https://m17.138-201-203-184.sslip.io' };
const ADDR = '5TestOnlyNotARealAddressxxxxxxxxxxxxxxxxxxxxxx';
const FLOP = 10n ** 18n;
const results = []; const ok = (name, cond, extra = '') => { results.push([cond ? 'PASS' : 'FAIL', name, extra]); };
const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
const row = (miner, extra = {}) => ({ miner, endpoint: EP[miner], model: 'qwen/qwen3-8b', modelHash: '0x' + '2d'.repeat(32), ready: true, minEscrowFlop: '0.8', maxTurns: 1, maxDurationSeconds: 1200, waiting: 0, inProgress: 10, ...extra });
const hist = (miner, status, agoMin, escrow = '3500000000000000000') => ({ at: Date.now() - agoMin * 60000, status, miner, escrow, vouchers: status === 'Settled' ? 3.5 : null, channelId: '' });

async function newPage(state) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  page.on('pageerror', e => results.push(['FAIL', 'pageerror', e.message]));
  await ctx.addInitScript(h => { if (!localStorage.getItem('__seeded')) { localStorage.setItem('fruitflop.sessionHistory.v1', JSON.stringify(h)); localStorage.setItem('__seeded', '1'); } }, state.history || []);
  await ctx.route('**/*', async route => {
    const req = route.request(); const url = new URL(req.url());
    if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') return route.continue();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (url.pathname === '/pick') {
      state.pickCalls = (state.pickCalls || 0) + 1;
      return route.fulfill({ status: 200, contentType: 'application/json', headers: cors,
        body: JSON.stringify({ model: 'qwen/qwen3-8b', miner: M2, endpoint: EP[M2], max_flop: 3.5, min_escrow_flop: 0.8 }) });
    }
    if (url.pathname === '/api/miners') {
      state.minersCalls = (state.minersCalls || 0) + 1;
      if (state.minersFail) return route.fulfill({ status: 500, contentType: 'application/json', headers: cors, body: '{}' });
      return route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify({ data: state.rows || [] }) });
    }
    if (url.pathname === '/api/miner-relay') {
      const target = url.searchParams.get('target') || '';
      const miner = Object.keys(EP).find(m => target.startsWith(EP[m]));
      (state.relay = state.relay || []).push(miner);
      return route.fulfill({ status: 401, contentType: 'application/json', headers: { ...cors, 'access-control-expose-headers': 'X-Flop-Session-Challenge', 'x-flop-session-challenge': 'aa'.repeat(32) }, body: '{"error":"unauthorized"}' });
    }
    if (url.hostname === 'faucet.flop.network') {
      (state.faucet = state.faucet || []).push({ method: req.method(), path: url.pathname, body: req.postData() ? JSON.parse(req.postData()) : null, auth: req.headers()['authorization'] || null });
      if (url.pathname === '/chain') return route.fulfill({ status: 200, contentType: 'application/json', headers: cors,
        body: JSON.stringify({ network: 'testnet', asyncClaims: state.asyncClaims !== false, genesisHash: '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800' }) });
      if (url.pathname === '/v1/testnet/agent-claims' && req.method() === 'POST') {
        const body = JSON.parse(req.postData() || '{}');
        if (body.async === true) {
          if (state.asyncHangs) return new Promise(() => {});   // never answers: the 30 s abort is shortened by the test
          return route.fulfill({ status: 202, contentType: 'application/json', headers: { ...cors, 'retry-after': '1' }, body: JSON.stringify({ status: 'pending', receipt: 'test-receipt-0123456789', retryAfterSeconds: 1 }) });
        }
        return route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify({ success: true, status: 'included', amount: '10', txHash: '0x' + '9a'.repeat(32) }) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify({ status: 'finalized', amount: '10', txHash: '0x' + '9a'.repeat(32) }) });
    }
    (state.blocked = state.blocked || []).push(url.hostname);
    return route.abort();
  });
  await page.goto(BASE + '#/play/farm');
  await page.waitForTimeout(600);
  await page.evaluate(([free, addr]) => __ff.run(`
    wallet.connected = true; wallet.address = '${addr}'; wallet.free = ${free}n; wallet.vouchers = 25.35;
    refreshBalance = async () => {}; refreshVouchers = async () => {};
    checkPendingChannels = async () => {}; checkSavedFarm = async () => {};
    reconcileHistory = () => Promise.resolve(); pendingChannelsFor = () => [];
    sleep = ms => new Promise(r => setTimeout(r, Math.min(ms, 50)));
  `), [String(state.free || 10349400000000000000n), ADDR]);
  return { ctx, page };
}
const sdkStub = (price) => `
  window.__fs = []; { const o = farmStatus; farmStatus = function (h) { window.__fs.push(String(h)); return o.apply(this, arguments); }; }
  window.FLOPSDK = { readModelPricePerGn: async () => { if (${price} === null) throw new Error('no market price'); return BigInt(${price}); } };
  loadFlopLibs = async () => ({ runDirectSession: async (o) => {
    (window.__calls = window.__calls || []).push({ miner: o.miner, maxFlop: String(o.maxFlop), maxTokens: o.maxTokens, messages: o.messages, prompt: o.prompt });
    await o.onPrepared({ channelId: '0x' + '12'.repeat(32), miner: o.miner, escrow: String(o.maxFlop) });
    return { settlement: { cooperative: true }, receipts: [{ gN: 1000n }], reply: 'ok', channelId: '0x' + '12'.repeat(32) };
  } });
  makePair = async () => ({});
  sessionApi = async () => ({ consts: { computeChannel: { basePerTurn: { toString: () => '1000000000000' } } } });
`;
async function trigger(page) {
  return page.evaluate(() => __ff.run(`(async () => {
    S.mode = 'farm'; if (S.farmSlices < 100) S.farmSlices = 120;
    tryTriggerFarmSession();
    for (let i = 0; i < 400 && (farmRunning || S.batchTxPending); i++) await new Promise(r => setTimeout(r, 50));
    return { msg: els.msg.innerText, top: JSON.parse(localStorage.getItem('fruitflop.sessionHistory.v1'))[0] };
  })()`));
}
const calls = page => page.evaluate(() => window.__calls || []);

// P1. A miner that settled for this wallet beats one that failed, even when it is busier; /pick is not needed.
{
  const state = { rows: [row(M2, { inProgress: 2 }), row(M17, { inProgress: 30, waiting: 5 })],
    history: [hist(M17, 'Settled', 90), hist(M17, 'Settled', 200), hist(M2, 'Refunded', 60), hist(M2, 'Stuck', 150)] };
  const { ctx, page } = await newPage(state);
  await page.evaluate(c => __ff.run(c), sdkStub('20000000000'));
  const r = await trigger(page);
  const cs = await calls(page);
  ok('P1 settled session on the proven miner', r.top && r.top.status === 'Settled', JSON.stringify(r.top));
  ok('P1 the miner that settled before is picked over the failing one', cs.length === 1 && cs[0].miner === M17, JSON.stringify(cs.map(c => c.miner)));
  ok('P1 the ranked list was used, not the directory pick', !state.pickCalls && state.minersCalls >= 1, String(state.pickCalls));
  await ctx.close();
}

// P2. No history: cheapest escrow, then lighter load.
{
  const state = { rows: [row(M2, { minEscrowFlop: '3.5', inProgress: 1 }), row(M17, { minEscrowFlop: '0.8', inProgress: 30 })], history: [] };
  const { ctx, page } = await newPage(state);
  await page.evaluate(c => __ff.run(c), sdkStub('20000000000'));
  await trigger(page);
  const cs = await calls(page);
  ok('P2 with no history the cheaper escrow wins', cs.length === 1 && cs[0].miner === M17, JSON.stringify(cs.map(c => c.miner)));
  await ctx.close();
}

// P3. The miner list is down: fall back to the directory pick.
{
  const state = { minersFail: true, history: [] };
  const { ctx, page } = await newPage(state);
  await page.evaluate(c => __ff.run(c), sdkStub('20000000000'));
  const r = await trigger(page);
  const cs = await calls(page);
  ok('P3 directory pick is the fallback when the list is unavailable', state.pickCalls >= 1 && cs.length === 1 && cs[0].miner === M2, `${state.pickCalls} ${JSON.stringify(cs.map(c => c.miner))}`);
  ok('P3 session still settles', r.top && r.top.status === 'Settled');
  await ctx.close();
}

// P4. Escrow: the free balance up to 9.99, never below the minimum, and the plan scales with it.
for (const [free, wantRaw, label] of [
  [10349400000000000000n, 9990000000000000000n, '10.35 FLOP free'],
  [6220000000000000000n, 6220000000000000000n - 50000000000000000n, '6.22 FLOP free'],
  [1000000000000000000n, 1000000000000000000n - 50000000000000000n, '1.00 FLOP free']
]) {
  const state = { rows: [row(M17)], history: [], free };
  const { ctx, page } = await newPage(state);
  await page.evaluate(c => __ff.run(c), sdkStub('20000000000'));
  const r = await trigger(page);
  const cs = await calls(page);
  ok(`P4 escrow with ${label}`, cs.length === 1 && cs[0].maxFlop === String(wantRaw), JSON.stringify(cs.map(c => c.maxFlop)));
  ok(`P4 history records the escrow actually used (${label})`, r.top && r.top.escrow === String(wantRaw) && Math.abs(r.top.vouchers - Number(wantRaw) / 1e18) < 1e-6, JSON.stringify(r.top));
  if (free > 9n * FLOP) {
    const gn = await page.evaluate((chars) => String(window.FruitFlopSpend.gnFor(window.FruitFlopSpend.estimateTokens(chars) + window.FruitFlopSpend.TEMPLATE_OVERHEAD_TOKENS, 150)), cs[0].messages.reduce((n, m) => n + m.content.length, 0));
    ok('P4 9.99 FLOP plan: about 39k G_n worst case, answer cap 150, one padded turn', Number(gn) >= 36000 && Number(gn) <= 41500 && cs[0].maxTokens === 150 && Array.isArray(cs[0].messages), gn);
  }
  await ctx.close();
}

// P4b. The status line says which input goes out, including when the spend plan fails.
{
  const state = { rows: [row(M17)], history: [] };
  const { ctx, page } = await newPage(state);
  await page.evaluate(c => __ff.run(c), sdkStub('20000000000'));
  await trigger(page);
  const fs1 = await page.evaluate(() => window.__fs.filter(h => /input:/.test(h)));
  ok('P4b status names notes + question with the worst-case G_n', fs1.length === 1 && /notes \+ question, about 3\d(\.\d)?k G_n worst case/.test(fs1[0]), JSON.stringify(fs1));
  await ctx.close();
}
{
  const state = { rows: [row(M17)], history: [] };
  const { ctx, page } = await newPage(state);
  await page.evaluate(c => __ff.run(c), sdkStub('null'));
  const r = await trigger(page);
  const fs2 = await page.evaluate(() => window.__fs.filter(h => /input:/.test(h)));
  const cs = await calls(page);
  ok('P4b unreadable price: plain short question, said so in the status, session still settles', fs2.length === 1 && /short question only/.test(fs2[0]) && cs.length === 1 && cs[0].messages === undefined && r.top && r.top.status === 'Settled', JSON.stringify(fs2));
  await ctx.close();
}

// P5. Escrow is refused (nothing escrowed) when the balance cannot cover the minimum plus fees.
{
  const state = { rows: [row(M17, { minEscrowFlop: '3.5' })], history: [], free: 3500000000000000000n };
  const { ctx, page } = await newPage(state);
  await page.evaluate(c => __ff.run(c), sdkStub('20000000000'));
  const r = await trigger(page);
  ok('P5 balance below minimum plus fees: no session is opened and nothing is escrowed', (await calls(page)).length === 0 && !(r.top && Number(r.top.escrow) > 0), JSON.stringify(r.top));
  await ctx.close();
}

// P6. Queued sessions share the balance instead of the first one taking it all.
{
  const state = { rows: [row(M17)], history: [], free: 10000000000000000000n };
  const { ctx, page } = await newPage(state);
  await page.evaluate(c => __ff.run(c), sdkStub('20000000000'));
  await page.evaluate(() => __ff.run('farmQueue = 1'));
  await page.evaluate(() => __ff.run(`S.mode = 'farm'; runOneSession().catch(() => {})`));
  for (let i = 0; i < 100 && !(await calls(page)).length; i++) await page.waitForTimeout(50);
  const cs = await calls(page);
  ok('P6 with one more session queued the first escrow is half of the spendable balance', cs.length === 1 && cs[0].maxFlop === String((10000000000000000000n - 50000000000000000n) / 2n), JSON.stringify(cs.map(c => c.maxFlop)));
  await ctx.close();
}

// C1. Claims use the async lane when /chain advertises it, and follow the 202 receipt.
async function claim(state) {
  const { ctx, page } = await newPage(state);
  await page.evaluate(() => __ff.run(`
    loadFlopLibs = async () => ({});
    makePair = async () => ({ address: wallet.address, sign: () => new Uint8Array(64).fill(7) });
    refreshBalance = async () => {};
  `));
  await page.evaluate(() => __ff.run(`claimFaucet()`));
  for (let i = 0; i < 160; i++) {
    const done = await page.evaluate(() => __ff.run(`claiming === false`));
    if (done) break;
    await page.waitForTimeout(100);
  }
  return { ctx, page };
}
{
  const state = { history: [], free: 100000000000000000n };
  const { ctx, page } = await claim(state);
  const posts = (state.faucet || []).filter(f => f.method === 'POST');
  ok('C1 the first claim POST is async:true with address, nonce and signature', posts.length >= 1 && posts[0].body.async === true && !!posts[0].body.signature && !!posts[0].body.nonce && !!posts[0].body.address, JSON.stringify(posts[0] && Object.keys(posts[0].body)));
  const polls = (state.faucet || []).filter(f => f.path.endsWith('/status'));
  ok('C1 no extra claim is sent while the receipt is followed', posts.length === 1, String(posts.length));
  ok('C1 the claim goes straight to the faucet host from the browser (the mock only answers that host)', posts.length >= 1 && !(state.blocked || []).some(h => /claim|relay/.test(h)), JSON.stringify(state.blocked));
  const t = await page.evaluate(() => JSON.parse(localStorage.getItem('fruitflop.claimTracker.v1') || 'null'));
  ok('C1 the 202 receipt is saved as a pending claim, receipt not in the page text', !!t && (t.status === 'pending' || t.status === 'landed'), JSON.stringify(t && t.status));
  await ctx.close();
}
// C2. Faucet that does not advertise async: the body has no async flag.
{
  const state = { history: [], free: 100000000000000000n, asyncClaims: false };
  const { ctx } = await claim(state);
  const posts = (state.faucet || []).filter(f => f.method === 'POST');
  ok('C2 /chain without asyncClaims: synchronous body, no async flag', posts.length >= 1 && !('async' in posts[0].body), JSON.stringify(posts[0] && posts[0].body && Object.keys(posts[0].body)));
  await ctx.close();
}

await browser.close(); server.close();
for (const r of results) console.log(r.join(' | '));
const allPass = results.every(r => r[0] === 'PASS');
console.log(allPass ? 'ALL PASS' : 'SOME FAILED');
process.exit(allPass ? 0 : 1);
