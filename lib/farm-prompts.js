/* FruitFLOP farm prompts.
   Shared by the page and by node tests. No network, no secrets.
   Flop Labs' Dec 9 voucher rule pays min(escrow, G_n processed x fixed price),
   so a 3.5 FLOP escrow behind a one-word reply can earn less than the escrow.
   Each farm session now sends one longer, real prompt picked at random from
   MAIN_PROMPTS. A prompt is not reused until every prompt in the pool has been
   used; then the pool reshuffles (the prompt just used is not drawn first).
   The used set is persisted by the caller (localStorage on the page) so
   repeats are avoided across sessions and reloads.

   FOLLOWUP_PROMPTS and pickFollowup are here for a second turn on the same
   channel, but the page does NOT send one: Flop SDK 0.16.0 runDirectSession
   force-opens the channel with maxTurns: 1 and runs exactly one turn. */
(function (root) {
  var MAIN_PROMPTS = [
    'Explain how consistent hashing with bounded loads works. Include the core invariant, one failure-recovery case, and a short TypeScript sketch of the lookup path.',
    'Compare optimistic rollups and zero-knowledge rollups. Cover how each proves correctness, withdrawal delays, and when one is the better fit.',
    'Walk through what happens when a browser loads a web page over HTTPS, from the DNS lookup to the TLS handshake to rendering.',
    'Explain payment channels: how they open, how off-chain updates are signed, and how a timeout refund protects the payer if the other side disappears.',
    'Describe how a B-tree index speeds up database queries, and when a hash index would be the better choice.',
    'Explain the difference between processes and threads, including memory sharing, context switching cost, and one bug that comes from shared state.',
    'Summarize how public-key signatures prove who sent a message. Cover key pairs, signing, verification, and why reusing a nonce is dangerous.',
    'Explain how gradient descent trains a neural network, including the loss function, the learning rate, and what overfitting looks like.',
    'Compare TCP and UDP with a short example of an application that fits each one, and explain why.',
    'Describe how a content delivery network serves a file to a user far from the origin server, including caching and cache invalidation.',
    'Explain how Merkle trees let someone verify that one record belongs to a large dataset without downloading all of it.',
    'Walk through how a rate limiter using a token bucket works, and compare it with a fixed window counter.',
    'Is it not weird that if you divide 550 by 2 it doesn\'t give 225?'
  ];

  var FOLLOWUP_PROMPTS = [
    'Give one concrete failure case for what you just described and how to handle it.',
    'Rewrite your answer as three short steps a beginner could follow.',
    'What is the most common mistake people make with this, and how do you avoid it?',
    'Give a small worked example with concrete numbers for what you just described.'
  ];

  /* Completion-token cap for the one farm turn. */
  var FARM_MAX_TOKENS = 512;

  function validIndex(i, n) {
    return typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < n;
  }

  /* state: { n, used: [index...], last } from storage, or anything (bad data
     starts a fresh round). Returns { index, state } and never mutates input.
     rng returns [0,1), default Math.random. */
  function pickNext(poolSize, state, rng) {
    rng = rng || Math.random;
    var s = (state && typeof state === 'object') ? state : {};
    var used = [];
    if (s.n === poolSize && Array.isArray(s.used)) {
      s.used.forEach(function (i) {
        if (validIndex(i, poolSize) && used.indexOf(i) < 0) used.push(i);
      });
    }
    var last = (s.n === poolSize && validIndex(s.last, poolSize)) ? s.last : -1;
    var free = [], i;
    for (i = 0; i < poolSize; i++) if (used.indexOf(i) < 0) free.push(i);
    if (!free.length) {               /* every prompt used: reshuffle */
      used = [];
      for (i = 0; i < poolSize; i++) if (i !== last || poolSize === 1) free.push(i);
    }
    var r = Number(rng());
    if (!(r >= 0 && r < 1)) r = 0;
    var index = free[Math.floor(r * free.length)];
    return { index: index, state: { n: poolSize, used: used.concat([index]), last: index } };
  }

  function pickFollowup(lastIndex, rng) {
    rng = rng || Math.random;
    var n = FOLLOWUP_PROMPTS.length, free = [], i;
    for (i = 0; i < n; i++) if (i !== lastIndex || n === 1) free.push(i);
    var r = Number(rng());
    if (!(r >= 0 && r < 1)) r = 0;
    var index = free[Math.floor(r * free.length)];
    return { index: index, prompt: FOLLOWUP_PROMPTS[index] };
  }

  root.FruitFlopPrompts = {
    MAIN_PROMPTS: MAIN_PROMPTS,
    FOLLOWUP_PROMPTS: FOLLOWUP_PROMPTS,
    FARM_MAX_TOKENS: FARM_MAX_TOKENS,
    pickNext: pickNext,
    pickFollowup: pickFollowup
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
