// Explicitly associates an HTS token with team accounts. The Circle testnet faucet silently refunds
// payouts to accounts that only rely on automatic association, so USDC must be associated by hand.
// Usage: node associate-token.mjs [TOKEN_ID] [ROLE ...]   (roles: DEPLOYER, LENDER_AGENT, BORROWER_AGENT)
import { Client, PrivateKey, AccountId, TokenAssociateTransaction, Status } from "@hiero-ledger/sdk";
import dotenv from "dotenv";
dotenv.config({ path: new URL("../.env", import.meta.url) });

const [tokenId = "0.0.429274", ...args] = process.argv.slice(2); // default: Circle testnet USDC
const roles = args.length ? args : ["DEPLOYER", "LENDER_AGENT", "BORROWER_AGENT"];

for (const role of roles) {
  const id = AccountId.fromString(process.env[`${role}_ACCOUNT_ID`]);
  const key = PrivateKey.fromStringECDSA(process.env[`${role}_PRIVATE_KEY`]);
  const client = Client.forTestnet().setOperator(id, key);
  try {
    const tx = await new TokenAssociateTransaction().setAccountId(id).setTokenIds([tokenId])
      .freezeWith(client).sign(key);
    const resp = await tx.execute(client);
    const receipt = await resp.getReceipt(client);
    console.log(role, id.toString(), receipt.status.toString(), resp.transactionId.toString());
  } catch (e) {
    const already = e.status === Status.TokenAlreadyAssociatedToAccount;
    console.log(role, id.toString(), already ? "ALREADY_ASSOCIATED" : `FAILED: ${e.message}`);
  } finally {
    client.close();
  }
}
