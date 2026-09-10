// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Test helper: a standard ERC-20 that reverts on `transfer`/`transferFrom` to a blocklisted
///         address (like USDC/USDT freeze). Used to exercise VEV-03's ERC-20 deliver-or-credit path.
contract MockBlocklistERC20 {
    string public name;
    string public symbol;
    uint8 public decimals;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    mapping(address => bool) public blocked;

    event Transfer(address indexed from, address indexed to, uint256 value);

    constructor(string memory _name, string memory _symbol, uint8 _decimals) {
        name = _name; symbol = _symbol; decimals = _decimals;
    }

    function setBlocked(address who, bool isBlocked) external { blocked[who] = isBlocked; }
    function mint(address to, uint256 amount) external { balanceOf[to] += amount; emit Transfer(address(0), to, amount); }

    function _move(address from, address to, uint256 amount) internal {
        require(!blocked[to], "recipient blocklisted");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
    }

    function transfer(address to, uint256 amount) external returns (bool) { _move(msg.sender, to, amount); return true; }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount; return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 a = allowance[from][msg.sender];
        if (a != type(uint256).max) allowance[from][msg.sender] = a - amount;
        _move(from, to, amount);
        return true;
    }
}
