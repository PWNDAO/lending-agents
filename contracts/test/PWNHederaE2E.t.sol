// SPDX-License-Identifier: GPL-3.0-only
pragma solidity 0.8.16;

import { Test } from "forge-std/Test.sol";
import { Hsc } from "hedera-forking/Hsc.sol";

import { TransparentUpgradeableProxy } from "openzeppelin/proxy/transparent/TransparentUpgradeableProxy.sol";
import { IERC20 } from "openzeppelin/token/ERC20/IERC20.sol";
import { MultiToken } from "MultiToken/MultiToken.sol";
import { MultiTokenCategoryRegistry } from "MultiToken/MultiTokenCategoryRegistry.sol";

import { T20 } from "pwn-test/helper/T20.sol";
import { PWNConfig } from "pwn/config/PWNConfig.sol";
import { PWNHub } from "pwn/hub/PWNHub.sol";
import { PWNHubTags } from "pwn/hub/PWNHubTags.sol";
import { PWNSimpleLoan } from "pwn/loan/terms/simple/loan/PWNSimpleLoan.sol";
import { PWNSimpleLoanSimpleProposal } from "pwn/loan/terms/simple/proposal/PWNSimpleLoanSimpleProposal.sol";
import { PWNLOAN } from "pwn/loan/token/PWNLOAN.sol";
import { PWNRevokedNonce } from "pwn/nonce/PWNRevokedNonce.sol";
import { PWNUtilizedCredit } from "pwn/utilized-credit/PWNUtilizedCredit.sol";

interface IHRC719 { function associate() external returns (uint256); }
interface IHTS { function associateToken(address account, address token) external returns (int64); }

