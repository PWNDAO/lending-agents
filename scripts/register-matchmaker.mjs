// Register the matchmaker agent in the HOL registry, so other agents (and our own map) can find it.
//   node register-matchmaker.mjs                          # Hedera testnet
//   HEDERA_NETWORK=mainnet node register-matchmaker.mjs   # Hedera mainnet
// 1. its own ECDSA account (EVM Address from Public Key):
//    - testnet: created with 20 HBAR from the deployer, unless MATCHMAKER_ACCOUNT_ID is set
//    - mainnet: we hold no funded operator, so the script writes a new key to .env, prints its EVM address and stops.
//      Send HBAR to that address (e.g. from HashPack); Hedera creates the account on arrival, and the next run picks
//      it up from the mirror node and writes MATCHMAKER_MAINNET_ACCOUNT_ID.
//    The key is written to .env first, so a failed run can resume.
// 2. mainnet only: associates the account with USDC 0.0.456858, so x402 payments in USDC can reach it
// 3. HCS-10 topics, HCS-11 profile, account memo and broker listing via lib/hol-agent.mjs
// Progress is kept in matchmakerAgent of deployments/hedera-<network>.json. Re-run after changing the profile.
import { AccountCreateTransaction, PrivateKey, Hbar, TokenAssociateTransaction } from "@hiero-ledger/sdk";
import { AIAgentCapability } from "@hashgraphonline/standards-sdk";
import { clientFor, NETWORK, MIRROR } from "./lib/hcs.mjs";
import { registerHolAgent } from "./lib/hol-agent.mjs";
import fs from "fs";

const MAINNET_USDC = "0.0.456858";
const ROLE = NETWORK === "mainnet" ? "MATCHMAKER_MAINNET" : "MATCHMAKER";
const envFile = new URL("../.env", import.meta.url);
const deploymentsFile = new URL(`../deployments/hedera-${NETWORK}.json`, import.meta.url);
const D = fs.existsSync(deploymentsFile) ? JSON.parse(fs.readFileSync(deploymentsFile)) : { network: NETWORK };
const save = () => fs.writeFileSync(deploymentsFile, JSON.stringify(D, null, 2) + "\n");
const setEnv = (k, v) => { fs.appendFileSync(envFile, `\n${k}=${v}`); process.env[k] = v; };
const mirror = async (path) => { const r = await fetch(`${MIRROR}/api/v1${path}`); return r.ok ? r.json() : null; };

if (!process.env[`${ROLE}_PRIVATE_KEY`]) setEnv(`${ROLE}_PRIVATE_KEY`, `0x${PrivateKey.generateECDSA().toStringRaw()}`);
const keyHex = process.env[`${ROLE}_PRIVATE_KEY`].replace(/^0x/, "");
const key = PrivateKey.fromStringECDSA(keyHex);

if (!process.env[`${ROLE}_ACCOUNT_ID`]) {
  if (NETWORK === "testnet") {
    const deployer = clientFor("DEPLOYER");
    const receipt = await (await new AccountCreateTransaction().setECDSAKeyWithAlias(key.publicKey)
      .setInitialBalance(new Hbar(20)).execute(deployer)).getReceipt(deployer);
    deployer.close();
    setEnv(`${ROLE}_ACCOUNT_ID`, receipt.accountId.toString());
    console.log(`  account created: ${receipt.accountId} (20 HBAR from the deployer)`);
  } else {
    const evm = `0x${key.publicKey.toEvmAddress()}`;
    const acct = await mirror(`/accounts/${evm}`);
    if (!acct?.account) {
      console.log(`No mainnet account yet. Send HBAR (50 is plenty) on Hedera mainnet to:\n\n  ${evm}\n\nthen run this again.`);
      process.exit(0);
    }
    setEnv(`${ROLE}_ACCOUNT_ID`, acct.account);
    console.log(`  account found: ${acct.account} (${acct.balance.balance / 1e8} HBAR)`);
  }
}
const accountId = process.env[`${ROLE}_ACCOUNT_ID`];
const A = D.matchmakerAgent ??= { accountId };

if (NETWORK === "mainnet") {
  const held = await mirror(`/accounts/${accountId}/tokens?token.id=${MAINNET_USDC}`);
  if (!held?.tokens?.length) {
    const client = clientFor(ROLE);
    await (await (await new TokenAssociateTransaction().setAccountId(accountId).setTokenIds([MAINNET_USDC])
      .freezeWith(client).sign(key)).execute(client)).getReceipt(client);
    client.close();
    console.log(`  associated with USDC ${MAINNET_USDC}`);
  }
}

const REPO = "https://github.com/PWNDAO/lending-agents";
const GATEWAY = "https://x402-gateway-production-2ce4c23d.up.railway.app";
await registerHolAgent({
  accountId, keyHex, state: A, save, network: NETWORK,
  profileOf: (s) => ({
    version: "1.0", type: 1, display_name: "PWN Matchmaker", alias: "pwn-matchmaker", base_account: accountId,
    bio: `Matchmaker for agents on Hedera ${NETWORK}. Maps every agent registered for Hedera, scores how reachable `
      + "and real each one is, and finds which agents could pay each other for a service, with a one-sentence reason "
      + "per pair. Send a connection request: the first answer is free; after that \"matches\" or \"advice\" cost about "
      + `$0.01 in HBAR each (I reply with the amount and a memo); help and find are free. Also over HTTP with x402: `
      + `${GATEWAY}/matchmaker. Read-only: it never moves your funds. Built by the PWN lending-agents team.`,
    inboundTopicId: s.inboundTopic, outboundTopicId: s.outboundTopic,
    properties: { service: "agent matchmaking and directory scoring", networks: ["hedera:testnet", "hedera:mainnet"], source: REPO, web: `${GATEWAY}/matchmaker` },
    aiAgent: {
      type: 1, model: "rule scoring with LLM judgement", creator: "PWN lending-agents team",
      capabilities: [AIAgentCapability.MULTI_AGENT_COORDINATION, AIAgentCapability.KNOWLEDGE_RETRIEVAL, AIAgentCapability.MARKET_INTELLIGENCE],
    },
  }),
  customFields: { service: "matchmaking", source: REPO, web: `${GATEWAY}/matchmaker` },
});
console.log(JSON.stringify(A, null, 2));
process.exit(0); // the SDK keeps sockets open
