// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract MockERC20 is ERC20 {
    constructor() ERC20("Mock Token", "MOCK") {}

    function mint(address account, uint256 amount) external {
        _mint(account, amount);
    }
}

contract FeeOnTransferToken is ERC20 {
    constructor() ERC20("Tax Token", "TAX") {}

    function mint(address account, uint256 amount) external {
        _mint(account, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 tax = value / 100;
            super._update(from, to, value - tax);
            if (tax > 0) super._update(from, address(0), tax);
            return;
        }
        super._update(from, to, value);
    }
}

/// @dev Credits the full transfer amount, but burns an extra sender-side tax.
contract SenderTaxToken is ERC20 {
    constructor() ERC20("Sender Tax Token", "STAX") {}

    function mint(address account, uint256 amount) external {
        _mint(account, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 tax = value / 100;
            super._update(from, to, value);
            if (tax > 0) super._update(from, address(0), tax);
            return;
        }
        super._update(from, to, value);
    }
}

contract FalseReturnToken is ERC20 {
    constructor() ERC20("False Return Token", "FALSE") {}

    function mint(address account, uint256 amount) external {
        _mint(account, amount);
    }

    function transferFrom(address, address, uint256) public pure override returns (bool) {
        return false;
    }
}

contract NoOpToken is ERC20 {
    constructor() ERC20("No Operation Token", "NOOP") {}

    function mint(address account, uint256 amount) external {
        _mint(account, amount);
    }

    function transferFrom(address, address, uint256) public pure override returns (bool) {
        return true;
    }
}

contract ReenteringToken is ERC20 {
    address public router;
    address public nestedMerchant;
    bytes32 public nestedOrderId;
    bool public reentryAttempted;
    bool public nestedCallSucceeded;

    constructor() ERC20("Reentering Token", "REENTER") {}

    function configure(address router_, address merchant_, bytes32 orderId_) external {
        router = router_;
        nestedMerchant = merchant_;
        nestedOrderId = orderId_;
    }

    function mint(address account, uint256 amount) external {
        _mint(account, amount);
    }

    function transferFrom(address from, address to, uint256 value) public override returns (bool) {
        if (!reentryAttempted && router != address(0)) {
            reentryAttempted = true;
            (nestedCallSucceeded,) = router.call(
                abi.encodeWithSignature(
                    "payToken(address,address,uint256,bytes32,uint64)",
                    IERC20(address(this)),
                    nestedMerchant,
                    1,
                    nestedOrderId,
                    uint64(block.timestamp + 1 days)
                )
            );
        }
        return super.transferFrom(from, to, value);
    }
}

contract RejectNativeRecipient {
    receive() external payable {
        revert("no native payments");
    }
}

contract CountingNativeRecipient {
    uint256 public receiveCalls;
    uint256 public totalReceived;

    receive() external payable {
        receiveCalls += 1;
        totalReceived += msg.value;
    }
}

contract ReenteringNativeRecipient {
    address public immutable router;
    bytes32 public immutable nestedOrderId;
    bool public nestedCallSucceeded;

    constructor(address router_, bytes32 nestedOrderId_) {
        router = router_;
        nestedOrderId = nestedOrderId_;
    }

    receive() external payable {
        (nestedCallSucceeded,) = router.call{value: 1}(
            abi.encodeWithSignature("payNative(address,uint256,bytes32,uint64)", payable(address(this)), 1, nestedOrderId, uint64(block.timestamp + 1 days))
        );
    }
}
