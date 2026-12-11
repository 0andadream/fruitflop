/* FruitFLOP farm session watchdog.
   Shared by the page and by node tests. No network, no secrets, no wallet.

   A farm session that is acknowledged by the miner but never gets a verified
   turn stays on "SESSION RUNNING" until the SDK gives up, which can be the
   whole channel lifetime (about 35 minutes at the observed block time). The
   9:43 WAT session on Dec 11 looked stuck for exactly that reason. The
   watchdog only reports: after WARN_AFTER_MS with no verified turn it says
   so and names the time the refund opens, and once that time has passed it
   points to the Reclaim escrow button. It never signs or submits anything. */
(function (root) {
  var WARN_AFTER_MS = 3 * 60 * 1000;
  /* Channel lifetime is 1200 blocks. Blocks are nominally 1 s apart, but on
     Dec 11 they averaged about 1.75 s, so the estimate uses 2 s per block
     and errs late rather than early. A refund time read from the chain by
     the saved-status check replaces the estimate when it is available. */
  var MAX_DURATION_BLOCKS = 1200;
  var EST_BLOCK_MS = 2000;
  var TICK_MS = 15000;

  function estimateRefundAt(startedAt) {
    return Number(startedAt) + MAX_DURATION_BLOCKS * EST_BLOCK_MS;
  }

  function formatLocalTime(ms) {
    var d = new Date(Number(ms));
    if (isNaN(d.getTime())) return 'its on-chain deadline';
    try {
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch (e) { return d.toTimeString().slice(0, 5); }
  }

  /* state: { startedAt, now, refundAt?, refundable?, elapsedText? }
     Returns null while nothing needs saying, otherwise
     { phase: 'waiting' | 'refundable', text }. */
  function watchdogMessage(state) {
    state = state || {};
    var startedAt = Number(state.startedAt), now = Number(state.now);
    if (!isFinite(startedAt) || !isFinite(now)) return null;
    var elapsed = now - startedAt;
    if (elapsed < WARN_AFTER_MS) return null;
    var refundAt = Number(state.refundAt) > 0 ? Number(state.refundAt) : estimateRefundAt(startedAt);
    var mins = Math.floor(elapsed / 60000);
    var waited = 'still waiting after ' + mins + ' min';
    if (state.refundable || now >= refundAt) {
      return { phase: 'refundable', refundAt: refundAt,
        text: 'No verified turn yet (' + waited + '). The refund is open now: tap the Reclaim escrow button to get the escrow back to your wallet.' };
    }
    return { phase: 'waiting', refundAt: refundAt,
      text: 'No verified turn yet (' + waited + '). Refundable at ' + formatLocalTime(refundAt) +
        ' if it does not settle. You can leave and come back; the saved status keeps checking.' };
  }

  root.FruitFlopWatchdog = {
    WARN_AFTER_MS: WARN_AFTER_MS,
    MAX_DURATION_BLOCKS: MAX_DURATION_BLOCKS,
    EST_BLOCK_MS: EST_BLOCK_MS,
    TICK_MS: TICK_MS,
    estimateRefundAt: estimateRefundAt,
    formatLocalTime: formatLocalTime,
    watchdogMessage: watchdogMessage
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
