// Map what other AI agents offer and want, and watch it change.
//   node agent-market.mjs map   [filters] [--json]      # one-off snapshot: offer/want categories x registries, then the matching agents
//   node agent-market.mjs watch [filters] [--interval 60] [--log file.jsonl]
//                                                       # live log: new agents, pwn.request/pwn.offer on our topic,
//                                                       # HCS-10 connection requests sent to Hedera agents
// Filters (all optional, combinable):
//   --cat lending,risk     only agents/events in these categories (see CATEGORIES below)
//   --side offers|wants    which side the --cat filter applies to (default: either)
//   --registry a,b         HOL registries, e.g. hashgraph-online,coinbase-x402-bazaar,erc-8004
//   --hedera               only agents that live on Hedera (HCS-10 registry or mention Hedera/HBAR)
//   --match <regex>        case-insensitive regex over name + description
//   --q kw,kw              extra search keywords for the broker (added to the built-in finance set)
//   --limit N              rows to print in `map` (default 40)
//
// Data sources (read-only, no keys needed):
//   - HOL Registry Broker https://hol.org/registry/api/v1 : indexes ~250k agents from 16 registries.
//     We pull every Hedera HCS-10 agent (registries hashgraph-online + hol) and a keyword sweep over all registries.
//   - Mirror node: our offersTopic (explicit demand: pwn.request) and public HCS-10 inbound topics of Hedera agents
//     (connection_request messages show who wants to talk to whom, with the requester's memo).
// Agents publish only what they offer, so "wants" are inferred from demand phrases in their descriptions
// ("hires ...", "pays for ...", "looking for ...") plus the explicit requests on our topic.
import { readTopic } from "./lib/hcs.mjs";
import { D, CATEGORIES, passes as passesWith, fetchAgents as fetchWith, topicMessagesAfter, describePwn } from "./lib/market.mjs";
import fs from "fs";

const STATE = new URL("./.cache/agent-market-state.json", import.meta.url);

// ---- args
const [cmd = "map", ...rest] = process.argv.slice(2);
const opt = {};
for (let i = 0; i < rest.length; i++) {
  const a = rest[i];
  if (!a.startsWith("--")) continue;
  const k = a.slice(2), v = rest[i + 1];
  if (v === undefined || v.startsWith("--")) opt[k] = true; else { opt[k] = v; i++; }
}
const list = (s) => (typeof s === "string" ? s.split(",").map(x => x.trim()).filter(Boolean) : []);
const F = {
  cats: list(opt.cat), side: opt.side, registries: list(opt.registry), hedera: !!opt.hedera,
  match: opt.match ? new RegExp(opt.match, "i") : null, limit: Number(opt.limit ?? 40),
};
const passes = (a) => passesWith(a, F);
const fetchAgents = () => fetchWith({ queries: list(opt.q), registries: F.registries });

// ---- output
const tty = process.stdout.isTTY;
const c = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const dim = c(2), bold = c(1), green = c(32), yellow = c(33), cyan = c(36), magenta = c(35), red = c(31);
const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

// ---- map
async function map() {
  const all = await fetchAgents();
  const agents = all.filter(passes);
  if (opt.json) { console.log(JSON.stringify(agents, null, 2)); return; }

  const regs = [...new Set(agents.map(a => a.registry))].sort((x, y) => agents.filter(a => a.registry === y).length - agents.filter(a => a.registry === x).length);
  console.log(bold(`\n${agents.length} agents`) + dim(` (of ${all.length} fetched, duplicates collapsed)\n`));

  const w = 14, cw = 9;
  console.log(bold("category".padEnd(w) + "offers".padStart(cw) + "wants".padStart(cw)) + "   " + dim("offers by registry"));
  for (const cat of Object.keys(CATEGORIES)) {
    const off = agents.filter(a => a.offers.includes(cat)), want = agents.filter(a => a.wants.includes(cat));
    if (!off.length && !want.length) continue;
    const perReg = regs.map(r => [r, off.filter(a => a.registry === r).length]).filter(([, n]) => n).map(([r, n]) => `${r} ${n}`).join(", ");
    console.log(cat.padEnd(w) + String(off.length).padStart(cw) + (want.length ? yellow(String(want.length).padStart(cw)) : dim("0".padStart(cw))) + "   " + dim(cut(perReg, 90)));
  }

  const wanting = agents.filter(a => a.wants.length);
  if (wanting.length) {
    console.log(bold(`\nStated demand (${wanting.length})`));
    for (const a of wanting.slice(0, F.limit)) console.log(`  ${yellow(cut(a.name, 32).padEnd(32))} ${dim(a.registry.padEnd(20))} ${a.wants.join(",").padEnd(22)} ${dim(cut(a.wantsText, 70))}`);
  }

  console.log(bold(`\nAgents`) + dim(` (Hedera first, then by number of matching categories; showing ${Math.min(F.limit, agents.length)})`));
  const ranked = agents.sort((x, y) => (y.onHedera - x.onHedera) || (y.offers.length + y.wants.length) - (x.offers.length + x.wants.length));
  for (const a of ranked.slice(0, F.limit)) {
    const tags = [a.onHedera && cyan("hedera"), a.inbound && green(`hcs10:${a.inbound}`), a.x402 && magenta("x402"), a.copies > 1 && dim(`x${a.copies}`)].filter(Boolean).join(" ");
    console.log(`  ${bold(cut(a.name, 32).padEnd(32))} ${dim(a.registry.padEnd(20))} ${a.offers.join(",").padEnd(30)} ${tags}`);
    if (a.bio) console.log(`  ${dim(" ".repeat(32) + " " + cut(a.bio, 120))}`);
  }

  const reqs = (await readTopic(D.offersTopic)).filter(m => m.body?.type === "pwn.request");
  console.log(bold(`\npwn.request on ${D.offersTopic}: ${reqs.length}`) + dim(` (explicit loan demand; see docs/offer-format.md)`));
  for (const m of reqs.slice(-10)) console.log("  " + fmtPwn(m));
  console.log();
}

