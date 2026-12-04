#!/usr/bin/env node
// PWN lender agent. Watches pwn.request messages on HCS, prices WHBAR, replies with signed Simple offers.
// DRY-RUN BY DEFAULT. --execute is required for approvals, offer publication and loan claims.
import { ethers } from "ethers";
import { D, GAS, buildOffer, tokens, loan, provider, send, signOfferMessage, verifyRequest, wallets } from "./lib/pwn.mjs";
import { clientFor, publish, readTopic } from "./lib/hcs.mjs";
import { evaluateRequest, parseModelDecision, policyFromEnv, priceCollateralUsd } from "./lib/agent-policy.mjs";
import { appendJsonl, eip191Payload, loadCheckpoint, saveCheckpoint } from "./lib/agent-store.mjs";

const args = new Set(process.argv.slice(2));
for (const arg of args) if (!["--once", "--execute"].includes(arg)) {
  console.error("usage: node lender-agent.mjs [--once] [--execute]");
  process.exit(2);
}
const once = args.has("--once");
const execute = args.has("--execute");

const policy = policyFromEnv();
const offersTopic = D.offersTopic;
const ledgerTopic = process.env.AGENT_LEDGER_TOPIC;
const checkpointFile = process.env.AGENT_CHECKPOINT_FILE ?? ".cache/lender-agent-state.json";
const ledgerFile = process.env.AGENT_LEDGER_FILE ?? ".cache/lender-agent-ledger.jsonl";

async function decideWithModel(request, price, baseline) {
  const url = process.env.AGENT_LLM_URL;
  if (!url) return null;
  const response = await fetch(url, {
    method: "POST", signal: AbortSignal.timeout(15000),
    headers: { "content-type": "application/json", authorization: "Bearer " + (process.env.AGENT_LLM_KEY ?? "") },
    body: JSON.stringify({
      model: process.env.AGENT_LLM_MODEL ?? "gpt-4o-mini",
      temperature: 0.2,
      messages: [
        { role: "system", content: "You are a conservative lender. Choose APR between " + policy.minAprPercent + " and " + policy.maxAprPercent + ", and maxLtvPercent between 1 and " + policy.maxLtvPercent + ". Reply only with JSON {\"aprPercent\":number,\"maxLtvPercent\":number,\"rationale\":\"string\"}." },
        { role: "user", content: JSON.stringify({ request, price, baseline }) },
      ],
    }),
  });
  if (!response.ok) throw new Error("LLM HTTP " + response.status);
  const body = await response.json();
  return parseModelDecision(body.choices?.[0]?.message?.content);
}

async function signLedgerEntry(entry) {
  return { ...entry, signature: await wallets.lender.signMessage(eip191Payload(entry)) };
}

async function recordLedger(state, type, event) {
  const entry = await signLedgerEntry({ v: 1, type, at: new Date().toISOString(), event });
  appendJsonl(ledgerFile, entry);
  if (ledgerTopic && execute) {
    const client = clientFor("LENDER_AGENT");
    try { state.lastLedgerSeq = await publish(client, ledgerTopic, entry); }
    finally { client.close(); }
  }
  return entry;
}

async function findCreatedLoans(state) {
  const latest = await provider.getBlock("latest");
  for (const [key, record] of Object.entries(state.loans)) {
    if (!key.startsWith("pending:")) continue;
    const filter = loan.filters.LOANCreated(null, record.proposalHash, D.simpleProposal);
    let event;
    for (let from = record.nextBlock ?? 0; from <= latest.number; from += 1000) {
      const end = Math.min(from + 999, latest.number);
      [event] = await loan.queryFilter(filter, from, end);
      if (event) break;
      record.nextBlock = end + 1;
    }
    if (!event) {
      if (record.expiresAt <= latest.timestamp) delete state.loans[key];
      continue;
    }
    const block = await event.getBlock();
    delete record.offer;
    record.loanId = String(event.args.loanId);
    record.createdBlock = event.blockNumber;
    record.createdTx = "https://hashscan.io/testnet/transaction/" + event.transactionHash;
    record.borrower = event.args.terms.borrower;
    record.dueAt = block.timestamp + Number(event.args.terms.duration);
    state.loans[record.loanId] = record;
    delete state.loans[key];
  }
}

