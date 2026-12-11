// Mocked browser test: farm spend sizing. Each session is ONE turn (runDirectSession); its input is
// sized from the chain price so the worst-case tariff lands just under the 3.5 FLOP escrow, with the
// answer cap kept at 150 tokens. Checks: notes + exact question go out as messages, the plan stays
// under the escrow, a failed price read falls back to the plain short prompt, a dear price shrinks
// the plan, the calibration reacts to measured G_n and to a refused turn. SDK, chain and indexer are
// stubbed: no wallet, keys, FLOP, faucet or testnet transaction. Needs Chrome and playwright-core:
//   npm i --no-save playwright-core && CHROME=/usr/bin/google-chrome node test/browser/farm-spend.e2e.mjs
import { chromium } from 'playwright-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
// Serve index.html with a test-only hook into the game's closure.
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
const SHOTS = process.env.SHOTS || '';
const M2 = '5GdiJAZLRpB4Ps3N8XsXCALwLgyrsSb5beV9xuZQsKevZmA3';
const M17 = '5Gk2Heb3QTmdxqW6PHNkJWnhTDmYnfJiiD6rJjzh2BhvTf4M';
const EP = { [M2]: 'https://m2.138-201-203-184.sslip.io', [M17]: 'https://m17.138-201-203-184.sslip.io' };
const OLD_HISTORY = [
  { at: Date.parse('2026-12-10T07:27:30Z'), status: 'Failed', miner: M2, escrow: '0', vouchers: null, channelId: '' },
  { at: Date.parse('2026-12-10T00:29:00Z'), status: 'Refunded', miner: M17, escrow: '3500000000000000000', vouchers: null, channelId: '0x' + 'ab'.repeat(32) },
  { at: Date.parse('2026-12-09T10:00:00Z'), status: 'Settled', miner: M17, escrow: '3500000000000000000', vouchers: 3.5, channelId: '0x' + 'cd'.repeat(32) },
  { status: 'Bogus' },
];
let results = []; const ok = (name, cond, extra = '') => { results.push([cond ? 'PASS' : 'FAIL', name, extra]); };
const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox'] });

