// Mocked browser test: Reclaim sends the refund the way the CLI does, over
// the same websocket RPC path Farm uses (never the official HTTPS RPC,
// which browsers cannot reach: no CORS headers), and a failed refund shows
// the real reason. No wallet, keys or FLOP: the chain API is a mock, every
// external request is blocked, and nothing is signed or submitted.
//   npm i --no-save playwright-core && CHROME=/usr/bin/google-chrome node test/browser/reclaim-submit.e2e.mjs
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

// In-page mock of the polkadot ApiPromise surface reclaim uses.
const MOCK = `
window.__mk = function (o) {
  const calls = { sign: [], quoted: [] };
  let closed = false;
  const big = v => ({ toString: () => String(v) });
  const api = {
    isConnected: true, hasSubscriptions: true, __fruitflopHttp: false,
    consts: { computeChannel: { ackWindow: big(600) }, babe: { expectedBlockTime: big(1000) } },
    registry: { findMetaError: () => ({ section: 'computeChannel', name: 'BadState', docs: ['Channel is not in the expected state.'] }) },
    rpc: { chain: { getFinalizedHead: async () => '0xhead', getHeader: async () => ({ number: big(o.block) }) } },
    query: {
      computeChannel: { channels: async () => closed ? { isSome: false } : { isSome: true, unwrap: () => ({
        agent: big(o.agent), openedAt: big(o.openedAt), sla: { maxDuration: big(1200) },
        state: { type: o.state, isPendingAck: o.state === 'PendingAck', asPendingAck: { ackDeadline: null }, isSettling: false } }) } },
      system: { account: async () => ({ nonce: big(o.nonce), data: { free: big(o.free) } }) }
    },
    tx: { computeChannel: {} },
    disconnect: async () => {}
  };
  for (const m of ['timeout', 'expireForceOpen', 'finalize']) api.tx.computeChannel[m] = id => ({
    paymentInfo: async () => { calls.quoted.push(m); return { partialFee: big(o.fee) }; },
    signAndSend: (pair, opts, cb) => {
      if (typeof opts === 'function') { cb = opts; opts = undefined; }
      calls.sign.push({ method: m, nonce: opts && opts.nonce, cb: typeof cb });
      if (o.dropAfterSend && calls.sign.length === 1) { closed = true; return Promise.reject(new Error('disconnected from wss://mock: 1006:: Abnormal Closure')); }
      setTimeout(() => {
        if (o.dispatch) cb({ status: { isInBlock: true, type: 'InBlock' }, dispatchError: { isModule: true, asModule: {}, toString: () => 'Module' } });
        else { closed = true; cb({ status: { isInBlock: true, type: 'InBlock' } }); cb({ status: { isFinalized: true, type: 'Finalized' } }); }
      }, 5);
      return Promise.resolve(() => {});
    }
  });
  return { api, calls };
};`;

