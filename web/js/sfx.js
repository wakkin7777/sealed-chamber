// Sound for Sealed Chamber. Every cue is synthesised with the Web Audio API: no audio files.
// Cue -> dry bus (+ a send to a small room reverb) -> master gain -> limiter -> speakers.
// One AudioContext, created on the player's first press. Levels were set with renderCue()
// and a meter (peak / loudest 200 ms), not by ear.

const MUTE_KEY = "sc-muted";
const LEVEL = 0.6;

const rnd = (a, b) => a + Math.random() * (b - a);

function noiseBuffer(c, seconds = 2.5) {
  const buf = c.createBuffer(1, Math.floor(c.sampleRate * seconds), c.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  return buf;
}

function roomBuffer(c, seconds = 1.5) {
  const len = Math.floor(c.sampleRate * seconds);
  const buf = c.createBuffer(2, len, c.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 3.5) * 0.5;
  }
  return buf;
}

/** The master chain, on a live or an offline context. */
export function buildChain(c, level = LEVEL) {
  const master = c.createGain();
  master.gain.value = level;
  const limiter = c.createDynamicsCompressor();
  limiter.threshold.value = -6;
  limiter.knee.value = 3;
  limiter.ratio.value = 16;
  limiter.attack.value = 0.002;
  limiter.release.value = 0.12;
  const out = c.createGain();
  out.gain.value = 0.75; // the compressor adds make-up gain of its own; this keeps peaks under -1 dBFS
  master.connect(limiter).connect(out).connect(c.destination);

  const dry = c.createGain();
  dry.connect(master);
  const room = c.createConvolver();
  room.buffer = roomBuffer(c);
  const roomTone = c.createBiquadFilter();
  roomTone.type = "lowpass";
  roomTone.frequency.value = 3200;
  const wet = c.createGain();
  wet.connect(room).connect(roomTone).connect(master);
  return { c, master, dry, wet, noise: noiseBuffer(c) };
}

// ---------- building blocks ----------
function voice(k, send = 0) {
  const g = k.c.createGain();
  g.connect(k.dry);
  if (send) {
    const s = k.c.createGain();
    s.gain.value = send;
    g.connect(s);
    s.connect(k.wet);
  }
  return g;
}

