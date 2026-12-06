// x402 gateway: paid HTTP endpoints for other agents, settled in USDC or HBAR on Hedera testnet.
//   POST /v1/quote             loan options from the live PWN offers on HCS (fixed price, default 0.00001 USDC)
//   POST /v1/match             PWN Matchmaker: the agents that best fit yours, why, and how to reach them (default 0.01 USDC)
//   GET  /v1/match?agent=0.0.x  the same, for an x402 client given only a link; without ?agent it answers 402 with how to call
//   GET  /matchmaker           free: the matchmaker's page for people, with a free "is my agent on the map?" lookup
//   GET  /matchmaker/activity  free: what the matchmaker loop did and why (its HCS activity log)
//   POST /v1/advice            PWN Matchmaker: what to fix so other agents find and choose yours (default 0.01 USDC)
//   GET  /v1/advice?agent=0.0.x the same over GET
//   POST /v1/chat/completions  OpenAI-compatible LLM inference via OpenRouter, any priceable model, priced per request
//   GET  /  /health  /stats  /v1/models   free: endpoints and prices, liveness, revenue and cost, chat price list
//   GET  /agent  /agent/data              free: public page showing what the lender agent does, from its signed ledger
//   GET  /usage  /usage/data              free: public usage page (calls, models, charged vs. our LLM cost) from USAGE_LOG_FILE
//   GET  /llms.txt  /openapi.json          free: how an agent uses this API (guide for LLMs, OpenAPI 3.1)
// Payments use x402 v2 (HTTP 402 -> signed Hedera transfer in PAYMENT-SIGNATURE -> facilitator verifies and settles).
// The public x402.org facilitator supports hedera:testnet and pays the network fee. This process holds no private
// key: payments go straight to X402_PAY_TO (default: our lender agent's account). A request that fails (status >= 400)
// is not settled, so the caller is not charged.
// Chat price: Hedera x402 only has the "exact" scheme (one fixed transfer signed up front), so a request costs its
// worst case: estimated input tokens + max_tokens at the model's OpenRouter price, times X402_CHAT_MARGIN. See
// lib/llm-pricing.mjs. The 402 response states the exact amount before anything is paid.
// HBAR: every route also accepts native HBAR (asset 0.0.0, tinybars) at the same USD price, converted at the current
// HBAR/USD rate (lib/quote.mjs hbarUsd, cached 60 s). The 402 lists USDC first, then HBAR; the client picks.
// Retries: see lib/idempotency.mjs. A repeated Idempotency-Key (or a resent PAYMENT-SIGNATURE) returns the first
// response without a second charge; it is kept 10 minutes in memory, encrypted with a key only the caller can rebuild.
// Prompts and completions are never logged, and OpenRouter is told to use only providers that do not store or train
// on them (provider.data_collection = "deny").
// Match and advice answer from the agent map: the snapshot shipped in the image (data/agent-map.json), or the newer one
// this process rebuilds (lib/map-refresh.mjs) every AGENT_MAP_REFRESH_MIN minutes, and when someone asks about an agent
// the map lacks (at most once per AGENT_MAP_MIN_GAP_MIN). A rebuild crawls for free, keeps the committed session
// judgements, and asks the model (blind, cached) only about new agents and pairs, within AGENT_MAP_DAILY_USD a day.
// An agent not on the map gets a 404 before any payment.
// Env: OPEN_ROUTER_API_KEY (chat), PORT, X402_PAY_TO, X402_FACILITATOR_URL, X402_QUOTE_PRICE, X402_MATCH_PRICE, X402_ADVICE_PRICE, X402_CHAT_DEFAULT_MODEL,
//      X402_CHAT_MARGIN (1.3), X402_CHAT_MIN_PRICE (0.00001 USDC), X402_CHAT_MAX_TOKENS (16384),
//      X402_DAILY_LLM_USD (2): our daily OpenRouter spend cap, since testnet USDC has no value.
//      USAGE_LOG_FILE: per-call usage log (default <RAILWAY_VOLUME_MOUNT_PATH>/usage.jsonl, else scripts/.cache/usage.jsonl).
//      AGENT_STATUS_URL: the lender agent's GET /status (e.g. http://lender-agent.railway.internal:8080/status).
//      AGENT_MAP_REFRESH_MIN (60; 0 = never rebuild), AGENT_MAP_MIN_GAP_MIN (15), AGENT_MAP_DAILY_USD (0.5),
//      AGENT_MAP_MAX_NEW_AGENTS (40), AGENT_MAP_MAX_NEW_PAIRS (120) per rebuild, AGENT_MAP_MODEL,
//      AGENT_MAP_DIR (default <RAILWAY_VOLUME_MOUNT_PATH>/agent-map, else the OS temp dir): rebuilt map and model cache.
//      MAP_SYNC_TOKEN: lets the matchmaker loop service fetch the map at /matchmaker/map.json (header x-map-token).
import express from "express";
import fs from "fs";
import os from "os";
import path from "node:path";
import dotenv from "dotenv";
import { paymentMiddleware } from "@x402/express";
import { PAYMENT_IDENTIFIER, declarePaymentIdentifierExtension } from "@x402/extensions/payment-identifier";
import { HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import { ExactHederaScheme } from "@x402/hedera/exact/server";
import { hbarUsd, offersView, parseQuoteRequest, publishedSeq, quote } from "./lib/quote.mjs";
import { RelayLimitError, relayGuard } from "./lib/offer-relay.mjs";
import { idempotency } from "./lib/idempotency.mjs";
import { loadCatalog, priceChat, priceList } from "./lib/llm-pricing.mjs";
import { agentView } from "./lib/agent-view.mjs";
import { logFailure, logSettled, parkCall, usageView } from "./lib/usage-log.mjs";
import { resolveAgent, agentSummary, matchList, adviceTips } from "./lib/matchmaker.mjs";
import { mapRefresher } from "./lib/map-refresh.mjs";
import { verifyOffer } from "./lib/pwn.mjs";
import { clientFor, NETWORK as HCS_NETWORK, publish } from "./lib/hcs.mjs";

dotenv.config({ path: new URL("../.env", import.meta.url), quiet: true });
const D = JSON.parse(fs.readFileSync(new URL("../deployments/hedera-testnet.json", import.meta.url)));
const env = process.env;
// A dedicated testnet account pays the fee for relaying offers submitted by the browser.
const relayEnabled = HCS_NETWORK === "testnet" && Boolean(env.OFFERS_PUBLISHER_ACCOUNT_ID && env.OFFERS_PUBLISHER_PRIVATE_KEY);
const PORT = Number(env.PORT ?? 8402);
const NETWORK = "hedera:testnet";
const USDC = "0.0.429274"; // Circle testnet USDC, 6 decimals
const HBAR = "0.0.0"; // native HBAR, amounts in tinybars
const PAY_TO = env.X402_PAY_TO ?? D.lenderAgent.accountId;
const FACILITATOR = env.X402_FACILITATOR_URL ?? "https://x402.org/facilitator";
// Hedera mainnet, for the matchmaker routes only (PWN is not deployed on Hedera mainnet, so quotes stay on testnet).
// x402.org does not settle on hedera:mainnet; Blocky402 does and pays the network fee. Payments go to the mainnet
// matchmaker account (deployments/hedera-mainnet.json, associated with USDC by register-matchmaker.mjs).
const MAINNET = "hedera:mainnet";
const MAINNET_USDC = "0.0.456858";
const DM = fs.existsSync(new URL("../deployments/hedera-mainnet.json", import.meta.url))
  ? JSON.parse(fs.readFileSync(new URL("../deployments/hedera-mainnet.json", import.meta.url))) : {};
const MAINNET_PAY_TO = env.X402_MAINNET_PAY_TO ?? DM.matchmakerAgent?.accountId;
const MAINNET_FACILITATOR = env.X402_MAINNET_FACILITATOR_URL ?? "https://api.blocky402.com";
const QUOTE_PRICE = env.X402_QUOTE_PRICE ?? "$0.00001";
const MATCH_PRICE = env.X402_MATCH_PRICE ?? "$0.01";
const ADVICE_PRICE = env.X402_ADVICE_PRICE ?? "$0.01";
const MAP_FILE = new URL("./data/agent-map.json", import.meta.url);
const MAP_DIR = env.AGENT_MAP_DIR ?? (env.RAILWAY_VOLUME_MOUNT_PATH ? `${env.RAILWAY_VOLUME_MOUNT_PATH}/agent-map` : `${os.tmpdir()}/agent-map`);
const BUILT_MAP = `${MAP_DIR}/agent-map.json`;
let mapCache = { key: "", map: null };
// The newer of the shipped snapshot and the one rebuilt here.
function agentMap() {
  const files = [MAP_FILE, BUILT_MAP].map(f => { try { return { f, mtime: fs.statSync(f).mtimeMs }; } catch { return null; } }).filter(Boolean);
  if (!files.length) throw new Error("no agent map");
  const maps = files.map(x => ({ ...x, key: `${x.f}:${x.mtime}` }));
  if (maps.map(x => x.key).join() !== mapCache.key) {
    const read = maps.map(x => JSON.parse(fs.readFileSync(x.f)));
    mapCache = { key: maps.map(x => x.key).join(), map: read.sort((a, b) => Date.parse(b.generatedAt) - Date.parse(a.generatedAt))[0] };
  }
  return mapCache.map;
}
const mapMin = (k, d) => { const n = Number(env[k] ?? d); return Number.isFinite(n) && n >= 0 ? n : d; };
const refresher = mapRefresher({
  everyMs: mapMin("AGENT_MAP_REFRESH_MIN", 60) * 60e3, minGapMs: mapMin("AGENT_MAP_MIN_GAP_MIN", 15) * 60e3,
  dailyUsd: mapMin("AGENT_MAP_DAILY_USD", 0.5),
  limits: { agents: mapMin("AGENT_MAP_MAX_NEW_AGENTS", 40), pairs: mapMin("AGENT_MAP_MAX_NEW_PAIRS", 120) },
  log: (m) => console.log(m),
  build: async ({ offline, limits, prefer }) => {
    process.env.AGENT_MAP_DIR = MAP_DIR; // read by agent-map.mjs and lib/agent-classify.mjs when first imported
    const { buildMap } = await import("./agent-map.mjs");
    return buildMap({ session: true, fill: true, offline: offline || !env.OPEN_ROUTER_API_KEY, limits, prefer, log: () => {} });
  },
});
// An unknown agent may have registered since the last build: start one (rate-limited) and say when to look again.
function notOnMap(r) {
  const t = refresher.request("unknown agent");
  const when = t.running ? "The map is being rebuilt now; ask again in about two minutes."
    : `The map is rebuilt every ${refresher.state().everyMin} minutes; the next one may start ${new Date(t.nextAt).toISOString().slice(11, 16)} UTC.`;
  return { error: `${r.error} ${when}`, rebuilding: t.running };
}
const PRICING = {
  defaultModel: env.X402_CHAT_DEFAULT_MODEL ?? "deepseek/deepseek-v4.1-flash-1017",
  margin: Number(env.X402_CHAT_MARGIN ?? 1.3),
  minAtomic: BigInt(Math.round(Number(env.X402_CHAT_MIN_PRICE ?? 0.00001) * 1e6)),
  maxTokensCap: Number(env.X402_CHAT_MAX_TOKENS ?? 16384),
};
const DAILY_LLM_USD = Number(env.X402_DAILY_LLM_USD ?? 2);
const OPENROUTER = "https://openrouter.ai/api/v1/chat/completions";

// --- In-memory stats and the daily OpenRouter budget (reset at UTC midnight).
const stats = { since: new Date().toISOString(), paid: 0, revenueUsd: 0, llmCostUsd: 0, byRoute: {}, recent: [] };
const spend = { day: "", usd: 0 };
const today = () => new Date().toISOString().slice(0, 10);
const spentToday = () => (spend.day === today() ? spend.usd : 0);
const budgetAllows = (usd) => spentToday() + usd <= DAILY_LLM_USD;
function recordCost(usd) {
  if (spend.day !== today()) Object.assign(spend, { day: today(), usd: 0 });
  spend.usd += usd;
  stats.llmCostUsd = +(stats.llmCostUsd + usd).toFixed(8);
}

// One retry on a provider error: with data_collection "deny" OpenRouter has fewer providers to fall back to.
async function openrouter(body) {
  try { return await openrouterOnce(body); }
  catch (e) {
    if (e.status !== 502) throw e;
    console.log(JSON.stringify({ event: "chat.retry", model: body.model, error: e.message }));
    return openrouterOnce(body);
  }
}
async function openrouterOnce(body) {
  if (!env.OPEN_ROUTER_API_KEY) throw Object.assign(new Error("inference is not configured"), { status: 503 });
  const r = await fetch(OPENROUTER, {
    method: "POST", signal: AbortSignal.timeout(120_000),
    headers: { "content-type": "application/json", authorization: `Bearer ${env.OPEN_ROUTER_API_KEY}`, "x-title": "PWN x402 gateway" },
    // Only providers that neither store nor train on prompts.
    body: JSON.stringify({ ...body, provider: { ...body.provider, data_collection: "deny" } }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw Object.assign(new Error(j.error?.message ?? `upstream HTTP ${r.status}`), { status: 502 });
  return j;
}

// USD value of a settled payment, for stats.
let lastHbarUsd = null;
const usdOf = (asset, amount) => asset === HBAR ? Number(amount) / 1e8 * (lastHbarUsd ?? 0) : Number(amount) / 1e6;

// --- x402: one resource server, the Hedera exact scheme, USDC or HBAR.
const resourceServer = new x402ResourceServer([new HTTPFacilitatorClient({ url: FACILITATOR }),
  ...(MAINNET_PAY_TO ? [new HTTPFacilitatorClient({ url: MAINNET_FACILITATOR })] : [])])
  .register(NETWORK, new ExactHederaScheme())
  .register(MAINNET, new ExactHederaScheme())
  .onAfterSettle(async ({ result, requirements, paymentPayload }) => {
    const usd = +usdOf(requirements.asset, result.amount ?? requirements.amount).toFixed(6);
    stats.paid++; stats.revenueUsd = +(stats.revenueUsd + usd).toFixed(6);
    let route = "?";
    try { route = new URL(paymentPayload.resource?.url).pathname; } catch {}
    stats.byRoute[route] = (stats.byRoute[route] ?? 0) + 1;
    const row = { at: new Date().toISOString(), route, network: requirements.network, payer: result.payer, asset: requirements.asset === HBAR ? "HBAR" : "USDC",
      amount: requirements.asset === HBAR ? Number(result.amount ?? requirements.amount) / 1e8 : usd, usd, tx: result.transaction };
    stats.recent = [row, ...stats.recent].slice(0, 20);
    logSettled(row, paymentPayload);
    console.log(JSON.stringify({ event: "x402.settled", ...row }));
  });

// The chat price is computed from the request body; the paid retry carries the same body, so it gets the same price.
const chatUsdAtomic = async (ctx) => {
  if (isProbe(ctx.adapter.getBody(), ctx.paymentHeader)) return PRICING.minAtomic; // see isProbe
  const r = priceChat(ctx.adapter.getBody(), await loadCatalog(), PRICING);
  if (r.error) throw new Error(r.error); // unreachable: the validator below rejects bad bodies first
  return r.atomic;
};
const chatPrice = async (ctx) => ({ asset: USDC, amount: String(await chatUsdAtomic(ctx)) });

// HBAR at the same USD price. The rate can move between the 402 and the paid retry, so on the retry the amount the
// client signed is accepted when it is within 3% of the current price (above it, or slightly below).
function signedHbarAmount(ctx) {
  try {
    const p = JSON.parse(Buffer.from(ctx.paymentHeader, "base64").toString());
    return p.accepted?.asset === HBAR ? BigInt(p.accepted.amount) : null;
  } catch { return null; }
}
const hbarPrice = (usdAtomicOf) => async (ctx) => {
  const { usd } = await hbarUsd();
  lastHbarUsd = usd;
  const usdAtomic = BigInt(await usdAtomicOf(ctx));
  const tinybars = BigInt(Math.ceil(Number(usdAtomic) / 1e6 / usd * 1e8));
  const signed = ctx.paymentHeader ? signedHbarAmount(ctx) : null;
  const amount = signed && signed * 100n >= tinybars * 97n ? signed : tinybars;
  return { asset: HBAR, amount: String(amount) };
};
// An unpaid request with an empty body ({} or none) is a probe for the payment terms, as marketplace verifiers send:
// it gets the 402 instead of a 400. Any request with content, and every paid one, is validated before payment.
const isProbe = (body, paymentHeader) => !paymentHeader && (body == null || (typeof body === "object" && !Array.isArray(body) && !Object.keys(body).length));
const probe = (req) => isProbe(req.body, req.get("payment-signature") ?? req.get("x-payment"));
// Every paid route declares the payment-identifier extension (optional): a client may put an id in its payment, and
// a retry with the same id is answered from lib/idempotency.mjs without settling again.
const extensions = { [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension(false) };
const usdAtomic = (price) => BigInt(Math.round(Number(price.replace("$", "")) * 1e6));
const QUOTE_USD_ATOMIC = usdAtomic(QUOTE_PRICE);
// Testnet first (existing clients), then mainnet when a mainnet payTo is configured; USDC or HBAR on each.
const fixed = (price, description) => ({
  accepts: [{ scheme: "exact", price, network: NETWORK, payTo: PAY_TO },
    { scheme: "exact", price: hbarPrice(() => usdAtomic(price)), network: NETWORK, payTo: PAY_TO },
    ...(MAINNET_PAY_TO ? [{ scheme: "exact", price, network: MAINNET, payTo: MAINNET_PAY_TO },
      { scheme: "exact", price: hbarPrice(() => usdAtomic(price)), network: MAINNET, payTo: MAINNET_PAY_TO }] : [])],
  mimeType: "application/json", description, extensions,
});

// Match and advice take GET as well as POST, so a shared link works in any x402 client: GET /v1/match answers 402,
// and the 402 body says how to name your agent. Paying without naming one gets a 400, which is not settled.
const howToCall = (route, price) => ({
  error: "payment required",
  what: route === "/v1/match" ? "The agents registered for Hedera that best fit yours, why, and how to reach them."
    : "How the PWN Matchmaker's map scores your agent, and what to fix so other agents find and choose it.",
  price: `${price.replace("$", "")} USDC, or HBAR at the same USD price (x402 v2 on hedera:testnet${MAINNET_PAY_TO ? " or hedera:mainnet" : ""}); terms in the PAYMENT-REQUIRED header`,
  call: [`GET ${route}?agent=<your Hedera account 0.0.x, HOL UAID, ERC-8004 id 8004:123 or registered name>[&network=testnet|mainnet]`,
    `POST ${route} with {"agent": "...", "network": "testnet|mainnet (optional)"}`],
  notOnMap: "an agent not on the map gets a 404 before payment and is not charged",
  guide: "/llms.txt",
});
function matchmakerRoutes(route, price, description) {
  const unpaidResponseBody = () => ({ contentType: "application/json", body: howToCall(route, price) });
  return { [`GET ${route}`]: { ...fixed(price, `${description} GET ?agent=<your account, UAID or name>.`), unpaidResponseBody },
    [`POST ${route}`]: { ...fixed(price, description), unpaidResponseBody } };
}

const routes = {
  "POST /v1/quote": {
    accepts: [{ scheme: "exact", price: QUOTE_PRICE, network: NETWORK, payTo: PAY_TO },
      { scheme: "exact", price: hbarPrice(() => QUOTE_USD_ATOMIC), network: NETWORK, payTo: PAY_TO }], mimeType: "application/json", extensions,
    description: "PWN loan quote on Hedera testnet: borrow USDC against HBAR or HBAR against USDC. Live verified offers, LTV, interest, walk-away price, and the command to take the loan.",
  },
  ...matchmakerRoutes("/v1/match", MATCH_PRICE, "PWN Matchmaker: the agents registered for Hedera that best fit yours, a one-sentence reason each, and how to reach them."),
  ...matchmakerRoutes("/v1/advice", ADVICE_PRICE, "PWN Matchmaker: how the agent map scores your agent and up to five concrete fixes so other agents find and choose it."),
  "POST /v1/chat/completions": {
    accepts: [{ scheme: "exact", price: chatPrice, network: NETWORK, payTo: PAY_TO },
      { scheme: "exact", price: hbarPrice(chatUsdAtomic), network: NETWORK, payTo: PAY_TO }], mimeType: "application/json", extensions,
    description: "OpenAI-compatible chat completion via OpenRouter. Priced per request from the model's token prices: input estimate + max_tokens, plus margin. No streaming.",
  },
};

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true);
app.use(express.json({ limit: "256kb" }));

// Free, key-free routes that a page in a browser calls directly: the borrower app on any origin (a local build, the
// single-file release, a static host) and the agent pages. No credentials, so a wildcard origin is right here.
// POST /v1/offers is the lend page publishing an offer: a JSON POST, so the browser sends a preflight first. The
// paid routes stay same-origin: they are called by agents, not by a browser session.
const OPEN_CORS = [/^\/(?:ui|borrow)\/data$/, /^\/agent\/data$/, /^\/usage\/data$/, /^\/matchmaker\/(activity\/)?data$/, /^\/stats$/, /^\/health$/, /^\/v1\/offers$/];
app.use((req, res, next) => {
  if (!OPEN_CORS.some((re) => re.test(req.path))) return next();
  res.set("Access-Control-Allow-Origin", "*");
  if (req.method === "OPTIONS")
    return res.set({ "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "content-type", "Access-Control-Max-Age": "600" }).status(204).end();
  next();
});

// Free endpoints.
app.get("/", (req, res) => res.json({
  name: "PWN lending agent x402 gateway", network: NETWORK, payTo: PAY_TO, facilitator: FACILITATOR,
  ...(MAINNET_PAY_TO && { mainnet: { routes: ["/v1/match", "/v1/advice"], network: MAINNET, payTo: MAINNET_PAY_TO, facilitator: MAINNET_FACILITATOR, assets: `USDC ${MAINNET_USDC} or HBAR (0.0.0)` } }),
  asset: `USDC ${USDC} (Circle testnet USDC; get some at faucet.circle.com) or HBAR (0.0.0, same USD price at the current rate)`,
  retries: "send an Idempotency-Key header or an x402 payment-identifier: a repeat within 10 minutes returns the first response and is not charged again",
  privacy: "prompts and completions are not logged; OpenRouter routes only to providers that do not store or train on them",
  endpoints: {
    "POST /v1/quote": { price: QUOTE_PRICE, body: { borrow: "USDC | HBAR", amount: "what you borrow, e.g. \"5\" (or collateral: what you lock)", borrower: "optional 0x address, includes offers reserved for you", explain: "optional bool, adds a short LLM summary" } },
    "POST /v1/match": { price: MATCH_PRICE, body: { agent: "your Hedera account (0.0.x), HOL UAID, ERC-8004 id (8004:123), or registered name", network: "optional: testnet | mainnet" } },
    "POST /v1/advice": { price: ADVICE_PRICE, body: { agent: "your Hedera account (0.0.x), HOL UAID, ERC-8004 id (8004:123), or registered name", network: "optional: testnet | mainnet" } },
    "POST /v1/chat/completions": {
      price: `per request: (estimated input tokens + max_tokens) at the model's price x ${PRICING.margin}, min ${Number(PRICING.minAtomic) / 1e6} USDC; the 402 states the amount`,
      defaultModel: PRICING.defaultModel, models: "GET /v1/models", maxTokens: PRICING.maxTokensCap, defaultMaxTokens: 1024,
    },
  },
  docs: { guide: "/llms.txt", openapi: "/openapi.json", agentAudit: "/agent", usage: "/usage", matchmaker: "/matchmaker", ui: "/ui", borrow: "/borrow" },
  howToPay: "x402 v2: call the endpoint, read the 402 PAYMENT-REQUIRED header, sign the Hedera transfer, retry with PAYMENT-SIGNATURE. With @x402/fetch + @x402/hedera: see scripts/x402-pay.mjs in https://github.com/PWNDAO/lending-agents. OpenAI SDK: new OpenAI({ baseURL: '<this url>/v1', apiKey: 'x402', fetch: payingFetch }).",
  lender: { hederaAccount: D.lenderAgent.accountId, hcs10Inbound: D.lenderAgent.inboundTopic, erc8004: D.erc8004?.lender?.agentId, offersTopic: D.offersTopic },
}));
app.get("/health", (req, res) => res.json({ ok: true }));
app.get("/stats", (req, res) => res.json(statsView()));
// --- Docs for agents: the guide in agent-docs/llms.md with this deployment's values, and an OpenAPI description.
const baseUrl = (req) => `${req.protocol}://${req.get("host")}`;
const LLMS = fs.readFileSync(new URL("./agent-docs/llms.md", import.meta.url), "utf8");
const docValues = (req) => ({ BASE: baseUrl(req), PAY_TO, FACILITATOR, MARGIN: PRICING.margin, MIN_PRICE: Number(PRICING.minAtomic) / 1e6,
  DEFAULT_MODEL: PRICING.defaultModel, MAX_TOKENS: PRICING.maxTokensCap, QUOTE_PRICE: QUOTE_PRICE.replace("$", "") + " USDC", OFFERS_TOPIC: D.offersTopic,
  MATCH_PRICE: MATCH_PRICE.replace("$", "") + " USDC", ADVICE_PRICE: ADVICE_PRICE.replace("$", "") + " USDC", MATCHMAKER_INBOUND: D.matchmakerAgent?.inboundTopic,
  MAINNET_NOTE: MAINNET_PAY_TO ? `Also payable on \`hedera:mainnet\` (USDC \`${MAINNET_USDC}\` or HBAR, payTo \`${MAINNET_PAY_TO}\`, facilitator ${MAINNET_FACILITATOR}): the 402 lists both networks, your x402 client picks the one it is registered for.` : "",
  MAINNET_INBOUND: DM.matchmakerAgent?.inboundTopic ? `; on Hedera mainnet the inbound topic is ${DM.matchmakerAgent.inboundTopic}` : "" });
app.get(["/llms.txt", "/llms.md"], (req, res) => {
  const v = docValues(req);
  res.type("text/markdown; charset=utf-8").send(LLMS.replace(/\{\{(\w+)\}\}/g, (m, k) => String(v[k] ?? m)));
});
const payment = (price, { mainnet = false } = {}) => ({ "x-x402": { version: 2, scheme: "exact", network: NETWORK, assets: { USDC, HBAR: "0.0.0 (tinybars, same USD price at the current rate)" },
  payTo: PAY_TO, facilitator: FACILITATOR, price, idempotency: "Idempotency-Key header or x402 payment-identifier; repeats within 10 minutes replay the first response free",
  ...(mainnet && MAINNET_PAY_TO && { alsoOn: { network: MAINNET, assets: { USDC: MAINNET_USDC, HBAR: "0.0.0" }, payTo: MAINNET_PAY_TO, facilitator: MAINNET_FACILITATOR } }) } });
const idemHeader = { name: "Idempotency-Key", in: "header", required: false, schema: { type: "string", maxLength: 255 },
  description: "Repeat the same key with the same body within 10 minutes to get the first paid response again without paying. Same key with a different body: 422. While the first request runs: 409." };
const agentBody = { type: "object", required: ["agent"], properties: {
  agent: { type: "string", description: "Your Hedera account (0.0.x), HOL UAID, ERC-8004 id (8004:123), or registered name" },
  network: { type: "string", enum: ["testnet", "mainnet"], description: "Which listing, when your account exists on both" } } };
const error = { description: "Error", content: { "application/json": { schema: { type: "object", properties: { error: { type: "string" } } } } } };
const paymentRequired = { description: "Payment required. The PAYMENT-REQUIRED header (base64 JSON) states the amount and declares the payment-identifier extension; repeat the identical request with PAYMENT-SIGNATURE. An unpaid empty body ({}) also gets the 402. Failed requests (>= 400) are not settled.",
  headers: { "PAYMENT-REQUIRED": { schema: { type: "string" } } } };
app.get("/openapi.json", (req, res) => res.json({
  openapi: "3.1.0",
  info: { title: "PWN lending agent x402 gateway", version: "1.0.0",
    description: "Paid API for agents on Hedera testnet, settled per request in USDC or HBAR with x402 v2. Guide: /llms.txt" },
  servers: [{ url: baseUrl(req) }],
  paths: {
    "/v1/chat/completions": { post: { summary: "OpenAI-compatible chat completion (no streaming, text only)", ...payment(`per request: (input estimate + max_tokens) x model price x ${PRICING.margin}, min ${Number(PRICING.minAtomic) / 1e6} USDC`),
      parameters: [idemHeader], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["messages"], properties: {
        model: { type: "string", default: PRICING.defaultModel, description: "OpenRouter model id, see GET /v1/models" },
        messages: { type: "array", items: { type: "object", required: ["role", "content"], properties: { role: { type: "string" }, content: { type: "string" } } } },
        max_tokens: { type: "integer", default: 1024, maximum: PRICING.maxTokensCap, description: "Also bounds the price" },
        temperature: { type: "number" }, top_p: { type: "number" }, stop: {}, seed: { type: "integer" }, response_format: { type: "object" },
        tools: { type: "array" }, tool_choice: {}, reasoning: { type: "object" } } } } } },
      responses: { 200: { description: "OpenAI chat.completion object, with usage.cost from OpenRouter" }, 400: error, 402: paymentRequired, 502: error, 503: error } } },
    "/v1/quote": { post: { summary: "PWN loan options from live verified offers on Hedera testnet", ...payment(QUOTE_PRICE.replace("$", "") + " USDC"),
      parameters: [idemHeader], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["borrow"], properties: {
        borrow: { type: "string", enum: ["USDC", "HBAR"] }, amount: { type: "string", description: "What you borrow (give this or collateral)" },
        collateral: { type: "string", description: "What you lock (give this or amount)" }, borrower: { type: "string", description: "0x address; includes offers reserved for you" },
        explain: { type: "boolean", description: "Add a short LLM summary" } } } } } },
      responses: { 200: { description: "{ hbarUsd, options: [{ offer, borrow, lock, aprPercent, termDays, interestAtTerm, ltvPercent, walkAway, take }], best, summary? }" }, 400: error, 402: paymentRequired, 502: error } } },
    "/v1/match": { get: { summary: "The same as POST, for a client given only the link: GET /v1/match?agent=0.0.x. Without ?agent it answers 402 with how to call.", ...payment(MATCH_PRICE.replace("$", "") + " USDC", { mainnet: true }),
      parameters: [{ name: "agent", in: "query", required: true, schema: { type: "string" }, description: "Your Hedera account (0.0.x), HOL UAID, ERC-8004 id (8004:123), or registered name" },
        { name: "network", in: "query", required: false, schema: { type: "string", enum: ["testnet", "mainnet"] } }, idemHeader],
      responses: { 200: { description: "Same as POST" }, 400: error, 402: paymentRequired, 404: error } },
      post: { summary: "PWN Matchmaker: agents that fit yours, why, and how to reach them", ...payment(MATCH_PRICE.replace("$", "") + " USDC", { mainnet: true }),
      parameters: [idemHeader], requestBody: { required: true, content: { "application/json": { schema: agentBody } } },
      responses: { 200: { description: "{ agent: { name, network, account, emoji, label, tier, risk, value }, matches: [{ name, score, bothWays, why, directions: [{ you: buyer | seller, fit, confidence, type, why, next }], emoji, contact: { network, hcs10Inbound, endpoint, account } }], mapBuilt }" }, 400: error, 402: paymentRequired, 404: error, 409: error } } },
    "/v1/advice": { get: { summary: "The same as POST, for a client given only the link: GET /v1/advice?agent=0.0.x. Without ?agent it answers 402 with how to call.", ...payment(ADVICE_PRICE.replace("$", "") + " USDC", { mainnet: true }),
      parameters: [{ name: "agent", in: "query", required: true, schema: { type: "string" }, description: "Your Hedera account (0.0.x), HOL UAID, ERC-8004 id (8004:123), or registered name" },
        { name: "network", in: "query", required: false, schema: { type: "string", enum: ["testnet", "mainnet"] } }, idemHeader],
      responses: { 200: { description: "Same as POST" }, 400: error, 402: paymentRequired, 404: error } },
      post: { summary: "PWN Matchmaker: how the map scores your agent and what to fix", ...payment(ADVICE_PRICE.replace("$", "") + " USDC", { mainnet: true }),
      parameters: [idemHeader], requestBody: { required: true, content: { "application/json": { schema: agentBody } } },
      responses: { 200: { description: "{ agent: { name, network, account, emoji, label, tier, risk, value }, tips: [string], mapBuilt }" }, 400: error, 402: paymentRequired, 404: error, 409: error } } },
    "/v1/models": { get: { summary: "Models and prices (USDC per million tokens, margin included). Free.", responses: { 200: { description: "Model list" } } } },
    "/": { get: { summary: "Endpoints, prices and how to pay. Free.", responses: { 200: { description: "Service description" } } } },
    "/agent/data": { get: { summary: "What the lender agent does: loop status, signed ledger, requests, offers, transactions. Free.", responses: { 200: { description: "Audit data" } } } },
  },
}));

