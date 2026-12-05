// Register an account as an HCS-10 agent in the Hashgraph Online (HOL) registry, the same steps as
// register-agent.mjs (see there for why each is done this way). Each step is skipped when already done;
// progress is kept in `state`, which the caller persists with `save`.
//   1. outbound + inbound HCS-10 topics
//   2. HCS-11 profile written as an HCS-1 file topic (a changed profile gets a new topic)
//   3. account memo -> "hcs-11:hcs://1/<profileTopic>"
//   4. registration in the HOL Registry Broker (login = challenge signed with the account key)
import { HCS10Client, InboundTopicType, RegistryBrokerClient } from "@hashgraphonline/standards-sdk";
import { AccountUpdateTransaction, TopicCreateTransaction, TopicMessageSubmitTransaction, PrivateKey, Client, AccountId } from "@hiero-ledger/sdk";
import crypto from "crypto";
import zlib from "zlib";

const BROKER = "https://hol.org/registry/api/v1";

async function writeHcs1File(client, key, bytes, mime) {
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

// profileOf(state) builds the HCS-11 profile once the topics exist. customFields go to the broker listing.
// network: "testnet" (default) or "mainnet".
export async function registerHolAgent({ accountId, keyHex, state, save, profileOf, customFields = {}, network = "testnet", log = console.log }) {
  const MIRROR = `https://${network}.mirrornode.hedera.com/api/v1`;
  const key = PrivateKey.fromStringECDSA(keyHex);
  const client = Client.forName(network).setOperator(AccountId.fromString(accountId), key);
  const hol = new HCS10Client({ network, operatorId: accountId, operatorPrivateKey: keyHex, keyType: "ecdsa", logLevel: "warn" });
  try {
    if (!state.outboundTopic) { state.outboundTopic = await hol.createTopic("hcs-10:0:60:1", true, true); save(); }
    if (!state.inboundTopic) { state.inboundTopic = await hol.createInboundTopic(accountId, InboundTopicType.PUBLIC); save(); }
    log(`  topics: outbound ${state.outboundTopic}, inbound ${state.inboundTopic}`);

    const profile = profileOf(state);
    const profileHash = crypto.createHash("sha256").update(JSON.stringify(profile)).digest("hex");
    if (!state.profileTopic || state.profileHash !== profileHash) {
      state.profileTopic = await writeHcs1File(client, key, Buffer.from(JSON.stringify(profile)), "application/json");
      state.profileHash = profileHash; save();
    }
    log(`  profile: hcs://1/${state.profileTopic}`);

    const memo = `hcs-11:hcs://1/${state.profileTopic}`;
    const info = await (await fetch(`${MIRROR}/accounts/${accountId}`)).json();
    if (info.memo !== memo) {
      await (await (await new AccountUpdateTransaction().setAccountId(accountId).setAccountMemo(memo).freezeWith(client).sign(key))
        .execute(client)).getReceipt(client);
      log(`  account memo set: ${memo}`);
    }

    if (!state.uaid || state.brokerProfileHash !== profileHash) {
      const broker = new RegistryBrokerClient({ baseUrl: BROKER });
      await broker.authenticateWithLedgerCredentials({
        accountId, network: `hedera:${network}`,
        sign: (m) => ({ signature: Buffer.from(key.sign(Buffer.from(m, "utf8"))).toString("base64"), signatureKind: "raw", publicKey: key.publicKey.toStringDer() }),
      });
      const payload = {
        profile, registry: "hashgraph-online", protocol: "hcs-10", communicationProtocol: "hcs-10",
        metadata: { customFields: { network: `hedera:${network}`, ...customFields } },
      };
      // nativeId defines the UAID; an update must send back exactly what the broker stored.
      payload.metadata.nativeId = state.uaid
        ? (await (await fetch(`${BROKER}/resolve/${state.uaid}`)).json()).agent.metadata.nativeId
        : `hedera:${network}:${accountId}`;
      const r = state.uaid ? await broker.updateAgent(state.uaid, payload) : await broker.registerAgent(payload);
      const uaid = r.uaid ?? r.agent?.uaid ?? state.uaid;
      if (!uaid) throw new Error(`registration returned no uaid: ${JSON.stringify(r).slice(0, 400)}`);
      log(`  broker ${state.uaid ? "updated" : "registered"}: ${uaid}`);
      state.uaid = uaid; state.brokerProfileHash = profileHash; save();
    }
    return state;
  } finally { client.close(); }
}
