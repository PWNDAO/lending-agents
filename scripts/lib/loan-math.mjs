// PWN v1.3 loan math, shared by the x402 gateway and the borrower web app (borrower-app/).
// Pure integer arithmetic; no imports, so a browser bundle can use it unchanged.

/**
 * Interest for a PWN v1.3 elastic loan. Accrues per whole minute:
 * principal * APR(2 decimals) * minutes / (100 * 100 * minutes per year).
 * @param {bigint|number|string} principal in the credit token's smallest unit
 * @param {bigint|number|string} apr e.g. 1000 for 10.00%
 * @param {bigint|number|string} seconds elapsed
 * @returns {bigint}
 */
export const accruedInterest = (principal, apr, seconds) =>
  BigInt(principal) * BigInt(apr) * (BigInt(seconds) / 60n) / (10_000n * 525_600n);

/**
 * PWNSimpleLoanElasticProposal.getCollateralAmount: credit * 1e38 / creditPerCollateralUnit, rounded down.
 * @param {bigint|number|string} credit in the credit token's smallest unit
 * @param {bigint|number|string} cpcu credit per 1e18 collateral units
 * @returns {bigint}
 */
export const collateralFor = (credit, cpcu) => BigInt(credit) * 10n ** 38n / BigInt(cpcu);

/**
 * Inverse of collateralFor: how much credit a given collateral buys.
 * @param {bigint|number|string} collateral in the collateral token's smallest unit
 * @param {bigint|number|string} cpcu credit per 1e18 collateral units
 * @returns {bigint}
 */
export const creditFor = (collateral, cpcu) => BigInt(collateral) * BigInt(cpcu) / 10n ** 38n;
