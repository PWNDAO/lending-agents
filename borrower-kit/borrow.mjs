// Borrow from the PWN lender agent on Hedera testnet. Two kinds of offers, both elastic (you pick the amount):
//   USDC against HBAR collateral, and HBAR against USDC collateral. HBAR travels as WHBAR inside the loan;
//   the kit wraps and unwraps it for you.
// Needs only Node 18+, `npm install` in this folder, and an ECDSA private key in PRIVATE_KEY.
//
//   node borrow.mjs offers                       # list offers you can take now
//   node borrow.mjs borrow <offerSeq> <amount>   # take an offer (amount in the credit token): associates USDC, wraps HBAR, approves, createLOAN
//   node borrow.mjs status <loanId>              # state, amount due, default time
//   node borrow.mjs repay <loanId>               # repay (wraps HBAR if the credit is WHBAR), get the collateral back
//   --keep-whbar on borrow/repay skips unwrapping WHBAR to HBAR.
//
// Every command ends with one JSON line on stdout, for agents. Progress goes to stderr.
// Env: PRIVATE_KEY (required for borrow/repay), HEDERA_RPC_URL, HEDERA_MIRROR_URL (testnet defaults).
import { ethers } from "ethers";
import fs from "fs";

const D = JSON.parse(fs.readFileSync(new URL("../deployments/hedera-testnet.json", import.meta.url)));
const ABI = JSON.parse(fs.readFileSync(new URL("./abi.json", import.meta.url)));
const RPC = process.env.HEDERA_RPC_URL ?? "https://testnet.hashio.io/api";
const MIRROR = process.env.HEDERA_MIRROR_URL ?? "https://testnet.mirrornode.hedera.com";
const USDC = D.testTokens.USDC, WHBAR = D.testTokens.WHBAR;

const provider = new ethers.JsonRpcProvider(RPC, 296, { batchMaxCount: 1 });
const wallet = process.env.PRIVATE_KEY ? new ethers.Wallet(process.env.PRIVATE_KEY, provider) : null;
const runner = wallet ?? provider;
const loan = new ethers.Contract(D.simpleLoan, ABI.loan, runner);
const elastic = new ethers.Contract(D.elasticProposal, ABI.elasticProposal, provider);
const usdc = new ethers.Contract(USDC.address, [
  "function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function associate() returns (int64)"], runner); // associate(): HIP-719 facade on every HTS token
const whbar = new ethers.Contract(WHBAR.address, [
  "function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function deposit() payable", "function withdraw(uint256)"], runner);
const utilized = new ethers.Contract(D.utilizedCredit, ["function utilizedCredit(address,bytes32) view returns (uint256)"], provider);
const revoked = new ethers.Contract(D.revokedNonce, ["function isNonceUsable(address,uint256,uint256) view returns (bool)"], provider);

// Hedera charges at least 80% of the gas limit, so keep limits tight (measured on testnet, plus margin).
const GAS = { associate: 1_000_000, deposit: 100_000, approveErc20: 100_000, approveHts: 1_000_000, create: 700_000, repay: 1_200_000, withdraw: 100_000 };
const log = (...a) => console.error(...a);
const done = (obj) => { console.log(JSON.stringify(obj, (_, v) => (typeof v === "bigint" ? v.toString() : v))); };
const fmt = (v, d) => ethers.formatUnits(v, d);
const needWallet = () => { if (!wallet) throw new Error("set PRIVATE_KEY (hex ECDSA key of your Hedera testnet account)"); };

async function send(label, p) {
  const tx = await p; const r = await tx.wait();
  log(`  ${r.status === 1 ? "ok  " : "FAIL"} ${label}  https://hashscan.io/testnet/transaction/${tx.hash}`);
  if (r.status !== 1) throw new Error(label + " failed");
  return r;
}

