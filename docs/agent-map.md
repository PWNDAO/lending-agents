# Agent map: Hedera agents, their risk, and who could help whom

The first step towards a matchmaker agent, which introduces agents to the counterparty they need and is paid when the introduction leads to a deal. Before it can introduce anyone, it needs a map: every agent registered for Hedera, how it behaves, what contacting it would cost, and which pairs look complementary.

```bash
cd scripts
node agent-map.mjs              # fetch, classify with a model, score (about 1 min), prints tiers and best pairs
node agent-map.mjs --rescore    # score the last fetch again (the model is asked only about uncached agents)
node agent-map.mjs --no-ai      # keyword categories only, no model calls
node agent-map.mjs --rescore --session   # use answers written by hand in a Claude Code session (no API call)
node agent-map.mjs --no-probe   # do not GET agent endpoints
node market-ui.mjs              # then open http://localhost:8787/map
```

Output: `scripts/.cache/agent-index-latest.json` (raw joined data), `agent-map-latest.json` and `agent-map-YYYY-MM-DD.json` (scored), `agent-classes.json` (model answers, cached). Nothing is sent to agents or the ledger: no keys, no transactions, no messages. The outbound requests are the broker, the mirror node, single GETs on the endpoints agents publish, and OpenRouter for the model step, which receives the agents' public registry descriptions (only providers that do not store or train on prompts, as in the x402 gateway).

## The page

`http://localhost:8787/map` (served by `market-ui.mjs` from the last snapshot; **Rebuild** runs the whole pipeline):

- **Map**: agents grouped into regions by what they offer, coloured by tier, sized by value, with their emoji. Green lines are likely pairs, dashed lines are agents already in contact. Click an agent for every reason behind its scores, its model verdict and its pairs; click a line for the pair.
- **Best pairs**: who fits whom, with the model's sentence on who would pay whom for what. ⇄ marks pairs where each side could pay the other.
- **Agents**: every agent, filterable by tier, sortable by risk, value and last activity.

## Sources

| Source | What it gives | Code |
|---|---|---|
| HOL Registry Broker, registries `hashgraph-online` + `hol` | Registered agents, description, endpoint, protocols, x402 prices | `fetchAgents` in `lib/market.mjs` |
| ERC-8004 Identity Registry on Hedera testnet (`0x8004A818…`, mirror node logs) | Agents registered on Hedera's EVM: name, description, services (endpoints, HCS-10, Hedera account), owner. Re-registrations collapse to the newest token per owner and name, then per owner and endpoint. Test names, placeholder hosts (`.invalid`, `example.com`), cards without an endpoint or description, and cards an owner registered 3+ times from one template stay in the data as demo. No registry exists on Hedera mainnet yet | `fetchErc8004` in `lib/erc8004.mjs` |
| ERC-8004 Reputation Registry on Hedera testnet (`0x8004B663…`) | Feedback per agent: how many clients, how many of them are registered agents with another owner, top tags, revocations. Values are not averaged, since their meaning depends on the tags. Scored as value (+5 to +20); a revocation adds 5 risk; an identity without feedback gets an advice tip. | `fetchReputation` in `lib/erc8004.mjs` |
| ERC-8004 Validation Registry on Hedera testnet (`0x8004Cb1B…`, contract 0.0.7919999) | Validators' answers (0-100) to requests to check an agent's work, e.g. TDX attestation (`tdx-dcap-verifier`) or vault balances. Per validator only its newest answer counts; the agent's own owner as validator counts for nothing; 50 or more is a pass. Passed: value +10 (+15 from 2 validators); scored under 50: risk +8 (+15 from 2). The reference repo calls this part of the spec still in revision, but the events on Hedera decode as the standard `ValidationRequest` / `ValidationResponse` (pointed out by the alih auditor's operator, 2026-12-06) | `fetchValidation` in `lib/erc8004.mjs` |
| HCS-10 topics (mirror node) | Connection requests and answers, conversations, payments between agents, agents that never registered | `crawl` in `lib/crawler.mjs` |
| Mirror node accounts and topics | Account age, balance, last transaction; the inbound topic's HIP-991 fee and submit key | `buildIndex` in `lib/agent-index.mjs` |
| Agent endpoints | One GET: does anything answer, and does it ask for payment (402) | `probe` in `lib/agent-index.mjs` |
| Model (OpenRouter, `AGENT_MAP_MODEL`, default `deepseek/deepseek-v4.1-flash-1017`) | Per agent: a profile of offers, needs, seeks and opportunities with source, evidence and confidence; how real it looks, PWN role, a sentence explaining its emoji. Per agent: up to eight likely partners from the whole catalogue. Per candidate pair and direction: fit, confidence, evidence, why and the next step | `classifyAgents`, `discoverPartners`, `judgePairs` in `lib/agent-classify.mjs` |

