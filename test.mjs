import { test } from "node:test";
import assert from "node:assert/strict";
import {
  splitEqually,
  splitWeighted,
  splitCustom,
  splitItemized,
  xlmToStroops,
  stroopsToXlm,
  makeBillId,
  sep7PayUri,
  reconcileBill,
  buildBill,
  isValidStellarAddress,
  shareMessage,
  reminderMessage,
  ASSET_PRESETS,
  verifyPaymentEvidence,
  explorerTxUrl,
  networkBadge,
} from "./src/split.js";

// Real addresses from the verified testnet run in evidence.json, plus the
// all-zero account. Using real StrKeys matters: checksum validation must
// accept genuine addresses and reject one-character typos.
const ORGANIZER = "GD74Q5JCXLIICLZEQTBGWWB4I54F6T7BAPGVQ25PGGPZOQBSBGAQTZ7H";
const AVA = "GBK4CBBGIRYSLSJ56AOQK5GVIXAIQXLZWET5422NSG3UH477QSGB3II3";
const BEN = "GAFLZKNFVOZKTDNE5OVEFFUNVP5YXAF7RR43JOTFE2QRNCYP5QF7PBJP";
const CHEN = "GDYOELNB37SZHYE2QRRGU47FUUMUFO6R2G4L3DJEWK5MBIU3NN3ZTFGH";
const ZERO_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

const sum = (amounts) => amounts.reduce((a, s) => a + xlmToStroops(s), 0n);

test("equal split sums exactly, remainder distributed", () => {
  assert.deepEqual(splitEqually("30", 3), ["10", "10", "10"]);
  assert.deepEqual(splitEqually("10", 3), ["3.3333334", "3.3333333", "3.3333333"]);
  assert.equal(sum(splitEqually("0.0000003", 2)), 3n);
});

test("stroop conversion round-trips and rejects junk", () => {
  assert.equal(stroopsToXlm(xlmToStroops("12.3400000")), "12.34");
  assert.equal(stroopsToXlm(-15_000_000n), "-1.5");
  assert.throws(() => xlmToStroops("1.12345678"));
  assert.throws(() => xlmToStroops("-5"));
  assert.throws(() => xlmToStroops("1e3"));
  assert.throws(() => xlmToStroops("1,000"));
  assert.throws(() => xlmToStroops(""));
});

test("weighted split is exact, including decimal and zero weights", () => {
  assert.deepEqual(splitWeighted("10", [2, 1, 1]), ["5", "2.5", "2.5"]);
  assert.deepEqual(splitWeighted("100", [1.5, 1, 0.5]), ["50", "33.3333333", "16.6666667"]);
  assert.deepEqual(splitWeighted("10", [1, 0]), ["10", "0"]);
  assert.equal(sum(splitWeighted("100.0000001", [3, 2, 2])), xlmToStroops("100.0000001"));
  assert.throws(() => splitWeighted("10", [0, 0]));
  assert.throws(() => splitWeighted("0", [1]));
  assert.throws(() => splitWeighted("10", [-1, 2]));
});

test("custom split must already sum to the total", () => {
  assert.deepEqual(splitCustom("30", ["12.5", "17.5"]), ["12.5", "17.5"]);
  assert.throws(() => splitCustom("30", ["12.5", "17"]), /sum to 29\.5/);
});

test("itemized split shares items and spreads tip proportionally", () => {
  const dinner = splitItemized(
    [
      { label: "Pizza", amount: "18", assignedTo: [0, 1] },
      { label: "Salad", amount: "9", assignedTo: [2] },
      { label: "Drinks", amount: "12", assignedTo: [0, 1, 2] },
    ],
    3,
    { tipBps: 1000 }
  );
  assert.equal(dinner.subtotal, "39");
  assert.equal(dinner.extra, "3.9");
  assert.equal(dinner.total, "42.9");
  assert.deepEqual(dinner.shares, ["14.3", "14.3", "14.3"]);

  const asymmetric = splitItemized(
    [
      { label: "Steak", amount: "30", assignedTo: [0] },
      { label: "Pasta", amount: "20", assignedTo: [1] },
      { label: "Wine", amount: "24", assignedTo: [0, 1] },
    ],
    2,
    { tipBps: 1000 }
  );
  assert.deepEqual(asymmetric.shares, ["46.2", "35.2"]);
  assert.equal(sum(asymmetric.shares), xlmToStroops(asymmetric.total));
  assert.throws(() => splitItemized([{ label: "X", amount: "1", assignedTo: [5] }], 2));
  assert.throws(() => splitItemized([{ label: "X", amount: "1", assignedTo: [] }], 2));
});

