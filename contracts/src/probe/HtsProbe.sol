// SPDX-License-Identifier: MIT
pragma solidity 0.8.16;

import { MultiToken } from "MultiToken/MultiToken.sol";
import { ERC165Checker } from "openzeppelin/utils/introspection/ERC165Checker.sol";

// Runs checks in constructor and returns results as "runtime code" so it can be eth_call-ed without deploying.
contract HtsProbe {
    constructor(address token, uint8 category) {
        uint256 size; assembly { size := extcodesize(token) }
        bool erc165 = ERC165Checker.supportsERC165(token);
        bool valid = MultiToken.isValid(MultiToken.Asset(MultiToken.Category(category), token, 0, 0));
        (bool okDec, bytes memory dec) = token.staticcall(abi.encodeWithSignature("decimals()"));
        (bool okNonces, bytes memory rn) = token.staticcall(abi.encodeWithSignature("nonces(address)", address(this)));
        (bool okDS, bytes memory rd) = token.staticcall(abi.encodeWithSignature("DOMAIN_SEPARATOR()"));
        bytes memory out = abi.encode(size, erc165, valid, okDec, okDec && dec.length >= 32 ? abi.decode(dec, (uint256)) : 0, okNonces && rn.length == 32, okDS && rd.length == 32);
        assembly { return(add(out, 0x20), mload(out)) }
    }
}
