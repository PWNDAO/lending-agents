import test from "node:test";
import assert from "node:assert/strict";
import { accruedInterest, collateralFor, creditFor } from "../lib/loan-math.mjs";
import { parseQuoteRequest } from "../lib/quote.mjs";

test("interest accrues per whole minute like PWN v1.3", () => {
  // 2 USDC at 10% APR (1000 with 2 decimals) for 3 days: 2e6 * 1000 * 4320 / (1e4 * 525600)
  assert.equal(accruedInterest(2_000_000n, 1000, 259_200), 1643n);
  assert.equal(accruedInterest(2_000_000n, 1000, 59), 0n); // under a minute accrues nothing
  assert.equal(accruedInterest(1_000_000n, 1000, 365 * 86400), 100_000n); // 10% of 1 USDC over a year
});

test("collateral and credit conversions match the elastic proposal formula", () => {
  const cpcu = 10n ** 6n * 10n ** 38n / 3_000_000_000n; // offer #24: 30 WHBAR (8 dec) per 1 USDC (6 dec)
  const lock = collateralFor(2_000_000n, cpcu);
  assert.ok(lock >= 5_999_999_999n && lock <= 6_000_000_001n, String(lock));
  const credit = creditFor(6_000_000_000n, cpcu);
  assert.ok(credit >= 1_999_999n && credit <= 2_000_000n, String(credit));
  assert.ok(collateralFor(credit, cpcu) <= 6_000_000_000n); // never asks for more than offered
});

test("quote requests are validated before payment", () => {
  assert.deepEqual(parseQuoteRequest({ borrow: "usdc", amount: "5" }), { borrow: "USDC", by: "amount", value: "5", borrower: null });
  assert.equal(parseQuoteRequest({ borrow: "HBAR", collateral: 2 }).borrow, "WHBAR");
  assert.match(parseQuoteRequest({ borrow: "ETH", amount: "1" }).error, /borrow/);
  assert.match(parseQuoteRequest({ borrow: "USDC" }).error, /exactly one/);
  assert.match(parseQuoteRequest({ borrow: "USDC", amount: "1", collateral: "2" }).error, /exactly one/);
  assert.match(parseQuoteRequest({ borrow: "USDC", amount: "-1" }).error, /positive/);
  assert.match(parseQuoteRequest({ borrow: "USDC", amount: "1", borrower: "nope" }).error, /EVM address/);
});
