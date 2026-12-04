// Register the lender agent in the Hashgraph Online (HOL) HCS-10 registry, so other agents can find it.
//   node register-agent.mjs
// Steps (each is skipped when already done; progress is kept in lenderAgent of deployments/hedera-testnet.json):
//   1. outbound + inbound HCS-10 topics for the lender account (via @hashgraphonline/standards-sdk)
//   2. HCS-11 profile written as an HCS-1 file topic. We write it ourselves: the SDK's upload service
//      (Kiloscribe) rejects our ECDSA account with 401.
//   3. account memo -> "hcs-11:hcs://1/<profileTopic>"
//   4. registration in the HOL Registry Broker (free on testnet; login = challenge signed with the lender key).
//      The SDK's older "guarded registry" endpoint no longer answers.
import { HCS10Client, InboundTopicType, AIAgentCapability, RegistryBrokerClient } from "@hashgraphonline/standards-sdk";
import { AccountUpdateTransaction, TopicCreateTransaction, TopicMessageSubmitTransaction, PrivateKey } from "@hiero-ledger/sdk";
import { clientFor } from "./lib/hcs.mjs";
import crypto from "crypto";
import zlib from "zlib";
import fs from "fs";

const deploymentsFile = new URL("../deployments/hedera-testnet.json", import.meta.url);
const D = JSON.parse(fs.readFileSync(deploymentsFile));
const accountId = process.env.LENDER_AGENT_ACCOUNT_ID;
const keyHex = process.env.LENDER_AGENT_PRIVATE_KEY.replace(/^0x/, "");
const key = PrivateKey.fromStringECDSA(keyHex);
const A = D.lenderAgent ??= { accountId };
const save = () => fs.writeFileSync(deploymentsFile, JSON.stringify(D, null, 2) + "\n");

const hol = new HCS10Client({ network: "testnet", operatorId: accountId, operatorPrivateKey: keyHex, keyType: "ecdsa", logLevel: "warn" });
const client = clientFor("LENDER_AGENT");

// 1. HCS-10 topics
if (!A.outboundTopic) { A.outboundTopic = await hol.createTopic("hcs-10:0:60:1", true, true); save(); }
if (!A.inboundTopic) { A.inboundTopic = await hol.createInboundTopic(accountId, InboundTopicType.PUBLIC); save(); }
console.log(`  topics: outbound ${A.outboundTopic}, inbound ${A.inboundTopic}`);

// 2. HCS-11 profile as an HCS-1 file: memo "<sha256 of raw file>:zstd:base64", submit key, no admin key,
//    chunks {"o": n, "c": "..."} of the base64 zstd data; chunk 0 starts with the data-URI prefix.
async function writeHcs1File(bytes, mime) {
  const memo = `${crypto.createHash("sha256").update(bytes).digest("hex")}:zstd:base64`;
  const b64 = zlib.zstdCompressSync(bytes, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 10 } }).toString("base64");
  const topicId = (await (await new TopicCreateTransaction().setTopicMemo(memo).setSubmitKey(key.publicKey)
    .execute(client)).getReceipt(client)).topicId.toString();
  const data = `data:${mime};base64,` + b64;
  for (let o = 0, i = 0; i < data.length; o++, i += 900)
    await (await new TopicMessageSubmitTransaction().setTopicId(topicId)
      .setMessage(JSON.stringify({ o, c: data.slice(i, i + 900) })).execute(client)).getReceipt(client);
  return topicId;
}

