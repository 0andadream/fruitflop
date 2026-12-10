// FruitFLOP reclaim scan relay (Vercel serverless function: /api/reclaim-scan).
//
// Why this exists: the Reclaim escrow check used to run from the phone,
// opening websocket RPC connections to Flop testnet. On mobile data those
// sockets drop (1006 Abnormal Closure) and the official RPC connect times
// out, so all 7 browser attempts could fail and stuck escrow could not
// even be checked. This relay does that read-only on-chain query
// server-side instead, over the official HTTPS RPC from a stable
// connection, and returns each pending channel's id, miner, escrow,
// state, and deadline (expiry) block.
//
// Which channels it queries: the phone sends its public wallet address
// plus the public channel ids it already tracks for that wallet (recorded
// on the phone before escrow, and shown in Session History). A scan of
// the whole ComputeChannel.Channels map cannot be the relay's job: the
// map held over 300,000 channels when this was measured on 2026-12-09,
// with no by-agent index, so reading every value takes well over a
// serverless timeout and hundreds of megabytes from the RPC — a live
// full-map scan timed out at 100s. Querying the tracked ids is a handful
// of storage reads and answers in seconds. Untracked-channel discovery
// stays with the page's direct-RPC backup scan, used only if this relay
// is unavailable or the phone tracks no channels.
//
// The wallet key, keystore password, and wallet file never leave the
// browser — only the public address and public channel ids are sent —
// and this function cannot sign anything: the refund extrinsic itself is
// still built and submitted in the browser with the user's unlocked
// wallet, after the browser re-checks the channel on-chain.
//
// It is deliberately not an open proxy:
//   - CORS only for https://www.fruitflop.fun, https://fruitflop.fun and https://fruitflop.vercel.app (plus same-host requests,
//     so Vercel preview deployments work with their own relay).
//   - GET only, one public SS58 address (network prefix 42, checksum
//     verified) and up to 100 public channel ids; any other query
//     parameter is refused.
//   - It only ever talks to the official Flop testnet HTTPS RPC (or an
//     operator-set FLOP_RECLAIM_RPC_URL), pins the testnet genesis hash,
//     and only reads those channels, the finalized head, and genesis.
//   - No dependencies and no package install: raw JSON-RPC plus the fixed
//     SCALE layout of a Channel value (see decodeChannel), the same way
//     api/miner-relay.js needs nothing but the runtime's fetch.

