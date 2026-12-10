// Mocked browser test: a saved CLAIM PENDING banner does not stay stuck.
// A saved claim the faucet never confirmed as queued (no receipt) is checked
// against the balance once and then cleared; a claim with a real faucet
// receipt stays pending until its outcome is known. No wallet, keys or FLOP:
// every external request is blocked or mocked, nothing is signed or sent.
//   npm i --no-save playwright-core && CHROME=/usr/bin/google-chrome node test/browser/claim-pending.e2e.mjs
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
const results = []; const ok = (name, cond, extra = '') => { results.push([cond ? 'PASS' : 'FAIL', name, extra]); };
const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox'] });

const ADDR = '5TestOnlyNotARealAddressxxxxxxxxxxxxxxxxxxxxxx';
const RECEIPT = 'test-receipt-0123456789';
const KEY = 'fruitflop.claimTracker.v1';
const HOURS = 3600 * 1000;
// The saved record from the report: submitted, outcome unknown, no receipt.
const stuck = () => ({ address: ADDR, nonce: '1796889535879', status: 'pending', phase: 'unknown', receipt: null,
  baselineFree: '3308458000000000000', startedAt: Date.now() - 3 * HOURS, updatedAt: Date.now() - 3 * HOURS });

// answer = what the mocked /api/claim-status returns; calls collects each request.
async function newPage(net, answer, calls, width = 390) {
  const ctx = await browser.newContext({ viewport: { width, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  page.on('pageerror', e => results.push(['FAIL', 'pageerror', e.message]));
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS' };
  await ctx.route('**/*', async route => {
    const req = route.request(); const url = new URL(req.url());
    if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') return route.continue();
    if (url.pathname === '/api/claim-status') {
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
      const body = JSON.parse(req.postData() || '{}');
      calls.push({ auth: req.headers()['authorization'] || null, nonce: body.nonce, baselineFree: body.baselineFree });
      const a = answer(body);
      return route.fulfill({ status: 200, headers: { ...cors, 'content-type': 'application/json' },
        body: JSON.stringify({ relay: true, ok: true, address: body.address, nonce: body.nonce, ...a }) });
    }
    net.push(req.method() + ' ' + url.href); return route.abort('failed');
  });
  return { ctx, page };
}
async function seedAndLoad(page, rec) {
  await page.goto(BASE + '#/');
  await page.evaluate(([k, r]) => { localStorage.clear(); if (r) localStorage.setItem(k, JSON.stringify(r)); }, [KEY, rec]);
  await page.reload();
}
const banner = page => page.evaluate(() => { const b = document.getElementById('saved-claim-banner'); return { hidden: b.hidden, text: b.textContent }; });
const saved = page => page.evaluate(k => JSON.parse(localStorage.getItem(k) || 'null'), KEY);
const settle = ms => new Promise(r => setTimeout(r, ms));
const pendingBalance = () => ({ status: 'pending', reason: 'balance_check', balanceFreeRaw: '3308458000000000000', balanceReservedRaw: '0' });

// C1: the reported record (pending, unknown, no receipt, hours old) is hidden at once and cleared
{
  const net = [], calls = []; const { ctx, page } = await newPage(net, pendingBalance, calls);
  await seedAndLoad(page, stuck());
  await settle(60);
  const early = await banner(page);
  ok('C1 stale unconfirmed claim is not drawn while the check runs', early.hidden && !/PENDING/.test(early.text), JSON.stringify(early));
  await settle(1200);
  const b = await banner(page); const t = await saved(page);
  ok('C1 banner gone after the balance check shows no grant', b.hidden && b.text === '', JSON.stringify(b));
  ok('C1 record cleared as not confirmed (not pending)', t && t.status === 'failed' && t.reason === 'not_confirmed' && !t.receipt, JSON.stringify(t));
  ok('C1 the check ran once with no receipt', calls.length === 1 && calls[0].auth === null && calls[0].nonce === '1796889535879', JSON.stringify(calls));
  const live = await page.evaluate(() => { const l = document.querySelector('.claim-live'); return l ? l.hidden : 'none'; });
  ok('C1 live claim panel is not left showing', live === true || live === 'none', String(live));
  await page.reload(); await settle(1000);
  const b2 = await banner(page);
  ok('C1 stays gone on the next visit', b2.hidden, JSON.stringify(b2));
  ok('C1 no new wallet/tx/channel details on screen', !/0x[0-9a-f]{8}|5Test|tx /.test(b2.text));
  ok('C1 nothing went to the faucet', !net.some(u => /faucet\.flop\.network/.test(u)) , JSON.stringify(net));
  await ctx.close();
}
// C2: no receipt but the balance did rise: reported as landed once, then gone
{
  const net = [], calls = []; const { ctx, page } = await newPage(net, () => ({ status: 'landed', reason: '', balanceFreeRaw: '4308458000000000000', balanceReservedRaw: '0' }), calls);
  await seedAndLoad(page, stuck());
  await settle(1200);
  const b = await banner(page); const t = await saved(page);
  ok('C2 a grant that did land is shown as landed', !b.hidden && /CLAIM LANDED/.test(b.text) && t.status === 'landed', JSON.stringify(b));
  await settle(8800);
  const b2 = await banner(page);
  ok('C2 landed result goes away after a few seconds, as before', b2.hidden, JSON.stringify(b2));
  await page.reload(); await settle(800);
  ok('C2 landed is not shown again on a later visit', (await banner(page)).hidden);
  await ctx.close();
}
// C3: a genuinely queued claim (faucet receipt) stays pending across visits
{
  const net = [], calls = []; const { ctx, page } = await newPage(net, () => ({ status: 'pending', reason: '', retryAfterSeconds: 15, balanceFreeRaw: '3308458000000000000', balanceReservedRaw: '0' }), calls);
  const rec = { ...stuck(), phase: 'queued', receipt: RECEIPT };
  await seedAndLoad(page, rec); await settle(1200);
  let b = await banner(page); let t = await saved(page);
  ok('C3 queued claim with a receipt stays CLAIM PENDING', !b.hidden && /CLAIM PENDING/.test(b.text) && t.status === 'pending' && t.receipt === RECEIPT, JSON.stringify(b));
  ok('C3 receipt sent only in the Authorization header', calls.length >= 1 && calls[0].auth === 'Bearer ' + RECEIPT, JSON.stringify(calls));
  await page.reload(); await settle(1200);
  b = await banner(page);
  ok('C3 still pending on the next visit', !b.hidden && /CLAIM PENDING/.test(b.text));
  ok('C3 pending banner does not print the receipt', !b.text.includes(RECEIPT));
  await ctx.close();
}
// C4: receipt saved but the status check cannot answer (faucet unreachable): do not hide a real claim
{
  const net = [], calls = []; const { ctx, page } = await newPage(net, () => ({ status: 'unknown', reason: 'status_unavailable', balanceFreeRaw: '3308458000000000000', balanceReservedRaw: '0' }), calls);
  await seedAndLoad(page, { ...stuck(), phase: 'queued', receipt: RECEIPT }); await settle(1200);
  const b = await banner(page); const t = await saved(page);
  ok('C4 receipt + status unavailable stays pending', !b.hidden && /CLAIM PENDING/.test(b.text) && t.status === 'pending' && t.receipt === RECEIPT, JSON.stringify(t));
  await ctx.close();
}
// C5: the faucet no longer recognises the receipt: not queued, cleared
{
  const net = [], calls = []; const { ctx, page } = await newPage(net, () => ({ status: 'unknown', reason: 'receipt_rejected', balanceFreeRaw: '3308458000000000000', balanceReservedRaw: '0' }), calls);
  await seedAndLoad(page, { ...stuck(), phase: 'queued', receipt: RECEIPT }); await settle(1200);
  const b = await banner(page); const t = await saved(page);
  ok('C5 rejected receipt is cleared', b.hidden && t.status === 'failed' && t.reason === 'not_confirmed' && !t.receipt, JSON.stringify(t));
  await ctx.close();
}
// C6: a just-saved unconfirmed claim (maybe still in flight) gets a short grace, then clears
{
  const net = [], calls = []; const { ctx, page } = await newPage(net, pendingBalance, calls);
  await seedAndLoad(page, { ...stuck(), updatedAt: Date.now() - 5000 }); await settle(800);
  let b = await banner(page);
  ok('C6 fresh unconfirmed claim still shows during the grace', !b.hidden && /CLAIM PENDING/.test(b.text) && calls.length === 0, JSON.stringify(calls));
  await page.evaluate(() => __ff.run(`claimTracker.updatedAt=Date.now()-3*60*1000;checkSavedClaim('test');0`));
  await settle(1200);
  b = await banner(page); const t = await saved(page);
  ok('C6 after the grace it clears', b.hidden && t.status === 'failed' && t.reason === 'not_confirmed', JSON.stringify(t));
  await ctx.close();
}
// C6b: the grace timer clears it without another page load
{
  const net = [], calls = []; const { ctx, page } = await newPage(net, pendingBalance, calls);
  await seedAndLoad(page, { ...stuck(), updatedAt: Date.now() - 5000 }); await settle(500);
  await page.evaluate(() => __ff.run(`CLAIM_UNCONFIRMED_GRACE_MS=2000;claimTracker.updatedAt=Date.now();checkSavedClaim('test');0`));
  await settle(300);
  ok('C6b still pending inside the grace', !(await banner(page)).hidden);
  await settle(3000);
  const t = await saved(page);
  ok('C6b the timer clears it by itself', (await banner(page)).hidden && t.status === 'failed' && t.reason === 'not_confirmed', JSON.stringify(t));
  await ctx.close();
}
// C7: already-finished records keep their old behaviour (never drawn on load; cooldown kept to block a repeat)
{
  const net = [], calls = []; const { ctx, page } = await newPage(net, pendingBalance, calls);
  const cool = { ...stuck(), status: 'cooldown', phase: 'cooldown', nextEligibleAt: new Date(Date.now() + 5 * HOURS).toISOString() };
  await seedAndLoad(page, cool); await settle(800);
  const t = await saved(page);
  ok('C7 cooldown is not drawn on load but stays saved', (await banner(page)).hidden && t && t.status === 'cooldown' && calls.length === 0, JSON.stringify(t));
  await ctx.close();
}
// C8: STOP CLAIMING while the faucet never answers clears the pending state
{
  const net = [], calls = []; const { ctx, page } = await newPage(net, pendingBalance, calls);
  await page.goto(BASE + '#/play/farm'); await settle(500);
  await page.evaluate(([a, KEY]) => __ff.run(`
    localStorage.removeItem('${KEY}'); claimTracker=null;
    wallet.connected=true; wallet.address='${a}'; wallet.free=3308458000000000000n;
    refreshBalance=async()=>{}; refreshVouchers=async()=>{};
    loadFlopLibs=async()=>({}); faucetChain=async()=>{};
    makePair=async()=>({address:'${a}',sign:()=>new Uint8Array(64).fill(7)});
    sleep=function(ms){return new Promise(function(r){setTimeout(r,Math.min(ms,20));});};
    window.__claimDone=claimFaucet().then(function(){return 'done';});0;
  `), [ADDR, KEY]);
  await settle(1500);
  const mid = await saved(page);
  ok('C8 while retrying the claim is pending (live loop)', mid && mid.status === 'pending' && mid.phase === 'unknown', JSON.stringify(mid));
  await page.evaluate(() => __ff.run('claimStop=true'));
  await page.evaluate(() => window.__claimDone);
  await settle(300);
  const t = await saved(page); const b = await banner(page);
  ok('C8 stopped: nothing queued, so no pending record is left', t && t.status === 'failed' && t.reason === 'not_confirmed', JSON.stringify(t));
  await settle(8800);
  ok('C8 banner is gone after the result flashes once', (await banner(page)).hidden);
  ok('C8 the blocked request never reached the faucet', net.some(u => /^POST https:\/\/faucet\.flop\.network/.test(u)), JSON.stringify(net.slice(0, 2)));
  await ctx.close();
}
// C9: phone width: the queued-claim banner fits at 360px and 390px
for (const w of [360, 390]) {
  const net = [], calls = []; const { ctx, page } = await newPage(net, () => ({ status: 'pending', reason: '', balanceFreeRaw: '3308458000000000000', balanceReservedRaw: '0' }), calls, w);
  await page.goto(BASE + '#/');
  await page.evaluate(([k, r]) => { localStorage.setItem(k, JSON.stringify(r)); }, [KEY, { ...stuck(), phase: 'queued', receipt: RECEIPT }]);
  await page.reload(); await settle(1200);
  const m = await page.evaluate(() => { const b = document.getElementById('saved-claim-banner').getBoundingClientRect();
    return { sw: document.documentElement.scrollWidth, left: Math.round(b.left), right: Math.round(b.right), height: Math.round(b.height), hidden: document.getElementById('saved-claim-banner').hidden }; });
  ok(`C9 ${w}px: pending banner visible and inside the screen, no horizontal scroll`, !m.hidden && m.sw <= w && m.left >= 0 && m.right <= w && m.right - m.left > 200, JSON.stringify(m));
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/claim-pending-${w}.png` });
  await ctx.close();
}
await browser.close(); server.close();
for (const r of results) console.log(r.join(' | '));
const allPass = results.every(r => r[0] === 'PASS');
console.log(allPass ? 'ALL PASS' : 'SOME FAILED');
process.exit(allPass ? 0 : 1);
