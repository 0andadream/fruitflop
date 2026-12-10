// FruitFLOP claim status check (Vercel serverless function:
// /api/claim-status).
//
// Why this exists: a faucet claim used to be reconciled by the phone
// itself, retrying in the open tab, so the user had to leave the screen
// on. The claim is now submitted to the faucet's async lane from the
// phone (signed in the browser, from the phone's IP, exactly as before)
// and the faucet queues it and returns a status receipt. The grant
// processes in that queue whether or not the tab stays open. This
// function is the server-side outcome check: given the public address,
// the claim nonce, the pre-claim balance, and the faucet receipt (in an
// Authorization header, never in a URL), it asks the faucet for the
// receipt's status and reads the live balance from Flop testnet, then
// returns pending / landed / failed / cooldown. The page saves that
// tracker on the phone and calls this check when the user comes back,
// and on a countdown while they stay and watch.
//
// The wallet key, keystore password, wallet file, and claim signature
// never reach this function, and it cannot sign or submit a claim: the
// receipt only reads one claim's status, is forwarded only to the
// faucet's status endpoint, and is never stored or logged here. There
// is no server-side database to keep claim state in, so the durable
// tracking is the faucet's own queue plus the tracker saved on the
// phone; this function re-checks both sources live on every call.
//
// It is deliberately not an open proxy:
//   - CORS only for https://www.fruitflop.fun, https://fruitflop.fun and https://fruitflop.vercel.app (plus same-host
//     requests, so Vercel preview deployments work with their own relay).
//   - POST only, one public SS58 address (network prefix 42, checksum
//     verified), one canonical claim nonce, an optional pre-claim
//     balance, and an optional bearer receipt; any other field is
//     refused.
//   - It only ever talks to the official Flop faucet status endpoint and
//     the official Flop testnet HTTPS RPC (or operator-set overrides),
//     pins the testnet genesis hash, and only reads that one account.
//   - No dependencies and no package install: raw fetch plus the fixed
//     SCALE layout of an AccountInfo value, the same way
//     api/reclaim-scan.js needs nothing but the runtime's fetch.

import { createHash } from 'node:crypto';

export const config = {
  maxDuration: 60,
};

const ALLOWED_ORIGIN = 'https://www.fruitflop.fun';
// Every site origin that may call this route: the custom domain (and its
// apex, in case a browser ever reports it) plus the original Vercel domain.
const ALLOWED_ORIGINS = [
  'https://www.fruitflop.fun',
  'https://fruitflop.fun',
  'https://fruitflop.vercel.app',
];
const DEFAULT_FAUCET_URL = 'https://faucet.flop.network';
const DEFAULT_RPC_URL = 'https://testnet.flop.network';
// Pinned Flop testnet genesis; a different chain's answer is never trusted.
const FLOP_GENESIS =
  '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
// twox128("System") + twox128("Account"). The account key after this
// prefix is Blake2_128Concat(accountId): a 16-byte hash, then the
// 32-byte account id itself.
const SYSTEM_ACCOUNT_PREFIX =
  '26aa394eea5630e07c48ae0c9558cef7b99d880ec681799c0cf30e8886371da9';
const SS58_PREFIX = 42;
// A grant is 1 FLOP for a first claim and 10 FLOP for a refill. When no
// receipt answers, a balance rise of at least this much since the
// pre-claim balance is treated as the grant having landed.
const MIN_GRANT_RAW = 900000000000000000n;

const FAUCET_TIMEOUT_MS = 15000;
const RPC_TIMEOUT_MS = 10000;
const RPC_ATTEMPTS = 2;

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
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers',
    'Content-Type, Accept, Authorization');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

/* ---------------- base58 / SS58 / Blake2b ----------------
   Only what the check needs: decode the requested public address to its
   32-byte account id (checksum verified) for the balance storage key. */

