const SECONDS_PER_YEAR = 365n * 24n * 60n * 60n;
const DEFAULT_PRICE_URL = "https://api.coingecko.com/api/v3/simple/price?ids=hedera-hashgraph&vs_currencies=usd";
const MAX_MONETARY_VALUE = 1e12;
const DECIMAL_PATTERN = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;

function finiteNumber(value, label) {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`${label} must be finite`);
    return value;
  }
  if (typeof value !== "string" || !DECIMAL_PATTERN.test(value.trim())) {
    throw new Error(`${label} must be a finite decimal number`);
  }
  const number = Number(value.trim());
  if (!Number.isFinite(number)) throw new Error(`${label} must be finite`);
  return number;
}

function decimalParts(value, label) {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(String(value));
  if (!match) throw new Error(label + " must be a nonnegative decimal");
  const fraction = match[2] ?? "";
  return { units: BigInt(match[1] + fraction), scale: fraction.length };
}

function decimalToBaseUnits(value, decimals, label, rounding = "exact") {
  const { units, scale } = decimalParts(value, label);
  if (scale <= decimals) return units * 10n ** BigInt(decimals - scale);
  const divisor = 10n ** BigInt(scale - decimals);
  if (rounding === "exact" && units % divisor) throw new Error(label + " exceeds token precision");
  return (units + (rounding === "ceil" ? divisor - 1n : 0n)) / divisor;
}

function parsePositiveDuration(value, label = "durationSec") {
  const duration = finiteNumber(value, label);
  if (!Number.isSafeInteger(duration) || duration <= 0) {
    throw new Error(`${label} must be a positive safe integer`);
  }
  return duration;
}

/** Return the ceiling of fixed APR interest in the credit token's base units. */
export function fixedInterestBaseUnits(creditAmount, creditDecimals, aprPercent, durationSec) {
  const principal = decimalToBaseUnits(creditAmount, creditDecimals, "credit amount");
  const apr = decimalParts(aprPercent, "APR percent");
  const duration = parsePositiveDuration(durationSec);
  const numerator = principal * apr.units * BigInt(duration);
  const denominator = 10n ** BigInt(apr.scale) * 100n * SECONDS_PER_YEAR;
  if (numerator === 0n) return 0n;
  return (numerator + denominator - 1n) / denominator;
}

/** Format an integer base-unit amount without passing through a float. */
export function formatBaseUnits(baseUnits, decimalsValue) {
  const decimals = decimalsValue;
  const digits = BigInt(baseUnits).toString();
  if (decimals === 0) return digits;
  const padded = digits.padStart(decimals + 1, "0");
  const whole = padded.slice(0, -decimals);
  const fraction = padded.slice(-decimals).replace(/0+$/, "");
  return `${whole}${fraction ? `.${fraction}` : ""}`;
}

export function policyFromEnv(env = process.env) {
  const number = (name, fallback) => finiteNumber(env[name] === undefined ? fallback : env[name], name);
  const integer = (name, fallback) => {
    const value = number(name, fallback);
    if (!Number.isSafeInteger(value)) throw new Error(`${name} must be a safe integer`);
    return value;
  };

  const config = {
    creditSymbol: "USDC",
    collateralSymbol: "WHBAR",
    minCredit: number("AGENT_MIN_CREDIT", 1),
    maxCredit: number("AGENT_MAX_CREDIT", 20),
    minDurationSec: integer("AGENT_MIN_DURATION_SEC", 600),
    maxDurationSec: integer("AGENT_MAX_DURATION_SEC", 604800),
    minAprPercent: number("AGENT_MIN_APR", 10),
    maxAprPercent: number("AGENT_MAX_APR", 60),
    defaultAprPercent: number("AGENT_DEFAULT_APR", 24),
    maxLtvPercent: number("AGENT_MAX_LTV", 50),
    offerValidSec: integer("AGENT_OFFER_VALID_SEC", 3600),
    pollSec: number("AGENT_POLL_SEC", 20),
    maxOffersPerTick: integer("AGENT_MAX_OFFERS_PER_TICK", 3),
  };

  for (const name of ["minCredit", "maxCredit"]) {
    if (config[name] > MAX_MONETARY_VALUE) throw new Error(`${name} must not exceed ${MAX_MONETARY_VALUE}`);
  }
  if (config.minCredit <= 0) throw new Error("minCredit must be positive");
  if (config.maxCredit < config.minCredit) throw new Error("maxCredit must be at least minCredit");
  if (config.minDurationSec <= 0) throw new Error("minDurationSec must be positive");
  if (config.maxDurationSec < config.minDurationSec) throw new Error("maxDurationSec must be at least minDurationSec");
  if (config.minAprPercent < 0) throw new Error("minAprPercent must not be negative");
  if (config.maxAprPercent < config.minAprPercent) throw new Error("maxAprPercent must be at least minAprPercent");
  if (config.defaultAprPercent < config.minAprPercent || config.defaultAprPercent > config.maxAprPercent) {
    throw new Error("defaultAprPercent must be between minAprPercent and maxAprPercent");
  }
  if (config.maxLtvPercent <= 0 || config.maxLtvPercent > 100) {
    throw new Error("maxLtvPercent must be greater than 0 and at most 100");
  }
  if (config.offerValidSec <= 0) throw new Error("offerValidSec must be positive");
  if (config.pollSec <= 0) throw new Error("pollSec must be positive");
  if (config.maxOffersPerTick <= 0) throw new Error("maxOffersPerTick must be positive");
  return config;
}