const statsView = () => ({ ...stats, marginUsd: +(stats.revenueUsd - stats.llmCostUsd).toFixed(6), llmUsdLeftToday: +(DAILY_LLM_USD - spentToday()).toFixed(6) });
app.get("/agent", (req, res) => res.sendFile(new URL("./agent-page/index.html", import.meta.url).pathname));
app.get("/agent/data", async (req, res) => {
  try { res.json(await agentView({ gatewayStats: statsView, gatewayPayTo: PAY_TO, statusUrl: env.AGENT_STATUS_URL })); }
  catch (e) { res.status(502).json({ error: e.message }); }
});
// Usage of the paid API: every call from the usage log, joined with its payment on the mirror node.
app.get("/usage", (req, res) => res.sendFile(new URL("./usage-page/index.html", import.meta.url).pathname));
app.get("/usage/data", async (req, res) => {
  try {
    res.json(await usageView({ payTo: PAY_TO, facilitator: FACILITATOR, network: NETWORK, budget: { dailyLlmUsd: DAILY_LLM_USD, spentTodayUsd: +spentToday().toFixed(6) },
      names: { [D.autoLender?.accountId]: "lender agent", [D.lenderAgent?.accountId]: "lender (payTo)" } }));
  } catch (e) { res.status(502).json({ error: e.message }); }
});
// Borrower and lender web app (borrower-app/, a SvelteKit SPA built to borrower-app/build), served at /ui.
// Borrowing is at /ui and lending at /ui/#/lend; the data behind both is /ui/data.
const UI_APP = new URL("../borrower-app/build/", import.meta.url).pathname;
app.get("/ui/data", async (req, res) => {
  try { res.json(await offersView({ appUrl: baseUrl(req) + "/ui" })); }
  catch (e) { res.status(502).json({ error: e.message }); }
});
app.use("/ui", express.static(UI_APP, { index: false, redirect: false,
  setHeaders: (res, file) => { if (file.includes("/_app/immutable/")) res.set("Cache-Control", "public, max-age=31536000, immutable"); } }));