async function newPage(state) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  page.on('pageerror', e => results.push(['FAIL', 'pageerror', e.message]));
  await ctx.addInitScript(h => { if (!localStorage.getItem('__seeded')) { localStorage.setItem('fruitflop.sessionHistory.v1', JSON.stringify(h)); localStorage.setItem('fruitflop.farmPrompts.v1', JSON.stringify({ n: 13, used: [0,1,2,3,4,5,6,7,8,9,10,11,12], last: 12 })); localStorage.setItem('__seeded', '1'); } }, OLD_HISTORY);
  await ctx.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') return route.continue();
    if (url.pathname === '/pick') {
      const miner = state.picks.length > 1 ? state.picks.shift() : state.picks[0];
      state.pickCalls++;
      return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' },
        body: JSON.stringify({ model: 'qwen/qwen3-8b', miner, endpoint: EP[miner], max_flop: 3.5, min_escrow_flop: 3.5 }) });
    }
    if (url.pathname === '/api/miners') {
      state.minersCalls = (state.minersCalls || 0) + 1;
      if (state.minersFail) return route.fulfill({ status: 500, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: '{}' });
      return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' },
        body: JSON.stringify({ data: [{ miner: M2, model: 'qwen/qwen3-8b', modelHash: '0x' + '2d'.repeat(32), ready: true, maxTurns: 1 }] }) });
    }
    if (url.pathname === '/api/miner-relay') {
      const target = url.searchParams.get('target') || '';
      const miner = Object.keys(EP).find(m => target.startsWith(EP[m]));
      state.relay.push(miner);
      const mode = state.relayMode[miner] || 'ok';
      const cors = { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'X-Flop-Session-Challenge, Content-Type' };
      if (mode === '502') return route.fulfill({ status: 502, headers: cors, body: '' });
      if (mode === 'refused') return route.fulfill({ status: 400, contentType: 'application/json', headers: cors, body: '{"relay":true,"error":"target_not_allowed"}' });
      return route.fulfill({ status: 401, contentType: 'application/json', headers: { ...cors, 'x-flop-session-challenge': 'aa'.repeat(32) }, body: '{"error":"unauthorized"}' });
    }
    state.blocked.push(url.hostname);
    return route.abort();
  });
  await page.goto(BASE + '#/play/farm');
  const stale = await page.evaluate(() => localStorage.getItem('fruitflop.farmPrompts.v2'));
  ok('stale v1 used set is ignored (v2 starts empty on load)', stale === null, String(stale));
  await page.waitForTimeout(800);
  // Fake connected wallet (public-looking test address, no key) + stub chain reads.
  await page.evaluate(() => __ff.run(`
    wallet.connected = true; wallet.address = '5TestOnlyNotARealAddressxxxxxxxxxxxxxxxxxxxxxx'; wallet.free = (window.__FREE || 3750000000000000000n); wallet.vouchers = 25.35;
    refreshBalance = async () => {}; refreshVouchers = async () => {};
    checkPendingChannels = async () => {}; checkSavedFarm = async () => {};
    reconcileHistory = () => Promise.resolve(); pendingChannelsFor = () => [];
    sleep = ms => new Promise(r => setTimeout(r, Math.min(ms, 50)));
  `));
  return { ctx, page };
}
async function trigger(page) {
  return page.evaluate(() => __ff.run(`(async () => {
    S.mode = 'farm'; if (S.farmSlices < 100) S.farmSlices = 120;
    const ok = tryTriggerFarmSession();
    for (let i = 0; i < 400 && (farmRunning || S.batchTxPending); i++) await new Promise(r => setTimeout(r, 50));
    return { triggered: ok, farmSlices: S.farmSlices, pending: S.batchTxPending, msg: els.msg.innerText,
      top: JSON.parse(localStorage.getItem('fruitflop.sessionHistory.v1'))[0] };
  })()`));
}


// wallet stub has 3.75 FLOP free: the session escrows the balance minus the 0.05 FLOP buffer, 3.7 FLOP
const ESCROW = 3700000000000000000n;
// Page-side stubs. PRICE_RAW is the chain price per G_n in raw units (1 FLOP = 1e18).
const stubFor = (priceExpr, gnFactor) => `
  window.__fs = []; { const o = farmStatus; farmStatus = function (h) { window.__fs.push(String(h)); return o.apply(this, arguments); }; }
  window.FLOPSDK = { readModelPricePerGn: async () => { if (${priceExpr} === null) throw new Error('no market price'); return BigInt(${priceExpr}); } };
  loadFlopLibs = async () => ({ runDirectSession: async (o) => {
    const call = { prompt: o.prompt, messages: o.messages, maxTokens: o.maxTokens, maxFlop: String(o.maxFlop) };
    (window.__calls = window.__calls || []).push(call);
    if (window.__refuse) { throw new Error('turn tariff exceeds escrow'); }
    await o.onPrepared({ channelId: '0x' + '12'.repeat(32), miner: o.miner, escrow: String(o.maxFlop) });
    const S = window.FruitFlopSpend;
    const chars = o.messages ? o.messages.reduce((n, m) => n + m.content.length, 0) : String(o.prompt).length;
    const gN = BigInt(Math.round(Number(S.gnFor(S.estimateTokens(chars) + S.TEMPLATE_OVERHEAD_TOKENS, o.maxTokens)) * ${gnFactor}));
    return { settlement: { cooperative: true }, receipts: [{ gN }], reply: 'ok', channelId: '0x' + '12'.repeat(32) };
  } });
  makePair = async () => ({});
  sessionApi = async () => ({ consts: { computeChannel: { basePerTurn: { toString: () => '1000000000000' } } } });
`;
async function boot(state, priceExpr, gnFactor = 1) {
  const { ctx, page } = await newPage(state);
  await page.evaluate(c => __ff.run(c), stubFor(priceExpr, gnFactor));
  return { ctx, page };
}
const calls = page => page.evaluate(() => window.__calls || []);
const calib = page => page.evaluate(() => localStorage.getItem('fruitflop.farmSpend.v1'));
const charsOf = c => c.messages ? c.messages.reduce((n, m) => n + m.content.length, 0) : String(c.prompt).length;

