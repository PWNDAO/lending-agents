#!/usr/bin/env node
// PWN lender agent. Watches pwn.request messages on HCS, prices WHBAR, replies with signed Simple offers.
// DRY-RUN BY DEFAULT. --execute is required for approvals, offer publication and loan claims.
// Wallet: AUTO_LENDER_ACCOUNT_ID + AUTO_LENDER_PRIVATE_KEY, a dedicated account. Not the main lender wallet: its
// elastic offers on the topic draw on the same USDC allowance for the loan contract, so this runtime only ever raises
// the allowance it needs and refuses to run on that wallet.
// Inference: AGENT_LLM_X402_URL (the x402 gateway's /v1/chat/completions) is paid in USDC from the same account, also
// in dry-run, and each payment is a "lender.cost.inference" ledger entry. AGENT_LLM_URL + AGENT_LLM_KEY is the plain
// OpenAI-compatible alternative. Without either, the policy defaults decide.
import { ethers } from "ethers";
import http from "http";
import { D, GAS, buildOffer, tokens, loan, provider, send, signOfferMessage, verifyRequest, wallets } from "./lib/pwn.mjs";
import { clientFor, publish, readTopic } from "./lib/hcs.mjs";
import { evaluateRequest, parseModelDecision, policyFromEnv, priceCollateralUsd } from "./lib/agent-policy.mjs";
import { appendJsonl, eip191Payload, loadCheckpoint, saveCheckpoint } from "./lib/agent-store.mjs";
import { payingFetch, settlementOf } from "./lib/x402-client.mjs";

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
const me = wallets.autoLender;
const x402Url = process.env.AGENT_LLM_X402_URL;
const x402Fetch = x402Url && me ? payingFetch(process.env.AUTO_LENDER_ACCOUNT_ID, process.env.AUTO_LENDER_PRIVATE_KEY) : null;
const hashscan = (hash) => "https://hashscan.io/testnet/transaction/" + hash;
const usdc = (units) => ethers.formatUnits(units, tokens[policy.creditSymbol].decimals) + " " + policy.creditSymbol;

async function decideWithModel(state, request, price, baseline, requestSeq) {
  const url = x402Fetch ? x402Url : process.env.AGENT_LLM_URL;
  if (!url) return null;
  const call = x402Fetch ?? fetch;
  const response = await call(url, {
    method: "POST", signal: AbortSignal.timeout(30000), // an x402 call adds a payment round trip (~4 s)
    headers: { "content-type": "application/json", ...(!x402Fetch && { authorization: "Bearer " + (process.env.AGENT_LLM_KEY ?? "") }) },
    body: JSON.stringify({
      // The gateway picks its default model when none is set; a plain endpoint needs one.
      ...(process.env.AGENT_LLM_MODEL || !x402Fetch ? { model: process.env.AGENT_LLM_MODEL ?? "gpt-4o-mini" } : {}),
      temperature: 0.2,
      max_tokens: 800, // reasoning models think inside this budget; with x402 it also bounds the price
      reasoning: { effort: "low", exclude: true },
      messages: [
        { role: "system", content: "You are a conservative lender. Choose APR between " + policy.minAprPercent + " and " + policy.maxAprPercent + ", and maxLtvPercent between 1 and " + policy.maxLtvPercent + ". Reply only with JSON {\"aprPercent\":number,\"maxLtvPercent\":number,\"rationale\":\"string\"}." },
        { role: "user", content: JSON.stringify({ request, price, baseline }) },
      ],
    }),
  });
  if (!response.ok) throw new Error("LLM HTTP " + response.status);
  const body = await response.json();
  const paid = x402Fetch && settlementOf(response);
  if (paid?.success) await recordLedger(state, "lender.cost.inference", { requestSeq, model: body.model,
    payTo: new URL(url).host, payment: paid.transaction, llmCostUsd: body.usage?.cost ?? null });
  return parseModelDecision(body.choices?.[0]?.message?.content);
}

async function signLedgerEntry(entry) {
  const signer = me ?? wallets.lender; // dry-run without a dedicated wallet signs the local ledger with the main lender key
  return { ...entry, signer: signer.address, signature: await signer.signMessage(eip191Payload(entry)) };
}

async function recordLedger(state, type, event) {
  const entry = await signLedgerEntry({ v: 1, type, at: new Date().toISOString(), event });
  appendJsonl(ledgerFile, entry);
  if (ledgerTopic && execute) {
    const client = clientFor("AUTO_LENDER");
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
    await recordLedger(state, "lender.loan.created", { loanId: record.loanId, requestSeq: record.requestSeq, borrower: record.borrower,
      principal: usdc(record.principal), expectedCashflow: record.expectedCashflow, dueAt: new Date(record.dueAt * 1000).toISOString(),
      createdTx: record.createdTx });
  }
}

// Our Simple offers charge fixed interest only, so a repaid loan returns exactly principal + interest.
const repaidEntry = (rec, extra = {}) => ({ loanId: rec.loanId, requestSeq: rec.requestSeq, borrower: rec.borrower, status: "repaid",
  principal: usdc(rec.principal), realizedCashflow: rec.expectedCashflow, interestEarned: rec.interest ?? null, ...extra });

