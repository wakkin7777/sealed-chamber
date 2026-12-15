// DOM wiring for Sealed Chamber. Plain layout: every visual lives in index.html / style.css,
// so the final art can be dropped in without touching this file.
import { Contract, isAddress } from "./vendor/ethers.min.js";
import { ABI } from "./abi.js";
import { CONFIG } from "./config.js";
import { GameClient, Phase, Actor, Outcome, SHELLS, RULES, privacyLedger } from "./core.js";
import { createFhe } from "./fhe.js";
import { connectMetaMask, sessionWallet, balanceOf, fundSession, withdrawSession } from "./wallet.js";
import { sfx } from "./sfx.js";
import { waiting, banner, bannersDone, nudge, clearNudge } from "./fx.js";

const $ = (id) => document.getElementById(id);
const state = { mm: null, signer: null, client: null, view: null, busy: false, peek: null, chips: null };

// ---------- small helpers ----------
function log(msg) {
  const li = document.createElement("li");
  li.textContent = `${new Date().toLocaleTimeString()}  ${msg}`;
  $("log").prepend(li);
}

function say(line) {
  const el = $("dealer-line");
  el.textContent = line;
  el.classList.remove("pop");
  void el.offsetWidth;
  el.classList.add("pop");
}

function setBusy(on, label = "") {
  state.busy = on;
  document.body.classList.toggle("busy", on);
  $("busy-label").textContent = on ? label : "";
  document.querySelectorAll("button[data-action]").forEach((b) => (b.disabled = on));
}

function errText(e) {
  return e?.shortMessage || e?.reason || e?.info?.error?.message || e?.message || String(e);
}

// stage: where the waiting panel starts (1 Sending to Sepolia, 2 Zama network decrypting, 3 Result)
async function run(label, fn, stage = 1) {
  if (state.busy) return;
  clearNudge();
  sfx.heartStop();
  setBusy(true, label);
  waiting.start(label, stage, { wallet: direct() });
  try {
    await fn();
  } catch (e) {
    console.error(e);
    log(`error: ${errText(e)}`);
    await waiting.stop();
    banner("Jammed", { sub: "Check the log and try again", tone: "err", sound: sfx.dry, onShow: () => say("Something jammed. Check the log and try again.") });
  } finally {
    setBusy(false);
    await refresh().catch(() => {});
    waiting.stop();
  }
}

const direct = () => Boolean(state.signer) && state.signer === state.mm;

// Local memory of what each fired slot turned out to be (the chain keeps it too, as events).
function historyKey() {
  return `sc-history:${CONFIG.CONTRACT_ADDRESS}:${state.client.player}`.toLowerCase();
}
function loadHistory() {
  return JSON.parse(localStorage.getItem(historyKey()) || "{}");
}
function remember(chamberNo, slot, outcome) {
  const h = loadHistory();
  h[chamberNo] = h[chamberNo] || {};
  h[chamberNo][slot] = outcome;
  localStorage.setItem(historyKey(), JSON.stringify(h));
}

// ---------- rendering ----------
function pips(el, n, max) {
  el.innerHTML = "";
  for (let i = 0; i < max; i++) {
    const s = document.createElement("span");
    s.className = "pip" + (i < n ? " on" : "");
    el.append(s);
  }
}

function renderChamber(v) {
  const row = $("chamber");
  row.innerHTML = "";
  const hist = (loadHistory()[v.chamberNo] || {});
  for (let i = 0; i < SHELLS; i++) {
    const slot = document.createElement("div");
    slot.className = "shell";
    if (i < v.cursor) {
      const o = hist[i];
      slot.classList.add(o === Outcome.Live ? "live" : o === Outcome.Blank ? "blank" : o === Outcome.Dodged ? "ejected" : "spent");
      slot.title = o === Outcome.Live ? "Live" : o === Outcome.Blank ? "Blank" : o === Outcome.Dodged ? "Ejected unseen" : "Spent";
    } else {
      slot.classList.add("sealed");
      slot.title = "Sealed";
      if (i === v.cursor && v.phase !== Phase.Over) slot.classList.add("current");
      if (i === v.cursor && state.peek !== null && v.phase === Phase.PlayerAim) {
        slot.classList.add(state.peek ? "peek-live" : "peek-blank");
      }
    }
    row.append(slot);
  }
  const liveLeftMax = v.liveTotal - v.liveFired;
  $("chamber-info").textContent =
    `Chamber ${v.chamberNo} · ${v.liveTotal} live loaded · ${v.liveFired} live / ${v.blankFired} blank fired · ` +
    `${v.ejected} ejected unseen · up to ${liveLeftMax} live in the ${SHELLS - v.cursor} sealed`;
}

