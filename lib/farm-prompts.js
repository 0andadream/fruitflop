/* FruitFLOP farm prompts.
   Shared by the page and by node tests. No network, no secrets.
   Flop Labs' Dec 9 voucher rule pays min(escrow, G_n processed x fixed price),
   so a 3.5 FLOP escrow behind a one-word reply can earn less than the escrow.
   Each farm session sends one real prompt picked at random from MAIN_PROMPTS.
   A prompt is not reused until every prompt in the pool has been used; then
   the pool reshuffles (the prompt just used is not drawn first). The used set
   is persisted by the caller (localStorage on the page) so repeats are
   avoided across sessions and reloads.

   Answers must stay short. Flop SDK 0.16.0 gives each per-turn network call a
   60 second deadline (DEFAULT_TURN_TIMEOUT_MS = 60_000 in the HTTP transport).
   The long prompts with maxTokens 512 from Dec 10 let the miner take longer
   than that to answer: the channel was acknowledged but no turn was verified,
   and the escrow only came back through the timeout refund. So every prompt
   asks for a brief answer (2-3 sentences / under 80 words) and the completion
   cap is 150 tokens, above the old one-word cap of 32 but far below 512.

   FOLLOWUP_PROMPTS and pickFollowup are here for a second turn on the same
   channel, but the page does NOT send one: Flop SDK 0.16.0 runDirectSession
   force-opens the channel with maxTurns: 1 and runs exactly one turn. */
(function (root) {
  var MAIN_PROMPTS = [
    'In 2-3 sentences, explain how consistent hashing with bounded loads works.',
    'In under 80 words, compare optimistic rollups and zero-knowledge rollups.',
    'In 2-3 sentences, describe what happens when a browser loads a web page over HTTPS.',
    'In under 80 words, explain how a payment channel works and how a timeout refund protects the payer.',
    'In 2-3 sentences, explain how a B-tree index speeds up database queries.',
    'In under 80 words, explain the difference between a process and a thread.',
    'In 2-3 sentences, explain how a public-key signature proves who sent a message.',
    'In under 80 words, explain how gradient descent trains a neural network.',
    'In 2-3 sentences, compare TCP and UDP and name one application that fits each.',
    'In under 80 words, describe how a content delivery network serves a file to a user far from the origin server.',
    'In 2-3 sentences, explain how a Merkle tree lets someone verify that one record belongs to a large dataset.',
    'In under 80 words, explain how a token bucket rate limiter works.',
    'Is it not weird that if you divide 550 by 2 it doesn\'t give 225?'
  ];

  var FOLLOWUP_PROMPTS = [
    'Give one concrete failure case for what you just described and how to handle it.',
    'Rewrite your answer as three short steps a beginner could follow.',
    'What is the most common mistake people make with this, and how do you avoid it?',
    'Give a small worked example with concrete numbers for what you just described.'
  ];

  /* Completion-token cap for the one farm turn. Kept at 150 so the answer
     finishes well inside the SDK's 60 second per-turn deadline. */
  var FARM_MAX_TOKENS = 150;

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
