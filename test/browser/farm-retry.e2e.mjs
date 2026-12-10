// Mocked browser test: farm session failing BEFORE escrow keeps the batch,
// retries cleanly, and saves the failure reason on History (390px phone).
// No wallet, keys or FLOP: every external request (pick, relay, CDN, RPC)
// is mocked or blocked. Needs Chrome and playwright-core:
//   npm i --no-save playwright-core && CHROME=/usr/bin/google-chrome node test/browser/farm-retry.e2e.mjs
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
  await ctx.addInitScript(h => { if (!localStorage.getItem('__seeded')) { localStorage.setItem('fruitflop.sessionHistory.v1', JSON.stringify(h)); localStorage.setItem('__seeded', '1'); } }, OLD_HISTORY);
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
  await page.waitForTimeout(800);
  // Fake connected wallet (public-looking test address, no key) + stub chain reads.
  await page.evaluate(() => __ff.run(`
    wallet.connected = true; wallet.address = '5TestOnlyNotARealAddressxxxxxxxxxxxxxxxxxxxxxx'; wallet.free = 10349400000000000000n; wallet.vouchers = 25.35;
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

// S1: old saved history still loads
{
  const state = { picks: [M2], relay: [], relayMode: {}, blocked: [], pickCalls: 0 };
  const { ctx, page } = await newPage(state);
  await page.goto(BASE + '#/history'); await page.waitForTimeout(600);
  const n = await page.locator('#history-list .history-entry').count();
  const reasons = await page.locator('#history-list .history-reason').count();
  ok('S1 old v1 history loads (3 valid entries, junk dropped)', n === 3, 'cards=' + n);
  ok('S1 old entries show no REASON row', reasons === 0);
  if (SHOTS) await page.screenshot({ path: SHOTS + '/s1-history-old.png' });
  await ctx.close();
}
// S2: picked miner's relay check answers 502 (like an offline worker) -> not started, batch kept, reason saved
let s2page;
{
  const state = { picks: [M2], relay: [], relayMode: { [M2]: '502' }, blocked: [], pickCalls: 0 };
  const { ctx, page } = await newPage(state);
  const r = await trigger(page);
  ok('S2 relay probe retried before giving up', state.relay.filter(m => m === M2).length >= 2, 'relay calls=' + state.relay.length);
  ok('S2 status says SESSION NOT STARTED, not BATCH COMPLETE', /SESSION NOT STARTED/.test(r.msg) && !/BATCH COMPLETE/.test(r.msg), r.msg.slice(0, 200));
  ok('S2 batch kept (slices not reset)', r.farmSlices === 120 && !r.pending, 'slices=' + r.farmSlices);
  ok('S2 History Failed entry has reason', r.top.status === 'Failed' && r.top.escrow === '0' && /Miner check: .*HTTP 502/.test(r.top.reason || ''), JSON.stringify(r.top));
  ok('S2 reason contains no address/hex', !/5GdiJA|0x[0-9a-f]{16}/i.test(r.top.reason || ''));
  // Retry right away: miner back up, SDK stubbed to reach onPrepared (escrow point) and settle.
  state.relayMode[M2] = 'ok';
  await page.evaluate(() => __ff.run(`
    loadFlopLibs = async () => ({ runDirectSession: async (o) => {
      await o.onPrepared({ channelId: '0x' + '12'.repeat(32), miner: o.miner, escrow: String(o.maxFlop) });
      window.__reachedEscrow = true;
      return { settlement: { cooperative: true }, receipts: [1], reply: 'ok', channelId: '0x' + '12'.repeat(32) };
    } });
    makePair = async () => ({}); sessionApi = async () => ({});
  `));
  const r2 = await trigger(page);
  const reached = await page.evaluate(() => !!window.__reachedEscrow);
  ok('S2 normal retry from the same batch starts and reaches escrow', r2.triggered && reached, 'triggered=' + r2.triggered);
  ok('S2 settled retry resets counter to 0 and records Settled without reason', r2.farmSlices === 0 && r2.top.status === 'Settled' && !r2.top.reason, JSON.stringify(r2.top));
  await ctx.close();
}
// S3: first miner 502, re-pick gives another miner which passes the check; SDK CDN fails -> stage SDK
{
  const state = { picks: [M2, M2, M17], relay: [], relayMode: { [M2]: '502' }, blocked: [], pickCalls: 0 };
  const { ctx, page } = await newPage(state);
  const r = await trigger(page);
  ok('S3 re-picked a different miner after failed check', state.relay.includes(M17), 'relay=' + state.relay.map(m => m && m.slice(0, 6)).join(','));
  ok('S3 SDK failure before escrow is NOT STARTED (was SESSION FAILED before)', /SESSION NOT STARTED/.test(r.msg) && r.farmSlices === 120, r.msg.slice(0, 160));
  ok('S3 reason names the stage', /^SDK load: /.test(r.top.reason || '') && r.top.miner === M17, JSON.stringify(r.top));
  await ctx.close();
}
// S4: relay refuses the endpoint
{
  const state = { picks: [M2], relay: [], relayMode: { [M2]: 'refused' }, blocked: [], pickCalls: 0 };
  const { ctx, page } = await newPage(state);
  const r = await trigger(page);
  ok('S4 relay refusal is named in reason', /refused this miner endpoint/.test(r.top.reason || ''), r.top.reason);
  // Phone-width History check with a reason card
  await page.goto(BASE + '#/history'); await page.waitForTimeout(600);
  const m = await page.evaluate(() => {
    const tab = document.querySelector('.tabbar').getBoundingClientRect();
    const reason = document.querySelector('.history-reason');
    const rr = reason && reason.getBoundingClientRect();
    return { sw: document.documentElement.scrollWidth, vw: innerWidth, tabBottom: Math.round(tab.bottom), tabH: Math.round(tab.height), vh: innerHeight,
      tabs: [...document.querySelectorAll('.tabbar a')].map(a => a.textContent.trim()),
      reasonRight: rr ? Math.round(rr.right) : null, reasonText: reason ? reason.innerText : '' };
  });
  ok('Phone 390px: no horizontal overflow', m.sw <= 390, JSON.stringify(m));
  ok('Phone 390px: bottom tabs Home/Play/History visible at bottom', m.tabs.join() === 'HOME,PLAY,HISTORY' && m.tabBottom <= m.vh && m.tabBottom >= m.vh - 2);
  ok('Phone 390px: REASON row inside the card width', m.reasonRight !== null && m.reasonRight <= 390 && /REASON/.test(m.reasonText));
  if (SHOTS) await page.screenshot({ path: SHOTS + '/history-reason-390.png' });
  await page.goto(BASE + '#/play/farm'); await page.waitForTimeout(400);
  await page.evaluate(() => __ff.run(`S.mode='farm'; S.farmSlices = 120; renderSliceProgress();`));
  if (SHOTS) await page.screenshot({ path: SHOTS + '/play-390.png' });
  await ctx.close();
}
await browser.close(); server.close();
for (const r of results) console.log(r.join(' | '));
const allPass = results.every(r => r[0] === 'PASS');
console.log(allPass ? 'ALL PASS' : 'SOME FAILED');
process.exit(allPass ? 0 : 1);
