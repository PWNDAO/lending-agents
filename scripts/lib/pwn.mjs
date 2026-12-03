// Shared PWN v1.3 helpers for the agents on Hedera testnet (ethers v6).
import { ethers } from "ethers";
import dotenv from "dotenv";
import fs from "fs";
dotenv.config({ path: new URL("../../.env", import.meta.url) });

export const D = JSON.parse(fs.readFileSync(new URL("../../deployments/hedera-testnet.json", import.meta.url)));
const abi = (name) => JSON.parse(fs.readFileSync(new URL(`../../contracts/out/${name}.sol/${name}.json`, import.meta.url))).abi;

export const provider = new ethers.JsonRpcProvider(process.env.HEDERA_RPC_URL, 296);
export const wallets = {
  deployer: new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider),
  lender: new ethers.Wallet(process.env.LENDER_AGENT_PRIVATE_KEY, provider),
  borrower: new ethers.Wallet(process.env.BORROWER_AGENT_PRIVATE_KEY, provider),
};
const ERC20 = [
  "function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
];
export const tokens = Object.fromEntries(Object.entries(D.testTokens).map(([sym, t]) =>
  [sym, { ...t, symbol: sym, contract: new ethers.Contract(t.address, ERC20, provider) }]));
export const tokenByAddress = (a) => Object.values(tokens).find(t => t.address.toLowerCase() === a.toLowerCase());
export const loan = new ethers.Contract(D.simpleLoan, abi("PWNSimpleLoan"), provider);
export const proposals = new ethers.Contract(D.simpleProposal, abi("PWNSimpleLoanSimpleProposal"), provider);
export const revokedNonce = new ethers.Contract(D.revokedNonce,
  ["function isNonceUsable(address,uint256,uint256) view returns (bool)"], provider);
export const GAS = { gasLimit: 3_000_000 };

export async function send(label, p) {
  const tx = await p; const r = await tx.wait();
  console.log(`  ${r.status === 1 ? "ok " : "FAIL"} ${label}  gas=${r.gasUsed}  https://hashscan.io/testnet/transaction/${tx.hash}`);
  if (r.status !== 1) throw new Error(label + " failed");
  return r;
}

// Build a Simple proposal from whole-unit terms; open to anyone unless `acceptor` is set.
export async function buildOffer(lender, { credit, creditAmount, collateral, collateralAmount, fixedInterest, durationSec, validSec = 3600, acceptor = ethers.ZeroAddress }) {
  const c = tokens[credit], k = tokens[collateral];
  const now = (await provider.getBlock("latest")).timestamp;
  return {
    collateralCategory: 0, collateralAddress: k.address, collateralId: 0,
    collateralAmount: ethers.parseUnits(String(collateralAmount), k.decimals),
    checkCollateralStateFingerprint: false, collateralStateFingerprint: ethers.ZeroHash,
    creditAddress: c.address, creditAmount: ethers.parseUnits(String(creditAmount), c.decimals),
    availableCreditLimit: 0, utilizedCreditId: ethers.ZeroHash,
    fixedInterestAmount: ethers.parseUnits(String(fixedInterest), c.decimals), accruingInterestAPR: 0,
    durationOrDate: durationSec, expiration: now + validSec,
    allowedAcceptor: acceptor, proposer: lender.address,
    proposerSpecHash: await loan.getLenderSpecHash({ sourceOfFunds: lender.address }),
    isOffer: true, refinancingLoanId: 0, nonceSpace: 0,
    nonce: BigInt(ethers.hexlify(ethers.randomBytes(16))), loanContract: D.simpleLoan,
  };
}

const toJson = (p) => Object.fromEntries(Object.entries(p).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]));

// Sign an offer and wrap it in the v1 HCS message (docs/offer-format.md).
export async function signOfferMessage(lender, p, rationale, inReplyTo) {
  const proposalHash = await proposals.getProposalHash(p);
  const c = tokenByAddress(p.creditAddress), k = tokenByAddress(p.collateralAddress);
  return {
    v: 1, type: "pwn.offer", chainId: 296, loanContract: D.simpleLoan, proposalContract: D.simpleProposal,
    proposal: toJson(p), proposalHash, signature: lender.signingKey.sign(proposalHash).serialized,
    terms: {
      credit: { symbol: c?.symbol, amount: ethers.formatUnits(p.creditAmount, c?.decimals ?? 18) },
      collateral: { symbol: k?.symbol, amount: ethers.formatUnits(p.collateralAmount, k?.decimals ?? 18) },
      fixedInterest: ethers.formatUnits(p.fixedInterestAmount, c?.decimals ?? 18),
      durationSec: Number(p.durationOrDate), expiresAt: Number(p.expiration),
    },
    rationale,
    ...(inReplyTo ? { inReplyTo } : {}),
  };
}

