import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { expect } from "chai";
import { ethers, fhevm } from "hardhat";

// Phase / Actor / Outcome enums mirrored from the contract
const Phase = { None: 0, Bidding: 1, BidPending: 2, PlayerAim: 3, PlayerRespond: 4, ShotPending: 5, Over: 6 };
const Actor = { None: 0, Player: 1, House: 2 };
const Outcome = { None: 0, Live: 1, Blank: 2, Dodged: 3 };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Chamber = any;

describe("SealedChamber", function () {
  let player: HardhatEthersSigner;
  let stranger: HardhatEthersSigner;
  let game: Chamber;
  let address: string;

  before(async function () {
    [, player, stranger] = await ethers.getSigners();
  });

  beforeEach(async function () {
    if (!fhevm.isMock) this.skip();
    const factory = await ethers.getContractFactory("SealedChamber");
    game = await factory.deploy();
    address = await game.getAddress();
  });

  async function view() {
    return game.getGame(player.address);
  }

  async function chips(): Promise<bigint> {
    const v = await view();
    return fhevm.userDecryptEuint(FhevmType.euint8, v.playerChips, address, player);
  }

  async function bid(amount: number) {
    const input = await fhevm.createEncryptedInput(address, player.address).add8(amount).encrypt();
    await (await game.connect(player).placeBid(input.handles[0], input.inputProof)).wait();
  }

  async function resolvePending(kind: "bid" | "shot") {
    const v = await view();
    const res = await fhevm.publicDecrypt([v.pendingA, v.pendingB]);
    const fn = kind === "bid" ? game.resolveBid : game.resolveShot;
    // anyone can relay the KMS-signed result
    await (await fn.call(game, player.address, res.abiEncodedClearValues, res.decryptionProof)).wait();
  }

  it("starts a match with 3 HP each, 10 private chips and a 6-shell chamber", async function () {
    await (await game.connect(player).startGame()).wait();
    const v = await view();
    expect(v.phase).to.eq(Phase.Bidding);
    expect(v.playerHp).to.eq(3);
    expect(v.houseHp).to.eq(3);
    expect(v.chamberNo).to.eq(1);
    expect(v.liveTotal).to.be.within(2, 4);
    expect(await chips()).to.eq(10n);
    expect((await game.getAudit(player.address)).length).to.eq(6);
  });

  it("only the bid winner can peek, and an over-bid is capped to the stack", async function () {
    await (await game.connect(player).startGame()).wait();
    // Bid 200 with only 10 chips: capped to 10, which always beats the House (max 7).
    await bid(200);
    expect((await view()).phase).to.eq(Phase.BidPending);
    await resolvePending("bid");

    const v = await view();
    expect(v.phase).to.eq(Phase.PlayerAim);
    expect(v.bidWinner).to.eq(Actor.Player);
    expect(await chips()).to.eq(0n); // paid the capped bid of 10

    // Player can decrypt the next shell...
    const peek = await fhevm.userDecryptEbool(v.currentShell, address, player);
    expect(typeof peek).to.eq("boolean");
    // ...a stranger cannot.
    let strangerFailed = false;
    try {
      await fhevm.userDecryptEbool(v.currentShell, address, stranger);
    } catch {
      strangerFailed = true;
    }
    expect(strangerFailed).to.eq(true);

    // Aim at self: blank gives +2 chips, live costs 1 HP.
    await (await game.connect(player).aim(false)).wait();
    await resolvePending("shot");
    const after = await view();
    if (peek) {
      expect(after.lastOutcome).to.eq(Outcome.Live);
      expect(after.playerHp).to.eq(2);
    } else {
      expect(after.lastOutcome).to.eq(Outcome.Blank);
      expect(await chips()).to.eq(2n);
    }
    expect(after.cursor).to.eq(1);
    expect(after.phase).to.eq(Phase.Bidding);
  });

  it("a zero bid always loses (ties go to the House) and the House acts", async function () {
    await (await game.connect(player).startGame()).wait();
    await bid(0);
    await resolvePending("bid");
    const v = await view();
    expect(v.bidWinner).to.eq(Actor.House);
    expect([Phase.PlayerRespond, Phase.ShotPending]).to.include(Number(v.phase));
    expect(await chips()).to.eq(10n); // losers keep their bid
  });

  it("rejects actions in the wrong phase and forged decryption results", async function () {
    await (await game.connect(player).startGame()).wait();
    await expect(game.connect(player).aim.staticCall(true)).to.be.revertedWithCustomError(game, "WrongPhase");
    await bid(3);
    const v = await view();
    const res = await fhevm.publicDecrypt([v.pendingA, v.pendingB]);
    const decoded = ethers.AbiCoder.defaultAbiCoder().decode(["bool", "bool"], res.abiEncodedClearValues);
    const forged = ethers.AbiCoder.defaultAbiCoder().encode(["bool", "bool"], [!decoded[0], decoded[1]]);
    await expect(game.resolveBid.staticCall(player.address, forged, res.decryptionProof)).to.be.reverted;
    // the genuine result is accepted
    await (await game.resolveBid(player.address, res.abiEncodedClearValues, res.decryptionProof)).wait();
  });

  it("plays full matches to the end and every chamber audits to its public live count", async function () {
    for (let match = 0; match < 2; match++) {
      await (await game.connect(player).startGame()).wait();
      const liveTotals: number[] = [];
      liveTotals.push(Number((await view()).liveTotal));
      let guard = 0;
      let lastChamber = 1;

      while (Number((await view()).phase) !== Phase.Over && guard++ < 120) {
        const myChips = Number(await chips());
        await bid(Math.min(myChips, Math.floor(Math.random() * 7)));
        await resolvePending("bid");

        let v = await view();
        if (Number(v.phase) === Phase.PlayerAim) {
          const live = await fhevm.userDecryptEbool(v.currentShell, address, player);
          // Honest strategy, with an occasional bluff on blanks.
          await (await game.connect(player).aim(live || Math.random() < 0.3)).wait();
        } else if (Number(v.phase) === Phase.PlayerRespond) {
          await (await game.connect(player).respond(Math.random() < 0.5)).wait();
        }
        v = await view();
        expect(v.phase).to.eq(Phase.ShotPending);
        await resolvePending("shot");

        v = await view();
        if (Number(v.chamberNo) !== lastChamber) {
          lastChamber = Number(v.chamberNo);
          liveTotals.push(Number(v.liveTotal));
        }
      }

      const v = await view();
      expect(v.phase).to.eq(Phase.Over);
      expect([Actor.Player, Actor.House]).to.include(Number(v.winner));
      expect(Number(v.playerHp) === 0 || Number(v.houseHp) === 0).to.eq(true);

      // Audit: every spent chamber (and the final one) decrypts publicly to exactly liveTotal live shells.
      const audit: string[] = await game.getAudit(player.address);
      expect(audit.length).to.eq(liveTotals.length * 6);
      for (let c = 0; c < liveTotals.length; c++) {
        const slice = audit.slice(c * 6, c * 6 + 6);
        const res = await fhevm.publicDecrypt(slice);
        const values = slice.map((h) => res.clearValues[h as `0x${string}`]);
        const lives = values.filter((x) => x === true).length;
        expect(lives).to.eq(liveTotals[c]);
      }
      // House chips become public at the end.
      const houseChips = await fhevm.publicDecryptEuint(FhevmType.euint8, v.houseChips);
      expect(houseChips >= 0n).to.eq(true);
      console.log(
        `      match ${match + 1}: winner=${Number(v.winner) === Actor.Player ? "Player" : "House"} chambers=${liveTotals.length} turns=${v.turn} liveTotals=${liveTotals.join(",")}`,
      );
    }
  });

  it("dodging with fewer than 3 chips fails and the shot is taken", async function () {
    await (await game.connect(player).startGame()).wait();
    // Spend everything to win a bid, then keep losing bids until the House aims at us.
    await bid(10);
    await resolvePending("bid");
    await (await game.connect(player).aim(true)).wait();
    await resolvePending("shot");
    for (let i = 0; i < 30; i++) {
      let v = await view();
      if (Number(v.phase) !== Phase.Bidding) break;
      if (Number(await chips()) >= 3) break;
      await bid(0);
      await resolvePending("bid");
      v = await view();
      if (Number(v.phase) === Phase.PlayerRespond) {
        await (await game.connect(player).respond(true)).wait();
        await resolvePending("shot");
        const after = await view();
        expect(after.lastOutcome).to.not.eq(Outcome.Dodged);
        return;
      }
      await resolvePending("shot");
    }
  });
});
