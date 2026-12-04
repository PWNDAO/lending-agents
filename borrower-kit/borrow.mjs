// Borrow USDC from the PWN lender agent on Hedera testnet, with HBAR (wrapped as WHBAR) as collateral.
// Needs only Node 18+, `npm install` in this folder, and an ECDSA private key in PRIVATE_KEY.
//
//   node borrow.mjs offers                      # list offers you can take now
//   node borrow.mjs borrow <offerSeq> <usdc>    # take an offer: associates USDC, wraps HBAR, approves, createLOAN
//   node borrow.mjs status <loanId>             # state, amount due, default time
//   node borrow.mjs repay <loanId>              # repay, then unwrap the returned WHBAR to HBAR (--keep-whbar to skip)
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

const provider = new ethers.JsonRpcProvider(RPC, 296);
const wallet = process.env.PRIVATE_KEY ? new ethers.Wallet(process.env.PRIVATE_KEY, provider) : null;
const runner = wallet ?? provider;
const loan = new ethers.Contract(D.simpleLoan, ABI.loan, runner);
const elastic = new ethers.Contract(D.elasticProposal, ABI.elasticProposal, provider);
const usdc = new ethers.Contract(USDC.address, [
  "function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)",
  "function associate() returns (int64)"], runner); // associate(): HIP-719 facade on every HTS token