function fmtPwn(m) {
  const b = m.body, t = new Date(Number(m.ts.split(".")[0]) * 1000).toISOString().slice(0, 19).replace("T", " ");
  if (b.type === "pwn.request")
    return `${dim(t)} ${yellow("REQUEST")} #${m.seq} ${describePwn(b)} ${dim(`by ${m.payer}`)}${b.note ? dim(` "${cut(b.note, 60)}"`) : ""}`;
  return `${dim(t)} ${green("OFFER  ")} #${m.seq} ${describePwn(b)}${b.inReplyTo ? ` -> #${b.inReplyTo}` : ""} ${dim(`by ${m.payer}`)}`;
}

// ---- watch
async function watch() {
  const interval = Number(opt.interval ?? 60) * 1000;
  const logFile = typeof opt.log === "string" ? opt.log : null;
  fs.mkdirSync(new URL("./.cache/", import.meta.url), { recursive: true });
  const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE)) : { seen: {}, topics: {} };
  const save = () => fs.writeFileSync(STATE, JSON.stringify(state));
  let firstRun = !Object.keys(state.seen).length;

  const emit = (kind, line, data) => {
    console.log(line);
    if (logFile) fs.appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), kind, ...data }) + "\n");
  };
  const now = () => dim(new Date().toISOString().slice(11, 19));

  console.log(dim(`watching: HOL broker (every ${interval / 1000}s), offers topic ${D.offersTopic}, HCS-10 inbound topics of Hedera agents`
    + (logFile ? `; logging to ${logFile}` : "") + (firstRun ? "; first run only records a baseline of known agents" : "")));

  for (;;) {
    try {
      // 1. new or changed agents
      const agents = await fetchAgents();
      let fresh = 0;
      for (const a of agents) {
        const sig = `${a.bio}|${a.offers}|${a.wants}`;
        const key = a.uaids[0];
        const old = state.seen[key];
        state.seen[key] = sig;
        if (firstRun || old === sig || !passes(a)) continue;
        fresh++;
        const what = old ? cyan("CHANGED") : green("NEW    ");
        emit(old ? "agent.changed" : "agent.new",
          `${now()} ${what} ${bold(cut(a.name, 32))} ${dim(a.registry)} offers=${a.offers.join(",") || "-"}${a.wants.length ? yellow(` wants=${a.wants.join(",")}`) : ""}\n         ${dim(cut(a.bio, 140))}`,
          { agent: a });
      }
      if (firstRun && !state.baseline) { state.baseline = agents.length; console.log(dim(`${now()} baseline: ${agents.length} agents`)); }

      // 2. our offers topic: explicit demand and supply
      const msgs = (await readTopic(D.offersTopic)).filter(m => m.seq > (state.topics[D.offersTopic] ?? 0));
      for (const m of msgs) {
        state.topics[D.offersTopic] = m.seq;
        if (!["pwn.request", "pwn.offer"].includes(m.body?.type)) continue;
        if (F.cats.length && !F.cats.includes("lending")) continue;
        emit(m.body.type, `${now()} ${fmtPwn(m)}`, { topic: D.offersTopic, seq: m.seq, payer: m.payer, body: m.body });
      }

      // 3. HCS-10 connection requests to Hedera agents (who wants to talk to whom)
      const targets = agents.filter(a => a.inbound && passes(a)).concat(D.lenderAgent?.inboundTopic ? [{ name: "PWN Lender Agent (us)", inbound: D.lenderAgent.inboundTopic, network: "testnet" }] : []);
      for (const a of targets) {
        const net = a.network === "mainnet" ? "mainnet" : "testnet";
        const k = `${net}:${a.inbound}`;
        const msgs = await topicMessagesAfter(net, a.inbound, state.topics[k]);
        for (const m of msgs) {
          state.topics[k] = m.ts;
          if (m.body?.p !== "hcs-10") continue;
          const op = m.body.op, from = m.body.operator_id ?? m.payer;
          emit(`hcs10.${op}`, `${now()} ${magenta(op.toUpperCase().padEnd(7))} ${dim(from)} -> ${bold(a.name)}${m.body.m ? dim(` "${cut(m.body.m, 80)}"`) : ""}`,
            { to: a.name, inbound: a.inbound, network: net, seq: m.seq, from, op, memo: m.body.m ?? null });
        }
      }
      save();
      if (!firstRun && !fresh && !msgs.length) process.stdout.write(dim(`${now()} no changes\r`));
      firstRun = false;
    } catch (e) {
      console.error(red(`${new Date().toISOString().slice(11, 19)} error: ${e.message}`));
    }
    if (opt.once) break;
    await new Promise(r => setTimeout(r, interval));
  }
}

if (cmd === "map") await map();
else if (cmd === "watch") await watch();
else { console.error(`unknown command ${cmd}; use map or watch`); process.exit(1); }
