// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IVektesWithdraw {
    function withdraw(address token, address to) external;
}

/// @notice Test helper for VEV-03: a contract that CANNOT receive a direct ETH push (its `receive`
///         reverts), forcing the protocol's push settlement to defer the payout to a withdrawable
///         credit instead of reverting. It can still recover that credit via `pull` → `withdraw`.
contract RejectingRecipient {
    receive() external payable {
        revert("RejectingRecipient: no direct ETH");
    }

    /// @notice Pull a previously-deferred credit out of the protocol to a chosen address.
    function pull(address vault, address token, address to) external {
        IVektesWithdraw(vault).withdraw(token, to);
    }
}
