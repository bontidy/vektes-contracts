// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/access/Ownable2Step.sol";

/**
 * @title VEK Token
 * @notice Governance and gas token for the Vektes Protocol
 * @dev Fixed supply of 1 billion tokens. No minting after deployment.
 *      Supports EIP-2612 permit for gasless approvals.
 * 
 * Token Distribution (minted to allocation contract/multisig):
 *   - 40% Community & Ecosystem (400M)
 *   - 25% Treasury / DAO (250M)
 *   - 15% Founding Team (150M)  
 *   - 10% Liquidity (100M)
 *   - 7%  Early Supporters / Testnet (70M)
 *   - 3%  Advisors (30M)
 */
contract VektesToken is ERC20, ERC20Burnable, ERC20Permit, Ownable2Step {
    
    uint256 public constant MAX_SUPPLY = 1_000_000_000 * 10**18; // 1 Billion VEK

    // Allocation addresses
    address public immutable communityAllocation;
    address public immutable treasuryAllocation;
    address public immutable teamAllocation;
    address public immutable liquidityAllocation;
    address public immutable earlySupportersAllocation;
    address public immutable advisorsAllocation;

    constructor(
        address _community,
        address _treasury,
        address _team,
        address _liquidity,
        address _earlySupporters,
        address _advisors
    ) ERC20("Vektes", "VEK") ERC20Permit("Vektes") Ownable(msg.sender) {
        require(_community != address(0), "Zero community address");
        require(_treasury != address(0), "Zero treasury address");
        require(_team != address(0), "Zero team address");
        require(_liquidity != address(0), "Zero liquidity address");
        require(_earlySupporters != address(0), "Zero early supporters address");
        require(_advisors != address(0), "Zero advisors address");

        communityAllocation = _community;
        treasuryAllocation = _treasury;
        teamAllocation = _team;
        liquidityAllocation = _liquidity;
        earlySupportersAllocation = _earlySupporters;
        advisorsAllocation = _advisors;

        // Mint all tokens at deployment — fixed supply, no further minting
        _mint(_community,       400_000_000 * 10**18);  // 40%
        _mint(_treasury,        250_000_000 * 10**18);  // 25%
        _mint(_team,            150_000_000 * 10**18);  // 15%
        _mint(_liquidity,       100_000_000 * 10**18);  // 10%
        _mint(_earlySupporters,  70_000_000 * 10**18);  //  7%
        _mint(_advisors,         30_000_000 * 10**18);  //  3%
    }

    // No mint function — supply is permanently fixed at 1B
}
