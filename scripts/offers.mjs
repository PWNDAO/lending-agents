// Loan offers and requests over HCS (format: docs/offer-format.md). Amounts are whole units of tUSD (credit) / tCOL (collateral).
//   node offers.mjs create-topic                                   # once; prints the topic id for deployments/hedera-testnet.json
//   node offers.mjs request [credit] [collateral] [maxInterest] [durationSec] [note...]
//                                                                  # borrower: publish what it wants
//   node offers.mjs reply <requestSeq> [interest] [rationale...]   # lender: answer a request with an offer for that borrower
//   node offers.mjs post [credit] [collateral] [interest] [durationSec] [rationale...]
//                                                                  # lender: open offer for anyone
//   node offers.mjs list                                           # read + verify every request and offer
//   node offers.mjs take <offerSeq>                                # borrower: accept an offer
import { D, wallets, buildOffer, signOfferMessage, verifyOffer, acceptOffer, signRequestMessage, verifyRequest, send, GAS } from "./lib/pwn.mjs";
import { clientFor, createTopic, publish, readTopic } from "./lib/hcs.mjs";
import { ethers } from "ethers";

const [cmd, ...args] = process.argv.slice(2);
const topic = D.offersTopic;
const needTopic = () => { if (!topic) throw new Error("no offersTopic in deployments/hedera-testnet.json; run create-topic"); };
const short = (a) => a.slice(0, 6) + "…" + a.slice(-4);

// Lender: approve the credit (the borrower can't), sign, publish. Returns the sequence number.
async function publishOffer(terms, rationale, inReplyTo) {
  const lender = wallets.lender;
  const p = await buildOffer(lender, { credit: "tUSD", collateral: "tCOL", ...terms });
  const m = await signOfferMessage(lender, p, rationale, inReplyTo);
  const credit = new ethers.Contract(p.creditAddress, ["function approve(address,uint256) returns (bool)"], lender);
  await send("lender approve credit", credit.approve(D.simpleLoan, p.creditAmount, GAS));
  const c = clientFor("LENDER_AGENT");
  const seq = await publish(c, topic, m);
  c.close();
  console.log(`  posted offer #${seq}${inReplyTo ? ` (reply to #${inReplyTo})` : ""}: ${m.terms.credit.amount} tUSD for ${m.terms.collateral.amount} tCOL, +${m.terms.fixedInterest}, ${terms.durationSec}s`);
  return seq;
}

if (cmd === "create-topic") {
  const c = clientFor("DEPLOYER");
  console.log(await createTopic(c, "PWN v1.3 loan offers (lending-agents, offer format v1)"));
  c.close();
} else if (cmd === "request") {
  needTopic();
  const [creditAmount = "100", collateralAmount = "1000", maxInterest = "6", durationSec = "600", ...note] = args;
  const r = await signRequestMessage(wallets.borrower, { credit: "tUSD", creditAmount, collateral: "tCOL", collateralAmount, maxInterest, durationSec, note: note.join(" ") });
  const c = clientFor("BORROWER_AGENT");
  const seq = await publish(c, topic, r);
  c.close();
  console.log(`  posted request #${seq}: wants ${creditAmount} tUSD for ${collateralAmount} tCOL, max +${maxInterest}, ${durationSec}s`);
} else if (cmd === "reply") {
  needTopic();
  const [seqArg, interest, ...why] = args;
  const msg = (await readTopic(topic)).find(m => m.seq === Number(seqArg));
  if (msg?.body?.type !== "pwn.request") throw new Error("no request with that sequence number");
  const bad = await verifyRequest(msg.body);
  if (bad) throw new Error("request not usable: " + bad);
  const w = msg.body.want;
  await publishOffer({
    creditAmount: w.credit.amount, collateralAmount: w.collateral.amount, fixedInterest: interest ?? w.maxInterest,
    durationSec: w.durationSec, acceptor: msg.body.borrower,
  }, why.join(" ") || "Answering request.", msg.seq);
} else if (cmd === "post") {
  needTopic();
  const [creditAmount = "100", collateralAmount = "1000", fixedInterest = "5", durationSec = "600", ...why] = args;
  await publishOffer({ creditAmount, collateralAmount, fixedInterest, durationSec: Number(durationSec) }, why.join(" ") || "Manual test offer.");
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
      console.log(`  #${seq} OFFER   ${bad ? "--" : "ok"} ${payer}  ${t ? `${t.credit.amount} ${t.credit.symbol} / ${t.collateral.amount} ${t.collateral.symbol} +${t.fixedInterest} ${t.durationSec}s` : ""}${to}${re}  ${bad ?? ""}`);
      if (!bad && body.rationale) console.log(`       "${body.rationale}"`);
    }
  }
} else if (cmd === "take") {
  needTopic();
  const msg = (await readTopic(topic)).find(m => m.seq === Number(args[0]));
  if (msg?.body?.type !== "pwn.offer") throw new Error("no offer with that sequence number");
  const bad = await verifyOffer(msg.body);
  if (bad) throw new Error("offer not usable: " + bad);
  console.log(`  loanId = ${await acceptOffer(wallets.borrower, msg.body)}`);
} else console.log("usage: create-topic | request … | reply <seq> … | post … | list | take <seq>");
