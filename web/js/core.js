// Game client: talks to the SealedChamber contract through two small adapters.
//  - contract: an ethers v6 Contract connected to the player's signer
//  - fhe: { encryptU8(contractAddress, user, value), publicDecrypt(handles), userDecrypt(handles) }
// No DOM code here, so the same logic runs in the browser and in the Hardhat mock tests.

export const Phase = { None: 0, Bidding: 1, BidPending: 2, PlayerAim: 3, PlayerRespond: 4, ShotPending: 5, Over: 6 };
export const Actor = { None: 0, Player: 1, House: 2 };
export const Outcome = { None: 0, Live: 1, Blank: 2, Dodged: 3 };
export const SHELLS = 6;
export const RULES = { startHp: 3, startChips: 10, dodgeCost: 3, selfBlankBonus: 2, nerveBonus: 1, reloadChips: 3, houseMaxBid: 7 };

const ZERO = "0x" + "0".repeat(64);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function normalize(v) {
  return {
    phase: Number(v.phase),
    playerHp: Number(v.playerHp),
    houseHp: Number(v.houseHp),
    chamberNo: Number(v.chamberNo),
    cursor: Number(v.cursor),
    liveTotal: Number(v.liveTotal),
    liveFired: Number(v.liveFired),
    blankFired: Number(v.blankFired),
    ejected: Number(v.ejected),
    turn: Number(v.turn),
    bidWinner: Number(v.bidWinner),
    shooter: Number(v.shooter),
    target: Number(v.target),
    winner: Number(v.winner),
    lastOutcome: Number(v.lastOutcome),
    playerChips: v.playerChips,
    houseChips: v.houseChips,
    lastPlayerBid: v.lastPlayerBid,
    currentShell: v.currentShell,
    pendingA: v.pendingA,
    pendingB: v.pendingB,
  };
}

/** Retry an async call while the coprocessor / relayer catches up with a fresh transaction. */
export async function retry(fn, { tries = 40, delayMs = 3000, onWait } = {}) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (onWait) onWait(i + 1, e);
      await sleep(delayMs);
    }
  }
  throw lastErr;
}

export class GameClient {
  /**
   * @param {{contract:any, contractAddress:string, player:string, fhe:any, log?:(msg:string)=>void, retryDelayMs?:number}} opts
   */
  constructor({ contract, contractAddress, player, fhe, log, retryDelayMs }) {
    this.contract = contract;
    this.address = contractAddress;
    this.player = player;
    this.fhe = fhe;
    this.log = log || (() => {});
    this.retryDelayMs = retryDelayMs ?? 3000;
  }

  async view() {
    return normalize(await this.contract.getGame(this.player));
  }

  async #send(promise, label) {
    const tx = await promise;
    this.log(`${label}: sent ${tx.hash}`);
    const receipt = await tx.wait();
    this.log(`${label}: confirmed in block ${receipt.blockNumber}`);
    return receipt;
  }

  async start() {
    await this.#send(this.contract.startGame(), "startGame");
    return this.view();
  }

  /** Sealed bid: the amount is encrypted in the browser; the contract never sees it in clear. */
  async bid(amount) {
    const enc = await this.fhe.encryptU8(this.address, this.player, amount);
    await this.#send(this.contract.placeBid(enc.handle, enc.proof), "placeBid");
    return this.resolve();
  }

  async aim(atHouse) {
    await this.#send(this.contract.aim(atHouse), atHouse ? "aim(House)" : "aim(self)");
    return this.resolve();
  }

  async respond(dodge) {
    await this.#send(this.contract.respond(dodge), dodge ? "respond(dodge)" : "respond(take)");
    return this.resolve();
  }

  /**
   * If a public decryption is pending, fetch the KMS-signed result from the relayer and submit it.
   * Returns the decoded booleans and the new view.
   */
  async resolve() {
    let v = await this.view();
    if (v.phase !== Phase.BidPending && v.phase !== Phase.ShotPending) return { view: v };
    const kind = v.phase === Phase.BidPending ? "bid" : "shot";
    const handles = [v.pendingA, v.pendingB];
    const res = await retry(() => this.fhe.publicDecrypt(handles), {
      delayMs: this.retryDelayMs,
      onWait: (n) => n % 3 === 1 && this.log(`waiting for the Zama relayer to decrypt (${n})…`),
    });
    const a = Boolean(res.clearValues[handles[0]]);
    const b = Boolean(res.clearValues[handles[1]]);
    if (kind === "bid") {
      await this.#send(this.contract.resolveBid(this.player, res.abiEncodedClearValues, res.decryptionProof), "resolveBid");
    } else {
      await this.#send(this.contract.resolveShot(this.player, res.abiEncodedClearValues, res.decryptionProof), "resolveShot");
    }
    v = await this.view();
    return kind === "bid" ? { kind, playerWins: a, houseAimsAtPlayer: b, view: v } : { kind, dodged: a, live: b, view: v };
  }

  /** The bid winner's private peek: decrypts the next shell with the player's own key. */
  async peek() {
    const v = await this.view();
    if (v.phase !== Phase.PlayerAim) throw new Error("You can only peek after winning the bid.");
    const out = await retry(() => this.fhe.userDecrypt([v.currentShell]), { delayMs: this.retryDelayMs });
    return Boolean(out[v.currentShell]);
  }

  async myChips() {
    const v = await this.view();
    if (v.playerChips === ZERO) return null;
    const out = await retry(() => this.fhe.userDecrypt([v.playerChips]), { delayMs: this.retryDelayMs, tries: 20 });
    return Number(out[v.playerChips]);
  }

  /**
   * Fairness audit: every spent chamber (and the last one when the match is over) is publicly decryptable.
   * Returns [{ chamber, shells: [true|false...], liveCount }].
   */
  async audit() {
    const v = await this.view();
    const handles = Array.from(await this.contract.getAudit(this.player));
    const spentChambers = v.phase === Phase.Over ? v.chamberNo : v.chamberNo - 1;
    const result = [];
    for (let c = 0; c < spentChambers; c++) {
      const slice = handles.slice(c * SHELLS, c * SHELLS + SHELLS);
      const res = await retry(() => this.fhe.publicDecrypt(slice), { delayMs: this.retryDelayMs, tries: 20 });
      const shells = slice.map((h) => Boolean(res.clearValues[h]));
      result.push({ chamber: c + 1, shells, liveCount: shells.filter(Boolean).length });
    }
    return result;
  }
}

/** What is public and what stays encrypted right now (shown in the UI for judges). */
export function privacyLedger(v) {
  const unknownLeft = SHELLS - v.cursor;
  return {
    public: [
      `Live shells loaded this chamber: ${v.liveTotal} of ${SHELLS}`,
      `Fired so far: ${v.liveFired} live, ${v.blankFired} blank`,
      `Ejected unseen: ${v.ejected}`,
      `Bid winners and shot results`,
      `HP of both sides`,
    ],
    encrypted: [
      `Order of the ${unknownLeft} remaining shells`,
      `Every bid amount (the losing bid is never revealed)`,
      `Your chips (only you can decrypt them)`,
      `The House's chips`,
      `What you saw when you peeked`,
    ],
  };
}