function shape(c, t, attack, peak, decay) {
  const g = c.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(peak, t + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
  return g;
}

function panned(c, node, p) {
  if (!p || !c.createStereoPanner) return node;
  const s = c.createStereoPanner();
  s.pan.value = p;
  node.connect(s);
  return s;
}

function tone(k, out, t, { type = "sine", f, to = f, attack = 0.002, peak = 0.3, decay = 0.2, p = 0 }) {
  const c = k.c;
  const osc = c.createOscillator();
  osc.type = type;
  osc.frequency.setValueAtTime(f, t);
  if (to !== f) osc.frequency.exponentialRampToValueAtTime(to, t + attack + decay);
  const g = shape(c, t, attack, peak, decay);
  osc.connect(g);
  panned(c, g, p).connect(out);
  osc.start(t);
  osc.stop(t + attack + decay + 0.02);
  return osc;
}

function noise(k, out, t, { type = "bandpass", f = 2000, to = f, q, attack = 0.001, peak = 0.3, decay = 0.05, p = 0 }) {
  const c = k.c;
  const src = c.createBufferSource();
  src.buffer = k.noise;
  const flt = c.createBiquadFilter();
  flt.type = type;
  flt.Q.value = q ?? (type === "bandpass" ? 1 : 0.7);
  flt.frequency.setValueAtTime(f, t);
  if (to !== f) flt.frequency.exponentialRampToValueAtTime(to, t + attack + decay);
  const g = shape(c, t, attack, peak, decay);
  src.connect(flt).connect(g);
  panned(c, g, p).connect(out);
  const len = attack + decay + 0.02;
  src.start(t, rnd(0, Math.max(0, k.noise.duration - len - 0.01)), len);
}

function bell(k, out, t, f, peak, decay) {
  tone(k, out, t, { f, peak, decay, attack: 0.004 });
  tone(k, out, t, { f: f * 2, peak: peak * 0.35, decay: decay * 0.6, attack: 0.003 });
  tone(k, out, t, { f: f * 3.01, peak: peak * 0.12, decay: decay * 0.35, attack: 0.002 });
}

// ---------- the cues ----------
const CUES = {
  // any button press: a soft, short tick
  ui(k, t) {
    const v = voice(k, 0.04);
    tone(k, v, t, { type: "triangle", f: 1700, to: 1100, peak: 0.1, decay: 0.03 });
    noise(k, v, t, { type: "highpass", f: 4500, peak: 0.04, decay: 0.01 });
  },

  // a stack of clay chips pushed onto the felt
  chip(k, t) {
    const v = voice(k, 0.12);
    noise(k, v, t, { type: "lowpass", f: 1800, to: 700, attack: 0.02, peak: 0.08, decay: 0.12 });
    const n = 3 + Math.floor(Math.random() * 3);
    let at = t + 0.06;
    for (let i = 0; i < n; i++) {
      const p = rnd(-0.25, 0.25);
      noise(k, v, at, { f: rnd(2600, 4200), q: 7, peak: rnd(0.5, 0.7), decay: 0.025, p });
      tone(k, v, at, { f: rnd(3800, 5200), to: rnd(3300, 3700), peak: 0.08, decay: 0.05, p });
      tone(k, v, at, { type: "triangle", f: rnd(800, 1100), peak: 0.1, decay: 0.03, p });
      at += rnd(0.04, 0.09);
    }
  },

  // one ratchet click of the turning cylinder (alternate clicks sit a little higher)
  tick(k, t, i = 0) {
    const v = voice(k, 0.08);
    const up = i % 2 ? 1.12 : 1;
    noise(k, v, t, { f: 3200 * up, q: 4, peak: 0.32, decay: 0.01 });
    tone(k, v, t, { type: "triangle", f: 1100 * up, to: 800 * up, peak: 0.12, decay: 0.018 });
  },

  // the cylinder drops into a chamber and locks
  lock(k, t) {
    const v = voice(k, 0.25);
    noise(k, v, t, { f: 1900, q: 2, peak: 0.45, decay: 0.03 });
    tone(k, v, t, { f: 320, to: 150, peak: 0.3, decay: 0.07 });
    tone(k, v, t + 0.003, { f: 2650, peak: 0.04, decay: 0.16 });
  },

  // the hammer is pulled back: click, then a heavier clack
  hammer(k, t) {
    const v = voice(k, 0.2);
    noise(k, v, t, { f: 3000, q: 4, peak: 0.25, decay: 0.012 });
    tone(k, v, t, { type: "triangle", f: 1300, to: 900, peak: 0.08, decay: 0.02 });
    noise(k, v, t + 0.12, { f: 1700, q: 2.5, peak: 0.5, decay: 0.022 });
    tone(k, v, t + 0.12, { f: 260, to: 150, peak: 0.22, decay: 0.05 });
    tone(k, v, t + 0.122, { f: 2900, peak: 0.03, decay: 0.12 });
  },

  // live round: a crack, the blast, a chest thump with harmonics for small speakers, then the room
  bang(k, t) {
    const v = voice(k, 0.55);
    noise(k, v, t, { type: "highpass", f: 1800, peak: 1.0, attack: 0.0005, decay: 0.025 });
    noise(k, v, t, { type: "lowpass", f: 7000, to: 260, peak: 0.85, decay: 0.55 });
    tone(k, v, t, { f: 150, to: 42, peak: 0.95, decay: 0.4 });
    tone(k, v, t, { type: "triangle", f: 300, to: 84, peak: 0.25, decay: 0.25 });
    noise(k, voice(k, 0.2), t + 0.03, { type: "lowpass", f: 900, to: 120, attack: 0.05, peak: 0.16, decay: 1.4 });
  },

  // blank: the hammer falls on nothing
  dry(k, t) {
    const v = voice(k, 0.3);
    noise(k, v, t, { f: 2400, q: 4, peak: 0.85, decay: 0.014 });
    noise(k, v, t + 0.006, { type: "highpass", f: 6000, peak: 0.3, decay: 0.008 });
    tone(k, v, t, { type: "triangle", f: 1500, to: 820, peak: 0.3, decay: 0.045 });
    tone(k, v, t, { f: 210, to: 120, peak: 0.35, decay: 0.06 });
    tone(k, v, t + 0.002, { f: 3100, peak: 0.035, decay: 0.22 });
  },

  // dodge: air moving left to right, then the ejected shell bouncing on the table
  whoosh(k, t) {
    const c = k.c;
    const v = voice(k, 0.15);
    const src = c.createBufferSource();
    src.buffer = k.noise;
    const flt = c.createBiquadFilter();
    flt.type = "bandpass";
    flt.Q.value = 1.3;
    flt.frequency.setValueAtTime(350, t);
    flt.frequency.exponentialRampToValueAtTime(2600, t + 0.22);
    flt.frequency.exponentialRampToValueAtTime(500, t + 0.5);
    const g = c.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.55, t + 0.2);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.52);
    let node = src.connect(flt).connect(g);
    if (c.createStereoPanner) {
      const pan = c.createStereoPanner();
      pan.pan.setValueAtTime(-0.7, t);
      pan.pan.linearRampToValueAtTime(0.7, t + 0.5);
      node = node.connect(pan);
    }
    node.connect(v);
    src.start(t, rnd(0, 1.5), 0.6);
    [0.42, 0.58, 0.69, 0.76].forEach((d, i) => {
      tone(k, v, t + d, { f: 3400 + i * 90, peak: 0.07 / (i + 1), decay: 0.09, p: 0.6 });
      tone(k, v, t + d, { f: 5150 + i * 70, peak: 0.04 / (i + 1), decay: 0.05, p: 0.6 });
    });
  },

  // you won the bid: two rising bell notes and chips sliding your way
  bidWon(k, t) {
    const v = voice(k, 0.25);
    bell(k, v, t, 392.0, 0.16, 0.5);
    bell(k, v, t + 0.11, 587.33, 0.16, 0.8);
    CUES.chip(k, t + 0.05);
  },

  // the House won the bid and aims at you: a low swell, then the hammer
  aimed(k, t) {
    const v = voice(k, 0.3);
    tone(k, v, t, { type: "triangle", f: 110, to: 98, attack: 0.02, peak: 0.28, decay: 1.1 });
    tone(k, v, t, { f: 220, to: 207.65, attack: 0.02, peak: 0.12, decay: 0.9 });
    CUES.hammer(k, t + 0.3);
  },

  // the House won the bid and turns the gun on itself
  houseSelf(k, t) {
    const v = voice(k, 0.3);
    bell(k, v, t, 196.0, 0.14, 0.9);
    CUES.hammer(k, t + 0.25);
  },

  // a private peek: the wax seal cracks, then dread (live) or relief (blank)
  peek(k, t, live) {
    const v = voice(k, 0.2);
    for (let i = 0; i < 14; i++) noise(k, v, t + rnd(0, 0.18), { f: rnd(1800, 3500), q: 3, peak: rnd(0.08, 0.18), decay: 0.006 });
    if (live) {
      tone(k, v, t + 0.2, { f: 98, attack: 0.05, peak: 0.22, decay: 1.3 });
      tone(k, v, t + 0.2, { f: 103.5, attack: 0.05, peak: 0.18, decay: 1.3 });
      tone(k, v, t + 0.2, { type: "triangle", f: 196, attack: 0.05, peak: 0.08, decay: 1.0 });
    } else {
      bell(k, v, t + 0.2, 880, 0.07, 0.7);
      bell(k, v, t + 0.2, 1318.5, 0.04, 0.6);
    }
  },

  // six shells slide in, the cylinder snaps shut, chips are paid out
  reload(k, t) {
    const v = voice(k, 0.2);
    for (let i = 0; i < 6; i++) {
      noise(k, v, t + i * 0.11, { f: 3000, q: 5, peak: 0.25, decay: 0.02 });
      tone(k, v, t + i * 0.11, { type: "triangle", f: 1900, to: 1400, peak: 0.08, decay: 0.03 });
    }
    CUES.lock(k, t + 0.75);
    CUES.chip(k, t + 0.95);
  },

  // a heartbeat while the House is aiming at you
  heart(k, t) {
    const v = voice(k, 0);
    tone(k, v, t, { f: 64, to: 46, attack: 0.008, peak: 0.5, decay: 0.16 });
    tone(k, v, t, { type: "triangle", f: 128, to: 92, attack: 0.008, peak: 0.12, decay: 0.12 });
    tone(k, v, t + 0.23, { f: 58, to: 44, attack: 0.008, peak: 0.36, decay: 0.2 });
    tone(k, v, t + 0.23, { type: "triangle", f: 116, to: 88, attack: 0.008, peak: 0.08, decay: 0.15 });
  },

  // match won: a bright arpeggio, a held chord and a pile of chips
  win(k, t) {
    const v = voice(k, 0.3);
    [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => {
      bell(k, v, t + i * 0.1, f, 0.13, 0.45);
      tone(k, v, t + i * 0.1, { type: "triangle", f: f / 2, peak: 0.05, decay: 0.15 });
    });
    [523.25, 659.25, 783.99, 1046.5].forEach((f) => bell(k, v, t + 0.5, f, 0.08, 1.4));
    tone(k, v, t + 0.5, { type: "triangle", f: 130.81, attack: 0.01, peak: 0.22, decay: 1.4 });
    CUES.chip(k, t + 0.55);
    CUES.chip(k, t + 0.8);
  },

  // match lost: four falling notes, the last one held and wavering, over a low drone
  lose(k, t) {
    const c = k.c;
    const v = voice(k, 0.35);
    const lp = c.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 1100;
    lp.connect(v);
    const notes = [329.63, 311.13, 293.66, 277.18];
    notes.forEach((f, i) => {
      const last = i === notes.length - 1;
      const at = t + i * 0.36;
      const osc = tone(k, lp, at, { type: "sawtooth", f, attack: 0.03, peak: 0.12, decay: last ? 1.5 : 0.32 });
      tone(k, v, at, { f: f / 2, attack: 0.03, peak: 0.1, decay: last ? 1.5 : 0.32 });
      if (last) {
        const lfo = c.createOscillator();
        lfo.frequency.value = 5;
        const depth = c.createGain();
        depth.gain.value = 14;
        lfo.connect(depth).connect(osc.detune);
        lfo.start(at + 0.25);
        lfo.stop(at + 1.6);
      }
    });
    tone(k, v, t, { type: "triangle", f: 55, attack: 0.05, peak: 0.25, decay: 2.4 });
  },
};