const ADDR = '5TestOnlyNotARealAddressxxxxxxxxxxxxxxxxxxxxxx';
const OTHER = '5AnotherTestOnlyAddressyyyyyyyyyyyyyyyyyyyyyy';
const CH = '0x' + '12'.repeat(32);
async function newPage(net) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  page.on('pageerror', e => results.push(['FAIL', 'pageerror', e.message]));
  await ctx.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') return route.continue();
    net.push(url.href); return route.abort('failed');
  });
  await page.goto(BASE + '#/play/farm');
  await page.waitForTimeout(600);
  await page.evaluate(([mock, addr]) => __ff.run(mock + `
    wallet.connected = true; wallet.address = '${addr}';
    refreshBalance = async () => {}; refreshVouchers = async () => {};
    checkSavedFarm = async () => {}; reconcileHistory = () => Promise.resolve();
    loadFlopLibs = async () => ({}); makePair = async () => ({ address: wallet.address });
    REFUND_LAND_WAIT_MS = 200; flopApi = null;
    window.__connects = [];
  `), [MOCK, ADDR]);
  return { ctx, page };
}
// Run submitRelayRefunds with a mocked chain behind the real sessionApi()
// (Farm's path): only connectApi, the lowest RPC layer, is mocked.
async function runRefund(page, o) {
  return page.evaluate(([o, ch]) => __ff.run(`(async () => {
    const m = __mk(${JSON.stringify(o)});
    connectApi = async (ep, opts) => { window.__connects.push(ep);
      // A browser cannot reach the official HTTPS RPC (no CORS headers): live check gives "Failed to fetch".
      if (/^https:/.test(ep) || ${!!o.connectFails}) throw new TypeError('Failed to fetch');
      return m.api; };
    const out = await submitRelayRefunds(wallet.address, [{ channelId: '${ch}', miner: 'mock-miner', escrow: '3500000000000000000' }]);
    return { refunded: out.refunded, closed: out.closed, locked: out.locked,
      failed: out.failed.map(f => f.error && f.error.message), sign: m.calls.sign.map(s => ({ method: s.method, nonce: s.nonce, cb: s.cb })),
      quoted: m.calls.quoted, connects: window.__connects.slice(), flopApiKept: flopApi === m.api };
  })()`), [o, CH]);
}
const base = { state: 'Open', agent: ADDR, openedAt: 1000, block: 1000 + 1629, fee: '14000000000000000', free: '3330000000000000000', nonce: 110 };

