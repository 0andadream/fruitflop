/* FruitFLOP farm miner ranking and escrow sizing.
   Shared by the page and by node tests. No network, no secrets, no wallet.

   Ranking follows the idea in the open-source flop-agent-cli: probe the
   ready miners, drop the ones this wallet has already seen fail, prefer
   the best settle rate, then the cheapest escrow. Here the settle record
   comes from this browser's own Session History, so a miner that kept
   timing out for this wallet stops being picked without a hard-coded list.

   Escrow sizing. The official CLI settles any escrow the same way: one
   force-opened channel, one turn, a cooperative close that pays the whole
   escrow. A bigger escrow does not change the mechanism, it only raises
   what is locked if the miner never produces a verified turn, so the page
   spends the free balance (minus a fee buffer), capped at MAX_ESCROW. */
(function (root) {
  var FLOP_ONE = 1000000000000000000n;
  var MAX_ESCROW_RAW = 9990000000000000000n;      /* 9.99 FLOP */
  /* 0.05 FLOP kept for fees: a forceOpen costs about 0.009 FLOP and a timeout
     reclaim about 0.014, so 0.02 would not cover both. */
  var SPEND_BUFFER_RAW = 50000000000000000n;
  var HISTORY_WINDOW_MS = 48 * 60 * 60 * 1000;
  var COOLDOWN_MS = 45 * 60 * 1000;
  var WEAK_MIN_TRIES = 2;
  var WEAK_BELOW = 0.5;
  var MIN_DURATION_S = 1200;

  function toBig(v) { return typeof v === 'bigint' ? v : BigInt(v); }

  /* Per-miner outcomes from Session History entries. A Settled entry is a
     success; Failed (with an escrow), Stuck and Refunded are failures.
     A Failed entry with no escrow never reached a channel, so it says
     nothing about the miner. Pending is undecided and ignored. */
  function statsFromHistory(entries, now, windowMs) {
    var out = {};
    var cutoff = Number(now) - (windowMs > 0 ? windowMs : HISTORY_WINDOW_MS);
    (Array.isArray(entries) ? entries : []).forEach(function (e) {
      if (!e || typeof e.miner !== 'string' || !e.miner) return;
      if (!(Number(e.at) >= cutoff)) return;
      var escrowed = /^\d+$/.test(String(e.escrow)) && String(e.escrow) !== '0';
      var kind = null;
      if (e.status === 'Settled') kind = 'settled';
      else if (e.status === 'Stuck' || e.status === 'Refunded') kind = 'bad';
      else if (e.status === 'Failed' && escrowed) kind = 'bad';
      if (!kind) return;
      var s = out[e.miner] || (out[e.miner] = { settled: 0, bad: 0, lastBadAt: 0 });
      if (kind === 'settled') s.settled++;
      else { s.bad++; if (Number(e.at) > s.lastBadAt) s.lastBadAt = Number(e.at); }
    });
    return out;
  }

  function settleRate(st) {
    var n = st ? st.settled + st.bad : 0;
    return (st ? st.settled + 1 : 1) / (n + 2);   /* smoothed, 0.5 with no data */
  }
  function isWeak(st) {
    var n = st ? st.settled + st.bad : 0;
    return n >= WEAK_MIN_TRIES && st.settled / n < WEAK_BELOW;
  }

  function minEscrowRaw(row) {
    var v = row && row.minEscrowFlop;
    if (typeof v === 'number') v = String(v);
    if (typeof v !== 'string') return null;
    var m = /^(\d+)(?:\.(\d+))?$/.exec(v.trim());
    if (!m || m[1].length > 12) return null;
    var frac = m[2] || '';
    var raw = BigInt(m[1]) * FLOP_ONE + BigInt((frac + '000000000000000000').slice(0, 18) || '0');
    if (frac.length > 18 && /[1-9]/.test(frac.slice(18))) raw += 1n;
    return raw > 0n ? raw : null;
  }

  /* rows: the indexer's /api/miners data. opts: { model, stats, now,
     failedAt (miner -> ms of a failure in this tab), notStartedAt,
     maxEscrowRaw }. Returns candidates best first, each
     { row, miner, minEscrowRaw, rate, weak, cooling, load }. */
  function rankMiners(rows, opts) {
    opts = opts || {};
    var now = Number(opts.now) || Date.now();
    var stats = opts.stats || {};
    var failedAt = opts.failedAt || {};
    var notStartedAt = opts.notStartedAt || {};
    var cap = opts.maxEscrowRaw === undefined ? null : toBig(opts.maxEscrowRaw);
    var out = [];
    (Array.isArray(rows) ? rows : []).forEach(function (row) {
      if (!row || row.ready !== true) return;
      if (opts.model && row.model !== opts.model) return;
      if (typeof row.miner !== 'string' || typeof row.endpoint !== 'string') return;
      if (!(Number(row.maxTurns) >= 1)) return;
      if (!(Number(row.maxDurationSeconds) >= MIN_DURATION_S)) return;
      var min = minEscrowRaw(row);
      if (min === null) return;
      if (cap !== null && min > cap) return;
      var st = stats[row.miner];
      var coolingBad = failedAt[row.miner] && now - failedAt[row.miner] < COOLDOWN_MS;
      var coolingStart = notStartedAt[row.miner] && now - notStartedAt[row.miner] < 10 * 60 * 1000;
      out.push({
        row: row, miner: row.miner, minEscrowRaw: min,
        rate: settleRate(st), weak: isWeak(st),
        cooling: !!(coolingBad || coolingStart),
        load: (Number(row.inProgress) || 0) + (Number(row.waiting) || 0)
      });
    });
    out.sort(function (a, b) {
      if (a.cooling !== b.cooling) return a.cooling ? 1 : -1;
      if (a.weak !== b.weak) return a.weak ? 1 : -1;
      if (a.rate !== b.rate) return b.rate - a.rate;
      if (a.minEscrowRaw !== b.minEscrowRaw) return a.minEscrowRaw < b.minEscrowRaw ? -1 : 1;
      if (a.load !== b.load) return a.load - b.load;
      return a.miner < b.miner ? -1 : a.miner > b.miner ? 1 : 0;
    });
    return out;
  }

  /* Escrow for this session: the free balance split over the sessions still
     to run, minus the fee buffer, capped at MAX_ESCROW_RAW, and never below
     the miner's minimum. Returns null when the balance cannot cover the
     minimum plus the buffer. */
  function chooseEscrow(opts) {
    opts = opts || {};
    var min, free;
    try { min = toBig(opts.minRaw); free = toBig(opts.freeRaw); } catch (e) { return null; }
    var buffer = opts.bufferRaw === undefined ? SPEND_BUFFER_RAW : toBig(opts.bufferRaw);
    var cap = opts.maxRaw === undefined ? MAX_ESCROW_RAW : toBig(opts.maxRaw);
    var sessions = BigInt(Math.max(1, Math.floor(Number(opts.sessions) || 1)));
    if (min <= 0n || free < min + buffer) return null;
    var share = (free - buffer) / sessions;
    var e = share > cap ? cap : share;
    if (e < min) e = min;
    return e;
  }

  root.FruitFlopPick = {
    MAX_ESCROW_RAW: MAX_ESCROW_RAW,
    SPEND_BUFFER_RAW: SPEND_BUFFER_RAW,
    COOLDOWN_MS: COOLDOWN_MS,
    statsFromHistory: statsFromHistory,
    settleRate: settleRate,
    isWeak: isWeak,
    minEscrowRaw: minEscrowRaw,
    rankMiners: rankMiners,
    chooseEscrow: chooseEscrow
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