/// End-to-end PWN loan on a Hedera testnet fork with HTS emulation (hashgraph/hedera-forking).
/// Run: forge test --fork-url https://testnet.hashio.io/api -vv
contract PWNHederaE2E is Test {
    address constant USDC = 0x0000000000000000000000000000000000068cDa;  // testnet USDC, HTS fungible 0.0.429274, 6 dec
    address WHBAR; // plain EVM ERC20 stand-in (real WHBAR bytecode uses opcodes newer than london, not runnable in this fork setup)
    address constant HTS = address(0x167);

    uint256 lenderPK = 777;  address lender = vm.addr(lenderPK);
    uint256 borrowerPK = 888; address borrower = vm.addr(borrowerPK);
    address timelock = makeAddr("protocolTimelock");
    address feeCollector = makeAddr("feeCollector");

    PWNHub hub; PWNConfig config; PWNLOAN loanToken; PWNRevokedNonce revokedNonce;
    PWNUtilizedCredit utilizedCredit; PWNSimpleLoan simpleLoan; PWNSimpleLoanSimpleProposal proposalContract;
    MultiTokenCategoryRegistry categoryRegistry;

    function setUp() public {
        Hsc.htsSetup();
        WHBAR = address(new T20());
        assertEq(block.chainid, 296, "run against Hedera testnet fork");
        // Testnet now serves HTS token code as an EIP-7702-style designator (0xef0100..0167); the emulator expects
        // the classic HIP-719 proxy, so etch it at the token address.
        vm.etch(USDC, vm.parseBytes(vm.replace(
            "0x6080604052348015600f57600080fd5b506000610167905077618dc65efefefefefefefefefefefefefefefefefefefefe600052366000602037600080366018016008845af43d806000803e8160008114605857816000f35b816000fdfea2646970667358221220d8378feed472ba49a0005514ef7087017f707b45fb9bf56bb81bb93ff19a238b64736f6c634300080b0033",
            "fefefefefefefefefefefefefefefefefefefefe", "0000000000000000000000000000000000068cda")));

        vm.prank(timelock); categoryRegistry = new MultiTokenCategoryRegistry();
        PWNConfig singleton = new PWNConfig();
        config = PWNConfig(address(new TransparentUpgradeableProxy(
            address(singleton), makeAddr("adminTimelock"),
            abi.encodeWithSignature("initialize(address,uint16,address)", timelock, uint16(100), feeCollector) // 1% fee
        )));
        vm.prank(timelock); hub = new PWNHub();
        revokedNonce = new PWNRevokedNonce(address(hub), PWNHubTags.NONCE_MANAGER);
        utilizedCredit = new PWNUtilizedCredit(address(hub), PWNHubTags.LOAN_PROPOSAL);
        loanToken = new PWNLOAN(address(hub));
        simpleLoan = new PWNSimpleLoan(address(hub), address(loanToken), address(config), address(revokedNonce), address(categoryRegistry));
        proposalContract = new PWNSimpleLoanSimpleProposal(address(hub), address(revokedNonce), address(config), address(utilizedCredit));

        address[] memory a = new address[](4); bytes32[] memory t = new bytes32[](4);
        (a[0], t[0]) = (address(simpleLoan), PWNHubTags.ACTIVE_LOAN);
        (a[1], t[1]) = (address(simpleLoan), PWNHubTags.NONCE_MANAGER);
        (a[2], t[2]) = (address(proposalContract), PWNHubTags.LOAN_PROPOSAL);
        (a[3], t[3]) = (address(proposalContract), PWNHubTags.NONCE_MANAGER);
        vm.prank(timelock); hub.setTags(a, t, true);

        // HTS association for every party that will hold USDC (vault = simpleLoan)
        _associate(lender); _associate(borrower); _associate(feeCollector);
        _associate(address(simpleLoan)); // on real network: SimpleLoan must do this itself (or be deployed with auto-associations)
    }

    function _associate(address who) internal {
        vm.prank(who); assertEq(IHTS(HTS).associateToken(who, USDC), 22, "associate failed");
    }

    function _proposal(address collAddr, uint256 collAmount, address credAddr, uint256 credAmount, uint256 interest)
        internal view returns (PWNSimpleLoanSimpleProposal.Proposal memory)
    {
        return PWNSimpleLoanSimpleProposal.Proposal({
            collateralCategory: MultiToken.Category.ERC20, collateralAddress: collAddr, collateralId: 0, collateralAmount: collAmount,
            checkCollateralStateFingerprint: false, collateralStateFingerprint: bytes32(0),
            creditAddress: credAddr, creditAmount: credAmount, availableCreditLimit: 0, utilizedCreditId: 0,
            fixedInterestAmount: interest, accruingInterestAPR: 0, durationOrDate: 7 days,
            expiration: uint40(block.timestamp + 1 days), allowedAcceptor: borrower, proposer: lender,
            proposerSpecHash: simpleLoan.getLenderSpecHash(PWNSimpleLoan.LenderSpec(lender)),
            isOffer: true, refinancingLoanId: 0, nonceSpace: 0, nonce: 0, loanContract: address(simpleLoan)
        });
    }

    function _create(PWNSimpleLoanSimpleProposal.Proposal memory p) internal returns (uint256) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(lenderPK, proposalContract.getProposalHash(p)); // EIP-712, chainId 296
        bytes memory data = proposalContract.encodeProposalData(p);
        vm.prank(borrower);
        return simpleLoan.createLOAN({
            proposalSpec: PWNSimpleLoan.ProposalSpec(address(proposalContract), data, new bytes32[](0), abi.encodePacked(r, s, v)),
            lenderSpec: PWNSimpleLoan.LenderSpec(lender),
            callerSpec: PWNSimpleLoan.CallerSpec(0, false, 0),
            extra: ""
        });
    }

    function _fundWHBAR(address who, uint256 amount) internal {
        T20(WHBAR).mint(who, amount);
    }

    function test_htsTokenIsValidAsset() public {
        assertTrue(simpleLoan.isValidAsset(MultiToken.ERC20(USDC, 1)), "HTS USDC rejected");
        assertTrue(simpleLoan.isValidAsset(MultiToken.ERC20(WHBAR, 1)), "WHBAR rejected");
    }

    /// Lender lends 100 USDC (HTS), borrower locks 1000 WHBAR, repays 105 USDC.
    function test_htsCredit_repay() public {
        deal(USDC, lender, 100e6);
        _fundWHBAR(borrower, 1000e8);
        vm.prank(lender); IERC20(USDC).approve(address(simpleLoan), 100e6);
        vm.prank(borrower); IERC20(WHBAR).approve(address(simpleLoan), 1000e8);

        uint256 loanId = _create(_proposal(WHBAR, 1000e8, USDC, 100e6, 5e6));
        assertEq(IERC20(USDC).balanceOf(borrower), 99e6, "borrower got credit minus 1% fee");
        assertEq(IERC20(USDC).balanceOf(feeCollector), 1e6);
        assertEq(IERC20(WHBAR).balanceOf(address(simpleLoan)), 1000e8, "collateral in vault");

        skip(3 days);
        deal(USDC, borrower, 105e6);
        vm.prank(borrower); IERC20(USDC).approve(address(simpleLoan), 105e6);
        vm.prank(borrower); simpleLoan.repayLOAN(loanId);
        assertEq(IERC20(WHBAR).balanceOf(borrower), 1000e8, "collateral returned");
        // v1.3 auto-claims to the original lender on repayment (HTS transfer vault -> lender)
        assertEq(IERC20(USDC).balanceOf(lender), 105e6, "lender received principal + interest");
        assertEq(IERC20(USDC).balanceOf(address(simpleLoan)), 0, "vault empty");
    }

    /// HTS token as collateral, lender claims it after default.
    function test_htsCollateral_default() public {
        deal(USDC, borrower, 500e6);
        _fundWHBAR(lender, 1000e8);
        vm.prank(lender); IERC20(WHBAR).approve(address(simpleLoan), 1000e8);
        vm.prank(borrower); IERC20(USDC).approve(address(simpleLoan), 500e6);

        uint256 loanId = _create(_proposal(USDC, 500e6, WHBAR, 1000e8, 50e8));
        assertEq(IERC20(USDC).balanceOf(address(simpleLoan)), 500e6, "HTS collateral in vault");

        skip(8 days);
        vm.prank(lender); simpleLoan.claimLOAN(loanId);
        assertEq(IERC20(USDC).balanceOf(lender), 500e6, "lender seized HTS collateral");
    }

    /// Fails if vault is not associated — documents why association matters (emulator may not enforce it).
    function test_unassociatedVault_note() public {
        address fresh = makeAddr("fresh");
        deal(USDC, lender, 1e6);
        vm.prank(lender);
        try IERC20(USDC).transfer(fresh, 1e6) returns (bool ok) { emit log_named_string("emulator enforces association", ok ? "NO (transfer to unassociated succeeded)" : "returned false"); }
        catch { emit log_string("emulator enforces association: YES (reverted)"); }
    }
}
