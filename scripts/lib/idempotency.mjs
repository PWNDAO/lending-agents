// Retry safety for paid x402 routes: a client that repeats a request after a lost response must not pay twice.
// Runs before the payment middleware. A request is recognised by its Idempotency-Key header (scoped to the route), by
// the x402 payment-identifier extension inside PAYMENT-SIGNATURE (scoped to the route, so a retry that signs a fresh
// payment with the same id is recognised), or by a resent PAYMENT-SIGNATURE header. When a paid response (200 with PAYMENT-RESPONSE) for it is known, it is
// returned again with Idempotency-Replayed: true and no payment step.
//   same key, different body  -> 422        same key while the first request still runs -> 409
// Privacy: responses (completions) are kept only in memory, for 10 minutes, encrypted with AES-256-GCM under a key
// derived from the caller's Idempotency-Key or payment signature and the body hash. The store is indexed by a separate
// hash, so without the caller's request nothing in it can be read. Nothing is written to disk or logs.
import crypto from "crypto";
import { extractPaymentIdentifier } from "@x402/extensions/payment-identifier";

const TTL_MS = 10 * 60_000;
const MAX_ENTRIES = 2000;
const sha = (...parts) => crypto.createHash("sha256").update(parts.join("\u0000")).digest();

// The payment-identifier id a client put in its signed payment, or null (none, unreadable, or not 16-128 [A-Za-z0-9_-]).
export function paymentIdOf(sig) {
  try { return extractPaymentIdentifier(JSON.parse(Buffer.from(sig, "base64").toString("utf8")), true); }
  catch { return null; }
}

export function idempotency({ ttlMs = TTL_MS } = {}) {
  const store = new Map(); // id -> { exp, bodyHash, iv, tag, data }
  const inflight = new Set();

  const prune = () => {
    const now = Date.now();
    for (const [id, e] of store) if (e.exp < now || store.size > MAX_ENTRIES) store.delete(id);
  };
  const seal = (secret, bodyHash, plain) => {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv("aes-256-gcm", sha("enc", secret, bodyHash), iv);
    const data = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return { iv, data, tag: c.getAuthTag() };
  };
  const open = (secret, bodyHash, e) => {
    const d = crypto.createDecipheriv("aes-256-gcm", sha("enc", secret, bodyHash), e.iv);
    d.setAuthTag(e.tag);
    return Buffer.concat([d.update(e.data), d.final()]).toString("utf8");
  };

  return (req, res, next) => {
    const key = req.get("idempotency-key");
    const sig = req.get("payment-signature");
    if (key !== undefined && (!key || key.length > 255)) return res.status(400).json({ error: "Idempotency-Key must be 1-255 characters" });
    const pid = sig && paymentIdOf(sig);
    const secrets = [key && `key\u0000${req.baseUrl}${req.path}\u0000${key}`, pid && `pid\u0000${req.baseUrl}${req.path}\u0000${pid}`, sig && `sig\u0000${sig}`].filter(Boolean);
    if (!secrets.length) return next();
    prune();
    // GET carries its input in the query string, so that is what must match on a replay.
    const bodyHash = sha(JSON.stringify(req.method === "GET" ? req.query : req.body ?? null)).toString("hex");
    const ids = secrets.map(s => sha("id", s).toString("hex"));

    for (let i = 0; i < ids.length; i++) {
      const e = store.get(ids[i]);
      if (!e) continue;
      if (e.bodyHash !== bodyHash) return res.status(422).json({ error: "this Idempotency-Key or payment identifier was used with a different request body" });
      try {
        const { body, paymentResponse } = JSON.parse(open(secrets[i], bodyHash, e));
        res.set("Idempotency-Replayed", "true");
        if (paymentResponse) res.set("PAYMENT-RESPONSE", paymentResponse);
        return res.status(200).type("application/json").send(body);
      } catch { store.delete(ids[i]); }
    }
    if (ids.some(id => inflight.has(id))) return res.status(409).json({ error: "a request with this Idempotency-Key or payment identifier is still running; retry in a few seconds" });

    ids.forEach(id => inflight.add(id));
    let captured = null;
    const json = res.json.bind(res);
    res.json = (obj) => { captured = { status: res.statusCode, body: JSON.stringify(obj) }; return json(obj); };
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      ids.forEach(id => inflight.delete(id));
      const paymentResponse = res.getHeader("payment-response");
      if (res.statusCode !== 200 || captured?.status !== 200 || !paymentResponse) return; // only paid, successful responses
      const plain = JSON.stringify({ body: captured.body, paymentResponse: String(paymentResponse) });
      secrets.forEach((s, i) => store.set(ids[i], { exp: Date.now() + ttlMs, bodyHash, ...seal(s, bodyHash, plain) }));
    };
    res.on("finish", finish);
    res.on("close", finish);
    next();
  };
}
