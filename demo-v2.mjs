// OrbitSplit v2 live testnet demo: weighted split + partial payment.
// Friendbot-funds an organizer and three friends, splits a 42.9 XLM bill
// weighted 2:1:1, has Ben pay partially first (reconciliation must show
// "partial", not settled), then pay the rest, and reconciles from Horizon.
// Also prints an itemized split (shared pizza + tip) computed by the core.
// Usage: npm install && npm run demo:v2   (writes evidence-v2.json)
import { Keypair, Horizon, TransactionBuilder, Operation, Asset, Memo, Networks, BASE_FEE } from "@stellar/stellar-sdk";
import { writeFileSync } from "node:fs";
import { buildBill, reconcileBill, splitItemized } from "./src/split.js";

const server = new Horizon.Server("https://horizon-testnet.stellar.org");
const EXPLORER = "https://stellar.expert/explorer/testnet/tx/";

async function fund(keypair) {
  const res = await fetch(`https://friendbot.stellar.org/?addr=${keypair.publicKey()}`);
  if (!res.ok) throw new Error(`friendbot failed: ${res.status}`);
  await res.json();
}

async function withRetry(fn, label) {
  for (let attempt = 1; ; attempt++) {
    try { return await fn(); }
    catch (e) {
      if (attempt >= 5) throw e;
      console.log(`${label} attempt ${attempt} failed (${e.message}), retrying…`);
      await new Promise((r) => setTimeout(r, 3000 * attempt));
    }
  }
}

async function pay(fromKp, destination, amount, memo) {
  return withRetry(async () => {
    const account = await server.loadAccount(fromKp.publicKey());
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.payment({ destination, asset: Asset.native(), amount }))
      .addMemo(Memo.text(memo))
      .setTimeout(60)
      .build();
    tx.sign(fromKp);
    return server.submitTransaction(tx);
  }, "pay");
}

async function reconcileFromHorizon(bill) {
  const page = await server.payments().forAccount(bill.organizer).limit(50).call();
  const payments = [];
  for (const rec of page.records) {
    if (rec.type !== "payment") continue;
    const tx = await rec.transaction();
    payments.push({
      id: rec.id, hash: rec.transaction_hash, from: rec.from, to: rec.to,
      amount: rec.amount, asset_type: rec.asset_type,
      asset_code: rec.asset_code, asset_issuer: rec.asset_issuer, memo: tx.memo,
    });
  }
  return reconcileBill(bill, payments);
}

// Itemized example (offline): shared pizza, one salad, shared drinks, 10% tip.
const itemized = splitItemized(
  [
    { label: "Pizza", amount: "18", assignedTo: [0, 1] },
    { label: "Salad", amount: "9", assignedTo: [2] },
    { label: "Drinks", amount: "12", assignedTo: [0, 1, 2] },
  ],
  3,
  { tipBps: 1000 }
);
console.log(`Itemized example: subtotal ${itemized.subtotal} + tip ${itemized.extra} = ${itemized.total}, shares ${itemized.shares.join(" / ")}`);

const organizer = Keypair.random();
const friends = ["Ava", "Ben", "Chen"].map((name) => ({ name, kp: Keypair.random() }));
console.log("Funding testnet accounts via Friendbot…");
await fund(organizer);
for (const f of friends) await fund(f.kp);

const bill = buildBill({
  title: "Team dinner",
  organizer: organizer.publicKey(),
  total: "42.9",
  mode: "weighted",
  network: "testnet",
  nonce: Date.now().toString(36),
  payers: friends.map((f, i) => ({
    name: f.name,
    address: f.kp.publicKey(),
    weight: [2, 1, 1][i],
  })),
});
console.log(`Bill ${bill.id}: 42.9 XLM weighted 2:1:1 -> ${bill.shares.map((s) => `${s.name} ${s.amount}`).join(", ")}`);

const txs = [];
async function recordPayment(friend, amount, note) {
  const result = await pay(friend.kp, bill.organizer, amount, bill.id);
  txs.push({ payer: friend.name, amount, note, hash: result.hash, explorer: EXPLORER + result.hash });
  console.log(`${friend.name} paid ${amount} XLM (${note}) tx ${result.hash}`);
}

// Ava and Chen pay in full; Ben pays 5 of his 10.725 first.
await recordPayment(friends[0], bill.shares[0].amount, "full share");
await recordPayment(friends[1], "5", "partial payment");
await recordPayment(friends[2], bill.shares[2].amount, "full share");
const midway = await reconcileFromHorizon(bill);
console.log("Midway:", midway.shares.map((s) => `${s.name}:${s.status}`).join(" "),
  `(${midway.percentSettled}% settled)`);
if (midway.shares[1].status !== "partial") throw new Error("expected Ben to be partial midway");

// Ben pays the remaining 5.725; the bill must now reconcile as fully settled.
await recordPayment(friends[1], midway.shares[1].remaining, "remaining balance");
const settled = await reconcileFromHorizon(bill);
console.log("Final:", settled.shares.map((s) => `${s.name}:${s.status}`).join(" "),
  `allSettled=${settled.allSettled}`);

const evidence = {
  network: "testnet",
  scenario: "weighted 2:1:1 split of 42.9 XLM with a partial payment that later completes",
  bill: settled,
  midway: { shares: midway.shares.map(({ name, paid, remaining, status }) => ({ name, paid, remaining, status })),
            percentSettled: midway.percentSettled },
  itemizedExample: itemized,
  transactions: txs,
  runAt: new Date().toISOString(),
};
writeFileSync(new URL("./evidence-v2.json", import.meta.url), JSON.stringify(evidence, null, 2));
console.log("Wrote evidence-v2.json");
if (!settled.allSettled) process.exit(1);
