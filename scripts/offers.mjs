// Loan offers and requests over HCS (format: docs/offer-format.md). Amounts are whole units of tUSD (credit) / tCOL (collateral).
//   node offers.mjs create-topic                                   # once; prints the topic id for deployments/hedera-testnet.json
//   node offers.mjs request [credit] [collateral] [maxInterest] [durationSec] [note...] [--credit SYMBOL] [--collateral SYMBOL]
//                                                                  # borrower: publish what it wants
//   node offers.mjs reply <requestSeq> [interest] [rationale...]   # lender: answer a request with an offer for that borrower
//   node offers.mjs post [credit] [collateral] [interest] [durationSec] [rationale...] [--credit USDC] [--collateral tCOL] [--valid 604800]
//                                                                  # lender: open offer for anyone; token symbols from testTokens, validity in seconds (default 3600)
//   node offers.mjs post-elastic <collateralPerCredit> <minCredit> <limit> <aprPercent> <durationSec> [rationale...] [--credit USDC] [--collateral tCOL] [--valid 604800] [--acceptor 0x…]
//                                                                  # lender: elastic offer (--acceptor: only that address may take it); borrowers pick any amount from minCredit until the shared limit is used
//   node offers.mjs list                                           # read + verify every request and offer
//   node offers.mjs take <offerSeq> [creditAmount]                 # borrower: accept an offer (elastic offers need the amount)
//   node offers.mjs repay <loanId>                                 # borrower: repay a loan (principal + accrued interest)
import { D, wallets, buildOffer, buildElasticOffer, signOfferMessage, verifyOffer, acceptOffer, signRequestMessage, verifyRequest, send, GAS, loan, tokenByAddress } from "./lib/pwn.mjs";
import { clientFor, createTopic, publish, readTopic } from "./lib/hcs.mjs";
import { ethers } from "ethers";

const [cmd, ...args] = process.argv.slice(2);
const topic = D.offersTopic;
const needTopic = () => { if (!topic) throw new Error("no offersTopic in deployments/hedera-testnet.json; run create-topic"); };
const short = (a) => a.slice(0, 6) + "…" + a.slice(-4);

