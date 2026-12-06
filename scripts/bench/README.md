# Matching benchmark

Measures the pair pipeline in `agent-map.mjs` against hand-labelled opportunities, on one fixed crawl, so a change can be compared with the one before.

- `snapshot/agent-index.json`: the crawl of 2026-12-06 (166 matchable agents). Every run starts from it, so results do not move with the live registries.
- `labels.json`: 54 directional labels, "buyer" benefits from "seller": good, bad (competitors, misleading overlaps, unrelated) or maybe (left out of the metrics). They were written from the public descriptions before the new pipeline ran and still need a person's review.
- `eval.mjs`: scores a built map.

Run (uses the model; set `OPEN_ROUTER_API_KEY`):

```bash
mkdir -p /tmp/bench && cp bench/snapshot/agent-index.json /tmp/bench/agent-index-latest.json
AGENT_MAP_DIR=/tmp/bench node agent-map.mjs --rescore --fill
node bench/eval.mjs /tmp/bench/agent-map-latest.json
```

Without `--rescore` the build would crawl again. Answers are cached in `/tmp/bench/agent-classes.json`, so a second run with a different shortlist or threshold pays only for new pairs; delete it to measure the cost of a fresh build.

Metrics: recall of good labels, false positives (bad labels kept), precision over labelled predictions, precision@3 (each labelled agent's top three pairs, as `/v1/match` returns them), coverage (agents with at least one kept pair), diversity (distinct partners in top-three lists, share of the most recommended one) and model cost per good label found.