const B58_ALPHABET =
  '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function base58Decode(str) {
  const bytes = [0];
  for (let i = 0; i < str.length; i++) {
    const idx = B58_ALPHABET.indexOf(str[i]);
    if (idx < 0) return null;
    let carry = idx;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) { bytes.push(carry & 0xff); carry >>= 8; }
  }
  let zeros = 0;
  while (zeros < str.length && str[zeros] === '1') zeros++;
  const out = new Uint8Array(zeros + (str.length === zeros ? 0 : bytes.length));
  for (let k = 0; k < bytes.length && zeros + k < out.length; k++) {
    out[out.length - 1 - k] = bytes[k];
  }
  return out;
}

const B2_IV = [
  0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn,
  0xa54ff53a5f1d36f1n, 0x510e527fade682d1n, 0x9b05688c2b3e6c1fn,
  0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
];
const B2_SIGMA = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
  [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
  [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
  [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
  [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
];
const MASK64 = (1n << 64n) - 1n;

function blake2b(input, outLen) {
  const h = B2_IV.slice();
  h[0] ^= 0x01010000n ^ BigInt(outLen);
  const rotr = (x, n) => ((x >> BigInt(n)) | (x << BigInt(64 - n))) & MASK64;
  function compress(block, count, last) {
    const m = [];
    const v = [];
    for (let i = 0; i < 16; i++) {
      let w = 0n;
      for (let j = 7; j >= 0; j--) w = (w << 8n) | BigInt(block[i * 8 + j]);
      m.push(w);
    }
    for (let i = 0; i < 8; i++) v[i] = h[i];
    for (let i = 0; i < 8; i++) v[i + 8] = B2_IV[i];
    v[12] ^= BigInt(count) & MASK64;
    v[13] ^= BigInt(Math.floor(count / 4294967296));
    if (last) v[14] ^= MASK64;
    function G(a, b, c, d, x, y) {
      v[a] = (v[a] + v[b] + x) & MASK64; v[d] = rotr(v[d] ^ v[a], 32);
      v[c] = (v[c] + v[d]) & MASK64;     v[b] = rotr(v[b] ^ v[c], 24);
      v[a] = (v[a] + v[b] + y) & MASK64; v[d] = rotr(v[d] ^ v[a], 16);
      v[c] = (v[c] + v[d]) & MASK64;     v[b] = rotr(v[b] ^ v[c], 63);
    }
    for (let round = 0; round < 12; round++) {
      const s = B2_SIGMA[round % 10];
      G(0, 4, 8, 12, m[s[0]], m[s[1]]);   G(1, 5, 9, 13, m[s[2]], m[s[3]]);
      G(2, 6, 10, 14, m[s[4]], m[s[5]]);  G(3, 7, 11, 15, m[s[6]], m[s[7]]);
      G(0, 5, 10, 15, m[s[8]], m[s[9]]);  G(1, 6, 11, 12, m[s[10]], m[s[11]]);
      G(2, 7, 8, 13, m[s[12]], m[s[13]]); G(3, 4, 9, 14, m[s[14]], m[s[15]]);
    }
    for (let i = 0; i < 8; i++) h[i] ^= v[i] ^ v[i + 8];
  }
  let off = 0;
  if (input.length === 0) {
    compress(new Uint8Array(128), 0, true);
  } else {
    while (input.length - off > 128) {
      compress(input.subarray(off, off + 128), off + 128, false);
      off += 128;
    }
    const lastBlock = new Uint8Array(128);
    lastBlock.set(input.subarray(off));
    compress(lastBlock, input.length, true);
  }
  const out = new Uint8Array(outLen);
  for (let i = 0; i < outLen; i++) {
    out[i] = Number((h[i >> 3] >> BigInt((i & 7) * 8)) & 0xffn);
  }
  return out;
}

function ss58Checksum(payload) {
  const prefix = new TextEncoder().encode('SS58PRE');
  const input = new Uint8Array(prefix.length + payload.length);
  input.set(prefix);
  input.set(payload, prefix.length);
  return blake2b(input, 64).subarray(0, 2);
}

// Returns the 32-byte account id, or null for anything that is not a
// Flop testnet (SS58 prefix 42) address with a valid checksum.
function ss58Decode(address) {
  if (typeof address !== 'string' || address.length < 32 ||
      address.length > 64) return null;
  const decoded = base58Decode(address.trim());
  if (!decoded || decoded.length !== 35) return null;
  if (decoded[0] !== SS58_PREFIX) return null;
  const payload = decoded.subarray(0, 33);
  const check = ss58Checksum(payload);
  if (check[0] !== decoded[33] || check[1] !== decoded[34]) return null;
  return decoded.slice(1, 33);
}

function bytesToHex(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) {
    s += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
  }
  return s;
}

function hexToBytes(hex) {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.substr(i * 2, 2), 16);
  }
  return out;
}

