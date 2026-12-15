// DOM wiring for Sealed Chamber. Plain layout: every visual lives in index.html / style.css,
// so the final art can be dropped in without touching this file.
import { Contract, isAddress } from "./vendor/ethers.min.js";
import { ABI } from "./abi.js";
import { CONFIG } from "./config.js";
import { GameClient, Phase, Actor, Outcome, SHELLS, RULES, privacyLedger } from "./core.js";
import { createFhe } from "./fhe.js";
import { connectMetaMask, sessionWallet, balanceOf, fundSession, withdrawSession } from "./wallet.js";

const $ = (id) => document.getElementById(id);
const state = { mm: null, signer: null, client: null, view: null, busy: false, peek: null, chips: null };

// ---------- small helpers ----------
function log(msg) {
  const li = document.createElement("li");
  li.textContent = `${new Date().toLocaleTimeString()}  ${msg}`;
  $("log").prepend(li);
}

function say(line) {
  $("dealer-line").textContent = line;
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

async function run(label, fn) {
  if (state.busy) return;
  setBusy(true, label);
  try {
    await fn();
  } catch (e) {
    console.error(e);
    log(`error: ${errText(e)}`);
    say("Something jammed. Check the log and try again.");
  } finally {
    setBusy(false);
    await refresh().catch(() => {});
  }
}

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
  state.client = new GameClient({ contract, contractAddress: CONFIG.CONTRACT_ADDRESS, player, fhe, log });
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
}

// ---------- moves ----------
function afterShot(r) {
  const v = r.view;
  const slot = v.phase === Phase.Bidding && v.cursor === 0 ? SHELLS - 1 : v.cursor - 1;
  const chamber = v.cursor === 0 && v.phase !== Phase.Over ? v.chamberNo - 1 : v.chamberNo;
  const outcome = r.dodged ? Outcome.Dodged : r.live ? Outcome.Live : Outcome.Blank;
  remember(chamber, slot, outcome);
  const who = v.target === Actor.Player ? "you" : "the House";
  if (r.dodged) say(`Dodged. The shell is ejected unseen and ${who === "you" ? "you pay" : "the House pays"} ${RULES.dodgeCost} chips.`);
  else if (r.live) say(`LIVE. ${who === "you" ? "You lose" : "The House loses"} a heart.`);
  else say(`Click. Blank. ${v.shooter === v.target ? "Nerve pays." : "The target collects a chip."}`);
  if (v.cursor === 0 && v.phase !== Phase.Over) log("chamber empty: reloaded, both sides get +3 chips");
}

function afterBid(r) {
  if (r.playerWins) say("Your bid takes the shell. You may look at it before you aim.");
  else if (r.houseAimsAtPlayer) say("The House outbid you. It is aiming at you.");
  else say("The House outbid you. It turns the gun on itself.");
}

async function handleResolve(r) {
  if (r.kind === "bid") {
    afterBid(r);
    if (r.view.phase === Phase.ShotPending) await handleResolve(await state.client.resolve());
  } else if (r.kind === "shot") {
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
      await state.client.start();
      say("Six shells, sealed. Place your bid for the first one.");
    });
  $("btn-bid").onclick = () =>
    run("Sealing your bid", async () => {
      const n = Math.max(0, Math.min(255, Math.floor(Number($("bid-amount").value) || 0)));
      log(`sealed bid of ${n} (only you know this number)`);
      await handleResolve(await state.client.bid(n));
    });
  $("btn-peek").onclick = () =>
    run("Peeking", async () => {
      state.peek = await state.client.peek();
      say(state.peek ? "You see it: LIVE." : "You see it: blank.");
      log(`private peek: ${state.peek ? "live" : "blank"} (decrypted with your key only)`);
    });
  $("btn-shoot-house").onclick = () => run("Firing at the House", async () => handleResolve(await state.client.aim(true)));
  $("btn-shoot-self").onclick = () => run("Firing at yourself", async () => handleResolve(await state.client.aim(false)));
  $("btn-dodge").onclick = () => run("Dodging", async () => handleResolve(await state.client.respond(true)));
  $("btn-take").onclick = () => run("Taking the shot", async () => handleResolve(await state.client.respond(false)));
  $("btn-resolve").onclick = () => run("Revealing", async () => handleResolve(await state.client.resolve()));
  $("btn-audit").onclick = () =>
    run("Decrypting spent chambers", async () => {
      const rows = await state.client.audit();
      $("audit").innerHTML = rows.length
        ? rows
            .map((r) => `<li>Chamber ${r.chamber}: ${r.shells.map((s) => (s ? "●" : "○")).join(" ")} (${r.liveCount} live)</li>`)
            .join("")
        : "<li>No spent chamber yet.</li>";
    });
}

bindActions();
$("contract-address").textContent = CONFIG.CONTRACT_ADDRESS || "(not deployed yet)";
$("contract-link").href = `${CONFIG.EXPLORER}/address/${CONFIG.CONTRACT_ADDRESS}`;
refreshWallet().catch(() => {});