const whbar = new ethers.Contract(WHBAR.address, [
  "function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)",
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
    const j = await (await fetch(url)).json();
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

// Returns { p, left } for a usable elastic USDC/WHBAR offer, or throws with the reason.
async function checkOffer(m) {
  if (m?.type !== "pwn.offer" || m.chainId !== 296) throw new Error("not an offer");
  if (m.proposalContract?.toLowerCase() !== D.elasticProposal.toLowerCase()) throw new Error("not an elastic offer");
  const p = m.proposal;
  if (p.creditAddress.toLowerCase() !== USDC.address.toLowerCase() || p.collateralAddress.toLowerCase() !== WHBAR.address.toLowerCase())
    throw new Error("not a USDC-for-WHBAR offer");
  if ((await elastic.getProposalHash(p)) !== m.proposalHash) throw new Error("hash mismatch");
  if (ethers.recoverAddress(m.proposalHash, m.signature).toLowerCase() !== p.proposer.toLowerCase()) throw new Error("bad signature");
  if (BigInt(p.expiration) <= BigInt((await provider.getBlock("latest")).timestamp)) throw new Error("expired");
  if (!(await revoked.isNonceUsable(p.proposer, p.nonceSpace, p.nonce))) throw new Error("revoked");
  const left = BigInt(p.availableCreditLimit) - await utilized.utilizedCredit(p.proposer, p.utilizedCreditId);
  const lenderHas = await usdc.balanceOf(p.proposer);
  const max = left < lenderHas ? left : lenderHas;
  if (max < BigInt(p.minCreditAmount)) throw new Error("credit used up");
  if (p.allowedAcceptor !== ethers.ZeroAddress && p.allowedAcceptor.toLowerCase() !== wallet?.address.toLowerCase()) throw new Error("reserved for another borrower");
  return { p, max };
}

const describe = (seq, p, max) => ({
  offer: seq, credit: "USDC",
  minUsdc: fmt(p.minCreditAmount, 6), maxUsdc: fmt(max, 6),
  whbarPerUsdc: fmt(10n ** 6n * 10n ** 38n / BigInt(p.creditPerCollateralUnit), 8),
  aprPercent: Number(p.accruingInterestAPR) / 100, durationDays: Number(p.durationOrDate) / 86400,
  validUntil: new Date(Number(p.expiration) * 1000).toISOString(),
});

async function ensureUsdcAssociated() {
  const r = await (await fetch(`${MIRROR}/api/v1/accounts/${wallet.address}/tokens?token.id=${USDC.tokenId}`)).json();
  if (r._status) throw new Error(`account ${wallet.address} not found on Hedera testnet; fund it with HBAR first (portal.hedera.com/faucet)`);
  if (r.tokens?.length) return log("  USDC already associated");
  await send("associate USDC", usdc.associate({ gasLimit: GAS.associate }));
}

const [cmd, ...args] = process.argv.slice(2);
try {
  if (cmd === "offers") {
    const list = [];
    for (const { seq, body } of (await readTopic()).reverse()) {
      try { const { p, max } = await checkOffer(body); list.push(describe(seq, p, max)); } catch {}
    }
    for (const o of list) log(`  #${o.offer}: ${o.minUsdc}–${o.maxUsdc} USDC, ${o.whbarPerUsdc} WHBAR per USDC, ${o.aprPercent}% APR, ${o.durationDays} days`);
    done({ offers: list });
  } else if (cmd === "borrow") {
    needWallet();
    const [seqArg, amountArg] = args;
    if (!amountArg) throw new Error("usage: borrow <offerSeq> <usdcAmount>");
    const msg = (await readTopic()).find(m => m.seq === Number(seqArg));
    const { p, max } = await checkOffer(msg?.body);
    const amount = ethers.parseUnits(amountArg, 6);
    if (amount < BigInt(p.minCreditAmount) || amount > max) throw new Error(`amount must be ${fmt(p.minCreditAmount, 6)}–${fmt(max, 6)} USDC`);
    const collateral = await elastic.getCollateralAmount(amount, p.creditPerCollateralUnit);
    log(`  borrowing ${amountArg} USDC for ${fmt(collateral, 8)} WHBAR`);

    await ensureUsdcAssociated();
    const have = await whbar.balanceOf(wallet.address);
    if (have < collateral) {
      const wrap = collateral - have; // tinybars; the relay takes value in 18 decimals
      const hbar = await provider.getBalance(wallet.address);
      if (hbar < wrap * 10n ** 10n + ethers.parseEther("5")) throw new Error(`need ${fmt(wrap, 8)} HBAR to wrap plus ~5 HBAR for gas; have ${ethers.formatEther(hbar)}`);
      await send(`wrap ${fmt(wrap, 8)} HBAR`, whbar.deposit({ value: wrap * 10n ** 10n, gasLimit: GAS.deposit }));
    }
    await send("approve WHBAR", whbar.approve(D.simpleLoan, collateral, { gasLimit: GAS.approveErc20 }));
    const r = await send("createLOAN", loan.createLOAN(
      { proposalContract: D.elasticProposal, proposalData: await elastic.encodeProposalData(p, { creditAmount: amount }), proposalInclusionProof: [], signature: msg.body.signature },
      { sourceOfFunds: p.proposer }, { refinancingLoanId: 0, revokeNonce: false, nonce: 0 }, "0x", { gasLimit: GAS.create }));
    const ev = r.logs.map(l => { try { return loan.interface.parseLog(l); } catch { return null; } }).find(e => e?.name === "LOANCreated");
    const l = await loan.getLOAN(ev.args.loanId);
    done({ loanId: ev.args.loanId, borrowedUsdc: amountArg, collateralWhbar: fmt(collateral, 8), dueBy: new Date(Number(l.defaultTimestamp) * 1000).toISOString() });
  } else if (cmd === "status") {
    const id = BigInt(args[0]);
    const l = await loan.getLOAN(id);
    const names = { 0: "none or repaid", 2: "running", 3: "repaid, waiting for lender", 4: "defaulted" };
    const s = Number(l.status);
    done({ loanId: id, status: names[s] ?? s, ...(s !== 0 && { dueUsdc: fmt(l.repaymentAmount, 6),
      collateralWhbar: fmt(l.collateral.amount, 8), dueBy: new Date(Number(l.defaultTimestamp) * 1000).toISOString() }) });
  } else if (cmd === "repay") {
    needWallet();
    const id = BigInt(args[0]);
    const l = await loan.getLOAN(id);
    if (Number(l.status) !== 2) throw new Error("loan is not running (status " + l.status + ")");
    // Interest accrues per minute; approve a little extra so a block or two of delay doesn't break it.
    const due = await loan.loanRepaymentAmount(id), bal = await usdc.balanceOf(wallet.address);
    if (bal < due) throw new Error(`need ${fmt(due, 6)} USDC to repay (principal + interest), have ${fmt(bal, 6)}`);
    const margin = due + due / 1000n + 1n, approve = bal < margin ? bal : margin;
    await send(`approve ${fmt(approve, 6)} USDC`, usdc.approve(D.simpleLoan, approve, { gasLimit: GAS.approveHts }));
    await send("repayLOAN", loan.repayLOAN(id, { gasLimit: GAS.repay }));
    if (!args.includes("--keep-whbar")) await send(`unwrap ${fmt(l.collateral.amount, 8)} WHBAR`, whbar.withdraw(l.collateral.amount, { gasLimit: GAS.withdraw }));
    done({ loanId: id, repaidUsdc: fmt(due, 6), collateralReturnedWhbar: fmt(l.collateral.amount, 8) });
  } else {
    log("usage: offers | borrow <offerSeq> <usdc> | status <loanId> | repay <loanId> [--keep-whbar]");
    process.exitCode = 1;
  }
} catch (e) {
  done({ error: e.shortMessage ?? e.message });
  process.exitCode = 1;
}
