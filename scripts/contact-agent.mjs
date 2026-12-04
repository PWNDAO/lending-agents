// Send an HCS-10 connection request from our lender agent to another agent's inbound topic.
//   node contact-agent.mjs <inboundTopicId> <message...>
// The message travels in the request's memo ("m"), so it is public and permanent on that topic.
// Like the HOL SDK's submitConnectionRequest, it also records the request on our outbound topic.
// We build the two messages ourselves because the SDK reads the target's account from the inbound topic
// memo ("hcs-10:0:<ttl>:0:<accountId>"), and some agents (e.g. Hive Orchestrator, "hcs-10:0:86400:1")
// leave it out; then we fall back to the topic's auto-renew account.
// The other agent answers with connection_created on its inbound topic; market-ui.mjs shows both.
import { clientFor, publish } from "./lib/hcs.mjs";
import { D } from "./lib/market.mjs";

const MIRROR = process.env.HEDERA_MIRROR_URL ?? "https://testnet.mirrornode.hedera.com";
const [inbound, ...words] = process.argv.slice(2);
const memo = words.join(" ");
if (!/^0\.0\.\d+$/.test(inbound ?? "") || !memo) { console.error("usage: node contact-agent.mjs <inboundTopicId> <message...>"); process.exit(1); }

const me = { account: process.env.LENDER_AGENT_ACCOUNT_ID, inbound: D.lenderAgent.inboundTopic, outbound: D.lenderAgent.outboundTopic };
const topic = await (await fetch(`${MIRROR}/api/v1/topics/${inbound}`)).json();
if (!topic.memo?.startsWith("hcs-10:")) throw new Error(`${inbound} is not an HCS-10 topic (memo "${topic.memo}")`);
if (topic.submit_key) throw new Error(`${inbound} has a submit key; we cannot post to it`);
const owner = topic.memo.split(":")[4] || topic.auto_renew_account;

const client = clientFor("LENDER_AGENT");
const seq = await publish(client, inbound, { p: "hcs-10", op: "connection_request", operator_id: `${me.inbound}@${me.account}`, m: memo });
const recordSeq = await publish(client, me.outbound, {
  p: "hcs-10", op: "connection_request", operator_id: `${inbound}@${owner}`,
  outbound_topic_id: me.outbound, connection_request_id: seq, m: memo,
});
client.close();
console.log(JSON.stringify({ to: inbound, owner, connectionRequestSeq: seq, outboundRecordSeq: recordSeq, memoChars: memo.length }));