function renderActions(v) {
  const phase = v.phase;
  document.querySelectorAll("[data-phase]").forEach((el) => {
    el.hidden = !el.dataset.phase.split(" ").includes(String(phase));
  });
  $("phase-name").textContent = Object.keys(Phase).find((k) => Phase[k] === phase) || "?";
  const bidInput = $("bid-amount");
  if (state.chips !== null) bidInput.max = String(state.chips);
  $("dodge-cost").textContent = String(RULES.dodgeCost);
  $("btn-dodge").disabled = state.busy || (state.chips !== null && state.chips < RULES.dodgeCost);
  if (phase === Phase.Over) {
    $("result").textContent = v.winner === Actor.Player ? "You walked away. The House folds." : "The House keeps the table.";
  }
}

function renderLedger(v) {
  const l = privacyLedger(v);
  $("ledger-public").innerHTML = l.public.map((t) => `<li>${t}</li>`).join("");
  $("ledger-encrypted").innerHTML = l.encrypted.map((t) => `<li>${t}</li>`).join("");
}

async function refresh() {
  if (!state.client) return;
  const v = await state.client.view();
  state.view = v;
  if (v.phase !== Phase.PlayerAim) state.peek = null;
  pips($("player-hp"), v.playerHp, RULES.startHp);
  pips($("house-hp"), v.houseHp, RULES.startHp);
  $("turn").textContent = String(v.turn);
  if (v.phase !== Phase.None) {
    state.chips = await state.client.myChips().catch(() => state.chips);
  }
  $("player-chips").textContent = state.chips === null ? "—" : String(state.chips);
  renderChamber(v);
  renderActions(v);
  renderLedger(v);
  await refreshWallet();
}

async function refreshWallet() {
  const s = sessionWallet();
  $("session-address").textContent = s.address;
  $("session-balance").textContent = Number(await balanceOf(s.address)).toFixed(4);
}

// Paint the board from a view we already hold, the moment a result is known (refresh() follows).
function land(v) {
  state.view = v;
  if (v.phase !== Phase.PlayerAim) state.peek = null;
  pips($("player-hp"), v.playerHp, RULES.startHp);
  pips($("house-hp"), v.houseHp, RULES.startHp);
  $("turn").textContent = String(v.turn);
  renderChamber(v);
  renderActions(v);
}

// The button(s) the player should press next in this phase.
function nextButtons(v) {
  switch (v?.phase) {
    case Phase.Bidding:
      return ["btn-bid"];
    case Phase.BidPending:
    case Phase.ShotPending:
      return ["btn-resolve"];
    case Phase.PlayerAim:
      return state.peek === null ? ["btn-peek"] : ["btn-shoot-house", "btn-shoot-self"];
    case Phase.PlayerRespond:
      return ["btn-dodge", "btn-take"];
    default:
      return ["btn-start"];
  }
}

// What the House says when a result lands.
const HOUSE = {
  bidWon: ["Fine. The shell is yours to read.", "Your number beats mine. Look, if you dare.", "Take it. I'll be watching your hands."],
  aimed: ["My bid. Hold still.", "Mine. Look at me, not the gun.", "I outbid you. Now we find out."],
  houseSelf: ["My bid. Watch closely.", "I'll take this one myself.", "Nerve is cheap when you own the table."],
  liveYou: ["That one had your name on it.", "Sealed, delivered.", "Breathe. You still have a heart left."],
  liveHouse: ["…Lucky.", "You'll pay for that.", "A scratch. The table remembers."],
  nerveYou: ["Nerve pays. Don't let it go to your head.", "Click. Brave or foolish, the chips spend the same."],
  nerveHouse: ["Click. My nerve pays me.", "Empty. I knew it. Did you?"],
  blankAtYou: ["Click. Consider it a gift.", "Empty. Lucky you."],
  blankAtHouse: ["Click. Thanks for the chip.", "Empty. I'll take that chip."],
  dodged: ["Three chips to never know.", "Ejected unseen. We'll never know.", "Cowardice costs the same as courage here."],
  peeked: ["Encrypted. Even I can't see what you saw.", "Your face tells me nothing. Good.", "Only you know. Keep it that way."],
};
const pick = (list) => list[Math.floor(Math.random() * list.length)];

