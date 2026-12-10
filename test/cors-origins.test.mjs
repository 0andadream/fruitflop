// CORS origin checks for every API route: the custom domain, its apex and the
// original Vercel domain are allowed; anything else is refused. No network.
import test from 'node:test';
import assert from 'node:assert/strict';

const ROUTES = ['feedback', 'claim-status', 'farm-status', 'miner-relay', 'reclaim-scan'];
const ALLOWED = ['https://www.fruitflop.fun', 'https://fruitflop.fun', 'https://fruitflop.vercel.app'];
const DENIED = ['https://evil.example', 'https://www.fruitflop.fun.evil.example', 'http://www.fruitflop.fun', 'https://fruitflop.fun.evil.example'];

function preflight(handler, origin, host) {
  return new Promise(resolve => {
    const req = { method: 'OPTIONS', url: '/', headers: { origin, host, 'access-control-request-method': 'POST' } };
    const res = { h: {}, status: 0, setHeader(k, v) { this.h[k] = v; },
      writeHead(s, h) { this.status = s; Object.assign(this.h, h || {}); },
      end() { resolve({ status: this.status, headers: this.h }); } };
    handler(req, res);
  });
}

for (const route of ROUTES) {
  test(`${route}: allowed origins pass preflight (from either host)`, async () => {
    const { default: handler } = await import(`../api/${route}.js`);
    for (const host of ['www.fruitflop.fun', 'fruitflop.vercel.app']) {
      for (const origin of ALLOWED) {
        const r = await preflight(handler, origin, host);
        assert.equal(r.status, 204, `${origin} -> ${host}`);
        assert.equal(r.headers['Access-Control-Allow-Origin'], origin);
      }
    }
  });
  test(`${route}: other origins are refused`, async () => {
    const { default: handler } = await import(`../api/${route}.js`);
    for (const origin of DENIED) {
      const r = await preflight(handler, origin, 'www.fruitflop.fun');
      assert.equal(r.status, 403, origin);
      assert.equal(r.headers['Access-Control-Allow-Origin'], undefined);
    }
  });
}
