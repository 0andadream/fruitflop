// FruitFLOP miner relay (Vercel serverless function: /api/miner-relay).
//
// Why this exists: Flop miner endpoints send no CORS headers, so a browser
// cannot read their replies at all — Farm sessions could never settle from
// fruitflop.vercel.app. This relay forwards the browser's already-signed
// miner session calls to the miner endpoint and streams the reply back with
// CORS headers. The wallet key and keystore password never leave the
// browser; the relay only ever sees signed x-flop-* requests (the same
// requests the miner itself would receive) and cannot sign anything.
//
// It is deliberately not an open proxy:
//   - CORS only for https://www.fruitflop.fun, https://fruitflop.fun and https://fruitflop.vercel.app (plus same-host requests,
//     so Vercel preview deployments work with their own relay).
//   - Only the SDK's session paths, with their expected methods.
//   - Only https miner endpoints on *.sslip.io whose embedded IPv4 is a
//     public address (the current miner fleet), port 443, no credentials,
//     no query string. Extend isAllowedMinerHost() if miners move hosts.
//   - Only content-type / accept / x-flop-* request headers are forwarded;
//     cookies and authorization are never forwarded.
//   - Request bodies are capped; the exact bytes are forwarded untouched,
//     because the x-flop-signature is computed over the body.

export const config = {
  maxDuration: 120,
  api: { bodyParser: false },
};

const ALLOWED_ORIGIN = 'https://www.fruitflop.fun';
// Every site origin that may call this route: the custom domain (and its
// apex, in case a browser ever reports it) plus the original Vercel domain.
const ALLOWED_ORIGINS = [
  'https://www.fruitflop.fun',
  'https://fruitflop.fun',
  'https://fruitflop.vercel.app',
];
const SESSION_METHODS = {
  '/session/info': 'GET',
  '/session/open': 'POST',
  '/session/turn': 'POST',
  '/session/ack': 'POST',
  '/session/checkpoint': 'POST',
  '/session/close': 'POST',
};
const FORWARDED_HEADERS = [
  'content-type',
  'accept',
  'x-flop-channel',
  'x-flop-timestamp',
  'x-flop-nonce',
  'x-flop-challenge',
  'x-flop-signature',
];
const MAX_BODY_BYTES = 256 * 1024;
const UPSTREAM_TIMEOUT_MS = 110000;

function corsOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return ALLOWED_ORIGIN; // non-browser caller; CORS does not apply
  if (ALLOWED_ORIGINS.includes(origin)) return origin;
  try {
    const url = new URL(origin);
    // Same-host request (production or a preview deployment using its own
    // relay): not cross-origin, but echoing it keeps the headers correct.
    if (req.headers.host && url.host === req.headers.host &&
        (url.protocol === 'https:' || url.hostname === 'localhost')) {
      return origin;
    }
  } catch (e) { /* fall through to refusal */ }
  return null;
}

function setCors(res, origin) {
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers',
    'Content-Type, Accept, X-Flop-Channel, X-Flop-Timestamp, X-Flop-Nonce, ' +
    'X-Flop-Challenge, X-Flop-Signature');
  // The browser must be able to read the miner's session challenge.
  res.setHeader('Access-Control-Expose-Headers',
    'X-Flop-Session-Challenge, Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

function isPublicIpv4(octets) {
  const [a, b] = octets;
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (a === 0 || a === 10 || a === 127) return false;          // this-host, private, loopback
  if (a === 169 && b === 254) return false;                     // link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return false;            // private
  if (a === 192 && b === 168) return false;                     // private
  if (a === 100 && b >= 64 && b <= 127) return false;          // CGNAT
  if (a === 192 && b === 0) return false;                       // IETF special registry
  if (a === 198 && (b === 18 || b === 19)) return false;        // benchmarking
  if (a >= 224) return false;                                   // multicast / reserved
  return true;
}

function isAllowedMinerHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  // Miner fleet endpoints look like https://m17.138-201-203-184.sslip.io —
  // sslip.io encodes the miner's public IPv4 in the hostname. Require that
  // embedded address to be public so the relay cannot be aimed at loopback,
  // private, or link-local addresses through an sslip name.
  const dashed = host.match(/(?:^|\.)(\d{1,3})-(\d{1,3})-(\d{1,3})-(\d{1,3})\.sslip\.io$/);
  const dotted = host.match(/(?:^|\.)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.sslip\.io$/);
  const match = dashed || dotted;
  if (!match) return false;
  return isPublicIpv4(match.slice(1, 5).map(Number));
}