// Read every message on the offers topic, joining chunked ones (messages over 1024 bytes are split).
async function readTopic() {
  const raw = [];
  for (let url = `${MIRROR}/api/v1/topics/${D.offersTopic}/messages?order=asc&limit=100`; url;) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`offers topic returned HTTP ${response.status}`);
    const j = await response.json();
    raw.push(...j.messages);
    url = j.links?.next ? MIRROR + j.links.next : null;
  }
  const groups = new Map();
  for (const m of raw) {
    const ci = m.chunk_info, key = ci ? `${ci.initial_transaction_id.account_id}@${ci.initial_transaction_id.transaction_valid_start}` : m.sequence_number;
    if (!groups.has(key)) groups.set(key, { total: ci?.total ?? 1, parts: [] });
    groups.get(key).parts.push(m);
  }
  const out = [];
  for (const { total, parts } of groups.values()) {
    if (parts.length < total) continue;
    parts.sort((a, b) => (a.chunk_info?.number ?? 1) - (b.chunk_info?.number ?? 1));
    let body = null;
    try { body = JSON.parse(Buffer.concat(parts.map(p => Buffer.from(p.message, "base64"))).toString("utf8")); } catch {}
    out.push({ seq: parts[0].sequence_number, body }); // an offer is named by its first chunk's sequence number
  }
  return out;
}

// The two tokens the kit handles. An offer lends one against the other.
const TOK = {
  [USDC.address.toLowerCase()]: { symbol: "USDC", decimals: 6, c: usdc, hts: true },
  [WHBAR.address.toLowerCase()]: { symbol: "WHBAR", decimals: 8, c: whbar, hts: false },
};
const tok = (a) => TOK[a.toLowerCase()];

// Returns { p, max, credit, coll } for a usable elastic USDC/WHBAR offer (either direction), or throws with the reason.
async function checkOffer(m) {
  if (m?.type !== "pwn.offer" || m.chainId !== 296) throw new Error("not an offer");
  if (m.proposalContract?.toLowerCase() !== D.elasticProposal.toLowerCase()) throw new Error("not an elastic offer");
  const p = m.proposal, credit = tok(p.creditAddress), coll = tok(p.collateralAddress);
  if (!p.isOffer || p.loanContract?.toLowerCase() !== D.simpleLoan.toLowerCase()) throw new Error("not a lender offer for this loan contract");
  if (!credit || !coll || credit === coll) throw new Error("not a USDC/WHBAR offer");
  if ((await elastic.getProposalHash(p)) !== m.proposalHash) throw new Error("hash mismatch");
  // An offer made on-chain (makeProposal, the ED25519 path) needs no signature: PWN checks proposalsMade first.
  if (!(await elastic.proposalsMade(m.proposalHash).catch(() => false))) {
    if (!m.signature || m.signature === "0x") throw new Error("unsigned and not made on-chain");
    if (ethers.recoverAddress(m.proposalHash, m.signature).toLowerCase() !== p.proposer.toLowerCase()) throw new Error("bad signature");
  }
  if (BigInt(p.expiration) <= BigInt((await provider.getBlock("latest")).timestamp)) throw new Error("expired");
  if (!(await revoked.isNonceUsable(p.proposer, p.nonceSpace, p.nonce))) throw new Error("revoked");
  const [balance, allowance] = await Promise.all([
    credit.c.balanceOf(p.proposer), credit.c.allowance(p.proposer, D.simpleLoan),
  ]);
  let max = balance < allowance ? balance : allowance;
  const limit = BigInt(p.availableCreditLimit);
  if (limit > 0n) {
    const remaining = limit - await utilized.utilizedCredit(p.proposer, p.utilizedCreditId);
    if (remaining < max) max = remaining;
  }
  if (max < BigInt(p.minCreditAmount)) throw new Error("credit used up");
  if (p.allowedAcceptor !== ethers.ZeroAddress && p.allowedAcceptor.toLowerCase() !== wallet?.address.toLowerCase()) throw new Error("reserved for another borrower");
  return { p, max, credit, coll };
}

