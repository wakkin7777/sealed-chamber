// Drives the browser game client (web/js/core.js) against the FHEVM mock, so the page logic is
// tested with the same calls it makes on Sepolia.
import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import path from "path";
import { pathToFileURL } from "url";
import { FhevmType } from "@fhevm/hardhat-plugin";

const esmImport = new Function("p", "return import(p)") as (p: string) => Promise<any>;

describe("web client (core.js) on the mock", function () {
  it("plays a full match through GameClient and audits every chamber", async function () {
    const core = await esmImport(pathToFileURL(path.join(__dirname, "../web/js/core.js")).href);
    const [, player] = await ethers.getSigners();
    const factory = await ethers.getContractFactory("SealedChamber");
    const deployed = await factory.deploy();
    await deployed.waitForDeployment();
    const address = await deployed.getAddress();
    const contract = deployed.connect(player);

    const fhe = {
      async encryptU8(c: string, user: string, value: number) {
        const out = await fhevm.createEncryptedInput(c, user).add8(value).encrypt();
        return { handle: out.handles[0], proof: out.inputProof };
      },
      async publicDecrypt(handles: string[]) {
        return fhevm.publicDecrypt(handles);
      },
      async userDecrypt(handles: string[]) {
        const out: Record<string, unknown> = {};
        for (const h of handles) {
          const v = await core.GameClient.prototype.view.call({ contract, player: player.address });
          if (h === v.currentShell) out[h] = await fhevm.userDecryptEbool(h, address, player);
          else out[h] = await fhevm.userDecryptEuint(FhevmType.euint8, h, address, player);
        }
        return out;
      },
    };

    const logs: string[] = [];
    const client = new core.GameClient({ contract, contractAddress: address, player: player.address, fhe, log: (m: string) => logs.push(m), retryDelayMs: 10 });

    let v = await client.start();
    expect(v.phase).to.equal(core.Phase.Bidding);
    expect(await client.myChips()).to.equal(10);

    let guard = 0;
    while (v.phase !== core.Phase.Over && guard++ < 80) {
      if (v.phase === core.Phase.Bidding) {
        const r = await client.bid(4);
        expect(r.kind).to.equal("bid");
        v = r.view;
        if (v.phase === core.Phase.ShotPending) v = (await client.resolve()).view;
      } else if (v.phase === core.Phase.PlayerAim) {
        const live = await client.peek();
        v = (await client.aim(live)).view; // fire live shells at the House, blanks at yourself
      } else if (v.phase === core.Phase.PlayerRespond) {
        v = (await client.respond(false)).view;
      } else {
        v = (await client.resolve()).view;
      }
    }
    expect(v.phase).to.equal(core.Phase.Over);
    const audit = await client.audit();
    expect(audit.length).to.equal(v.chamberNo);
    for (const c of audit) expect(c.liveCount).to.be.within(2, 4);
    const ledger = core.privacyLedger(v);
    expect(ledger.encrypted.length).to.be.greaterThan(0);
    console.log(`      match over in ${v.turn} turns, ${v.chamberNo} chamber(s), winner=${v.winner === core.Actor.Player ? "player" : "house"}`);
  });
});
