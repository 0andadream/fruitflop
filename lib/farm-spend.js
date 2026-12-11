/* FruitFLOP farm spend sizing.
   Shared by the page and by node tests. No network, no secrets, no wallet.

   Why this exists. A settled farm session earns vouchers equal to
   min(escrow, G_n x price): the compute actually processed, not the escrow.
   G_n is effective FLOPs / 1e9 for the whole turn: 2 x P_active per token,
   for the prompt tokens as well as the generated ones (plus a small
   attention term). One short question with a 150 token answer is about 3000
   G_n, which is roughly a quarter of a 3.5 FLOP escrow.

   Why not more turns or a longer answer.
   - Flop SDK 0.16.0 runDirectSession force-opens its channel with
     maxTurns: 1 and runs exactly one turn, and the miners advertise
     maxTurns 1, so a session cannot carry several turns.
   - The HTTP transport gives each turn 60 seconds (DEFAULT_TURN_TIMEOUT_MS),
     and decoding is the slow part. A 512 token answer did not finish.
   Prompt tokens cost the same G_n as generated tokens but are processed in
   one fast prefill pass, so the safe way to spend more is a bigger input:
   the same short question and the same short answer cap, preceded by
   reference notes.

   Size. PR #15 sized the notes from the live chain price so the worst-case
   tariff stayed just under the escrow. The price pinned on channels was
   2e10 raw per G_n, far below the price implied by vouchers, so the notes
   were capped only by MAX_PROMPT_TOKENS: about 1400 prompt tokens and
   26,600 G_n in the worst case. The first session after PR #15 was
   acknowledged by the miner but never produced a verified turn, and the
   escrow waited for the timeout refund. Whatever the exact miner-side
   reason, the plan is now sized in G_n, not by the tariff: the worst case
   (every output token used) aims for TARGET_GN, about 13,000 to 14,000 G_n,
   roughly 700 prompt tokens plus the 150 token answer, which is above the
   roughly 11,700 G_n that a 3.5 FLOP voucher needs at the price implied by
   the 0.9 FLOP short turn. A hard ceiling of MAX_WORST_GN (14,500) applies
   after sizing, whatever the price read or calibration returned, and the
   price can only make the plan smaller, never bigger.

   Everything here fails soft: if the price is unknown the plan is "no
   notes, default cap", which is exactly the previous behaviour. */