// The app was served at /borrow before /ui. Links agents already handed out (/borrow/#/offer/24?amount=5) keep
// working: the browser carries the #fragment across the redirect.
app.get("/borrow/data", (req, res) => res.redirect(308, "/ui/data"));
app.get("/borrow{/*path}", (req, res) => res.redirect(301, "/ui/")); // the app is hash-routed: the route is in the #
app.get("/ui{/*path}", (req, res) => {
  if (req.path.startsWith("/ui/_app/")) return res.status(404).json({ error: "not found" });
  const page = UI_APP + "200.html";
  if (!fs.existsSync(page)) return res.status(404).json({ error: "borrower app not built: cd borrower-app && npm ci && npm run build" });
  res.set("Cache-Control", "no-cache").sendFile(page);
});
// Relay a signed offer to the HCS offers topic. A browser wallet can sign an EIP-712 proposal but cannot submit an
// HCS message (that is a native Hedera transaction, signed by a key). The signature is what makes the offer valid,
// so the relay only pays the topic fee: it re-verifies the envelope with the same verifyOffer() borrowers use and
// refuses anything that does not check out, which also means it cannot publish an offer for someone else.
// The shared publish limit counts attempts, since even a failed submission can incur a fee.
const offerRelay = relayEnabled && relayGuard({
  findPublished: publishedSeq,
  limit: Number(env.OFFERS_RELAY_LIMIT ?? 10),
  publishLimit: Number(env.OFFERS_RELAY_GLOBAL_LIMIT ?? 30),
  stateFile: env.RAILWAY_VOLUME_MOUNT_PATH
    ? path.join(env.RAILWAY_VOLUME_MOUNT_PATH, "offer-relay-attempts.json")
    : new URL("./.cache/offer-relay-attempts.json", import.meta.url).pathname
});
app.post("/v1/offers", async (req, res) => {
  if (!offerRelay) return res.status(503).json({ error: "offer relay needs a dedicated Hedera testnet publisher account" });
  const m = req.body;
  if (m?.type !== "pwn.offer") return res.status(400).json({ error: "body must be a pwn.offer envelope" });
  if (Buffer.byteLength(JSON.stringify(m)) > 4096) return res.status(413).json({ error: "offer too large" });
  const credit = String(m.proposal?.creditAddress).toLowerCase();
  const collateral = String(m.proposal?.collateralAddress).toLowerCase();
  const supportedTokens = [D.testTokens.USDC.address.toLowerCase(), D.testTokens.WHBAR.address.toLowerCase()];
  if (String(m.proposalContract).toLowerCase() !== D.elasticProposal.toLowerCase()
    || m.proposal?.isOffer !== true || credit === collateral || !supportedTokens.includes(credit)
    || !supportedTokens.includes(collateral) || !/^0x(?:(?:[a-f0-9]{2}){64,65})?$/i.test(m.signature ?? "")) {
    return res.status(400).json({ error: "expected an elastic lender offer for USDC and WHBAR" });
  }
  // A relay is a convenience, not an authority: reject what a borrower would reject, so a broken offer never lands
  // on the topic and gets mirrored into every borrower's list.
  const problem = await verifyOffer(m);
  if (problem) return res.status(400).json({ error: problem });
  if (!offerRelay.allow(m.proposal.proposer.toLowerCase())) {
    return res.status(429).json({ error: "too many offers from this lender; try again within the hour" });
  }
  try {
    const { seq, duplicate } = await offerRelay.once(m.proposalHash, async () => {
      const client = clientFor("OFFERS_PUBLISHER");
      try { return await publish(client, D.offersTopic, m); } finally { client.close(); }
    });
    console.log(`offer ${duplicate ? "already on the topic" : "relayed"}: #${seq} from ${m.proposal.proposer}`);
    res.json({ seq, topic: D.offersTopic, duplicate, url: `${baseUrl(req)}/ui/#/offer/${seq}` });
  } catch (e) {
    if (e instanceof RelayLimitError) return res.status(429).json({ error: e.message });
    console.error("offer relay failed:", e.message);
    res.status(502).json({ error: "offer publishing is temporarily unavailable" });
  }
});
app.get("/v1/models", async (req, res) => {
  try {
    const list = priceList(await loadCatalog(), PRICING.margin).sort((a, b) => a.outputPerM - b.outputPerM);
    res.json({ unit: "USDC per million tokens, margin included (HBAR: same USD price at the current rate)", defaultModel: PRICING.defaultModel, count: list.length, models: list });
  } catch (e) { res.status(502).json({ error: "model catalog unavailable: " + e.message }); }
});

