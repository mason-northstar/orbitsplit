// Read-only verification of evidence.json against Horizon testnet.
// No keys, no transactions sent, no dependencies: `node verify-evidence.mjs`
// re-checks every recorded transaction field by field — network, tx
// success, payment operation, memo, sender, recipient, asset code+issuer
// and stroop-exact amount — rejects duplicate hashes, then reconciles
// from Horizon's own payment records and prints the settlement summary
// with explorer links. Judges run this instead of trusting the JSON.
import { readFileSync } from "node:fs";
import {
  reconcileBill, verifyPaymentEvidence, explorerTxUrl, networkBadge, NETWORKS,
} from "./src/split.js";

const evidence = JSON.parse(readFileSync(new URL("./evidence.json", import.meta.url), "utf8"));
const network = evidence.network ?? "testnet";
const HORIZON = NETWORKS[network].horizon;
const bill = {
  ...evidence.bill,
  network,
  asset: evidence.bill.asset ?? { code: "XLM", issuer: null },
  total: evidence.bill.total ?? evidence.bill.totalXlm,
  shares: evidence.bill.shares.map((s) => ({ ...s, amount: s.amount ?? s.amountXlm })),
};
const { transactions } = evidence;

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
  return res.json();
}

console.log(`Network: ${networkBadge(network)} · Horizon: ${HORIZON}`);
let failures = 0;
const seenHashes = new Set();
for (const tx of transactions) {
  if (seenHashes.has(tx.hash)) {
    failures++;
    console.log(`✗ ${tx.payer} duplicate tx hash ${tx.hash.slice(0, 12)}…`);
    continue;
  }
  seenHashes.add(tx.hash);
  const record = await getJson(`${HORIZON}/transactions/${tx.hash}`);
  const ops = await getJson(`${HORIZON}/transactions/${tx.hash}/operations?limit=100`);
  const share = bill.shares.find((s) => s.name === tx.payer);
  // Find the payment op that exactly matches sender/recipient/amount/asset,
  // not merely the first payment op in the transaction.
  const candidates = ops._embedded.records.filter((r) => r.type === "payment");
  const payment = candidates.find((r) =>
    r.from === share?.payerAddress && r.to === bill.organizer &&
    r.amount === `${Number(tx.amountXlm).toFixed(7)}`) ?? candidates[0];
  const ev = payment ? verifyPaymentEvidence(bill, {
    id: payment.id, hash: tx.hash, type: payment.type,
    from: payment.from, to: payment.to, amount: payment.amount,
    asset_type: payment.asset_type, asset_code: payment.asset_code,
    asset_issuer: payment.asset_issuer,
    memo: record.memo, successful: record.successful, network,
    ledger: record.ledger, created_at: record.created_at,
  }) : null;
  const checks = ev ? {
    ...ev.checks,
    senderMatchesPayer: payment.from === share?.payerAddress,
    singlePaymentOperation: candidates.length === 1,
  } : { paymentOperationFound: false };
  const ok = Boolean(ev?.creditable) && checks.exactAmount &&
    checks.senderMatchesPayer;
  if (!ok) failures++;
  console.log(`${ok ? "✓" : "✗"} ${tx.payer} ${tx.amountXlm} ${bill.asset.code} ` +
    `${explorerTxUrl(network, tx.hash)}`, checks);
}

// Reconcile from scratch: payments to the organizer, annotated with the
// transaction memo + success flag (Horizon payment records alone do not
// carry either, and an unsuccessful tx must never credit a share).
const page = await getJson(`${HORIZON}/accounts/${bill.organizer}/payments?limit=50&order=desc`);
const payments = [];
for (const rec of page._embedded.records) {
  const tx = await getJson(`${HORIZON}/transactions/${rec.transaction_hash}`);
  payments.push({
    id: rec.id, hash: rec.transaction_hash, type: rec.type,
    from: rec.from, to: rec.to, amount: rec.amount,
    asset_type: rec.asset_type, asset_code: rec.asset_code,
    asset_issuer: rec.asset_issuer,
    memo: tx.memo, successful: tx.successful, network,
    ledger: tx.ledger, created_at: tx.created_at,
  });
}
const settled = reconcileBill(bill, payments);
const sum = settled.settlementSummary;
console.log(
  `Settlement summary [${sum.networkBadge}]: ${sum.settledCount}/${sum.totalShares} settled ` +
  `(${sum.exactCount} exact), ${sum.totalPaid}/${sum.totalDue} ${sum.asset.code} ` +
  `= ${sum.percentSettled}%, remaining ${sum.totalRemaining}, ` +
  `verified payments ${sum.verifiedPaymentCount}, rejected ${sum.rejectedPaymentCount}, ` +
  `duplicates ${sum.duplicateCount}, unknown payers ${sum.unknownPayerCount}, allSettled=${sum.allSettled}`
);
for (const s of settled.shares) {
  console.log(`  ${s.name}: ${s.paid}/${s.amount} ${sum.asset.code} ${s.status}` +
    (s.explorerLinks.length ? ` · ${s.explorerLinks.join(" · ")}` : ""));
}
if (!settled.allSettled || !sum.allExact) failures++;
process.exit(failures === 0 ? 0 : 1);
