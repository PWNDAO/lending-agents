// Hedera Consensus Service (HCS) helpers: create a topic, publish JSON, read it back from the mirror node.
import { Client, PrivateKey, AccountId, TopicCreateTransaction, TopicMessageSubmitTransaction } from "@hiero-ledger/sdk";
import dotenv from "dotenv";
dotenv.config({ path: new URL("../../.env", import.meta.url) });

// HEDERA_NETWORK picks the network for everything here: "testnet" (default) or "mainnet".
export const NETWORK = process.env.HEDERA_NETWORK === "mainnet" ? "mainnet" : "testnet";
export const MIRROR = process.env.HEDERA_MIRROR_URL ?? `https://${NETWORK}.mirrornode.hedera.com`;

// role: "DEPLOYER" | "LENDER_AGENT" | "BORROWER_AGENT" (the .env prefix of the paying account)
export function clientFor(role) {
  const id = AccountId.fromString(process.env[`${role}_ACCOUNT_ID`]);
  return Client.forName(NETWORK).setOperator(id, PrivateKey.fromStringECDSA(process.env[`${role}_PRIVATE_KEY`]));
}

// Open topic: no admin key (immutable) and no submit key (anyone can post).
export async function createTopic(client, memo) {
  const r = await (await new TopicCreateTransaction().setTopicMemo(memo).execute(client)).getReceipt(client);
  return r.topicId.toString();
}

// The SDK splits messages over 1024 bytes into chunks.
export async function publish(client, topicId, obj) {
  const r = await (await new TopicMessageSubmitTransaction().setTopicId(topicId).setMessage(JSON.stringify(obj))
    .execute(client)).getReceipt(client);
  return Number(r.topicSequenceNumber);
}

// All messages, chunks joined, JSON parsed (null when unparsable). Each: { seq, ts, payer, body }.
export async function readTopic(topicId) {
  const raw = [];
  for (let url = `${MIRROR}/api/v1/topics/${topicId}/messages?order=asc&limit=100`; url;) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`mirror node ${res.status}`);
    const j = await res.json();
    raw.push(...j.messages);
    url = j.links?.next ? MIRROR + j.links.next : null;
  }
  const groups = new Map();
  for (const m of raw) {
    const ci = m.chunk_info;
    const key = ci ? `${ci.initial_transaction_id.account_id}@${ci.initial_transaction_id.transaction_valid_start}` : m.sequence_number;
    if (!groups.has(key)) groups.set(key, { total: ci?.total ?? 1, parts: [] });
    groups.get(key).parts.push(m);
  }
  const out = [];
  for (const { total, parts } of groups.values()) {
    if (parts.length < total) continue; // still arriving
    parts.sort((a, b) => (a.chunk_info?.number ?? 1) - (b.chunk_info?.number ?? 1));
    const text = Buffer.concat(parts.map(p => Buffer.from(p.message, "base64"))).toString("utf8");
    let body = null; try { body = JSON.parse(text); } catch {}
    // Identify a message by its first chunk: that is the sequence number the submitter's receipt returns.
    out.push({ seq: parts[0].sequence_number, ts: parts[parts.length - 1].consensus_timestamp, payer: parts[0].payer_account_id, body });
  }
  return out.sort((a, b) => a.seq - b.seq);
}
