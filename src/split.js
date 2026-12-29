// OrbitSplit core logic — pure, dependency-free, shared by the CLI demos and
// mirrored (inlined) by the single-file web UI in web/index.html.
//
// Money is handled in stroops (1 unit = 10^7 stroops for XLM and for issued
// Stellar assets) as BigInt, so shares always sum exactly to the bill total:
// no float drift, no lost dust, nobody overcharged by rounding.
//
// v2 additions over the first submitted version:
//   - weighted, custom-amount and itemized splits (with tip/tax), all exact
//   - any Stellar asset in SEP-7 links (XLM + Circle USDC presets), with the
//     network passphrase pinned so a wallet cannot settle on the wrong network
//   - real StrKey validation (base32 + version byte + CRC16 checksum), so a
//     mistyped organizer address is caught before links are shared
//   - reconciliation that checks destination + asset, de-duplicates records,
//     and reports partial / overpaid / unknown-payer states instead of a
//     single settled-or-not flag
// v3 (P0 evidence hardening): a payment is credited only when network,
// transaction success, operation type, memo, recipient, asset code+issuer
// and a stroop-exact amount all verify; every credited/rejected record is
// returned as auditable evidence with an explorer link, plus a settlement
// summary. Duplicate Horizon operation ids / tx hashes never double-count.

export const STROOPS_PER_XLM = 10_000_000n;
export const MEMO_TEXT_MAX_BYTES = 28;

export const NETWORKS = {
  testnet: {
    name: "testnet",
    passphrase: "Test SDF Network ; September 2015",
    horizon: "https://horizon-testnet.stellar.org",
    explorerTx: "https://stellar.expert/explorer/testnet/tx/",
  },
  mainnet: {
    name: "mainnet",
    passphrase: "Public Global Stellar Network ; September 2015",
    horizon: "https://horizon.stellar.org",
    explorerTx: "https://stellar.expert/explorer/public/tx/",
  },
};

// Asset presets. USDC issuers are Circle's published Stellar issuers
// (developers.circle.com/stablecoins/usdc-contract-addresses and the Circle
// Stellar quickstart for testnet). Any other asset can be passed explicitly
// as { code, issuer } — the code alone never identifies an asset on Stellar.
export const ASSET_PRESETS = {
  XLM: { code: "XLM", issuer: null },
  USDC_TESTNET: {
    code: "USDC",
    issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  },
  USDC_MAINNET: {
    code: "USDC",
    issuer: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
  },
};

export function assetFor(network, code) {
  if (!code || code === "XLM") return { ...ASSET_PRESETS.XLM };
  if (code === "USDC") {
    return { ...(network === "mainnet" ? ASSET_PRESETS.USDC_MAINNET : ASSET_PRESETS.USDC_TESTNET) };
  }
  throw new Error(`no preset for asset ${code}; pass { code, issuer } explicitly`);
}

// ---------------------------------------------------------------- amounts

// Parse a decimal amount string ("12", "12.34", "0.0000001") to stroops.
// Rejects signs, exponents, thousands separators and >7 decimal places —
// anything a wallet would interpret differently than we do.
export function xlmToStroops(xlm) {
  const s = String(xlm).trim();
  if (!/^\d+(\.\d{1,7})?$/.test(s)) throw new Error(`invalid amount: ${xlm}`);
  const [whole, frac = ""] = s.split(".");
  return BigInt(whole) * STROOPS_PER_XLM + BigInt(frac.padEnd(7, "0"));
}
export const parseAmount = xlmToStroops;

export function stroopsToXlm(stroops) {
  let v = BigInt(stroops);
  const sign = v < 0n ? "-" : "";
  if (v < 0n) v = -v;
  const whole = v / STROOPS_PER_XLM;
  const frac = (v % STROOPS_PER_XLM).toString().padStart(7, "0").replace(/0+$/, "");
  return sign + (frac ? `${whole}.${frac}` : `${whole}`);
}
export const formatAmount = stroopsToXlm;

function requirePositiveTotal(total) {
  const t = xlmToStroops(total);
  if (t <= 0n) throw new Error("total must be greater than zero");
  return t;
}

// ------------------------------------------------------- address validation

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

