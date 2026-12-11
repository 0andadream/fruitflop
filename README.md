<p align="center">
  <img src="assets/logo-preview.png" width="160" alt="FruitFLOP" />
</p>

# FruitFLOP

**Slice fruit. Farm Flop testnet inference. No airdrop promised.**

## What is FruitFLOP?

FruitFLOP is a pixel-arcade game for farming Flop Labs testnet inference from a phone. You connect your own Flop wallet, claim test FLOP, slice fruit, and turn a batch of slices into one real inference session. A settled session earns vouchers.

The live site is **[www.fruitflop.fun](https://www.fruitflop.fun/)**. `fruitflop.fun` redirects there.

> Testnet only. Test FLOP has no monetary value. No airdrop is guaranteed, and vouchers do not promise tokens.

## How it works

1. **Connect.** Choose your Flop `wallet.json` and type its password. The file is unlocked in the browser. It is never sent to a server, and FruitFLOP never asks for a seed phrase. After a refresh you choose the file and type the password again.
2. **Claim.** Tap **Claim Faucet**. The claim is signed in the browser with the same request body the CLI sends, and the retry rules follow the CLI claim loop: wait and try again when the faucet is busy or rate limited, and stop on a grant, the cooldown, or missing spend. Leave the page open while it retries.
3. **Farm.** In Farm mode, each slice adds 1 to the batch. Slicing spends nothing. At 100 slices, **TRIGGER FARM TX** unlocks. The whole batch is one transaction. It picks a fresh ready miner and escrows that miner's minimum, currently 3.5 FLOP.
4. **Settle or reclaim.** A cooperative settle pays the miner and earns the voucher. An Open channel past its deadline, about 20 minutes, can be refunded with **Reclaim escrow**. The refund goes back to the same wallet.
5. **Come back tomorrow.** Settled sessions are the score. Claim again after the cooldown and keep farming.

## Who it's for

- **Players** who want to farm Flop testnet inference without a terminal.
- **People with their own wallet** who want the key to stay on their phone.
- **Builders** who want a small example of a browser wallet, a faucet claim loop, inference sessions, and stuck-channel refunds.

## Try it

Live site: **[www.fruitflop.fun](https://www.fruitflop.fun/)**

The site has three tabs:

- **Home** is the landing page, with how it works, the terms, and the feedback box.
- **Play** is the game. Farm and Practice are modes there. Practice slices for free and spends nothing.
- **History** lists farm sessions saved in this browser, newest first: pending, settled, failed, stuck, or refunded.

You need a Flop testnet `wallet.json` and its password.

## Quickstart

No build step. From the repo root:

```bash
python3 -m http.server 8000
```

Then open [http://localhost:8000](http://localhost:8000).

To deploy, push the repo and deploy it with no build command. The game needs no environment variables. The feedback box needs `FEEDBACK_GITHUB_TOKEN` (see Feedback).

## Architecture

```mermaid
flowchart TB
    Phone["Browser on the player's phone"] --> Wallet["Unlock wallet.json in the browser"]
    Wallet --> Claim["Signed faucet claim"]
    Claim --> Faucet["Flop testnet faucet"]
    Phone --> Game["Slice a batch of 100+"]
    Game --> Farm["One farm transaction, miner minimum escrow"]
    Farm --> Chain["Flop testnet"]
    Farm --> Relay["/api/miner-relay"]
    Relay --> Miner["Ready miner endpoint"]
    Phone --> Status["/api/claim-status and /api/farm-status"]
    Status --> Chain
    Phone --> Scan["/api/reclaim-scan"]
    Scan --> Chain
    Phone --> Refund["Timeout refund over websocket RPC"]
    Refund --> Chain
    Phone --> Feedback["/api/feedback"]
    Feedback --> Issues["GitHub issues on 0andadream/fruitflop"]
```

| Piece | What it does | Where |
| --- | --- | --- |
| Game page | Landing page, Play, and History. Plain HTML, CSS, and JavaScript | `index.html` |
| Wallet unlock | Decrypts the Polkadot keystore in the browser with scrypt and XSalsa20-Poly1305. The key, password, and file stay on the device | `index.html` |
| Claim loop | Signs the CLI claim body, with no `async` flag. Retries busy and rate-limit replies, and keeps the same nonce when the outcome is unknown | `index.html`, `lib/farm-policy.js` |
| Farm session | One batch of 100 or more slices opens one channel and escrows the picked miner's minimum, currently 3.5 FLOP | `index.html` |
| Miner relay | Forwards signed miner calls, because miner endpoints do not allow browser requests | `api/miner-relay.js` |
| Claim status | Checks a saved claim and the live balance, so a pending claim can be checked later | `api/claim-status.js` |
| Farm status | Reads a saved channel's on-chain state after the player leaves the page | `api/farm-status.js` |
| Reclaim scan | Read-only lookup of the channels this browser already tracks | `api/reclaim-scan.js` |
| Refund | An Open channel past 1200 blocks is closed with `computeChannel.timeout`, not `finalize`. The signed refund is sent over the websocket RPC that Farm uses | `index.html` |
| Feedback | Files a visitor's message as a public GitHub issue. No GitHub login | `api/feedback.js` |
| Local history | Session history, claim tracker, and farm tracker stay in this browser | `fruitflop.sessionHistory.v1`, `fruitflop.claimTracker.v1`, `fruitflop.farmTracker.v1` |
| Logo | Pixel apple cut by a lime slash, used as the tab icon, home-screen icon, and header mark | `assets/` |

The SDK loaded by the page is `@flop-labs/sdk` 0.16.0. The matching CLI is 0.11.1.

### How a farm session ends

A session is one turn (the SDK's `runDirectSession` opens its channel for one turn, and the miners advertise one turn), and the turn has 60 seconds. Vouchers follow the compute a turn processes, and input tokens count like output tokens. So each session sends one short question with a 150 token answer cap, preceded by reference notes sized so the worst case is about 13,800 G_n (about 680 prompt tokens plus the 150 token answer), with a hard ceiling of 14,500 G_n whatever the chain price; the price can only make the plan smaller. If a session has no verified turn after about 3 minutes, the status says so and names when the refund opens, and after the deadline it points to Reclaim escrow (`lib/farm-watchdog.js`). If the price cannot be read, the plain short question is sent. See `lib/farm-spend.js`.

The session is signed in the browser and the channel opens on Flop testnet. Miner calls go through `/api/miner-relay`. If the miner settles cooperatively, the escrow is paid and the voucher is earned. If the channel is still Open after 1200 blocks, it is stuck, and Reclaim escrow submits `computeChannel.timeout` so the escrow returns to the same wallet. The fee is checked against the free balance first, and the channel must belong to the connected wallet.

## Limits, plainly

- **Browser faucet claims do not reach the faucet yet.** The retry rules match the CLI, but the faucet does not answer the browser's permission check on `POST /v1/testnet/agent-claims`, so the browser reports "Failed to fetch" and the retries never arrive. The CLI is not affected. Sending claims through this site's server would make the faucet see the server's IP instead of the phone's, so that is not used.
- **History stays on the device that farmed.** It is saved in that browser, not on the wallet, so another phone that connects the same wallet does not see it.
- **The claim loop only runs while the page is open.** A saved claim the faucet never confirmed as queued (no receipt) is checked against the balance once and then cleared, so a stuck CLAIM PENDING banner does not come back. A claim with a real faucet receipt stays pending until its outcome is known.
- **A miner can reject a session.** If the miner does not answer, the channel can stay Open until it can be refunded.
- **The faucet can refuse a claim.** A cooldown means that wallet or IP must wait. `agent_spend_missing` means the refill needs finalized inference spend since the last grant.
- **The ready-miner directory is community infrastructure, not official Flop.**
- **No airdrop is guaranteed.**

## Feedback

The Home page ends with a feedback box. A visitor writes a message and taps **SEND FEEDBACK**. No GitHub account is needed. The page posts to `/api/feedback`, and the server files the message as a public issue on [0andadream/fruitflop](https://github.com/0andadream/fruitflop/issues), labeled `feedback`.

Set `FEEDBACK_GITHUB_TOKEN` on the deployment. It should be a fine-grained token for only this repository, with Issues read and write. `FEEDBACK_GITHUB_REPO` is optional and defaults to `0andadream/fruitflop`. If the token is missing, the page says the message was not sent.

## Tests

```bash
node --test test/*.test.mjs
```

Browser checks live in `test/browser/`. They mock the chain and GitHub. They do not sign or submit a real transaction.

## License

MIT, see `LICENSE`.
