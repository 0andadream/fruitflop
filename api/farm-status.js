// FruitFLOP farm session status check (Vercel serverless function:
// /api/farm-status).
//
// Why this exists: a Farm session used to be watched by the phone itself,
// so the user had to leave the screen on to learn whether the miner
// settled, and a stuck channel's refund deadline was only noticed while
// the tab stayed open. The escrow / session signing still happens in the
// browser with the user's unlocked wallet (the key and keystore password
// never leave the phone), but once the channel is opened the page saves
// a public tracker on the phone — public address, channel id, miner,
// escrow, batch size, start time — and this function is the server-side
// outcome check: given that public tracker it reads the channel's
// on-chain state, the account balance, and the public voucher total from
// Flop testnet, then returns pending / settled / stuck / refunded /
// failed, whether the escrow is refundable now, and when the refund
// opens if it is not. The page calls it when the user comes back (and
// on a timer while they stay), so the phone does not need to stay open
// to know the outcome.
//
// What this function cannot do: sign. It holds no key and never receives
// one, so it cannot settle a session cooperatively, finalize, or submit
// a refund (expireForceOpen / timeout). A stuck channel is reported as
// refundable once its on-chain deadline passes; the refund itself is
// signed in the browser with the user's wallet when they come back and
// tap Reclaim escrow. Nothing is auto-submitted from the server.
//
// There is no server-side database to keep session state in, so the
// durable tracking is the channel on-chain plus the public tracker saved
// on the phone; this function re-checks the chain live on every call,
// the same way /api/claim-status re-checks a saved claim.
//
// It is deliberately not an open proxy:
//   - CORS only for https://www.fruitflop.fun, https://fruitflop.fun and https://fruitflop.vercel.app (plus same-host
//     requests, so Vercel preview deployments work with their own relay).
//   - POST only, one public SS58 address (network prefix 42, checksum
//     verified), one public channel id, and the public tracker fields
//     below; any other field is refused.
//   - It only ever talks to the official Flop testnet HTTPS RPC and the
//     public voucher lookup the page already uses (or operator-set
//     overrides), pins the testnet genesis hash, and only reads that one
//     channel and that one account.
//   - No dependencies and no package install: raw fetch plus the fixed
//     SCALE layouts of a Channel and an AccountInfo value, the same way
//     api/reclaim-scan.js and api/claim-status.js need nothing but the
//     runtime's fetch.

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
const DEFAULT_RPC_URL = 'https://testnet.flop.network';
const DEFAULT_LOOKUP_URL = 'https://live.138-201-203-184.sslip.io/api/lookup';
// Pinned Flop testnet genesis; a different chain's answer is never trusted.
const FLOP_GENESIS =
  '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
// twox128("ComputeChannel") + twox128("Channels"). Each key after this
// prefix is Blake2_128Concat(channelId): a 16-byte hash, then the 32-byte
// channel id itself.
const CHANNELS_PREFIX =
  '130ba67ef498736437f36679a246a7547759ccc18de172078306ca5973251a7b';
// twox128("System") + twox128("Account"), same layout as claim-status.
const SYSTEM_ACCOUNT_PREFIX =
  '26aa394eea5630e07c48ae0c9558cef7b99d880ec681799c0cf30e8886371da9';
const SS58_PREFIX = 42;
// Chain constants, read from runtime metadata (Babe.ExpectedBlockTime and
// ComputeChannel.AckWindow). Only used to estimate when a refund opens;
// eligibility is decided by block numbers.
const BLOCK_TIME_MS = 1000;
const ACK_WINDOW_BLOCKS = 600;
// A channel id is recorded on the phone before the open is submitted, so
// a just-triggered session may not be on-chain yet. Missing within this
// window is still pending, not failed.
const MISSING_GRACE_MS = 15 * 60 * 1000;
const FLOP_ONE = 1000000000000000000n;

const RPC_TIMEOUT_MS = 10000;
const RPC_ATTEMPTS = 2;
const LOOKUP_TIMEOUT_MS = 8000;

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
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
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
   Only what the check needs: decode the requested public addresses to
   their 32-byte account ids (checksum verified), and encode the
   channel's miner account id back to its public address. */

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

