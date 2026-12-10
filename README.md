# FruitFLOP

## Play now

**Live site: https://www.fruitflop.fun/** (`fruitflop.fun` redirects there; the original https://fruitflop.vercel.app keeps working).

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
- **No database.** The game is one static page plus a few small serverless relays. It reads the public testnet RPC and the ready-miner directory, and asks your wallet to sign. Nothing you enter is saved. The only thing the site sends anywhere is a feedback message, if you choose to write one (see Feedback).

## The website

`index.html` is the whole site: a short landing page, the Play tab, and a History tab, in plain HTML, CSS and JavaScript, with no build step of its own. A bottom tab bar switches Home, Play, and History. Farm and Practice are modes on Play. Session history stays in `fruitflop.sessionHistory.v1` on the History tab; a Failed entry also keeps a short reason (for example `Miner check: Miner answered HTTP 502 via the relay`). If a farm session fails before any FLOP is escrowed, the batch is not spent: its slices stay and **TRIGGER FARM TX** retries with a fresh miner pick. Balance and vouchers carry over between tabs.

To open it locally:

```
python3 -m http.server 8000    # then http://localhost:8000
```

To deploy it: push this repo to GitHub, import it in Vercel, deploy. No build command. The game needs no environment variables; the feedback box needs one (`FEEDBACK_GITHUB_TOKEN`, see Feedback), and without it the box says it could not send instead of pretending.

## Honest limitations

- **Browser test (mocked).** `test/browser/farm-retry.e2e.mjs` checks the pre-escrow failure path, the saved reason, old history loading, and the 390px phone layout. No wallet or FLOP is used.
- **Reclaim sends the refund like the CLI.** An Open channel past 1200 blocks is refunded with `computeChannel.timeout` (never `finalize`), PendingAck past the ack window with `expireForceOpen`. The fee is quoted first, and nothing is signed unless the channel belongs to this wallet and the fee fits in free FLOP. The refund is signed in the browser and sent over the same websocket RPC Farm uses to open channels. It is never sent over the official HTTPS RPC (`https://testnet.flop.network`): that endpoint sends no CORS headers, so a browser cannot reach it and the refund used to fail with "Failed to fetch". A failed refund now shows the real reason, for example `timeout refund failed: computeChannel.BadState: ...`. `test/browser/reclaim-submit.e2e.mjs` covers this with a mocked chain; nothing is signed or submitted.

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

The Home page ends with a feedback box. A visitor types a message and taps **SEND FEEDBACK**; no GitHub account or sign-in is needed. The page POSTs `{ message, website }` to `/api/feedback` (`api/feedback.js`), and that serverless function files the message as an issue on `0andadream/fruitflop` using a server-side token. Read the messages on the repo's [issues page](https://github.com/0andadream/fruitflop/issues) (label `feedback`, title `Feedback: ...`). They are public, and the page says so.

**Setup (once, in Vercel):** add this environment variable to the project (Production, and Preview if you want it there), then redeploy.

| Variable | Value |
| --- | --- |
| `FEEDBACK_GITHUB_TOKEN` | A GitHub fine-grained personal access token, resource owner `0andadream`, **only** the `fruitflop` repository, permission **Issues: Read and write** (nothing else). Never commit it or put it in client code. |
| `FEEDBACK_GITHUB_REPO` | Optional, `owner/name`. Defaults to `0andadream/fruitflop`. |

If the token is missing the API answers `503 not_configured` and the page shows "your message was NOT sent". It never reports success unless GitHub accepted the issue.

How it behaves:

- **Validation.** Empty or whitespace-only messages are refused; the cap is 1500 characters (checked again on the server); only `message` and a hidden `website` field are accepted.
- **Abuse limits, no storage.** A hidden honeypot field (bots fill it, people never see it; a filled one is answered "ok" and files nothing), and a best-effort limit of 3 messages per IP per 10 minutes held in the serverless instance's memory. It resets when the instance is recycled, so it is a brake, not a guarantee. If spam shows up, add Vercel's firewall rate limit on `/api/feedback`.
- **No secrets.** The page tells people not to write wallet files, passwords, recovery phrases, keys or addresses, and the server refuses messages that look like a wallet address, a 64-hex key, a recovery-phrase line or a keystore JSON, so they never become a public issue. Nothing else is stored: no database, no logs of the message, no IP in the issue.
- **Escaping.** The message goes into the issue body inside a code fence (longer than any backtick run inside it), so markdown, links, images and `@mentions` in it show as plain text and notify nobody. The title strips control characters and neutralises `@`.
- **Errors.** GitHub's reply is never echoed to the visitor; they get a plain "not sent, try again" message and their text stays in the box.

Tests (GitHub is mocked, no issue is ever created):

```
node --test test/*.test.mjs
npm i --no-save playwright-core && CHROME=/usr/bin/google-chrome node test/browser/feedback.e2e.mjs
CHROME=/usr/bin/google-chrome node test/browser/logo-domain.e2e.mjs
```

## Domains and logo

- The site is served from https://www.fruitflop.fun/ and https://fruitflop.vercel.app. Every `/api/*` route allows both origins (and the apex `https://fruitflop.fun`) in its CORS check, plus same-host requests so preview deployments still work. `test/cors-origins.test.mjs` covers this.
- The page calls the relay on its own origin (`minerRelayBase()` in `index.html`) on `*.vercel.app`, `www.fruitflop.fun` and `fruitflop.fun`; anywhere else it falls back to `https://www.fruitflop.fun`.
- Logo: a pixel apple sliced in two, drawn on an 18x18 grid in the game's palette. `assets/make-logo.py` regenerates `assets/logo.svg` (favicon and header logo), `favicon-32.png`, `apple-touch-icon.png`, `icon-192.png`, `icon-512.png` and `logo-preview.png`.

## License

MIT, see `LICENSE`.
