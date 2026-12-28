// Read-only verification of evidence.json against Horizon testnet.
// No keys, no transactions sent, no dependencies: `node verify-evidence.mjs`
// re-checks that every recorded transaction exists, succeeded, carries the
// bill memo, and that reconciliation from Horizon's own payment records
// still shows the bill fully settled. Judges can run this in seconds
// instead of trusting the JSON file.
import { readFileSync } from "node:fs";
import { reconcileBill } from "./src/split.js";

const HORIZON = "https://horizon-testnet.stellar.org";
const evidence = JSON.parse(readFileSync(new URL("./evidence.json", import.meta.url), "utf8"));
const { bill, transactions } = evidence;

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
  return res.json();
}

let failures = 0;
for (const tx of transactions) {
  const record = await getJson(`${HORIZON}/transactions/${tx.hash}`);
  const ops = await getJson(`${HORIZON}/transactions/${tx.hash}/operations?limit=10`);
  const payment = ops._embedded.records.find((r) => r.type === "payment");
  const checks = {
    successful: record.successful === true,
    memoMatchesBill: record.memo === bill.id,
    amountMatches: payment && Number(payment.amount) === Number(tx.amountXlm),
    destinationIsOrganizer: payment && payment.to === bill.organizer,
  };
  const ok = Object.values(checks).every(Boolean);
  if (!ok) failures++;
  console.log(`${ok ? "✓" : "✗"} ${tx.payer} ${tx.amountXlm} XLM tx ${tx.hash.slice(0, 12)}…`, checks);
}

// Reconcile from scratch: payments to the organizer, annotated with memos.
const page = await getJson(`${HORIZON}/accounts/${bill.organizer}/payments?limit=50&order=desc`);
const payments = [];
for (const rec of page._embedded.records) {
  if (rec.type !== "payment") continue;
  const tx = await getJson(`${HORIZON}/transactions/${rec.transaction_hash}`);
  payments.push({
    id: rec.id,
    hash: rec.transaction_hash,
    from: rec.from,
    to: rec.to,
    amount: rec.amount,
    asset_type: rec.asset_type,
    asset_code: rec.asset_code,
    asset_issuer: rec.asset_issuer,
    memo: tx.memo,
  });
}
const settled = reconcileBill(
  { ...bill, asset: { code: "XLM", issuer: null } },
  payments
);
console.log(
  `Reconciled from Horizon: ${settled.settledCount}/${settled.shares.length} settled, ` +
    `${settled.percentSettled}% of ${bill.totalXlm} XLM, allSettled=${settled.allSettled}`
);
if (!settled.allSettled) failures++;
process.exit(failures === 0 ? 0 : 1);
