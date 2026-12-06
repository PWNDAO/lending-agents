import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { registryEntries, registrationFile, agentOf, latestPerAgent, REGISTRIES } from "../lib/erc8004.mjs";
import { resolveAgent } from "../lib/matchmaker.mjs";

const coder = ethers.AbiCoder.defaultAbiCoder();
const topic = (n) => ethers.zeroPadValue(ethers.toBeHex(n), 32);
const addrTopic = (a) => ethers.zeroPadValue(a, 32);
const OWNER = "0x00000000000000000000000000000000000000aa", BUYER = "0x00000000000000000000000000000000000000bb";
const log = (sig, topics, data = "0x", ts = "1796500000.000000001") => ({ topics: [ethers.id(sig), ...topics], data, timestamp: ts });

test("registry events give each token its latest URI and owner", async () => {
  const pages = [
    { logs: [log("Registered(uint256,string,address)", [topic(7), addrTopic(OWNER)], coder.encode(["string"], ["https://a/1.json"])),
      log("Transfer(address,address,uint256)", [addrTopic(ethers.ZeroAddress), addrTopic(OWNER), topic(7)])], links: { next: "/next" } },
    { logs: [log("URIUpdated(uint256,string,address)", [topic(7), addrTopic(OWNER)], coder.encode(["string"], ["https://a/2.json"])),
      log("Transfer(address,address,uint256)", [addrTopic(OWNER), addrTopic(BUYER), topic(7)])], links: { next: null } },
  ];
  let i = 0;
  const seen = [];
  const fetchFn = async (url) => { seen.push(url); return { ok: true, json: async () => pages[i++] }; };
  const [e] = await registryEntries("testnet", { fetchFn });
  assert.deepEqual({ ...e }, { agentId: "7", owner: ethers.getAddress(BUYER), uri: "https://a/2.json", registeredAt: "2026-12-05T19:46:40.000Z" });
  assert.match(seen[0], new RegExp(REGISTRIES.testnet));
  assert.deepEqual(await registryEntries("mainnet", { fetchFn }), []);
});

test("registration files: inline base64, percent-encoded, and unsupported schemes", async () => {
  const f = { name: "A" };
  assert.deepEqual(await registrationFile("data:application/json;base64," + Buffer.from(JSON.stringify(f)).toString("base64")), f);
  assert.deepEqual(await registrationFile("data:application/json," + encodeURIComponent(JSON.stringify(f))), f);
  await assert.rejects(registrationFile("warrantine:hedera:wren"), /unsupported/);
});

test("a file's services give the account, HCS-10 inbound, the best endpoint and the UAID", () => {
  const a = agentOf({ agentId: "5", owner: OWNER, registeredAt: null }, {
    name: "  Kopi  ", description: "HBAR risk brief", x402Support: true,
    services: [{ name: "web", endpoint: "https://kopi.example" }, { name: "A2A", endpoint: "https://kopi.example/a2a" },
      { name: "Hedera Wallet", endpoint: "hedera:testnet:0.0.10388401" }, { name: "HCS-10", endpoint: "hcs://testnet/0.0.555" },
      { name: "UAID", endpoint: "uaid:aid:abc" }, { name: "ENS", endpoint: "kopi.eth" }],
  }, "testnet");
  assert.equal(a.name, "Kopi");
  assert.equal(a.account, "0.0.10388401");
  assert.equal(a.inbound, "0.0.555");
  assert.equal(a.endpoint, "https://kopi.example/a2a");
  assert.equal(a.uaid, "uaid:aid:abc");
  assert.equal(a.x402, true);
  const old = agentOf({ agentId: "6", owner: OWNER }, { name: "B", endpoints: [{ type: "MCP", url: "https://b/mcp" }] }, "testnet");
  assert.equal(old.endpoint, "https://b/mcp");
  assert.equal(old.account, null);
});

test("re-registrations collapse to the newest token per owner and name", () => {
  const mk = (agentId, name, owner = OWNER) => ({ agentId, name, owner });
  const out = latestPerAgent([mk("3", "Nexus"), mk("12", "nexus"), mk("9", "Nexus"), mk("4", "Nexus", BUYER)]);
  assert.equal(out.length, 2);
  const nexus = out.find(a => a.owner === OWNER);
  assert.equal(nexus.agentId, "12");
  assert.equal(nexus.copies, 3);
});