export const config = {
  maxDuration: 120,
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
// Pinned Flop testnet genesis; a different chain's answer is never trusted.
const FLOP_GENESIS =
  '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
// twox128("ComputeChannel") + twox128("Channels"). Each key after this
// prefix is Blake2_128Concat(channelId): a 16-byte hash, then the 32-byte
// channel id itself, so the id is the key's last 32 bytes.
const CHANNELS_PREFIX =
  '0x130ba67ef498736437f36679a246a7547759ccc18de172078306ca5973251a7b';
const SS58_PREFIX = 42;
// Chain constants, read from runtime metadata (Babe.ExpectedBlockTime and
// ComputeChannel.AckWindow). The browser only uses them to estimate the
// wait until a deadline; eligibility is decided by block numbers, and the
// browser re-checks the channel before submitting any refund.
const BLOCK_TIME_MS = 1000;
const ACK_WINDOW_BLOCKS = 600;

const MAX_CHANNEL_IDS = 100;
const RPC_TIMEOUT_MS = 20000;
const RPC_ATTEMPTS = 3;
const SCAN_DEADLINE_MS = 60000;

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
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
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
   Only what the scan needs: decode the requested public address to its
   32-byte account id (checksum verified), and encode each found channel's
   miner account id back to its public address. */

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

/* ---------------- HTTPS JSON-RPC ---------------- */

function rpcUrl() {
  const override = process.env.FLOP_RECLAIM_RPC_URL;
  if (override) {
    try {
      const url = new URL(override);
      // Operator configuration only, never request input. HTTPS, or plain
      // HTTP to a loopback mock while developing.
      if ((url.protocol === 'https:' ||
           (url.protocol === 'http:' &&
            (url.hostname === 'localhost' || url.hostname === '127.0.0.1'))) &&
          !url.username && !url.password) {
        return url.toString();
      }
    } catch (e) { /* fall through to the official RPC */ }
  }
  return DEFAULT_RPC_URL;
}

class RelayError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// One JSON-RPC call over HTTPS, retried on the failures a flaky RPC
// actually produces (timeout, dropped fetch, 429/5xx). A JSON-RPC error
// answer is a real answer and is not retried, except a generic internal
// error. Everything is bounded by the scan deadline.
async function rpcCall(method, params, deadlineAt) {
  let lastError = null;
  for (let attempt = 0; attempt < RPC_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(500 * attempt * attempt);
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) throw new RelayError('rpc_timeout', 504);
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      Math.min(RPC_TIMEOUT_MS, remaining));
    try {
      const res = await fetch(rpcUrl(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: controller.signal,
        redirect: 'error',
      });
      if (res.status === 429 || res.status >= 500) {
        try { if (res.body) await res.body.cancel(); } catch (e) {}
        throw new Error('rpc_http_' + res.status);
      }
      if (!res.ok) throw new RelayError('rpc_unavailable', 502);
      const json = await res.json();
      if (json && json.error) {
        const code = json.error.code;
        if (code === -32603) throw new Error('rpc_internal_error');
        throw new RelayError('rpc_unavailable', 502);
      }
      if (!json || !('result' in json)) {
        throw new RelayError('rpc_unavailable', 502);
      }
      return json.result;
    } catch (e) {
      if (e instanceof RelayError) throw e;
      lastError = e;
    } finally {
      clearTimeout(timer);
    }
  }
  if (Date.now() >= deadlineAt) throw new RelayError('rpc_timeout', 504);
  throw new RelayError(
    lastError && lastError.name === 'AbortError'
      ? 'rpc_timeout' : 'rpc_unavailable',
    lastError && lastError.name === 'AbortError' ? 504 : 502);
}

/* ---------------- channel decoding ----------------
   A Channels value is the SCALE encoding of the pallet's Channel struct
   (runtime metadata type "pallet_compute_channel::Channel"):
     agent          AccountId32   offset 0,   32 bytes
     miner          AccountId32   offset 32,  32 bytes
     model_hash     H256          offset 64
     measured_root  H256          offset 96
     precision      enum          offset 128, 1 byte
     enclave_key    [u8; 32]      offset 129
     agent_key      [u8; 32]      offset 161
     escrow         u128          offset 193, 16 bytes little-endian
     sla            { max_turns u32, max_duration u32, reattest_every u32 }
                                  offset 209
     nonce          u64           offset 221
     opened_at      u32           offset 229
     last_attested_at u32         offset 233
     state          enum          offset 237, 1 byte:
       0 Open
       1 Settling   { final_root H256, claimed_gn u128, challenge_end u32 }
       2 Closed
       3 PendingAck { ack_deadline u32 }
     transcript_ref / weights_pin / locked_compute_consumed follow and are
     not needed for a refund decision.
   Only the fields a reclaim decision needs are read, at those offsets. A
   value for this wallet that is too short or carries an unreadable state
   fails the whole scan (the page then falls back to its direct scan)
   rather than silently reporting "nothing stuck". */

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