function parseTarget(raw) {
  if (!raw || typeof raw !== 'string' || raw.length > 512) return null;
  let url;
  try { url = new URL(raw); } catch (e) { return null; }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (url.port && url.port !== '443') return null;
  if (url.search || url.hash) return null;
  if (!isAllowedMinerHost(url.hostname)) return null;
  // The session path must be the tail of the target path (an endpoint may
  // carry a simple prefix, exactly as the SDK appends /session/... to it).
  const sessionPath = Object.keys(SESSION_METHODS).find(
    (p) => url.pathname === p || url.pathname.endsWith(p));
  if (!sessionPath) return null;
  const prefix = url.pathname.slice(0, url.pathname.length - sessionPath.length);
  if (prefix && !/^(\/[A-Za-z0-9._~-]+)+$/.test(prefix)) return null;
  return { url, sessionPath };
}

async function readBody(req) {
  // With bodyParser disabled the raw stream carries the exact signed bytes.
  // If a runtime still pre-parses JSON into req.body, fall back to that.
  if (req.body !== undefined && req.body !== null) {
    if (Buffer.isBuffer(req.body)) return req.body;
    if (typeof req.body === 'string') return Buffer.from(req.body);
    return Buffer.from(JSON.stringify(req.body));
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export default async function handler(req, res) {
  const origin = corsOrigin(req);
  if (!origin) {
    sendJson(res, 403, { relay: true, error: 'origin_not_allowed' });
    return;
  }
  setCors(res, origin);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  let targetParam = null;
  try {
    targetParam = new URL(req.url, 'https://relay.invalid').searchParams.get('target');
  } catch (e) { /* handled below */ }
  const target = parseTarget(targetParam);
  if (!target) {
    sendJson(res, 400, { relay: true, error: 'target_not_allowed' });
    return;
  }
  if (req.method !== SESSION_METHODS[target.sessionPath]) {
    sendJson(res, 405, { relay: true, error: 'method_not_allowed' });
    return;
  }

  let body = null;
  if (req.method === 'POST') {
    body = await readBody(req);
    if (body === null) {
      sendJson(res, 413, { relay: true, error: 'body_too_large' });
      return;
    }
  }

  const headers = {};
  for (const name of FORWARDED_HEADERS) {
    const value = req.headers[name];
    if (typeof value === 'string' && value) headers[name] = value;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  req.on('close', () => controller.abort());

  let upstream;
  try {
    upstream = await fetch(target.url.toString(), {
      method: req.method,
      headers,
      body: req.method === 'POST' ? body : undefined,
      redirect: 'manual',
      signal: controller.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    sendJson(res, 502, { relay: true, error: 'miner_unreachable_via_relay' });
    return;
  }

  if (upstream.status >= 300 && upstream.status < 400) {
    clearTimeout(timer);
    try { if (upstream.body) await upstream.body.cancel(); } catch (e) {}
    sendJson(res, 502, { relay: true, error: 'miner_redirect_refused' });
    return;
  }

  const responseHeaders = { 'Cache-Control': 'no-store' };
  const contentType = upstream.headers.get('content-type');
  if (contentType) responseHeaders['Content-Type'] = contentType;
  const challenge = upstream.headers.get('x-flop-session-challenge');
  if (challenge) responseHeaders['X-Flop-Session-Challenge'] = challenge;
  res.writeHead(upstream.status, responseHeaders);

  try {
    if (upstream.body) {
      const reader = upstream.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.length) res.write(Buffer.from(value));
      }
    }
  } catch (e) {
    // Upstream died mid-stream (e.g. a turn reply cut short). The status and
    // headers are already sent; ending here lets the SDK see a truncated
    // reply and fail the session instead of hanging.
  } finally {
    clearTimeout(timer);
    res.end();
  }
}