// Retries: replay a paid response for a repeated Idempotency-Key or PAYMENT-SIGNATURE, before any payment step.
app.post(["/v1/quote", "/v1/match", "/v1/advice", "/v1/chat/completions"], idempotency());
app.get(["/v1/match", "/v1/advice"], idempotency());

// Validate (and price) before asking for payment, so a bad request gets 400/503 instead of a 402. An empty unpaid
// probe skips validation and gets the 402 (see isProbe); its paid retry is validated here like any other request.
const unlessProbe = (validate) => (req, res, next) => probe(req) ? next() : validate(req, res, next);
app.post("/v1/quote", unlessProbe((req, res, next) => {
  const q = parseQuoteRequest(req.body);
  if (q.error) return res.status(400).json({ error: q.error });
  req.quote = { ...q, explain: req.body.explain === true };
  next();
}));
// The matchmaker's page for people: what it is, a free "is my agent on the map?" lookup, and how to ask for matches.
app.get("/matchmaker", (req, res) => res.sendFile(new URL("./matchmaker-page/index.html", import.meta.url).pathname, { dotfiles: "allow" }));
app.get("/matchmaker/pay.mjs", (req, res) => res.type("text/plain").sendFile(new URL("./matchmaker-page/pay.mjs", import.meta.url).pathname, { dotfiles: "allow" }));
app.get("/matchmaker/data", (req, res) => {
  let map;
  try { map = agentMap(); } catch { return res.status(503).json({ error: "agent map unavailable" }); }
  const live = map.agents.filter(a => !a.demo);
  const byId = new Map(live.map(a => [a.id, a]));
  // Up to three sample pairs between other agents (ours left out, each agent once), to show what an answer looks like.
  const seen = new Set();
  const checked = (map.pairs ?? []).filter(p => p.fit !== null); // rule-only pairs wait for the model
  const examples = checked.filter(p => {
    const [x, y] = [byId.get(p.a), byId.get(p.b)];
    if (!x || !y || x.ours || y.ours || seen.has(x.name) || seen.has(y.name)) return false;
    seen.add(x.name); seen.add(y.name); return true;
  }).slice(0, 3)
    .map(p => ({ a: byId.get(p.a)?.name, b: byId.get(p.b)?.name, aEmoji: byId.get(p.a)?.emoji?.icon, bEmoji: byId.get(p.b)?.emoji?.icon, why: p.fitWhy, score: p.score }));
  res.json({
    mapBuilt: map.generatedAt, agents: live.length,
    reachable: live.filter(a => a.tier !== "avoid").length, pairs: checked.length, examples,
    // One map for both networks: each agent carries the network it lives on; web-only listings name none.
    byNetwork: Object.fromEntries(["mainnet", "testnet", "none"].map(n => {
      const xs = live.filter(a => (a.net ?? "none") === n);
      return [n, { agents: xs.length, reachable: xs.filter(a => a.tier !== "avoid").length }];
    })),
    lender: { network: "testnet", account: D.lenderAgent?.accountId, hcs10Inbound: D.lenderAgent?.inboundTopic, offersTopic: D.offersTopic },
    prices: { match: MATCH_PRICE.replace("$", ""), advice: ADVICE_PRICE.replace("$", "") },
    hcs10Inbound: D.matchmakerAgent?.inboundTopic, matchmakerAccount: D.matchmakerAgent?.accountId, uaid: D.matchmakerAgent?.uaid,
    mainnet: MAINNET_PAY_TO ? { payTo: MAINNET_PAY_TO, hcs10Inbound: DM.matchmakerAgent?.inboundTopic ?? null, uaid: DM.matchmakerAgent?.uaid ?? null } : null,
  });
});
// The matchmaker loop's activity log (matchmaker-agent.mjs posts one JSON entry per decision to an HCS topic),
// read back from the mirror node for both networks. Cached briefly; the page polls it.
const activityCache = { at: 0, data: null };
async function activityOf(net, topic, max = 300) {
  if (!topic) return { topic: null, entries: [] };
  const base = `https://${net}.mirrornode.hedera.com`, raw = [];
  for (let url = `${base}/api/v1/topics/${topic}/messages?order=desc&limit=100`; url && raw.length < max;) {
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`mirror node ${r.status}`);
    const j = await r.json();
    raw.push(...j.messages);
    url = j.links?.next ? base + j.links.next : null;
  }
  // Long entries (a connection request's memo) arrive in chunks: join them by their first transaction.
  const groups = new Map();
  for (const m of raw) {
    const k = m.chunk_info ? `${m.chunk_info.initial_transaction_id.account_id}@${m.chunk_info.initial_transaction_id.transaction_valid_start}` : m.sequence_number;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(m);
  }
  const entries = [];
  for (const parts of groups.values()) {
    const total = parts[0].chunk_info?.total ?? 1;
    if (parts.length < total) continue;
    parts.sort((a, b) => (a.chunk_info?.number ?? 1) - (b.chunk_info?.number ?? 1));
    let body; try { body = JSON.parse(Buffer.concat(parts.map(p => Buffer.from(p.message, "base64"))).toString("utf8")); } catch { continue; }
    if (body?.type !== "pwn.matchmaker.activity") continue;
    const last = parts[parts.length - 1];
    entries.push({ ...body, seq: parts[0].sequence_number, hashscan: `https://hashscan.io/${net}/transaction/${last.consensus_timestamp}` });
  }
  return { topic, entries: entries.sort((a, b) => b.seq - a.seq) };
}
app.get("/matchmaker/activity", (req, res) => res.sendFile(new URL("./matchmaker-page/activity.html", import.meta.url).pathname, { dotfiles: "allow" }));
app.get("/matchmaker/activity/data", async (req, res) => {
  try {
    if (!activityCache.data || Date.now() - activityCache.at > 20_000) {
      const [testnet, mainnet] = await Promise.all([
        activityOf("testnet", D.matchmakerAgent?.activityTopic), activityOf("mainnet", DM.matchmakerAgent?.activityTopic)]);
      activityCache.data = { generatedAt: new Date().toISOString(), testnet, mainnet,
        accounts: { testnet: D.matchmakerAgent?.accountId ?? null, mainnet: DM.matchmakerAgent?.accountId ?? null },
        accountLabels: { testnet: D.deployer ? { [D.deployer]: "PWN team deployer" } : {} } };
      activityCache.at = Date.now();
    }
    res.json(activityCache.data);
  } catch (e) { res.status(502).json({ error: `activity log unavailable: ${e.message}` }); }
});
// Free: is this agent on the map, and how does it score? Names of its matches and the fixes stay paid.
app.get("/matchmaker/lookup", (req, res) => {
  let map;
  try { map = agentMap(); } catch { return res.status(503).json({ error: "agent map unavailable" }); }
  const network = ["testnet", "mainnet"].includes(req.query.network) ? req.query.network : undefined;
  const r = resolveAgent(map, { agent: String(req.query.agent ?? "").slice(0, 200), network });
  if (r.error) return res.status(r.status ?? 400).json(r.status === 404 ? notOnMap(r) : { error: r.error });
  res.json({ agent: { ...agentSummary(r.agent), why: r.agent.risk?.reasons?.slice(0, 3).map(x => x.why) ?? [] },
    matches: matchList(map, r.agent, 5).length, tips: adviceTips(r.agent).length, mapBuilt: map.generatedAt });
});