/* ---------------- upstream calls ---------------- */

function operatorUrl(envName, fallback) {
  const override = process.env[envName];
  if (override) {
    try {
      const url = new URL(override);
      // Operator configuration only, never request input. HTTPS, or plain
      // HTTP to a loopback mock while developing.
      if ((url.protocol === 'https:' ||
           (url.protocol === 'http:' &&
            (url.hostname === 'localhost' || url.hostname === '127.0.0.1'))) &&
          !url.username && !url.password) {
        return url.toString().replace(/\/+$/, '');
      }
    } catch (e) { /* fall through to the official endpoint */ }
  }
  return fallback;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithTimeout(url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, Object.assign({}, init, {
      signal: controller.signal,
      redirect: 'error',
    }));
  } finally {
    clearTimeout(timer);
  }
}

// Normalize a faucet status answer to the page's saved-status shape.
function normalizeFaucetStatus(httpStatus, data, retryAfterHeader) {
  const body = (data && typeof data === 'object') ? data : {};
  const details = (body.details && typeof body.details === 'object')
    ? body.details : {};
  const reason = typeof body.reason === 'string' ? body.reason : '';
  const statusText = typeof body.status === 'string' ? body.status : '';
  const retryAfter = Number.isFinite(Number(body.retryAfterSeconds))
    ? Number(body.retryAfterSeconds)
    : (/^\d+$/.test(String(retryAfterHeader || ''))
        ? Number(retryAfterHeader) : null);
  let nextEligibleAt = null;
  for (const v of [body.nextEligibleAt, details.nextEligibleAt,
                   body.nextFreeAt, details.nextFreeAt]) {
    if (!nextEligibleAt && typeof v === 'string' &&
        Number.isFinite(Date.parse(v))) {
      nextEligibleAt = v;
    }
  }
  const out = {
    status: 'unknown',
    reason,
    error: typeof body.error === 'string' ? body.error.slice(0, 240) : '',
    amount: (typeof body.amount === 'number' && Number.isFinite(body.amount))
      ? body.amount
      : (/^\d+(\.\d+)?$/.test(String(body.amount || ''))
          ? String(body.amount) : null),
    txHash: /^0x[0-9a-fA-F]{64}$/.test(String(body.txHash || ''))
      ? String(body.txHash) : null,
    nextEligibleAt,
    retryAfterSeconds: retryAfter,
  };
  if (statusText === 'included' || statusText === 'finalized' ||
      body.success === true) {
    out.status = 'landed';
  } else if (reason === 'transfer_failed' ||
             statusText === 'transfer_failed' || statusText === 'failed') {
    out.status = 'failed';
  } else if (reason === 'agent_daily_cap' || reason === 'ip_cooldown' ||
             reason === 'daily_cap') {
    out.status = 'cooldown';
  } else if (statusText === 'pending' || statusText === 'queued' ||
             statusText === 'processing' || httpStatus === 202) {
    out.status = 'pending';
  } else if (httpStatus === 401 || httpStatus === 403 || httpStatus === 404) {
    out.reason = 'receipt_rejected';
  } else if (httpStatus === 429 || httpStatus === 503) {
    out.status = 'pending';
  } else if (reason) {
    out.status = 'failed';
  }
  return out;
}

