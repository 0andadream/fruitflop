// FruitFLOP feedback intake (Vercel serverless function: POST /api/feedback).
//
// A visitor writes a message in the Home page feedback box and this function
// files it as an issue on the FruitFLOP GitHub repo, where the builder already
// reads issues. The visitor needs no GitHub account.
//
// Configuration (Vercel project environment variables):
//   FEEDBACK_GITHUB_TOKEN  required. A GitHub fine-grained personal access
//                          token limited to this one repository with the
//                          "Issues: Read and write" permission. It is only
//                          ever read here, on the server. If it is missing
//                          the function answers 503 "not_configured" and
//                          never pretends a message was sent.
//   FEEDBACK_GITHUB_REPO   optional, "owner/name". Default 0andadream/fruitflop.
//
// What it will not do:
//   - It stores nothing. There is no database; the only record is the GitHub
//     issue. The per-IP limit below is in memory on one serverless instance
//     and resets when the instance is recycled: it is a best-effort brake,
//     not a guarantee. The honeypot and the length/shape checks do the rest.
//   - It refuses messages that look like a wallet file, a recovery phrase, a
//     private key or a wallet address, so these never become a public issue.
//   - The message goes into the issue body inside a code fence, so markdown,
//     links, images and @mentions in it are shown as plain text and never
//     render or notify anyone.
//
// No dependencies: raw fetch only.

export const config = {
  maxDuration: 15,
};

const ALLOWED_ORIGIN = 'https://www.fruitflop.fun';
// Every site origin that may call this route: the custom domain (and its
// apex, in case a browser ever reports it) plus the original Vercel domain.
const ALLOWED_ORIGINS = [
  'https://www.fruitflop.fun',
  'https://fruitflop.fun',
  'https://fruitflop.vercel.app',
];
const DEFAULT_REPO = '0andadream/fruitflop';
const MAX_MESSAGE = 1500;
const MAX_BODY_BYTES = 8192;
const GITHUB_TIMEOUT_MS = 10000;
const LABEL = 'feedback';

// Best-effort per-IP limit (in memory, per instance).
const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_WINDOW = 3;
const MAX_TRACKED_IPS = 5000;
const hits = new Map();

function corsOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return ALLOWED_ORIGIN; // non-browser caller; CORS does not apply
  if (ALLOWED_ORIGINS.includes(origin)) return origin;
  try {
    const url = new URL(origin);
    // Same-host request (a Vercel preview deployment calling itself).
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
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function sendJson(res, status, body, extra) {
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  }, extra || {}));
  res.end(JSON.stringify(body));
}

function clientIp(req) {
  const h = req.headers || {};
  const fwd = h['x-vercel-forwarded-for'] || h['x-real-ip'] || h['x-forwarded-for'];
  const first = String(Array.isArray(fwd) ? fwd[0] : (fwd || '')).split(',')[0].trim();
  return first || (req.socket && req.socket.remoteAddress) || 'unknown';
}

// Returns 0 when allowed (and records the hit), else seconds to wait.
export function rateCheck(ip, now) {
  const recent = (hits.get(ip) || []).filter(t => now - t < WINDOW_MS);
  if (recent.length >= MAX_PER_WINDOW) {
    hits.set(ip, recent);
    return Math.max(1, Math.ceil((recent[0] + WINDOW_MS - now) / 1000));
  }
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > MAX_TRACKED_IPS) {
    for (const [k, v] of hits) {
      if (!v.some(t => now - t < WINDOW_MS)) hits.delete(k);
    }
    if (hits.size > MAX_TRACKED_IPS) hits.clear();
  }
  return 0;
}
export function resetRateLimit() { hits.clear(); }

// True when the text looks like something that must never be posted publicly.
export function looksSensitive(text) {
  const t = String(text);
  if (/\b5[1-9A-HJ-NP-Za-km-z]{46,47}\b/.test(t)) return true;          // SS58 address
  if (/\b0x[0-9a-fA-F]{40}\b/.test(t)) return true;                     // EVM address
  if (/\b(?:0x)?[0-9a-fA-F]{64}\b/.test(t)) return true;                // raw key / seed
  if (/"(?:encoded|encoding|scrypt|xsalsa20-poly1305|pkcs8)"/i.test(t)) return true; // keystore JSON
  // A line of 12 or more short lowercase words with no punctuation, like a recovery phrase.
  for (const line of t.split('\n')) {
    if (/^\s*(?:[a-z]{3,8}\s+){11,}[a-z]{3,8}\s*$/.test(line)) return true;
  }
  return false;
}

