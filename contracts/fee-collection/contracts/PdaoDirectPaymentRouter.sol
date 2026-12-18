// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title PDAO Direct Payment Router
/// @notice Atomically pays a public merchant and the fixed PDAO platform fee.
/// @dev Deploy one instance per EVM chain with that chain's independently verified treasury.
///      The contract is non-custodial and has no owner, admin, upgrade, or withdrawal path.
contract PdaoDirectPaymentRouter is ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct TokenBalanceSnapshot {
        uint256 payer;
        uint256 merchant;
        uint256 treasury;
    }

    uint256 public constant FEE_BPS = 1_000;
    uint256 public constant BPS_DENOMINATOR = 10_000;
    uint256 public constant MAX_ALLOWED_TOKENS = 32;

    address public immutable feeRecipient;
    address[] public paymentTokens;
    mapping(address token => bool allowed) public isPaymentToken;
    mapping(address payer => mapping(bytes32 orderId => bool paid)) public paidOrderIds;

    error InvalidAddress();
    error InvalidAmount();
    error InvalidOrderId();
    error AmountOverflow();
    error ExpiredOrder();
    error OrderAlreadyPaid();
    error IncorrectNativeValue();
    error NativeTransferFailed();
    error UnsupportedToken();
    error TooManyTokens();
    error InexactTokenTransfer();

    event PaymentSettled(
        bytes32 indexed orderId,
        address indexed payer,
        address indexed merchant,
        address asset,
        uint256 merchantPrincipal,
        uint256 pdaoFee,
        uint64 deadline
    );
    event PaymentTokenEnabled(address indexed token);

    constructor(address feeRecipient_, address[] memory paymentTokens_) {
        // Reject the router itself as treasury. Constructor arguments can predict
        // CREATE addresses, and a transfer to this contract would be unrecoverable.
        if (feeRecipient_ == address(0) || feeRecipient_ == address(this)) revert InvalidAddress();
        if (paymentTokens_.length > MAX_ALLOWED_TOKENS) revert TooManyTokens();
        feeRecipient = feeRecipient_;
        for (uint256 i; i < MAX_ALLOWED_TOKENS; ++i) {
            if (i == paymentTokens_.length) break;
            address token = paymentTokens_[i];
            if (token == feeRecipient_) revert InvalidAddress();
            if (token == address(0) || token.code.length == 0 || isPaymentToken[token]) revert UnsupportedToken();
            isPaymentToken[token] = true;
            paymentTokens.push(token);
            emit PaymentTokenEnabled(token);
        }
    }

    function paymentTokenCount() external view returns (uint256) {
        return paymentTokens.length;
    }

    /// @notice Calculates a fee that rounds up to the asset's smallest unit.
    function feeFor(uint256 merchantPrincipal) public pure returns (uint256) {
        if (merchantPrincipal == 0) revert InvalidAmount();
        return Math.mulDiv(merchantPrincipal, FEE_BPS, BPS_DENOMINATOR, Math.Rounding.Ceil);
    }

    /// @notice Pays the merchant principal and the PDAO fee in native currency atomically.
    function payNative(
        address payable merchant,
        uint256 merchantPrincipal,
        bytes32 orderId,
        uint64 deadline
    ) external payable nonReentrant returns (uint256 pdaoFee) {
        _validate(merchant, merchantPrincipal, orderId, deadline);
        pdaoFee = feeFor(merchantPrincipal);
        if (merchantPrincipal > type(uint256).max - pdaoFee) revert AmountOverflow();
        uint256 total = merchantPrincipal + pdaoFee;
        if (msg.value != total) revert IncorrectNativeValue();

        paidOrderIds[msg.sender][orderId] = true;
        if (merchant == feeRecipient) {
            _sendNative(merchant, total);
        } else {
            _sendNative(merchant, merchantPrincipal);
            _sendNative(payable(feeRecipient), pdaoFee);
        }

        emit PaymentSettled(orderId, msg.sender, merchant, address(0), merchantPrincipal, pdaoFee, deadline);
    }

    /// @notice Transfers an ERC-20 principal and fee directly from the payer to both recipients.
    /// @dev The payer must approve this router for exactly the displayed total first.
    ///      Only constructor-allowlisted assets can be used. Exact balance deltas reject
    ///      common fee-on-transfer behavior; token addresses still require issuer review.
    function payToken(
        IERC20 token,
        address merchant,
        uint256 merchantPrincipal,
        bytes32 orderId,
        uint64 deadline
    ) external nonReentrant returns (uint256 pdaoFee) {
        _validate(merchant, merchantPrincipal, orderId, deadline);
        if (merchant == address(token)) revert InvalidAddress();
        if (!isPaymentToken[address(token)]) revert UnsupportedToken();
        pdaoFee = feeFor(merchantPrincipal);
        if (merchantPrincipal > type(uint256).max - pdaoFee) revert AmountOverflow();
        uint256 totalDebit = merchantPrincipal + pdaoFee;

        TokenBalanceSnapshot memory beforeBalances = _snapshotTokenBalances(token, msg.sender, merchant);
        paidOrderIds[msg.sender][orderId] = true;
        if (merchant == feeRecipient) {
            token.safeTransferFrom(msg.sender, merchant, totalDebit);
        } else {
            token.safeTransferFrom(msg.sender, merchant, merchantPrincipal);
            token.safeTransferFrom(msg.sender, feeRecipient, pdaoFee);
        }
        _validateTokenBalanceDeltas(token, merchant, totalDebit, merchantPrincipal, pdaoFee, beforeBalances);

        emit PaymentSettled(orderId, msg.sender, merchant, address(token), merchantPrincipal, pdaoFee, deadline);
    }

    receive() external payable {
        revert IncorrectNativeValue();
    }

    fallback() external payable {
        revert IncorrectNativeValue();
    }

    function _validate(address merchant, uint256 merchantPrincipal, bytes32 orderId, uint64 deadline) private view {
        // The merchant may be the treasury; when they match, settlement combines
        // principal and fee into one transfer. Both destinations stay distinct from the payer.
        if (merchant == address(0) || merchant == msg.sender || feeRecipient == msg.sender ||
            merchant == address(this)) revert InvalidAddress();
        if (merchantPrincipal == 0) revert InvalidAmount();
        if (orderId == bytes32(0)) revert InvalidOrderId();
        if (block.timestamp > deadline) revert ExpiredOrder();
        if (paidOrderIds[msg.sender][orderId]) revert OrderAlreadyPaid();
    }

    function _sendNative(address payable recipient, uint256 amount) private {
        (bool success,) = recipient.call{value: amount}("");
        if (!success) revert NativeTransferFailed();
    }

    function _snapshotTokenBalances(IERC20 token, address payer, address merchant)
        private
        view
        returns (TokenBalanceSnapshot memory snapshot)
    {
        snapshot.payer = token.balanceOf(payer);
        snapshot.merchant = token.balanceOf(merchant);
        snapshot.treasury = token.balanceOf(feeRecipient);
    }

    function _validateTokenBalanceDeltas(
        IERC20 token,
        address merchant,
        uint256 totalDebit,
        uint256 merchantPrincipal,
        uint256 pdaoFee,
        TokenBalanceSnapshot memory beforeBalances
    ) private view {
        uint256 payerAfter = token.balanceOf(msg.sender);
        uint256 merchantAfter = token.balanceOf(merchant);
        if (merchant == feeRecipient) {
            if (payerAfter > beforeBalances.payer || beforeBalances.payer - payerAfter != totalDebit ||
                merchantAfter < beforeBalances.merchant || merchantAfter - beforeBalances.merchant != totalDebit) {
                revert InexactTokenTransfer();
            }
            return;
        }

        uint256 treasuryAfter = token.balanceOf(feeRecipient);
        // Exact recipient deltas alone do not catch tokens that debit an extra
        // sender-side tax while crediting both destinations the requested amounts.
        if (payerAfter > beforeBalances.payer || beforeBalances.payer - payerAfter != totalDebit ||
            merchantAfter < beforeBalances.merchant || merchantAfter - beforeBalances.merchant != merchantPrincipal ||
            treasuryAfter < beforeBalances.treasury || treasuryAfter - beforeBalances.treasury != pdaoFee) {
            revert InexactTokenTransfer();
        }
    }
}
