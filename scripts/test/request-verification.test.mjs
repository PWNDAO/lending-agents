import test from "node:test";
import assert from "node:assert/strict";
import { Wallet } from "ethers";
import { provider, signRequestMessage, verifyRequest } from "../lib/pwn.mjs";

test("a temporary RPC failure does not invalidate a signed borrower request", async t => {
  const block = t.mock.method(provider, "getBlock", async () => ({ timestamp: 1000 }));
  const request = await signRequestMessage(Wallet.createRandom(), {
    credit: "USDC", creditAmount: "2", collateral: "WHBAR", collateralAmount: "60",
    maxInterest: "0.01", durationSec: 86400,
  });
  block.mock.mockImplementation(async () => { throw new Error("RPC unavailable"); });
  await assert.rejects(verifyRequest(request), /RPC unavailable/);
  assert.match(await verifyRequest({ ...request, note: "changed" }), /bad signature/);
  block.mock.mockImplementation(async () => ({ timestamp: request.expiresAt }));
  assert.equal(await verifyRequest(request), "expired");
});