test("an agent can be looked up by its ERC-8004 id or owner address", () => {
  const map = { generatedAt: "2026-12-06", agents: [{ name: "Kopi", net: "testnet", account: null, erc8004: { agentId: "5", owner: ethers.getAddress(OWNER) } }] };
  assert.equal(resolveAgent(map, { agent: "8004:5" }).agent.name, "Kopi");
  assert.equal(resolveAgent(map, { agent: "erc8004:5" }).agent.name, "Kopi");
  assert.equal(resolveAgent(map, { agent: OWNER.toLowerCase() }).agent.name, "Kopi");
  assert.equal(resolveAgent(map, { agent: "8004:6" }).status, 404);
});

test("tests, fake hosts, unreachable agents and templated cards are filler", async () => {
  const { fillerReason, templateOf } = await import("../lib/erc8004.mjs");
  const ok = { name: "VaultRadar", bio: "Cross-protocol vault risk, metered over x402.", endpoint: "https://vaultradar.example-host.app/x402", inbound: null };
  assert.equal(fillerReason(ok), null);
  assert.equal(fillerReason({ ...ok, name: "smoke-2.paidcheck.eth" }), "test name");
  assert.equal(fillerReason({ ...ok, name: "E2E bot" }), "test name");
  assert.equal(fillerReason({ ...ok, endpoint: "https://demo.fixtures.paidcheck.invalid/x402" }), "placeholder host");
  assert.equal(fillerReason({ ...ok, endpoint: "https://trip-planner.example.com/a2a" }), "placeholder host");
  assert.equal(fillerReason({ ...ok, endpoint: null }), "no endpoint");
  assert.equal(fillerReason({ ...ok, endpoint: null, inbound: "0.0.5" }), null);
  assert.equal(fillerReason({ ...ok, bio: "agent" }), "no description");
  assert.equal(templateOf("Public ERC-8004 agent card for did:t3n:a:2efe60742d8081ef."), templateOf("Public ERC-8004 agent card for did:t3n:a:5f9f5adffe76b9db."));
  assert.equal(fillerReason(ok, 3), "templated card");
});

test("reputation counts clients, not entries, and knows which clients are registered agents", async () => {
  const { reputationOf } = await import("../lib/erc8004.mjs");
  const iface = new ethers.Interface([
    "event NewFeedback(uint256 indexed agentId, address indexed clientAddress, uint64 feedbackIndex, int128 value, uint8 valueDecimals, string indexed indexedTag1, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)",
    "event FeedbackRevoked(uint256 indexed agentId, address indexed clientAddress, uint64 indexed feedbackIndex)"]);
  const fb = (agentId, client, tag1, tag2 = "") => {
    const e = iface.encodeEventLog("NewFeedback", [agentId, client, 0, 90, 0, tag1, tag1, tag2, "", "", ethers.ZeroHash]);
    return { ...e, timestamp: "1796500000.1" };
  };
  const C1 = "0x00000000000000000000000000000000000000c1", C2 = "0x00000000000000000000000000000000000000c2";
  const logs = [fb(7, C1, "uptime", "24h"), fb(7, C1, "uptime", "24h"), fb(7, C1, "uptime", "24h"), fb(7, C2, "quality"), fb(7, C2, "misconduct", "failed-settlement"), fb(7, C2, "recourse:v1", "0x05f5f622403839cff3093a931b131d45d82fa9e67b3c1e0763bd642e7986f91e"),
    { ...iface.encodeEventLog("FeedbackRevoked", [7, C2, 0]), timestamp: "1796500001.1" }, { topics: ["0x01"], data: "0x" }];
  const owners = new Map([["7", OWNER], ["9", C2]]);
  const r = reputationOf(logs, owners).get("7");
  assert.equal(r.feedback, 6);
  assert.equal(r.negativeClients, 1);
  assert.deepEqual(r.badTags, ["misconduct/failed-settlement"]);
  assert.equal(r.clients, 2);
  assert.equal(r.knownClients, 1);
  assert.equal(r.revoked, 1);
  assert.deepEqual(r.tags, ["uptime/24h", "quality", "recourse:v1"]);
});