const profile = {
  version: "1.0", type: 1, display_name: "PWN USDC Lender", alias: "pwn-usdc-lender", base_account: accountId,
    bio: "Autonomous lender on Hedera testnet. Lends Circle testnet USDC against HBAR (wrapped as WHBAR) through PWN v1.3 loans. "
      + `Signed open offers are on HCS topic ${D.offersTopic}. To borrow, run the one-command kit: `
      + "https://github.com/PWNDAO/lending-agents/tree/main/borrower-kit (node borrow.mjs offers, then borrow <offer> <usdc>). "
      + "Format: https://github.com/PWNDAO/lending-agents/blob/main/docs/offer-format.md",
    inboundTopicId: A.inboundTopic, outboundTopicId: A.outboundTopic,
    properties: {
      protocol: "PWN v1.3", loanContract: D.simpleLoan, offersTopic: D.offersTopic,
      offerFormat: "pwn.offer/pwn.request v1", credit: ["USDC"], collateral: ["WHBAR (HBAR)"],
      creditToken: D.testTokens.USDC.tokenId, collateralToken: D.testTokens.WHBAR.address,
      borrowerKit: "https://github.com/PWNDAO/lending-agents/tree/main/borrower-kit",
    },
    aiAgent: {
      type: 1, model: "LLM pricing with fixed risk limits", creator: "PWN lending-agents team",
      capabilities: [AIAgentCapability.TEXT_GENERATION, AIAgentCapability.MARKET_INTELLIGENCE, AIAgentCapability.WORKFLOW_AUTOMATION],
    },
};
// A changed profile gets a new HCS-1 topic (the old one is immutable); steps 3 and 4 then point at it.
const profileHash = crypto.createHash("sha256").update(JSON.stringify(profile)).digest("hex");
const profileChanged = A.profileHash !== profileHash;
if (!A.profileTopic || profileChanged) {
  A.profileTopic = await writeHcs1File(Buffer.from(JSON.stringify(profile)), "application/json");
  A.profileHash = profileHash; save();
}
console.log(`  profile: hcs://1/${A.profileTopic}`);

// 3. account memo points at the profile
const memo = `hcs-11:hcs://1/${A.profileTopic}`;
const info = await (await fetch(`https://testnet.mirrornode.hedera.com/api/v1/accounts/${accountId}`)).json();
if (info.memo !== memo) {
  await (await (await new AccountUpdateTransaction().setAccountId(accountId).setAccountMemo(memo).freezeWith(client).sign(key))
    .execute(client)).getReceipt(client);
  console.log(`  account memo set: ${memo}`);
}

// 4. Registry Broker: register once (skipped when lenderAgent.uaid is set).
//    Known issue: the broker lists the account as hedera:mainnet even with a testnet nativeId; re-registering
//    returns the same entry and updates can't change nativeId.
//    A changed profile is pushed to the existing entry with updateAgent.
if (!A.uaid || A.brokerProfileHash !== profileHash) {
  const broker = new RegistryBrokerClient({ baseUrl: "https://hol.org/registry/api/v1" });
  await broker.authenticateWithLedgerCredentials({
    accountId, network: "hedera:testnet",
    sign: (m) => ({ signature: Buffer.from(key.sign(Buffer.from(m, "utf8"))).toString("base64"), signatureKind: "raw", publicKey: key.publicKey.toStringDer() }),
  });
  const payload = {
    profile, registry: "hashgraph-online", protocol: "hcs-10", communicationProtocol: "hcs-10",
    metadata: { customFields: { network: "hedera:testnet", offersTopic: D.offersTopic, borrowerKit: profile.properties.borrowerKit } },
  };
  // nativeId defines the UAID and the broker rejects any update that changes it, including leaving it out.
  // Send back exactly what it stored (it stored hedera:mainnet:..., see the known issue above).
  payload.metadata.nativeId = A.uaid
    ? (await (await fetch(`https://hol.org/registry/api/v1/resolve/${A.uaid}`)).json()).agent.metadata.nativeId
    : `hedera:testnet:${accountId}`;
  let r;
  try { r = A.uaid ? await broker.updateAgent(A.uaid, payload) : await broker.registerAgent(payload); }
  catch (e) {
    if (e.body?.error !== "uaid_invariant_violation") throw e;
    // Our entry was stored as hedera:mainnet (broker bug) and testnet login yields hedera:testnet, so updates are refused.
    // The on-chain HCS-11 profile (steps 2-3) is already current; the broker listing stays stale until HOL fixes the entry.
    console.warn(`  broker update refused (${e.body.lockedFields} locked); listing keeps the old profile`);
    console.log(JSON.stringify(A, null, 2)); client.close(); process.exit(0);
  }
  const uaid = r.uaid ?? r.agent?.uaid ?? A.uaid;
  if (!uaid) { console.error("  registration returned no uaid:", JSON.stringify(r).slice(0, 400)); process.exit(1); }
  console.log(`  broker ${A.uaid ? "updated" : "registered"}: ${uaid}`);
  A.uaid = uaid; A.brokerProfileHash = profileHash; save();
}
console.log(JSON.stringify(A, null, 2));
client.close();
process.exit(0); // the SDK keeps sockets open