test("address validation checks the StrKey checksum, not just the shape", () => {
  for (const a of [ORGANIZER, AVA, BEN, CHEN, ZERO_ACCOUNT]) {
    assert.equal(isValidStellarAddress(a), true, a);
  }
  // One character changed: still matches G + 55 base32 chars, must fail.
  assert.equal(isValidStellarAddress(ORGANIZER.slice(0, -1) + "A"), false);
  assert.equal(isValidStellarAddress("G" + "A".repeat(55)), false);
  assert.equal(isValidStellarAddress("nope"), false);
  assert.equal(isValidStellarAddress(ORGANIZER.toLowerCase()), false);
});

test("bill id fits memo limit", () => {
  const id = makeBillId("A very long team dinner title here", "abc123xyz");
  assert.ok(new TextEncoder().encode(id).length <= 28);
  assert.equal(makeBillId("晚餐 🍜", "xyz789"), "os-bill-xyz789");
});

test("SEP-7 URI carries destination, amount, memo, asset and network", () => {
  const uri = sep7PayUri({
    destination: ORGANIZER,
    amountXlm: "10",
    memo: "os-dinner-abc123",
    message: "OrbitSplit",
    network: "testnet",
  });
  assert.ok(uri.startsWith("web+stellar:pay?"));
  assert.match(uri, /amount=10/);
  assert.match(uri, /memo_type=MEMO_TEXT/);
  assert.match(uri, /network_passphrase=Test\+SDF\+Network/);
  assert.doesNotMatch(uri, /asset_code/); // native XLM omits asset params

  const usdc = sep7PayUri({
    destination: ORGANIZER,
    amount: "12.5",
    memo: "os-dinner-abc123",
    asset: ASSET_PRESETS.USDC_MAINNET,
    network: "mainnet",
  });
  assert.match(usdc, /asset_code=USDC/);
  assert.match(usdc, new RegExp(`asset_issuer=${ASSET_PRESETS.USDC_MAINNET.issuer}`));

  assert.throws(() => sep7PayUri({ destination: "nope", amountXlm: "1" }));
  assert.throws(() => sep7PayUri({ destination: ORGANIZER, amountXlm: "0" }));
  assert.throws(() =>
    sep7PayUri({ destination: ORGANIZER, amountXlm: "1", memo: "x".repeat(29) })
  );
  assert.throws(() =>
    sep7PayUri({ destination: ORGANIZER, amount: "1", asset: { code: "USDC", issuer: "nope" } })
  );
});

test("buildBill produces share links that sum to the total in every mode", () => {
  const weighted = buildBill({
    title: "Team dinner",
    organizer: ORGANIZER,
    total: "42.9",
    mode: "weighted",
    network: "testnet",
    nonce: "test01",
    payers: [
      { name: "Ava", address: AVA, weight: 2 },
      { name: "Ben", address: BEN, weight: 1 },
      { name: "Chen", address: CHEN, weight: 1 },
    ],
  });
  assert.equal(weighted.id, "os-team-dinner-test01");
  assert.equal(sum(weighted.shares.map((s) => s.amount)), xlmToStroops("42.9"));
  assert.ok(weighted.shares.every((s) => s.payUri.includes(`memo=${weighted.id}`)));

  const itemized = buildBill({
    title: "Dinner",
    organizer: ORGANIZER,
    mode: "itemized",
    nonce: "test02",
    tipBps: 1000,
    payers: [{ name: "Ava" }, { name: "Ben" }],
    items: [
      { label: "Steak", amount: "30", assignedTo: [0] },
      { label: "Pasta", amount: "20", assignedTo: [1] },
      { label: "Wine", amount: "24", assignedTo: [0, 1] },
    ],
  });
  assert.equal(itemized.total, "81.4");

  assert.throws(() =>
    buildBill({
      title: "X",
      organizer: ORGANIZER,
      total: "10",
      payers: [{ name: "Ava" }, { name: "ava" }],
    })
  );
  assert.throws(() =>
    buildBill({
      title: "X",
      organizer: ORGANIZER.slice(0, -1) + "A",
      total: "10",
      payers: [{ name: "Ava" }],
    })
  );
});

