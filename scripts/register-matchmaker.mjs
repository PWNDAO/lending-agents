// Register the matchmaker agent on Hedera testnet in the HOL registry, so other agents (and our own map) can find it.
//   node register-matchmaker.mjs
// 1. creates its own ECDSA account (EVM Address from Public Key set at creation), funded with 20 HBAR from the
//    deployer, unless MATCHMAKER_ACCOUNT_ID is set; the key is written to .env first, so a failed run can resume
// 2. HCS-10 topics, HCS-11 profile, account memo and broker listing via lib/hol-agent.mjs
// Progress is kept in matchmakerAgent of deployments/hedera-testnet.json. Re-run after changing the profile.
//
// The inbound topic is public. Replies are not automated yet: connection requests wait until the agent loop exists.
import { AccountCreateTransaction, PrivateKey, Hbar } from "@hiero-ledger/sdk";
import { AIAgentCapability } from "@hashgraphonline/standards-sdk";
import { clientFor } from "./lib/hcs.mjs";
import { registerHolAgent } from "./lib/hol-agent.mjs";
import fs from "fs";

const envFile = new URL("../.env", import.meta.url);
const deploymentsFile = new URL("../deployments/hedera-testnet.json", import.meta.url);
const D = JSON.parse(fs.readFileSync(deploymentsFile));
const save = () => fs.writeFileSync(deploymentsFile, JSON.stringify(D, null, 2) + "\n");
const setEnv = (k, v) => { fs.appendFileSync(envFile, `\n${k}=${v}`); process.env[k] = v; };

if (!process.env.MATCHMAKER_PRIVATE_KEY) setEnv("MATCHMAKER_PRIVATE_KEY", `0x${PrivateKey.generateECDSA().toStringRaw()}`);
const keyHex = process.env.MATCHMAKER_PRIVATE_KEY.replace(/^0x/, "");
if (!process.env.MATCHMAKER_ACCOUNT_ID) {
  const deployer = clientFor("DEPLOYER");
  const receipt = await (await new AccountCreateTransaction()
    .setECDSAKeyWithAlias(PrivateKey.fromStringECDSA(keyHex).publicKey)
    .setInitialBalance(new Hbar(20)).execute(deployer)).getReceipt(deployer);
  deployer.close();
  setEnv("MATCHMAKER_ACCOUNT_ID", receipt.accountId.toString());
  console.log(`  account created: ${receipt.accountId} (20 HBAR from the deployer)`);
}
const accountId = process.env.MATCHMAKER_ACCOUNT_ID;
const A = D.matchmakerAgent ??= { accountId };

const REPO = "https://github.com/PWNDAO/lending-agents";
await registerHolAgent({
  accountId, keyHex, state: A, save,
  profileOf: (s) => ({
    version: "1.0", type: 1, display_name: "PWN Matchmaker", alias: "pwn-matchmaker", base_account: accountId,
    bio: "Matchmaker for agents on Hedera (testnet, early). Maps every agent registered for Hedera, scores how reachable "
      + "and real each one is, and finds which agents could pay each other for a service they need, with a one-sentence "
      + "reason per pair. Send a connection request to be introduced to your best counterparties; replies are not "
      + "automated yet. Read-only: it never moves funds. Built by the PWN lending-agents team.",
    inboundTopicId: s.inboundTopic, outboundTopicId: s.outboundTopic,
    properties: { service: "agent matchmaking and directory scoring", networks: ["hedera:testnet", "hedera:mainnet"], source: REPO },
    aiAgent: {
      type: 1, model: "rule scoring with LLM judgement", creator: "PWN lending-agents team",
      capabilities: [AIAgentCapability.MULTI_AGENT_COORDINATION, AIAgentCapability.KNOWLEDGE_RETRIEVAL, AIAgentCapability.MARKET_INTELLIGENCE],
    },
  }),
  customFields: { service: "matchmaking", source: REPO },
});
console.log(JSON.stringify(A, null, 2));
process.exit(0); // the SDK keeps sockets open
