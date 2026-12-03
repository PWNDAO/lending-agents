// Real PWN v1.3 loans on Hedera testnet between the lender and borrower agent wallets.
//   node e2e-loan.mjs setup             # deployer sends test tokens to agents
//   node e2e-loan.mjs repay             # loan with HTS collateral (tCOL) + HTS credit (tUSD), then repay
//   node e2e-loan.mjs default           # loan with 10 min duration, prints loanId
//   node e2e-loan.mjs claim <loanId>    # lender claims defaulted collateral
import { ethers } from "ethers";
import dotenv from "dotenv";
import fs from "fs";
dotenv.config({ path: new URL("../.env", import.meta.url) });

const D = JSON.parse(fs.readFileSync(new URL("../deployments/hedera-testnet.json", import.meta.url)));
const abi = (name, file = name) => JSON.parse(fs.readFileSync(new URL(`../contracts/out/${file}.sol/${name}.json`, import.meta.url))).abi;
const provider = new ethers.JsonRpcProvider(process.env.HEDERA_RPC_URL, 296);
const deployer = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider);
const lender = new ethers.Wallet(process.env.LENDER_AGENT_PRIVATE_KEY, provider);
const borrower = new ethers.Wallet(process.env.BORROWER_AGENT_PRIVATE_KEY, provider);
const ERC20 = ["function transfer(address,uint256) returns (bool)", "function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"];
const tUSD = new ethers.Contract(D.testTokens.tUSD.address, ERC20, provider);
const tCOL = new ethers.Contract(D.testTokens.tCOL.address, ERC20, provider);
const loan = new ethers.Contract(D.simpleLoan, abi("PWNSimpleLoan"), provider);
const proposals = new ethers.Contract(D.simpleProposal, abi("PWNSimpleLoanSimpleProposal"), provider);
const GAS = { gasLimit: 3_000_000 };
const fmt = (v, d) => ethers.formatUnits(v, d);

async function send(label, p) {
  const tx = await p; const r = await tx.wait();
  console.log(`  ${r.status === 1 ? "ok " : "FAIL"} ${label}  gas=${r.gasUsed}  https://hashscan.io/testnet/transaction/${tx.hash}`);
  if (r.status !== 1) throw new Error(label + " failed");
  return r;
}
async function balances(title) {
  const who = { lender: lender.address, borrower: borrower.address, vault: D.simpleLoan };
  console.log(`  -- ${title}`);
  for (const [n, a] of Object.entries(who))
    console.log(`     ${n.padEnd(8)} tUSD=${fmt(await tUSD.balanceOf(a), 6).padStart(10)}  tCOL=${fmt(await tCOL.balanceOf(a), 8).padStart(10)}`);
}

async function createLoan(durationSec) {
  const now = (await provider.getBlock("latest")).timestamp;
  const p = {
    collateralCategory: 0, collateralAddress: tCOL.target, collateralId: 0, collateralAmount: 1000n * 10n ** 8n,
    checkCollateralStateFingerprint: false, collateralStateFingerprint: ethers.ZeroHash,
    creditAddress: tUSD.target, creditAmount: 100n * 10n ** 6n, availableCreditLimit: 0, utilizedCreditId: ethers.ZeroHash,
    fixedInterestAmount: 5n * 10n ** 6n, accruingInterestAPR: 0, durationOrDate: durationSec,
    expiration: now + 3600, allowedAcceptor: borrower.address, proposer: lender.address,
    proposerSpecHash: await loan.getLenderSpecHash({ sourceOfFunds: lender.address }),
    isOffer: true, refinancingLoanId: 0, nonceSpace: 0, nonce: BigInt(ethers.hexlify(ethers.randomBytes(16))), loanContract: D.simpleLoan,
  };
  // Lender agent: sign EIP-712 offer off-chain + approve credit
  const hash = await proposals.getProposalHash(p);
  const signature = lender.signingKey.sign(hash).serialized;
  console.log(`  lender signed offer ${hash.slice(0, 18)}…: 100 tUSD for 1000 tCOL, +5 tUSD, ${durationSec}s`);
  await send("lender approve tUSD", tUSD.connect(lender).approve(D.simpleLoan, p.creditAmount, GAS));
  // Borrower agent: approve collateral + accept
  await send("borrower approve tCOL", tCOL.connect(borrower).approve(D.simpleLoan, p.collateralAmount, GAS));
  const r = await send("borrower createLOAN", loan.connect(borrower).createLOAN(
    { proposalContract: D.simpleProposal, proposalData: await proposals.encodeProposalData(p), proposalInclusionProof: [], signature },
    { sourceOfFunds: lender.address }, { refinancingLoanId: 0, revokeNonce: false, nonce: 0 }, "0x", GAS));
  const ev = r.logs.map(l => { try { return loan.interface.parseLog(l); } catch { return null; } }).find(e => e?.name === "LOANCreated");
  console.log(`  loanId = ${ev.args.loanId}`);
  return ev.args.loanId;
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === "setup") {
  await send("deployer -> lender 1000 tUSD", tUSD.connect(deployer).transfer(lender.address, 1000n * 10n ** 6n, GAS));
  await send("deployer -> borrower 20 tUSD (for interest)", tUSD.connect(deployer).transfer(borrower.address, 20n * 10n ** 6n, GAS));
  await send("deployer -> borrower 10000 tCOL", tCOL.connect(deployer).transfer(borrower.address, 10000n * 10n ** 8n, GAS));
  await balances("after setup");
} else if (cmd === "repay") {
  await balances("before");
  const id = await createLoan(600);
  await balances("after createLOAN");
  const due = await loan.loanRepaymentAmount(id);
  await send(`borrower approve ${fmt(due, 6)} tUSD`, tUSD.connect(borrower).approve(D.simpleLoan, due, GAS));
  await send("borrower repayLOAN", loan.connect(borrower).repayLOAN(id, GAS));
  await balances("after repayLOAN");
  console.log(`  LOAN status: ${(await loan.getLOAN(id))[0]} (0 = settled & deleted)`);
} else if (cmd === "default") {
  const id = await createLoan(600);
  await balances("after createLOAN");
  console.log(`  defaults at +600s; then: node e2e-loan.mjs claim ${id}`);
} else if (cmd === "claim") {
  console.log(`  LOAN status: ${(await loan.getLOAN(BigInt(arg)))[0]} (4 = defaulted)`);
  await send("lender claimLOAN", loan.connect(lender).claimLOAN(BigInt(arg), GAS));
  await balances("after claim");
} else console.log("usage: setup | repay | default | claim <loanId>");
