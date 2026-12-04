// Read the lender agent's audit ledger from HCS and check every entry's EIP-191 signature. Read-only, no keys.
//   node agent-ledger.mjs                          # all entries
//   node agent-ledger.mjs --wait lender.loan.created [--timeout 300]   # block until such an entry appears
//   node agent-ledger.mjs --json
// Topic: AGENT_LEDGER_TOPIC, else deployments/hedera-testnet.json autoLender.ledgerTopic. An entry is valid when the
// signature over {v,type,at,event} recovers to its `signer` and that signer is the agent's address in deployments.
import { ethers } from "ethers";
import fs from "fs";
import { readTopic } from "./lib/hcs.mjs";

const D = JSON.parse(fs.readFileSync(new URL("../deployments/hedera-testnet.json", import.meta.url)));
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const topic = process.env.AGENT_LEDGER_TOPIC ?? D.autoLender?.ledgerTopic;
const agent = D.autoLender?.evmAddress?.toLowerCase();
if (!topic) { console.error("no ledger topic: set AGENT_LEDGER_TOPIC or autoLender.ledgerTopic in deployments"); process.exit(1); }

async function entries() {
  return (await readTopic(topic)).map(({ seq, ts, body }) => {
    let valid = false;
    try {
      const { v, type, at, event, signer, signature } = body;
      valid = ethers.verifyMessage(JSON.stringify({ v, type, at, event }), signature).toLowerCase() === signer?.toLowerCase()
        && (!agent || signer.toLowerCase() === agent);
    } catch {}
    return { seq, consensusAt: ts, valid, type: body?.type, at: body?.at, event: body?.event };
  });
}

const wait = opt("--wait");
const deadline = Date.now() + Number(opt("--timeout") ?? 300) * 1000;
let list = await entries();
while (wait && !list.some(e => e.type === wait && e.valid)) {
  if (Date.now() > deadline) { console.error(`no valid ${wait} entry within the timeout`); process.exit(1); }
  await new Promise(r => setTimeout(r, 5000));
  list = await entries();
}

if (args.includes("--json")) console.log(JSON.stringify(list, null, 2));
else {
  console.log(`ledger ${topic} (https://hashscan.io/testnet/topic/${topic}), agent ${D.autoLender?.accountId} ${agent}`);
  for (const e of list) console.log(`#${e.seq} ${e.at} ${e.valid ? "signed ok" : "BAD SIGNATURE"} ${e.type} ${JSON.stringify(e.event).slice(0, 220)}`);
  const bad = list.filter(e => !e.valid).length;
  console.log(`${list.length} entries, ${bad ? bad + " with a bad signature" : "all signed by the agent"}`);
}
