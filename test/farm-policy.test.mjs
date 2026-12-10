import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

const code = readFileSync(new URL('../lib/farm-policy.js', import.meta.url), 'utf8');
const policy = vm.runInNewContext(code + '\nglobalThis.FruitFlopPolicy;', {});
const {
  classifyClaimHttp, claimAttemptDecision, busyWait, rateLimitWait,
  channelRecoveryPlan, reclaimMaySubmit, readRetryAfterSeconds
} = policy;

const NONCE = '1700000000000';
const now = 1_700_000_000_000;
const zero = () => 0;
const almost = () => 0.999;

function decide(httpStatus, data, header, nonce) {
  const classified = classifyClaimHttp(httpStatus, data, header, now);
  return claimAttemptDecision(classified, {
    nonce: nonce || NONCE, nowMs: now, rng: zero
  });
}

test('503 faucet_busy with queue busy keeps the nonce and waits at least 30s', () => {
  const body = {
    success: false,
    reason: 'faucet_busy',
    action: 'retry_later',
    retryAfterSeconds: 23,
    queue: 'busy',
    error: 'Claim capacity full. This attempt was not forwarded.'
  };
  const d = decide(503, body, '23');
  assert.equal(d.type, 'retry');
  assert.equal(d.phase, 'busy');
  assert.equal(d.nonce, NONCE);
  assert.equal(d.waitSeconds, 30);
  const jittered = claimAttemptDecision(
    classifyClaimHttp(503, body, '23', now),
    { nonce: NONCE, nowMs: now, rng: almost });
  assert.equal(jittered.waitSeconds, 39);
});

test('503 faucet_busy without queue busy signs a higher nonce', () => {
  const d = decide(503, {
    success: false, reason: 'faucet_busy', retry_after_seconds: 23
  }, null);
  assert.equal(d.type, 'retry');
  assert.notEqual(d.nonce, NONCE);
  assert.ok(BigInt(d.nonce) > BigInt(NONCE));
  assert.equal(d.waitSeconds, busyWait(23, zero));
});

test('429 backs off retry_after plus 15s and does not bump the nonce', () => {
  const d = decide(429, {
    success: false, reason: 'rate_limited', retryAfterSeconds: 23
  }, '23');
  assert.equal(d.type, 'retry');
  assert.equal(d.phase, 'rate_limited');
  assert.equal(d.waitSeconds, 38);
  assert.equal(d.nonce, NONCE);
  assert.equal(rateLimitWait(null), 45);
  assert.equal(rateLimitWait(0), 15);
});

test('snake_case retry_after_seconds and Retry-After header are both read', () => {
  assert.equal(readRetryAfterSeconds(
    { retry_after_seconds: 41 }, null, now), 41);
  assert.equal(readRetryAfterSeconds({}, '41', now), 41);
  assert.equal(readRetryAfterSeconds(
    { details: { retryAfterSeconds: 12 } }, null, now), 12);
});

test('HTTP 200 with amount 10 is a grant and stops', () => {
  const d = decide(200, {
    success: true, amount: 10, status: 'finalized',
    txHash: '0x' + 'ab'.repeat(32)
  });
  assert.equal(d.type, 'grant');
  const stringAmount = decide(200, { success: true, amount: '10', status: 'included' });
  assert.equal(stringAmount.type, 'grant');
});

test('a 200 without an amount is not treated as a grant', () => {
  const d = decide(200, { success: true, status: 'included' });
  assert.equal(d.type, 'retry');
  assert.equal(d.phase, 'unknown');
  assert.equal(d.nonce, NONCE);
  assert.ok(d.waitSeconds >= 30);
});

test('ip_cooldown, agent_spend_missing, and a bad password stop', () => {
  assert.equal(decide(429, { reason: 'ip_cooldown', retryAfterSeconds: 86400 }).type, 'stop');
  assert.equal(decide(429, { reason: 'ip_cooldown' }).stopStatus, 'cooldown');
  const spend = decide(403, { reason: 'agent_spend_missing' });
  assert.equal(spend.type, 'stop');
  assert.equal(spend.stopStatus, 'failed');
  assert.equal(decide(403, { reason: 'spend_required' }).type, 'stop');
  const password = claimAttemptDecision({
    success: false, outcome: 'refused', status: 0, reason: '',
    error: 'Unable to decode keystore (wrong password)'
  }, { nonce: NONCE, nowMs: now, rng: zero });
  assert.equal(password.type, 'stop');
  assert.equal(password.reason, 'bad_password');
});