async function trackLoans(state) {
  for (const [loanId, rec] of Object.entries(state.loans)) {
    if (rec.loanId === undefined || rec.finalized) continue;
    const info = await loan.getLOAN(loanId);
    if (info.status === 0n) { // repaid, and the repayment already went to us (v1.3 claims it on repay when it can)
      await recordLedger(state, "lender.loan.repaid", repaidEntry(rec));
      rec.finalized = true;
    } else if (info.status === 3n && info.loanOwner === me.address) { // repaid, waiting in the vault for our claim
      const claim = loan.connect(me).claimLOAN;
      await claim.staticCall(loanId, GAS);
      const tx = await send("claim repaid loan", claim(loanId, GAS));
      rec.claimTx = hashscan(tx.hash);
      rec.finalized = true;
      await recordLedger(state, "lender.loan.repaid", repaidEntry(rec, { claimTx: rec.claimTx }));
    } else if (info.status === 4n && info.loanOwner === me.address) {
      const claim = loan.connect(me).claimLOAN;
      await claim.staticCall(loanId, GAS);
      const tx = await send("claim expired loan", claim(loanId, GAS));
      rec.claimTx = hashscan(tx.hash);
      rec.realizedCashflow = ethers.formatUnits(info.collateral.amount, tokens[policy.collateralSymbol].decimals) + " " + policy.collateralSymbol;
      rec.finalized = true;
      await recordLedger(state, "lender.loan.defaulted", { ...rec, status: "defaulted", priceUsdAtDecision: rec.valuation?.priceUsd ?? null });
    }
  }
}