function base58Encode(bytes) {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const digits = [0];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) { digits.push(carry % 58); carry = (carry / 58) | 0; }
  }
  let out = '';
  for (let z = 0; z < zeros; z++) out += '1';
  if (bytes.length !== zeros) {
    for (let k = digits.length - 1; k >= 0; k--) out += B58_ALPHABET[digits[k]];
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

function ss58Encode(accountId) {
  const payload = new Uint8Array(33);
  payload[0] = SS58_PREFIX;
  payload.set(accountId, 1);
  const check = ss58Checksum(payload);
  const full = new Uint8Array(35);
  full.set(payload);
  full[33] = check[0];
  full[34] = check[1];
  return base58Encode(full);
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

async function rpcCall(method, params) {
  let lastError = null;
  for (let attempt = 0; attempt < RPC_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(500);
    try {
      const res = await fetchWithTimeout(
        operatorUrl('FLOP_FARM_RPC_URL', DEFAULT_RPC_URL), {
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

// Public voucher total for the address, or null when the lookup cannot
// answer. A display aid only: the channel state decides the status, and
// a settled session's vouchers earned fall back to its escrow.
async function fetchVoucherTotal(address) {
  try {
    const url = operatorUrl('FLOP_VOUCHER_LOOKUP_URL', DEFAULT_LOOKUP_URL) +
      '?address=' + encodeURIComponent(address);
    const res = await fetchWithTimeout(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    }, LOOKUP_TIMEOUT_MS);
    if (!res.ok) return null;
    const data = await res.json();
    const total = data && data.vouchers ? Number(data.vouchers.agent) : NaN;
    return Number.isFinite(total) && total >= 0 ? total : null;
  } catch (e) {
    return null;
  }
}

/* ---------------- channel decoding ----------------
   A Channels value is the SCALE encoding of the pallet's Channel struct;
   offsets are the same fixed layout api/reclaim-scan.js decodes:
     agent 0 (32B), miner 32 (32B), escrow 193 (u128 LE),
     sla.max_duration 213 (u32), opened_at 229 (u32), state 237 (1B):
       0 Open, 1 Settling { final_root, claimed_gn, challenge_end 286 },
       2 Closed, 3 PendingAck { ack_deadline 238 }.
   Only the fields a status decision needs are read, at those offsets. */

function readU32LE(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) |
          (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

function readU128LE(bytes, offset) {
  let value = 0n;
  for (let i = 15; i >= 0; i--) {
    value = (value << 8n) | BigInt(bytes[offset + i]);
  }
  return value;
}

// Decodes one channel value. Returns null for a value too short or
// malformed to trust (the check then fails rather than guessing).
function decodeChannel(valueHex) {
  if (typeof valueHex !== 'string' || !/^0x[0-9a-fA-F]*$/.test(valueHex) ||
      valueHex.length % 2 !== 0) {
    return null;
  }
  const bytes = hexToBytes(valueHex);
  if (bytes.length < 238) return null;
  const openedAt = readU32LE(bytes, 229);
  const maxDuration = readU32LE(bytes, 213);
  const stateByte = bytes[237];
  let state;
  let action = null;
  let deadlineBlock = null;
  if (stateByte === 0) {
    state = 'Open';
    action = 'timeout';
    deadlineBlock = openedAt + maxDuration;
  } else if (stateByte === 1) {
    if (bytes.length < 290) return null;
    state = 'Settling';
    action = 'finalize';
    deadlineBlock = readU32LE(bytes, 286);
  } else if (stateByte === 2) {
    state = 'Closed';
  } else if (stateByte === 3) {
    if (bytes.length < 242) return null;
    state = 'PendingAck';
    action = 'expireForceOpen';
    deadlineBlock = readU32LE(bytes, 238);
    // A zero ack deadline is not a real deadline; fall back to the
    // chain's ack window from opened_at, as the page does.
    if (!deadlineBlock) deadlineBlock = openedAt + ACK_WINDOW_BLOCKS;
  } else {
    state = 'Unknown';
  }
  return {
    agentHex: bytesToHex(bytes.subarray(0, 32)),
    miner: ss58Encode(bytes.subarray(32, 64)),
    escrow: readU128LE(bytes, 193),
    state,
    action,
    openedAt,
    maxDuration,
    deadlineBlock,
  };
}

// Live free/reserved balance for the account, or nulls when unreadable.
// AccountInfo: 4 x u32, then free/reserved/frozen/flags (4 x u128 LE);
// a missing value is an empty account.
function decodeBalance(value) {
  if (value === null || value === undefined || value === '0x') {
    return { free: 0n, reserved: 0n };
  }
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value) ||
      value.length % 2 !== 0) {
    return null;
  }
  const bytes = hexToBytes(value);
  if (bytes.length < 48) return null;
  return { free: readU128LE(bytes, 16), reserved: readU128LE(bytes, 32) };
}

function escrowFlopNumber(escrowRaw) {
  if (escrowRaw === null || escrowRaw === undefined) return null;
  const whole = escrowRaw / FLOP_ONE;
  const frac = escrowRaw % FLOP_ONE;
  return Number(whole) + Number(frac) / 1e18;
}

function round6(n) {
  return Math.round(n * 1000000) / 1000000;
}

/* ---------------- the check ---------------- */

// Concurrent identical checks (same tracker, e.g. two tabs) share one
// upstream check instead of multiplying the load. Results are not
// cached beyond the in-flight check, so a later call always re-reads
// the chain.
const inFlightChecks = new Map();

async function checkFarm(tracker) {
  const accountId = tracker.accountId;
  const agentHex = bytesToHex(accountId);
  const channelKey = '0x' + CHANNELS_PREFIX +
    bytesToHex(blake2b(hexToBytes(tracker.channelId), 16)) +
    tracker.channelId.slice(2);
  const accountKey = '0x' + SYSTEM_ACCOUNT_PREFIX +
    bytesToHex(blake2b(accountId, 16)) + agentHex;

  const genesis = await rpcCall('chain_getBlockHash', [0]);
  if (genesis !== FLOP_GENESIS) throw new Error('rpc_wrong_chain');

  const [finalizedHead, channelValue, balanceValue, voucherTotal] =
    await Promise.all([
      rpcCall('chain_getFinalizedHead', []),
      rpcCall('state_getStorage', [channelKey]),
      // undefined marks a failed balance read; a null result is a real
      // answer (empty account) and decodes to a zero balance below.
      rpcCall('state_getStorage', [accountKey]).catch(() => undefined),
      fetchVoucherTotal(tracker.address),
    ]);
  if (typeof finalizedHead !== 'string' ||
      !/^0x[0-9a-fA-F]{64}$/.test(finalizedHead)) {
    throw new Error('rpc_unavailable');
  }
  const header = await rpcCall('chain_getHeader', [finalizedHead]);
  const currentBlock = header && typeof header.number === 'string'
    ? parseInt(header.number, 16) : NaN;
  if (!Number.isSafeInteger(currentBlock) || currentBlock < 0) {
    throw new Error('rpc_unavailable');
  }
  const balance = balanceValue === undefined
    ? null : decodeBalance(balanceValue);

  const now = Date.now();
  const base = {
    relay: true,
    ok: true,
    address: tracker.address,
    channelId: tracker.channelId,
    status: 'pending',
    reason: '',
    channelState: 'Missing',
    miner: tracker.miner || '',
    escrowRaw: tracker.escrowRaw === null
      ? null : tracker.escrowRaw.toString(),
    currentBlock,
    deadlineBlock: null,
    action: null,
    refundable: false,
    refundOpensAt: null,
    seenOnChain: false,
    balanceFreeRaw: balance ? balance.free.toString() : null,
    balanceReservedRaw: balance ? balance.reserved.toString() : null,
    voucherTotal,
    vouchersEarned: null,
    checkedAt: new Date(now).toISOString(),
  };

  const voucherDelta = (voucherTotal !== null &&
      tracker.baselineVouchers !== null)
    ? voucherTotal - tracker.baselineVouchers : null;
  const escrowFlop = escrowFlopNumber(
    tracker.escrowRaw === null ? null : tracker.escrowRaw);
  // A voucher rise of (about) the escrow since the batch was triggered
  // is a settled session's receipt, even if the channel is already gone
  // from the map.
  const settledByVouchers = voucherDelta !== null && escrowFlop !== null &&
    escrowFlop > 0 && voucherDelta >= escrowFlop * 0.9;

  function settled(escrowRaw) {
    base.status = 'settled';
    const flop = escrowFlopNumber(escrowRaw);
    base.vouchersEarned = (voucherDelta !== null && voucherDelta > 0)
      ? round6(voucherDelta)
      : (flop !== null && flop > 0 ? round6(flop) : null);
    return base;
  }

  if (channelValue === null || channelValue === undefined ||
      channelValue === '0x') {
    // No channel value: never opened, or closed and pruned from the map.
    // A voucher rise of the escrow is a settle's receipt and wins even
    // over a submitted refund: only one batch runs at a time, so that
    // rise during this tracker is this session settling.
    if (settledByVouchers) {
      return settled(tracker.escrowRaw);
    }
    if (tracker.phase === 'reclaim_submitting') {
      // The refund was signed and submitted in the browser, then the
      // user left before it confirmed; the channel being gone is the
      // refund having landed.
      base.status = 'refunded';
      return base;
    }
    if (tracker.seenOnChain) {
      return settled(tracker.escrowRaw);
    }
    if (tracker.startedAt !== null &&
        now - tracker.startedAt < MISSING_GRACE_MS) {
      base.reason = 'channel_not_seen_yet';
      return base; // pending: the open may not have landed yet
    }
    // Never seen on-chain, no vouchers earned, long past the grace
    // window: the open never landed and no escrow is locked.
    base.status = 'failed';
    base.reason = 'channel_never_appeared';
    return base;
  }

  const channel = decodeChannel(channelValue);
  if (!channel) throw new Error('scan_incomplete');
  base.seenOnChain = true;
  base.channelState = channel.state;
  base.miner = channel.miner;
  base.escrowRaw = channel.escrow.toString();
  base.deadlineBlock = channel.deadlineBlock;
  base.action = channel.action;

  if (channel.agentHex !== agentHex) {
    // The tracked id is not this wallet's channel; never judge (or let
    // the page refund) another wallet's escrow from this tracker.
    base.status = 'unknown';
    base.reason = 'channel_not_agent';
    base.refundable = false;
    base.action = null;
    return base;
  }

  if (channel.state === 'Closed') {
    if (settledByVouchers) {
      return settled(channel.escrow);
    }
    if (tracker.phase === 'reclaim_submitting') {
      base.status = 'refunded';
      return base;
    }
    return settled(channel.escrow);
  }

  // Still open (PendingAck / Open / Settling / Unknown): pending while
  // within its on-chain deadline, stuck and refundable once past it.
  // The refund/finalize itself is signed in the browser on return.
  const eligible = channel.deadlineBlock !== null &&
    currentBlock > channel.deadlineBlock && !!channel.action;
  if (eligible) {
    base.status = 'stuck';
    base.refundable = true;
    return base;
  }
  if (channel.deadlineBlock !== null &&
      channel.deadlineBlock > currentBlock) {
    base.refundOpensAt = new Date(
      now + (channel.deadlineBlock - currentBlock) * BLOCK_TIME_MS
    ).toISOString();
  }
  return base;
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
  // Only the public tracker fields may be sent. Anything else (a key,
  // password, wallet file, session seed, or signature must never reach
  // this relay) is refused outright.
  const allowedFields = {
    address: true, channelId: true, miner: true, escrow: true,
    phase: true, seenOnChain: true, baselineVouchers: true,
    startedAt: true,
  };
  for (const name of Object.keys(body)) {
    if (!allowedFields[name]) {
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
  const channelId = typeof body.channelId === 'string'
    ? body.channelId.trim().toLowerCase() : '';
  if (!/^0x[0-9a-f]{64}$/.test(channelId)) {
    sendJson(res, 400, { relay: true, ok: false, error: 'invalid_channel_id' });
    return;
  }
  let miner = '';
  if (body.miner !== undefined && body.miner !== null && body.miner !== '') {
    if (typeof body.miner !== 'string' || !ss58Decode(body.miner.trim())) {
      sendJson(res, 400, { relay: true, ok: false, error: 'invalid_miner' });
      return;
    }
    miner = body.miner.trim();
  }
  let escrowRaw = null;
  if (body.escrow !== undefined && body.escrow !== null && body.escrow !== '') {
    if (!/^\d{1,30}$/.test(String(body.escrow))) {
      sendJson(res, 400, { relay: true, ok: false, error: 'invalid_escrow' });
      return;
    }
    escrowRaw = BigInt(String(body.escrow));
  }
  const phase = body.phase === undefined || body.phase === null
    ? '' : body.phase;
  if (['', 'running', 'pending', 'reclaim_submitting'].indexOf(phase) < 0) {
    sendJson(res, 400, { relay: true, ok: false, error: 'invalid_phase' });
    return;
  }
  if (body.seenOnChain !== undefined &&
      typeof body.seenOnChain !== 'boolean') {
    sendJson(res, 400, { relay: true, ok: false, error: 'invalid_seen' });
    return;
  }
  let baselineVouchers = null;
  if (body.baselineVouchers !== undefined &&
      body.baselineVouchers !== null) {
    const n = Number(body.baselineVouchers);
    if (!Number.isFinite(n) || n < 0 || n > 1e12) {
      sendJson(res, 400,
        { relay: true, ok: false, error: 'invalid_baseline_vouchers' });
      return;
    }
    baselineVouchers = n;
  }
  let startedAt = null;
  if (body.startedAt !== undefined && body.startedAt !== null) {
    const n = Number(body.startedAt);
    if (!Number.isFinite(n) || n <= 0 || n > Date.now() + 86400000) {
      sendJson(res, 400, { relay: true, ok: false, error: 'invalid_started_at' });
      return;
    }
    startedAt = n;
  }

  const tracker = {
    address, accountId, channelId, miner, escrowRaw, phase,
    seenOnChain: body.seenOnChain === true,
    baselineVouchers, startedAt,
  };
  try {
    const checkKey = createHash('sha256')
      .update(JSON.stringify([
        address, channelId, miner,
        escrowRaw === null ? '' : escrowRaw.toString(), phase,
        tracker.seenOnChain, baselineVouchers, startedAt,
      ]))
      .digest('hex');
    let check = inFlightChecks.get(checkKey);
    if (!check) {
      check = checkFarm(tracker);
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
    sendJson(res, 502,
      { relay: true, ok: false, error: 'farm_check_unavailable' });
  }
}
