// Mocked browser test: in-game music (lib/music.js). Checks the MUSIC toggle in the Play
// top bar, that it persists across reloads, that music starts only once a round is running
// after a user gesture, and that it stops on game end, when leaving Play, when the page is
// hidden, and when muted. Also checks the global "Sound: off" switch silences music, that
// sound effects still play while music is muted, and that stopped music leaves no live nodes.
// No wallet, keys, FLOP, faucet or testnet transaction. Needs Chrome and playwright-core:
//   npm i --no-save playwright-core && CHROME=/usr/bin/google-chrome node test/browser/music.e2e.mjs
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
const TYPES = { '.html': 'text/html', '.js': 'application/javascript', '.svg': 'image/svg+xml', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  if (p === '/' || p === '/index.html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(hooked); }
  const f = path.join(ROOT, p);
  if (f.startsWith(ROOT) && fs.existsSync(f) && fs.statSync(f).isFile()) { res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' }); return res.end(fs.readFileSync(f)); }
  res.writeHead(404); res.end();
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const BASE = `http://localhost:${server.address().port}/index.html`;
const SHOTS = process.env.SHOTS || '';
const results = []; const ok = (name, cond, extra = '') => { results.push([cond ? 'PASS' : 'FAIL', name, extra]); };

// Count AudioContexts and oscillators so sound effects can be observed.
const INSTRUMENT = () => {
  window.__osc = 0; window.__ctxCount = 0;
  const O = window.AudioContext;
  if (!O) return;
  function Wrapped(...a) { const c = new O(...a); window.__ctxCount++; return c; }
  Wrapped.prototype = O.prototype;
  window.AudioContext = Wrapped;
  const orig = O.prototype.createOscillator;
  O.prototype.createOscillator = function (...a) { window.__osc++; return orig.apply(this, a); };
};

const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox'] });

async function open(hash, width = 390) {
  const ctx = await browser.newContext({ viewport: { width, height: 844 }, deviceScaleFactor: 2, isMobile: width < 800, hasTouch: width < 800 });
  await ctx.addInitScript(INSTRUMENT);
  await ctx.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') return route.continue();
    return route.abort();
  });
  const page = await ctx.newPage();
  page.on('pageerror', e => results.push(['FAIL', 'pageerror', e.message]));
  await page.goto(BASE + hash);
  await page.waitForTimeout(700);
  return { ctx, page };
}
const state = page => page.evaluate(() => __ff.run(`JSON.stringify({ playing: S.playing, hidden: gameView.hidden, mode: S.mode,
  music: music ? music.state() : null, stored: (function(){ try { return localStorage.getItem('fruitflop.music.v1'); } catch (e) { return 'ERR'; } })(),
  btn: (function(){ var b = document.getElementById('btn-music'); if (!b) return null; var r = b.getBoundingClientRect();
    return { text: b.textContent.trim(), pressed: b.getAttribute('aria-pressed'), visible: r.width > 0 && r.height > 0 && getComputedStyle(b).display !== 'none', left: r.left, right: r.right }; })(),
  ctxCount: window.__ctxCount, osc: window.__osc, sw: document.documentElement.scrollWidth })`)).then(JSON.parse);
const settle = (page, ms = 400) => page.waitForTimeout(ms);
async function setHidden(page, hidden) {
  await page.evaluate(h => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
  await settle(page);
}

// 1. Default autoplay policy: practice auto-starts on load, but music waits for a gesture.
{
  const { ctx, page } = await open('#/play/practice');
  let s = await state(page);
  ok('MUSIC toggle exists and is visible in the Play top bar', s.btn && s.btn.visible, JSON.stringify(s.btn));
  ok('music default on: toggle reads MUSIC: ON, aria-pressed=true', s.btn && s.btn.text === 'MUSIC: ON' && s.btn.pressed === 'true', JSON.stringify(s.btn));
  ok('practice round auto-started on load', s.playing === true);
  ok('no gesture yet: music is not running (autoplay rules)', s.music && s.music.running === false && s.music.wantPlay === true, JSON.stringify(s.music));
  await page.mouse.click(195, 520); await settle(page, 700);
  s = await state(page);
  ok('after the first tap during the round, music runs', s.music && s.music.running === true, JSON.stringify(s.music));
  ok('music shares the sound effects AudioContext (one context)', s.ctxCount === 1, String(s.ctxCount));
  const before = s.music.scheduledSteps;
  await settle(page, 1200);
  s = await state(page);
  ok('scheduler keeps advancing steps', s.music.scheduledSteps > before, `${before} -> ${s.music.scheduledSteps}`);
  ok('live nodes stay bounded while playing', s.music.liveNodes <= 16, String(s.music.liveNodes));

  // game end
  await page.evaluate(() => __ff.run(`endGame('time')`)); await settle(page, 300);
  s = await state(page);
  ok('game end stops music', s.playing === false && s.music.running === false && s.music.wantPlay === false, JSON.stringify(s.music));
  await settle(page, 300);
  s = await state(page);
  ok('stopped music leaves no live nodes', s.music.liveNodes === 0, String(s.music.liveNodes));

  // play again via overlay/controls button
  await page.evaluate(() => __ff.run(`startGame('practice')`)); await settle(page, 500);
  s = await state(page);
  ok('starting a new round resumes music', s.playing === true && s.music.running === true, JSON.stringify(s.music));
  ok('new round starts the loop from the top', s.music.step < 40, String(s.music.step));

  // hidden
  await setHidden(page, true);
  s = await state(page);
  ok('page hidden pauses music', s.music.running === false && s.music.wantPlay === true, JSON.stringify(s.music));
  await setHidden(page, false);
  s = await state(page);
  ok('page visible again resumes music while the round is running', s.music.running === true, JSON.stringify(s.music));

  // toggle mute
  await page.click('#btn-music'); await settle(page, 300);
  s = await state(page);
  ok('tapping MUSIC mutes: toggle reads MUSIC: OFF, aria-pressed=false', s.btn.text === 'MUSIC: OFF' && s.btn.pressed === 'false', JSON.stringify(s.btn));
  ok('muted music stops', s.music.running === false && s.music.enabled === false, JSON.stringify(s.music));
  ok('mute persisted to localStorage fruitflop.music.v1 = off', s.stored === 'off', String(s.stored));

  // sound effects still play with music muted
  const oscBefore = s.osc;
  await page.evaluate(() => __ff.run(`beep(660,0.1,'square',0.05)`));
  s = await state(page);
  ok('sound effects still play while music is muted', s.osc > oscBefore, `${oscBefore} -> ${s.osc}`);

  // persists across reload
  await page.reload(); await settle(page, 700);
  s = await state(page);
  ok('after reload the mute persists (MUSIC: OFF)', s.btn.text === 'MUSIC: OFF' && s.music.enabled === false && s.stored === 'off', JSON.stringify({ btn: s.btn, stored: s.stored }));
  await page.mouse.click(195, 520); await settle(page, 600);
  s = await state(page);
  ok('muted music stays off after a tap during a round', s.playing === true && s.music.running === false, JSON.stringify(s.music));
  await page.click('#btn-music'); await settle(page, 400);
  s = await state(page);
  ok('unmuting during a running round starts music', s.btn.text === 'MUSIC: ON' && s.music.running === true && s.stored === 'on', JSON.stringify({ btn: s.btn, music: s.music, stored: s.stored }));
  await page.reload(); await settle(page, 700);
  s = await state(page);
  ok('after reload the unmute persists (MUSIC: ON)', s.btn.text === 'MUSIC: ON' && s.music.enabled === true, JSON.stringify(s.btn));

  // leave Play tab
  await page.mouse.click(195, 520); await settle(page, 600);
  await page.evaluate(() => { location.hash = '#/history'; }); await settle(page, 500);
  s = await state(page);
  ok('leaving the Play tab stops music', s.hidden === true && s.music.running === false && s.music.wantPlay === false, JSON.stringify(s.music));
  await page.evaluate(() => { location.hash = '#/'; }); await settle(page, 400);
  s = await state(page);
  ok('Home tab: music stays off', s.music.running === false, JSON.stringify(s.music));
  await ctx.close();
}

// 2. Farm mode, not started: Play tab open with the READY overlay, no music.
{
  const { ctx, page } = await open('#/play/farm');
  await page.mouse.click(195, 300); await settle(page, 400);
  let s = await state(page);
  ok('farm Play tab before a round starts: no music', s.playing === false && s.music.running === false && s.music.wantPlay === false, JSON.stringify({ playing: s.playing, music: s.music }));
  ok('MUSIC toggle visible before the round', s.btn && s.btn.visible, JSON.stringify(s.btn));
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'music-farm-ready-390.png') });
  // global sound switch
  await page.evaluate(() => __ff.run(`startGame('practice')`)); await settle(page, 500);
  s = await state(page);
  ok('starting practice from the farm screen starts music', s.playing === true && s.music.running === true, JSON.stringify(s.music));
  // the Sound switch lives in the status bar, which is hidden during a round
  await page.evaluate(() => __ff.run(`endGame('time')`)); await settle(page, 300);
  await page.click('#btn-sound'); await settle(page, 200);
  await page.evaluate(() => __ff.run(`startGame('practice')`)); await settle(page, 500);
  s = await state(page);
  const soundLabel = await page.evaluate(() => document.getElementById('btn-sound').textContent.trim());
  ok('global "Sound: off" also keeps music silent', soundLabel === 'Sound: off' && s.playing === true && s.music.running === false, JSON.stringify({ soundLabel, music: s.music }));
  await page.evaluate(() => __ff.run(`endGame('time')`)); await settle(page, 300);
  await page.click('#btn-sound'); await settle(page, 200);
  await page.evaluate(() => __ff.run(`startGame('practice')`)); await settle(page, 500);
  s = await state(page);
  ok('turning Sound back on lets the next round play music', s.music.running === true, JSON.stringify(s.music));

  // batch finished / minimized
  await page.evaluate(() => __ff.run(`minimizeGameForBatch()`)); await settle(page, 300);
  s = await state(page);
  ok('batch finished (game minimized) stops music', s.music.running === false && s.music.wantPlay === false, JSON.stringify(s.music));
  await ctx.close();
}

// 3. Layout: toggle fits at 320, 390 and desktop widths with no horizontal overflow.
for (const w of [320, 390, 1280]) {
  const { ctx, page } = await open('#/play/practice', w);
  const s = await state(page);
  ok(`${w}px: MUSIC toggle visible and inside the viewport`, s.btn && s.btn.visible && s.btn.left >= 0 && s.btn.right <= w, JSON.stringify(s.btn));
  ok(`${w}px: no horizontal overflow`, s.sw <= w, String(s.sw));
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `music-${w}.png`) });
  await ctx.close();
}

await browser.close(); server.close();
for (const r of results) console.log(r.join(' | '));
const allPass = results.every(r => r[0] === 'PASS');
console.log(allPass ? 'ALL PASS' : 'SOME FAILED');
process.exit(allPass ? 0 : 1);