// CRC16-XModem, the checksum Stellar StrKeys carry in their last two bytes.
function crc16(bytes) {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

// True only for a well-formed account id: 56 base32 chars decoding to
// version byte 48 (account) + 32-byte key + 2-byte little-endian CRC16.
// A regex alone happily accepts a one-character typo that sends money to a
// stranger or to nobody; the checksum catches it.
export function isValidStellarAddress(address) {
  if (typeof address !== "string" || !/^G[A-Z2-7]{55}$/.test(address)) return false;
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of address) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (bytes.length !== 35 || bytes[0] !== 48) return false;
  const expected = crc16(bytes.slice(0, 33));
  return bytes[33] === (expected & 0xff) && bytes[34] === (expected >> 8);
}

export function assertStellarAddress(address, label = "address") {
  if (!isValidStellarAddress(address)) {
    throw new Error(`invalid Stellar ${label} (check for typos): ${address}`);
  }
  return address;
}

// ------------------------------------------------------------------ splits

// Largest-remainder distribution: every share is floor(total * w / W), then
// the leftover stroops go one each to the largest fractional remainders
// (ties broken by payer order, so results are deterministic). The shares
// always sum exactly to the total, and a zero weight always owes zero.
function distribute(totalStroops, weightsBigInt) {
  const W = weightsBigInt.reduce((a, w) => a + w, 0n);
  if (W <= 0n) throw new Error("weights must sum to more than zero");
  const raw = weightsBigInt.map((w) => totalStroops * w);
  const shares = raw.map((r) => r / W);
  let leftover = totalStroops - shares.reduce((a, s) => a + s, 0n);
  const order = weightsBigInt
    .map((w, i) => ({ i, rem: raw[i] % W }))
    .sort((a, b) => (a.rem === b.rem ? a.i - b.i : a.rem > b.rem ? -1 : 1));
  for (const { i } of order) {
    if (leftover <= 0n) break;
    shares[i] += 1n;
    leftover -= 1n;
  }
  return shares;
}

export function splitEqually(totalXlm, payerCount) {
  if (!Number.isInteger(payerCount) || payerCount < 1) {
    throw new Error("payerCount must be an integer >= 1");
  }
  const total = xlmToStroops(totalXlm);
  return distribute(total, Array(payerCount).fill(1n)).map(stroopsToXlm);
}

// Weights may be decimals ("1.5" for the friend who ordered the steak).
// They are scaled to integers exactly; floats never touch the money.
function weightToScaled(weight) {
  const s = String(weight).trim();
  if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new Error(`invalid weight: ${weight}`);
  const [whole, frac = ""] = s.split(".");
  return BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, "0"));
}

export function splitWeighted(totalXlm, weights) {
  if (!Array.isArray(weights) || weights.length < 1) throw new Error("weights must be a non-empty array");
  const total = requirePositiveTotal(totalXlm);
  return distribute(total, weights.map(weightToScaled)).map(stroopsToXlm);
}

// Custom amounts ("I had the salad, you had the tasting menu") are accepted
// only if they already sum exactly to the total — silently fixing them up
// would change what people agreed to pay.
export function splitCustom(totalXlm, amounts) {
  if (!Array.isArray(amounts) || amounts.length < 1) throw new Error("amounts must be a non-empty array");
  const total = requirePositiveTotal(totalXlm);
  const parts = amounts.map(xlmToStroops);
  const sum = parts.reduce((a, p) => a + p, 0n);
  if (sum !== total) {
    throw new Error(
      `custom shares sum to ${stroopsToXlm(sum)}, not the total ${stroopsToXlm(total)}`
    );
  }
  return parts.map(stroopsToXlm);
}

