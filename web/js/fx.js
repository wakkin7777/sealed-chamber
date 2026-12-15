// Table effects for Sealed Chamber: the cylinder that turns while the chain works, the three-step
// progress panel, big result banners and the glow on the next button to press.
// The markup lives in index.html (#cylinder, #wait, #banner); the look in style.css.
import { sfx } from "./sfx.js";

const $ = (id) => document.getElementById(id);
const calm = () => Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);

function pick(list, not) {
  let s = list[0];
  for (let i = 0; i < 6; i++) {
    s = list[Math.floor(Math.random() * list.length)];
    if (s !== not) break;
  }
  return s;
}

// What the House mutters while you wait: a few for any step, a few for each step.
const LINES = {
  any: [
    "The House is thinking.",
    "Encrypted. Even I can't see it.",
    "Patience. The chamber doesn't rush.",
    "Tick. Tick. Tick.",
    "Hold your nerve.",
    "Six shells. No witnesses.",
  ],
  1: ["Your move is on its way to Sepolia.", "A block takes about twelve seconds. I can wait.", "Sealed before it ever left your hands."],
  2: ["The Zama network does its math in the dark.", "Nobody reads the numbers. Not even me.", "Somewhere, a key is turning."],
  3: ["Here it comes.", "The seal is cracking.", "Look at the cylinder, not at me."],
};

// ---------- the cylinder ----------
const SPIN = 40; // degrees a second at full speed, about nine seconds a turn
const TICK = 15; // one ratchet click every 15 degrees
const REST = 30; // at rest a seal sits under the notch: 30 + n * 60 degrees
const cyl = { angle: REST, speed: 0, mode: "idle", raf: 0, last: 0, from: 0, to: 0, t0: 0, done: null, guard: 0 };

function setAngle(a) {
  const crossed = Math.floor(a / TICK) > Math.floor(cyl.angle / TICK);
  cyl.angle = a;
  if (crossed) sfx.tick(Math.floor(a / TICK));
  const el = $("cylinder");
  if (el && !calm()) el.style.transform = `rotate(${a.toFixed(2)}deg)`;
}

function finishSettle() {
  if (cyl.mode !== "settle") return;
  clearTimeout(cyl.guard);
  cancelAnimationFrame(cyl.raf);
  setAngle(cyl.to);
  cyl.angle = cyl.to % 360;
  cyl.mode = "idle";
  cyl.speed = 0;
  sfx.lock();
  const done = cyl.done;
  cyl.done = null;
  done?.();
}

function frame(now) {
  const dt = Math.min(0.05, Math.max(0, (now - cyl.last) / 1000));
  cyl.last = now;
  if (cyl.mode === "spin") {
    cyl.speed = Math.min(SPIN, cyl.speed + SPIN * 2 * dt); // spins up in half a second
    setAngle(cyl.angle + cyl.speed * dt);
  } else if (cyl.mode === "settle") {
    const p = Math.min(1, (now - cyl.t0) / 480);
    if (p >= 1) return finishSettle();
    setAngle(cyl.from + (cyl.to - cyl.from) * (1 - (1 - p) ** 3));
  } else {
    return;
  }
  cyl.raf = requestAnimationFrame(frame);
}

function spin() {
  if (cyl.mode === "spin") return;
  if (cyl.mode === "settle") {
    clearTimeout(cyl.guard);
    const done = cyl.done;
    cyl.done = null;
    done?.();
  }
  cyl.mode = "spin";
  cyl.speed = 0;
  cyl.last = performance.now();
  cancelAnimationFrame(cyl.raf);
  cyl.raf = requestAnimationFrame(frame);
}

/** Slow down into the next chamber and lock. Resolves within 0.7 s even in a background tab. */
function settle() {
  if (cyl.mode !== "spin") return Promise.resolve();
  return new Promise((resolve) => {
    cyl.mode = "settle";
    cyl.from = cyl.angle;
    cyl.t0 = performance.now();
    cyl.to = REST + Math.ceil((cyl.angle + 25 - REST) / 60) * 60;
    cyl.done = resolve;
    cyl.guard = setTimeout(finishSettle, 700);
  });
}

