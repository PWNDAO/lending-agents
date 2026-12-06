// Shared PWN v1.3 helpers for the agents on Hedera testnet (ethers v6).
import { ethers } from "ethers";
import dotenv from "dotenv";
import fs from "fs";
dotenv.config({ path: new URL("../../.env", import.meta.url) });

export const D = JSON.parse(fs.readFileSync(new URL("../../deployments/hedera-testnet.json", import.meta.url)));
// ABIs from a local forge build when present, else the committed copies in scripts/abi (containers have no contracts/out).
const abi = (name) => {
  const built = new URL(`../../contracts/out/${name}.sol/${name}.json`, import.meta.url);
  return fs.existsSync(built) ? JSON.parse(fs.readFileSync(built)).abi : JSON.parse(fs.readFileSync(new URL(`../abi/${name}.json`, import.meta.url)));
};

// No JSON-RPC batching: the Hashio relay rejects eth_getLogs inside a batch ("could not coalesce error" in ethers).
export const provider = new ethers.JsonRpcProvider(process.env.HEDERA_RPC_URL ?? "https://testnet.hashio.io/api", 296, { batchMaxCount: 1 });
// A wallet exists only if its key is set, so a process can run with just the keys it needs.
const walletFor = (name) => (process.env[name] ? new ethers.Wallet(process.env[name], provider) : undefined);
export const wallets = {
  deployer: walletFor("DEPLOYER_PRIVATE_KEY"),
  lender: walletFor("LENDER_AGENT_PRIVATE_KEY"),
  borrower: walletFor("BORROWER_AGENT_PRIVATE_KEY"),
  autoLender: walletFor("AUTO_LENDER_PRIVATE_KEY"), // lender-agent.mjs runtime; never the same wallet as `lender`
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
export const elasticProposals = new ethers.Contract(D.elasticProposal, abi("PWNSimpleLoanElasticProposal"), provider);
export const revokedNonce = new ethers.Contract(D.revokedNonce,
  ["function isNonceUsable(address,uint256,uint256) view returns (bool)"], provider);
export const utilizedCredit = new ethers.Contract(D.utilizedCredit,
  ["function utilizedCredit(address,bytes32) view returns (uint256)"], provider);
const isElastic = (m) => m.proposalContract?.toLowerCase() === D.elasticProposal.toLowerCase();
const proposalContractOf = (m) => (isElastic(m) ? elasticProposals : proposals);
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

// Build an Elastic proposal: the borrower picks any credit amount between minCredit and what is left of the
// shared limit, and locks `collateralPerCredit` whole collateral tokens per whole credit token.
// Interest is an APR (percent), so it scales with the amount borrowed; the fixed part is zero.
export async function buildElasticOffer(lender, { credit, collateral, collateralPerCredit, minCredit, limit, aprPercent, durationSec, validSec = 3600, acceptor = ethers.ZeroAddress }) {
  const c = tokens[credit], k = tokens[collateral];
  const now = (await provider.getBlock("latest")).timestamp;
  const nonce = BigInt(ethers.hexlify(ethers.randomBytes(16)));
  return {
    collateralCategory: 0, collateralAddress: k.address, collateralId: 0,
    checkCollateralStateFingerprint: false, collateralStateFingerprint: ethers.ZeroHash,
    creditAddress: c.address,
    creditPerCollateralUnit: 10n ** BigInt(c.decimals) * 10n ** 38n / ethers.parseUnits(String(collateralPerCredit), k.decimals),
    minCreditAmount: ethers.parseUnits(String(minCredit), c.decimals),
    availableCreditLimit: ethers.parseUnits(String(limit), c.decimals),
    utilizedCreditId: ethers.keccak256(ethers.toBeHex(nonce, 32)),
    fixedInterestAmount: 0, accruingInterestAPR: Math.round(Number(aprPercent) * 100),
    durationOrDate: durationSec, expiration: now + validSec,
    allowedAcceptor: acceptor, proposer: lender.address,
    proposerSpecHash: await loan.getLenderSpecHash({ sourceOfFunds: lender.address }),
    isOffer: true, refinancingLoanId: 0, nonceSpace: 0, nonce, loanContract: D.simpleLoan,
  };
}

const toJson = (p) => Object.fromEntries(Object.entries(p).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]));

// Sign an offer and wrap it in the v1 HCS message (docs/offer-format.md).
export async function signOfferMessage(lender, p, rationale, inReplyTo) {
  const elastic = "creditPerCollateralUnit" in p;
  const proposalContract = elastic ? D.elasticProposal : D.simpleProposal;
  const proposalHash = await (elastic ? elasticProposals : proposals).getProposalHash(p);
  const c = tokenByAddress(p.creditAddress), k = tokenByAddress(p.collateralAddress);
  const cd = c?.decimals ?? 18, kd = k?.decimals ?? 18;
  const terms = elastic ? {
    credit: { symbol: c?.symbol, min: ethers.formatUnits(p.minCreditAmount, cd), limit: ethers.formatUnits(p.availableCreditLimit, cd) },
    collateral: { symbol: k?.symbol, perCredit: ethers.formatUnits(10n ** BigInt(cd) * 10n ** 38n / p.creditPerCollateralUnit, kd) },
    aprPercent: String(Number(p.accruingInterestAPR) / 100),
  } : {
    credit: { symbol: c?.symbol, amount: ethers.formatUnits(p.creditAmount, cd) },
    collateral: { symbol: k?.symbol, amount: ethers.formatUnits(p.collateralAmount, kd) },
    fixedInterest: ethers.formatUnits(p.fixedInterestAmount, cd),
  };
  return {
    v: 1, type: "pwn.offer", chainId: 296, loanContract: D.simpleLoan, proposalContract,
    proposal: toJson(p), proposalHash, signature: lender.signingKey.sign(proposalHash).serialized,
    terms: { ...terms, durationSec: Number(p.durationOrDate), expiresAt: Number(p.expiration) },
    rationale,
    ...(inReplyTo ? { inReplyTo } : {}),
  };
}

