// Create the matchmaker's activity topic: an HCS topic only the matchmaker can post to, where its loop logs every
// decision (requests accepted, answers, invoices, payments, outreach planned, sent, accepted or unanswered).
// The gateway page /matchmaker/activity reads it back from the mirror node.
//   node matchmaker-activity-topic.mjs                          # Hedera testnet
//   HEDERA_NETWORK=mainnet node matchmaker-activity-topic.mjs   # Hedera mainnet (one topic creation, about $0.01)
// Writes activityTopic into matchmakerAgent of deployments/hedera-<network>.json; does nothing if it is already set.
import { TopicCreateTransaction } from "@hiero-ledger/sdk";
import { clientFor, NETWORK } from "./lib/hcs.mjs";
import fs from "fs";

const ROLE = NETWORK === "mainnet" ? "MATCHMAKER_MAINNET" : "MATCHMAKER";
const file = new URL(`../deployments/hedera-${NETWORK}.json`, import.meta.url);
const D = JSON.parse(fs.readFileSync(file));
if (!D.matchmakerAgent) throw new Error("run register-matchmaker.mjs first");
if (D.matchmakerAgent.activityTopic) { console.log(`activity topic already set: ${D.matchmakerAgent.activityTopic}`); process.exit(0); }

const client = clientFor(ROLE);
const receipt = await (await new TopicCreateTransaction()
  .setTopicMemo("PWN Matchmaker activity log (JSON, pwn.matchmaker.activity v1)")
  .setSubmitKey(client.operatorPublicKey)
  .execute(client)).getReceipt(client);
client.close();
D.matchmakerAgent.activityTopic = receipt.topicId.toString();
fs.writeFileSync(file, JSON.stringify(D, null, 2) + "\n");
console.log(`activity topic ${D.matchmakerAgent.activityTopic} on ${NETWORK}`);
process.exit(0);