// Itemized split: each item is shared equally by its assignees (a shared
// pizza, one person's dessert), then tip/tax (basis points of the subtotal)
// is spread in proportion to what each payer already owes. Everything is
// stroop-exact and the grand total is subtotal + rounded tip, never a
// float approximation of it.
//   items: [{ label, amount, assignedTo: [payerIndex, ...] }]
//   returns { shares, subtotal, extra, total, items: [{label, amount, perPayer}] }
export function splitItemized(items, payerCount, { tipBps = 0, taxBps = 0 } = {}) {
  if (!Array.isArray(items) || items.length < 1) throw new Error("items must be a non-empty array");
  if (!Number.isInteger(payerCount) || payerCount < 1) throw new Error("payerCount must be an integer >= 1");
  for (const [name, bps] of [["tipBps", tipBps], ["taxBps", taxBps]]) {
    if (!Number.isInteger(bps) || bps < 0 || bps > 100_000) throw new Error(`${name} must be an integer 0..100000`);
  }
  const owed = Array(payerCount).fill(0n);
  const itemBreakdown = [];
  let subtotal = 0n;
  for (const item of items) {
    const amount = xlmToStroops(item.amount);
    if (amount <= 0n) throw new Error(`item "${item.label}" amount must be greater than zero`);
    const assignees = [...new Set(item.assignedTo ?? [])];
    if (assignees.length < 1) throw new Error(`item "${item.label}" needs at least one payer`);
    for (const idx of assignees) {
      if (!Number.isInteger(idx) || idx < 0 || idx >= payerCount) {
        throw new Error(`item "${item.label}" assigned to unknown payer index ${idx}`);
      }
    }
    const parts = distribute(amount, assignees.map(() => 1n));
    const perPayer = {};
    assignees.forEach((idx, k) => {
      owed[idx] += parts[k];
      perPayer[idx] = stroopsToXlm(parts[k]);
    });
    subtotal += amount;
    itemBreakdown.push({ label: String(item.label ?? "item"), amount: stroopsToXlm(amount), perPayer });
  }
  // Tip/tax total rounded half-up to the nearest stroop, then spread
  // proportionally to subtotal owed (a payer who owes nothing tips nothing).
  const extraBps = BigInt(tipBps + taxBps);
  const extra = extraBps === 0n ? 0n : (subtotal * extraBps + 5_000n) / 10_000n;
  const extraShares = extra === 0n ? owed.map(() => 0n) : distribute(extra, owed);
  const shares = owed.map((o, i) => o + extraShares[i]);
  return {
    shares: shares.map(stroopsToXlm),
    subtotal: stroopsToXlm(subtotal),
    extra: stroopsToXlm(extra),
    total: stroopsToXlm(subtotal + extra),
    items: itemBreakdown,
  };
}

// ------------------------------------------------------------------ bill id

// Short, human-checkable bill id used as the Stellar memo text (max 28
// bytes). The nonce keeps two "Team dinner" bills from reconciling into
// each other; callers should pass something unique per bill.
export function makeBillId(title, nonce) {
  const slug =
    String(title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 18) ||
    "bill";
  const tag = String(nonce ?? "").replace(/[^a-z0-9]/gi, "").slice(-6).toLowerCase() || "000000";
  return `os-${slug}-${tag}`.slice(0, MEMO_TEXT_MAX_BYTES);
}

// ----------------------------------------------------------------- SEP-7 URI

function normalizeAsset(asset) {
  if (!asset || asset.code === "XLM") return { code: "XLM", issuer: null };
  const code = String(asset.code ?? "");
  if (!/^[A-Za-z0-9]{1,12}$/.test(code)) throw new Error(`invalid asset code: ${asset.code}`);
  assertStellarAddress(asset.issuer, "asset issuer");
  return { code, issuer: asset.issuer };
}

// SEP-7 payment URI: any Stellar wallet can open it and prefill the payment.
// The amount, destination, memo (bill id), asset and network are all pinned,
// so what the payer confirms in their wallet is exactly the share owed.
export function sep7PayUri({ destination, amountXlm, amount, memo, message, asset, network }) {
  assertStellarAddress(destination, "destination");
  const amt = amount ?? amountXlm;
  if (amt === undefined || xlmToStroops(amt) <= 0n) {
    throw new Error("payment amount must be greater than zero");
  }
  const q = new URLSearchParams({ destination, amount: stroopsToXlm(xlmToStroops(amt)) });
  const a = normalizeAsset(asset);
  if (a.issuer) {
    q.set("asset_code", a.code);
    q.set("asset_issuer", a.issuer);
  }
  if (memo) {
    if (new TextEncoder().encode(memo).length > MEMO_TEXT_MAX_BYTES) {
      throw new Error(`memo exceeds ${MEMO_TEXT_MAX_BYTES} bytes: ${memo}`);
    }
    q.set("memo", memo);
    q.set("memo_type", "MEMO_TEXT");
  }
  if (network) {
    const net = NETWORKS[network];
    if (!net) throw new Error(`unknown network: ${network}`);
    q.set("network_passphrase", net.passphrase);
  }
  if (message) q.set("msg", String(message).slice(0, 300));
  return `web+stellar:pay?${q.toString()}`;
}

// ---------------------------------------------------------------- build bill