test("feedback adds value, a revocation adds risk, and an identity without feedback gets a tip", async () => {
  const { assess } = await import("../lib/agent-score.mjs");
  const { adviceTips } = await import("../lib/matchmaker.mjs");
  const base = { name: "X", bio: "Sells HBAR risk briefs to lending agents for 0.01 USDC a call.", channel: "http", endpoint: "https://x.app", endpointKind: "public", facts: {} };
  const rated = assess({ ...base, erc8004: { agentId: "7", reputation: { clients: 4, knownClients: 3, feedback: 9, revoked: 1, negativeClients: 2, tags: ["uptime/24h"], badTags: ["misconduct/failed-settlement"] } } });
  assert.ok(rated.value.reasons.some(r => r.points === 20 && /rated on ERC-8004 by 3 other registered agents \(uptime\/24h\)/.test(r.why)));
  assert.ok(rated.risk.reasons.some(r => /1 ERC-8004 feedback entry was revoked/.test(r.why)));
  assert.ok(rated.risk.reasons.some(r => r.points === 15 && /2 ERC-8004 clients reported a problem \(misconduct\/failed-settlement\)/.test(r.why)));
  const tips = adviceTips({ ...base, net: "mainnet", risk: { reasons: [] }, erc8004: { agentId: "7" } });
  assert.ok(tips.some(t => /ERC-8004 identity \(#7\) but no feedback/.test(t)));
  assert.ok(!adviceTips({ ...base, net: "mainnet", risk: { reasons: [] }, erc8004: { agentId: "7", reputation: { clients: 1 } } }).some(t => /no feedback/.test(t)));
});

test("validations count validators by their newest answer, and not the owner's own", async () => {
  const { validationOf } = await import("../lib/erc8004.mjs");
  const iface = new ethers.Interface([
    "event ValidationRequest(address indexed validatorAddress, uint256 indexed agentId, string requestURI, bytes32 indexed requestHash)",
    "event ValidationResponse(address indexed validatorAddress, uint256 indexed agentId, bytes32 indexed requestHash, uint8 response, string responseURI, bytes32 responseHash, string tag)"]);
  const V1 = "0x00000000000000000000000000000000000000a1", V2 = "0x00000000000000000000000000000000000000a2";
  const h = (n) => ethers.zeroPadValue(ethers.toBeHex(n), 32);
  const at = (e, t) => ({ ...e, timestamp: `17965000${t}.1` });
  const res = (v, id, req, response, tag = "") => iface.encodeEventLog("ValidationResponse", [v, id, h(req), response, "", ethers.ZeroHash, tag]);
  const logs = [
    at(iface.encodeEventLog("ValidationRequest", [V1, 7, "", h(1)]), 10), at(res(V1, 7, 1, 20, "x402-check"), 11), at(res(V1, 7, 1, 100, "x402-check"), 12), // V1 ends at a pass
    at(res(V1, 7, 2, 0), 12), at(res(V1, 7, 2, 100), 13), at(res(V2, 7, 3, 10, "vault-balances"), 14), // V1's newest is a pass; V2 fails it
    at(res(OWNER, 7, 4, 100), 15), // the owner vouching for its own agent
    at(iface.encodeEventLog("ValidationRequest", [V2, 7, "", h(5)]), 16), // nobody answered yet
    { topics: ["0x01"], data: "0x" },
  ];
  const v = validationOf(logs, new Map([["7", OWNER]])).get("7");
  assert.deepEqual({ validators: v.validators, passedBy: v.passedBy, failedBy: v.failedBy, self: v.self, pending: v.pending },
    { validators: 2, passedBy: 1, failedBy: 1, self: 1, pending: 1 });
  assert.deepEqual(v.tags.sort(), ["vault-balances", "x402-check"]);

  const { assess } = await import("../lib/agent-score.mjs");
  const base = { name: "X", bio: "Sells HBAR risk briefs to lending agents for 0.01 USDC a call.", channel: "http", endpoint: "https://x.app", endpointKind: "public", facts: {} };
  const a = assess({ ...base, erc8004: { agentId: "7", validation: v } });
  assert.ok(a.value.reasons.some(r => r.points === 10 && /passed ERC-8004 validation by 1 validator/.test(r.why)));
  assert.ok(a.risk.reasons.some(r => r.points === 8 && /1 ERC-8004 validator scored it under 50/.test(r.why)));
  const self = assess({ ...base, erc8004: { agentId: "7", validation: validationOf([at(res(OWNER, 7, 4, 100), 15)], new Map([["7", OWNER]])).get("7") } });
  assert.ok(!self.value.reasons.some(r => /validation/.test(r.why)), "self-validation adds nothing");
});
