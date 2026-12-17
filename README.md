# Sealed Chamber

![Sealed Chamber](web/assets/keyvisual.jpg)

A one-player psychological duel against an onchain House, built on the Zama Protocol (FHEVM) for
Zama Developer Program Mainnet Season 5: Confidential Gaming.

Bid in secret for the right to pull the trigger. Six shells, sealed by FHE.

- **Live demo:** https://sealed-chamber.pages.dev
- **Contract (Sepolia):** [0xC4DcFF931d56437bd9C8E900FA01E70e2da7B562](https://sepolia.etherscan.io/address/0xC4DcFF931d56437bd9C8E900FA01E70e2da7B562)
- **Video:** https://x.com/wakkin_bitcoin/status/2132801707952447922

## The game in 30 seconds

1. A chamber holds 6 shells. Everyone sees how many are live (2 to 4). Nobody sees the order.
2. Each turn you and the House both place a **sealed chip bid**. Highest bid wins; ties go to the House.
3. The winner may **peek** at the next shell, privately, and chooses who it is fired at.
4. A live shell costs the target a heart. A blank fired at yourself pays 2 chips; a blank fired at the other side pays them 1.
5. When the House aims at you, you may **dodge** for 3 chips. The shell is ejected unseen.
6. Empty chamber: reload, both sides +3 chips. Lose 3 hearts and you lose.

The House only knows its own encrypted chips and the encrypted shell, so its aim can be honest or a bluff.
You never learn how much it bid, only whether it won.

## Why it needs FHE

| Secret | How it stays secret | Who can ever see it |
| --- | --- | --- |
| Shell order | `ebool[6]`, sampled onchain without replacement from `FHE.randEuint16` | Nobody until the shell is fired or the chamber is spent |
| Your bid | Encrypted in the browser (`externalEuint8` + input proof) | Only you. The contract compares it with `FHE.gt`; the loser's bid is never revealed |
| House bid | `FHE.randEuint8(8)` capped by its encrypted chips | Nobody |
| Chip stacks | `euint8`, updated with `FHE.select` | Yours: only you (ACL). House: revealed at game over |
| Peek | `FHE.allow(shell, player)` only for the bid winner | Only the bid winner, via user decryption |
| Dodge | `FHE.ge(chips, 3)` decides if a dodge is affordable, without revealing the stack | Only the result |

Every public result (who won the bid, whether the House aims at you, whether a shot was live or dodged)
is made publicly decryptable, decrypted by the Zama KMS through the relayer, and verified onchain with
`FHE.checkSignatures` before the game moves on. A forged result is rejected.

## Fairness you can check

All shell handles of a match are listed by `getAudit(player)`. When a chamber is spent (or the match ends),
its six shells become publicly decryptable. The **Fairness audit** button decrypts them so anyone can compare
the revealed order with the shots that were fired and with the public live count.

## Repository

```
contracts/SealedChamber.sol   game contract (FHEVM, Solidity 0.8.27)
test/SealedChamber.ts         contract tests on the FHEVM mock
test/WebClient.ts             runs the browser game client against the mock: full match + audit
web/                          static site, no build step
  index.html, style.css       the table
  js/core.js                  game client (no DOM), shared by the page and the tests
  js/fhe.js                   Zama relayer SDK adapter (encrypt, public decrypt, user decrypt)
  js/wallet.js                MetaMask + optional session wallet (no popups during a match)
  js/config.js                contract address, RPC
  deploy/                     one-click deploy page (MetaMask)
```

## Run the tests

```
npm install
npx hardhat test
```

## Play

Open the site, connect MetaMask on Sepolia, fund the session wallet once (about 0.03 Sepolia ETH covers a match),
and press **Start a match**. A turn takes two transactions plus one public decryption round trip.

## Deploy your own table

Open `web/deploy/`, connect MetaMask on Sepolia and press Deploy. Then open the site with `?contract=0x...`
or put the address in `web/js/config.js`.

## License

MIT for this repository. Bundled: Zama relayer SDK (`web/js/vendor/relayer-sdk/LICENSE`) and ethers.js (`web/js/vendor/ethers.LICENSE.md`).