test("reconcile matches memo + destination + asset, reports partial/overpaid/unknown", () => {
  const bill = buildBill({
    title: "Team dinner",
    organizer: ORGANIZER,
    total: "30",
    nonce: "abc123",
    payers: [
      { name: "Ava", address: AVA },
      { name: "Ben", address: BEN },
      { name: "Chen", address: CHEN },
    ],
  });
  const payments = [
    // Ava pays in full.
    { id: "1", hash: "h1", from: AVA, to: ORGANIZER, amount: "10.0000000", asset_type: "native", memo: bill.id, successful: true, type: "payment", network: "testnet" },
    // Same record re-fetched on the next Horizon page: must not double-count.
    { id: "1", hash: "h1", from: AVA, to: ORGANIZER, amount: "10.0000000", asset_type: "native", memo: bill.id, successful: true, type: "payment", network: "testnet" },
    // Ben pays partially.
    { id: "2", hash: "h2", from: BEN, to: ORGANIZER, amount: "4.0000000", asset_type: "native", memo: bill.id, successful: true, type: "payment", network: "testnet" },
    // Chen overpays.
    { id: "3", hash: "h3", from: CHEN, to: ORGANIZER, amount: "11.0000000", asset_type: "native", memo: bill.id, successful: true, type: "payment", network: "testnet" },
    // Wrong memo, wrong destination, wrong asset: none of these count.
    { id: "4", hash: "h4", from: BEN, to: ORGANIZER, amount: "6.0000000", asset_type: "native", memo: "os-other-zzz999", successful: true, type: "payment", network: "testnet" },
    { id: "5", hash: "h5", from: ORGANIZER, to: BEN, amount: "6.0000000", asset_type: "native", memo: bill.id, successful: true, type: "payment", network: "testnet" },
    {
      id: "6", hash: "h6", from: BEN, to: ORGANIZER, amount: "6.0000000",
      asset_type: "credit_alphanum4", asset_code: "USDC",
      asset_issuer: ASSET_PRESETS.USDC_TESTNET.issuer, memo: bill.id, successful: true, type: "payment", network: "testnet",
    },
    // A stranger pays with the right memo: reported, not credited to Ben.
    { id: "7", hash: "h7", from: ZERO_ACCOUNT, to: ORGANIZER, amount: "6.0000000", asset_type: "native", memo: bill.id, successful: true, type: "payment", network: "testnet" },
  ];
  const out = reconcileBill(bill, payments);
  assert.deepEqual(out.shares.map((s) => s.status), ["settled", "partial", "overpaid"]);
  assert.equal(out.shares[1].remaining, "6");
  assert.equal(out.shares[2].overpaidBy, "1");
  assert.equal(out.allSettled, false);
  assert.equal(out.settledCount, 2);
  assert.equal(out.totalPaid, "25");
  assert.equal(out.unknownPayers.length, 1);
  assert.equal(out.unknownPayers[0].paid, "6");
  assert.equal(out.ignoredPayments, 3);
  assert.match(reminderMessage(out), /Ben: 6 XLM left/);
});

