// Browser test: Home feedback box (390px phone). No network, no wallet, nothing submitted:
// all non-localhost requests (fonts, GitHub) are blocked/fulfilled with a stub.
//   npm i --no-save playwright-core && CHROME=/usr/bin/google-chrome node test/browser/feedback.e2e.mjs
import { chromium } from 'playwright-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  if (p === '/' || p === '/index.html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(html); }
  const f = path.join(ROOT, p);
  if (f.startsWith(ROOT) && fs.existsSync(f) && fs.statSync(f).isFile()) { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(fs.readFileSync(f)); }
  res.writeHead(404); res.end();
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const BASE = `http://localhost:${server.address().port}/`;
const SHOTS = process.env.SHOTS || '';
const results = []; const ok = (n, c, x = '') => results.push([c ? 'PASS' : 'FAIL', n, x]);
const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
for (const width of [390, 320]) {
  const ctx = await browser.newContext({ viewport: { width, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const external = [];
  page.on('pageerror', e => results.push(['FAIL', 'pageerror', e.message]));
  await ctx.route('**/*', route => {
    const u = new URL(route.request().url());
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') return route.continue();
    if (u.hostname === 'github.com') { external.push(u.href); return route.fulfill({ status: 200, contentType: 'text/html', body: 'stub' }); }
    return route.abort();
  });
  await page.goto(BASE + '#/', { waitUntil: 'domcontentloaded' });
  const box = page.locator('#feedback');
  await box.scrollIntoViewIfNeeded();
  ok(`${width}: feedback section visible`, await box.isVisible());
  const send = page.locator('#feedback-send');
  ok(`${width}: send disabled when empty`, (await send.getAttribute('aria-disabled')) === 'true');
  const msg = 'Bug: slices reset & "quotes" #1\nsecond line ' + 'x'.repeat(300);
  await page.fill('#feedback-text', msg);
  ok(`${width}: send enabled after typing`, (await send.getAttribute('aria-disabled')) === null);
  const href = await send.getAttribute('href');
  const u = new URL(href);
  ok(`${width}: href targets repo issue form`, u.origin + u.pathname === 'https://github.com/0andadream/fruitflop/issues/new');
  ok(`${width}: body carries message`, u.searchParams.get('body').startsWith(msg));
  ok(`${width}: title from first line`, u.searchParams.get('title') === 'Feedback: Bug: slices reset & "quotes" #1');
  ok(`${width}: opens new tab with noopener`, (await send.getAttribute('target')) === '_blank' && /noopener/.test(await send.getAttribute('rel')));
  ok(`${width}: page states it opens GitHub`, /Sending opens GitHub/.test(await box.innerText()));
  const geo = await page.evaluate(() => {
    const r = document.querySelector('#feedback-text').getBoundingClientRect();
    const b = document.querySelector('#feedback-send').getBoundingClientRect();
    const tb = document.querySelector('.tabbar').getBoundingClientRect();
    return { sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, bodySw: document.body.scrollWidth,
      taR: r.right, taL: r.left, bR: b.right, bL: b.left, tabs: [...document.querySelectorAll('.tabbar a')].map(a => a.textContent.trim()), tabTop: tb.top };
  });
  ok(`${width}: no sideways overflow`, geo.sw <= geo.cw && geo.bodySw <= geo.cw, JSON.stringify([geo.sw, geo.cw]));
  ok(`${width}: textarea + button inside viewport`, geo.taL >= 0 && geo.taR <= width && geo.bL >= 0 && geo.bR <= width);
  ok(`${width}: tabs Home/Play/History`, geo.tabs.join(',') === 'HOME,PLAY,HISTORY');
  // typing a wallet-like value is not requested: no password/file inputs in the box
  ok(`${width}: no file/password inputs in feedback`, (await box.locator('input[type=file],input[type=password]').count()) === 0);
  // feedback sits at bottom: footer after it
  ok(`${width}: footer follows feedback`, await page.evaluate(() => !!(document.querySelector('#feedback').compareDocumentPosition(document.querySelector('footer')) & Node.DOCUMENT_POSITION_FOLLOWING)));
  // empty again -> disabled, click does nothing
  await page.fill('#feedback-text', '   ');
  ok(`${width}: whitespace-only stays disabled`, (await send.getAttribute('aria-disabled')) === 'true');
  const before = ctx.pages().length;
  await send.click({ force: true });
  await page.waitForTimeout(300);
  ok(`${width}: disabled click opens nothing`, ctx.pages().length === before && external.length === 0);
  // maxlength
  await page.fill('#feedback-text', 'a'.repeat(2000));
  ok(`${width}: maxlength 1500`, (await page.inputValue('#feedback-text')).length === 1500);
  const long = new URL(await send.getAttribute('href'));
  ok(`${width}: max-length url reasonable`, long.href.length < 7000, String(long.href.length));
  if (SHOTS && width === 390) { await page.fill('#feedback-text', 'The faucet button was confusing on my phone.'); await box.scrollIntoViewIfNeeded(); await page.screenshot({ path: path.join(SHOTS, 'feedback-390.png') }); }
  // other routes still fine
  for (const h of ['#/play/farm', '#/history']) { await page.goto(BASE + h, { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(200);
    ok(`${width}: ${h} hides feedback`, !(await page.locator('#feedback').isVisible())); }
  await ctx.close();
}
await browser.close(); server.close();
for (const r of results) console.log(r.join(' | '));
if (results.some(r => r[0] === 'FAIL')) process.exit(1);
