// OrbitSplit live testnet demo.
// Creates an organizer + 3 friends on Stellar testnet, funds them with
// Friendbot, splits a 30 XLM dinner bill, each friend pays their exact share
// with the bill id as memo, then reconciles from Horizon payment records.
// Usage: npm install && node demo.mjs
import { Keypair, Horizon, TransactionBuilder, Operation, Asset, Memo, Networks, BASE_FEE } from "@stellar/stellar-sdk";
import { writeFileSync } from "node:fs";
import { splitEqually, makeBillId, sep7PayUri, reconcileBill } from "./src/split.js";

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

async function pay(fromKp, destination, amountXlm, memo) {
  return withRetry(async () => {
    const account = await server.loadAccount(fromKp.publicKey());
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.payment({ destination, asset: Asset.native(), amount: amountXlm }))
      .addMemo(Memo.text(memo))
      .setTimeout(60)
      .build();
    tx.sign(fromKp);
    return server.submitTransaction(tx);
  }, "pay");
}

const organizer = Keypair.random();
const friends = ["Ava", "Ben", "Chen"].map((name) => ({ name, kp: Keypair.random() }));
console.log("Funding testnet accounts via Friendbot…");
await fund(organizer);
for (const f of friends) await fund(f.kp);

const bill = {
  id: makeBillId("Team dinner", Date.now().toString(36)),
  title: "Team dinner",
  totalXlm: "30",
  organizer: organizer.publicKey(),
  shares: splitEqually("30", friends.length).map((amountXlm, i) => ({
    name: friends[i].name,
    payerAddress: friends[i].kp.publicKey(),
    amountXlm,
    payUri: sep7PayUri({ destination: organizer.publicKey(), amountXlm, memo: "", message: "OrbitSplit share" }),
  })),
};
// Rebuild URIs with the real memo now that the bill id exists.
for (const s of bill.shares) {
  s.payUri = sep7PayUri({ destination: bill.organizer, amountXlm: s.amountXlm, memo: bill.id, message: `OrbitSplit: ${bill.title}` });
}
console.log(`Bill ${bill.id}: 30 XLM split ${bill.shares.map((s) => s.amountXlm).join(" / ")}`);

const txs = [];
for (const [i, f] of friends.entries()) {
  const share = bill.shares[i];
  const result = await pay(f.kp, bill.organizer, share.amountXlm, bill.id);
  txs.push({ payer: f.name, amountXlm: share.amountXlm, hash: result.hash, explorer: EXPLORER + result.hash });
  console.log(`${f.name} paid ${share.amountXlm} XLM  tx ${result.hash}`);
}

// Reconcile from Horizon's own records, the same way the web UI does.
const page = await server.payments().forAccount(bill.organizer).limit(50).call();
const payments = [];
for (const rec of page.records) {
  if (rec.type !== "payment") continue;
  const tx = await rec.transaction();
  payments.push({ from: rec.from, amount: rec.amount, asset_type: rec.asset_type, memo: tx.memo });
}
const settled = reconcileBill(bill, payments);
console.log("All settled:", settled.allSettled, settled.shares.map((s) => `${s.name}:${s.paidXlm}/${s.amountXlm}`).join(" "));

const evidence = { network: "testnet", bill: settled, transactions: txs, runAt: new Date().toISOString() };
writeFileSync(new URL("./evidence.json", import.meta.url), JSON.stringify(evidence, null, 2));
console.log("Wrote evidence.json");
if (!settled.allSettled) process.exit(1);