test('a lost response reconciles the same nonce and does not hammer', () => {
  const d = claimAttemptDecision(
    classifyClaimHttp(0, null, null, now),
    { nonce: NONCE, nowMs: now, rng: zero });
  assert.equal(d.type, 'retry');
  assert.equal(d.phase, 'unknown');
  assert.equal(d.nonce, NONCE);
  assert.equal(d.waitSeconds, 30);
});

test('Open past maxDuration uses timeout, not finalize', () => {
  const expired = channelRecoveryPlan('Open', 5000n, 1000n, 1200n, null, null);
  assert.equal(expired.action, 'timeout');
  assert.equal(expired.eligible, true);
  assert.equal(expired.deadline, 2200n);
  const waiting = channelRecoveryPlan('Open', 2000n, 1000n, 1200n, null, null);
  assert.equal(waiting.action, 'timeout');
  assert.equal(waiting.eligible, false);
});

test('PendingAck uses expireForceOpen and treats a zero ack deadline as unset', () => {
  const tooSoon = channelRecoveryPlan('PendingAck', 1000n, 800n, 1200n, 0n, null, 600n);
  assert.equal(tooSoon.action, 'expireForceOpen');
  assert.equal(tooSoon.deadline, 1400n);
  assert.equal(tooSoon.eligible, false);
  const ready = channelRecoveryPlan('PendingAck', 2000n, 800n, 1200n, 1400n, null, 600n);
  assert.equal(ready.eligible, true);
  assert.equal(ready.action, 'expireForceOpen');
});

test('finalize is only for Settling after the challenge window', () => {
  const early = channelRecoveryPlan('Settling', 100n, 1n, 1200n, null, 500n);
  assert.equal(early.action, 'finalize');
  assert.equal(early.eligible, false);
  const late = channelRecoveryPlan('Settling', 501n, 1n, 1200n, null, 500n);
  assert.equal(late.eligible, true);
  assert.equal(channelRecoveryPlan('Closed', 9n, 1n, 1n, null, null).done, true);
});

const WALLET = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
const OTHER = '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty';

test('reclaim submits timeout only for the owner when the fee fits in free balance', () => {
  const ok = reclaimMaySubmit({
    state: 'Open', action: 'timeout', agent: WALLET, wallet: WALLET,
    fee: 1000n, free: 1000n, eligible: true
  });
  assert.equal(ok.submit, true);
  const expensive = reclaimMaySubmit({
    state: 'Open', action: 'timeout', agent: WALLET, wallet: WALLET,
    fee: 1001n, free: 1000n, eligible: true
  });
  assert.equal(expensive.submit, false);
  assert.equal(expensive.reason, 'fee_above_free');
  const stranger = reclaimMaySubmit({
    state: 'Open', action: 'timeout', agent: OTHER, wallet: WALLET,
    fee: 1n, free: 1000n, eligible: true
  });
  assert.equal(stranger.reason, 'not_owner');
  const finalizeOnOpen = reclaimMaySubmit({
    state: 'Open', action: 'finalize', agent: WALLET, wallet: WALLET,
    fee: 1n, free: 1000n, eligible: true
  });
  assert.equal(finalizeOnOpen.submit, false);
  assert.equal(finalizeOnOpen.reason, 'wrong_call');
  const notYet = reclaimMaySubmit({
    state: 'Open', action: 'timeout', agent: WALLET, wallet: WALLET,
    fee: 1n, free: 1000n, eligible: false
  });
  assert.equal(notYet.reason, 'not_expired');
  const settling = reclaimMaySubmit({
    state: 'Settling', action: 'finalize', agent: WALLET, wallet: WALLET,
    fee: 2n, free: 5n, eligible: true
  });
  assert.equal(settling.submit, true);
});
