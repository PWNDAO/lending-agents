// Creates a plain HTS fungible token (no custom fees, no KYC/freeze/pause/admin keys) with the deployer as treasury.
// Usage: node create-test-token.mjs [SYMBOL] [NAME] [DECIMALS] [SUPPLY_WHOLE_UNITS]
import { Client, PrivateKey, AccountId, TokenCreateTransaction, TokenType, TokenSupplyType } from "@hiero-ledger/sdk";
import dotenv from "dotenv";
dotenv.config({ path: new URL("../.env", import.meta.url) });

const [symbol = "tUSD", name = "PWN Hackathon Test USD", decimals = "6", supply = "1000000"] = process.argv.slice(2);
const operatorId = AccountId.fromString(process.env.DEPLOYER_ACCOUNT_ID);
const operatorKey = PrivateKey.fromStringECDSA(process.env.DEPLOYER_PRIVATE_KEY);
const client = Client.forTestnet().setOperator(operatorId, operatorKey);

const tx = await new TokenCreateTransaction()
  .setTokenName(name).setTokenSymbol(symbol)
  .setTokenType(TokenType.FungibleCommon)
  .setDecimals(Number(decimals))
  .setInitialSupply(BigInt(supply) * 10n ** BigInt(decimals))
  .setSupplyType(TokenSupplyType.Infinite)
  .setTreasuryAccountId(operatorId)
  .freezeWith(client).sign(operatorKey);
const receipt = await (await tx.execute(client)).getReceipt(client);
const tokenId = receipt.tokenId;
console.log(JSON.stringify({ symbol, tokenId: tokenId.toString(), evmAddress: "0x" + tokenId.toSolidityAddress(), decimals: Number(decimals) }));
client.close();