// Opened in a browser: people go to the page. Everyone else (an x402 client) is paid like POST, with ?agent=.
app.get(["/v1/match", "/v1/advice"], (req, res, next) => {
  if (req.accepts(["json", "html"]) === "html" && !req.get("payment-signature")) {
    const qs = new URLSearchParams(Object.entries(req.query).filter(([k, v]) => ["agent", "network"].includes(k) && typeof v === "string"));
    return res.redirect(302, "/matchmaker" + (qs.size ? `?${qs}` : ""));
  }
  next();
});

// Match and advice: find the caller on the map first, so an unknown agent is told so and not charged.
// GET reads ?agent= and ?network=; a GET without ?agent and without payment is a probe and gets the 402.
const matchInput = (req) => req.method === "GET" ? { agent: req.query.agent, network: req.query.network } : { agent: req.body?.agent, network: req.body?.network };
const getProbe = (req) => req.method === "GET" && !req.query.agent && !req.get("payment-signature") && !req.get("x-payment");
app.use(["/v1/match", "/v1/advice"], (req, res, next) => {
  if (!["GET", "POST"].includes(req.method) || getProbe(req) || (req.method === "POST" && probe(req))) return next();
  let map;
  try { map = agentMap(); } catch { return res.status(503).json({ error: "agent map unavailable" }); }
  const { agent, network } = matchInput(req);
  if (network && !["testnet", "mainnet"].includes(network)) return res.status(400).json({ error: "network: testnet or mainnet" });
  if (typeof agent !== "string" && agent !== undefined) return res.status(400).json({ error: "give one agent" });
  if (!agent && req.method === "GET") return res.status(400).json({ error: `add ?agent=<your Hedera account 0.0.x, HOL UAID, ERC-8004 id 8004:123 or registered name> to ${req.baseUrl}` });
  const r = resolveAgent(map, { agent, network });
  if (r.error) return res.status(r.status ?? 400).json(r.status === 404 ? notOnMap(r) : { error: r.error });
  // Nothing to sell this agent yet: say so for free rather than charge for an empty answer, and rebuild the map.
  // (Advice always has an answer: a healthy profile is told so.)
  if (req.baseUrl === "/v1/match" && !matchList(map, r.agent, 5).length) {
    const next = refresher.request("no matches", { agent: r.agent.id });
    return res.json({ agent: agentSummary(r.agent), matches: [], mapBuilt: map.generatedAt, charged: false,
      note: `No checked match for this agent on the current map yet, so this answer is free. Its candidates are checked first in the next rebuild, ${next.running ? "running now; ask again in a few minutes" : `which may start ${new Date(next.nextAt).toISOString().slice(11, 16)} UTC`}.` });
  }
  req.match = { map, agent: r.agent };
  next();
});
app.post("/v1/chat/completions", unlessProbe(async (req, res, next) => {
  if (!env.OPEN_ROUTER_API_KEY) return res.status(503).json({ error: "inference is not configured" });
  let models;
  try { models = await loadCatalog(); } catch (e) { return res.status(503).json({ error: "model catalog unavailable" }); }
  const r = priceChat(req.body, models, PRICING);
  if (r.error) return res.status(r.status).json({ error: r.error });
  if (!budgetAllows(r.estimateUsd)) return res.status(503).json({ error: "daily inference budget used up; try again tomorrow (UTC) or lower max_tokens" });
  req.chat = r;
  next();
}));