async function trackLoans(state, price) {
  for (const [loanId, rec] of Object.entries(state.loans)) {
    if (rec.loanId === undefined || rec.finalized) continue;
    const info = await loan.getLOAN(loanId);
    if (info.status === 0n) {
      await recordLedger(state, "lender.loan.closed", rec);
      rec.finalized = true;
    } else if (info.status === 4n && info.loanOwner === wallets.lender.address) {
      const claim = loan.connect(wallets.lender).claimLOAN;
      await claim.staticCall(loanId, GAS);
      const tx = await send("claim expired loan", claim(loanId, GAS));
      rec.claimTx = "https://hashscan.io/testnet/transaction/" + tx.hash;
      rec.realizedCashflow = ethers.formatUnits(info.collateral.amount, tokens[policy.collateralSymbol].decimals) + " " + policy.collateralSymbol;
      rec.finalized = true;
      await recordLedger(state, "lender.loan.defaulted", { ...rec, status: "defaulted", priceUsdAtDecision: price.priceUsd });
    }
  }
}

async function processRequest(state, message, price) {
  const request = message.body;
  if (request.want?.credit?.address?.toLowerCase?.() !== tokens[policy.creditSymbol].address.toLowerCase() ||
      request.want?.collateral?.address?.toLowerCase?.() !== tokens[policy.collateralSymbol].address.toLowerCase()) return { skip: "unsupported token pair" };
  const invalid = await verifyRequest(request);
  if (invalid) return { skip: invalid };
  const baseline = evaluateRequest(request, policy, { priceUsd: price.priceUsd });
  if (!baseline.ok) return { skip: baseline.reason };
  let model = null;
  try { model = await decideWithModel(request, price, baseline); }
  catch (error) { console.log("    LLM failed (" + error.message + "); using policy defaults"); }
  const priced = evaluateRequest(request, policy, {
    priceUsd: price.priceUsd,
    aprPercent: model?.aprPercent ?? policy.defaultAprPercent,
    maxLtvPercent: model?.maxLtvPercent ?? policy.maxLtvPercent,
  });
  if (!priced.ok) return { skip: priced.reason };
  priced.rationale = model?.rationale ?? "WHBAR valued at $" + price.priceUsd + " (" + price.source + "); " + priced.aprPercent + "% APR within policy limits.";
  if (!execute) return { priced };
  const proposal = await buildOffer(wallets.lender, { ...priced, credit: policy.creditSymbol, collateral: policy.collateralSymbol,
    validSec: policy.offerValidSec, acceptor: request.borrower });
  const offer = await signOfferMessage(wallets.lender, proposal, priced.rationale, message.seq);
  const credit = tokens[policy.creditSymbol].contract.connect(wallets.lender);
  const reserved = Object.values(state.loans).reduce((sum, rec) => sum + BigInt(rec.loanId === undefined ? rec.principal ?? 0 : 0), 0n);
  const needed = reserved + proposal.creditAmount;
  if (await credit.balanceOf(wallets.lender.address) < needed) throw new Error("lender balance too low");
  const nextBlock = await provider.getBlockNumber();
  state.loans["pending:" + offer.proposalHash] = {
    offer, valuation: { priceUsd: price.priceUsd, source: price.source, ltvPercent: priced.ltvPercent }, nextBlock, expiresAt: proposal.expiration, principal: String(proposal.creditAmount),
    proposalHash: offer.proposalHash, requestSeq: message.seq, borrower: request.borrower,
    expectedCashflow: ethers.formatUnits(proposal.creditAmount + proposal.fixedInterestAmount, tokens[policy.creditSymbol].decimals) + " " + policy.creditSymbol,
  };
  state.repliedRequests.add(message.seq);
  saveCheckpoint(checkpointFile, state);
  await publishPending(state, state.loans["pending:" + offer.proposalHash], credit, needed);
  return { offer, priced };
}