const describe = (seq, { p, max, credit, coll }) => ({
  offer: seq, credit: credit.symbol, collateral: coll.symbol,
  min: fmt(p.minCreditAmount, credit.decimals), max: fmt(max, credit.decimals),
  collateralPerCredit: fmt(10n ** BigInt(credit.decimals) * 10n ** 38n / BigInt(p.creditPerCollateralUnit), coll.decimals),
  aprPercent: Number(p.accruingInterestAPR) / 100, durationDays: Number(p.durationOrDate) / 86400,
  validUntil: new Date(Number(p.expiration) * 1000).toISOString(),
});

async function ensureUsdcAssociated() {
  const r = await (await fetch(`${MIRROR}/api/v1/accounts/${wallet.address}/tokens?token.id=${USDC.tokenId}`)).json();
  if (r._status) throw new Error(`account ${wallet.address} not found on Hedera testnet; fund it with HBAR first (portal.hedera.com/faucet)`);
  if (r.tokens?.length) return log("  USDC already associated");
  await send("associate USDC", usdc.associate({ gasLimit: GAS.associate }));
}

// Make sure the wallet holds `amount` WHBAR, wrapping HBAR for the shortfall (keeps ~5 HBAR for gas).
async function ensureWhbar(amount) {
  const have = await whbar.balanceOf(wallet.address);
  if (have >= amount) return;
  const wrap = amount - have; // tinybars; the relay takes value in 18 decimals
  const hbar = await provider.getBalance(wallet.address);
  if (hbar < wrap * 10n ** 10n + ethers.parseEther("5")) throw new Error(`need ${fmt(wrap, 8)} HBAR to wrap plus ~5 HBAR for gas; have ${ethers.formatEther(hbar)}`);
  await send(`wrap ${fmt(wrap, 8)} HBAR`, whbar.deposit({ value: wrap * 10n ** 10n, gasLimit: GAS.deposit }));
}

const approve = (t, amount) => send(`approve ${fmt(amount, t.decimals)} ${t.symbol}`,
  t.c.approve(D.simpleLoan, amount, { gasLimit: t.hts ? GAS.approveHts : GAS.approveErc20 }));
const unwrap = (amount) => send(`unwrap ${fmt(amount, 8)} WHBAR`, whbar.withdraw(amount, { gasLimit: GAS.withdraw }));

