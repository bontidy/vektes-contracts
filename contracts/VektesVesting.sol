// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/access/Ownable2Step.sol";

/**
 * @title VektesVesting
 * @notice Token vesting contract for Vektes Protocol allocations
 * @dev Supports cliff + linear vesting schedules
 * 
 * Vesting Schedules:
 *   - Team: 1-year cliff, 3-year linear vest
 *   - Treasury: 6-month cliff, 3-year linear vest
 *   - Advisors: 1-year cliff, 2-year linear vest
 *   - Community: 10% at launch, rest over 4 years
 *   - Early Supporters: 25% at launch, rest over 1 year
 */
contract VektesVesting is Ownable2Step {
    using SafeERC20 for IERC20;

    struct VestingSchedule {
        address beneficiary;
        uint256 totalAmount;
        uint256 released;
        uint256 startTime;
        uint256 cliffDuration;  // seconds
        uint256 vestingDuration; // total seconds (including cliff)
        uint256 initialRelease; // percentage released at TGE (0-100)
        bool revocable;
        bool revoked;
    }

    IERC20 public immutable token;
    
    mapping(bytes32 => VestingSchedule) public schedules;
    bytes32[] public scheduleIds;

    event VestingScheduleCreated(
        bytes32 indexed scheduleId,
        address indexed beneficiary,
        uint256 totalAmount,
        uint256 cliffDuration,
        uint256 vestingDuration,
        uint256 initialRelease
    );
    event TokensReleased(bytes32 indexed scheduleId, address indexed beneficiary, uint256 amount);
    event VestingRevoked(bytes32 indexed scheduleId, uint256 refundedAmount);

    /// @notice Deploy the vesting contract for a given token.
    /// @param _token The ERC-20 token to vest (non-zero).
    constructor(address _token) Ownable(msg.sender) {
        require(_token != address(0), "Zero token address");
        token = IERC20(_token);
    }

    /**
     * @notice Create a new vesting schedule and pull `totalAmount` tokens from the owner.
     * @param beneficiary Address that will receive the vested tokens.
     * @param totalAmount Total tokens to vest under this schedule.
     * @param startTime Unix timestamp when vesting begins (and the TGE release unlocks).
     * @param cliffDuration Seconds after startTime before linear vesting begins.
     * @param vestingDuration Total seconds (including the cliff) over which tokens fully vest.
     * @param initialRelease Percentage (0-100) unlocked immediately at startTime (TGE).
     * @param revocable Whether the owner may revoke and reclaim the unvested remainder.
     * @return scheduleId Deterministic id for the created schedule.
     */
    function createSchedule(
        address beneficiary,
        uint256 totalAmount,
        uint256 startTime,
        uint256 cliffDuration,
        uint256 vestingDuration,
        uint256 initialRelease,
        bool revocable
    ) external onlyOwner returns (bytes32) {
        require(beneficiary != address(0), "Zero beneficiary");
        require(totalAmount > 0, "Zero amount");
        require(vestingDuration > cliffDuration, "Vesting must exceed cliff"); // VEK-06
        require(initialRelease <= 100, "Initial release > 100%");

        // VEK-03: include a per-schedule nonce so identical (beneficiary, amount, timestamp)
        // grants get distinct ids, and reject any id collision defensively.
        bytes32 scheduleId = keccak256(
            abi.encodePacked(beneficiary, totalAmount, block.timestamp, scheduleIds.length)
        );
        require(schedules[scheduleId].beneficiary == address(0), "Schedule exists");

        schedules[scheduleId] = VestingSchedule({
            beneficiary: beneficiary,
            totalAmount: totalAmount,
            released: 0,
            startTime: startTime,
            cliffDuration: cliffDuration,
            vestingDuration: vestingDuration,
            initialRelease: initialRelease,
            revocable: revocable,
            revoked: false
        });

        scheduleIds.push(scheduleId);

        // Transfer tokens to this contract for vesting
        token.safeTransferFrom(msg.sender, address(this), totalAmount);

        emit VestingScheduleCreated(
            scheduleId, beneficiary, totalAmount, 
            cliffDuration, vestingDuration, initialRelease
        );

        return scheduleId;
    }

    /**
     * @notice Release vested tokens to beneficiary
     */
    function release(bytes32 scheduleId) external {
        VestingSchedule storage schedule = schedules[scheduleId];
        require(schedule.beneficiary != address(0), "Schedule not found");
        require(!schedule.revoked, "Schedule revoked");

        uint256 releasable = _computeReleasable(schedule);
        require(releasable > 0, "Nothing to release");

        schedule.released += releasable;
        token.safeTransfer(schedule.beneficiary, releasable);

        emit TokensReleased(scheduleId, schedule.beneficiary, releasable);
    }

    /**
     * @notice Revoke a vesting schedule (only if revocable)
     */
    function revoke(bytes32 scheduleId) external onlyOwner {
        VestingSchedule storage schedule = schedules[scheduleId];
        require(schedule.revocable, "Not revocable");
        require(!schedule.revoked, "Already revoked");

        uint256 releasable = _computeReleasable(schedule);
        if (releasable > 0) {
            schedule.released += releasable;
            token.safeTransfer(schedule.beneficiary, releasable);
        }

        schedule.revoked = true;
        uint256 refund = schedule.totalAmount - schedule.released;
        if (refund > 0) {
            token.safeTransfer(owner(), refund);
        }

        emit VestingRevoked(scheduleId, refund);
    }

    /**
     * @notice View releasable amount for a schedule
     */
    function getReleasable(bytes32 scheduleId) external view returns (uint256) {
        VestingSchedule storage schedule = schedules[scheduleId];
        return _computeReleasable(schedule);
    }

    /**
     * @notice View vested amount for a schedule
     */
    function getVested(bytes32 scheduleId) external view returns (uint256) {
        VestingSchedule storage schedule = schedules[scheduleId];
        return _computeVested(schedule);
    }

    function _computeReleasable(VestingSchedule storage schedule) internal view returns (uint256) {
        return _computeVested(schedule) - schedule.released;
    }

    function _computeVested(VestingSchedule storage schedule) internal view returns (uint256) {
        if (block.timestamp < schedule.startTime) return 0;

        uint256 initialAmount = (schedule.totalAmount * schedule.initialRelease) / 100;
        uint256 vestableAmount = schedule.totalAmount - initialAmount;

        uint256 elapsed = block.timestamp - schedule.startTime;

        // Before cliff: only initial release
        if (elapsed < schedule.cliffDuration) {
            return initialAmount;
        }

        // After full vest: everything
        if (elapsed >= schedule.vestingDuration) {
            return schedule.totalAmount;
        }

        // Linear vest between cliff and end
        uint256 vestingElapsed = elapsed - schedule.cliffDuration;
        uint256 vestingRemaining = schedule.vestingDuration - schedule.cliffDuration;
        uint256 vestedFromLinear = (vestableAmount * vestingElapsed) / vestingRemaining;

        return initialAmount + vestedFromLinear;
    }

    function getScheduleCount() external view returns (uint256) {
        return scheduleIds.length;
    }
}
