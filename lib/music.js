/* FruitFLOP in-game music.
   Original chiptune loop synthesized with the Web Audio API in the page.
   No audio files, no network, no secrets. Pure pattern/state helpers are
   exported for node tests; the player is created by the page.

   The loop is 8 bars of 4/4 at 132 BPM (about 14.5 s), in C major:
   a square-wave lead, a triangle-wave bass on eighth notes, and light
   percussion (kick, snare, hi-hat) made from short oscillator/noise bursts.
   Timing uses a lookahead scheduler: a short timer wakes often and queues
   every step that falls inside the next fraction of a second at exact
   AudioContext times, so the tempo does not drift with timer jitter and
   the loop restarts exactly on the bar line. */
(function (root) {
  var STORAGE_KEY = 'fruitflop.music.v1';

  var BPM = 132;
  var STEPS_PER_BAR = 16;          /* sixteenth notes */
  var BARS = 8;
  var STEPS = STEPS_PER_BAR * BARS;
  var STEP_SECONDS = 60 / BPM / 4;

  /* Lead melody, one MIDI note per sixteenth step, 0 = rest.
     I - vi - IV - V, then I - vi - ii - V, resolving back to C. */
  var LEAD = [
    72, 0, 76, 0, 79, 0, 76, 0,  81, 0, 79, 76, 74, 0, 72, 0,   /* C  */
    69, 0, 72, 0, 76, 0, 72, 0,  77, 0, 76, 72, 71, 0, 69, 0,   /* Am */
    77, 0, 81, 0, 84, 0, 81, 0,  79, 0, 77, 76, 74, 0, 77, 0,   /* F  */
    74, 0, 77, 0, 79, 0, 83, 0,  81, 79, 77, 0, 74, 0, 71, 0,   /* G  */
    72, 0, 76, 0, 79, 0, 84, 0,  83, 0, 81, 79, 76, 0, 79, 0,   /* C  */
    81, 0, 79, 0, 76, 0, 72, 0,  74, 76, 77, 0, 76, 0, 72, 0,   /* Am */
    74, 0, 77, 0, 81, 0, 77, 0,  76, 0, 74, 72, 74, 0, 77, 0,   /* Dm */
    79, 0, 77, 0, 74, 0, 71, 0,  74, 0, 77, 0, 79, 0, 83, 81    /* G  */
  ];

  /* Bass roots per bar (MIDI), played as root / fifth alternating eighths. */
  var BASS_ROOTS = [48, 45, 41, 43, 48, 45, 50, 43];
  var BASS = [];
  for (var b = 0; b < BARS; b++) {
    for (var s = 0; s < STEPS_PER_BAR; s++) {
      if (s % 2 !== 0) { BASS.push(0); continue; }
      var eighth = s / 2;
      BASS.push(eighth % 2 === 0 ? BASS_ROOTS[b] : BASS_ROOTS[b] + 7);
    }
  }

  /* Drums: one character per step. K kick, S snare, H hat, . none. */
  var DRUM_BAR = 'K.H.S.H.K.H.S.HH';
  var DRUMS = '';
  for (var d = 0; d < BARS; d++) DRUMS += DRUM_BAR;

  /* Per-voice peak levels before the master gain. Effects use 0.045-0.14,
     so music stays well under them. */
  var LEVELS = { lead: 0.07, bass: 0.11, kick: 0.16, snare: 0.07, hat: 0.025 };
  var MASTER_GAIN = 0.32;

  var LOOKAHEAD_SECONDS = 0.15;
  var TICK_MS = 40;
  var START_DELAY = 0.06;

  function midiToFreq(m) { return 440 * Math.pow(2, (m - 69) / 12); }

  /* Stored toggle: default on. Only an explicit "off" mutes music. */
  function parseEnabled(raw) {
    if (raw === null || raw === undefined) return true;
    var v = String(raw).trim().toLowerCase();
    return !(v === 'off' || v === '0' || v === 'false' || v === 'muted');
  }
  function serializeEnabled(on) { return on ? 'on' : 'off'; }

  function readEnabled(storage) {
    try { return parseEnabled(storage ? storage.getItem(STORAGE_KEY) : null); }
    catch (e) { return true; }
  }
  function writeEnabled(storage, on) {
    try { if (storage) storage.setItem(STORAGE_KEY, serializeEnabled(on)); }
    catch (e) {}
  }

  /* Events for one loop: [{ step, time, voice, midi?, drum? }...].
     time is seconds from the loop start. Pure, used by tests. */
  function buildLoop() {
    var events = [];
    for (var i = 0; i < STEPS; i++) {
      var t = i * STEP_SECONDS;
      if (LEAD[i]) events.push({ step: i, time: t, voice: 'lead', midi: LEAD[i] });
      if (BASS[i]) events.push({ step: i, time: t, voice: 'bass', midi: BASS[i] });
      var c = DRUMS.charAt(i);
      if (c === 'K') events.push({ step: i, time: t, voice: 'kick', drum: c });
      else if (c === 'S') events.push({ step: i, time: t, voice: 'snare', drum: c });
      else if (c === 'H') events.push({ step: i, time: t, voice: 'hat', drum: c });
    }
    return events;
  }

  function loopSeconds() { return STEPS * STEP_SECONDS; }

  /* opts: { getContext(): AudioContext|null, storage, isSoundOn(): bool } */
  function createPlayer(opts) {
    opts = opts || {};
    var storage = opts.storage || null;
    var isSoundOn = opts.isSoundOn || function () { return true; };
    var getContext = opts.getContext || function () { return null; };

    var enabled = readEnabled(storage);
    var wantPlay = false;       /* a round is running on the Play tab */
    var running = false;        /* scheduler is active */
    var ctx = null, master = null, comp = null, noiseBuf = null;
    var timer = null, step = 0, nextStepTime = 0;
    var live = [];              /* sources scheduled and not yet ended */
    var scheduledSteps = 0;     /* for tests */
    var gestureArmed = false;
    var listeners = [];

    function emit() {
      for (var i = 0; i < listeners.length; i++) { try { listeners[i](state()); } catch (e) {} }
    }

    function ensureGraph(c) {
      if (ctx === c && master) return true;
      try {
        ctx = c;
        comp = ctx.createDynamicsCompressor ? ctx.createDynamicsCompressor() : null;
        master = ctx.createGain();
        master.gain.value = 0;
        if (comp) { master.connect(comp); comp.connect(ctx.destination); }
        else master.connect(ctx.destination);
        var len = Math.floor(ctx.sampleRate * 0.1);
        noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
        var data = noiseBuf.getChannelData(0);
        for (var i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
        return true;
      } catch (e) { master = null; return false; }
    }

    function track(src, nodes) {
      live.push(src);
      src.onended = function () {
        var k = live.indexOf(src);
        if (k >= 0) live.splice(k, 1);
        try { src.disconnect(); } catch (e) {}
        for (var j = 0; j < nodes.length; j++) { try { nodes[j].disconnect(); } catch (e) {} }
      };
    }

    function envGain(t, peak, attack, dur) {
      var g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(peak, t + attack);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      g.connect(master);
      return g;
    }

    function tone(t, midi, type, peak, dur, attack) {
      var o = ctx.createOscillator(), g = envGain(t, peak, attack || 0.005, dur);
      o.type = type;
      o.frequency.setValueAtTime(midiToFreq(midi), t);
      o.connect(g);
      o.start(t); o.stop(t + dur + 0.02);
      track(o, [g]);
    }

    function kick(t) {
      var o = ctx.createOscillator(), g = envGain(t, LEVELS.kick, 0.003, 0.16);
      o.type = 'sine';
      o.frequency.setValueAtTime(150, t);
      o.frequency.exponentialRampToValueAtTime(45, t + 0.12);
      o.connect(g);
      o.start(t); o.stop(t + 0.18);
      track(o, [g]);
    }

    function noise(t, peak, dur, filterType, freq) {
      var n = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = envGain(t, peak, 0.002, dur);
      n.buffer = noiseBuf;
      f.type = filterType; f.frequency.value = freq;
      n.connect(f); f.connect(g);
      n.start(t); n.stop(t + dur + 0.02);
      track(n, [f, g]);
    }

    function scheduleStep(i, t) {
      scheduledSteps++;
      if (LEAD[i]) tone(t, LEAD[i], 'square', LEVELS.lead, STEP_SECONDS * 1.7, 0.006);
      if (BASS[i]) tone(t, BASS[i], 'triangle', LEVELS.bass, STEP_SECONDS * 1.8, 0.004);
      var c = DRUMS.charAt(i);
      if (c === 'K') kick(t);
      else if (c === 'S') noise(t, LEVELS.snare, 0.11, 'bandpass', 1800);
      else if (c === 'H') noise(t, LEVELS.hat, 0.035, 'highpass', 7000);
    }

    function tick() {
      if (!running || !ctx) return;
      var now = ctx.currentTime;
      /* If the clock jumped far ahead (tab throttled, context stalled),
         skip the missed steps instead of firing them all at once. */
      if (nextStepTime < now - 0.05) {
        var missed = Math.ceil((now + START_DELAY - nextStepTime) / STEP_SECONDS);
        step = (step + missed) % STEPS;
        nextStepTime += missed * STEP_SECONDS;
      }
      while (nextStepTime < now + LOOKAHEAD_SECONDS) {
        scheduleStep(step, nextStepTime);
        step = (step + 1) % STEPS;
        nextStepTime += STEP_SECONDS;
      }
    }

    function setMaster(value, ramp) {
      if (!master || !ctx) return;
      try {
        var g = master.gain, now = ctx.currentTime;
        if (g.cancelScheduledValues) g.cancelScheduledValues(now);
        g.setValueAtTime(g.value, now);
        g.linearRampToValueAtTime(value, now + (ramp || 0.05));
      } catch (e) {}
    }

    function stopSources() {
      var list = live.slice();
      live = [];
      for (var i = 0; i < list.length; i++) {
        try { list[i].onended = null; list[i].stop(); } catch (e) {}
        try { list[i].disconnect(); } catch (e) {}
      }
    }

    function hidden() {
      try { return typeof document !== 'undefined' && document.visibilityState === 'hidden'; }
      catch (e) { return false; }
    }

    function hasGesture() {
      try {
        var ua = typeof navigator !== 'undefined' && navigator.userActivation;
        if (ua) return !!(ua.isActive || ua.hasBeenActive);
      } catch (e) {}
      return false;
    }

    /* A round can auto-start from routing (reload on #/play/...) with no tap
       yet. Browsers keep audio suspended until a gesture, so wait for one. */
    function armGesture() {
      if (gestureArmed || typeof document === 'undefined' || !document.addEventListener) return;
      gestureArmed = true;
      var onGesture = function () {
        document.removeEventListener('pointerdown', onGesture, true);
        document.removeEventListener('keydown', onGesture, true);
        document.removeEventListener('touchend', onGesture, true);
        gestureArmed = false;
        sync();
      };
      document.addEventListener('pointerdown', onGesture, true);
      document.addEventListener('keydown', onGesture, true);
      document.addEventListener('touchend', onGesture, true);
    }

    function startScheduler(resetPosition) {
      var c = null;
      try { c = getContext(); } catch (e) { c = null; }
      if (!c || !ensureGraph(c)) return;
      if (c.state === 'suspended' && c.resume) { try { var p = c.resume(); if (p && p.catch) p.catch(function () {}); } catch (e) {} }
      if (resetPosition) { step = 0; }
      nextStepTime = c.currentTime + START_DELAY;
      running = true;
      setMaster(MASTER_GAIN, 0.08);
      tick();
      timer = setInterval(tick, TICK_MS);
    }

    function stopScheduler() {
      if (timer !== null) { clearInterval(timer); timer = null; }
      if (running) setMaster(0, 0.04);
      running = false;
      stopSources();
    }

    /* Decide whether music should be audible right now. */
    function sync() {
      var should = wantPlay && enabled && isSoundOn() && !hidden();
      if (should && !running) {
        var c = null;
        try { c = getContext(); } catch (e) {}
        if (c && c.state === 'suspended' && !hasGesture()) { armGesture(); emit(); return; }
        startScheduler(true);
      } else if (!should && running) {
        stopScheduler();
      }
      emit();
    }

    function state() {
      return {
        enabled: enabled,
        wantPlay: wantPlay,
        running: running,
        liveNodes: live.length,
        scheduledSteps: scheduledSteps,
        step: step,
        contextState: ctx ? ctx.state : null,
        masterGain: master ? master.gain.value : 0,
        waitingForGesture: gestureArmed
      };
    }

    return {
      /* Called by the page when a round starts. */
      play: function () { wantPlay = true; sync(); },
      /* Called when the round ends, the batch finishes, or the player leaves Play. */
      stop: function () { wantPlay = false; sync(); },
      /* visibilitychange, global sound toggle, etc. */
      refresh: function () { sync(); },
      setEnabled: function (on) {
        enabled = !!on;
        writeEnabled(storage, enabled);
        sync();
        return enabled;
      },
      toggle: function () { return this.setEnabled(!enabled); },
      isEnabled: function () { return enabled; },
      isRunning: function () { return running; },
      state: state,
      onChange: function (fn) { if (typeof fn === 'function') listeners.push(fn); }
    };
  }

  root.FruitFlopMusic = {
    STORAGE_KEY: STORAGE_KEY,
    BPM: BPM,
    STEPS: STEPS,
    STEP_SECONDS: STEP_SECONDS,
    MASTER_GAIN: MASTER_GAIN,
    LEAD: LEAD,
    BASS: BASS,
    DRUMS: DRUMS,
    midiToFreq: midiToFreq,
    parseEnabled: parseEnabled,
    serializeEnabled: serializeEnabled,
    readEnabled: readEnabled,
    writeEnabled: writeEnabled,
    buildLoop: buildLoop,
    loopSeconds: loopSeconds,
    createPlayer: createPlayer
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
