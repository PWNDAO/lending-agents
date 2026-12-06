// Matching benchmark: score a built map (agent-map-latest.json from agent-map.mjs) against hand-labelled pairs.
//   node bench/eval.mjs <map.json> [--labels bench/labels.json] [--json]
// A labelled direction buyer <- seller counts as predicted when a kept pair holds it:
//   - pairs with per-direction judgements (p.dirs[].fit, pipeline v2): that direction's fit is at or over the threshold;
//   - older maps: the judge's sentence names the buyer first ("<buyer> could pay <seller> ..."), else a rule direction.
// Metrics: recall of good labels, false positives (bad labels predicted), precision over labelled predictions,
// precision@3 per labelled agent (its top three pairs, as /v1/match returns them), agent coverage, diversity, cost.
import fs from "fs";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const mapFile = process.argv[2];
if (!mapFile) { console.error("usage: node bench/eval.mjs <map.json> [--labels file] [--json]"); process.exit(1); }
const map = JSON.parse(fs.readFileSync(mapFile));
const labels = JSON.parse(fs.readFileSync(arg("labels", new URL("./labels.json", import.meta.url))));

function evaluate(map, labels) {
  const byId = new Map(map.agents.map(a => [a.id, a]));
  const byName = new Map();
  for (const a of map.agents) if (!a.demo) byName.set(a.name, [...(byName.get(a.name) ?? []), a]);
  const resolve = (ref) => {
    if (byId.has(ref)) return byId.get(ref);
    const hits = byName.get(ref) ?? [];
    if (hits.length !== 1) throw new Error(`label agent "${ref}": ${hits.length} matches, use its id`);
    return hits[0];
  };
  const minFit = map.minFit ?? 0.35;
  const key = (a, b) => [a, b].sort().join("|");
  const kept = map.pairs.filter(p => p.fit !== null && p.fit >= minFit);
  const byPair = new Map(kept.map(p => [key(p.a, p.b), p]));
  const name = (id) => byId.get(id)?.name ?? id;
  const predicts = (p, buyer, seller) => {
    if (p.dirs) return p.dirs.some(d => d.buyer === buyer && d.seller === seller && d.fit >= minFit);
    const why = String(p.fitWhy ?? "");
    const first = why.match(/^(.+?) (could|would|might) (pay|hire|buy)/)?.[1];
    if (first) return first === name(buyer) || first === "Both" || /both|each other|and .+ could pay/i.test(why);
    return (p.directions ?? []).some(d => d.buyer === buyer && d.seller === seller);
  };

  const rows = labels.pairs.map(l => {
    const b = resolve(l.buyer), s = resolve(l.seller), p = byPair.get(key(b.id, s.id));
    return { ...l, buyerId: b.id, sellerId: s.id, buyerName: b.name, sellerName: s.name, predicted: !!p && predicts(p, b.id, s.id), fit: p ? (p.dirs?.find(d => d.buyer === b.id)?.fit ?? p.fit) : null, why: p ? (p.dirs?.find(d => d.buyer === b.id)?.why ?? p.fitWhy) : null };
  });
  const good = rows.filter(r => r.label === "good"), bad = rows.filter(r => r.label === "bad");
  const tp = good.filter(r => r.predicted), fp = bad.filter(r => r.predicted);

  // precision@3: each labelled buyer's top three kept pairs, judged by any label on that unordered pair.
  const pairLabel = new Map();
  for (const r of rows) if (r.label !== "maybe") {
    const k = key(r.buyerId, r.sellerId), cur = pairLabel.get(k);
    pairLabel.set(k, cur === "good" || r.label === "good" ? "good" : "bad");
  }
  const top3 = (id) => kept.filter(p => p.a === id || p.b === id).sort((x, y) => y.score - x.score).slice(0, 3);
  let hitGood = 0, hitLabelled = 0;
  for (const id of new Set(rows.filter(r => r.label !== "maybe").map(r => r.buyerId))) for (const p of top3(id)) {
    const l = pairLabel.get(key(p.a, p.b)); if (!l) continue; hitLabelled++; if (l === "good") hitGood++;
  }

  // Coverage and diversity over every agent that can be matched.
  const eligible = map.agents.filter(a => !a.demo && !["avoid", "test"].includes(a.tier));
  const covered = eligible.filter(a => kept.some(p => p.a === a.id || p.b === a.id));
  const slots = new Map(); let nSlots = 0;
  for (const a of eligible) for (const p of top3(a.id)) { const other = p.a === a.id ? p.b : p.a; slots.set(other, (slots.get(other) ?? 0) + 1); nSlots++; }
  const topPartner = [...slots.entries()].sort((x, y) => y[1] - x[1])[0] ?? [null, 0];
  const cost = +(((map.classify?.costUsd ?? 0) + (map.judge?.costUsd ?? 0) + (map.discover?.costUsd ?? 0))).toFixed(4);
  return {
    keptPairs: kept.length, recall: +(tp.length / good.length).toFixed(3), goodFound: tp.length, good: good.length,
    falsePositives: fp.length, bad: bad.length, precisionLabelled: tp.length + fp.length ? +(tp.length / (tp.length + fp.length)).toFixed(3) : null,
    precisionAt3: hitLabelled ? +(hitGood / hitLabelled).toFixed(3) : null, top3Labelled: hitLabelled,
    coverage: `${covered.length}/${eligible.length}`, coverageShare: +(covered.length / eligible.length).toFixed(3),
    distinctPartners: slots.size, mostRecommended: { name: name(topPartner[0]), share: nSlots ? +(topPartner[1] / nSlots).toFixed(3) : 0 },
    costUsd: cost, costPerGoodFound: tp.length ? +(cost / tp.length).toFixed(4) : null,
    rows,
  };
}

const r = evaluate(map, labels);
if (process.argv.includes("--json")) console.log(JSON.stringify(r, null, 1));
else {
  const { rows, ...m } = r;
  console.log(JSON.stringify(m, null, 1));
  for (const x of rows) console.log(`${x.predicted ? "✓" : "·"} ${x.label.padEnd(5)} ${x.kind.padEnd(19)} ${x.buyerName} <- ${x.sellerName}${x.fit != null ? `  fit ${x.fit}` : ""}`);
}