// Returns null if the offer is usable, otherwise the reason it is not.
export async function verifyOffer(m) {
  try {
    if (m?.v !== 1 || m.type !== "pwn.offer" || m.chainId !== 296) return "unknown format";
    if (m.loanContract?.toLowerCase() !== D.simpleLoan.toLowerCase()
      || m.proposalContract?.toLowerCase() !== D.simpleProposal.toLowerCase()) return "unknown contracts";
    const p = m.proposal;
    if ((await proposals.getProposalHash(p)) !== m.proposalHash) return "hash mismatch";
    if (ethers.recoverAddress(m.proposalHash, m.signature).toLowerCase() !== p.proposer.toLowerCase()) return "bad signature";
    if (BigInt(p.expiration) <= BigInt((await provider.getBlock("latest")).timestamp)) return "expired";
    if (!(await revokedNonce.isNonceUsable(p.proposer, p.nonceSpace, p.nonce))) return "taken or revoked";
    const credit = new ethers.Contract(p.creditAddress, ERC20, provider);
    if ((await credit.balanceOf(p.proposer)) < BigInt(p.creditAmount)) return "lender lacks credit";
    if ((await credit.allowance(p.proposer, D.simpleLoan)) < BigInt(p.creditAmount)) return "lender allowance too low";
    return null;
  } catch (e) { return "invalid: " + (e.shortMessage ?? e.message); }
}

// Borrower accepts a verified offer. Returns the new loanId.
export async function acceptOffer(borrower, m) {
  const p = m.proposal;
  const collateral = new ethers.Contract(p.collateralAddress, ERC20, borrower);
  await send("borrower approve collateral", collateral.approve(D.simpleLoan, p.collateralAmount, GAS));
  const r = await send("borrower createLOAN", loan.connect(borrower).createLOAN(
    { proposalContract: D.simpleProposal, proposalData: await proposals.encodeProposalData(p), proposalInclusionProof: [], signature: m.signature },
    { sourceOfFunds: p.proposer }, { refinancingLoanId: 0, revokeNonce: false, nonce: 0 }, "0x", GAS));
  const ev = r.logs.map(l => { try { return loan.interface.parseLog(l); } catch { return null; } }).find(e => e?.name === "LOANCreated");
  return ev.args.loanId;
}

// ---- borrower requests (pwn.request) ----

const requestPayload = (r) => JSON.stringify({ v: r.v, type: r.type, chainId: r.chainId, borrower: r.borrower, want: r.want, expiresAt: r.expiresAt, note: r.note });

export async function signRequestMessage(borrower, { credit, creditAmount, collateral, collateralAmount, maxInterest, durationSec, validSec = 3600, note = "" }) {
  const now = (await provider.getBlock("latest")).timestamp;
  const tok = (sym, amount) => ({ symbol: sym, address: tokens[sym].address, amount: String(amount) });
  const r = {
    v: 1, type: "pwn.request", chainId: 296, borrower: borrower.address,
    want: { credit: tok(credit, creditAmount), collateral: tok(collateral, collateralAmount), maxInterest: String(maxInterest), durationSec: Number(durationSec) },
    expiresAt: now + validSec, note,
  };
  return { ...r, signature: await borrower.signMessage(requestPayload(r)) };
}

// Returns null if the request is worth answering, otherwise the reason it is not.
export async function verifyRequest(r) {
  try {
    if (r?.v !== 1 || r.type !== "pwn.request" || r.chainId !== 296) return "unknown format";
    if (ethers.verifyMessage(requestPayload(r), r.signature).toLowerCase() !== r.borrower.toLowerCase()) return "bad signature";
    if (BigInt(r.expiresAt) <= BigInt((await provider.getBlock("latest")).timestamp)) return "expired";
    const k = tokenByAddress(r.want.collateral.address), c = tokenByAddress(r.want.credit.address);
    if (!k || !c) return "unknown token";
    if ((await k.contract.balanceOf(r.borrower)) < ethers.parseUnits(r.want.collateral.amount, k.decimals)) return "borrower lacks collateral";
    return null;
  } catch (e) { return "invalid: " + (e.shortMessage ?? e.message); }
}
