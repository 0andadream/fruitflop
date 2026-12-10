// Browser test: favicon/logo wiring, phone layout (320 and 390px) and the relay base for each domain.
// No network, no wallet: only localhost is served, everything else is blocked.
//   npm i --no-save playwright-core && CHROME=/usr/bin/google-chrome node test/browser/logo-domain.e2e.mjs
import { chromium } from 'playwright-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TYPES = { '.html': 'text/html', '.svg': 'image/svg+xml', '.png': 'image/png', '.js': 'application/javascript' };
const server = http.createServer((req, res) => {
  let p = new URL(req.url, 'http://x').pathname; if (p === '/') p = '/index.html';
  const f = path.join(ROOT, p);
  if (f.startsWith(ROOT) && fs.existsSync(f) && fs.statSync(f).isFile()) { res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' }); return res.end(fs.readFileSync(f)); }
  res.writeHead(404); res.end();
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const BASE = `http://localhost:${server.address().port}/`;
const results = []; const ok = (n, c, x = '') => results.push([c ? 'PASS' : 'FAIL', n, x]);
const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
for (const width of [390, 320]) {
  const ctx = await browser.newContext({ viewport: { width, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  page.on('pageerror', e => results.push(['FAIL', 'pageerror', e.message]));
  await ctx.route('**/*', route => { const u = new URL(route.request().url()); return (u.hostname === 'localhost' || u.hostname === '127.0.0.1') ? route.continue() : route.abort(); });
  await page.goto(BASE + '#/', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.hero-logo');
  const info = await page.evaluate(async () => {
    const img = document.querySelector('.hero-logo'); await img.decode().catch(() => {});
    const r = img.getBoundingClientRect(), h1 = document.querySelector('h1').getBoundingClientRect();
    const links = [...document.querySelectorAll('link[rel~=icon],link[rel=apple-touch-icon]')].map(l => [l.rel, l.getAttribute('href')]);
    return { nat: img.naturalWidth, left: r.left, right: r.right, bottom: r.bottom, h1top: h1.top, sw: document.documentElement.scrollWidth, vw: innerWidth, links,
      canonical: document.querySelector('link[rel=canonical]')?.href, title: document.title };
  });
  ok(`${width}: hero logo loads`, info.nat > 0, JSON.stringify(info.nat));
  ok(`${width}: hero logo inside the viewport, above the title`, info.left >= 0 && info.right <= info.vw && info.bottom <= info.h1top, JSON.stringify(info));
  ok(`${width}: no horizontal overflow`, info.sw <= info.vw, `${info.sw}/${info.vw}`);
  ok(`${width}: real icon links, no empty data: icon`, info.links.length >= 3 && !info.links.some(l => /^data:/.test(l[1])), JSON.stringify(info.links));
  ok(`${width}: canonical is the new domain`, info.canonical === 'https://www.fruitflop.fun/', info.canonical);
  ok(`${width}: title unchanged`, info.title === 'FruitFLOP — Slice fruit. Farm inference.');
  const tabs = await page.evaluate(() => { const t = [...document.querySelectorAll('nav button, nav a, [role=tablist] *')].map(e => e.textContent.trim()).filter(Boolean); return t; });
  ok(`${width}: bottom tab bar still there`, ['HOME', 'PLAY', 'HISTORY'].every(x => tabs.some(t => t.toUpperCase().includes(x))), JSON.stringify(tabs));
  if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `home-${width}.png`) });
  if (width === 390) {
    for (const f of ['logo.svg', 'favicon-32.png', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png']) {
      const r = await page.request.get(BASE + 'assets/' + f); ok(`asset ${f} served`, r.status() === 200 && (await r.body()).length > 100);
    }
    // relay base per origin: run the page's own minerRelayBase() with a fake location
    const src = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8').match(/function minerRelayBase\(\)\{[\s\S]*?\n\}/)[0];
    const bases = await page.evaluate(src => {
      const run = (protocol, hostname) => new Function('window', src + '; return minerRelayBase();')({ location: { protocol, hostname, origin: protocol + '//' + hostname } });
      return { www: run('https:', 'www.fruitflop.fun'), apex: run('https:', 'fruitflop.fun'), vercel: run('https:', 'fruitflop.vercel.app'),
        preview: run('https:', 'fruitflop-git-x-0andadream.vercel.app'), local: run('http:', 'localhost'), evil: run('https:', 'fruitflop.fun.evil.example') };
    }, src);
    ok('relay base: www.fruitflop.fun uses itself', bases.www === 'https://www.fruitflop.fun', bases.www);
    ok('relay base: apex uses itself', bases.apex === 'https://fruitflop.fun', bases.apex);
    ok('relay base: vercel.app unchanged', bases.vercel === 'https://fruitflop.vercel.app', bases.vercel);
    ok('relay base: preview deployments use their own', /^https:\/\/fruitflop-git/.test(bases.preview), bases.preview);
    ok('relay base: other hosts fall back to the new domain', bases.local === 'https://www.fruitflop.fun' && bases.evil === 'https://www.fruitflop.fun', JSON.stringify(bases));
  }
  await ctx.close();
}
await browser.close(); server.close();
let bad = 0; for (const [s, n, x] of results) { if (s === 'FAIL') bad++; console.log(`${s} | ${n} | ${x}`); }
console.log(bad ? `${bad} FAILED` : 'ALL PASS'); process.exit(bad ? 1 : 0);