test("reconcile settles a USDC bill only with the right issuer", () => {
  const bill = buildBill({
    title: "Rent",
    organizer: ORGANIZER,
    total: "100",
    nonce: "rent01",
    network: "mainnet",
    asset: ASSET_PRESETS.USDC_MAINNET,
    payers: [{ name: "Ava", address: AVA }],
  });
  const fakeUsdc = {
    id: "1", hash: "husdc", from: AVA, to: ORGANIZER, amount: "100", memo: bill.id, successful: true, type: "payment", network: "mainnet",
    asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: AVA,
  };
  assert.equal(reconcileBill(bill, [fakeUsdc]).allSettled, false);
  const realUsdc = { ...fakeUsdc, id: "2", asset_issuer: ASSET_PRESETS.USDC_MAINNET.issuer };
  assert.equal(reconcileBill(bill, [realUsdc]).allSettled, true);
  assert.match(shareMessage(bill, bill.shares[0]), /100 USDC/);
});


test("P0 evidence: failed / non-payment / wrong-network / wrong-recipient never credit", () => {
  const bill = buildBill({
    title: "Team dinner", organizer: ORGANIZER, total: "10", nonce: "p0test",
    payers: [{ name: "Ava", address: AVA }],
  });
  const base = { id: "1", hash: "habc", from: AVA, to: ORGANIZER, amount: "10",
    asset_type: "native", memo: bill.id, successful: true, type: "payment", network: "testnet" };
  const good = verifyPaymentEvidence(bill, base);
  assert.equal(good.creditable, true);
  assert.equal(good.checks.exactAmount, true);
  assert.equal(good.explorer, "https://stellar.expert/explorer/testnet/tx/habc");
  for (const bad of [
    { ...base, id: "2", successful: false },
    { ...base, id: "3", successful: undefined },
    { ...base, id: "4", type: "create_account" },
    { ...base, id: "5", network: "mainnet" },
    { ...base, id: "6", to: BEN },
    { ...base, id: "7", to: undefined },
    { ...base, id: "8", amount: "10.00000001" },
    { ...base, id: "9", amount: "0" },
  ]) {
    assert.equal(verifyPaymentEvidence(bill, bad).creditable, false, JSON.stringify(bad));
    assert.equal(reconcileBill(bill, [bad]).allSettled, false);
  }
  const out = reconcileBill(bill, [{ ...base, successful: false }]);
  assert.equal(out.rejectedPayments.length, 1);
  assert.ok(out.rejectedPayments[0].reasons.includes("transactionSuccessful"));
  assert.equal(out.settlementSummary.verifiedPaymentCount, 0);
});

test("P0 dedupe by operation id and by tx hash; partials sum to exact", () => {
  const bill = buildBill({
    title: "Team dinner", organizer: ORGANIZER, total: "10", nonce: "p0dup1",
    payers: [{ name: "Ava", address: AVA }],
  });
  const mk = (id, hash, amount) => ({ id, hash, from: AVA, to: ORGANIZER, amount,
    asset_type: "native", memo: bill.id, successful: true, type: "payment", network: "testnet" });
  // Same op id re-fetched + same hash/op without id: counted once each.
  const dup = reconcileBill(bill, [mk("1", "h1", "10"), mk("1", "h1", "10"),
    mk(undefined, "h2", "10"), mk(undefined, "h2", "10")]);
  assert.equal(dup.shares[0].paid, "20");
  assert.equal(dup.duplicatePayments, 2);
  assert.equal(dup.shares[0].status, "overpaid");
  // Two partials, neither exact alone, exact cumulatively.
  const partial = reconcileBill(bill, [mk("1", "h1", "4"), mk("2", "h2", "6")]);
  assert.equal(partial.allSettled, true);
  assert.equal(partial.shares[0].exactAmount, true);
  assert.equal(partial.evidence[0].checks.exactAmount, false);
  assert.equal(partial.settlementSummary.allExact, true);
  assert.equal(partial.settlementSummary.percentSettled, 100);
  assert.equal(partial.settlementSummary.networkBadge, "TESTNET · no real money");
  assert.equal(networkBadge("mainnet"), "MAINNET · real money");
  assert.equal(explorerTxUrl("mainnet", "hx"), "https://stellar.expert/explorer/public/tx/hx");
  assert.equal(partial.shares[0].explorerLinks.length, 2);
});