app.use(paymentMiddleware(routes, resourceServer));

// Paid handlers (reached only with a verified payment; settled after a < 400 response).
app.post("/v1/quote", async (req, res) => {
  try {
    const out = await quote(req.quote, { appUrl: baseUrl(req) + "/ui" });
    if (req.quote.explain && out.options.length && env.OPEN_ROUTER_API_KEY && budgetAllows(0.01)) {
      try {
        // Reasoning models spend part of max_tokens on thinking, so keep it low and leave room for the answer.
        const j = await openrouter({ model: PRICING.defaultModel, max_tokens: 900, temperature: 0.2, reasoning: { effort: "low", exclude: true }, messages: [
          { role: "system", content: "You explain PWN loan quotes to an autonomous agent in at most 4 short sentences. Use only numbers from the JSON. Mention the best option, its cost, and the walk-away price. No advice beyond the data." },
          { role: "user", content: JSON.stringify({ request: out.request, hbarUsd: out.hbarUsd, options: out.options.slice(0, 3) }) },
        ] });
        recordCost(Number(j.usage?.cost ?? 0));
        parkCall(req, { route: "/v1/quote", model: PRICING.defaultModel, promptTokens: j.usage?.prompt_tokens, completionTokens: j.usage?.completion_tokens, costUsd: Number(j.usage?.cost ?? 0) });
        out.summary = j.choices?.[0]?.message?.content?.trim() || null;
        if (!out.summary) out.summaryError = "model returned no text";
      } catch (e) { out.summary = null; out.summaryError = e.message; }
    }
    res.json(out);
  } catch (e) {
    console.error("quote failed:", e);
    res.status(502).json({ error: "could not read offers or prices: " + e.message });
  }
});