async function faucetClaimStatus(receipt) {
  const url = operatorUrl('FLOP_FAUCET_URL', DEFAULT_FAUCET_URL) +
    '/v1/testnet/agent-claims/status';
  try {
    const res = await fetchWithTimeout(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: 'Bearer ' + receipt,
      },
    }, FAUCET_TIMEOUT_MS);
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { /* normalized below */ }
    return normalizeFaucetStatus(
      res.status, data, res.headers.get('retry-after'));
  } catch (e) {
    return {
      status: 'unknown', reason: 'status_unavailable', error: '',
      amount: null, txHash: null, nextEligibleAt: null,
      retryAfterSeconds: null,
    };
  }
}

async function rpcCall(method, params) {
  let lastError = null;
  for (let attempt = 0; attempt < RPC_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(500);
    try {
      const res = await fetchWithTimeout(
        operatorUrl('FLOP_CLAIM_RPC_URL', DEFAULT_RPC_URL), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        }, RPC_TIMEOUT_MS);
      if (res.status === 429 || res.status >= 500) {
        try { if (res.body) await res.body.cancel(); } catch (e) {}
        throw new Error('rpc_http_' + res.status);
      }
      if (!res.ok) throw new Error('rpc_unavailable');
      const json = await res.json();
      if (!json || json.error || !('result' in json)) {
        throw new Error('rpc_unavailable');
      }
      return json.result;
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error('rpc_unavailable');
}

// Live free/reserved balance for the account, or nulls when the chain
// cannot be read or answers for a different genesis. An AccountInfo
// value is nonce/consumers/providers/sufficients (4 x u32), then
// free/reserved/frozen/flags (4 x u128 little-endian); a missing value
// is an empty account.
async function readBalance(accountId) {
  try {
    const genesis = await rpcCall('chain_getBlockHash', [0]);
    if (genesis !== FLOP_GENESIS) return null;
    const storageKey = '0x' + SYSTEM_ACCOUNT_PREFIX +
      bytesToHex(blake2b(accountId, 16)) + bytesToHex(accountId);
    const value = await rpcCall('state_getStorage', [storageKey]);
    if (value === null || value === undefined || value === '0x') {
      return { free: 0n, reserved: 0n };
    }
    if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value) ||
        value.length % 2 !== 0) {
      return null;
    }
    const bytes = hexToBytes(value);
    if (bytes.length < 48) return null;
    const u128le = (offset) => {
      let n = 0n;
      for (let i = 15; i >= 0; i--) {
        n = (n << 8n) | BigInt(bytes[offset + i] || 0);
      }
      return n;
    };
    return { free: u128le(16), reserved: u128le(32) };
  } catch (e) {
    return null;
  }
}

/* ---------------- the check ---------------- */

// Concurrent identical checks (same address, nonce, and receipt, e.g.
// two tabs) share one upstream check instead of multiplying the load.
// Results are not cached beyond the in-flight check, so a later call
// always re-reads the faucet and the chain. The receipt itself is never
// a map key or stored anywhere; only its hash identifies the check
// while it runs.
const inFlightChecks = new Map();

async function checkClaim(address, accountId, nonce, baselineFree, receipt) {
  const [faucet, balance] = await Promise.all([
    receipt ? faucetClaimStatus(receipt) : Promise.resolve(null),
    readBalance(accountId),
  ]);
  const balanceFreeRaw = balance ? balance.free.toString() : null;
  const balanceReservedRaw = balance ? balance.reserved.toString() : null;
  let deltaRaw = null;
  let landedByBalance = false;
  if (balance && baselineFree !== null) {
    const delta = balance.free - baselineFree;
    deltaRaw = delta.toString();
    landedByBalance = delta >= MIN_GRANT_RAW;
  }

  let status;
  let reason = '';
  let error = '';
  let amount = null;
  let txHash = null;
  let nextEligibleAt = null;
  let retryAfterSeconds = null;
  let evidence = 'balance';
  if (faucet && faucet.status !== 'unknown') {
    status = faucet.status;
    reason = faucet.reason;
    error = faucet.error;
    amount = faucet.amount;
    txHash = faucet.txHash;
    nextEligibleAt = faucet.nextEligibleAt;
    retryAfterSeconds = faucet.retryAfterSeconds;
    evidence = 'faucet_receipt';
  } else if (landedByBalance) {
    status = 'landed';
  } else if (faucet) {
    // The receipt did not answer (rejected or unreachable) and the
    // balance has not risen: outcome still unconfirmed, same nonce is
    // re-checked by the page, never replaced.
    status = 'unknown';
    reason = faucet.reason || 'status_unavailable';
    error = faucet.error;
    evidence = 'faucet_receipt';
  } else {
    status = 'pending';
    reason = 'balance_check';
  }

  return {
    relay: true,
    ok: true,
    address,
    nonce,
    status,
    reason,
    error,
    amount,
    txHash,
    nextEligibleAt,
    retryAfterSeconds,
    balanceFreeRaw,
    balanceReservedRaw,
    deltaRaw,
    evidence,
    checkedAt: new Date().toISOString(),
  };
}

