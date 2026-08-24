// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title MockV3Aggregator
 * @notice Minimal Chainlink-compatible price feed for tests.
 * @dev Always reports `block.timestamp` as updatedAt so it never reads as stale.
 */
contract MockV3Aggregator {
    uint8 public decimals;
    int256 public answer;
    uint256 public updatedAtOverride; // 0 => report block.timestamp (always fresh)

    constructor(uint8 _decimals, int256 _answer) {
        decimals = _decimals;
        answer = _answer;
    }

    function setAnswer(int256 _answer) external {
        answer = _answer;
    }

    /// @notice Force a fixed updatedAt to simulate a stale feed (0 = fresh)
    function setUpdatedAt(uint256 _updatedAt) external {
        updatedAtOverride = _updatedAt;
    }

    function latestRoundData()
        external
        view
        returns (uint80, int256, uint256, uint256, uint80)
    {
        uint256 ts = updatedAtOverride == 0 ? block.timestamp : updatedAtOverride;
        return (1, answer, ts, ts, 1);
    }
}