async function publishPending(state, record, credit, needed) {
  const { offer } = record;
  await recordLedger(state, "lender.decision", { requestSeq: record.requestSeq, borrower: record.borrower,
    valuation: record.valuation, proposalHash: offer.proposalHash, rationale: offer.rationale, expectedCashflow: record.expectedCashflow });
  if (await credit.allowance(wallets.lender.address, D.simpleLoan) !== needed)
    await send("approve credit", credit.approve(D.simpleLoan, needed, GAS));
  const client = clientFor("LENDER_AGENT");
  try { record.offerSeq = await publish(client, offersTopic, offer); }
  finally { client.close(); }
  delete record.offer;
  saveCheckpoint(checkpointFile, state);
}

async function tick(state) {
  if (execute) await findCreatedLoans(state);
  const price = await priceCollateralUsd({ collateralSymbol: policy.collateralSymbol });
  console.log("WHBAR price: $" + price.priceUsd + " (" + price.source + ")");
  const messages = await readTopic(offersTopic);
  if (execute) {
    const pending = Object.values(state.loans).filter(rec => rec.loanId === undefined);
    const needed = pending.reduce((total, rec) => total + BigInt(rec.principal ?? 0), 0n);
    const credit = tokens.USDC.contract.connect(wallets.lender);
    for (const rec of pending) {
      if (!rec.offer) continue;
      const seen = messages.find(m => m.body?.signature === rec.offer.signature && m.body?.proposalHash === rec.proposalHash);
      if (seen) {
        rec.offerSeq = seen.seq;
        delete rec.offer;
      } else await publishPending(state, rec, credit, needed);
    }
    if (Object.keys(state.loans).length || state.repliedRequests.size) {
      const current = await credit.allowance(wallets.lender.address, D.simpleLoan);
      if (current > needed) await send("reduce credit allowance", credit.approve(D.simpleLoan, needed, GAS));
    }
  }
  let offers = 0;
  for (const message of messages) {
    if (state.repliedRequests.has(message.seq) || message.body?.type !== "pwn.request") continue;
    const result = await processRequest(state, message, price);
    state.repliedRequests.add(message.seq);
    if (result.skip) console.log("  #" + message.seq + ": skip — " + result.skip);
    else {
      offers++;
      console.log("  #" + message.seq + ": " + (execute ? "replied" : "would reply") + " — " + result.priced.creditAmount + " " + policy.creditSymbol + " against " + result.priced.collateralAmount + " WHBAR, +" + result.priced.fixedInterest + " interest");
    }
    if (offers >= policy.maxOffersPerTick) break;
  }
  if (execute) {
    await trackLoans(state, price);
    saveCheckpoint(checkpointFile, state);
  }
}

const state = loadCheckpoint(checkpointFile);
console.log("lender agent " + (execute ? "EXECUTE" : "DRY-RUN") + "; offers topic " + offersTopic + (ledgerTopic ? ", ledger " + ledgerTopic : ""));
if (execute && [offersTopic, D.lenderAgent.inboundTopic, D.lenderAgent.outboundTopic, D.lenderAgent.profileTopic].includes(ledgerTopic))
  throw new Error("use a dedicated audit ledger topic");
if (execute && !ledgerTopic) throw new Error("--execute requires AGENT_LEDGER_TOPIC for the signed audit ledger");
try {
  while (true) {
    await tick(state);
    if (once) break;
    await new Promise(resolve => setTimeout(resolve, policy.pollSec * 1000));
  }
} catch (error) {
  console.error("lender agent failed:", error.message);
  process.exitCode = 1;
}
