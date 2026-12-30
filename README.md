# OrbitSplit — verifiable payment distribution on Stellar

[![CI](https://github.com/mason-northstar/orbitsplit/actions/workflows/ci.yml/badge.svg)](https://github.com/mason-northstar/orbitsplit/actions/workflows/ci.yml)

**Most bill-splitters track who owes whom. OrbitSplit proves who actually paid.**

OrbitSplit is a verifiable payment-distribution tool: an organizer splits a bill
(equal, weighted, custom or itemized — stroop-exact), each payer gets a **SEP-7
payment request** pinned to destination, amount, asset+issuer, memo (the bill id)
and network, and settlement is accepted only when **Horizon evidence verifies every
field**. A payment with the wrong memo, wrong recipient, wrong issuer or a duplicate
record is **rejected with the reason shown**; one stroop short is partial, never
"settled". No accounts, no server, no database, no custody — **the chain is the
receipt, and the verifier shows its work**.

Built for **Stellar Hacks: Full Orbit** (Dec 2026) · v4

> **Judge path (60 seconds):**
> 1. Open the [live demo](https://mason-northstar.github.io/orbitsplit/web/) and
>    click **"▶ Judge demo: load real bill + verify on Horizon"** — it loads the real
>    testnet bill (30 XLM, 3 payers) and re-verifies **3/3 settled, 30/30 XLM** live
>    against Horizon, per-payment checks included.
> 2. Click **"🧪 Rejection walkthrough (test fixtures)"** — the same verifier refuses
>    wrong memo / recipient / issuer / amount / duplicate payments, with reasons
>    (clearly labeled simulated fixtures, no network).
> 3. Prefer terminal? `node verify-evidence.mjs` (read-only, no keys) and
>    `npm test` (13/13). Demo video: https://youtu.be/e_SVnysz8io

![Itemized bill creation](docs/screenshots/1-bill-creation.png)
![SEP-7 payment request](docs/screenshots/2-sep7-request.png)
![Settlement verified on Horizon](docs/screenshots/3-success-verification.png)
![Rejection walkthrough](docs/screenshots/4-rejection-matrix.png)

## Verification matrix — what the verifier actually checks

Every claim below is exercised by the unit tests (`npm test`), the live demo bill,
or the in-page rejection walkthrough. Nothing here is aspirational.

| Check | Rule | Wrong value → |
|---|---|---|
| Network | record network = bill network | rejected |
| Transaction success | Horizon `successful = true` | rejected |
| Operation type | payment operation only | rejected |
| Memo | memo = bill id exactly | rejected (other bill's payment) |
| Recipient | `to` = organizer address | rejected |
| Asset + issuer | code **and issuer** pinned (XLM = native) | rejected (look-alike token) |
| Amount parses | stroop-exact decimal, > 0 | rejected |
| Exact amount | paid = share to the stroop | partial / overpaid, never "settled exact" |
| Duplicate | same Horizon op id (or tx+op fields) seen twice | counted once |
| Unknown payer | sender not on the bill | surfaced separately, never credited to a name |
| Address validity | StrKey base32 + version byte + CRC16 | typo caught before links are shared |
| Share math | BigInt largest-remainder distribution | shares always sum exactly to total |

## Architecture

![How OrbitSplit works](docs/architecture.svg)

- **`src/split.js`** — dependency-free core: stroop math, four split modes,
  StrKey validation, SEP-7 URIs, bill building, evidence-grade reconciliation
  (`verifyPaymentEvidence` / `reconcileBill`), share/reminder text.
- **`web/index.html`** — single-file UI, no build step: judge demo, rejection
  walkthrough, bill creation (incl. itemized), Horizon settlement check with
  payment-evidence panel. Last bill kept only in localStorage.
- **`verify-evidence.mjs`** — read-only checker: re-verifies `evidence.json`
  against Horizon without trusting the file. No keys, nothing sent.
- **`demo.mjs` / `demo-v2.mjs`** — end-to-end testnet demos (Friendbot-funded).
- **`test.mjs`** — 13 unit tests over split / URI / reconcile core (CI on push).

Data flow: split → SEP-7 links travel through any chat app → payers confirm in
their own wallet → organizer's page reads Horizon payment records → verifier
accepts/rejects each record with reasons → per-share settled/partial/overpaid
summary with explorer links.

## Who it's for

Friends, roommates, travel groups and small teams who already hold XLM or USDC
on Stellar and want bill-splitting without a custodial app holding their money
or their data. Splitwise tracks who owes whom but never moves money; OrbitSplit
closes the loop — the payment request, the payment and the proof are the same
artifact.

## What works today

- **Four split modes, all stroop-exact** (BigInt, largest-remainder
  distribution — shares always sum to the total, nobody is overcharged by
  rounding): equal, weighted (2:1:1, decimal weights), custom amounts, and
  itemized (shared items per person + tip/tax spread proportionally).
- **XLM and issued assets**: Circle USDC presets for testnet/mainnet, or any
  asset by code + issuer. The issuer is always pinned — a same-named token
  from another issuer never counts as payment.
- **SEP-7 links with everything pinned**: destination, amount, asset, memo
  (the bill id) and network passphrase, so a wallet cannot settle a testnet
  bill on mainnet or drop the memo reconciliation depends on.
- **Real address validation**: StrKey base32 + version byte + CRC16 checksum,
  so a one-character typo in the organizer address is caught before links are
  shared instead of sending money to a stranger.
- **Evidence-grade reconciliation (P0)**: a payment credits a share only when
  *all* of these verify — network, transaction success, payment operation
  type, memo = bill id, recipient = organizer, asset code **+ issuer**, and a
  stroop-exact amount. Duplicate Horizon operation ids / tx-hash operations
  never double-count. Every record (credited or rejected, with reasons) is
  returned as auditable evidence with a stellar.expert explorer link, each
  share reports settled-exact / partial / overpaid / unpaid, unknown payers
  are surfaced instead of silently credited, and a settlement summary totals
  paid / remaining / percent / exact count. The web UI shows the same checks
  in a payment-evidence panel under a TESTNET/MAINNET badge, so a judge can
  audit *why* each payment counted instead of trusting a settled flag.
- **Single-file web UI** (`web/index.html`, no build step, no dependencies):
  create splits, copy payment links or ready-to-paste chat messages, check
  settlement with a progress bar, testnet/mainnet toggle. Your last bill is
  kept only in your browser's localStorage. One click loads the verified
  testnet demo bill so you can check real settlement against Horizon yourself.
- **Dependency-free core** (`src/split.js`) with unit tests, shared by the web
  UI and the CLI demos.

## Try it in 60 seconds

```bash
node verify-evidence.mjs   # read-only: re-checks the testnet evidence below
                           # against Horizon. No keys, nothing sent.
npm install
npm test                   # unit tests for split / URI / reconcile core
npm run demo               # live testnet: equal split, pays, reconciles
npm run demo:v2            # live testnet: weighted split + partial payment
```

Web UI: open `web/index.html` in any browser (or serve the folder statically)
and click **"▶ Load demo + verify on Horizon"**.

## On-chain evidence (Stellar testnet)

A real demo run on 2026-12-27 — bill `os-team-dinner-5x3puz`, 30 XLM split
10/10/10, all settled and reconciled from Horizon:

| Payer | Amount | Transaction |
|---|---|---|
| Ava | 10 XLM | [`3a5860b8…41127`](https://stellar.expert/explorer/testnet/tx/3a5860b81bf3a6a700168ab3930454c2f9878d9085674a6c9f5d337b06541127) |
| Ben | 10 XLM | [`c6e50a19…a6b3d`](https://stellar.expert/explorer/testnet/tx/c6e50a199c99d7a8b8b868db2c317b48174b03fdd227508067a7758c058a6b3d) |
| Chen | 10 XLM | [`bad13726…a4a2`](https://stellar.expert/explorer/testnet/tx/bad1372688c563a34cf84ec950db82f82aba4e608535e99a9287fa6a6c52a4a2) |

Full record in [`evidence.json`](./evidence.json); `node verify-evidence.mjs`
re-verifies it against Horizon without trusting the file. Re-running the demos
creates fresh Friendbot-funded accounts and a new bill each time.

## How it works

1. **Split** — `buildBill()` in `src/split.js` computes exact shares and a
   bill id (`os-team-dinner-abc123`, ≤28 bytes so it fits a memo).
2. **Share** — each share becomes a SEP-7 URI plus a plain-text chat message
   (`shareMessage()`), so links travel through any messenger.
3. **Settle** — payers confirm in their own wallet; `reconcileBill()` matches
   Horizon payments to shares by memo + destination + asset and reports
   per-person status, progress and unknown payers. `reminderMessage()` turns
   that into a paste-ready nudge for whoever still owes.

## Layout

- `src/split.js` — pure core: stroop math, four split modes, StrKey
  validation, SEP-7 URIs, bill building, reconciliation, share/reminder text.
  No dependencies.
- `web/index.html` — single-file UI (same core logic inlined, Horizon REST).
- `demo.mjs` / `demo-v2.mjs` — end-to-end testnet demos (`@stellar/stellar-sdk`).
- `verify-evidence.mjs` — read-only evidence checker (no dependencies).
- `test.mjs` — unit tests (`node --test`).
- `evidence.json` — recorded testnet run with transaction hashes.

## Honest status / what's next

Working today: everything above, on testnet, with mainnet selectable in the UI
and in SEP-7 links (untested with real funds — the organizer needs a trustline
before receiving USDC). Not yet: QR codes for in-person splits, payer identity binding beyond the paying
address, and signed SEP-7 requests (`origin_domain`). Those are the roadmap,
in that order.

## License

MIT