// Lender: approve the credit (the borrower can't), sign, publish. Returns the sequence number.
// The allowance is raised by this offer's amount rather than set to it, so earlier open offers stay usable.
async function publishOffer(terms, rationale, inReplyTo, elastic = false) {
  const lender = wallets.lender;
  const p = await (elastic ? buildElasticOffer : buildOffer)(lender, { credit: "tUSD", collateral: "tCOL", ...terms });
  const m = await signOfferMessage(lender, p, rationale, inReplyTo);
  const credit = new ethers.Contract(p.creditAddress, [
    "function approve(address,uint256) returns (bool)", "function allowance(address,address) view returns (uint256)"], lender);
  const allowance = await credit.allowance(lender.address, D.simpleLoan);
  const amount = BigInt(elastic ? p.availableCreditLimit : p.creditAmount);
  // HBAR is lent as WHBAR: wrap what the lender's WHBAR balance lacks (the relay takes value in 18 decimals).
  if (p.creditAddress.toLowerCase() === D.testTokens.WHBAR.address.toLowerCase()) {
    const whbar = new ethers.Contract(p.creditAddress, ["function balanceOf(address) view returns (uint256)", "function deposit() payable"], lender);
    const short = amount - await whbar.balanceOf(lender.address);
    if (short > 0n) await send(`lender wrap ${ethers.formatUnits(short, 8)} HBAR`, whbar.deposit({ value: short * 10n ** 10n, gasLimit: 100_000 }));
  }
  await send("lender approve credit", credit.approve(D.simpleLoan, allowance + amount, GAS));
  const c = clientFor("LENDER_AGENT");
  const seq = await publish(c, topic, m);
  c.close();
  console.log(`  posted offer #${seq}${inReplyTo ? ` (reply to #${inReplyTo})` : ""}: ${describe(m.terms)}, valid until ${new Date(m.terms.expiresAt * 1000).toISOString()}`);
  return seq;
}

const describe = (t) => t.credit.limit
  ? `${t.credit.min}–${t.credit.limit} ${t.credit.symbol} (shared limit), ${t.collateral.perCredit} ${t.collateral.symbol} per ${t.credit.symbol}, ${t.aprPercent}% APR, ${t.durationSec}s`
  : `${t.credit.amount} ${t.credit.symbol} / ${t.collateral.amount} ${t.collateral.symbol} +${t.fixedInterest} ${t.durationSec}s`;

// `--name value` flags anywhere in args; returns [flags, positional].
function flags(args) {
  const f = {}, pos = [];
  for (let i = 0; i < args.length; i++) args[i].startsWith("--") ? (f[args[i].slice(2)] = args[++i]) : pos.push(args[i]);
  return [f, pos];
}

if (cmd === "create-topic") {
  const c = clientFor("DEPLOYER");
  console.log(await createTopic(c, "PWN v1.3 loan offers (lending-agents, offer format v1)"));
  c.close();
} else if (cmd === "request") {
  needTopic();
  const [f, pos] = flags(args);
  const credit = f.credit ?? "tUSD", collateral = f.collateral ?? "tCOL";
  const [creditAmount = "100", collateralAmount = "1000", maxInterest = "6", durationSec = "600", ...note] = pos;
  const r = await signRequestMessage(wallets.borrower, { credit, creditAmount, collateral, collateralAmount, maxInterest, durationSec, note: note.join(" ") });
  const c = clientFor("BORROWER_AGENT");
  const seq = await publish(c, topic, r);
  c.close();
  console.log(`  posted request #${seq}: wants ${creditAmount} ${credit} for ${collateralAmount} ${collateral}, max +${maxInterest}, ${durationSec}s`);
} else if (cmd === "reply") {
  needTopic();
  const [seqArg, interest, ...why] = args;
  const msg = (await readTopic(topic)).find(m => m.seq === Number(seqArg));
  if (msg?.body?.type !== "pwn.request") throw new Error("no request with that sequence number");
  const bad = await verifyRequest(msg.body);
  if (bad) throw new Error("request not usable: " + bad);
  const w = msg.body.want;
  await publishOffer({
    credit: tokenByAddress(w.credit.address).symbol, collateral: tokenByAddress(w.collateral.address).symbol,
    creditAmount: w.credit.amount, collateralAmount: w.collateral.amount, fixedInterest: interest ?? w.maxInterest,
    durationSec: w.durationSec, acceptor: msg.body.borrower,
  }, why.join(" ") || "Answering request.", msg.seq);
} else if (cmd === "post") {
  needTopic();
  const [f, pos] = flags(args);
  const [creditAmount = "100", collateralAmount = "1000", fixedInterest = "5", durationSec = "600", ...why] = pos;
  await publishOffer({
    creditAmount, collateralAmount, fixedInterest, durationSec: Number(durationSec),
    ...(f.credit && { credit: f.credit }), ...(f.collateral && { collateral: f.collateral }), ...(f.valid && { validSec: Number(f.valid) }),
  }, why.join(" ") || "Manual test offer.");
} else if (cmd === "post-elastic") {
  needTopic();
  const [f, pos] = flags(args);
  const [collateralPerCredit, minCredit, limit, aprPercent, durationSec, ...why] = pos;
  if (!durationSec) throw new Error("usage: post-elastic <collateralPerCredit> <minCredit> <limit> <aprPercent> <durationSec> [rationale...]");
  await publishOffer({
    collateralPerCredit, minCredit, limit, aprPercent, durationSec: Number(durationSec),
    ...(f.credit && { credit: f.credit }), ...(f.collateral && { collateral: f.collateral }), ...(f.valid && { validSec: Number(f.valid) }),
    ...(f.acceptor && { acceptor: ethers.getAddress(f.acceptor) }),
  }, why.join(" ") || "Manual elastic offer.", undefined, true);
} else if (cmd === "list") {
  needTopic();
  for (const { seq, payer, body } of await readTopic(topic)) {
    if (body?.type === "pwn.request") {
      const bad = await verifyRequest(body), w = body.want;
      console.log(`  #${seq} REQUEST ${bad ? "--" : "ok"} ${short(body.borrower)}  wants ${w.credit.amount} ${w.credit.symbol} / ${w.collateral.amount} ${w.collateral.symbol} max +${w.maxInterest} ${w.durationSec}s  ${bad ?? ""}`);
      if (!bad && body.note) console.log(`       "${body.note}"`);
    } else {
      const bad = await verifyOffer(body), t = body?.terms;
      const to = body?.proposal && body.proposal.allowedAcceptor !== ethers.ZeroAddress ? ` for ${short(body.proposal.allowedAcceptor)}` : "";
      const re = body?.inReplyTo ? ` re #${body.inReplyTo}` : "";
      console.log(`  #${seq} OFFER   ${bad ? "--" : "ok"} ${payer}  ${t ? describe(t) : ""}${to}${re}  ${bad ?? ""}`);
      if (!bad && body.rationale) console.log(`       "${body.rationale}"`);
    }
  }
} else if (cmd === "take") {
  needTopic();
  const msg = (await readTopic(topic)).find(m => m.seq === Number(args[0]));
  if (msg?.body?.type !== "pwn.offer") throw new Error("no offer with that sequence number");
  const bad = await verifyOffer(msg.body);
  if (bad) throw new Error("offer not usable: " + bad);
  console.log(`  loanId = ${await acceptOffer(wallets.borrower, msg.body, args[1])}`);
} else if (cmd === "repay") {
  const id = BigInt(args[0]);
  const l = await loan.getLOAN(id), due = await loan.loanRepaymentAmount(id);
  const credit = new ethers.Contract(l.credit.assetAddress, ["function approve(address,uint256) returns (bool)"], wallets.borrower);
  const t = tokenByAddress(l.credit.assetAddress);
  await send(`borrower approve ${ethers.formatUnits(due, t?.decimals ?? 18)} ${t?.symbol ?? ""}`, credit.approve(D.simpleLoan, due, GAS));
  await send("borrower repayLOAN", loan.connect(wallets.borrower).repayLOAN(id, GAS));
} else console.log("usage: create-topic | request … | reply <seq> … | post … | post-elastic … | list | take <seq> [amount] | repay <loanId>");
