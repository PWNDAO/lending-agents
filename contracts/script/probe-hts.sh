#!/bin/bash
# Simulates calls against REAL Hedera testnet (mirror-node eth_call) — no account / HBAR needed.
# Usage: cd contracts && ./script/probe-hts.sh
set -u
R=${HEDERA_RPC_URL:-https://testnet.hashio.io/api}; G="--gas-limit 3000000"
USDC=0x0000000000000000000000000000000000068cda   # testnet USDC (HTS fungible 0.0.429274)
NFT=0x0000000000000000000000000000000000b2bad2    # plain HTS NFT 0.0.11713234 (no KYC/freeze/fees)
NFT_OWNER=0x0000000000000000000000000000000000b2bae6; NFT_SERIAL=2
HOLDER=0xd34da5c978b01d5893e9296766c1841f8c95997e  # USDC holder, ECDSA account
OTHER=0x0000000000000000000000000000000000b2c149   # another account
UNASSOC=0xb1F616b8134F602c3Bb465fB5b5e6565cCAd37Ed # WHBAR contract, not associated with USDC/NFT

c(){ out=$(cast call $G --rpc-url $R "$@" 2>&1); r=$(echo "$out" | grep -oE 'reverted: [A-Z_, ]+' | head -1); [ -n "$r" ] && echo "  REVERT  $r" || { echo "$out" | grep -q Error && echo "  ERROR   $(echo "$out" | head -1)" || echo "  OK      ${out:-<empty>}"; }; }
probe(){ forge build -q >/dev/null; BC=$(forge inspect HtsProbe bytecode); A=$(cast abi-encode "f(address,uint8)" $1 $2)
  out=$(cast call --gas-limit 10000000 --rpc-url $R --create "${BC}${A#0x}" 2>&1)
  echo "  [codesize, erc165, MultiToken.isValid, decimals ok, decimals, permit nonces(), DOMAIN_SEPARATOR()]"
  echo "  $(cast abi-decode "f()(uint256,bool,bool,bool,uint256,bool,bool)" "$out" 2>/dev/null | tr '\n' ' ' || echo "$out" | head -1)"; }

echo "== HtsProbe: USDC (HTS fungible) as ERC20"; probe $USDC 0
echo "== HtsProbe: HTS NFT as ERC721";            probe $NFT 1
echo "== USDC transfer holder -> account";               c --from $HOLDER $USDC "transfer(address,uint256)(bool)" $OTHER 100
echo "== USDC transfer holder -> unassociated contract"; c --from $HOLDER $USDC "transfer(address,uint256)(bool)" $UNASSOC 100
echo "== USDC transfer > balance";                       c --from $HOLDER $USDC "transfer(address,uint256)(bool)" $OTHER 999999999999
echo "== USDC transferFrom without allowance";           c --from $OTHER $USDC "transferFrom(address,address,uint256)(bool)" $HOLDER $OTHER 100
echo "== USDC supportsInterface(ERC165)  [unsupported selector]"; c $USDC "supportsInterface(bytes4)" 0x01ffc9a7
echo "== USDC permit(...)                [unsupported selector]"; c --from $HOLDER $USDC "permit(address,address,uint256,uint256,uint8,bytes32,bytes32)" $HOLDER $OTHER 1 99999999999 27 0x0000000000000000000000000000000000000000000000000000000000000001 0x0000000000000000000000000000000000000000000000000000000000000001
echo "== NFT transferFrom owner -> account";             c --from $NFT_OWNER $NFT "transferFrom(address,address,uint256)" $NFT_OWNER $HOLDER $NFT_SERIAL
echo "== NFT transferFrom owner -> unassociated contract"; c --from $NFT_OWNER $NFT "transferFrom(address,address,uint256)" $NFT_OWNER $UNASSOC $NFT_SERIAL
echo "== NFT safeTransferFrom(a,a,u,bytes) [unsupported]"; c --from $NFT_OWNER $NFT "safeTransferFrom(address,address,uint256,bytes)" $NFT_OWNER $HOLDER $NFT_SERIAL 0x
echo "== NFT safeTransferFrom -> unassociated contract (would revert if executed)"; c --from $NFT_OWNER $NFT "safeTransferFrom(address,address,uint256,bytes)" $NFT_OWNER $UNASSOC $NFT_SERIAL 0x