// Build a complete bill ready to share.
//   mode: "equal" | "weighted" | "custom" | "itemized"
//   payers: [{ name, address?, weight? (weighted), amount? (custom) }]
//   itemized mode takes `items` + tipBps/taxBps and derives the total.
// Returns shares with a SEP-7 payUri each; nothing is stored anywhere —
// the bill object itself (or its links) is the whole state.
export function buildBill({
  title,
  organizer,
  total,
  payers,
  mode = "equal",
  asset,
  network = "testnet",
  nonce,
  items,
  tipBps = 0,
  taxBps = 0,
}) {
  assertStellarAddress(organizer, "organizer address");
  if (!NETWORKS[network]) throw new Error(`unknown network: ${network}`);
  if (!Array.isArray(payers) || payers.length < 1) throw new Error("at least one payer is required");
  const names = payers.map((p) => String(p.name ?? "").trim());
  if (names.some((n) => !n)) throw new Error("every payer needs a name");
  if (new Set(names.map((n) => n.toLowerCase())).size !== names.length) {
    throw new Error("payer names must be unique");
  }
  const addresses = payers.map((p) => p.address ?? p.payerAddress ?? null);
  addresses.forEach((a) => a && assertStellarAddress(a, "payer address"));
  const known = addresses.filter(Boolean);
  if (new Set(known).size !== known.length) throw new Error("two payers share the same address");

  const resolvedAsset = asset ? normalizeAsset(asset) : assetFor(network, "XLM");
  let amounts;
  let resolvedTotal;
  let breakdown = null;
  if (mode === "equal") {
    resolvedTotal = stroopsToXlm(requirePositiveTotal(total));
    amounts = splitEqually(resolvedTotal, payers.length);
  } else if (mode === "weighted") {
    resolvedTotal = stroopsToXlm(requirePositiveTotal(total));
    amounts = splitWeighted(resolvedTotal, payers.map((p) => p.weight ?? 1));
  } else if (mode === "custom") {
    resolvedTotal = stroopsToXlm(requirePositiveTotal(total));
    amounts = splitCustom(resolvedTotal, payers.map((p) => p.amount));
  } else if (mode === "itemized") {
    breakdown = splitItemized(items, payers.length, { tipBps, taxBps });
    resolvedTotal = breakdown.total;
    amounts = breakdown.shares;
  } else {
    throw new Error(`unknown split mode: ${mode}`);
  }

  const cleanTitle = String(title ?? "Bill").trim() || "Bill";
  const id = makeBillId(cleanTitle, nonce ?? Date.now().toString(36));
  const shares = payers.map((p, i) => ({
    name: names[i],
    payerAddress: addresses[i],
    amount: amounts[i],
    amountXlm: amounts[i], // v1 field name, kept for existing evidence/tools
    ...(mode === "weighted" ? { weight: p.weight ?? 1 } : {}),
    // A zero share (weight 0, or no items assigned) needs no payment link.
    payUri:
      xlmToStroops(amounts[i]) > 0n
        ? sep7PayUri({
            destination: organizer,
            amount: amounts[i],
            memo: id,
            message: `OrbitSplit: ${cleanTitle} (${names[i]}'s share)`,
            asset: resolvedAsset,
            network,
          })
        : null,
  }));
  return {
    id,
    title: cleanTitle,
    mode,
    network,
    asset: resolvedAsset,
    total: resolvedTotal,
    totalXlm: resolvedTotal,
    organizer,
    shares,
    ...(breakdown ? { breakdown } : {}),
  };
}

// ------------------------------------------------------------- reconciliation

export function explorerTxUrl(network, hash) {
  const net = NETWORKS[network] ?? NETWORKS.testnet;
  return hash ? net.explorerTx + hash : null;
}

export function networkBadge(network) {
  return network === "mainnet" ? "MAINNET · real money" : "TESTNET · no real money";
}

function paymentMatchesAsset(bill, p) {
  const asset = bill.asset ?? { code: "XLM", issuer: null };
  const type = p.asset_type ?? p.assetType;
  const code = p.asset_code ?? p.assetCode;
  const issuer = p.asset_issuer ?? p.assetIssuer;
  if (!asset.issuer) return type === "native" && (!code || code === "XLM") && !issuer;
  return (type === "credit_alphanum4" || type === "credit_alphanum12" || !type) &&
    code === asset.code && issuer === asset.issuer;
}