// proposalsMade[proposalHash] on the proposal contract: the offer was recorded by a transaction from its proposer,
// so PWN will not look at a signature for it.
async function proposalsMadeOnChain(m, p, proposalHash) {
  try {
    return await proposalContractOf(m).proposalsMade(proposalHash);
  } catch {
    return false; // a proposal type without the accessor: fall back to requiring a signature
  }
}

// Returns null if the offer is usable, otherwise the reason it is not.
export async function verifyOffer(m) {
  try {
    if (m?.v !== 1 || m.type !== "pwn.offer" || m.chainId !== 296) return "unknown format";
    if (m.loanContract?.toLowerCase() !== D.simpleLoan.toLowerCase()
      || ![D.simpleProposal, D.elasticProposal].some(a => a.toLowerCase() === m.proposalContract?.toLowerCase())) return "unknown contracts";
    const p = m.proposal;
    if ((await proposalContractOf(m).getProposalHash(p)) !== m.proposalHash) return "hash mismatch";
    // PWN accepts a proposal made on-chain without any signature (PWNSimpleLoanProposal.sol:266-272), which is how an
    // ED25519 account lends. Only when it was not made on-chain does the ECDSA signature have to check out.
    if (!(await proposalsMadeOnChain(m, p, m.proposalHash))) {
      if (!m.signature || m.signature === "0x") return "unsigned and not made on-chain";
      if (ethers.recoverAddress(m.proposalHash, m.signature).toLowerCase() !== p.proposer.toLowerCase()) return "bad signature";
    }
    if (BigInt(p.expiration) <= BigInt((await provider.getBlock("latest")).timestamp)) return "expired";
    if (!(await revokedNonce.isNonceUsable(p.proposer, p.nonceSpace, p.nonce))) return "taken or revoked";
    // Simple: the fixed amount. Elastic: the smallest loan, and only if that much of the shared limit is left.
    let need = BigInt(isElastic(m) ? p.minCreditAmount : p.creditAmount);
    if (isElastic(m) && BigInt(p.availableCreditLimit) > 0n) {
      const left = BigInt(p.availableCreditLimit) - await utilizedCredit.utilizedCredit(p.proposer, p.utilizedCreditId);
      if (left < need) return "credit limit used up";
    }
    const credit = new ethers.Contract(p.creditAddress, ERC20, provider);
    // An HTS token's balanceOf REVERTS, rather than returning 0, for an account that has no token relation with it
    // (verified on testnet USDC: a random address reverts, a funded holder answers). Treat that as "lacks credit":
    // it is the truthful answer, and the unhandled revert used to surface as "invalid: execution reverted" for every
    // offer whose proposer had never associated the token.
    const readOrZero = async (call) => { try { return await call(); } catch { return 0n; } };
    if ((await readOrZero(() => credit.balanceOf(p.proposer))) < need) return "lender lacks credit";
    if ((await readOrZero(() => credit.allowance(p.proposer, D.simpleLoan))) < need) return "lender allowance too low";
    return null;
  } catch (e) { return "invalid: " + (e.shortMessage ?? e.message); }
}

// Borrower accepts a verified offer. Elastic offers need `creditAmount` (whole credit tokens). Returns the new loanId.
export async function acceptOffer(borrower, m, creditAmount) {
  const p = m.proposal, pc = proposalContractOf(m);
  let collateralAmount = p.collateralAmount, proposalData;
  if (isElastic(m)) {
    if (!creditAmount) throw new Error("elastic offer: say how much to borrow");
    const amount = ethers.parseUnits(String(creditAmount), tokenByAddress(p.creditAddress)?.decimals ?? 18);
    collateralAmount = await pc.getCollateralAmount(amount, p.creditPerCollateralUnit);
    proposalData = await pc.encodeProposalData(p, { creditAmount: amount });
  } else proposalData = await pc.encodeProposalData(p);
  const collateral = new ethers.Contract(p.collateralAddress, ERC20, borrower);
  await send("borrower approve collateral", collateral.approve(D.simpleLoan, collateralAmount, GAS));
  const r = await send("borrower createLOAN", loan.connect(borrower).createLOAN(
    { proposalContract: m.proposalContract, proposalData, proposalInclusionProof: [], signature: m.signature },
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
  let expiresAt, collateral, collateralAmount;
  try {
    if (r?.v !== 1 || r.type !== "pwn.request" || r.chainId !== 296) return "unknown format";
    if (ethers.verifyMessage(requestPayload(r), r.signature).toLowerCase() !== r.borrower.toLowerCase()) return "bad signature";
    expiresAt = BigInt(r.expiresAt);
    collateral = tokenByAddress(r.want.collateral.address);
    if (!collateral || !tokenByAddress(r.want.credit.address)) return "unknown token";
    collateralAmount = ethers.parseUnits(r.want.collateral.amount, collateral.decimals);
  } catch (e) { return "invalid: " + (e.shortMessage ?? e.message); }

  // An unavailable RPC must leave the request eligible for the next poll.
  if (expiresAt <= BigInt((await provider.getBlock("latest")).timestamp)) return "expired";
  if ((await collateral.contract.balanceOf(r.borrower)) < collateralAmount) return "borrower lacks collateral";
  return null;
}