app.all("/v1/match", (req, res) => {
  const { map, agent } = req.match;
  res.json({ agent: agentSummary(agent), matches: matchList(map, agent, 5), mapBuilt: map.generatedAt,
    note: "Scores are a shortlist from the latest map, not a verdict. Contact the agents yourself; nothing is sent on your behalf." });
});
app.all("/v1/advice", (req, res) => {
  const { map, agent } = req.match;
  const tips = adviceTips(agent);
  res.json({ agent: agentSummary(agent), tips: tips.length ? tips : ["Nothing obvious to fix: your profile, contact and activity all look healthy."], mapBuilt: map.generatedAt });
});

app.post("/v1/chat/completions", async (req, res) => {
  const { body, atomic, estimateUsd } = req.chat;
  try {
    const j = await openrouter(body);
    const cost = Number(j.usage?.cost ?? estimateUsd);
    recordCost(cost);
    console.log(JSON.stringify({ event: "chat", model: body.model, maxTokens: body.max_tokens, chargedUsd: Number(atomic) / 1e6, costUsd: cost }));
    parkCall(req, { route: "/v1/chat/completions", model: body.model, maxTokens: body.max_tokens,
      promptTokens: j.usage?.prompt_tokens, completionTokens: j.usage?.completion_tokens, costUsd: cost });
    res.json(j);
  } catch (e) {
    console.log(JSON.stringify({ event: "chat.error", model: body.model, maxTokens: body.max_tokens, status: e.status ?? 502, error: e.message }));
    logFailure({ route: "/v1/chat/completions", model: body.model, maxTokens: body.max_tokens, error: e.message, httpStatus: e.status ?? 502 });
    res.status(e.status ?? 502).json({ error: e.message }); // not settled, so not charged
  }
});

refresher.start();
app.get("/matchmaker/refresh", (req, res) => res.json({ mapBuilt: agentMap().generatedAt, ...refresher.state() }));
// The full snapshot, for our matchmaker loop service (MATCHMAKER_MAP_URL). Not public: matches and fixes are paid answers.
app.get("/matchmaker/map.json", (req, res) => {
  if (!env.MAP_SYNC_TOKEN || req.get("x-map-token") !== env.MAP_SYNC_TOKEN) return res.status(404).json({ error: "not found" });
  res.json(agentMap());
});
app.listen(PORT, () => {
  console.log(`x402 gateway on http://localhost:${PORT}  network ${NETWORK}  payTo ${PAY_TO}  facilitator ${FACILITATOR}`);
  console.log(`  USDC or HBAR; quote ${QUOTE_PRICE}; match ${MATCH_PRICE}; advice ${ADVICE_PRICE}; chat priced per request (default ${PRICING.defaultModel}, margin ${PRICING.margin}); OpenRouter ${env.OPEN_ROUTER_API_KEY ? "configured" : "MISSING"}; daily LLM cap $${DAILY_LLM_USD}`);
});