// ---------- live context ----------
let ctx = null;
let chain = null;
let muted = (() => {
  try {
    return localStorage.getItem(MUTE_KEY) === "1";
  } catch {
    return false;
  }
})();
let heartTimer = 0;

function ensure() {
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try {
      ctx = new AC({ latencyHint: "interactive" });
    } catch {
      return null;
    }
    chain = buildChain(ctx, muted ? 0 : LEVEL);
  }
  if (ctx.state !== "running" && ctx.state !== "closed") ctx.resume().catch(() => {});
  return ctx;
}

// The browser only lets sound start from a press, so the context is made on the first one.
for (const type of ["pointerdown", "keydown", "touchend"]) window.addEventListener(type, ensure, { capture: true, passive: true });
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && ctx && ctx.state !== "running" && ctx.state !== "closed") ctx.resume().catch(() => {});
});

function play(name, ...args) {
  if (muted) return;
  const c = ensure();
  if (!c || !chain) return;
  try {
    CUES[name](chain, c.currentTime + 0.01, ...args);
  } catch (e) {
    console.warn(`sfx ${name}:`, e);
  }
}

export const sfx = {
  get muted() {
    return muted;
  },
  setMuted(on) {
    muted = Boolean(on);
    try {
      localStorage.setItem(MUTE_KEY, muted ? "1" : "0");
    } catch {}
    if (muted) sfx.heartStop();
    if (chain) chain.master.gain.setTargetAtTime(muted ? 0 : LEVEL, ctx.currentTime, 0.03);
  },
  ui: () => play("ui"),
  chip: () => play("chip"),
  tick: (i) => play("tick", i),
  lock: () => play("lock"),
  hammer: () => play("hammer"),
  bang: () => play("bang"),
  dry: () => play("dry"),
  whoosh: () => play("whoosh"),
  bidWon: () => play("bidWon"),
  aimed: () => play("aimed"),
  houseSelf: () => play("houseSelf"),
  peek: (live) => play("peek", live),
  reload: () => play("reload"),
  win: () => play("win"),
  lose: () => play("lose"),
  /** Heartbeat about once a second while the player decides, at most 24 beats. */
  heartStart() {
    sfx.heartStop();
    let beats = 0;
    const beat = () => (++beats > 24 ? sfx.heartStop() : play("heart"));
    beat();
    heartTimer = setInterval(beat, 1000);
  },
  heartStop() {
    clearInterval(heartTimer);
    heartTimer = 0;
  },
};

/** Render one cue offline through the same chain, for level checks without ears. */
export async function renderCue(name, seconds = 3, ...args) {
  const sr = 48000;
  const c = new OfflineAudioContext(2, Math.ceil(sr * seconds), sr);
  CUES[name](buildChain(c), 0.02, ...args);
  return c.startRendering();
}
export const CUE_NAMES = Object.keys(CUES);
