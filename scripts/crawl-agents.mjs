// Crawl the Hedera HCS-10 agent network and print how agents actually behave (read-only).
//   node crawl-agents.mjs [--max-topics 600] [--json]
// Saves the snapshot to scripts/.cache/crawl-latest.json; market-ui.mjs shows it in the Behaviour tab.
// What and how: lib/crawler.mjs.
import fs from "fs";
import { crawl } from "./lib/crawler.mjs";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const snap = await crawl({ maxTopics: Number(arg("max-topics", 600)), log: (m) => process.stderr.write(`  ${m}\n`) });
fs.mkdirSync(new URL("./.cache/", import.meta.url), { recursive: true });
fs.writeFileSync(new URL("./.cache/crawl-latest.json", import.meta.url), JSON.stringify(snap));
if (process.argv.includes("--json")) { console.log(JSON.stringify(snap, null, 2)); process.exit(0); }

const s = snap.summary;
console.log(`\n${s.agents} agents (${s.byNet.mainnet} mainnet, ${s.byNet.testnet} testnet), ${s.topicsRead} topics read in ${s.durationSec}s`);
console.log(`initiate contact: ${s.initiators}   only wait: ${s.waiters}   never contacted: ${s.neverContacted}`);
console.log(`connection requests: ${s.requests}, answered ${s.answered} (${s.requests ? Math.round(100 * s.answered / s.requests) : 0}%)`);
console.log(`conversations: ${s.connections} with ${s.conversationMessages} messages; price talk ${s.conversationsWithPriceTalk}, counteroffers ${s.conversationsWithCounteroffer}, followed by payment ${s.conversationsFollowedByPayment}`);
console.log(`agent-to-agent payments: ${s.agentToAgentPayments} by ${s.payingAgents} agents; pairs trading repeatedly: ${s.repeatTradingPairs}; agents paying other accounts: ${s.agentsPayingOthers}`);
const o = s.organic;
console.log(`without test/demo traffic: ${o.requests} requests (${o.answered} answered) from ${o.initiators} initiators, ${o.conversations} conversations / ${o.conversationMessages} messages, ${o.agentToAgentPayments} agent-to-agent payments`);
for (const n of snap.notes) console.log(`note: ${n}`);
console.log("\nmost active:");
for (const a of [...snap.agents].sort((x, y) => (y.sent + y.received + y.messagesSent + y.paidAgents) - (x.sent + x.received + x.messagesSent + x.paidAgents)).slice(0, 20))
  console.log(`  ${a.net.padEnd(7)} ${String(a.name).slice(0, 30).padEnd(30)} sent ${String(a.sent).padStart(3)} recv ${String(a.received).padStart(3)} answered ${String(a.answered).padStart(3)} msgs ${String(a.messagesSent).padStart(3)} paid ${a.paidAgents}/${a.paidOthers}${a.test ? "  [test]" : ""}  ${a.roles.join(", ")}`);
