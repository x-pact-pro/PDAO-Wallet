methods {
    function feeFor(uint256 merchantPrincipal) external returns (uint256) envfree;
    function feeRecipient() external returns (address) envfree;
    function paidOrderIds(address payer, bytes32 orderId) external returns (bool) envfree;
}

rule feeForMatchesTenPercentCeilingUpToOneMillion(uint256 merchantPrincipal) {
    require merchantPrincipal > 0;
    require merchantPrincipal <= 1000000;

    uint256 actualFee = currentContract.feeFor(merchantPrincipal);
    mathint principal = merchantPrincipal;
    mathint expectedFee = principal / 10 + (principal % 10 == 0 ? 0 : 1);

    assert actualFee == expectedFee;
    assert actualFee > 0;
    assert actualFee <= merchantPrincipal;
}

rule successfulNativePaymentIsSingleUse(
    address merchant,
    uint256 merchantPrincipal,
    bytes32 orderId,
    uint64 deadline
) {
    env first;
    env retry;

    require first.msg.sender == retry.msg.sender;
    require first.msg.sender != 0;
    require first.msg.sender != currentContract.feeRecipient();
    require first.msg.sender != currentContract;
    require merchant != 0;
    require merchant != first.msg.sender;
    require merchant != currentContract.feeRecipient();
    require merchant != currentContract;
    require merchantPrincipal > 0;
    require orderId != to_bytes32(0);
    require !currentContract.paidOrderIds(first.msg.sender, orderId);
    require first.block.timestamp <= deadline;
    require retry.block.timestamp <= deadline;

    uint256 fee = currentContract.feeFor(merchantPrincipal);
    mathint total = merchantPrincipal + fee;
    require total <= 2^256 - 1;
    require first.msg.value == total;

    currentContract.payNative@withrevert(first, merchant, merchantPrincipal, orderId, deadline);
    if (!lastReverted) {
        assert currentContract.paidOrderIds(first.msg.sender, orderId);

        currentContract.payNative@withrevert(retry, merchant, merchantPrincipal, orderId, deadline);
        assert lastReverted;
        assert currentContract.paidOrderIds(first.msg.sender, orderId);
    }
    assert true;
}

rule successfulTokenPaymentIsSingleUse(
    address token,
    address merchant,
    uint256 merchantPrincipal,
    bytes32 orderId,
    uint64 deadline
) {
    env first;
    env retry;

    require first.msg.sender == retry.msg.sender;
    require first.msg.sender != 0;
    require first.msg.sender != currentContract.feeRecipient();
    require first.msg.sender != currentContract;
    require merchant != 0;
    require merchant != first.msg.sender;
    require merchant != currentContract;
    require token != 0;
    require merchant != token;
    require merchantPrincipal > 0;
    require orderId != to_bytes32(0);
    require !currentContract.paidOrderIds(first.msg.sender, orderId);
    require first.block.timestamp <= deadline;
    require retry.block.timestamp <= deadline;

    currentContract.payToken@withrevert(first, token, merchant, merchantPrincipal, orderId, deadline);
    if (!lastReverted) {
        assert currentContract.paidOrderIds(first.msg.sender, orderId);

        currentContract.payToken@withrevert(retry, token, merchant, merchantPrincipal, orderId, deadline);
        assert lastReverted;
        assert currentContract.paidOrderIds(first.msg.sender, orderId);
    }
    assert true;
}
