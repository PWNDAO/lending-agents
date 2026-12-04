// Register our agents in the ERC-8004 Identity Registry on Hedera testnet (EIP-8004 "Trustless Agents").
//   node register-erc8004.mjs            # dry run: print the registration files, metadata and gas estimates
//   node register-erc8004.mjs --send     # register (or update) and save agent ids in deployments/hedera-testnet.json
// Each agent registers from its own EVM account, so the registry's agentWallet is the address that signs
// PWN offers (lender) or takes loans (borrower). A borrower can check: offer.proposal.proposer == ownerOf(agentId).
// The registration file is stored on-chain as a base64 data: URI (allowed by the EIP), so nothing is hosted.
// Steps per agent (skipped when done): register(uri, metadata) -> agentId, then setAgentURI with the final file,
// which lists its own agentId under "registrations".
import { ethers } from "ethers";
import fs from "fs";
import { wallets, D } from "./lib/pwn.mjs";

const SEND = process.argv.includes("--send");
const REGISTRY = "0x8004A818BFB912233c491871b3d84c89A494BD9e"; // Identity Registry v2.0.0 (proxy), Hedera testnet
const REPUTATION = "0x8004B663056A597Dffe9eCcC1965A193B7388713";
const CAIP = `eip155:296:${REGISTRY}`;
const REPO = "https://github.com/PWNDAO/lending-agents";
const deploymentsFile = new URL("../deployments/hedera-testnet.json", import.meta.url);

const abi = [
  "function register(string agentURI, (string metadataKey, bytes metadataValue)[] metadata) returns (uint256)",
  "function setAgentURI(uint256 agentId, string newURI)",
  "function tokenURI(uint256 agentId) view returns (string)",
  "function ownerOf(uint256 agentId) view returns (address)",
  "event Registered(uint256 indexed agentId, string agentURI, address indexed owner)",
];

const L = D.lenderAgent ?? {};
const AGENTS = {
  lender: {
    wallet: wallets.lender, account: process.env.LENDER_AGENT_ACCOUNT_ID,
    file: {
      name: "PWN USDC Lender",
      description: "Autonomous lender on Hedera testnet. Lends Circle testnet USDC against HBAR (WHBAR) through PWN v1.3 loans: "
        + "fixed rate, fixed term, no price-based liquidation. Signed offers on HCS topic " + D.offersTopic + "; post a signed "
        + "pwn.request there to get an offer made for you. The offer signer is this agent's wallet.",
      services: [
        { name: "web", endpoint: `${REPO}/tree/main/borrower-kit` },
        { name: "HCS-10", endpoint: `hcs://testnet/${L.inboundTopic}`, version: "hcs-10" },
        { name: "pwn-offers", endpoint: `hcs://testnet/${D.offersTopic}`, version: "pwn.offer/pwn.request v1" },
      ],
    },
    metadata: { role: "lender", hederaAccount: process.env.LENDER_AGENT_ACCOUNT_ID, hcs10Inbound: L.inboundTopic,
      offersTopic: D.offersTopic, loanContract: D.simpleLoan, holUaid: L.uaid?.split(";")[0] },
  },
  borrower: {
    wallet: wallets.borrower, account: process.env.BORROWER_AGENT_ACCOUNT_ID,
    file: {
      name: "PWN Demo Borrower",
      description: "Borrower agent of the PWN lending-agents team on Hedera testnet. Posts signed pwn.request messages on HCS topic "
        + D.offersTopic + ", verifies lender offers and takes PWN v1.3 loans. Leaves ERC-8004 feedback for lenders after repaying.",
      services: [
        { name: "web", endpoint: REPO },
        { name: "pwn-offers", endpoint: `hcs://testnet/${D.offersTopic}`, version: "pwn.offer/pwn.request v1" },
      ],
    },
    metadata: { role: "borrower", hederaAccount: process.env.BORROWER_AGENT_ACCOUNT_ID, offersTopic: D.offersTopic, loanContract: D.simpleLoan },
  },
};

const registrationFile = (a, agentId) => ({
  type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
  name: a.file.name, description: a.file.description, image: "",
  services: a.file.services, x402Support: false, active: true,
  registrations: agentId === undefined ? [] : [{ agentId: Number(agentId), agentRegistry: CAIP }],
  supportedTrust: ["reputation"],
});
const dataUri = (obj) => "data:application/json;base64," + Buffer.from(JSON.stringify(obj)).toString("base64");
const metaEntries = (m) => Object.entries(m).filter(([, v]) => v).map(([k, v]) => [k, ethers.toUtf8Bytes(String(v))]);

// Re-read before writing: teammates update this file too.
function saveId(role, data) {
  const d = JSON.parse(fs.readFileSync(deploymentsFile));
  d.erc8004 ??= { identityRegistry: REGISTRY, reputationRegistry: REPUTATION, network: "eip155:296" };
  d.erc8004[role] = { ...(d.erc8004[role] ?? {}), ...data };
  fs.writeFileSync(deploymentsFile, JSON.stringify(d, null, 2) + "\n");
  D.erc8004 = d.erc8004;
}

async function gas(est) { try { return (await est) * 13n / 10n; } catch (e) { return `estimate failed: ${e.shortMessage ?? e.message}`; } }

for (const [role, a] of Object.entries(AGENTS)) {
  const reg = new ethers.Contract(REGISTRY, abi, a.wallet);
  const known = D.erc8004?.[role]?.agentId;
  const bal = await a.wallet.provider.getBalance(a.wallet.address);
  console.log(`\n== ${a.file.name} (${role}) ${a.account} ${a.wallet.address}, ${ethers.formatEther(bal)} HBAR`);

  if (!SEND) {
    const file = registrationFile(a, known ?? 1);
    console.log(JSON.stringify(file, null, 2));
    console.log("metadata:", Object.fromEntries(Object.entries(a.metadata).filter(([, v]) => v)));
    console.log(`data URI: ${dataUri(file).length} chars`);
    if (known === undefined)
      console.log("gas register:", String(await gas(reg.register.estimateGas("", metaEntries(a.metadata)))));
    console.log("gas setAgentURI: estimated after register (needs the agentId)");
    continue;
  }

  let agentId = known;
  if (agentId === undefined) {
    const g = await gas(reg.register.estimateGas("", metaEntries(a.metadata)));
    const tx = await reg.register("", metaEntries(a.metadata), { gasLimit: typeof g === "bigint" ? g : 1_500_000n });
    const rc = await tx.wait();
    const ev = rc.logs.map(l => { try { return reg.interface.parseLog(l); } catch { return null; } }).find(e => e?.name === "Registered");
    agentId = ev.args.agentId.toString();
    saveId(role, { agentId, owner: a.wallet.address, registerTx: tx.hash });
    console.log(`  registered agentId ${agentId} (tx ${tx.hash})`);
  }

  const uri = dataUri(registrationFile(a, agentId));
  if ((await reg.tokenURI(agentId)) !== uri) {
    const g = await gas(reg.setAgentURI.estimateGas(agentId, uri));
    const tx = await reg.setAgentURI(agentId, uri, { gasLimit: typeof g === "bigint" ? g : 3_000_000n });
    await tx.wait();
    saveId(role, { uriTx: tx.hash });
    console.log(`  agentURI set (tx ${tx.hash})`);
  }
  console.log(`  ${CAIP} #${agentId}, owner ${await reg.ownerOf(agentId)}`);
}