export default async function handler(req, res) {
  const origin = corsOrigin(req);
  if (!origin) {
    sendJson(res, 403, { relay: true, ok: false, error: 'origin_not_allowed' });
    return;
  }
  setCors(res, origin);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { relay: true, ok: false, error: 'method_not_allowed' });
    return;
  }

  let body = req.body;
  if (typeof body === 'string') {
    if (body.length > 4096) {
      sendJson(res, 413, { relay: true, ok: false, error: 'body_too_large' });
      return;
    }
    try { body = JSON.parse(body); } catch (e) { body = null; }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    sendJson(res, 400, { relay: true, ok: false, error: 'bad_request' });
    return;
  }
  // Only the public address, claim nonce, and pre-claim balance may be
  // sent in the body. Anything else (a key, password, wallet file, or
  // signature must never reach this relay) is refused outright.
  for (const name of Object.keys(body)) {
    if (name !== 'address' && name !== 'nonce' && name !== 'baselineFree') {
      sendJson(res, 400, { relay: true, ok: false, error: 'bad_request' });
      return;
    }
  }
  const address = typeof body.address === 'string' ? body.address.trim() : '';
  const accountId = address ? ss58Decode(address) : null;
  if (!accountId) {
    sendJson(res, 400, { relay: true, ok: false, error: 'invalid_address' });
    return;
  }
  const nonce = typeof body.nonce === 'number' &&
      Number.isSafeInteger(body.nonce)
    ? String(body.nonce) : body.nonce;
  if (typeof nonce !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(nonce)) {
    sendJson(res, 400, { relay: true, ok: false, error: 'invalid_nonce' });
    return;
  }
  let baselineFree = null;
  if (body.baselineFree !== undefined && body.baselineFree !== null) {
    if (!/^\d+$/.test(String(body.baselineFree))) {
      sendJson(res, 400,
        { relay: true, ok: false, error: 'invalid_baseline' });
      return;
    }
    baselineFree = BigInt(String(body.baselineFree));
  }
  let receipt = null;
  const authorization = req.headers.authorization;
  if (authorization !== undefined) {
    const match = typeof authorization === 'string'
      ? authorization.match(/^Bearer ([A-Za-z0-9._~+/=-]{8,512})$/)
      : null;
    if (!match) {
      sendJson(res, 400, { relay: true, ok: false, error: 'invalid_receipt' });
      return;
    }
    receipt = match[1];
  }

  try {
    const checkKey = createHash('sha256')
      .update(address + '|' + nonce + '|' + (receipt || '') + '|' +
        (baselineFree === null ? '' : baselineFree.toString()))
      .digest('hex');
    let check = inFlightChecks.get(checkKey);
    if (!check) {
      check = checkClaim(address, accountId, nonce, baselineFree, receipt);
      inFlightChecks.set(checkKey, check);
      const clear = () => {
        if (inFlightChecks.get(checkKey) === check) {
          inFlightChecks.delete(checkKey);
        }
      };
      check.then(clear, clear);
    }
    const result = await check;
    sendJson(res, 200, result);
  } catch (e) {
    sendJson(res, 502, { relay: true, ok: false, error: 'claim_check_unavailable' });
  }
}
