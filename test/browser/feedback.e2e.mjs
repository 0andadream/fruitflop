// Browser test: Home feedback box (320 and 390px phones). No network, no wallet, no GitHub:
// POST /api/feedback is answered by a stub in the browser; every other non-localhost request is blocked.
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
  const external = []; const posts = []; let mode = 'ok';
  page.on('pageerror', e => results.push(['FAIL', 'pageerror', e.message]));
  await ctx.route('**/*', route => {
    const u = new URL(route.request().url());
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') {
      if (u.pathname === '/api/feedback') {
        posts.push(JSON.parse(route.request().postData() || '{}'));
        if (mode === 'ok') return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
        if (mode === 'down') return route.abort();
        const map = { notconf: [503, 'not_configured'], upstream: [502, 'upstream_failed'], sensitive: [400, 'looks_sensitive'], rate: [429, 'rate_limited'] };
        const [status, error] = map[mode];
        return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ ok: false, error }) });
      }
      return route.continue();
    }
    external.push(u.href);
    return route.abort();
  });
  await page.goto(BASE + '#/', { waitUntil: 'domcontentloaded' });
  const box = page.locator('#feedback');
  await box.scrollIntoViewIfNeeded();
  ok(`${width}: feedback section visible`, await box.isVisible());
  const send = page.locator('#feedback-send');
  const status = page.locator('#feedback-status');
  ok(`${width}: send disabled when empty`, await send.isDisabled());
  const msg = 'Bug: slices reset & "quotes" #1\nsecond line ' + 'x'.repeat(300);
  await page.fill('#feedback-text', msg);
  ok(`${width}: send enabled after typing`, await send.isEnabled());
  ok(`${width}: send is a button, not a GitHub link`, (await send.evaluate(e => e.tagName)) === 'BUTTON');
  const note = await box.innerText();
  ok(`${width}: no GitHub account / opens GitHub wording`, !/GitHub account|opens GitHub|Submit new issue/i.test(note) && /No account needed/.test(note));
  ok(`${width}: secrets warning kept`, /Never[\s\S]*wallet file, password, recovery phrase, key/i.test(note));
  // success
  await send.click(); await status.waitFor({ state: 'visible' });
  await page.waitForFunction(() => /Thanks/.test(document.querySelector('#feedback-status').textContent));
  ok(`${width}: success message shown`, /Thanks! Your feedback was sent/.test(await status.innerText()));
  ok(`${width}: posted message + empty honeypot only`, posts.length === 1 && posts[0].message === msg.trim() && posts[0].website === '' && Object.keys(posts[0]).sort().join() === 'message,website');
  ok(`${width}: textbox cleared after success`, (await page.inputValue('#feedback-text')) === '');
  ok(`${width}: no new tab / no external request`, ctx.pages().length === 1 && !external.some(h => /github/i.test(h)), external.join(" "));
  // failures keep the text and say NOT sent
  for (const [m, re] of [['upstream', /NOT sent/], ['notconf', /NOT sent/], ['down', /NOT sent/], ['sensitive', /Nothing was sent/], ['rate', /wait a few minutes/]]) {
    mode = m; await page.fill('#feedback-text', 'try ' + m); await send.click();
    await page.waitForFunction(() => !/Sending/.test(document.querySelector('#feedback-status').textContent));
    const t = await status.innerText();
    ok(`${width}: failure "${m}" shown clearly`, re.test(t) && !/Thanks/.test(t) && (await status.getAttribute('class')).includes('err'), t);
    ok(`${width}: failure "${m}" keeps the text and re-enables send`, (await page.inputValue('#feedback-text')) === 'try ' + m && await send.isEnabled());
  }
  mode = 'ok';
  // honeypot field is invisible to people
  ok(`${width}: honeypot not visible and not focusable`, await page.evaluate(() => { const i = document.getElementById('feedback-website'); const r = i.getBoundingClientRect(); return i.tabIndex === -1 && (r.right <= 0 || r.width <= 1); }));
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
  await page.fill('#feedback-text', '   ');
  ok(`${width}: whitespace-only stays disabled`, await send.isDisabled());
  const nPosts = posts.length;
  await send.click({ force: true, timeout: 1000 }).catch(() => {});
  await page.waitForTimeout(300);
  ok(`${width}: disabled click sends nothing`, posts.length === nPosts);
  await page.fill('#feedback-text', 'a'.repeat(2000));
  ok(`${width}: maxlength 1500`, (await page.inputValue('#feedback-text')).length === 1500);
  if (SHOTS && width === 390) { await page.fill('#feedback-text', 'The faucet button was confusing on my phone.'); await box.scrollIntoViewIfNeeded(); await page.screenshot({ path: path.join(SHOTS, 'feedback-390.png') }); }
  // other routes still fine
  for (const h of ['#/play/farm', '#/history']) { await page.goto(BASE + h, { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(200);
    ok(`${width}: ${h} hides feedback`, !(await page.locator('#feedback').isVisible())); }
  await ctx.close();
}
await browser.close(); server.close();
for (const r of results) console.log(r.join(' | '));
if (results.some(r => r[0] === 'FAIL')) process.exit(1);