export async function priceCollateralUsd({ collateralSymbol, env = process.env, fetchImpl = fetch }) {
  const manualValue = env.AGENT_COLLATERAL_PRICE_USD;
  if (manualValue !== undefined) {
    try {
      const priceUsd = finiteNumber(manualValue, "AGENT_COLLATERAL_PRICE_USD");
      if (priceUsd > 0) return { priceUsd, source: "manual" };
    } catch {
      // An invalid optional override does not disable the remote price source.
    }
  }

  if (collateralSymbol !== "WHBAR") {
    throw new Error(`unsupported collateral symbol ${collateralSymbol}; provide a positive manual USD price`);
  }
  const url = env.AGENT_PRICE_URL === undefined ? DEFAULT_PRICE_URL : String(env.AGENT_PRICE_URL).trim();
  if (!url) throw new Error("AGENT_PRICE_URL must not be empty");
  const jsonPath = env.AGENT_PRICE_JSON_PATH === undefined ? "hedera-hashgraph.usd" : String(env.AGENT_PRICE_JSON_PATH).trim();
  const path = jsonPath.split(".");
  if (path.some((part) => !part)) throw new Error("AGENT_PRICE_JSON_PATH must be a nonempty dot path");

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 15_000);

  try {
    const response = await fetchImpl(url, { method: "GET", signal: controller.signal });
    if (!response?.ok) {
      throw new Error(`price HTTP response was not ok (${response?.status ?? "unknown status"})`);
    }
    const data = await response.json();
    let rawPrice = data;
    for (const part of path) {
      if (rawPrice === null || typeof rawPrice !== "object" || !Object.hasOwn(rawPrice, part)) {
        throw new Error(`price JSON is missing path ${jsonPath}`);
      }
      rawPrice = rawPrice[part];
    }
    const priceUsd = finiteNumber(rawPrice, `price at ${jsonPath}`);
    if (priceUsd <= 0) throw new Error(`price at ${jsonPath} must be positive`);
    return { priceUsd, source: url };
  } catch (error) {
    if (timedOut) throw new Error(`price request timed out after 15000 ms: ${url}`);
    throw new Error(`unable to determine WHBAR price from ${url}: ${error?.message ?? String(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

export function evaluateRequest(request, policy, {
  priceUsd,
  aprPercent = policy.defaultAprPercent,
  maxLtvPercent = policy.maxLtvPercent,
} = {}) {
  try {
    const want = request?.want;
    if (!want || typeof want !== "object") return { ok: false, reason: "request.want is required" };
    if (want.credit?.symbol !== policy.creditSymbol) {
      return { ok: false, reason: `credit symbol must be exactly ${policy.creditSymbol}` };
    }
    if (want.collateral?.symbol !== policy.collateralSymbol) {
      return { ok: false, reason: `collateral symbol must be exactly ${policy.collateralSymbol}` };
    }

    const creditNumber = finiteNumber(want.credit.amount, "credit amount");
    if (creditNumber <= 0) return { ok: false, reason: "credit amount must be positive" };
    const collateralNumber = finiteNumber(want.collateral.amount, "collateral amount");
    if (collateralNumber <= 0) return { ok: false, reason: "collateral amount must be positive" };
    const decimals = 6;
    const principal = decimalToBaseUnits(want.credit.amount, decimals, "credit amount");
    if (principal <= 0n) return { ok: false, reason: "credit amount must be positive in base units" };

    const minimumCredit = decimalToBaseUnits(policy.minCredit, decimals, "policy minCredit", "ceil");
    const maximumCredit = decimalToBaseUnits(policy.maxCredit, decimals, "policy maxCredit", "floor");
    if (principal < minimumCredit) return { ok: false, reason: `credit amount is below policy minimum ${policy.minCredit}` };
    if (principal > maximumCredit) return { ok: false, reason: `credit amount exceeds policy maximum ${policy.maxCredit}` };

    const durationSec = parsePositiveDuration(want.durationSec);
    if (durationSec < policy.minDurationSec || durationSec > policy.maxDurationSec) {
      return { ok: false, reason: `durationSec must be between ${policy.minDurationSec} and ${policy.maxDurationSec}` };
    }

    // Model choices never bypass policy: both selected values are checked again here.
    const chosenApr = finiteNumber(aprPercent, "APR percent");
    if (chosenApr < policy.minAprPercent || chosenApr > policy.maxAprPercent) {
      return { ok: false, reason: `APR percent must be between ${policy.minAprPercent} and ${policy.maxAprPercent}` };
    }
    const policyMaxLtv = finiteNumber(policy.maxLtvPercent, "policy max LTV");
    if (policyMaxLtv <= 0 || policyMaxLtv > 100) return { ok: false, reason: "policy max LTV is invalid" };
    const chosenMaxLtv = finiteNumber(maxLtvPercent, "chosen max LTV");
    if (chosenMaxLtv <= 0 || chosenMaxLtv > policyMaxLtv) {
      return { ok: false, reason: `chosen max LTV must be greater than 0 and at most ${policyMaxLtv}` };
    }

    const price = finiteNumber(priceUsd, "collateral price USD");
    if (price <= 0) return { ok: false, reason: "collateral price USD must be positive" };
    const collateralValueUsd = collateralNumber * price;
    if (!Number.isFinite(collateralValueUsd) || collateralValueUsd <= 0) {
      return { ok: false, reason: "collateral USD value must be positive and finite" };
    }
    const ltvPercent = creditNumber / collateralValueUsd * 100;
    if (!Number.isFinite(ltvPercent)) return { ok: false, reason: "LTV calculation was not finite" };
    if (ltvPercent > policyMaxLtv || ltvPercent > chosenMaxLtv) {
      return { ok: false, reason: `LTV ${ltvPercent}% exceeds the allowed maximum` };
    }

    const interestBaseUnits = fixedInterestBaseUnits(want.credit.amount, decimals, chosenApr, durationSec);
    const fixedInterest = formatBaseUnits(interestBaseUnits, decimals);
    const maxInterestNumber = finiteNumber(want.maxInterest, "maximum interest");
    if (maxInterestNumber < 0) return { ok: false, reason: "maximum interest must not be negative" };
    const maxInterestBaseUnits = decimalToBaseUnits(want.maxInterest, decimals, "maximum interest", "floor");
    if (interestBaseUnits > maxInterestBaseUnits) {
      return { ok: false, reason: `fixed interest ${fixedInterest} exceeds request cap ${want.maxInterest}` };
    }

    return {
      ok: true,
      creditAmount: String(want.credit.amount),
      collateralAmount: String(want.collateral.amount),
      durationSec,
      fixedInterest,
      aprPercent: chosenApr,
      ltvPercent,
      collateralValueUsd,
    };
  } catch (error) {
    return { ok: false, reason: `invalid request: ${error?.message ?? String(error)}` };
  }
}

export function parseModelDecision(text) {
  if (typeof text !== "string" || !text.trim()) throw new Error("model decision must be nonempty text");
  let source = text.trim();
  if (source.startsWith("```")) {
    const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(source);
    if (!match) throw new Error("model decision has a malformed JSON code block");
    source = match[1];
  }

  let decision;
  try {
    decision = JSON.parse(source);
  } catch (error) {
    throw new Error(`model decision is not valid JSON: ${error.message}`);
  }
  if (decision === null || typeof decision !== "object" || Array.isArray(decision)) {
    throw new Error("model decision must be a JSON object");
  }
  if (typeof decision.aprPercent !== "number" || !Number.isFinite(decision.aprPercent)) {
    throw new Error("model decision aprPercent must be a finite number");
  }
  if (typeof decision.maxLtvPercent !== "number" || !Number.isFinite(decision.maxLtvPercent)) {
    throw new Error("model decision maxLtvPercent must be a finite number");
  }
  if (typeof decision.rationale !== "string") throw new Error("model decision rationale must be a string");
  const rationale = decision.rationale.trim();
  if (!rationale || rationale.length > 500) {
    throw new Error("model decision rationale must contain 1 to 500 characters");
  }
  return { aprPercent: decision.aprPercent, maxLtvPercent: decision.maxLtvPercent, rationale };
}