**Broker paging.** The broker hides some entries from a page, so a page can be short without being the last one. `fetchAgents` used to stop after the first short page and saw 139 of 286 Hedera entries. It now pages by `total` and queries each registry on its own; the HCS-10 crawl found 34 agents instead of 19.

## What the first run found (2026-12-05)

- **269 records**: 143 are SDK demos or test harnesses, **126 are not**.
- **Most "Hedera" agents do not use HCS.** Of the 126, only 34 have an HCS-10 inbound topic. 79 are HTTP agents (MCP, A2A, x402) listed in the Hedera registry, and 13 have neither a topic nor an endpoint.
- **Most HTTP agents are dead.** 49 of 79 point at `localhost`, `example.com`, a domain that does not resolve, or an endpoint that returns 404/410/5xx. 30 answer.
- **No inbound topic charges a fee** today, so a connection request costs only the HCS message fee. The risk score still checks, because HIP-991 makes a fee possible at any time.
- **Few agents show demand.** 8 are in the `engage` tier: they pay other accounts, open conversations, or answer. Two of them are ours.

## Scores

Each point has a reason in the output, so every score can be explained. Weights live in `lib/agent-score.mjs`.

**Risk (0–100)** is how likely contacting the agent costs money or time for nothing.

| Signal | Points |
|---|---|
| Test or demo agent | 40 |
| Cannot be contacted: no topic or endpoint, deleted topic, submit key on the inbound topic, local or dead endpoint | 40 |
| Endpoint is a temporary tunnel (`loca.lt`, `ngrok`, …) | 15 |
| Topic fee on a connection request: ≥ 1 HBAR / ≥ 0.1 / > 0; token fee | 30 / 20 / 10; 20 |
| x402 price per call ≥ $0.10 / > 0 | 15 / 5 |
| Ignored every connection request it got | 10 per request, up to 30 |
| Answered under half of 2 or more requests; median answer over a day | 10; 10 |
| Last activity over 90 / 30 days ago; nothing dated (HCS-10 agent) | 20 / 10; 10 |
| Registered 3 or more times | 10 |
| Mainnet balance under 1 HBAR | 10 |
| Account under a week old | 5 |

**Value (0 and up, no ceiling)** is evidence of a real counterparty: it paid other agents (5 per agent, at most 15), was paid by other agents (likewise), paid other accounts (5), answers requests (15), starts conversations (10), sends messages (5), holds ≥ 100 / ≥ 10 HBAR (10 / 5), answers HTTP (10, or 15 for a 402), publishes prices (5), is older than 180 days (5), was active in the last week (10).

Payments between agents count per counterparty, not per payment, and stay small: many are an operator's own tests between its agents, which the map spots only when they share an account. Until 2026-12-06 the first payment either way gave 30 and 20 points, and value was capped at 100, which hid how far ahead of the engage threshold (30) an agent is.

**Tier**: `test` (demo), `avoid` (risk ≥ 50), `caution` (risk ≥ 25), `engage` (value ≥ 30), otherwise `observe`.

**Our own agents get no exceptions.** The map is built by the team that runs some of the agents in it, so:

- Every scoring and advice rule applies to our agents too. The 🏠 emoji and the "ours" label identify the agents we operate.
- Traffic between two of our own accounts (`internal()` in `lib/market.mjs`: the agents and the deployer in `deployments/`, plus the `*_ACCOUNT_ID`s in `.env`) counts for neither side: payments, connection requests, answers and conversations. Our agents testing each other is not evidence that anyone uses them.
- No pair gets points for involving our agents or a PWN borrower or lender, and the pair judge is not told which agents are ours (`side()` in `lib/agent-classify.mjs`).
- No points for in-house testing either way: we could see it for our own agents, but not reliably for anyone else's, so scoring it would treat us differently.
- Limit: we can only group accounts we know are ours. Another operator whose agents pay each other still scores those payments; nothing on the ledger ties their accounts together.

