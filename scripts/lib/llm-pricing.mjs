// Per-request pricing for the x402 chat endpoint, from the OpenRouter model catalog.
// Hedera x402 has only the "exact" scheme: the caller signs one fixed transfer before the call, so we charge the
// worst case for the request as sent (estimated input tokens + max_tokens at the model's output price) times a
// margin. A smaller max_tokens costs less. OpenRouter is told the same per-token ceiling (provider.max_price), so a
// pricier provider is never used behind the quoted price.

const CATALOG_URL = "https://openrouter.ai/api/v1/models";
// Models whose cost is not per token (web search, routers with variable prices) can't be priced up front.
const UNPRICEABLE = /(^openrouter\/|^~|sonar|:online$|deep-research|switchyard|router|fusion|bodybuilder)/i;

let catalog = null;
export async function loadCatalog(fetchImpl = fetch) {
  if (catalog && Date.now() - catalog.fetched < 3600_000) return catalog.models;
  const j = await (await fetchImpl(CATALOG_URL, { signal: AbortSignal.timeout(15_000) })).json();
  const models = new Map();
  for (const m of j.data ?? []) {
    const p = m.pricing ?? {};
    const prompt = Number(p.prompt), completion = Math.max(Number(p.completion), Number(p.internal_reasoning ?? 0));
    if (UNPRICEABLE.test(m.id) || !(prompt >= 0) || !(completion >= 0) || Number(p.request ?? 0) > 0) continue;
    if (!m.supported_parameters?.includes("max_tokens")) continue;
    models.set(m.id, {
      id: m.id, prompt, completion, context: m.context_length ?? 0,
      maxOutput: m.top_provider?.max_completion_tokens ?? m.context_length ?? 0,
      tiers: (p.overrides ?? []).map(o => ({ minPrompt: o.min_prompt_tokens ?? 0, prompt: Number(o.prompt ?? prompt), completion: Number(o.completion ?? completion) })),
    });
  }
  if (!models.size) throw new Error("empty OpenRouter catalog");
  catalog = { models, fetched: Date.now() };
  return models;
}

// Conservative token estimate: ~3 characters per token over the JSON the model will read (messages and tools).
export const estimateInputTokens = (messages, tools) => Math.ceil(JSON.stringify([messages, tools ?? null]).length / 3) + 16;

// Per-token prices for a prompt of this size (long-context tiers cost more).
export function tierFor(model, inputTokens) {
  let { prompt, completion } = model;
  for (const t of model.tiers) if (inputTokens >= t.minPrompt) { prompt = Math.max(prompt, t.prompt); completion = Math.max(completion, t.completion); }
  return { prompt, completion };
}

const PASS = ["temperature", "top_p", "stop", "seed", "response_format", "tools", "tool_choice", "reasoning", "frequency_penalty", "presence_penalty"];

// Validate a chat request and price it. Returns { error, status } or { body, atomic, estimateUsd, model }.
// `atomic` is the price in USDC base units (6 decimals); the same body must be priced the same on the paid retry.
export function priceChat(raw, models, { defaultModel, maxTokensCap = 16384, margin = 1.3, minAtomic = 10n } = {}) {
  const b = raw ?? {};
  if (!Array.isArray(b.messages) || !b.messages.length) return { error: "messages must be a non-empty array", status: 400 };
  if (b.stream) return { error: "streaming is not supported", status: 400 };
  if (b.n !== undefined && b.n !== 1) return { error: "n must be 1", status: 400 };
  if (b.plugins || b.web_search_options) return { error: "plugins and web search are not supported", status: 400 };
  const nonText = b.messages.some(m => Array.isArray(m?.content) && m.content.some(c => c?.type && c.type !== "text"));
  if (nonText) return { error: "only text content is supported", status: 400 };
  const model = models.get(b.model ?? defaultModel);
  if (!model) return { error: `unknown or unpriceable model "${b.model}"; see GET /v1/models`, status: 400 };
  const input = estimateInputTokens(b.messages, b.tools);
  const room = model.context ? model.context - input : maxTokensCap;
  if (room <= 0) return { error: "messages are longer than the model's context", status: 400 };
  const requested = Number(b.max_tokens ?? b.max_completion_tokens ?? 1024);
  if (!Number.isInteger(requested) || requested < 1) return { error: "max_tokens must be a positive integer", status: 400 };
  const maxTokens = Math.min(requested, maxTokensCap, model.maxOutput || maxTokensCap, room);
  const { prompt, completion } = tierFor(model, input);
  const estimateUsd = input * prompt + maxTokens * completion;
  let atomic = BigInt(Math.ceil(estimateUsd * margin * 1e6));
  if (atomic < minAtomic) atomic = minAtomic;
  const body = {
    model: model.id, messages: b.messages, max_tokens: maxTokens,
    ...Object.fromEntries(PASS.filter(k => b[k] !== undefined).map(k => [k, b[k]])),
    // OpenRouter max_price is USD per million tokens; never route to a provider above the price we quoted.
    provider: { max_price: { prompt: prompt * 1e6, completion: completion * 1e6 } },
  };
  return { body, atomic, estimateUsd, model: model.id, inputTokens: input, maxTokens };
}

// Public price list: USD per million tokens as charged (with margin), for GET /v1/models.
export const priceList = (models, margin) => [...models.values()].map(m => ({
  id: m.id, inputPerM: +(m.prompt * 1e6 * margin).toFixed(4), outputPerM: +(m.completion * 1e6 * margin).toFixed(4),
  context: m.context, maxOutput: m.maxOutput,
}));