// Decodes one channel value known to belong to the requested wallet.
// Returns the pending-channel record, or null when the channel is Closed.
function decodeChannel(channelId, valueHex, address, currentBlock) {
  if (typeof valueHex !== 'string' || !/^0x[0-9a-fA-F]*$/.test(valueHex) ||
      valueHex.length % 2 !== 0) {
    throw new RelayError('scan_incomplete', 502);
  }
  const bytes = hexToBytes(valueHex);
  if (bytes.length < 238) throw new RelayError('scan_incomplete', 502);
  const miner = ss58Encode(bytes.subarray(32, 64));
  const escrow = readU128LE(bytes, 193).toString();
  const maxDuration = readU32LE(bytes, 213);
  const openedAt = readU32LE(bytes, 229);
  const stateByte = bytes[237];
  let state;
  let action = null;
  let deadlineBlock = null;
  let ackDeadline = null;
  let challengeEnd = null;
  if (stateByte === 0) {
    state = 'Open';
    action = 'timeout';
    deadlineBlock = openedAt + maxDuration;
  } else if (stateByte === 1) {
    if (bytes.length < 290) throw new RelayError('scan_incomplete', 502);
    state = 'Settling';
    action = 'finalize';
    challengeEnd = readU32LE(bytes, 286);
    deadlineBlock = challengeEnd;
  } else if (stateByte === 2) {
    return null; // Closed: nothing locked, never reported as pending
  } else if (stateByte === 3) {
    if (bytes.length < 242) throw new RelayError('scan_incomplete', 502);
    state = 'PendingAck';
    action = 'expireForceOpen';
    ackDeadline = readU32LE(bytes, 238);
    // A zero ack deadline is unset, not block 0. Using it raw would mark
    // every PendingAck channel eligible and the page would submit
    // expireForceOpen too early (BadState, and the fee is still burned).
    if (!ackDeadline) ackDeadline = openedAt + ACK_WINDOW_BLOCKS;
    deadlineBlock = ackDeadline;
  } else {
    // A state this relay does not know: report it as tracked-but-unknown
    // (no action, no deadline) instead of dropping locked escrow.
    state = 'Unknown';
  }
  return {
    channelId,
    agent: address,
    miner,
    escrow,
    state,
    openedAt,
    maxDuration,
    ackDeadline,
    challengeEnd,
    deadlineBlock,
    expiryBlock: deadlineBlock,
    action,
    eligible: deadlineBlock !== null && currentBlock > deadlineBlock,
  };
}

/* ---------------- the query ---------------- */

// Concurrent identical queries (same wallet and channel ids, e.g. two
// tabs) share one upstream query instead of multiplying the load on the
// RPC. Results are not cached beyond the in-flight query, so a later tap
// always re-reads the chain.
const inFlightScans = new Map();

// Storage key for one channel: the map prefix plus Blake2_128Concat of
// the channel id (a 16-byte Blake2b hash, then the id itself).
function channelStorageKey(channelId) {
  const idBytes = hexToBytes(channelId);
  return CHANNELS_PREFIX + bytesToHex(blake2b(idBytes, 16)) +
    channelId.slice(2);
}