// ---------- setup ----------
async function connect(mode) {
  if (!isAddress(CONFIG.CONTRACT_ADDRESS)) {
    say("No table yet: set CONTRACT_ADDRESS in js/config.js (or open with ?contract=0x...).");
    throw new Error("Contract address missing");
  }
  state.mm = await connectMetaMask();
  $("mm-address").textContent = await state.mm.getAddress();
  state.signer = mode === "direct" ? state.mm : sessionWallet();
  const player = await state.signer.getAddress();
  log(`playing as ${player} (${mode === "direct" ? "MetaMask, one popup per move" : "session wallet, no popups"})`);
  if (mode !== "direct" && Number(await balanceOf(player)) < 0.005) {
    say("Your session wallet is empty. Fund it first, then the table plays without popups.");
  }
  log("loading Zama encryption (first time takes a few seconds)…");
  const fhe = await createFhe({ rpcUrl: CONFIG.RPC_URL, signer: state.signer, contractAddress: CONFIG.CONTRACT_ADDRESS });
  const contract = new Contract(CONFIG.CONTRACT_ADDRESS, ABI, state.signer);
  const clientLog = (m) => {
    log(m);
    waiting.fromLog(m);
  };
  state.client = new GameClient({ contract, contractAddress: CONFIG.CONTRACT_ADDRESS, player, fhe, log: clientLog });
  $("setup").classList.add("connected");
  $("table").hidden = false;
  await refresh();
  const v = state.view;
  if (v.phase === Phase.BidPending || v.phase === Phase.ShotPending) {
    say("A result is still sealed from last time. Press Reveal to finish it.");
  } else if (v.phase === Phase.None || v.phase === Phase.Over) {
    say("Six chambers. Some of them bite. Sit down when you're ready.");
  } else {
    say("Welcome back. The table kept your seat.");
  }
  nudge(nextButtons(v));
}

// ---------- moves ----------
function afterShot(r) {
  const v = r.view;
  const slot = v.phase === Phase.Bidding && v.cursor === 0 ? SHELLS - 1 : v.cursor - 1;
  const chamber = v.cursor === 0 && v.phase !== Phase.Over ? v.chamberNo - 1 : v.chamberNo;
  const outcome = r.dodged ? Outcome.Dodged : r.live ? Outcome.Live : Outcome.Blank;
  remember(chamber, slot, outcome);
  land(v);
  const atYou = v.target === Actor.Player;
  const over = v.phase === Phase.Over;
  if (r.dodged) {
    banner("Dodged", {
      sub: `Ejected unseen · ${atYou ? "you pay" : "the House pays"} ${RULES.dodgeCost} chips`,
      tone: "dodge",
      sound: sfx.whoosh,
      onShow: () => say(pick(HOUSE.dodged)),
    });
  } else if (r.live) {
    const line = over && atYou ? "That one was always going to be yours." : pick(atYou ? HOUSE.liveYou : HOUSE.liveHouse);
    banner("Live!", { sub: atYou ? "You lose a heart" : "The House loses a heart", tone: "live", sound: sfx.bang, shake: true, onShow: () => say(line) });
  } else {
    const self = v.shooter === v.target;
    const sub = self
      ? `Nerve pays · +${RULES.selfBlankBonus} chips ${v.shooter === Actor.Player ? "for you" : "for the House"}`
      : `${atYou ? "You collect" : "The House collects"} +${RULES.nerveBonus} chip`;
    const lines = self ? (v.shooter === Actor.Player ? HOUSE.nerveYou : HOUSE.nerveHouse) : atYou ? HOUSE.blankAtYou : HOUSE.blankAtHouse;
    banner("Blank", { sub, tone: "blank", sound: sfx.dry, onShow: () => say(pick(lines)) });
  }
  if (over) {
    const won = v.winner === Actor.Player;
    banner(won ? "You win" : "The House wins", {
      sub: won ? "The House folds" : "The House keeps the table",
      tone: won ? "win" : "lose",
      sound: won ? sfx.win : sfx.lose,
      hold: 2800,
      onShow: () => say(won ? "You walked away. The House folds." : "The House keeps the table."),
    });
  } else if (v.cursor === 0) {
    log("chamber empty: reloaded, both sides get +3 chips");
    banner("Reload", {
      sub: `Six new sealed shells · +${RULES.reloadChips} chips each`,
      tone: "blank",
      sound: sfx.reload,
      onShow: () => say("Fresh chamber. Same table."),
    });
  }
  nudge(nextButtons(v));
}

function afterBid(r) {
  if (r.playerWins) {
    banner("You won the bid", { sub: "Peek at the shell, then choose a target", tone: "win", sound: sfx.bidWon, onShow: () => say(pick(HOUSE.bidWon)) });
  } else if (r.houseAimsAtPlayer) {
    banner("The House wins the bid", { sub: "It is aiming at you", tone: "lose", sound: sfx.aimed, onShow: () => say(pick(HOUSE.aimed)) });
  } else {
    banner("The House wins the bid", { sub: "It turns the gun on itself", tone: "lose", sound: sfx.houseSelf, onShow: () => say(pick(HOUSE.houseSelf)) });
  }
}