// Verify one Horizon payment record against a bill, field by field.
// Returns every check explicitly so a UI / judge can audit *why* a payment
// counted (or did not) instead of trusting a settled flag. `exactAmount`
// is per-share: true only when this single payment equals the payer's full
// share to the stroop; partial payments still credit toward the share and
// are judged exact cumulatively in reconcileBill.
export function verifyPaymentEvidence(bill, p) {
  const asset = bill.asset ?? { code: "XLM", issuer: null };
  const network = bill.network ?? "testnet";
  const share = bill.shares?.find((s) => s.payerAddress && s.payerAddress === p.from) ?? null;
  let amountStroops = null;
  try { amountStroops = xlmToStroops(p.amount); } catch { /* invalid amount */ }
  const dueStroops = share ? xlmToStroops(share.amount ?? share.amountXlm) : null;
  const successful = p.successful ?? p.transaction_successful ?? p.transactionSuccessful;
  const checks = {
    networkMatches: !p.network || p.network === network,
    transactionSuccessful: successful === true,
    operationIsPayment: (p.type ?? "payment") === "payment",
    memoMatchesBill: p.memo === bill.id,
    recipientIsOrganizer: Boolean(bill.organizer) && p.to === bill.organizer,
    senderIsKnownPayer: Boolean(share),
    assetMatches: paymentMatchesAsset(bill, p),
    amountParsesExactly: amountStroops !== null && amountStroops > 0n,
    exactAmount: amountStroops !== null && dueStroops !== null && amountStroops === dueStroops,
  };
  // Crediting checks: exactAmount/sender are reported, not required, so
  // partial payments and unknown payers are visible rather than dropped.
  const creditable = checks.networkMatches && checks.transactionSuccessful &&
    checks.operationIsPayment && checks.memoMatchesBill &&
    checks.recipientIsOrganizer && checks.assetMatches && checks.amountParsesExactly;
  const reasons = Object.entries(checks)
    .filter(([k, v]) => !v && k !== "exactAmount" && k !== "senderIsKnownPayer")
    .map(([k]) => k);
  return {
    id: p.id ?? null,
    hash: p.hash ?? p.transaction_hash ?? null,
    explorer: explorerTxUrl(network, p.hash ?? p.transaction_hash),
    network,
    from: p.from ?? null,
    to: p.to ?? null,
    payerName: share?.name ?? null,
    amount: amountStroops === null ? String(p.amount ?? "") : stroopsToXlm(amountStroops),
    asset: { code: asset.code, issuer: asset.issuer ?? null },
    memo: p.memo ?? null,
    ledger: p.ledger ?? null,
    createdAt: p.created_at ?? p.createdAt ?? null,
    checks,
    creditable,
    verified: creditable,
    reasons,
  };
}

function dedupeKey(p) {
  if (p.id) return `op:${p.id}`;
  const hash = p.hash ?? p.transaction_hash;
  if (!hash) return null;
  // Same tx may contain several legitimate payment ops; only an identical
  // op (sender/recipient/amount/asset) under the same hash is a duplicate.
  return ["tx", hash, p.from, p.to, p.amount, p.asset_type ?? p.assetType,
    p.asset_code ?? p.assetCode, p.asset_issuer ?? p.assetIssuer].join(":");
}