(function (root) {
  /* Qwen3-8B config.json: 36 layers, hidden 4096, 32 heads / 8 KV heads of
     128, FFN 12288, vocab 151936, untied embeddings, gated MLP. */
  var ARCH = {
    nLayer: 36n, dModel: 4096n, nHeads: 32n, nKvHeads: 8n, dHead: 128n,
    dFfn: 12288n, nVocab: 151936n, nExperts: 1n, nActiveExperts: 1n,
    gatedMlp: true, tiedEmbeddings: false
  };

  var FLOPS_PER_GN = 1000000000n;
  var FLOP_ONE = 1000000000000000000n;
  var DEFAULT_MAX_TOKENS = 150;      /* proven to finish inside the 60 s turn limit */
  var MIN_MAX_TOKENS = 16;
  var TARGET_PERMILLE = 880n;        /* plan for 88% of the escrow, worst case */
  var TEMPLATE_OVERHEAD_TOKENS = 24; /* chat template markers around the messages */
  var CHARS_PER_TOKEN = 3.8;         /* English prose, rounded toward more tokens */
  var MAX_PROMPT_TOKENS = 2000;      /* absolute input bound; MAX_WORST_GN binds first */
  var TARGET_GN = 13800n;            /* worst-case G_n the plan aims for (12k-14k band) */
  var MAX_WORST_GN = 14500n;         /* hard ceiling on the worst-case G_n, any price */
  var CALIB_MIN = 1, CALIB_MAX = 2;   /* only ever more cautious than the base plan */
  var CALIB_KEY = 'fruitflop.farmSpend.v1';

  /* Original reference notes used as context. Plain technical prose, no
     personal data, no instructions. The question that follows is the real
     prompt and is sent untouched in its own user message. */
  var NOTES = [
    'Consistent hashing places both servers and keys on a ring. A key belongs to the first server clockwise from its position, so adding or removing one server only moves the keys between it and its neighbour. Virtual nodes smooth out the load, and a bounded-load variant caps how many keys any single server may hold.',
    'A rollup executes transactions off the main chain and posts compressed data back to it. An optimistic rollup assumes the result is correct and leaves a challenge window for fraud proofs, which is why withdrawals wait. A zero-knowledge rollup posts a validity proof, so the result can be accepted as soon as the proof verifies.',
    'When a browser opens an HTTPS page it resolves the name through DNS, opens a TCP connection, and performs a TLS handshake in which the server presents a certificate and both sides agree on session keys. Only then is the HTTP request sent, and the response is parsed and rendered.',
    'A payment channel locks funds in escrow on a ledger. The two parties then exchange signed balance updates off the ledger, and the latest signed update decides the final split. If one side disappears, a timeout lets the other recover the escrow without any cooperation.',
    'A B-tree keeps keys sorted in wide nodes so that a lookup touches only a few pages of storage. Range scans follow the leaf level in order. A hash index answers equality lookups faster but cannot return ranges or ordered output.',
    'A process owns its own address space, while threads inside it share memory and are cheaper to create and switch between. Shared state needs locks or other synchronization, and forgetting one produces races that appear only under load.',
    'A digital signature is made with a private key and checked with the matching public key, so anyone can verify who signed without being able to sign themselves. Signing schemes that use a random value per signature fail badly if that value is ever reused.',
    'Gradient descent trains a network by measuring a loss on examples, computing how each weight changes that loss, and nudging every weight a small step in the direction that lowers it. The learning rate sets the step size, and overfitting shows up as training loss falling while validation loss rises.',
    'TCP provides an ordered, reliable byte stream with retransmission and congestion control, which suits web pages and file transfer. UDP sends independent datagrams with no delivery promise, which suits live audio, games, and anything that prefers fresh data over complete data.',
    'A content delivery network keeps copies of files on servers close to users. A request is routed to a nearby edge server, which answers from its cache or fetches the file from the origin once and keeps it until its time to live expires or it is purged.',
    'A Merkle tree hashes every record, then hashes pairs of hashes upward until a single root remains. To prove one record belongs to the set, you give its sibling hashes along the path to the root, which is logarithmic in the number of records.',
    'A token bucket rate limiter refills tokens at a steady rate up to a fixed capacity, and each request spends one token. Short bursts are allowed up to the bucket size, while the long-run rate stays bounded. A fixed window counter is simpler but lets a burst straddle two windows.',
    'Inference cost grows with the number of tokens a model processes. Reading the prompt happens in one parallel pass, while each generated token needs its own sequential step, so long answers take much longer to produce than long inputs take to read.',
    'A relational database writes changes to a log before changing its data files, so a crash can be repaired by replaying the log. Transactions group several changes so that they either all become visible or none do, and isolation levels describe what concurrent readers may see.',
    'Public blockchains order transactions into blocks, and finality describes the point after which a block can no longer be replaced. Light clients check block headers and Merkle proofs instead of replaying every transaction, which keeps verification cheap.',
    'A cache stores the result of expensive work under a key. It is only correct if stale entries expire or are invalidated, so every cache design answers two questions: how long may data be wrong, and what event proves it is wrong.',
    'Backpressure lets a slow consumer tell a fast producer to wait. Without it, queues grow until memory runs out, so well-behaved systems bound their queues and either shed load or push the delay back to the caller.',
    'Idempotent operations can be repeated safely, which makes retries after a network timeout harmless. Giving each request a unique key lets a server recognise a repeat and return the first result instead of doing the work twice.',
    'Compilers turn source text into tokens, then a syntax tree, then lower-level instructions. Each stage can reject input with an error that names the position, and later stages optimize by rewriting the tree without changing what the program means.',
    'Version control stores snapshots as a graph of commits. A branch is just a movable name for a commit, so creating one is cheap, and a merge combines two histories by finding their common ancestor and applying both sets of changes.'
  ].join('\n\n');

  /* Opening line of the system message, counted by the plan. */
  var NOTES_PREFIX = 'Background notes for context. Use them only if they help.\n\n';

  function toBig(v) { return typeof v === 'bigint' ? v : BigInt(v); }

  /* Same formula as the SDK's measuredGn (flop-meter): 2*P_active*N plus
     4*d_attn*n_layer*sum(context), over 1e9, truncated. */
  function activeParams(a) {
    var attn = a.dModel * a.nHeads * a.dHead + 2n * a.dModel * a.nKvHeads * a.dHead + a.nHeads * a.dHead * a.dModel;
    var ffn = (a.gatedMlp ? 3n : 2n) * a.dModel * a.dFfn;
    var emb = a.tiedEmbeddings ? a.nVocab * a.dModel : 2n * a.nVocab * a.dModel;
    return a.nLayer * (attn + a.nActiveExperts * ffn) + emb;
  }
  function gnFor(promptTokens, generatedTokens, arch) {
    var a = arch || ARCH;
    var p = toBig(promptTokens), g = toBig(generatedTokens);
    var matmul = 2n * activeParams(a) * (p + g);
    var ctxSum = (p * (p + 1n)) / 2n + g * p + (g * (g + 1n)) / 2n;
    var attention = 4n * a.nHeads * a.dHead * a.nLayer * ctxSum;
    return (matmul + attention) / FLOPS_PER_GN;
  }

  function estimateTokens(chars) {
    return Math.ceil(Math.max(0, chars) / CHARS_PER_TOKEN);
  }

  /* Tariff the chain charges for one turn: BasePerTurn + price * G_n. */
  function tariffRaw(basePerTurn, pricePerGn, gn) {
    return toBig(basePerTurn) + toBig(pricePerGn) * toBig(gn);
  }

  function calibMilli(c) {
    var n = Number(c);
    if (!(n >= CALIB_MIN && n <= CALIB_MAX)) n = 1;
    return BigInt(Math.round(n * 1000));
  }

  /* opts: { escrowRaw, pricePerGn, basePerTurn, questionChars,
             maxTokens?, calibration?, notesAvailableChars? }
     Returns { padded, notesChars, maxTokens, promptTokensEst, worstGn,
               predictedRaw, predictedFlop, capped, reason }.
     predictedRaw is the worst case: every output token used. */
  function planTurn(opts) {
    opts = opts || {};
    var maxTokens = opts.maxTokens > 0 ? Math.floor(opts.maxTokens) : DEFAULT_MAX_TOKENS;
    var plain = {
      padded: false, notesChars: 0, maxTokens: maxTokens, promptTokensEst: 0,
      worstGn: 0n, predictedRaw: 0n, predictedFlop: 0, capped: false, reason: ''
    };
    var escrow, price, base;
    try {
      escrow = toBig(opts.escrowRaw); price = toBig(opts.pricePerGn); base = toBig(opts.basePerTurn || 0);
    } catch (e) { plain.reason = 'inputs unreadable'; return plain; }
    if (escrow <= 0n || price <= 0n || base < 0n) { plain.reason = 'price unknown'; return plain; }

    /* Sized in G_n. The escrow budget at the chain price can only shrink
       the target; a price below the voucher price (2e10 raw per G_n was
       pinned on chain) never grows it past TARGET_GN. */
    var allowedGn = TARGET_GN;
    var budget = (escrow * TARGET_PERMILLE) / 1000n - base;
    if (budget > 0n) {
      var byPrice = budget / price;
      if (byPrice < allowedGn) allowedGn = byPrice;
    }
    /* Scale by calibration c = observed G_n / predicted G_n of earlier turns. */
    allowedGn = allowedGn * 1000n / calibMilli(opts.calibration);
    if (allowedGn > MAX_WORST_GN) allowedGn = MAX_WORST_GN;
    var qTokens = estimateTokens(opts.questionChars || 0) + TEMPLATE_OVERHEAD_TOKENS;
    var noteCap = opts.notesAvailableChars >= 0 ? opts.notesAvailableChars : NOTES.length;

    /* First choice: the default answer cap and as many note tokens as fit. */
    var m = maxTokens;
    if (gnFor(qTokens, m) > allowedGn) {
      /* Even the bare question overshoots: shrink the answer cap. */
      var lo = MIN_MAX_TOKENS, hi = m;
      if (gnFor(qTokens, lo) > allowedGn) { plain.reason = 'budget below the minimum turn'; return plain; }
      while (lo < hi) {
        var mid = Math.ceil((lo + hi) / 2);
        if (gnFor(qTokens, mid) <= allowedGn) lo = mid; else hi = mid - 1;
      }
      m = lo;
    }
    var prefixTokens = estimateTokens(NOTES_PREFIX.length);
    var lowP = qTokens, highP = MAX_PROMPT_TOKENS;
    while (lowP < highP) {
      var midP = Math.ceil((lowP + highP) / 2);
      if (gnFor(midP, m) <= allowedGn) lowP = midP; else highP = midP - 1;
    }
    var wantChars = Math.floor((lowP - qTokens - prefixTokens) * CHARS_PER_TOKEN);
    var capped = wantChars > noteCap;
    var notesChars = Math.max(0, Math.min(wantChars, noteCap));
    var promptTokens = qTokens + estimateTokens(notesChars) + (notesChars > 0 ? estimateTokens(NOTES_PREFIX.length) : 0);
    /* Final guard: drop note characters until the worst case is at or
       under the hard ceiling (estimates are monotonic in the note size). */
    while (notesChars > 0 && gnFor(promptTokens, m) > MAX_WORST_GN) {
      notesChars = Math.max(0, notesChars - 4);
      promptTokens = qTokens + estimateTokens(notesChars) + (notesChars > 0 ? estimateTokens(NOTES_PREFIX.length) : 0);
    }
    var worst = gnFor(promptTokens, m);
    if (worst > MAX_WORST_GN) {
      /* Even the bare question with this answer cap is over the ceiling:
         shrink the answer cap. */
      while (m > MIN_MAX_TOKENS && gnFor(qTokens, m) > MAX_WORST_GN) m--;
      worst = gnFor(qTokens, m);
      promptTokens = qTokens;
    }
    var raw = tariffRaw(base, price, worst);
    return {
      padded: notesChars > 0, notesChars: notesChars, maxTokens: m,
      promptTokensEst: promptTokens, worstGn: worst, predictedRaw: raw,
      predictedFlop: Number((raw * 1000n) / FLOP_ONE) / 1000, capped: capped,
      reason: capped ? 'notes capped' : ''
    };
  }

  /* The notes text for a plan: whole paragraphs, the last one cut at a word
     so the size matches the plan, starting at a rotating paragraph so
     successive sessions do not read the same opening. */
  function buildNotes(chars, offset) {
    if (!(chars > 0)) return '';
    var paras = NOTES.split('\n\n');
    var start = ((offset | 0) % paras.length + paras.length) % paras.length;
    var text = '';
    for (var i = 0; i < paras.length && text.length < chars; i++) {
      text += (text ? '\n\n' : '') + paras[(start + i) % paras.length];
    }
    if (text.length > chars) {
      /* cut at a word so the size matches the plan closely */
      var cut = text.lastIndexOf(' ', chars);
      text = (cut > 80 ? text.slice(0, cut) : text.slice(0, chars)).replace(/[\s,;:]+$/, '') + '.';
    }
    return text;
  }

  /* messages for runDirectSession: reference notes as a system message and
     the untouched farm question as the user message. Returns null when the
     plan has no notes, so the caller sends the plain prompt as before. */
  function buildMessages(question, plan, offset) {
    if (!plan || !plan.padded) return null;
    var notes = buildNotes(plan.notesChars, offset);
    if (!notes) return null;
    return [
      { role: 'system', content: NOTES_PREFIX + notes },
      { role: 'user', content: String(question) }
    ];
  }

  function clampCalib(c) { return Math.min(CALIB_MAX, Math.max(CALIB_MIN, c)); }

  /* Fold one observed turn into the calibration c = actual G_n / predicted
     worst-case G_n. A ratio above 1 means the real turn cost more than the
     plan assumed (the token estimate was low), so the next plan shrinks at
     once. A ratio below 1 is ambiguous (a cheaper tokenizer, or just a model
     that stopped early) and must never make the next plan bolder, because a
     full-length answer would then overshoot the escrow. So c only decays
     back toward 1 and never goes below it. */
  function updateCalibration(prev, predictedGn, actualGn) {
    var p = Number(predictedGn), a = Number(actualGn);
    var base = clampCalib(Number(prev) > 0 ? Number(prev) : 1);
    if (!(p > 0) || !(a >= 0)) return base;
    var ratio = a / p;
    return clampCalib(ratio > base ? ratio : base * 0.8 + ratio * 0.2);
  }
  /* The SDK refused the turn because its tariff exceeded the escrow. */
  function calibrationAfterRefusal(prev) {
    return clampCalib((Number(prev) > 0 ? Number(prev) : 1) * 1.3);
  }

  function parseCalibration(raw) {
    if (raw === null || raw === undefined) return 1;
    var n = Number(String(raw).trim());
    return n >= CALIB_MIN && n <= CALIB_MAX ? n : 1;
  }

  root.FruitFlopSpend = {
    ARCH: ARCH,
    NOTES: NOTES,
    NOTES_PREFIX: NOTES_PREFIX,
    CALIB_KEY: CALIB_KEY,
    DEFAULT_MAX_TOKENS: DEFAULT_MAX_TOKENS,
    MIN_MAX_TOKENS: MIN_MAX_TOKENS,
    TARGET_PERMILLE: TARGET_PERMILLE,
    TEMPLATE_OVERHEAD_TOKENS: TEMPLATE_OVERHEAD_TOKENS,
    CHARS_PER_TOKEN: CHARS_PER_TOKEN,
    MAX_PROMPT_TOKENS: MAX_PROMPT_TOKENS,
    TARGET_GN: TARGET_GN,
    MAX_WORST_GN: MAX_WORST_GN,
    gnFor: gnFor,
    estimateTokens: estimateTokens,
    tariffRaw: tariffRaw,
    planTurn: planTurn,
    buildNotes: buildNotes,
    buildMessages: buildMessages,
    updateCalibration: updateCalibration,
    calibrationAfterRefusal: calibrationAfterRefusal,
    parseCalibration: parseCalibration
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