async function handleResolve(r) {
  if (r.kind === "bid") {
    await waiting.stop();
    afterBid(r);
    if (r.view.phase === Phase.ShotPending) {
      waiting.start("The House pulls the trigger", 2, { wallet: direct() });
      await handleResolve(await state.client.resolve());
    } else {
      land(r.view);
      nudge(nextButtons(r.view));
      if (r.view.phase === Phase.PlayerRespond) {
        bannersDone().then(() => state.view?.phase === Phase.PlayerRespond && !state.busy && sfx.heartStart());
      }
    }
  } else if (r.kind === "shot") {
    await waiting.stop();
    afterShot(r);
  }
}

function bindActions() {
  $("btn-session").onclick = () => run("Connecting", () => connect("session"));
  $("btn-direct").onclick = () => run("Connecting", () => connect("direct"));
  $("btn-fund").onclick = () =>
    run("Funding session wallet", async () => {
      const mm = state.mm || (await connectMetaMask());
      state.mm = mm;
      const hash = await fundSession(mm, sessionWallet().address);
      log(`funded session wallet: ${hash}`);
    });
  $("btn-withdraw").onclick = () =>
    run("Withdrawing", async () => {
      const mm = state.mm || (await connectMetaMask());
      const hash = await withdrawSession(sessionWallet(), await mm.getAddress());
      log(`returned leftover ETH to MetaMask: ${hash}`);
    });

  $("btn-start").onclick = () =>
    run("Loading the chamber", async () => {
      localStorage.removeItem(historyKey());
      state.chips = RULES.startChips;
      const v = await state.client.start();
      await waiting.stop();
      land(v);
      banner("Six shells sealed", {
        sub: `${v.liveTotal} live · order encrypted`,
        tone: "win",
        sound: sfx.reload,
        onShow: () => say("Six shells, sealed. Place your bid for the first one."),
      });
      nudge(nextButtons(v));
    });
  $("btn-bid").onclick = () =>
    run("Sealing your bid", async () => {
      sfx.chip();
      const n = Math.max(0, Math.min(255, Math.floor(Number($("bid-amount").value) || 0)));
      log(`sealed bid of ${n} (only you know this number)`);
      await handleResolve(await state.client.bid(n));
    });
  $("btn-peek").onclick = () =>
    run(
      "Peeking",
      async () => {
        state.peek = await state.client.peek();
        log(`private peek: ${state.peek ? "live" : "blank"} (decrypted with your key only)`);
        await waiting.stop();
        if (state.view) renderChamber(state.view);
        const live = state.peek;
        banner(live ? "You see: live" : "You see: blank", {
          sub: "Only you can see this",
          tone: live ? "live" : "blank",
          sound: () => sfx.peek(live),
          onShow: () => say(pick(HOUSE.peeked)),
        });
        nudge(nextButtons(state.view));
      },
      2,
    );
  $("btn-shoot-house").onclick = () => run("Firing at the House", async () => handleResolve(await state.client.aim(true)));
  $("btn-shoot-self").onclick = () => run("Firing at yourself", async () => handleResolve(await state.client.aim(false)));
  $("btn-dodge").onclick = () => run("Dodging", async () => handleResolve(await state.client.respond(true)));
  $("btn-take").onclick = () => run("Taking the shot", async () => handleResolve(await state.client.respond(false)));
  $("btn-resolve").onclick = () => run("Revealing", async () => handleResolve(await state.client.resolve()), 2);
  $("btn-audit").onclick = () =>
    run(
      "Decrypting spent chambers",
      async () => {
        const rows = await state.client.audit();
        $("audit").innerHTML = rows.length
          ? rows
              .map((r) => `<li>Chamber ${r.chamber}: ${r.shells.map((s) => (s ? "●" : "○")).join(" ")} (${r.liveCount} live)</li>`)
              .join("")
          : "<li>No spent chamber yet.</li>";
      },
      2,
    );
}

// Sound: a soft click on every button, and the mute toggle in the corner (remembered in this browser).
function bindSound() {
  const btn = $("btn-mute");
  const paint = () => {
    btn.setAttribute("aria-pressed", String(sfx.muted));
    btn.title = sfx.muted ? "Sound is off: click to turn it on" : "Sound is on: click to mute";
  };
  btn.onclick = () => {
    sfx.setMuted(!sfx.muted);
    if (!sfx.muted) sfx.ui();
    paint();
  };
  paint();
  document.addEventListener(
    "click",
    (e) => {
      const b = e.target.closest?.("button");
      if (b && b !== btn) sfx.ui();
    },
    true,
  );
}

bindActions();
bindSound();
$("contract-address").textContent = CONFIG.CONTRACT_ADDRESS || "(not deployed yet)";
$("contract-link").href = `${CONFIG.EXPLORER}/address/${CONFIG.CONTRACT_ADDRESS}`;
refreshWallet().catch(() => {});
