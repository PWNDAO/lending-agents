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