// Given Horizon payment records for the organizer account, decide who has
// paid a bill. A payment counts only when ALL crediting checks in
// verifyPaymentEvidence pass. Records are de-duplicated by Horizon
// operation id (falling back to tx hash + op fields). Rejected and
// duplicate records are returned with reasons, never silently swallowed.
export function reconcileBill(bill, payments) {
  const byPayer = new Map();
  const seen = new Set();
  const evidence = [];
  const rejectedPayments = [];
  let duplicates = 0;
  for (const p of payments) {
    const key = dedupeKey(p);
    if (key) {
      if (seen.has(key)) { duplicates++; continue; }
      seen.add(key);
    }
    const ev = verifyPaymentEvidence(bill, p);
    if (!ev.creditable) { rejectedPayments.push(ev); continue; }
    evidence.push(ev);
    const entry = byPayer.get(p.from) ?? { paid: 0n, txHashes: [], evidence: [] };
    entry.paid += xlmToStroops(p.amount);
    if (ev.hash && !entry.txHashes.includes(ev.hash)) entry.txHashes.push(ev.hash);
    entry.evidence.push(ev);
    byPayer.set(p.from, entry);
  }

  const knownAddresses = new Set(bill.shares.map((s) => s.payerAddress).filter(Boolean));
  const shares = bill.shares.map((share) => {
    const due = xlmToStroops(share.amount ?? share.amountXlm);
    const entry = share.payerAddress ? byPayer.get(share.payerAddress) : undefined;
    const paid = entry?.paid ?? 0n;
    const status =
      due === 0n || paid === due ? "settled"
        : paid > due ? "overpaid"
        : paid > 0n ? "partial" : "unpaid";
    return {
      ...share,
      paid: stroopsToXlm(paid),
      paidXlm: stroopsToXlm(paid),
      remaining: stroopsToXlm(due > paid ? due - paid : 0n),
      overpaidBy: stroopsToXlm(paid > due ? paid - due : 0n),
      status,
      settled: paid >= due,
      exactAmount: paid === due,
      txHashes: entry?.txHashes ?? [],
      explorerLinks: (entry?.txHashes ?? []).map((h) => explorerTxUrl(bill.network ?? "testnet", h)),
      evidence: entry?.evidence ?? [],
    };
  });

  const unknownPayers = [...byPayer.entries()]
    .filter(([address]) => !knownAddresses.has(address))
    .map(([address, e]) => ({
      address, paid: stroopsToXlm(e.paid), txHashes: e.txHashes,
      explorerLinks: e.txHashes.map((h) => explorerTxUrl(bill.network ?? "testnet", h)),
      evidence: e.evidence,
    }));
  const totalDue = shares.reduce((a, s) => a + xlmToStroops(s.amount ?? s.amountXlm), 0n);
  const totalPaidKnown = shares.reduce((a, s) => a + xlmToStroops(s.paid), 0n);
  const totalPaidUnknown = unknownPayers.reduce((a, u) => a + xlmToStroops(u.paid), 0n);
  const percentSettled = totalDue === 0n ? 100
    : Math.min(100, Number((totalPaidKnown * 10_000n) / totalDue) / 100);
  const settlementSummary = {
    network: bill.network ?? "testnet",
    networkBadge: networkBadge(bill.network ?? "testnet"),
    asset: bill.asset ?? { code: "XLM", issuer: null },
    totalDue: stroopsToXlm(totalDue),
    totalPaid: stroopsToXlm(totalPaidKnown),
    totalPaidUnknown: stroopsToXlm(totalPaidUnknown),
    totalRemaining: stroopsToXlm(totalDue > totalPaidKnown ? totalDue - totalPaidKnown : 0n),
    percentSettled,
    settledCount: shares.filter((s) => s.settled).length,
    exactCount: shares.filter((s) => s.exactAmount).length,
    totalShares: shares.length,
    allSettled: shares.every((s) => s.settled),
    allExact: shares.every((s) => s.exactAmount),
    verifiedPaymentCount: evidence.length,
    rejectedPaymentCount: rejectedPayments.length,
    duplicateCount: duplicates,
    unknownPayerCount: unknownPayers.length,
  };

  return {
    ...bill,
    shares,
    unknownPayers,
    evidence,
    rejectedPayments,
    duplicatePayments: duplicates,
    ignoredPayments: rejectedPayments.length,
    totalPaid: settlementSummary.totalPaid,
    totalPaidUnknown: settlementSummary.totalPaidUnknown,
    totalRemaining: settlementSummary.totalRemaining,
    percentSettled,
    settledCount: settlementSummary.settledCount,
    allSettled: settlementSummary.allSettled,
    settlementSummary,
  };
}

// ------------------------------------------------------------ share messages

// Plain-text message an organizer can paste into any chat app. The SEP-7
// link is the payment instruction; the memo line is the fallback for
// wallets that need the bill id typed by hand.
export function shareMessage(bill, share) {
  const code = bill.asset?.code ?? "XLM";
  const lines = [
    `🧾 ${bill.title} — ${share.name}, your share is ${share.amount ?? share.amountXlm} ${code}.`,
  ];
  if (share.payUri) lines.push(`Pay in your Stellar wallet: ${share.payUri}`);
  lines.push(`Memo (bill id): ${bill.id} · Network: ${bill.network ?? "testnet"}`);
  return lines.join("\n");
}

export function reminderMessage(reconciledBill) {
  const code = reconciledBill.asset?.code ?? "XLM";
  const owing = reconciledBill.shares.filter((s) => !s.settled);
  if (owing.length === 0) return `✅ ${reconciledBill.title} is fully settled. Thanks everyone!`;
  const lines = [`⏳ ${reconciledBill.title} — still open (${reconciledBill.percentSettled}% settled):`];
  for (const s of owing) {
    lines.push(`• ${s.name}: ${s.remaining} ${code} left${s.payUri ? ` — ${s.payUri}` : ""}`);
  }
  return lines.join("\n");
}
