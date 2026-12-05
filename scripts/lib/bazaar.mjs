// x402 sellers on Hedera from the facilitators' Bazaar (GET /discovery/resources, x402 v2 discovery). Sellers who
// declare the bazaar extension are listed there by the facilitator that settles for them, whether or not they are in
// any agent registry. Blocky402 runs the Hedera testnet and mainnet facilitators most teams use.
//   fetchBazaar(net) -> [{ resource, net, method, example, description, payTo, priceUsd, assets, lastUpdated }]
//   sellersFrom(listings) -> one entry per (net, payTo), with its listings and Bazaar-level findings
// Read-only: plain GETs on the facilitator.

export const BAZAARS = { testnet: "https://api.testnet.blocky402.com", mainnet: "https://api.blocky402.com" };
const USDC = { testnet: "0.0.429274", mainnet: "0.0.456858" };
const PAGE = 100; // the facilitator refuses larger pages
const LOCAL = /^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\]|10\.|192\.168\.)/i;
const STALE_DAYS = 7;

export async function fetchBazaar(net, { base = BAZAARS[net], fetchImpl = fetch, maxPages = 20, timeoutMs = 15000 } = {}) {
  const items = [];
  for (let offset = 0, page = 0; page < maxPages; page++, offset += PAGE) {
    const r = await fetchImpl(`${base}/discovery/resources?limit=${PAGE}&offset=${offset}`, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
    if (!r.ok) throw new Error(`bazaar ${net}: HTTP ${r.status}`);
    const j = await r.json();
    items.push(...(j.items ?? []));
    if (!j.items?.length || items.length >= (j.pagination?.total ?? 0)) break;
  }
  return items.map(it => listingOf(it, net)).filter(Boolean);
}

// One Bazaar item -> the fields the map and the audit use, for its Hedera options on this network.
export function listingOf(it, net) {
  const accepts = (it.accepts ?? []).filter(a => a.network === `hedera:${net}`);
  if (!accepts.length || !it.resource) return null;
  const info = it.extensions?.bazaar?.info ?? {};
  const usdc = accepts.find(a => a.asset === USDC[net]);
  const usdAtomic = usdc?.amount ?? accepts.find(a => a.extra?.usdAtomic)?.extra.usdAtomic;
  return {
    resource: it.resource, net, payTo: accepts[0].payTo,
    method: String(info.input?.method ?? "").toUpperCase() || null,
    example: info.input?.body ?? info.input?.queryParams ?? undefined,
    description: String(it.description ?? "").replace(/\s+/g, " ").trim(),
    priceUsd: usdAtomic ? Number(usdAtomic) / 1e6 : null,
    assets: [...new Set(accepts.map(a => a.asset))],
    lastUpdated: it.lastUpdated ?? null,
  };
}

// Group listings by (net, payTo): that account is who gets paid, so it is the agent. Findings are what the listing
// itself gets wrong, before any request is made.
export function sellersFrom(listings, { now = Date.now() } = {}) {
  const groups = new Map();
  for (const l of listings) {
    const k = `${l.net}:${l.payTo}`;
    if (!groups.has(k)) groups.set(k, { net: l.net, payTo: l.payTo, listings: [] });
    groups.get(k).listings.push(l);
  }
  return [...groups.values()].map(g => {
    const pub = g.listings.filter(l => !LOCAL.test(l.resource));
    const local = g.listings.length - pub.length;
    const findings = [];
    if (local) findings.push({ id: "bazaar-localhost", severity: pub.length ? "medium" : "high",
      fix: `${local} of your Bazaar listing${local > 1 ? "s point" : " points"} at localhost or a private address; nobody else can call ${local > 1 ? "them" : "it"}. Register only the public URL${pub.length ? "" : " (none of your listings is public)"}.` });
    const hostsByPath = new Map();
    for (const l of pub) { const u = new URL(l.resource); hostsByPath.set(u.pathname, new Set([...(hostsByPath.get(u.pathname) ?? []), u.host])); }
    if ([...hostsByPath.values()].some(h => h.size > 1))
      findings.push({ id: "bazaar-duplicates", severity: "low", fix: "The same service is listed in the Bazaar more than once (same path on several hosts). Keep one listing so buyers do not pick a stale copy." });
    const newest = Math.max(...g.listings.map(l => Date.parse(l.lastUpdated ?? "") || 0));
    if (newest && now - newest > STALE_DAYS * 864e5) findings.push({ id: "bazaar-stale", severity: "low", fix: `Your Bazaar listings were last refreshed ${Math.floor((now - newest) / 864e5)} days ago; the facilitator refreshes a listing when it settles a payment, so buyers read this as inactive.` });
    if (pub.some(l => !l.method)) findings.push({ id: "bazaar-no-method", severity: "low", fix: "A Bazaar listing has no input method or example; agents build the call from it, so give both." });
    const best = pub[0] ?? g.listings[0];
    return { ...g, public: pub, endpoint: pub[0]?.resource ?? null, description: best.description, priceUsd: best.priceUsd, findings };
  });
}

// A readable name for a seller: the host, without ports and generic prefixes, unless the description names it.
// Hosts that say nothing (a TEE hash, a private address) fall back to the description's first words.
export function sellerName(s) {
  const desc = s.description ?? "";
  const named = /^([\w][\w.-]{1,40}?)(?::\s| - | — | \/ |\s+\()/.exec(desc)?.[1];
  if (named) return named;
  let host = "";
  try { host = new URL(s.endpoint ?? s.listings[0].resource).hostname.replace(/^(api|www|app)\./, "").replace(/\.(vercel\.app|fly\.dev|onrender\.com|up\.railway\.app)$/, ""); } catch {}
  if (host && !/[0-9a-f]{16}|^(localhost|127\.|10\.|192\.168\.)/i.test(host)) return host;
  return desc ? desc.split(/[\s:,.(]+/).slice(0, 4).join(" ") : `x402 seller ${s.payTo}`;
}
