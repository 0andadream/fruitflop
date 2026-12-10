# FruitFLOP

## Play now

**Slice fruit. Farm Flop. No airdrop promised.** FruitFLOP is a pixel-arcade game for farming Flop testnet inference. You claim the faucet from your own phone, slice fruit to run inference sessions, dodge bombs, and earn vouchers. Keep using the network.

> **Disclaimer.** Testnet only. No real funds. No airdrop is guaranteed at TGE, and farming vouchers does not promise tokens. Keep using the network.

## Try it in 60 seconds

One wallet, two buttons. You need a Flop testnet wallet (`wallet.json`, a keystore) and test FLOP from the faucet.

|  |  |
| --- | --- |
| Play | Open `index.html` — or the deployed site, once Vercel is connected |
| Claim | Tap **Claim Faucet** on your phone — the faucet sees your IP, not a shared server |
| Farm | Tap **Farm**, then slice fruit |

1. **Connect Wallet** — choose your `wallet.json` and type the keystore password, hidden. It unlocks in the browser only. No seed phrase, ever. The file and password never go to a server and are never stored.
2. **Claim** — tap Claim Faucet. It signs the grant with your wallet and sends it from your phone. If the faucet is busy it keeps retrying, like the CLI claim loop. If your IP already claimed, it stops and tells you when you can claim again.
3. **Slice** — each fruit you slice in Farm mode queues one real 1 FLOP inference session. A fresh ready miner is picked before every session. One verified turn, cooperative settle, one voucher.
4. **Dodge bombs** — a bomb is a bad miner or a stuck channel. Hit one and that session fails. Reclaim the stuck escrow to get your FLOP back.
5. **Come back tomorrow** — claim again in 24 hours, slice again. That is the daily loop.

## Three numbers you can check

- **1 FLOP per session**, 1 voucher per settled session. On 2026-12-07, 7 × 1 FLOP sessions settled and vouchers went 18.35 → 25.35.
- **1200 blocks max duration, 32 tokens max** per session. A channel still Open past ~20 minutes is stuck — reclaim it, do not finalize it.
- **0 seed phrases asked for.** The wallet unlocks in the browser only, with scrypt + XSalsa20-Poly1305, the real Polkadot keystore format. Disconnect wipes the key from memory.

## How it works

- **Slice is a session.** A fruit is not just a fruit. Slicing one in Farm mode runs an inference session against a ready miner's public endpoint. Practice mode slices for free, for fun — no FLOP, no voucher.
- **Claim is yours alone.** The faucet locks the IP it sees for 24 hours. The site cannot claim for everyone from one server — only the first person each day would get paid. So the claim runs from your phone.
- **A bomb is a failure you can see.** A session opened without a public endpoint defaults to the miner's loopback, no miner can reply, escrow gets stuck Open, nothing settles. The game shows that as a bomb, and reclaim gets the escrow back.
- **Vouchers are the score.** Balance and vouchers are read live from Flop testnet. Your score in the game is your voucher total.
- **No backend, no database.** The game is one static page. It reads the public testnet RPC and the ready-miner directory, and asks your wallet to sign. Nothing you enter is saved.

## The website

`index.html` is the whole site: a short landing page, the Play tab, and a History tab, in plain HTML, CSS and JavaScript, with no build step of its own. A bottom tab bar switches Home, Play, and History. Farm and Practice are modes on Play. Session history stays in `fruitflop.sessionHistory.v1` on the History tab; a Failed entry also keeps a short reason (for example `Miner check: Miner answered HTTP 502 via the relay`). If a farm session fails before any FLOP is escrowed, the batch is not spent: its slices stay and **TRIGGER FARM TX** retries with a fresh miner pick. Balance and vouchers carry over between tabs.

To open it locally:

```
python3 -m http.server 8000    # then http://localhost:8000
```

To deploy it: push this repo to GitHub, import it in Vercel, deploy. No build command, no environment variables.

## Honest limitations

- **Browser test (mocked).** `test/browser/farm-retry.e2e.mjs` checks the pre-escrow failure path, the saved reason, old history loading, and the 390px phone layout. No wallet or FLOP is used.

- **Claim and farm were not verified live from a phone yet.** The code retries busy/rate-limit replies, reconciles unknown outcomes on the same nonce, and picks a fresh miner per session, but no real grant or session was run from a phone in testing. Try it with your wallet and report what happens on the first claim.
- **A miner can reject browser calls.** If a miner's endpoint does not allow browser requests, the session fails and the status line says so. The SDK refund path applies.
- **The faucet can say no.** `ip_cooldown` means that IP already claimed — wait out the 24 hours. `agent_spend_missing` means you need at least 0.5 FLOP of finalized qualifying inference spend since the last grant. A claim loop will not fix either.
- **Fruits are limited by your balance.** You can only slice as many real sessions as your faucet grant gives you that day. Practice mode is unlimited, Farm mode is not.
- **The ready-miner directory is community infrastructure, not official Flop.** Re-pick before every session.

## Versions

|  | Path | Status |
| --- | --- | --- |
| FruitFLOP v1.0 | `index.html` | Landing + playable game, Connect Wallet, real claim + farm |
| Flop guide | https://github.com/0andadream/flop-testnet-faucet-guide | The terminal guide this game is based on — claim loop, spender, reclaim |

Toolchain: Flop CLI 0.11.1, SDK 0.16.0, runtime 1014049, as of 2026-12-07.

## Docs

- The Flop guide: claim → spend for vouchers → reclaim → wait 24 hours → claim again.
- `index.html`: the game, the claim loop, the wallet unlock, and the session queue, all in one file.

## Feedback

The Home page ends with a feedback box. It builds a prefilled GitHub issue link (`issues/new?title=...&body=...`); the visitor taps Submit on GitHub, so it needs a free GitHub account and is public. Nothing is stored or sent by FruitFLOP itself, and the box never asks for wallet files, passwords or keys. Test: `node test/browser/feedback.e2e.mjs` (see the file header).

## License

MIT, see `LICENSE`.