const PRICE_03 = '300000000000000'; // 0.0003 FLOP per G_n: what a 0.9 FLOP single short turn implies
// 1. Price known: padded messages, exact question, worst case under the escrow and close to it.
{
  const state = { picks: [M2], relay: [], relayMode: {}, blocked: [], pickCalls: 0 };
  const { ctx, page } = await boot(state, `'${PRICE_03}'`);
  const lib = await page.evaluate(() => ({ main: window.FruitFlopPrompts.MAIN_PROMPTS, n: window.FruitFlopSpend.NOTES.length }));
  const seen = [];
  for (let i = 0; i < lib.main.length; i++) {
    const r = await trigger(page);
    ok(`run ${i + 1} settled`, r.top && r.top.status === 'Settled', JSON.stringify(r.top));
  }
  const cs = await calls(page);
  ok('one runDirectSession call per session (one turn)', cs.length === lib.main.length, String(cs.length));
  ok('input is messages (notes + question), no plain prompt', cs.every(c => Array.isArray(c.messages) && c.prompt === undefined), JSON.stringify(cs[0] && Object.keys(cs[0])));
  ok('system notes first, user question second', cs.every(c => c.messages.length === 2 && c.messages[0].role === 'system' && c.messages[1].role === 'user'));
  const users = cs.map(c => c.messages[1].content);
  ok('the user message is exactly a farm prompt, each used once across the round', new Set(users).size === lib.main.length && users.every(u => lib.main.includes(u)), String(new Set(users).size));
  ok('prompt 13 (550 / 2) is sent word for word', users.includes("Is it not weird that if you divide 550 by 2 it doesn't give 225?"));
  ok('answer cap stays 150 (inside the 60 s turn limit)', cs.every(c => c.maxTokens === 150), JSON.stringify(cs.map(c => c.maxTokens)));
  ok('escrow is the free balance minus the buffer (3.7 FLOP)', cs.every(c => c.maxFlop === String(ESCROW)));
  const predicted = await page.evaluate((chars) => chars.map(n => {
    const S = window.FruitFlopSpend;
    const gn = S.gnFor(S.estimateTokens(n) + S.TEMPLATE_OVERHEAD_TOKENS, 150);
    return Number(S.tariffRaw(1000000000000n, 300000000000000n, gn)) / 1e18;
  }), cs.map(charsOf));
  ok('worst-case tariff of every session is under the escrow', predicted.every(f => f < 3.7), JSON.stringify(predicted.map(f => +f.toFixed(3))));
  ok('and close to it (>= 3.0 FLOP at the implied price)', predicted.every(f => f >= 3.0), JSON.stringify(predicted.map(f => +f.toFixed(3))));
  ok('notes carry no wallet address or tx-looking hash', cs.every(c => !/\b(5[A-Za-z0-9]{46,}|0x[0-9a-fA-F]{40,})\b/.test(c.messages[0].content)));
  const c1 = await calib(page);
  ok('measured G_n at or below the plan keeps the calibration at 1 (never bolder)', c1 === null || Number(c1) === 1, String(c1));
  const fs = await page.evaluate(() => window.__fs);
  ok('settled status shows the processed G_n', fs.some(h => /SETTLED.*\d+ G_n processed/.test(h)), String(fs.find(h => /SETTLED/.test(h) || '')).slice(0, 200));
  ok('no request left the page to anywhere but localhost, the relay and the mocked indexer/pick', state.blocked.length === 0 || state.blocked.every(h => /fonts|sslip\.io/.test(h)), JSON.stringify(state.blocked));
  await ctx.close();
}

