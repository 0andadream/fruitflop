// Mocked browser test: farm sessions send a short random prompt, none repeated until the
// pool is used (kept across reloads), with the short maxTokens cap (150). SDK is stubbed: no wallet, keys,
// FLOP, faucet or testnet transaction. Needs Chrome and playwright-core:
//   npm i --no-save playwright-core && CHROME=/usr/bin/google-chrome node test/browser/farm-prompts.e2e.mjs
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

const STUB = `
  loadFlopLibs = async () => ({ runDirectSession: async (o) => {
    (window.__calls = window.__calls || []).push({ prompt: o.prompt, maxTokens: o.maxTokens, messages: o.messages, maxFlop: String(o.maxFlop) });
    await o.onPrepared({ channelId: '0x' + '12'.repeat(32), miner: o.miner, escrow: String(o.maxFlop) });
    return { settlement: { cooperative: true }, receipts: [1], reply: 'x'.repeat(500), channelId: '0x' + '12'.repeat(32) };
  } });
  makePair = async () => ({}); sessionApi = async () => ({});
`;
{
  const state = { picks: [M2], relay: [], relayMode: {}, blocked: [], pickCalls: 0 };
  const { ctx, page: p0 } = await newPage(state);
  let page = p0;
  await page.evaluate(c => __ff.run(c), STUB);
  const prompts = [];
  const lib = await page.evaluate(() => ({ main: window.FruitFlopPrompts.MAIN_PROMPTS, cap: window.FruitFlopPrompts.FARM_MAX_TOKENS }));
  const N = lib.main.length;
  const runs = N + 2;
  for (let i = 0; i < runs; i++) {
    if (i === 5) { // reload mid-round: used set must survive
      await page.reload(); await page.waitForTimeout(800);
      await page.evaluate(() => __ff.run(`
        wallet.connected = true; wallet.address = '5TestOnlyNotARealAddressxxxxxxxxxxxxxxxxxxxxxx'; wallet.free = (window.__FREE || 3750000000000000000n); wallet.vouchers = 25.35;
        refreshBalance = async () => {}; refreshVouchers = async () => {};
        checkPendingChannels = async () => {}; checkSavedFarm = async () => {};
        reconcileHistory = () => Promise.resolve(); pendingChannelsFor = () => [];
        sleep = ms => new Promise(r => setTimeout(r, Math.min(ms, 50)));`));
      await page.evaluate(c => __ff.run(c), STUB);
    }
    const r = await trigger(page);

    const calls = await page.evaluate(() => window.__calls || []);
    prompts.push(calls[calls.length - 1]);
    ok(`run ${i + 1} settled`, r.top && r.top.status === 'Settled', JSON.stringify(r.top));
  }
  const first = prompts.slice(0, N).map(c => c.prompt);
  ok('first round: every pool prompt used exactly once (13/13, none repeated, across a reload)', new Set(first).size === N && first.every(p => lib.main.includes(p)), new Set(first).size + '/' + N);
  ok('after the pool is used, the next prompt is from the pool and not the one just used', lib.main.includes(prompts[N].prompt) && prompts[N].prompt !== prompts[N - 1].prompt);
  ok('maxTokens is the short cap (150)', prompts.every(c => c.maxTokens === lib.cap && c.maxTokens === 150), String(lib.cap));
  const stored = await page.evaluate(() => ({ v2: localStorage.getItem('fruitflop.farmPrompts.v2'), v1: localStorage.getItem('fruitflop.farmPrompts.v1') }));
  ok('used set persisted under fruitflop.farmPrompts.v2 with n = pool size', stored.v2 && JSON.parse(stored.v2).n === N, JSON.stringify(stored));
  ok('one-turn prompt string, no fake message history', prompts.every(c => typeof c.prompt === 'string' && c.messages === undefined));
  ok('escrow is the free balance minus the buffer (3.7 FLOP)', prompts.every(c => c.maxFlop === '3700000000000000000'), prompts[0].maxFlop);
  ok('pool includes the 550 / 2 prompt', lib.main.includes("Is it not weird that if you divide 550 by 2 it doesn't give 225?"));
  ok('long reply is not dumped into the page', !(await page.evaluate(() => /x{100}/.test(document.body.innerText))));
  await ctx.close();
}
await browser.close(); server.close();
for (const r of results) console.log(r.join(' | '));
const allPass = results.every(r => r[0] === 'PASS');
console.log(allPass ? 'ALL PASS' : 'SOME FAILED');
process.exit(allPass ? 0 : 1);
