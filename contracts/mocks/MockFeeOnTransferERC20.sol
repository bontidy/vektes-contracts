// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/**
 * @title MockFeeOnTransferERC20
 * @notice Test token that skims a fee on every transfer (recipient receives less
 *         than `value`). Used to verify balance-delta accounting keeps the
 *         protocol solvent against fee-on-transfer tokens.
 */
contract MockFeeOnTransferERC20 is ERC20 {
    uint256 public immutable feeBps; // e.g. 100 = 1%
    address public constant SINK = 0x000000000000000000000000000000000000dEaD;

    constructor(uint256 _feeBps) ERC20("FeeOnTransfer", "FEE") {
        feeBps = _feeBps;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        // Apply the fee only on real transfers (not mint/burn).
        if (from != address(0) && to != address(0) && feeBps > 0) {
            uint256 fee = (value * feeBps) / 10000;
            super._update(from, to, value - fee);
            super._update(from, SINK, fee);
        } else {
            super._update(from, to, value);
        }
    }
}
