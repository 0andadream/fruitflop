/* FruitFLOP claim-loop and reclaim decisions.
   Shared by the page and by node tests. No network, no secrets.
   Mirrors claim-loop.sh (CLI 0.11.1) and reclaim-channels.mjs:
   synchronous faucet claims, busy/429 backoff, and which
   computeChannel call refunds a stuck channel. */
(function (root) {
  var MIN_BUSY_WAIT = 30;
  var RATE_LIMIT_EXTRA = 15;
  var BUSY_JITTER = 10;
  var ACK_WINDOW_FALLBACK = 600;

  function finiteNonNeg(value) {
    if (value === null || value === undefined || value === '') return null;
    var n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  /* Seconds to wait, from the faucet JSON (camelCase or the CLI's
     snake_case) or a Retry-After header (delta-seconds or HTTP-date). */
  function readRetryAfterSeconds(data, retryAfterHeader, nowMs) {
    data = (data && typeof data === 'object') ? data : {};
    var details = (data.details && typeof data.details === 'object')
      ? data.details : {};
    var candidates = [
      data.retryAfterSeconds, data.retry_after_seconds,
      details.retryAfterSeconds, details.retry_after_seconds
    ];
    var i, n;
    for (i = 0; i < candidates.length; i++) {
      n = finiteNonNeg(candidates[i]);
      if (n !== null) return n;
    }
    if (retryAfterHeader == null || retryAfterHeader === '') return null;
    var header = String(retryAfterHeader).trim();
    if (/^\d+$/.test(header)) return Number(header);
    var parsed = Date.parse(header);
    if (Number.isFinite(parsed)) {
      var seconds = Math.ceil((parsed - (nowMs || Date.now())) / 1000);
      if (seconds >= 0) return seconds;
    }
    return null;
  }

  function positiveAmount(amount) {
    if (typeof amount === 'number' && Number.isFinite(amount) && amount > 0)
      return true;
    if (typeof amount === 'string' && /^\d+(\.\d+)?$/.test(amount) &&
        Number(amount) > 0) return true;
    return false;
  }

  function pickAmount(amount) {
    if (typeof amount === 'number' && Number.isFinite(amount)) return amount;
    if (typeof amount === 'string' && /^\d+(\.\d+)?$/.test(amount))
      return amount;
    return null;
  }

  /* One faucet HTTP answer, in the shape the claim loop branches on.
     This is the synchronous CLI body. async:true is never classified
     as a different protocol — a 202 receipt is only "pending". */
  function classifyClaimHttp(httpStatus, data, retryAfterHeader, nowMs) {
    data = (data && typeof data === 'object') ? data : {};
    var details = (data.details && typeof data.details === 'object')
      ? data.details : {};
    var reason = typeof data.reason === 'string' ? data.reason : '';
    var statusText = typeof data.status === 'string' ? data.status : '';
    var retryAfter = readRetryAfterSeconds(data, retryAfterHeader, nowMs);
    var amount = pickAmount(data.amount);
    var txHash = /^0x[0-9a-fA-F]{64}$/.test(String(data.txHash || ''))
      ? String(data.txHash) : null;
    var receipt = (typeof data.receipt === 'string' &&
      data.receipt.length >= 8 && data.receipt.length <= 512 &&
      !/\s/.test(data.receipt)) ? data.receipt : null;
    var queue = typeof data.queue === 'string' ? data.queue
      : (typeof details.queue === 'string' ? details.queue : '');
    var out = {
      success: false,
      outcome: 'refused',
      status: httpStatus,
      reason: reason,
      error: typeof data.error === 'string' ? data.error.slice(0, 240) : '',
      amount: amount,
      txHash: txHash,
      receipt: receipt,
      queue: queue,
      action: typeof data.action === 'string' ? data.action : '',
      nextEligibleAt: null,
      nextFreeAt: null,
      retryAfterSeconds: retryAfter
    };
    [data.nextEligibleAt, details.nextEligibleAt].forEach(function (v) {
      if (!out.nextEligibleAt && typeof v === 'string' &&
          Number.isFinite(Date.parse(v))) out.nextEligibleAt = v;
    });
    [data.nextFreeAt, details.nextFreeAt].forEach(function (v) {
      if (!out.nextFreeAt && typeof v === 'string' &&
          Number.isFinite(Date.parse(v))) out.nextFreeAt = v;
    });
    /* A grant is HTTP 200 with a positive amount (the CLI exits 0;
       a refill is amount 10). txHash is recorded when present but a
       positive amount plus success / included / finalized is enough
       to stop, so a grant is not retried. */
    var granted = httpStatus >= 200 && httpStatus < 300 &&
      positiveAmount(amount) &&
      (data.success === true || statusText === 'included' ||
        statusText === 'finalized' || !!txHash);
    if (granted) {
      out.success = true;
      out.outcome = 'accepted';
      return out;
    }
    if (httpStatus === 202 && receipt) {
      out.outcome = 'pending';
      return out;
    }
    if (httpStatus >= 200 && httpStatus < 300) {
      out.outcome = 'unknown';
      out.error = out.error || 'Faucet returned an incomplete funding response';
      return out;
    }
    var knownRefused = {
      faucet_busy: 1, signing_held: 1, transfer_failed: 1,
      transfer_preparation_failed: 1
    };
    if ((httpStatus >= 500 || httpStatus === 408 || httpStatus === 0) &&
        !knownRefused[reason]) {
      out.outcome = 'unknown';
    }
    return out;
  }

  /* At least 30s on faucet_busy, then 0–9s of jitter (bash RANDOM % 10). */
  function busyWait(retryAfterSeconds, rng) {
    var base = finiteNonNeg(retryAfterSeconds);
    if (base === null || base < MIN_BUSY_WAIT) base = MIN_BUSY_WAIT;
    var roll = typeof rng === 'function' ? Number(rng()) : Math.random();
    if (!Number.isFinite(roll) || roll < 0) roll = 0;
    if (roll >= 1) roll = 0.999999;
    return base + Math.floor(roll * BUSY_JITTER);
  }

  /* 429: retry_after + ~15s. A missing delay falls back to 30, then +15. */
  function rateLimitWait(retryAfterSeconds) {
    var base = finiteNonNeg(retryAfterSeconds);
    if (base === null) base = MIN_BUSY_WAIT;
    return base + RATE_LIMIT_EXTRA;
  }

  function higherNonce(nonce, nowMs) {
    var next;
    try { next = BigInt(nonce) + 1n; }
    catch (e) { next = 0n; }
    var now;
    try { now = BigInt(nowMs || Date.now()); }
    catch (e2) { now = 0n; }
    if (next < now) next = now;
    var text = next.toString();
    if (text.length > 19) return String(nonce);
    return text;
  }

  /* What claim-loop.sh does with one attempt.
     grant  — stop, the faucet paid
     stop   — terminal (ip cooldown, spend missing, bad password, other refusal)
     pending — a receipt to watch (not used by the sync CLI body)
     retry  — wait waitSeconds, then POST again with nonce */
  function claimAttemptDecision(result, opts) {
    opts = opts || {};
    result = result || {};
    var nonce = String(opts.nonce || '');
    var nowMs = opts.nowMs || Date.now();
    var rng = opts.rng || Math.random;
    var reason = result.reason || '';
    var error = result.error || '';
    var ra = finiteNonNeg(result.retryAfterSeconds);
    if (result.success || result.outcome === 'accepted') {
      return { type: 'grant', nonce: nonce, phase: 'landed',
        waitSeconds: 0, stopStatus: null, reason: reason };
    }
    if (result.outcome === 'pending' && result.receipt) {
      return { type: 'pending', nonce: nonce, phase: 'queued',
        waitSeconds: ra === null ? 10 : ra, stopStatus: null,
        reason: reason };
    }
    if (/wrong password|unable to decode/i.test(error) ||
        /wrong password|unable to decode/i.test(reason)) {
      return { type: 'stop', nonce: nonce, phase: 'failed',
        waitSeconds: 0, stopStatus: 'failed',
        reason: reason || 'bad_password' };
    }
    if (reason === 'ip_cooldown' || reason === 'agent_daily_cap' ||
        reason === 'daily_cap') {
      return { type: 'stop', nonce: nonce, phase: 'cooldown',
        waitSeconds: 0, stopStatus: 'cooldown', reason: reason };
    }
    if (reason === 'agent_spend_missing' || reason === 'spend_required' ||
        reason === 'claim_signature_invalid' || reason === 'claim_invalid') {
      return { type: 'stop', nonce: nonce, phase: 'failed',
        waitSeconds: 0, stopStatus: 'failed', reason: reason };
    }
    var busy = result.status === 503 || reason === 'faucet_busy';
    var tooFast = result.status === 429;
    var unknown = result.outcome === 'unknown' || result.status === 0;
    var retryable = reason === 'signing_held' || reason === 'low_balance' ||
      reason === 'transfer_failed' || reason === 'transfer_preparation_failed';
    if (busy || tooFast || unknown || retryable) {
      var phase = 'busy';
      var wait = busyWait(ra, rng);
      var nextNonce = nonce;
      if (tooFast && !busy) {
        phase = 'rate_limited';
        wait = rateLimitWait(ra);
      } else if (unknown && !busy && !tooFast) {
        /* Lost answer: same nonce. A new nonce could pay twice. */
        phase = 'unknown';
      } else if (busy) {
        phase = 'busy';
        /* queue "busy" never reached the faucet, so the same signed
           request is repeated. Any other faucet_busy may have recorded
           this nonce as failed — sign a higher one, as the CLI says. */
        if (result.queue !== 'busy') nextNonce = higherNonce(nonce, nowMs);
      } else {
        phase = 'unknown';
        if (reason === 'transfer_failed' ||
            reason === 'transfer_preparation_failed') {
          nextNonce = higherNonce(nonce, nowMs);
        }
      }
      return { type: 'retry', nonce: nextNonce, phase: phase,
        waitSeconds: wait, stopStatus: null, reason: reason };
    }
    return { type: 'stop', nonce: nonce, phase: 'failed',
      waitSeconds: 0, stopStatus: 'failed', reason: reason };
  }

  function asBig(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'bigint') return value;
    try { return BigInt(value); }
    catch (e) { return null; }
  }

  function canonicalState(state) {
    var s = String(state || '');
    if (/^open$/i.test(s)) return 'Open';
    if (/pendingack/i.test(s)) return 'PendingAck';
    if (/settl/i.test(s)) return 'Settling';
    if (/^missing$/i.test(s)) return 'Missing';
    if (/^closed$/i.test(s)) return 'Closed';
    return s;
  }

  /* Which refund call a channel needs. Open past sla.maxDuration is
     computeChannel.timeout — never finalize (finalize on Open is
     BadState and still burns the fee). PendingAck past the ack window
     is expireForceOpen. finalize is only for Settling after
     challengeEnd. A zero ack deadline is unset, not block 0. */
  function channelRecoveryPlan(state, block, openedAt, maxDuration,
      ackDeadline, challengeEnd, ackWindow) {
    if (state && typeof state === 'object' && state.state !== undefined &&
        arguments.length === 1) {
      var o = state;
      return channelRecoveryPlan(o.state, o.block, o.openedAt, o.maxDuration,
        o.ackDeadline, o.challengeEnd, o.ackWindow);
    }
    state = canonicalState(state);
    block = asBig(block);
    openedAt = asBig(openedAt);
    maxDuration = asBig(maxDuration);
    ackDeadline = asBig(ackDeadline);
    challengeEnd = asBig(challengeEnd);
    ackWindow = asBig(ackWindow);
    if (ackWindow === null || ackWindow <= 0n) ackWindow = BigInt(ACK_WINDOW_FALLBACK);
    if (state === 'Closed' || state === 'Missing') {
      return { action: null, eligible: false, done: true, deadline: null };
    }
    if (state === 'PendingAck') {
      var ackAt = (ackDeadline !== null && ackDeadline > 0n) ? ackDeadline
        : (openedAt !== null ? openedAt + ackWindow : null);
      return {
        action: 'expireForceOpen',
        deadline: ackAt,
        done: false,
        eligible: ackAt !== null && block !== null && block > ackAt
      };
    }
    if (state === 'Open') {
      var deadline = (openedAt !== null && maxDuration !== null)
        ? openedAt + maxDuration : null;
      return {
        action: 'timeout',
        deadline: deadline,
        done: false,
        eligible: deadline !== null && block !== null && block > deadline
      };
    }
    if (state === 'Settling') {
      return {
        action: 'finalize',
        deadline: challengeEnd,
        done: false,
        eligible: challengeEnd !== null && block !== null && block > challengeEnd
      };
    }
    return { action: null, eligible: false, done: false, deadline: null };
  }

  function recoveryCallFor(state) {
    state = canonicalState(state);
    if (state === 'Open') return 'timeout';
    if (state === 'PendingAck') return 'expireForceOpen';
    if (state === 'Settling') return 'finalize';
    return null;
  }

  /* Submit only when the call matches the state, the channel belongs
     to this wallet, and the quoted fee fits in free balance. The fee
     is charged from free FLOP before escrow is returned, so free+escrow
     is not spendable for the fee. */
  function reclaimMaySubmit(opts) {
    opts = opts || {};
    var state = canonicalState(opts.state);
    var action = opts.action || null;
    var expected = recoveryCallFor(state);
    if (!opts.eligible || !action) {
      return { submit: false, reason: 'not_expired' };
    }
    if (!expected || action !== expected ||
        (action === 'finalize' && state !== 'Settling') ||
        (action === 'timeout' && state !== 'Open')) {
      return { submit: false, reason: 'wrong_call' };
    }
    if (!opts.agent || !opts.wallet || opts.agent !== opts.wallet) {
      return { submit: false, reason: 'not_owner' };
    }
    var fee = asBig(opts.fee);
    var free = asBig(opts.free);
    if (fee === null || free === null) {
      return { submit: false, reason: 'fee_quote_unavailable' };
    }
    if (fee > free) return { submit: false, reason: 'fee_above_free' };
    return { submit: true, reason: 'ok' };
  }

  var api = {
    MIN_BUSY_WAIT: MIN_BUSY_WAIT,
    RATE_LIMIT_EXTRA: RATE_LIMIT_EXTRA,
    ACK_WINDOW_FALLBACK: ACK_WINDOW_FALLBACK,
    readRetryAfterSeconds: readRetryAfterSeconds,
    classifyClaimHttp: classifyClaimHttp,
    busyWait: busyWait,
    rateLimitWait: rateLimitWait,
    higherNonce: higherNonce,
    claimAttemptDecision: claimAttemptDecision,
    channelRecoveryPlan: channelRecoveryPlan,
    recoveryCallFor: recoveryCallFor,
    reclaimMaySubmit: reclaimMaySubmit,
    canonicalState: canonicalState
  };
  root.FruitFlopPolicy = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