const [cmd, ...args] = process.argv.slice(2);
try {
  if (cmd === "offers") {
    const list = [];
    for (const { seq, body } of (await readTopic()).reverse()) {
      try { list.push(describe(seq, await checkOffer(body))); } catch {}
    }
    for (const o of list) log(`  #${o.offer}: borrow ${o.min}–${o.max} ${o.credit}, ${o.collateralPerCredit} ${o.collateral} collateral per ${o.credit}, ${o.aprPercent}% APR, ${o.durationDays} days`);
    done({ offers: list });
  } else if (cmd === "borrow") {
    needWallet();
    const [seqArg, amountArg] = args;
    if (!amountArg) throw new Error("usage: borrow <offerSeq> <amount>");
    const msg = (await readTopic()).find(m => m.seq === Number(seqArg));
    const o = await checkOffer(msg?.body), { p, max, credit, coll } = o;
    const amount = ethers.parseUnits(amountArg, credit.decimals);
    if (amount < BigInt(p.minCreditAmount) || amount > max)
      throw new Error(`amount must be ${fmt(p.minCreditAmount, credit.decimals)}–${fmt(max, credit.decimals)} ${credit.symbol}`);
    const collateral = await elastic.getCollateralAmount(amount, p.creditPerCollateralUnit);
    log(`  borrowing ${amountArg} ${credit.symbol} for ${fmt(collateral, coll.decimals)} ${coll.symbol}`);

    await ensureUsdcAssociated(); // USDC is either received (credit) or returned later (collateral)
    if (coll === TOK[WHBAR.address.toLowerCase()]) await ensureWhbar(collateral);
    else if ((await usdc.balanceOf(wallet.address)) < collateral)
      throw new Error(`need ${fmt(collateral, 6)} USDC as collateral; get testnet USDC at faucet.circle.com (Hedera Testnet, your 0.0.x account id)`);
    await approve(coll, collateral);
    const r = await send("createLOAN", loan.createLOAN(
      { proposalContract: D.elasticProposal, proposalData: await elastic.encodeProposalData(p, { creditAmount: amount }), proposalInclusionProof: [], signature: msg.body.signature },
      { sourceOfFunds: p.proposer }, { refinancingLoanId: 0, revokeNonce: false, nonce: 0 }, "0x", { gasLimit: GAS.create }));
    const ev = r.logs.map(l => { try { return loan.interface.parseLog(l); } catch { return null; } }).find(e => e?.name === "LOANCreated");
    if (credit.symbol === "WHBAR" && !args.includes("--keep-whbar")) await unwrap(amount);
    const l = await loan.getLOAN(ev.args.loanId);
    done({ loanId: ev.args.loanId, borrowed: amountArg, credit: credit.symbol, collateral: fmt(collateral, coll.decimals),
      collateralToken: coll.symbol, dueBy: new Date(Number(l.defaultTimestamp) * 1000).toISOString() });
  } else if (cmd === "status") {
    const id = BigInt(args[0]);
    const l = await loan.getLOAN(id);
    const names = { 0: "none or repaid", 2: "running", 3: "repaid, waiting for lender", 4: "defaulted" };
    const s = Number(l.status), credit = tok(l.credit.assetAddress), coll = tok(l.collateral.assetAddress);
    done({ loanId: id, status: names[s] ?? s, ...(s !== 0 && {
      due: fmt(await loan.loanRepaymentAmount(id), credit?.decimals ?? 18), credit: credit?.symbol ?? l.credit.assetAddress,
      collateral: fmt(l.collateral.amount, coll?.decimals ?? 18), collateralToken: coll?.symbol ?? l.collateral.assetAddress,
      dueBy: new Date(Number(l.defaultTimestamp) * 1000).toISOString() }) });
  } else if (cmd === "repay") {
    needWallet();
    const id = BigInt(args[0]);
    const l = await loan.getLOAN(id);
    if (Number(l.status) !== 2) throw new Error("loan is not running (status " + l.status + ")");
    const credit = tok(l.credit.assetAddress), coll = tok(l.collateral.assetAddress);
    if (!credit || !coll) throw new Error("not a USDC/WHBAR loan");
    // Interest accrues per minute; approve a little extra so a block or two of delay doesn't break it.
    const due = await loan.loanRepaymentAmount(id), margin = due + due / 1000n + 1n;
    if (credit.symbol === "WHBAR") await ensureWhbar(margin);
    const bal = await credit.c.balanceOf(wallet.address);
    if (bal < due) throw new Error(`need ${fmt(due, credit.decimals)} ${credit.symbol} to repay (principal + interest), have ${fmt(bal, credit.decimals)}`);
    await approve(credit, bal < margin ? bal : margin);
    await send("repayLOAN", loan.repayLOAN(id, { gasLimit: GAS.repay }));
    const keep = args.includes("--keep-whbar");
    if (coll.symbol === "WHBAR" && !keep) await unwrap(l.collateral.amount);
    if (credit.symbol === "WHBAR" && !keep) { const rest = await whbar.balanceOf(wallet.address); if (rest > 0n) await unwrap(rest); }
    done({ loanId: id, repaid: fmt(due, credit.decimals), credit: credit.symbol, collateralReturned: fmt(l.collateral.amount, coll.decimals), collateralToken: coll.symbol });
  } else {
    log("usage: offers | borrow <offerSeq> <amount> [--keep-whbar] | status <loanId> | repay <loanId> [--keep-whbar]");
    process.exitCode = 1;
  }
} catch (e) {
  done({ error: e.shortMessage ?? e.message });
  process.exitCode = 1;
}