// 2. Price read fails (indexer 500): plain short prompt exactly as before.
{
  const state = { picks: [M2], relay: [], relayMode: {}, blocked: [], pickCalls: 0, minersFail: true };
  const { ctx, page } = await boot(state, `'${PRICE_03}'`);
  const r = await trigger(page);
  const cs = await calls(page);
  ok('indexer unavailable: session still settles', r.top && r.top.status === 'Settled', JSON.stringify(r.top));
  ok('falls back to the plain short prompt, cap 150', cs.length === 1 && typeof cs[0].prompt === 'string' && cs[0].messages === undefined && cs[0].maxTokens === 150, JSON.stringify(cs[0] && { p: typeof cs[0].prompt, m: cs[0].messages, t: cs[0].maxTokens }));
  await ctx.close();
}

// 3. Chain has no market price: same fallback.
{
  const state = { picks: [M2], relay: [], relayMode: {}, blocked: [], pickCalls: 0 };
  const { ctx, page } = await boot(state, 'null');
  const r = await trigger(page);
  const cs = await calls(page);
  ok('no chain price: session still settles with the plain prompt', r.top && r.top.status === 'Settled' && cs.length === 1 && cs[0].messages === undefined && cs[0].maxTokens === 150);
  await ctx.close();
}

// 4. Dear price: no notes, answer cap shrinks so the turn still fits.
{
  const state = { picks: [M2], relay: [], relayMode: {}, blocked: [], pickCalls: 0 };
  const { ctx, page } = await boot(state, `'2000000000000000'`); // 0.002 FLOP per G_n
  const r = await trigger(page);
  const cs = await calls(page);
  ok('dear price: settles', r.top && r.top.status === 'Settled');
  ok('dear price: no notes and a smaller answer cap', cs.length === 1 && cs[0].messages === undefined && cs[0].maxTokens < 150 && cs[0].maxTokens >= 16, JSON.stringify(cs[0] && cs[0].maxTokens));
  await ctx.close();
}

// 5. Measured G_n above the plan (token estimate too low): the next plan shrinks.
{
  const state = { picks: [M2], relay: [], relayMode: {}, blocked: [], pickCalls: 0 };
  const { ctx, page } = await boot(state, `'${PRICE_03}'`, 1.2);
  await trigger(page);
  const c = Number(await calib(page));
  ok('measured G_n 20% above plan raises the calibration (about 1.2)', c > 1.1 && c <= 1.25, String(c));
  await trigger(page);
  const cs = await calls(page);
  ok('the next session uses less input than the first', cs.length === 2 && charsOf(cs[1]) < charsOf(cs[0]), JSON.stringify(cs.map(charsOf)));
  await ctx.close();
}

// 6. A turn the SDK refuses for exceeding the escrow: the session fails, the calibration backs off.
{
  const state = { picks: [M2], relay: [], relayMode: {}, blocked: [], pickCalls: 0 };
  const { ctx, page } = await boot(state, `'${PRICE_03}'`);
  await page.evaluate(() => { window.__refuse = true; });
  const r = await trigger(page);
  ok('refused turn is reported as a failed session (nothing marked settled)', r.top && r.top.status !== 'Settled', JSON.stringify(r.top));
  ok('calibration backs off after a refusal (1.3)', await calib(page) === '1.3', String(await calib(page)));
  await page.evaluate(() => { window.__refuse = false; });
  await ctx.close();
}

// 7. The price pinned on chain (2e10 raw per G_n): the input is sized to about 13.8k G_n worst case,
//    under the 14,500 G_n hard ceiling, and far below the ~26.6k G_n PR #15 sent at this price.
{
  const state = { picks: [M2], relay: [], relayMode: {}, blocked: [], pickCalls: 0 };
  const { ctx, page } = await boot(state, `'20000000000'`);
  for (let i = 0; i < 4; i++) await trigger(page);
  const cs = await calls(page);
  ok('pinned price: sessions settle with padded messages and cap 150', cs.length === 4 && cs.every(c => Array.isArray(c.messages) && c.maxTokens === 150), String(cs.length));
  const gn = await page.evaluate((chars) => chars.map(n => String(window.FruitFlopSpend.gnFor(window.FruitFlopSpend.estimateTokens(n) + window.FruitFlopSpend.TEMPLATE_OVERHEAD_TOKENS, 150))), cs.map(charsOf));
  ok('pinned price: worst-case G_n is about 13k-15k (13.8k per 3.5 FLOP, scaled to the 3.7 FLOP escrow)', gn.every(g => Number(g) >= 13000 && Number(g) <= 15000), JSON.stringify(gn));
  ok('pinned price: worst-case G_n is under the scaled ceiling (14,500 per 3.5 FLOP, so about 15,328 at 3.7)', gn.every(g => Number(g) <= 15328), JSON.stringify(gn));
  await ctx.close();
}