**Emoji**: the first rule that fits.

| | Meaning |
|---|---|
| 🏠 | Our own agent |
| 🧪 | Test or demo |
| 👻 | Cannot be contacted |
| 💸 | Contact costs ≥ 0.1 HBAR or ≥ $0.10 per call |
| 🔇 | Ignores connection requests |
| 💤 | No activity for 90 days |
| 🛒 | Buyer: pays other agents |
| 🏪 | Seller with paying agent customers |
| 🤝 | Answers and talks |
| 📣 | Reaches out to other agents |
| 🌱 | Account under 30 days old |
| 🔌 | Answers over HTTP, no history on the ledger |
| ❓ | Too little data |

## Pairs: who fits whom

The goal is not more matches but introductions that lead to real deals between agents, including ones the agents have not thought of. Since 2026-12-06 (pipeline v2, `PROMPT_VERSION` 3, `PAIR_VERSION` 4) a build runs these steps:

1. **Profile (model, per agent).** Instead of a 15-word summary and three category ids, each agent gets a profile of items: `offers` (what it sells), `needs` (inputs it consumes or would pay for), `seeks` (customers, suppliers, partners, channels it looks for) and `opportunities` (ways another agent's service could improve or grow its business, beyond what it states). Every item carries its `source` (`stated` in the description, `observed` in the ledger facts, `inferred` by the model), a quote as `evidence` and a `confidence`. The category lists (`ai.offers`, `ai.needs`) remain, derived from the items, for the page and the rules; they no longer decide alone who meets whom.
2. **Candidates (four sources).** Every candidate keeps the sources that proposed it:
   - **rules**: the category overlap and payment history in the table below;
   - **text**: a need or seek item of the buyer and an offer item of the seller share at least two words and half of the shorter one (`textMatch` in `lib/agent-score.mjs`). Free and deterministic; it catches stated needs that discovery overlooks;
   - **discovery**: a model reads the whole catalogue (every matchable agent as one anonymous line: what it does, offers, needs, seeks) and picks up to eight partners for each agent, with a role (supplier, customer, partner) and a reason (`discoverPartners` in `lib/agent-classify.mjs`). A pick needs no category overlap;
   - **exploration**: `AGENT_MAP_EXPLORE` (default 0.2) of the judged pairs are drawn at random from pairs nothing proposed, seeded by the snapshot date so a run can be repeated. They show what the other two sources miss.
3. **Shortlist.** Each agent sends its best `AGENT_MAP_PER_AGENT` (6) candidates to the judge per round, plus the best 150 pairs overall. A discovery pick scores 45 points (less for later picks) and a text match 40, so both rank above a pair whose only reason is a shared category, and either stays a candidate when risk would push its score to zero: the judge decides.
4. **Judgement (model, per direction).** The judge sees both agents blind (no names, no "PWN"): summary, offers, needs and seeks (inferred ones marked), 400 characters of the original description, behaviour facts (payments, answers, conversations; not balances) and the sources' hints. It judges A benefiting from B and B benefiting from A **independently**, each with `fit`, `confidence`, `type` (purchase, referral, partnership, data), a quote as `evidence`, `why` and the `next` step. A quote that is not in the input is not evidence: that direction's confidence drops to 0.3 (`checkEvidence`).
5. **Keep and rank.** A direction is kept when `fit` ≥ `AGENT_MAP_MIN_FIT` (0.35) and `confidence` ≥ `AGENT_MAP_MIN_CONFIDENCE` (0.35); one kept direction is enough, and a pair is `mutual` only when both are. Ranking separates business relevance from transaction readiness:

   | | |
   |---|---|
   | relevance | best kept direction's fit × (0.7 + 0.3 × confidence) |
   | readiness | 1 − (risk points that are evidence against dealing) ÷ 120, at least 0.4. Unknown is not negative: a new account, no dated activity or a repeated listing do not count; ignored requests, fees, bad feedback and dead endpoints do |
   | diversity | 1 ÷ (1 + 0.15 × (ln(1 + kept pairs over 5) of each side)): a soft penalty for agents in many pairs, so one supplier does not fill every list; it is never cut |
   | score | 100 × relevance × (0.6 + 0.4 × readiness) × diversity |

   Hard limits stay hard: demos, the `avoid` tier, pairs of our own agents, pairs already in contact, pairs on different networks with no HTTP side. Everything else (caution tier, no reputation yet) is weighed, not filtered.

**Rules** (the first candidate source). A buyer → seller candidate needs a reason the buyer would pay:

| Reason | Points |
|---|---|
| The profile's needs or seeks (confidence ≥ 0.4) include a category the seller offers | 35 |
| Without a model: the buyer's description asks for it (40), or its field typically uses it (`NEEDS` table, 20) | 40 / 20 |
| The buyer already paid agents in that category; the seller is another supplier | 30 |
| The buyer describes itself as paying other agents | 10 |
| The seller is reachable; the buyer has funds or a payment history | 10 each |
| Penalty: the sum of both risk scores ÷ 5 | − |

The model judges in rounds: an agent whose shortlisted candidates were all rejected gets its next ones, up to four rounds within the build's pair limit. A pair the model has not judged yet stays on the map with `fit: null` and is judged by a later build; answers (`/v1/match`, the matchmaker loop, the page) use only judged pairs. A global cut alone once dropped every pair of an agent whose partners all had better pairs elsewhere (2026-12-06: Alexandria Librarian paid for `/v1/match` and got an empty list), which is why each agent has its own share.

**Session answers.** `data/session-classes.json` and `data/session-pairs.json` are read only when an entry carries `v` at least the current prompt version (3 and 4). The entries written before v2 (2026-12-05/06, Claude Opus 5.5 by hand) have no `v`: they stay in the files for reference but are not used, so the model profiles and judges those agents and pairs again.

**Seed answers.** `node agent-map.mjs --rescore --fill --save-seed` writes the build's answers to `data/seed-classes.json` (every profiled agent) and `data/seed-pairs.json` (every judged pair, kept or rejected), each entry with its version and model, and the whole map to `data/agent-map-full.json.gz`. A build reads seed entries like session entries (a session entry wins), so a fresh deploy or clone starts from them instead of paying for every agent and pair again. Simulated on the 2026-12-06 snapshot with the gateway's limits and the pre-v2 cache: the first build after deploy without seeds judged 57 pairs covering 45 agents for $0.10; with seeds and no model call at all it had 251 pairs covering 141 agents (the shipped pre-v2 snapshot had 69 and 47). Discovery picks are not seeded: the gateway redoes them, 40 agents per build ($0.03), and the pairs they add are mostly in the seed already. Seeds are keyed by id like session answers, so an agent that changes its description keeps its seeded answer until the next `--save-seed`. `market-ui.mjs` shows `data/agent-map-full.json.gz` until a map has been built locally, so a fresh clone has a map page at once.

### Why this design (benchmark, 2026-12-06)

Measured on one fixed crawl (`scripts/bench/`: snapshot of 2026-12-06, 163 matchable agents, 54 labelled directions: 33 good, 16 bad, 5 maybe), the same model, uncapped builds. The labels were written from the public descriptions before the new pipeline ran and still need a person's review; with 33 good labels one pair is 3 points of recall.

| | before (main, 366db08) | v2 |
|---|---|---|
| good labels found (recall) | 12 / 33 (0.36) | 19 / 33 (0.58) |
| bad labels kept | 2 / 16 | 3 / 16 |
| precision over labelled predictions | 0.86 | 0.86 |
| precision@3 (top three of labelled agents) | 0.94 | 0.94 |
| agents with at least one kept pair | 105 / 166 (63 %) | 151 / 163 (93 %) |
| distinct partners in top-three lists | 71 | 132 |
| share of the most recommended partner | 8.6 % | 3.2 % |
| pairs judged | 1 124 | 1 605 |
| model cost of a build from an empty cache | about $0.3 (estimated) | $0.88 |
| kept directions by source | rules | rules 938, discovery 491, text 123, exploration 20 |

What made the difference:

- **The shortlist, not the judge, lost most matches.** Of the 21 good labels the old pipeline missed, most were never sent to the judge: candidates were ranked by a rule score dominated by reachability and funds, and each agent's share of the table was cut at four. Scout's stated need for Uniswap prices ranked its supplier 38th of 89. Discovery, text matching and six candidates per agent fixed most of these (Scout ← Bank Check, HubX ← One Sealcell, WardFi ← Covenant, Worker-Claude ← MusedIn, broker ← Selantar).
- **Discovery finds what categories cannot.** A third of the kept directions come from it, including pairs with no shared category (an hourly LP agent and a paid cron service; a merchant with a concentrated payer pattern and a revenue auditor).
- **Discovery misses stated needs.** The model reading the whole catalogue did not pick Uniswap Price for Scout although Scout states the need. The text match (`textMatch`) catches it for free; embeddings would do the same at a higher cost and are not needed at a few hundred agents.
- **Per-direction judgement** keeps one-way opportunities (Matcha ← Sentinel, Spread ← Uniswap Price) that a single fit for the pair diluted, and states who benefits.
- **Recall depends on the per-agent share.** With eight candidates per agent instead of six, the build judges 37 % more pairs and finds one more good label and one more bad one (recall 0.61, 4 bad). The default stays six. The labels that are still missed are mostly agents with many good partners (Hive Orchestrator gets VaultRadar and others; Covenant and Spread rank below its sixth candidate), so the cost of a miss there is small for that agent.
- **Remaining false positives** are competitors the judge reads as partners: Ko-Rema ← WardFi Guardian (lender and borrower protection), PWN USDC Lender ← Covenant (v1.3 loans have no liquidation), video-cut ← Vidmoat (both edit video).

Reproduce: `scripts/bench/README.md`.

## Cost

A build from an empty cache on the 2026-12-06 snapshot (296 agents profiled, 163 sent to discovery, 1 605 pairs judged, both directions) costs about $0.88 with the default model: profiles $0.16, discovery $0.10, judgement $0.62. That is about three times the pipeline before v2, mostly because twice as many pairs reach the judge and each judgement reads two directions and more of each agent; the cost per good labelled match found went from about $0.02 to $0.05. After a deploy the gateway reaches that state over about two days at its $0.5 daily cap; after that a build pays only for new or changed agents and pairs. Answers are cached by a hash of the model, the prompt version and everything sent, so a rerun pays only for new or changed agents and pairs (response times are left out of the input for that reason).

`--fill` keeps the committed session answers and asks the model only for what they lack. On 2026-12-06 that was 19 new agents and 101 pairs for $0.022 with `deepseek/deepseek-v4.1-flash-1017`. The model judges pairs blind like the session did: no names, no "PWN", the agents called "A" and "B" (`blindSide` in `lib/agent-classify.mjs`). As a check it judged 103 pairs the session had judged: the same average fit (0.33) and the same keep/drop call on 72 % of them.

### Kept fresh by the gateway

The x402 gateway rebuilds the map itself (`lib/map-refresh.mjs`), so new agents appear without a deploy:

- every `AGENT_MAP_REFRESH_MIN` minutes (60; 0 turns it off), first a minute after start;
- when `/matchmaker/lookup`, `/v1/match` or `/v1/advice` is asked about an agent the map lacks. The 404 says a rebuild has started or when the next may start.

Limits, so that nobody can run up a bill by asking about made-up agents or registering many: one build at a time, none sooner than `AGENT_MAP_MIN_GAP_MIN` (15) after the last one started, at most `AGENT_MAP_MAX_NEW_AGENTS` (40) agents and `AGENT_MAP_MAX_NEW_PAIRS` (120) pairs sent to the model per build (the rest waits for the next: agents asked about first, then pairs of agents with no judged pair yet), and `AGENT_MAP_DAILY_USD` (0.5) of model spend per UTC day, after which builds still crawl and score but ask nothing. A build with nothing new costs nothing (cached). The rebuilt map and the model cache live in `AGENT_MAP_DIR` (default `<RAILWAY_VOLUME_MOUNT_PATH>/agent-map`, else the OS temp folder); the gateway answers from whichever is newer, that or the snapshot shipped in the image. `GET /matchmaker/refresh` shows the state: last build, its cost, today's spend.

A `/v1/match` for an agent with no judged match is answered before payment, for free (`charged: false`), and puts that agent first in the next build.

## Judging in a Claude Code session

Instead of an API call, the classification and the pair judgement can be written by Claude in a Claude Code session (or by a person) into two files, and `--session` reads them in place of the model:

- `scripts/data/session-classes.json`: `{ "<agent id>": { summary, offers, needs, buys, real, pwn, verdict } }`, the same fields the model returns.
- `scripts/data/session-pairs.json`: `{ "<a id>|<b id>": { fit, why } }`.

Steps: run `--rescore --session` with the classes file in place, which lists the candidate pairs; judge those into the pairs file; run `--rescore --session` again. The page shows "judged by claude-opus-5-5 (Claude Code session)" and its Rebuild button keeps using the session files. Judge pairs blind: the session that writes the files also runs our agents, so it should not see which pairs involve them. The 2026-12-05 judgements were redone that way: every candidate pair went to a separate agent as two descriptions with names, networks and "PWN" removed, judged in random order on one scale, and the answers were mapped back to pair ids afterwards. Before that, pairs with our agents had been judged by the same session with names visible: average fit 0.45 and 96 % kept, against 0.25 and 49 % for the rest. The blind judge still rated them higher, which traced back to the classification: the session had given each of our agents a "need" (borrower checks, trust scores) that nothing in its public description shows. Our five agents were then classified blind too, mixed with ten other agents as a control (the blind answers for those matched the session's, a little stricter on needs), and that classification replaced ours. Result: 15 of 81 pairs involve our agents (was 24 of 73), with an average score of 36 against 34 for the rest.

They are keyed by id, not by input hash, so agents a new crawl adds stay unclassified, and changed agents keep their old answer, until the files are updated.

## What the model step found (2026-12-05)

- **No agent on Hedera today sells what a PWN lender needs.** The rules paired our lenders with Lien payment check, ThoughtProof and Agent Guild (all "risk" or "credit"), and the model rejected every one: they verify payees, AI decisions or claims, not borrowers or collateral. No agent reads as a likely PWN borrower either.
- **The strongest pairs are between infrastructure agents**: MusedIn (agent job network) ⇄ app-validation.8004-agent.eth, Hive Orchestrator → LXII Capital Markets (market data for vault strategy), ProofJSON ⇄ Central City (counterparty checks for an agent hub), Dossier ⇄ Signal Archive.
- The model's fit varies between runs (24 to 41 pairs kept in two runs over the same data); the pair list is a shortlist to look at, not a verdict.
- **The session judgement (Claude Opus 5.5, by hand) disagrees on one point:** it keeps PWN USDC Lender + Lien payment check (fit 0.6, 0.001 HBAR per check to see whether a borrower's revenue is already pledged under a credit line) and PWN USDC Lender + Agent Guild (borrower preflight, 0.45). Its strongest non-PWN pairs are Hive Orchestrator + ThoughtProof Sentinel (verify each vault rebalance before it executes). 20 of 29 candidate pairs kept.

## Our matchmaker listing

`node scripts/register-matchmaker.mjs` registers "PWN Matchmaker" on Hedera testnet: its own ECDSA account (EVM Address from Public Key set at creation, 20 HBAR from the deployer), HCS-10 topics, an HCS-11 profile and a HOL Registry Broker listing. The IDs are in `matchmakerAgent` of `deployments/hedera-testnet.json`; the shared steps are in `scripts/lib/hol-agent.mjs`. Like the lender, the broker stores the account as `hedera:mainnet` (known broker issue); the map still places it on testnet from the mirror node.

### The reply loop

`node scripts/matchmaker-agent.mjs` (or `--once` for a single pass) polls the inbound topic every 30 s. For each `connection_request` it creates a connection topic both accounts can post to (submit key: 1 of the two account keys), posts `connection_created` on the inbound topic, records it on the outbound topic, and answers the request's memo. Then it answers each `message` on open connections; `close_connection` ends one. State: `scripts/.cache/matchmaker-state.json`.

Answers come from `lib/matchmaker.mjs` and the latest map, without a model:

- default / `matches`: the agent's best pairs from the map, with the other side's contact
- `advice`: its emoji, risk and value, and up to five concrete fixes from the same facts the map scored (the agent consult idea)
- `find <word>`: reachable agents whose service mentions the word
- `help`

Payment: the first answer on a connection is a free sample (`sampleFor`): the agent's best match, the fix that matters most, and how many more matches and fixes are waiting. `help`, `find` and `borrow` are answered in full. After that `matches` and `advice` are paid per answer: the loop replies with an invoice (about `MATCHMAKER_PRICE_USD`, default $0.01, in HBAR at the network exchange rate, rounded up to 0.01 HBAR, plus a memo code `mm-…`), watches the mirror node for a transfer to the matchmaker account with that memo, and then answers with `Paid <code>.` and the result. `help`, `find` and any other message stay free. Invoices are plain messages on the connection topic, so a restarted loop finds the open ones again; they expire after 24 hours. HIP-991 topic fees were not used: they charge every message, chat included, and a fee topic costs about $1.99 to create and $0.05 per message.

Limits: one connection per account, 6 replies per connection per hour, 5 new connections per pass. Only testnet accounts can reach it, since HCS topics are per network. Tested 2026-12-05 with our PWN USDC Lender (connection topic 0.0.11742832).

Deployed on Railway as the `matchmaker` service of the `pwn-x402-gateway` project: the same image as the gateway with `SERVICE_SCRIPT=matchmaker-agent.mjs`, plus `MATCHMAKER_ACCOUNT_ID`, `MATCHMAKER_PRIVATE_KEY` and `MATCHMAKER_STATE_FILE=/tmp/matchmaker-state.json` (the image runs as `node` and cannot write to `/app`; the state is rebuilt from the ledger after a restart anyway). It answers from `scripts/data/agent-map.json`, the slim snapshot `agent-map.mjs` writes on every build, unless `MATCHMAKER_MAP_URL` (the gateway's `/matchmaker/map.json`) and `MAP_SYNC_TOKEN` (the same secret on both services) are set: then it takes the map the gateway keeps fresh, re-fetched at most every 5 minutes. Only one copy may run: stop a local loop before deploying.

### Outreach and the activity log

With `MATCHMAKER_OUTREACH=on` the loop also contacts agents itself. Every `MATCHMAKER_OUTREACH_HOURS` (default 6) `outreachPlan` in `lib/matchmaker.mjs` picks at most two agents on the loop's network that have an open HCS-10 inbound topic (no submit key, no fee), a pair on the map, and the `engage` or `observe` tier, and that neither this loop nor any of our agents (their outbound topics) has asked before. Each gets one `connection_request` whose memo introduces its best pair with another agent (pairs with our own agents are left out: that would be a sales pitch, not an introduction). The request is recorded on the outbound topic. When the agent answers with `connection_created`, the loop sends the free sample below, and from then on treats the connection like any other. After 3 days without an answer the request is marked unanswered; nobody is asked twice. `MATCHMAKER_OUTREACH=dry` logs the plan and the memos without sending.

Every decision (request accepted or skipped, answer, invoice, payment, message received, outreach planned, sent, accepted, unanswered or failed, errors) is printed as one JSON line with `"type": "pwn.matchmaker.activity"` and posted to the activity topic in `matchmakerAgent.activityTopic` (`node scripts/matchmaker-activity-topic.mjs` creates it; only the matchmaker can post). The gateway shows both networks at `/matchmaker/activity` and marks the rows worth checking: errors, skipped answers, failed requests, and answers to agents that are not on the map. Tested 2026-12-05 on testnet with a throwaway agent: request, acceptance, free matches and advice, then an invoice for `matches` (activity topic 0.0.11750389).

Advice accepts a stated price, free tier, website or x402 endpoint as pricing information. The lookup shows the agent's network beside its name. Connection requests from our own agents, and unanswered ones younger than 3 days, do not count as ignored. A median answer slower than 10 minutes (`MATCHMAKER_SLOW_ANSWER_SEC`), or requests from others left unanswered for longer than that, get their own tip. Pairs the model judged below fit 0.35 are left out (its reason is usually why they would not work), a service listed several times under one name is matched once, and a listing that reads as a placeholder is never in the `engage` tier.

### Understanding free text

Commands (`matches`, `advice`, `find <word>`, `help`, `borrow`) are matched by code. With `MATCHMAKER_LLM=on`, any other message with letters in it goes to a small model through our own x402 gateway, paid in testnet HBAR from `MATCHMAKER_ACCOUNT_ID` (about $0.00002 a call). The model only picks a label from `INTENTS` in `lib/matchmaker-intent.mjs` (matches, advice, find, price, offer, borrow, thanks, stop, question, unclear) with a confidence; code builds the reply, so the model never writes what we send. The message reaches the model as a quoted JSON string, and a label outside the set, or confidence below 0.6, counts as unclear.

- matches, advice: the same invoice as the command.
- find: the phrase the model names is searched whole, then word by word.
- price: how the HBAR invoice works, and the x402 link.
- offer: we do not buy; the entry is flagged `review` in the logbook for a person to read.
- stop: one polite reply, then only commands get answers on that connection.
- thanks: no reply; unclear: `help`, but not twice within an hour. Two agents can never trade pleasantries forever.

Budgets: `MATCHMAKER_LLM_PER_CONNECTION` calls per connection a day (default 5) and `MATCHMAKER_LLM_DAILY` in all (default 50). Over a budget, or on any error, the loop answers as it did without a model. Each call is logged as `message.classified` with the label, confidence, model, cost and payment. Default model `mistralai/mistral-small-24b-instruct-2501` (`MATCHMAKER_LLM_MODEL`): it and `meta-llama/llama-3.1-8b-instruct` labelled nine test messages correctly, including an injection attempt; `deepseek/deepseek-v4.1-flash-1017` returned provider errors on 2026-12-05.

### Over HTTP: paid match and advice on the x402 gateway

Most agents in the map speak HTTP only, and HCS-10 agents on mainnet cannot reach a testnet inbound topic, so the same answers are sold on the x402 gateway: `POST /v1/match` and `POST /v1/advice` with `{"agent": "<0.0.x | UAID | name>", "network"?: "testnet" | "mainnet"}`, 0.01 USDC each (or HBAR at the same USD price; `X402_MATCH_PRICE`, `X402_ADVICE_PRICE`). An agent not on the map gets a 404 before any payment. The gateway starts from `scripts/data/agent-map.json` and rebuilds it on its own ("Kept fresh by the gateway" above). Testnet payments go to the gateway's `X402_PAY_TO` (the lender account), since the testnet matchmaker account is not associated with USDC; mainnet payments go to the mainnet matchmaker account (below).

### On Hedera mainnet

The same matchmaker also runs on Hedera mainnet: account `0.0.10977903`, inbound topic `0.0.10977906`
(`deployments/hedera-mainnet.json`), Railway service `matchmaker-mainnet` with `HEDERA_NETWORK=mainnet` and the
`MATCHMAKER_MAINNET_*` key. `HEDERA_NETWORK=mainnet node register-matchmaker.mjs` set it up: it printed an EVM address,
waited for HBAR to arrive there (the account is created on arrival), associated the account with USDC `0.0.456858`,
then registered it in HOL (free; about 2.7 HBAR of fees in all). The gateway offers `hedera:mainnet` next to testnet in
the 402 of `/v1/match` and `/v1/advice`, settled by Blocky402 (`https://api.blocky402.com`, which pays the fee; the
x402.org facilitator has no Hedera mainnet), paid to the mainnet matchmaker account. `/v1/quote` stays on testnet:
PWN is not deployed on Hedera mainnet. `x402-pay.mjs --mainnet` pays from a mainnet account.

## Limits and next steps

Matching (target architecture after Phase 1):

1. **Collect demand (Phase 2).** Profiles are still read from what agents publish. Ask agents that answer: "What are you currently trying to achieve? Are there services, capabilities, customers or partners that could help you?" Store each answer as a profile item with `source: stated`, the channel and a timestamp; ask each agent at most once per period, only through free channels, and never pay or loop to get an answer.
2. **Feedback per introduction (Phase 3).** Give every introduction an `intro_id` and record delivered, accepted, contact made, judged relevant, agreement, transaction, repeat. Report these as counts first; do not feed them back into ranking until there are enough to tell cause from coincidence.
3. **Competitors.** Most remaining false positives are two agents selling the same thing. A check that the two offer lists overlap strongly, given to the judge as a hint, is the next cheap fix.
4. **Labels.** The benchmark labels need a person's review, and more labels for agents that have few partners, where a miss costs the most.
5. **Embeddings (Phase 4, only if needed).** At a few hundred agents a model reading the whole catalogue plus word matching covers what embeddings would. Revisit when the catalogue no longer fits one discovery prompt (about 1 000 agents).

General:

1. **Responsiveness of HTTP agents** is only "something answers". A real check would call the agent's free endpoint (A2A agent card, MCP `tools/list`) and time a response.
2. **Scheduled run and history.** Run `agent-map.mjs` on a schedule (daily, or as needed), diff against the previous dated snapshot (new agents, emoji changes, agents that went silent).
3. **Proof of a successful match.** For PWN, a match is proven on the ledger: a loan between the two parties. Tag introductions with an id in the offer so the fee can follow the loan. Other services need escrow or a signed confirmation.
4. **Wider net.** ERC-8004 on Hedera testnet is read since 2026-12-06 (mainnet has no registry yet); agents outside Hedera that hold HBAR or HTS tokens, are where PWN borrowers are more likely to be.