async function processRequest(state, message, getPrice) {
  const request = message.body;
  if (request.want?.credit?.address?.toLowerCase?.() !== tokens[policy.creditSymbol].address.toLowerCase() ||
      request.want?.collateral?.address?.toLowerCase?.() !== tokens[policy.collateralSymbol].address.toLowerCase()) return { skip: "unsupported token pair" };
  const invalid = await verifyRequest(request);
  if (invalid) return { skip: invalid };
  const price = await getPrice();
  const baseline = evaluateRequest(request, policy, { priceUsd: price.priceUsd });
  if (!baseline.ok) return { skip: baseline.reason };
  let model = null;
  try { model = await decideWithModel(state, request, price, baseline, message.seq); }
  catch (error) { console.log("    LLM failed (" + error.message + "); using policy defaults"); }
  const priced = evaluateRequest(request, policy, {
    priceUsd: price.priceUsd,
    aprPercent: model?.aprPercent ?? policy.defaultAprPercent,
    maxLtvPercent: model?.maxLtvPercent ?? policy.maxLtvPercent,
  });
  if (!priced.ok) return { skip: priced.reason };
  priced.rationale = model?.rationale ?? "WHBAR valued at $" + price.priceUsd + " (" + price.source + "); " + priced.aprPercent + "% APR within policy limits.";
  if (!execute) return { priced };
  const proposal = await buildOffer(me, { ...priced, credit: policy.creditSymbol, collateral: policy.collateralSymbol,
    validSec: policy.offerValidSec, acceptor: request.borrower });
  const offer = await signOfferMessage(me, proposal, priced.rationale, message.seq);
  const credit = tokens[policy.creditSymbol].contract.connect(me);
  const reserved = Object.values(state.loans).reduce((sum, rec) => sum + BigInt(rec.loanId === undefined ? rec.principal ?? 0 : 0), 0n);
  const needed = reserved + proposal.creditAmount;
  if (await credit.balanceOf(me.address) < needed) return { skip: "lender balance too low for " + usdc(needed) + " in open offers" };
  const nextBlock = await provider.getBlockNumber();
  state.loans["pending:" + offer.proposalHash] = {
    offer, valuation: { priceUsd: price.priceUsd, source: price.source, ltvPercent: priced.ltvPercent }, nextBlock, expiresAt: proposal.expiration, principal: String(proposal.creditAmount),
    proposalHash: offer.proposalHash, requestSeq: message.seq, borrower: request.borrower, interest: usdc(proposal.fixedInterestAmount),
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
  // Only ever raise the allowance: lowering it could cut off an offer that is still open.
  if (await credit.allowance(me.address, D.simpleLoan) < needed)
    await send("approve credit", credit.approve(D.simpleLoan, needed, GAS));
  const client = clientFor("AUTO_LENDER");
  try { record.offerSeq = await publish(client, offersTopic, offer); }
  finally { client.close(); }
  delete record.offer;
  saveCheckpoint(checkpointFile, state);
}

async function tick(state) {
  if (execute) {
    await findCreatedLoans(state);
    await trackLoans(state);
    saveCheckpoint(checkpointFile, state);
  }
  const messages = await readTopic(offersTopic);
  if (execute) {
    const pending = Object.values(state.loans).filter(rec => rec.loanId === undefined);
    const needed = pending.reduce((total, rec) => total + BigInt(rec.principal ?? 0), 0n);
    const credit = tokens.USDC.contract.connect(me);
    for (const rec of pending) {
      if (!rec.offer) continue;
      const seen = messages.find(m => m.body?.signature === rec.offer.signature && m.body?.proposalHash === rec.proposalHash);
      if (seen) {
        rec.offerSeq = seen.seq;
        delete rec.offer;
      } else await publishPending(state, rec, credit, needed);
    }
  }
  let offers = 0;
  let price;
  const getPrice = () => price ??= priceCollateralUsd({ collateralSymbol: policy.collateralSymbol });
  for (const message of messages) {
    if (state.repliedRequests.has(message.seq) || message.body?.type !== "pwn.request") continue;
    const result = await processRequest(state, message, getPrice);
    state.repliedRequests.add(message.seq);
    if (result.skip) console.log("  #" + message.seq + ": skip — " + result.skip);
    else {
      offers++;
      console.log("  #" + message.seq + ": " + (execute ? "replied" : "would reply") + " — " + result.priced.creditAmount + " " + policy.creditSymbol + " against " + result.priced.collateralAmount + " WHBAR, +" + result.priced.fixedInterest + " interest");
    }
    if (offers >= policy.maxOffersPerTick) break;
  }
  if (execute) saveCheckpoint(checkpointFile, state);
}

const state = loadCheckpoint(checkpointFile);
console.log("lender agent " + (execute ? "EXECUTE" : "DRY-RUN") + "; offers topic " + offersTopic + (ledgerTopic ? ", ledger " + ledgerTopic : "")
  + (me ? ", wallet " + process.env.AUTO_LENDER_ACCOUNT_ID + " " + me.address : "") + "; inference " + (x402Fetch ? "x402 " + x402Url : process.env.AGENT_LLM_URL ?? "off"));
if (x402Url && !x402Fetch) console.log("  AGENT_LLM_X402_URL is set but AUTO_LENDER_ACCOUNT_ID/AUTO_LENDER_PRIVATE_KEY are not; inference is off");
if (execute && !(me && process.env.AUTO_LENDER_ACCOUNT_ID)) throw new Error("--execute requires AUTO_LENDER_ACCOUNT_ID and AUTO_LENDER_PRIVATE_KEY (a dedicated wallet)");
const shared = [wallets.lender?.address, wallets.deployer?.address, wallets.borrower?.address];
if (execute && shared.some(a => a?.toLowerCase() === me.address.toLowerCase()))
  throw new Error("AUTO_LENDER wallet " + me.address + " also signs other offers or roles; use a dedicated wallet so allowances don't collide");
if (execute && [offersTopic, D.lenderAgent.inboundTopic, D.lenderAgent.outboundTopic, D.lenderAgent.profileTopic].includes(ledgerTopic))
  throw new Error("use a dedicated audit ledger topic");
if (execute && !ledgerTopic) throw new Error("--execute requires AGENT_LEDGER_TOPIC for the signed audit ledger");
// Loop status for the /agent page: AGENT_STATUS_PORT serves GET /status (read-only, no secrets). On Railway the
// gateway reaches it over the private network.
const loop = { startedAt: new Date().toISOString(), mode: execute ? "execute" : "dry-run", pollSec: policy.pollSec,
  wallet: { account: process.env.AUTO_LENDER_ACCOUNT_ID ?? null, evm: me?.address ?? null }, ledgerTopic: ledgerTopic ?? null,
  inference: x402Fetch ? "x402" : process.env.AGENT_LLM_URL ? "direct" : "off", ticks: 0, failures: 0,
  lastTickAt: null, lastTickOk: null, lastError: null, lastErrorAt: null,
  policy: { minCredit: policy.minCredit, maxCredit: policy.maxCredit, minAprPercent: policy.minAprPercent, maxAprPercent: policy.maxAprPercent,
    defaultAprPercent: policy.defaultAprPercent, maxLtvPercent: policy.maxLtvPercent, minDurationSec: policy.minDurationSec, maxDurationSec: policy.maxDurationSec } };
if (process.env.AGENT_STATUS_PORT) {
  http.createServer((req, res) => {
    const loans = Object.values(state.loans);
    const body = req.url === "/status" ? { ...loop, now: new Date().toISOString(), repliedRequests: state.repliedRequests.size,
      openOffers: loans.filter(r => r.loanId === undefined).length, activeLoans: loans.filter(r => r.loanId !== undefined && !r.finalized).length } : { error: "GET /status" };
    res.writeHead(req.url === "/status" ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(body));
  }).listen(Number(process.env.AGENT_STATUS_PORT), "::");
}

// One failed tick (RPC hiccup, mirror node, a single bad request) must not stop the agent: log it and try again.
while (true) {
  loop.ticks++;
  try { await tick(state); loop.lastTickOk = true; }
  catch (error) {
    const message = error.shortMessage ?? error.message;
    console.error(new Date().toISOString() + " tick failed: " + message);
    Object.assign(loop, { failures: loop.failures + 1, lastTickOk: false, lastError: message, lastErrorAt: new Date().toISOString() });
    if (once) process.exitCode = 1;
  }
  loop.lastTickAt = new Date().toISOString();
  if (once) break;
  await new Promise(resolve => setTimeout(resolve, policy.pollSec * 1000));
}