// 8. Watchdog: a session that never returns does not sit silently on SESSION RUNNING.
{
  const state = { picks: [M2], relay: [], relayMode: {}, blocked: [], pickCalls: 0 };
  const { ctx, page } = await boot(state, `'20000000000'`);
  await page.evaluate(() => __ff.run(`
    window.__release = null;
    loadFlopLibs = async () => ({ runDirectSession: async (o) => {
      await o.onPrepared({ channelId: '0x' + '34'.repeat(32), miner: o.miner, escrow: String(o.maxFlop) });
      await new Promise(r => { window.__release = r; });
      throw new Error('turn timed out (test)');
    } });
    S.mode = 'farm'; if (S.farmSlices < 100) S.farmSlices = 120;
    tryTriggerFarmSession();
  `));
  for (let i = 0; i < 100 && !(await page.evaluate(() => __ff.run('!!farmWatch'))); i++) await page.waitForTimeout(50);
  ok('watchdog starts once the channel is prepared', await page.evaluate(() => __ff.run('!!farmWatch')));
  const early = await page.evaluate(() => __ff.run(`farmWatchTick(); els.msg.innerText`));
  ok('before 3 minutes the status is unchanged (no warning)', !/No verified turn yet/.test(early), early.slice(0, 160));
  const at4 = await page.evaluate(() => __ff.run(`farmWatch.startedAt = Date.now() - 4 * 60000; farmWatchTick(); els.msg.innerText`));
  ok('after about 3 minutes: "No verified turn yet ... Refundable at <local time>"', /No verified turn yet/.test(at4) && /Refundable at \d{1,2}[:.]\d{2}/.test(at4), at4.slice(0, 220));
  ok('warning is shown while the session is still running', await page.evaluate(() => __ff.run('farmRunning === true')));
  // something else rewrote the status: the next tick puts the warning back
  const back = await page.evaluate(() => __ff.run(`farmStatus('<b>SESSION RUNNING</b>'); farmWatchTick(); els.msg.innerText`));
  ok('the warning comes back if the status was overwritten', /No verified turn yet/.test(back), back.slice(0, 120));
  const late = await page.evaluate(() => __ff.run(`farmWatch.startedAt = Date.now() - 45 * 60000; farmWatchTick(); els.msg.innerText`));
  ok('after the deadline it points to the Reclaim escrow button', /No verified turn yet/.test(late) && /Reclaim escrow/.test(late), late.slice(0, 220));
  await page.evaluate(() => __ff.run(`window.__release(); `));
  for (let i = 0; i < 200 && (await page.evaluate(() => __ff.run('farmRunning'))); i++) await page.waitForTimeout(50);
  const end = await page.evaluate(() => __ff.run(`({ watch: !!farmWatch, msg: els.msg.innerText })`));
  ok('watchdog stops when the session ends', end.watch === false);
  ok('the end status is a clear failure, not SESSION RUNNING', !/SESSION RUNNING/.test(end.msg) && /FAILED|NOT STARTED|PENDING|ESCROW|BATCH/i.test(end.msg), end.msg.slice(0, 200));
  await ctx.close();
}

await browser.close(); server.close();
for (const r of results) console.log(r.join(' | '));
const allPass = results.every(r => r[0] === 'PASS');
console.log(allPass ? 'ALL PASS' : 'SOME FAILED');
process.exit(allPass ? 0 : 1);