// R1: stuck Open channel past maxDuration -> timeout, via Farm's websocket path
{
  const net = []; const { ctx, page } = await newPage(net);
  const r = await runRefund(page, base);
  ok('R1 Open past 1200 blocks is refunded', r.refunded === 1 && !r.failed.length, JSON.stringify(r));
  ok('R1 uses computeChannel.timeout, never finalize', r.sign.length === 1 && r.sign[0].method === 'timeout' && !r.quoted.includes('finalize'), JSON.stringify(r.sign));
  ok('R1 fee quoted before signing', r.quoted[0] === 'timeout');
  ok('R1 signed with on-chain nonce and a status callback (websocket submit)', r.sign[0].nonce === 110 && r.sign[0].cb === 'function');
  ok('R1 connection is Farm\'s path (community websocket RPC first)', r.connects.length === 1 && /^wss:\/\//.test(r.connects[0]), JSON.stringify(r.connects));
  ok('R1 never touches the HTTPS RPC', !r.connects.some(e => /^https:/.test(e)) && !net.some(u => /^https:\/\/testnet\.flop\.network/.test(u)), JSON.stringify(net));
  ok('R1 Farm connection kept open for the next farm', r.flopApiKept);
  const hist = await page.evaluate(() => JSON.parse(localStorage.getItem('fruitflop.sessionHistory.v1') || '[]')[0]);
  ok('R1 History records Refunded', hist && hist.status === 'Refunded', JSON.stringify(hist));
  await ctx.close();
}
// R2: PendingAck past the ack window -> expireForceOpen
{
  const net = []; const { ctx, page } = await newPage(net);
  const r = await runRefund(page, { ...base, state: 'PendingAck', block: 1000 + 601 });
  ok('R2 PendingAck past ack window uses expireForceOpen', r.refunded === 1 && r.sign.length === 1 && r.sign[0].method === 'expireForceOpen', JSON.stringify(r));
  await ctx.close();
}
// R3: fee above free balance -> nothing signed, real reason kept
{
  const net = []; const { ctx, page } = await newPage(net);
  const r = await runRefund(page, { ...base, free: '10000000000000000' });
  ok('R3 fee above free balance is not submitted', r.sign.length === 0 && r.failed.length === 1 && /higher than the free balance/.test(r.failed[0]), JSON.stringify(r));
  await ctx.close();
}
// R4: channel owned by another wallet -> nothing signed
{
  const net = []; const { ctx, page } = await newPage(net);
  const r = await runRefund(page, { ...base, agent: OTHER });
  ok('R4 another wallet\'s channel is never refunded from this one', r.sign.length === 0 && r.refunded === 0, JSON.stringify(r));
  await ctx.close();
}
// R5: not yet past the deadline -> nothing signed, stays locked
{
  const net = []; const { ctx, page } = await newPage(net);
  const r = await runRefund(page, { ...base, block: 1000 + 1100 });
  ok('R5 before the deadline nothing is signed', r.sign.length === 0 && r.locked === 1, JSON.stringify(r));
  await ctx.close();
}
// R6: socket drops right after the send, refund lands -> counted once, not re-sent
{
  const net = []; const { ctx, page } = await newPage(net);
  const r = await runRefund(page, { ...base, dropAfterSend: true });
  ok('R6 dropped connection after send: refund counted, no second timeout', r.refunded === 1 && r.sign.length === 1 && r.connects.length === 2, JSON.stringify(r));
  await ctx.close();
}
// R7: chain rejects the extrinsic -> decoded module error reaches the status line
{
  const net = []; const { ctx, page } = await newPage(net);
  const r = await runRefund(page, { ...base, dispatch: true });
  ok('R7 dispatch error decoded', r.failed.length === 1 && /computeChannel\.BadState/.test(r.failed[0]) && /^timeout refund failed/.test(r.failed[0]), JSON.stringify(r.failed));
  const s = await page.evaluate(([o, ch]) => __ff.run(`(async () => {
    const m = __mk(${JSON.stringify(o)});
    flopApi = null; connectApi = async () => m.api;
    await applyReclaimScan(wallet.address, true, { currentBlock: 2629, blockMs: 1000, checked: {},
      channels: [{ channelId: '${ch}', miner: 'mock-miner', escrow: '3500000000000000000', state: 'Open', eligible: true, deadlineBlock: 2200, action: 'timeout' }] });
    return { reclaim: document.getElementById('wallet-reclaim-status').textContent, msg: els.msg.innerText };
  })()`), [{ ...base, dispatch: true }, CH]);
  ok('R7 reclaim status line shows the real reason, not only "could not be submitted"', /could not be submitted from this phone \(timeout refund failed: computeChannel\.BadState/.test(s.reclaim), s.reclaim);
  await ctx.close();
}
// R8: no RPC reachable -> the connection error is shown
{
  const net = []; const { ctx, page } = await newPage(net);
  const r = await runRefund(page, { ...base, connectFails: true });
  ok('R8 unreachable RPC: nothing signed, reason names the refund RPC', r.sign.length === 0 && r.failed.length === 1 && /Could not reach Flop testnet RPC to send the refund \(Failed to fetch\)/.test(r.failed[0]), JSON.stringify(r.failed));
  ok('R8 only websocket endpoints tried', r.connects.length >= 2 && r.connects.every(e => /^wss:/.test(e)), JSON.stringify(r.connects));
  await ctx.close();
}
// R9: phone layout unchanged
{
  const net = []; const { ctx, page } = await newPage(net);
  const m = await page.evaluate(() => {
    const tab = document.querySelector('.tabbar').getBoundingClientRect();
    return { sw: document.documentElement.scrollWidth, vh: innerHeight, tabBottom: Math.round(tab.bottom),
      tabs: [...document.querySelectorAll('.tabbar a')].map(a => a.textContent.trim()) };
  });
  ok('R9 Phone 390px: no horizontal overflow, Home/Play/History tabs at bottom', m.sw <= 390 && m.tabs.join() === 'HOME,PLAY,HISTORY' && m.tabBottom <= m.vh && m.tabBottom >= m.vh - 2, JSON.stringify(m));
  if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '/reclaim-390.png' });
  await ctx.close();
}
await browser.close(); server.close();
for (const r of results) console.log(r.join(' | '));
const allPass = results.every(r => r[0] === 'PASS');
console.log(allPass ? 'ALL PASS' : 'SOME FAILED');
process.exit(allPass ? 0 : 1);