/**
 * Scroll so the table is in view, together with `el` (a button) when both fit on screen: then a whole
 * turn (press, wait, result, next press) plays without scrolling. If they do not fit, `el` wins.
 */
function frameTable(el) {
  const board = $("wait")?.closest(".board");
  if (!board) return;
  const vh = window.innerHeight;
  const b = board.getBoundingClientRect();
  const e = el?.getBoundingClientRect();
  const top = b.top;
  const bottom = e ? Math.max(b.bottom, e.bottom) : b.bottom;
  let to = null;
  if (bottom - top + 36 <= vh) {
    if (top < 12 || bottom > vh - 24) to = window.scrollY + top - 12;
  } else if (e) {
    if (e.top < 60 || e.bottom > vh - 24) to = window.scrollY + e.top - vh * 0.6;
  } else if (b.top < 0 || b.bottom > vh) {
    to = window.scrollY + top - Math.max(12, (vh - b.height) / 2);
  }
  if (to !== null) window.scrollTo({ top: Math.max(0, to), behavior: calm() ? "auto" : "smooth" });
}

// ---------- the waiting panel ----------
const W = { on: false, run: 0, t0: 0, stage: 0, stageT0: 0, times: [], clock: 0, talk: 0, line: "" };

function fmt(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

function paint() {
  if (!W.on) return;
  const now = performance.now();
  $("wait-time").textContent = fmt(now - W.t0);
  document.querySelectorAll("#wait [data-step]").forEach((li) => {
    const n = Number(li.dataset.step);
    const state = n < W.stage ? (W.times[n] == null ? "skip" : "done") : n === W.stage ? "active" : "todo";
    li.className = state;
    li.querySelector(".t").textContent =
      state === "done" ? fmt(W.times[n]) : state === "active" ? fmt(now - W.stageT0) : state === "skip" ? "—" : "";
  });
}

function talk(stage = W.stage) {
  const el = $("wait-line");
  if (!el) return;
  W.line = pick([...LINES.any, ...(LINES[stage] || [])], W.line);
  el.textContent = W.line;
  el.classList.remove("in");
  void el.offsetWidth;
  el.classList.add("in");
}

export const waiting = {
  get active() {
    return W.on;
  },

  /** Show the panel in the middle of the table. stage: 1 Sending, 2 Zama decrypting, 3 Result. */
  start(label, stage = 1, { wallet = false } = {}) {
    const box = $("wait");
    if (!box || $("table")?.hidden) return;
    if (!W.on) {
      W.on = true;
      W.run++;
      W.t0 = performance.now();
      W.stage = 0;
      W.times = [];
      box.hidden = false;
      box.closest(".board")?.classList.add("waiting");
      clearInterval(W.clock);
      clearInterval(W.talk);
      W.clock = setInterval(paint, 250);
      W.talk = setInterval(() => talk(), 4200);
      W.line = LINES.any[0];
      $("wait-line").textContent = W.line;
      spin();
      // the waiting happens on the table: bring it into view (with the pressed button, if both fit)
      const pressed = document.activeElement?.tagName === "BUTTON" ? document.activeElement : null;
      frameTable(pressed);
    }
    $("wait-hint").textContent = wallet ? "Approve each MetaMask popup to keep the table moving." : "";
    this.step(label);
    this.stage(stage);
    paint();
  },

  /** What is happening right now, in a few words. */
  step(text) {
    if (W.on) $("wait-step").textContent = /…$/.test(text) ? text : `${text}…`;
  },

  /** Move the progress bar forward (never back). */
  stage(n) {
    if (!W.on || n <= W.stage) return;
    const now = performance.now();
    if (W.stage) W.times[W.stage] = now - W.stageT0;
    W.stage = n;
    W.stageT0 = now;
    if (n > 1) talk(n);
    paint();
  },

  /** The cylinder locks into a chamber, then the panel goes. */
  async stop() {
    if (!W.on) return;
    W.on = false;
    const run = W.run;
    clearInterval(W.clock);
    clearInterval(W.talk);
    await settle();
    if (W.on || W.run !== run) return; // a new wait began meanwhile
    $("wait").hidden = true;
    $("wait").closest(".board")?.classList.remove("waiting");
  },

  /** Follow the game client's own log lines to know which step the chain is on. */
  fromLog(msg) {
    if (!W.on) return;
    if (/^resolve(Bid|Shot): sent/.test(msg)) {
      this.stage(3);
      this.step("Writing the result on-chain");
    } else if (/^resolve(Bid|Shot): confirmed/.test(msg)) {
      this.stage(3);
      this.step("Opening the seal");
    } else if (/^startGame: confirmed/.test(msg)) {
      this.stage(3);
      this.step("Six shells sealed");
    } else if (/: sent 0x/.test(msg)) {
      this.step("Waiting for Sepolia to confirm");
    } else if (/: confirmed in block/.test(msg)) {
      this.stage(2);
      this.step("Asking the Zama network");
    } else if (/^waiting for the Zama relayer/.test(msg)) {
      this.stage(2);
      const n = Number(msg.match(/\((\d+)\)/)?.[1] || 0);
      this.step(`Zama network decrypting${n ? ` · try ${n + 1}` : ""}`);
    }
  },
};

// ---------- result banners ----------
const queue = [];
const idle = [];
let showing = false;

/**
 * Big word in the middle of the table, one at a time.
 * opts: { sub, tone: "win"|"lose"|"live"|"blank"|"dodge"|"err", sound(), onShow(), shake, hold }
 */
export function banner(word, opts = {}) {
  queue.push({ word, ...opts });
  if (!showing) next();
}

function next() {
  const item = queue.shift();
  const el = $("banner");
  if (!item || !el) {
    showing = false;
    idle.splice(0).forEach((f) => f());
    return;
  }
  showing = true;
  $("banner-word").textContent = item.word;
  $("banner-sub").textContent = item.sub || "";
  el.className = `banner ${item.tone || ""}`;
  el.hidden = false;
  void el.offsetWidth;
  el.classList.add("show");
  try {
    item.sound?.();
    item.onShow?.();
  } catch (e) {
    console.warn(e);
  }
  const board = el.closest(".board");
  if (item.shake && board && !calm()) {
    board.classList.remove("shake");
    void board.offsetWidth;
    board.classList.add("shake");
  }
  setTimeout(() => {
    el.classList.replace("show", "hide");
    setTimeout(() => {
      el.hidden = true;
      el.className = "banner";
      next();
    }, 260);
  }, item.hold ?? 1800);
}

/** Resolves once every queued banner has been shown. */
export function bannersDone() {
  return showing ? new Promise((r) => idle.push(r)) : Promise.resolve();
}

// ---------- the next button ----------
let nudgeRun = 0;

export function clearNudge() {
  nudgeRun++;
  document.querySelectorAll(".nudge").forEach((el) => el.classList.remove("nudge"));
}

/** After the banners, scroll the first of these buttons into view and make them glow. */
export async function nudge(ids) {
  const run = ++nudgeRun;
  document.querySelectorAll(".nudge").forEach((el) => el.classList.remove("nudge"));
  await bannersDone();
  for (let i = 0; i < 80 && document.body.classList.contains("busy"); i++) await new Promise((r) => setTimeout(r, 250));
  if (run !== nudgeRun || document.body.classList.contains("busy")) return;
  const els = ids.map((id) => $(id)).filter((el) => el && !el.disabled && !el.closest("[hidden]"));
  if (!els.length) return;
  els.forEach((el) => el.classList.add("nudge"));
  frameTable(els[els.length - 1]);
  els[0].focus({ preventScroll: true });
}