async function queryPendingChannels(address, accountId, channelIds) {
  const deadlineAt = Date.now() + SCAN_DEADLINE_MS;
  const agentHex = bytesToHex(accountId);

  const genesis = await rpcCall('chain_getBlockHash', [0], deadlineAt);
  if (genesis !== FLOP_GENESIS) {
    throw new RelayError('rpc_wrong_chain', 502);
  }
  const finalizedHead = await rpcCall('chain_getFinalizedHead', [], deadlineAt);
  if (typeof finalizedHead !== 'string' ||
      !/^0x[0-9a-fA-F]{64}$/.test(finalizedHead)) {
    throw new RelayError('rpc_unavailable', 502);
  }
  const header = await rpcCall('chain_getHeader', [finalizedHead], deadlineAt);
  const currentBlock = header && typeof header.number === 'string'
    ? parseInt(header.number, 16) : NaN;
  if (!Number.isSafeInteger(currentBlock) || currentBlock < 0) {
    throw new RelayError('rpc_unavailable', 502);
  }

  // One batched storage read for every tracked channel, at the latest
  // state (no block hash), matching the browser check it replaces;
  // eligibility uses the finalized block above, and the browser
  // re-checks each channel before submitting a refund.
  const keys = channelIds.map(channelStorageKey);
  const result = await rpcCall('state_queryStorageAt', [keys], deadlineAt);
  const changes = result && result[0] && result[0].changes;
  if (!Array.isArray(changes)) {
    throw new RelayError('rpc_unavailable', 502);
  }
  const valueByKey = new Map();
  for (const change of changes) {
    if (Array.isArray(change) && change.length >= 2 &&
        typeof change[0] === 'string') {
      valueByKey.set(change[0].toLowerCase(), change[1]);
    }
  }

  const pending = [];
  const checked = [];
  for (let i = 0; i < channelIds.length; i++) {
    const channelId = channelIds[i];
    const value = valueByKey.get(keys[i].toLowerCase());
    if (value === null || value === undefined) {
      checked.push({ channelId, state: 'Missing' });
      continue;
    }
    if (typeof value !== 'string' || value.length < 66) {
      throw new RelayError('scan_incomplete', 502);
    }
    // The agent account id is the value's first 32 bytes.
    if (value.slice(2, 66).toLowerCase() !== agentHex) {
      checked.push({ channelId, state: 'NotAgent' });
      continue;
    }
    const channel = decodeChannel(channelId, value, address, currentBlock);
    if (!channel) {
      checked.push({ channelId, state: 'Closed' });
      continue;
    }
    checked.push({ channelId, state: channel.state });
    pending.push(channel);
  }

  pending.sort((a, b) => {
    const da = a.deadlineBlock === null ? Infinity : a.deadlineBlock;
    const db = b.deadlineBlock === null ? Infinity : b.deadlineBlock;
    if (da !== db) return da - db;
    return a.channelId < b.channelId ? -1 : 1;
  });

  return {
    relay: true,
    ok: true,
    address,
    genesis: FLOP_GENESIS,
    currentBlock,
    finalizedHead,
    blockTimeMs: BLOCK_TIME_MS,
    ackWindowBlocks: ACK_WINDOW_BLOCKS,
    scannedChannels: channelIds.length,
    checked,
    channels: pending,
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
  if (req.method !== 'GET') {
    sendJson(res, 405, { relay: true, ok: false, error: 'method_not_allowed' });
    return;
  }

  let params;
  try {
    params = new URL(req.url, 'https://relay.invalid').searchParams;
  } catch (e) {
    sendJson(res, 400, { relay: true, ok: false, error: 'bad_request' });
    return;
  }
  // Only the public address and public channel ids may be sent. Anything
  // else (a key, password, or wallet file must never reach this relay)
  // is refused outright.
  for (const name of params.keys()) {
    if (name !== 'address' && name !== 'channels') {
      sendJson(res, 400, { relay: true, ok: false, error: 'bad_request' });
      return;
    }
  }
  const address = params.get('address');
  const accountId = address ? ss58Decode(address) : null;
  if (!accountId) {
    sendJson(res, 400, { relay: true, ok: false, error: 'invalid_address' });
    return;
  }
  const rawChannels = params.get('channels');
  const channelIds = [];
  const seen = new Set();
  if (rawChannels) {
    for (const part of rawChannels.split(',')) {
      const channelId = part.trim().toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(channelId)) {
        sendJson(res, 400,
          { relay: true, ok: false, error: 'invalid_channel_id' });
        return;
      }
      if (!seen.has(channelId)) {
        seen.add(channelId);
        channelIds.push(channelId);
      }
    }
  }
  if (!channelIds.length) {
    // No tracked ids: this relay cannot discover untracked channels (the
    // full Channels map is far too large to scan, see the header), so the
    // page falls back to its direct-RPC discovery scan.
    sendJson(res, 422,
      { relay: true, ok: false, error: 'channel_ids_required' });
    return;
  }
  if (channelIds.length > MAX_CHANNEL_IDS) {
    sendJson(res, 400, { relay: true, ok: false, error: 'too_many_channels' });
    return;
  }

  try {
    const scanKey = address + '|' + channelIds.join(',');
    let scan = inFlightScans.get(scanKey);
    if (!scan) {
      scan = queryPendingChannels(address, accountId, channelIds);
      inFlightScans.set(scanKey, scan);
      const clear = () => {
        if (inFlightScans.get(scanKey) === scan) {
          inFlightScans.delete(scanKey);
        }
      };
      scan.then(clear, clear);
    }
    const result = await scan;
    sendJson(res, 200, result);
  } catch (e) {
    if (e instanceof RelayError) {
      sendJson(res, e.status, { relay: true, ok: false, error: e.code });
    } else {
      sendJson(res, 502, { relay: true, ok: false, error: 'rpc_unavailable' });
    }
  }
}