// Make a safe single-line issue title from the first line of the message.
export function makeTitle(message) {
  const first = String(message).split(/\r?\n/).find(l => l.trim()) || '';
  let line = first.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ').trim().replace(/@/g, '@\u200b');
  if (line.length > 60) line = line.slice(0, 57) + '...';
  return 'Feedback: ' + (line || 'new message');
}

// Put the message in a code fence longer than any backtick run inside it.
export function makeBody(message) {
  const clean = String(message).replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '');
  let longest = 0;
  for (const m of clean.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return fence + 'text\n' + clean + '\n' + fence +
    '\n\n---\nSent from the FruitFLOP feedback box (no GitHub account needed). ' +
    'The message above is shown as plain text.';
}

async function fileIssue(token, repo, title, body) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), GITHUB_TIMEOUT_MS);
  try {
    const res = await fetch('https://api.github.com/repos/' + repo + '/issues', {
      method: 'POST',
      signal: ctl.signal,
      headers: {
        'Authorization': 'Bearer ' + token,
        'Accept': 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
        'User-Agent': 'fruitflop-feedback',
      },
      body: JSON.stringify({ title, body, labels: [LABEL] }),
    });
    let data = null;
    try { data = await res.json(); } catch (e) { /* ignore */ }
    return { ok: res.status === 201, status: res.status, number: data && data.number };
  } finally {
    clearTimeout(timer);
  }
}

export default async function handler(req, res) {
  const origin = corsOrigin(req);
  if (!origin) {
    sendJson(res, 403, { ok: false, error: 'origin_not_allowed' });
    return;
  }
  setCors(res, origin);
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { Allow: 'POST, OPTIONS' });
    return;
  }

  let body = req.body;
  if (typeof body === 'string') {
    if (body.length > MAX_BODY_BYTES) { sendJson(res, 413, { ok: false, error: 'body_too_large' }); return; }
    try { body = JSON.parse(body); } catch (e) { body = null; }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    sendJson(res, 400, { ok: false, error: 'bad_request' });
    return;
  }
  for (const name of Object.keys(body)) {
    if (name !== 'message' && name !== 'website') {
      sendJson(res, 400, { ok: false, error: 'bad_request' });
      return;
    }
  }
  // Honeypot: real visitors never see or fill this field. Answer as if it
  // worked so a bot learns nothing, but file nothing.
  if (body.website !== undefined && body.website !== '') {
    sendJson(res, 200, { ok: true });
    return;
  }
  if (typeof body.message !== 'string') {
    sendJson(res, 400, { ok: false, error: 'empty_message' });
    return;
  }
  const message = body.message.trim();
  if (!message) { sendJson(res, 400, { ok: false, error: 'empty_message' }); return; }
  if (message.length > MAX_MESSAGE) { sendJson(res, 400, { ok: false, error: 'message_too_long' }); return; }
  if (looksSensitive(message)) { sendJson(res, 400, { ok: false, error: 'looks_sensitive' }); return; }

  const token = process.env.FEEDBACK_GITHUB_TOKEN;
  if (!token) {
    sendJson(res, 503, { ok: false, error: 'not_configured' });
    return;
  }
  const repo = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(process.env.FEEDBACK_GITHUB_REPO || '')
    ? process.env.FEEDBACK_GITHUB_REPO : DEFAULT_REPO;

  const wait = rateCheck(clientIp(req), Date.now());
  if (wait) {
    sendJson(res, 429, { ok: false, error: 'rate_limited', retryAfterSeconds: wait },
      { 'Retry-After': String(wait) });
    return;
  }

  try {
    const r = await fileIssue(token, repo, makeTitle(message), makeBody(message));
    if (r.ok) { sendJson(res, 200, { ok: true }); return; }
    // Never echo GitHub's reply (or the token) back to the visitor.
    sendJson(res, 502, { ok: false, error: 'upstream_failed' });
  } catch (e) {
    sendJson(res, 502, { ok: false, error: 'upstream_failed' });
  }
}
