// SPDX-License-Identifier: GPL-3.0-only
pragma solidity 0.8.16;

import { Script, console2 } from "forge-std/Script.sol";

import { TransparentUpgradeableProxy } from "openzeppelin/proxy/transparent/TransparentUpgradeableProxy.sol";
import { MultiTokenCategoryRegistry } from "MultiToken/MultiTokenCategoryRegistry.sol";

import { PWNConfig } from "pwn/config/PWNConfig.sol";
import { PWNHub } from "pwn/hub/PWNHub.sol";
import { PWNHubTags } from "pwn/hub/PWNHubTags.sol";
import { PWNSimpleLoan } from "pwn/loan/terms/simple/loan/PWNSimpleLoan.sol";
import { PWNSimpleLoanSimpleProposal } from "pwn/loan/terms/simple/proposal/PWNSimpleLoanSimpleProposal.sol";
import { PWNSimpleLoanListProposal } from "pwn/loan/terms/simple/proposal/PWNSimpleLoanListProposal.sol";
import { PWNSimpleLoanElasticProposal } from "pwn/loan/terms/simple/proposal/PWNSimpleLoanElasticProposal.sol";
import { PWNSimpleLoanDutchAuctionProposal } from "pwn/loan/terms/simple/proposal/PWNSimpleLoanDutchAuctionProposal.sol";
import { PWNLOAN } from "pwn/loan/token/PWNLOAN.sol";
import { PWNRevokedNonce } from "pwn/nonce/PWNRevokedNonce.sol";
import { PWNUtilizedCredit } from "pwn/utilized-credit/PWNUtilizedCredit.sol";

/// Deploys PWN v1.3 core to Hedera without PWNDeployer/CREATE2 and without the Chainlink proposal.
/// Hackathon setup: deployer is owner, admin and fee collector. Fee = 0.
///   forge script script/Deploy.s.sol --rpc-url hedera_testnet            # simulate
///   forge script script/Deploy.s.sol --rpc-url hedera_testnet --broadcast --slow
contract Deploy is Script {
    function run() external {
        uint256 pk = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address deployer = vm.addr(pk);
        // Proxy admin must differ from the caller of config functions (TransparentUpgradeableProxy rule).
        address proxyAdmin = vm.envOr("PROXY_ADMIN", address(0x000000000000000000000000000000000000dEaD));

        vm.startBroadcast(pk);

        MultiTokenCategoryRegistry categoryRegistry = new MultiTokenCategoryRegistry();
        PWNConfig configSingleton = new PWNConfig();
        PWNConfig config = PWNConfig(address(new TransparentUpgradeableProxy(
            address(configSingleton), proxyAdmin,
            abi.encodeWithSignature("initialize(address,uint16,address)", deployer, uint16(0), deployer)
        )));
        PWNHub hub = new PWNHub();
        PWNRevokedNonce revokedNonce = new PWNRevokedNonce(address(hub), PWNHubTags.NONCE_MANAGER);
        PWNUtilizedCredit utilizedCredit = new PWNUtilizedCredit(address(hub), PWNHubTags.LOAN_PROPOSAL);
        PWNLOAN loanToken = new PWNLOAN(address(hub));
        PWNSimpleLoan simpleLoan = new PWNSimpleLoan(address(hub), address(loanToken), address(config), address(revokedNonce), address(categoryRegistry));

        address[4] memory proposals = [
            address(new PWNSimpleLoanSimpleProposal(address(hub), address(revokedNonce), address(config), address(utilizedCredit))),
            address(new PWNSimpleLoanListProposal(address(hub), address(revokedNonce), address(config), address(utilizedCredit))),
            address(new PWNSimpleLoanElasticProposal(address(hub), address(revokedNonce), address(config), address(utilizedCredit))),
            address(new PWNSimpleLoanDutchAuctionProposal(address(hub), address(revokedNonce), address(config), address(utilizedCredit)))
        ];

        address[] memory a = new address[](10); bytes32[] memory t = new bytes32[](10);
        (a[0], t[0]) = (address(simpleLoan), PWNHubTags.ACTIVE_LOAN);
        (a[1], t[1]) = (address(simpleLoan), PWNHubTags.NONCE_MANAGER);
        for (uint256 i; i < 4; ++i) {
            (a[2 + 2 * i], t[2 + 2 * i]) = (proposals[i], PWNHubTags.LOAN_PROPOSAL);
            (a[3 + 2 * i], t[3 + 2 * i]) = (proposals[i], PWNHubTags.NONCE_MANAGER);
        }
        hub.setTags(a, t, true);

        vm.stopBroadcast();

        console2.log("categoryRegistry ", address(categoryRegistry));
        console2.log("config (proxy)   ", address(config));
        console2.log("hub              ", address(hub));
        console2.log("revokedNonce     ", address(revokedNonce));
        console2.log("utilizedCredit   ", address(utilizedCredit));
        console2.log("loanToken (LOAN) ", address(loanToken));
        console2.log("simpleLoan       ", address(simpleLoan));
        console2.log("simpleProposal   ", proposals[0]);
        console2.log("listProposal     ", proposals[1]);
        console2.log("elasticProposal  ", proposals[2]);
        console2.log("dutchAuction     ", proposals[3]);
    }
}
