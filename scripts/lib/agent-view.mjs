// Data for the public /agent page: everything comes from public sources (mirror node, HCS topics) except the loop
// status, which the agent serves itself. Signatures are checked here; the page links every item to HashScan.
import { ethers } from "ethers";
import fs from "fs";
import { readTopic } from "./hcs.mjs";

const D = JSON.parse(fs.readFileSync(new URL("../../deployments/hedera-testnet.json", import.meta.url)));
const MIRROR = process.env.HEDERA_MIRROR_URL ?? "https://testnet.mirrornode.hedera.com";
const USDC = D.testTokens.USDC.tokenId ?? "0.0.429274";
const get = async (path) => {
  const r = await fetch(MIRROR + path, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`mirror ${r.status} ${path}`);
  return r.json();
};

function checkEntry(body, agent) {
  try {
    const { v, type, at, event, signer, signature } = body;
    const recovered = ethers.verifyMessage(JSON.stringify({ v, type, at, event }), signature);
    return recovered.toLowerCase() === signer?.toLowerCase() && signer.toLowerCase() === agent;
  } catch { return false; }
}

// Account transactions, labelled by what they mean for the agent.
function describeTx(t, agentId, gatewayPayTo) {
  const usdc = (t.token_transfers ?? []).filter(x => x.token_id === USDC);
  const mine = usdc.find(x => x.account === agentId)?.amount ?? 0;
  const other = usdc.find(x => x.account !== agentId && Math.sign(x.amount) === -Math.sign(mine))?.account;
  let kind = t.name;
  if (t.name === "CONSENSUSSUBMITMESSAGE") kind = "ledger or offer message";
  else if (t.name === "ETHEREUMTRANSACTION") kind = "contract call (approve / claim)";
  else if (mine < 0 && other === gatewayPayTo) kind = "paid for inference (x402)";
  else if (mine > 0 && other === D.simpleLoanContractId) kind = "loan repayment received";
  else if (mine < 0 && other) kind = "USDC lent or sent";
  else if (mine > 0) kind = "USDC received";
  else if (mine < 0) kind = "USDC sent";
  const hbarFee = -((t.transfers ?? []).find(x => x.account === agentId)?.amount ?? 0);
  return { at: new Date(Number(t.consensus_timestamp) * 1000).toISOString(), kind, result: t.result, usdc: mine / 1e6,
    counterparty: other ?? null, hbarFee: t.payer_account_id === agentId || t.transaction_id?.startsWith(agentId + "-") ? hbarFee / 1e8 : 0,
    link: `https://hashscan.io/testnet/transaction/${t.consensus_timestamp}` };
}

let cache = null;
export async function agentView({ gatewayStats, gatewayPayTo, statusUrl }) {
  if (cache && Date.now() - cache.at < 15_000) return { ...cache.data, gateway: gatewayStats() };
  const A = D.autoLender;
  if (!A) throw new Error("no autoLender in deployments");
  const agent = A.evmAddress.toLowerCase();

  const [ledgerRaw, offersRaw, account, tokens, txs, status] = await Promise.all([
    readTopic(A.ledgerTopic),
    readTopic(D.offersTopic),
    get(`/api/v1/accounts/${A.accountId}`),
    get(`/api/v1/accounts/${A.accountId}/tokens?token.id=${USDC}`),
    get(`/api/v1/transactions?account.id=${A.accountId}&limit=100&order=desc`),
    statusUrl ? fetch(statusUrl, { signal: AbortSignal.timeout(4000) }).then(r => r.json()).catch(e => ({ unreachable: e.message })) : null,
  ]);

  const ledger = ledgerRaw.map(m => ({ seq: m.seq, consensusAt: m.ts, valid: checkEntry(m.body, agent), type: m.body?.type, at: m.body?.at, event: m.body?.event }))
    .reverse();
  // Requests the agent answered, its offers, and requests it has not answered (yet or ever).
  const offers = offersRaw.filter(m => m.body?.type === "pwn.offer" && m.body.proposal?.proposer?.toLowerCase() === agent);
  const answered = new Set(offers.map(o => o.body.inReplyTo));
  const requests = offersRaw.filter(m => m.body?.type === "pwn.request").map(m => ({
    seq: m.seq, at: new Date(Number(m.ts) * 1000).toISOString(), borrower: m.body.borrower, want: m.body.want, note: m.body.note,
    answeredBy: offers.find(o => o.body.inReplyTo === m.seq)?.seq ?? null,
  })).reverse();
  const offerList = offers.map(o => ({ seq: o.seq, inReplyTo: o.body.inReplyTo ?? null, at: new Date(Number(o.ts) * 1000).toISOString(),
    terms: o.body.terms, rationale: o.body.rationale, expiresAt: new Date(o.body.terms?.expiresAt * 1000).toISOString() })).reverse();

  const transactions = (txs.transactions ?? []).map(t => describeTx(t, A.accountId, gatewayPayTo));
  const count = (type) => ledger.filter(e => e.valid && e.type === type).length;
  const sum = (type, field) => ledger.filter(e => e.valid && e.type === type).reduce((s, e) => s + (parseFloat(e.event?.[field]) || 0), 0);
  const summary = {
    decisions: count("lender.decision"), loansCreated: count("lender.loan.created"), loansRepaid: count("lender.loan.repaid"),
    loansDefaulted: count("lender.loan.defaulted"), inferenceCalls: count("lender.cost.inference"),
    interestEarnedUsdc: +sum("lender.loan.repaid", "interestEarned").toFixed(6),
    inferencePaidUsdc: +transactions.filter(t => t.kind === "paid for inference (x402)").reduce((s, t) => s - t.usdc, 0).toFixed(6),
    hbarFeesRecent: +transactions.reduce((s, t) => s + t.hbarFee, 0).toFixed(4),
    requestsSeen: requests.length, requestsAnswered: requests.filter(r => r.answeredBy).length,
    badSignatures: ledger.filter(e => !e.valid).length,
  };

  const data = {
    generatedAt: new Date().toISOString(),
    agent: { accountId: A.accountId, evmAddress: A.evmAddress, ledgerTopic: A.ledgerTopic, offersTopic: D.offersTopic, loanContract: D.simpleLoan,
      hbar: account.balance?.balance / 1e8, usdc: (tokens.tokens?.[0]?.balance ?? 0) / 1e6,
      links: { account: `https://hashscan.io/testnet/account/${A.accountId}`, ledger: `https://hashscan.io/testnet/topic/${A.ledgerTopic}`,
        offers: `https://hashscan.io/testnet/topic/${D.offersTopic}`, repo: "https://github.com/PWNDAO/lending-agents/blob/main/scripts/lender-agent.mjs" } },
    status, summary, ledger, requests, offers: offerList, transactions,
  };
  cache = { at: Date.now(), data };
  return { ...data, gateway: gatewayStats() };
}
