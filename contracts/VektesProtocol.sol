// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/access/Ownable2Step.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/Pausable.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";

/// @notice Minimal Chainlink price-feed interface (USD-denominated)
interface AggregatorV3Interface {
    function decimals() external view returns (uint8);
    function latestRoundData()
        external
        view
        returns (
            uint80 roundId,
            int256 answer,
            uint256 startedAt,
            uint256 updatedAt,
            uint80 answeredInRound
        );
}

/**
 * @title VektesProtocol
 * @notice Core settlement protocol for the Vektes Protocol (L2)
 * @dev Supports multi-asset transfers with:
 *      - User-provided unique transaction codes (per-recipient dedup)
 *      - Settlement dates (time-locked release)
 *      - Tiered protocol fees
 *      - No sender cancellation; recipient may reject a pending transfer (refund to sender)
 * 
 * @author Vektes Protocol
 * @custom:website https://vektes.com
 */
contract VektesProtocol is Ownable2Step, ReentrancyGuard, Pausable {
    using SafeERC20 for IERC20;

    // ═══════════════════════════════════════════════════════════════════
    //                          STRUCTS
    // ═══════════════════════════════════════════════════════════════════

    struct Transfer {
        address token;          // ERC-20 token address (address(0) = native ETH)
        address sender;         // Who sent the funds
        address recipient;      // Who receives the funds
        uint256 amount;         // Transfer amount (delivered in full to recipient)
        uint256 fee;            // Protocol fee charged, denominated in $VEK
        uint256 settlementDate; // When recipient can claim
        uint256 createdAt;      // Block timestamp of creation
        bytes32 txCode;         // User-provided unique code
        bool claimed;           // Whether recipient has claimed
        bool cancelled;         // Whether recipient rejected (funds refunded to sender)
    }

    struct FeeTier {
        uint256 threshold;      // Monthly volume threshold (in USD-equivalent, 6 decimals)
        uint256 feeBps;         // Fee rate in units of 0.001% (e.g. 5 = 0.005%); fee = usdValue * feeBps / 100_000
    }

    // ═══════════════════════════════════════════════════════════════════
    //                          STATE
    // ═══════════════════════════════════════════════════════════════════

    /// @notice All transfers indexed by their unique key
    mapping(bytes32 => Transfer) public transfers;

    /// @notice Dedup: tracks used codes per sender→recipient pair
    mapping(bytes32 => bool) public usedCodes;

    /// @notice Monthly volume tracking per sender (resets each calendar month)
    mapping(address => uint256) public monthlyVolume;
    mapping(address => uint256) public volumeResetMonth;

    /// @notice Fee tiers (sorted ascending by threshold)
    FeeTier[] public feeTiers;

    /// @notice Treasury address for protocol fees
    address public treasury;

    /// @notice Burn address (dead address for deflationary burn)
    address public constant BURN_ADDRESS = 0x000000000000000000000000000000000000dEaD;

    /// @notice Percentage of fees burned (out of 100)
    uint256 public burnPercentage = 50;

    /// @notice Total transfers processed
    uint256 public totalTransfers;

    /// @notice Total fees collected (all time)
    uint256 public totalFeesCollected;

    /// @notice Supported-token whitelist (curated). Only standard ERC-20s should be listed —
    ///         fee-on-transfer / rebasing tokens are NOT supported (see VEK-04/VEK-05).
    ///         Native ETH (address(0)) does not require whitelisting.
    mapping(address => bool) public supportedTokens;

    /// @notice Chainlink USD price feed per token (address(0) = native ETH)
    mapping(address => AggregatorV3Interface) public priceFeeds;

    /// @notice Max age of a price answer before it is considered stale, PER feed/token
    ///         (address(0) = native ETH). Set alongside the feed in setPriceFeed. (VEK-08)
    mapping(address => uint256) public stalePriceThreshold;

    /// @notice Token in which protocol fees are charged (the $VEK token). Its USD
    ///         price feed is registered via setPriceFeed(address(feeToken), feed).
    IERC20 public feeToken;

    /// @dev Native ETH is treated as 18 decimals for USD conversion
    uint8 private constant NATIVE_DECIMALS = 18;

    // ═══════════════════════════════════════════════════════════════════
    //                          EVENTS
    // ═══════════════════════════════════════════════════════════════════

    event TransferCreated(
        bytes32 indexed transferKey,
        address indexed sender,
        address indexed recipient,
        address token,
        uint256 amount,
        uint256 fee,
        bytes32 txCode,
        uint256 settlementDate,
        uint256 createdAt
    );

    event TransferClaimed(
        bytes32 indexed transferKey,
        address indexed recipient,
        address token,
        uint256 amount,
        uint256 claimedAt
    );

    event TransferRejected(
        bytes32 indexed transferKey,
        address indexed recipient,
        address indexed sender,
        address token,
        uint256 amount,
        uint256 rejectedAt
    );

    event InstantTransfer(
        address indexed sender,
        address indexed recipient,
        address token,
        uint256 amount,
        uint256 fee,
        bytes32 txCode,
        uint256 timestamp
    );

    event FeeTierUpdated(uint256 index, uint256 threshold, uint256 feeBps);
    event TreasuryUpdated(address indexed oldTreasury, address indexed newTreasury);
    event BurnPercentageUpdated(uint256 oldPercentage, uint256 newPercentage);
    event TokenSupportUpdated(address indexed token, bool supported);
    event PriceFeedUpdated(address indexed token, address indexed feed);
    event StalePriceThresholdUpdated(address indexed token, uint256 newValue);
    event FeeTokenUpdated(address indexed feeToken);

    // ═══════════════════════════════════════════════════════════════════
    //                          ERRORS
    // ═══════════════════════════════════════════════════════════════════

    error DuplicateTransactionCode(bytes32 txCode, address recipient);
    error TransferNotFound(bytes32 transferKey);
    error NotRecipient(address caller, address expectedRecipient);
    error SettlementDateNotReached(uint256 settlementDate, uint256 currentTime);
    error AlreadyClaimed(bytes32 transferKey);
    error AlreadyCancelled(bytes32 transferKey);
    error ZeroAmount();
    error ZeroAddress();
    error TokenNotSupported(address token);
    error InsufficientNativeValue(uint256 sent, uint256 required);
    error PriceFeedNotSet(address token);
    error InvalidPrice(address token);
    error StalePrice(address token);
    error FeeTokenNotSet();
    error FeeExceedsMax(uint256 feeVek, uint256 maxFeeVek);

    // ═══════════════════════════════════════════════════════════════════
    //                        CONSTRUCTOR
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Deploys the settlement protocol with the default fee-tier schedule.
    /// @param _treasury Address that receives the treasury share of protocol fees.
    constructor(address _treasury) Ownable(msg.sender) {
        require(_treasury != address(0), "Treasury cannot be zero");
        treasury = _treasury;

        // Default fee tiers (thresholds in 6-decimal USD equivalent)
        // Tier 0: $0 - $10K/month → 0% (free)
        feeTiers.push(FeeTier(10_000e6, 0));
        // Tier 1: $10K - $100K/month → 0.005% (feeBps 5)
        feeTiers.push(FeeTier(100_000e6, 5));
        // Tier 2: $100K - $1M/month → 0.01% (feeBps 10)
        feeTiers.push(FeeTier(1_000_000e6, 10));
        // Tier 3: $1M+/month → 0.02% (feeBps 20)
        feeTiers.push(FeeTier(type(uint256).max, 20));
    }

    // ═══════════════════════════════════════════════════════════════════
    //                      CORE FUNCTIONS
    // ═══════════════════════════════════════════════════════════════════

    /**
     * @notice Send an ERC-20 transfer with unique code and optional settlement date
     * @param token ERC-20 token address
     * @param to Recipient address
     * @param amount Amount to transfer
     * @param txCode User-provided unique transaction code (per sender→recipient)
     * @param settlementDate Unix timestamp when recipient can claim (0 or past = instant)
     */
    function send(
        address token,
        address to,
        uint256 amount,
        bytes32 txCode,
        uint256 settlementDate
    ) external nonReentrant whenNotPaused {
        _send(token, to, amount, txCode, settlementDate, 0);
    }

    /**
     * @notice Same as send, but reverts if the $VEK fee would exceed `maxFeeVek`.
     * @dev Slippage protection: a sender quotes the fee off-chain with previewFee() and
     *      passes a cap here, so a moved/manipulated $VEK price can never pull more $VEK
     *      than they agreed to. `maxFeeVek = 0` disables the cap.
     */
    function send(
        address token,
        address to,
        uint256 amount,
        bytes32 txCode,
        uint256 settlementDate,
        uint256 maxFeeVek
    ) external nonReentrant whenNotPaused {
        _send(token, to, amount, txCode, settlementDate, maxFeeVek);
    }

    function _send(
        address token,
        address to,
        uint256 amount,
        bytes32 txCode,
        uint256 settlementDate,
        uint256 maxFeeVek
    ) internal {
        if (amount == 0) revert ZeroAmount();
        if (to == address(0)) revert ZeroAddress();
        if (!_isTokenSupported(token)) revert TokenNotSupported(token);

        // Dedup check: unique per sender→recipient pair
        bytes32 codeKey = keccak256(abi.encodePacked(msg.sender, to, txCode));
        if (usedCodes[codeKey]) revert DuplicateTransactionCode(txCode, to);
        usedCodes[codeKey] = true;

        // Pull the transfer token first and credit the ACTUAL balance received, so the
        // contract stays solvent even for fee-on-transfer / rebasing tokens.
        uint256 balBefore = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = IERC20(token).balanceOf(address(this)) - balBefore;

        // Volume and fee are based on the USD value of what was ACTUALLY received (VEK-07).
        uint256 usdValue = _toUsd6(token, received);
        _updateMonthlyVolume(msg.sender, usdValue);
        uint256 feeVek = _quoteFeeVek(msg.sender, usdValue);
        if (maxFeeVek != 0 && feeVek > maxFeeVek) revert FeeExceedsMax(feeVek, maxFeeVek);

        // Pull the $VEK fee separately from the sender.
        if (feeVek > 0) {
            feeToken.safeTransferFrom(msg.sender, address(this), feeVek);
        }

        // Effects before outbound interactions (checks-effects-interactions)
        totalTransfers++;
        totalFeesCollected += feeVek;

        bool instant = settlementDate <= block.timestamp;
        if (!instant) {
            // Time-locked: store for later claim (received amount is owed to recipient)
            transfers[codeKey] = Transfer({
                token: token,
                sender: msg.sender,
                recipient: to,
                amount: received,
                fee: feeVek,
                settlementDate: settlementDate,
                createdAt: block.timestamp,
                txCode: txCode,
                claimed: false,
                cancelled: false
            });

            emit TransferCreated(
                codeKey, msg.sender, to, token, received, feeVek,
                txCode, settlementDate, block.timestamp
            );
        }

        // Interactions: distribute the $VEK fee, then deliver to recipient if instant.
        if (feeVek > 0) {
            _distributeFeeVek(feeVek);
        }
        if (instant) {
            IERC20(token).safeTransfer(to, received);
            emit InstantTransfer(msg.sender, to, token, received, feeVek, txCode, block.timestamp);
        }
    }

    /**
     * @notice Send native token (ETH) with unique code and optional settlement date
     * @param to Recipient address
     * @param txCode User-provided unique transaction code
     * @param settlementDate Unix timestamp when recipient can claim
     */
    function sendNative(
        address to,
        bytes32 txCode,
        uint256 settlementDate
    ) external payable nonReentrant whenNotPaused {
        _sendNative(to, txCode, settlementDate, 0);
    }

    /// @notice Same as sendNative, with a $VEK fee slippage cap (0 = no cap). See send().
    function sendNative(
        address to,
        bytes32 txCode,
        uint256 settlementDate,
        uint256 maxFeeVek
    ) external payable nonReentrant whenNotPaused {
        _sendNative(to, txCode, settlementDate, maxFeeVek);
    }

    function _sendNative(
        address to,
        bytes32 txCode,
        uint256 settlementDate,
        uint256 maxFeeVek
    ) internal {
        if (msg.value == 0) revert ZeroAmount();
        if (to == address(0)) revert ZeroAddress();

        bytes32 codeKey = keccak256(abi.encodePacked(msg.sender, to, txCode));
        if (usedCodes[codeKey]) revert DuplicateTransactionCode(txCode, to);
        usedCodes[codeKey] = true;

        uint256 usdValue = _toUsd6(address(0), msg.value);
        _updateMonthlyVolume(msg.sender, usdValue);
        uint256 feeVek = _quoteFeeVek(msg.sender, usdValue);
        if (maxFeeVek != 0 && feeVek > maxFeeVek) revert FeeExceedsMax(feeVek, maxFeeVek);

        // The native amount is delivered in full; the $VEK fee is pulled from the sender.
        if (feeVek > 0) {
            feeToken.safeTransferFrom(msg.sender, address(this), feeVek);
        }

        // Effects before outbound interactions (checks-effects-interactions)
        totalTransfers++;
        totalFeesCollected += feeVek;

        bool instant = settlementDate <= block.timestamp;
        if (!instant) {
            transfers[codeKey] = Transfer({
                token: address(0),
                sender: msg.sender,
                recipient: to,
                amount: msg.value,
                fee: feeVek,
                settlementDate: settlementDate,
                createdAt: block.timestamp,
                txCode: txCode,
                claimed: false,
                cancelled: false
            });

            emit TransferCreated(
                codeKey, msg.sender, to, address(0), msg.value, feeVek,
                txCode, settlementDate, block.timestamp
            );
        }

        // Interactions: distribute the $VEK fee, then deliver native funds if instant.
        if (feeVek > 0) {
            _distributeFeeVek(feeVek);
        }
        if (instant) {
            (bool success, ) = payable(to).call{value: msg.value}("");
            require(success, "Native transfer failed");
            emit InstantTransfer(msg.sender, to, address(0), msg.value, feeVek, txCode, block.timestamp);
        }
    }

    /**
     * @notice Claim a settled transfer (called by recipient)
     * @param sender Original sender address
     * @param txCode The transaction code used in the original send
     */
    // NOTE: exit paths (claim/batchClaim/rejectTransfer) are intentionally NOT
    // whenNotPaused — a pause must never trap funds already locked in the contract.
    function claim(address sender, bytes32 txCode) external nonReentrant {
        bytes32 transferKey = keccak256(abi.encodePacked(sender, msg.sender, txCode));
        Transfer storage t = transfers[transferKey];

        if (t.amount == 0) revert TransferNotFound(transferKey);
        if (msg.sender != t.recipient) revert NotRecipient(msg.sender, t.recipient);
        if (block.timestamp < t.settlementDate) 
            revert SettlementDateNotReached(t.settlementDate, block.timestamp);
        if (t.claimed) revert AlreadyClaimed(transferKey);
        if (t.cancelled) revert AlreadyCancelled(transferKey);

        t.claimed = true;

        if (t.token == address(0)) {
            (bool success, ) = payable(msg.sender).call{value: t.amount}("");
            require(success, "Native claim failed");
        } else {
            IERC20(t.token).safeTransfer(msg.sender, t.amount);
        }

        emit TransferClaimed(transferKey, msg.sender, t.token, t.amount, block.timestamp);
    }

    /**
     * @notice Batch claim multiple settled transfers
     * @param senders Array of sender addresses
     * @param txCodes Array of transaction codes
     */
    function batchClaim(address[] calldata senders, bytes32[] calldata txCodes) external nonReentrant {
        require(senders.length == txCodes.length, "Array length mismatch");
        
        for (uint256 i = 0; i < senders.length; i++) {
            bytes32 transferKey = keccak256(abi.encodePacked(senders[i], msg.sender, txCodes[i]));
            Transfer storage t = transfers[transferKey];

            if (t.amount == 0) continue; // skip invalid
            if (msg.sender != t.recipient) continue;
            if (block.timestamp < t.settlementDate) continue;
            if (t.claimed) continue;
            if (t.cancelled) continue;

            t.claimed = true;

            if (t.token == address(0)) {
                (bool success, ) = payable(msg.sender).call{value: t.amount}("");
                require(success, "Native claim failed");
            } else {
                IERC20(t.token).safeTransfer(msg.sender, t.amount);
            }

            emit TransferClaimed(transferKey, msg.sender, t.token, t.amount, block.timestamp);
        }
    }

    /**
     * @notice Recipient declines a pending (scheduled) transfer; the locked funds
     *         are refunded to the ORIGINAL SENDER.
     * @dev Only the recipient may call this — the sender can never cancel, reverse,
     *      or redirect a transfer. Callable any time before the transfer is claimed
     *      (before or after the settlement date).
     * @param sender Original sender address
     * @param txCode The transaction code used in the original send
     */
    function rejectTransfer(address sender, bytes32 txCode) external nonReentrant {
        bytes32 transferKey = keccak256(abi.encodePacked(sender, msg.sender, txCode));
        Transfer storage t = transfers[transferKey];

        if (t.amount == 0) revert TransferNotFound(transferKey);
        if (msg.sender != t.recipient) revert NotRecipient(msg.sender, t.recipient);
        if (t.claimed) revert AlreadyClaimed(transferKey);
        if (t.cancelled) revert AlreadyCancelled(transferKey);

        t.cancelled = true;

        // Refund the locked amount to the original sender (never to the recipient).
        if (t.token == address(0)) {
            (bool success, ) = payable(t.sender).call{value: t.amount}("");
            require(success, "Native refund failed");
        } else {
            IERC20(t.token).safeTransfer(t.sender, t.amount);
        }

        emit TransferRejected(transferKey, t.recipient, t.sender, t.token, t.amount, block.timestamp);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                      VIEW FUNCTIONS
    // ═══════════════════════════════════════════════════════════════════

    /**
     * @notice Get transfer details by sender, recipient, and code
     */
    function getTransfer(address sender, address recipient, bytes32 txCode) 
        external view returns (Transfer memory) 
    {
        bytes32 key = keccak256(abi.encodePacked(sender, recipient, txCode));
        return transfers[key];
    }

    /**
     * @notice Check if a transaction code has been used for a sender→recipient pair
     */
    function isCodeUsed(address sender, address recipient, bytes32 txCode) 
        external view returns (bool) 
    {
        bytes32 key = keccak256(abi.encodePacked(sender, recipient, txCode));
        return usedCodes[key];
    }

    /**
     * @notice Check if a transfer is claimable right now
     */
    function isClaimable(address sender, address recipient, bytes32 txCode) 
        external view returns (bool) 
    {
        bytes32 key = keccak256(abi.encodePacked(sender, recipient, txCode));
        Transfer storage t = transfers[key];
        return (t.amount > 0 && !t.claimed && !t.cancelled && block.timestamp >= t.settlementDate);
    }

    /// @notice Preview the protocol fee (in $VEK) for a transfer of `amount` of `token`.
    /// @dev Mirrors send(): the transfer's own value counts toward the sender's tier, so
    ///      this equals the fee actually charged and is safe to use as `maxFeeVek`.
    /// @param sender The sender whose monthly-volume tier applies.
    /// @param token The token being transferred (address(0) = native ETH).
    /// @param amount The transfer amount, in the token's own decimals.
    /// @return The protocol fee in $VEK base units (0 on the free tier).
    function previewFee(address sender, address token, uint256 amount) external view returns (uint256) {
        uint256 usdValue = _toUsd6(token, amount);
        uint256 bps = _feeBpsForVolume(_currentVolume(sender) + usdValue);
        if (bps == 0) return 0;
        uint256 feeUsd6 = (usdValue * bps) / 100_000;
        if (feeUsd6 == 0) return 0;
        return _usd6ToVek(feeUsd6);
    }

    /**
     * @notice Get current fee tier for a sender based on their monthly volume
     */
    function getCurrentTier(address sender) external view returns (uint256 tierIndex, uint256 feeBps) {
        uint256 volume = monthlyVolume[sender];
        uint256 currentMonth = _getCurrentMonth();
        
        if (volumeResetMonth[sender] != currentMonth) {
            volume = 0; // Would be reset
        }

        for (uint256 i = 0; i < feeTiers.length; i++) {
            if (volume <= feeTiers[i].threshold) {
                return (i, feeTiers[i].feeBps);
            }
        }
        return (feeTiers.length - 1, feeTiers[feeTiers.length - 1].feeBps);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                      ADMIN FUNCTIONS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Update a fee tier's volume threshold and rate.
    /// @param index Tier index to update (0-based).
    /// @param threshold Monthly USD-equivalent volume ceiling for this tier (6 decimals).
    /// @param feeBps Fee rate in units of 0.001% (e.g. 5 = 0.005%).
    function updateFeeTier(uint256 index, uint256 threshold, uint256 feeBps) external onlyOwner {
        require(index < feeTiers.length, "Invalid tier index");
        feeTiers[index] = FeeTier(threshold, feeBps);
        emit FeeTierUpdated(index, threshold, feeBps);
    }

    /// @notice Set the treasury address that receives the treasury share of fees.
    /// @param _treasury New treasury address (must be non-zero).
    function setTreasury(address _treasury) external onlyOwner {
        require(_treasury != address(0), "Zero address");
        emit TreasuryUpdated(treasury, _treasury);
        treasury = _treasury;
    }

    /// @notice Set the percentage of each protocol fee that is burned; the remainder goes to treasury.
    /// @param _burnPercentage New burn percentage, 0-100.
    function setBurnPercentage(uint256 _burnPercentage) external onlyOwner {
        require(_burnPercentage <= 100, "Max 100%");
        emit BurnPercentageUpdated(burnPercentage, _burnPercentage);
        burnPercentage = _burnPercentage;
    }

    /// @notice Whitelist or de-list an ERC-20 for transfers (curated only). List only
    ///         standard ERC-20s — NOT fee-on-transfer or rebasing tokens (VEK-04/VEK-05).
    /// @param token Token address.
    /// @param supported Whether the token is allowed.
    function setTokenSupport(address token, bool supported) external onlyOwner {
        supportedTokens[token] = supported;
        emit TokenSupportUpdated(token, supported);
    }

    /// @notice Set (or clear) the Chainlink USD price feed and its per-feed staleness
    ///         threshold for a token. address(0) = native ETH. (VEK-08)
    /// @param token Token to price (address(0) = native ETH; the fee token for $VEK).
    /// @param feed Chainlink AggregatorV3 address (address(0) clears both feed and threshold).
    /// @param threshold Max age (seconds) a price answer may have; set to the feed's heartbeat.
    ///                  Must be > 0 when `feed` is non-zero.
    function setPriceFeed(address token, address feed, uint256 threshold) external onlyOwner {
        if (feed == address(0)) {
            threshold = 0;
        } else {
            require(threshold > 0, "Zero threshold");
        }
        priceFeeds[token] = AggregatorV3Interface(feed);
        stalePriceThreshold[token] = threshold;
        emit PriceFeedUpdated(token, feed);
        emit StalePriceThresholdUpdated(token, threshold);
    }

    /// @notice Update just the staleness threshold for an already-registered feed.
    /// @param token Token whose feed threshold to update (address(0) = native ETH).
    /// @param newThreshold New staleness threshold in seconds (must be > 0).
    function setStalePriceThreshold(address token, uint256 newThreshold) external onlyOwner {
        require(newThreshold > 0, "Zero threshold");
        require(address(priceFeeds[token]) != address(0), "No feed");
        emit StalePriceThresholdUpdated(token, newThreshold);
        stalePriceThreshold[token] = newThreshold;
    }

    /// @notice Set the token in which protocol fees are charged ($VEK). Remember to
    ///         also register its USD price feed via setPriceFeed(feeToken, feed).
    function setFeeToken(address _feeToken) external onlyOwner {
        feeToken = IERC20(_feeToken);
        emit FeeTokenUpdated(_feeToken);
    }

    /// @notice Pause new transfers (send/sendNative). Exit paths (claim/batchClaim/reject) stay open.
    function pause() external onlyOwner {
        _pause();
    }

    /// @notice Resume new transfers after a pause.
    function unpause() external onlyOwner {
        _unpause();
    }

    // ═══════════════════════════════════════════════════════════════════
    //                    INTERNAL FUNCTIONS
    // ═══════════════════════════════════════════════════════════════════

    function _isTokenSupported(address token) internal view returns (bool) {
        return supportedTokens[token];
    }

    /// @notice Convert a token amount to a 6-decimal USD-equivalent using its price feed
    function _toUsd6(address token, uint256 amount) internal view returns (uint256) {
        AggregatorV3Interface feed = priceFeeds[token];
        if (address(feed) == address(0)) revert PriceFeedNotSet(token);

        (, int256 price, , uint256 updatedAt, ) = feed.latestRoundData();
        if (price <= 0) revert InvalidPrice(token);
        if (block.timestamp - updatedAt > stalePriceThreshold[token]) revert StalePrice(token);

        uint8 feedDecimals = feed.decimals();
        uint8 tokenDecimals = token == address(0)
            ? NATIVE_DECIMALS
            : IERC20Metadata(token).decimals();

        // usd6 = amount * price * 1e6 / (10^tokenDecimals * 10^feedDecimals)
        // Math.mulDiv carries a full 512-bit intermediate product, so the
        // amount * (price * 1e6) multiply cannot overflow uint256.
        uint256 denominator = (10 ** tokenDecimals) * (10 ** feedDecimals);
        return Math.mulDiv(amount, uint256(price) * 1e6, denominator);
    }

    function _getCurrentMonth() internal view returns (uint256) {
        return block.timestamp / 30 days; // Approximate monthly periods
    }

    function _updateMonthlyVolume(address sender, uint256 amount) internal {
        uint256 currentMonth = _getCurrentMonth();
        if (volumeResetMonth[sender] != currentMonth) {
            monthlyVolume[sender] = 0;
            volumeResetMonth[sender] = currentMonth;
        }
        monthlyVolume[sender] += amount;
    }

    /// @notice Sender's month-to-date volume, honoring the monthly reset.
    function _currentVolume(address sender) internal view returns (uint256) {
        if (volumeResetMonth[sender] != _getCurrentMonth()) return 0;
        return monthlyVolume[sender];
    }

    /// @notice Fee tier (in units of 0.001%) for a given volume.
    function _feeBpsForVolume(uint256 volume) internal view returns (uint256) {
        for (uint256 i = 0; i < feeTiers.length; i++) {
            if (volume <= feeTiers[i].threshold) {
                return feeTiers[i].feeBps;
            }
        }
        return feeTiers[feeTiers.length - 1].feeBps;
    }

    /// @notice Current fee tier (in units of 0.001%) for a sender's monthly volume.
    function _feeBps(address sender) internal view returns (uint256) {
        return _feeBpsForVolume(_currentVolume(sender));
    }

    /// @notice Protocol fee in $VEK for a transfer of USD-equivalent value `usdValue`.
    function _quoteFeeVek(address sender, uint256 usdValue) internal view returns (uint256) {
        uint256 bps = _feeBps(sender);
        if (bps == 0) return 0;
        // feeBps is in units of 0.001% (e.g. 5 = 0.005%): feeUsd6 = usdValue * bps / 100_000
        uint256 feeUsd6 = (usdValue * bps) / 100_000;
        if (feeUsd6 == 0) return 0;
        return _usd6ToVek(feeUsd6);
    }

    /// @notice Convert a 6-decimal USD value to $VEK base units via the fee token's USD feed.
    function _usd6ToVek(uint256 usd6) internal view returns (uint256) {
        address ft = address(feeToken);
        if (ft == address(0)) revert FeeTokenNotSet();

        AggregatorV3Interface feed = priceFeeds[ft];
        if (address(feed) == address(0)) revert PriceFeedNotSet(ft);
        (, int256 price, , uint256 updatedAt, ) = feed.latestRoundData();
        if (price <= 0) revert InvalidPrice(ft);
        if (block.timestamp - updatedAt > stalePriceThreshold[ft]) revert StalePrice(ft);

        uint8 feedDecimals = feed.decimals();
        uint8 vekDecimals = IERC20Metadata(ft).decimals();

        // vek = usd6 * 10^vekDecimals * 10^feedDecimals / (price * 1e6)
        uint256 numFactor = (10 ** vekDecimals) * (10 ** feedDecimals);
        return Math.mulDiv(usd6, numFactor, uint256(price) * 1e6);
    }

    /// @notice Distribute a $VEK fee: burnPercentage burned, remainder to treasury.
    function _distributeFeeVek(uint256 feeVek) internal {
        uint256 burnAmount = (feeVek * burnPercentage) / 100;
        uint256 treasuryAmount = feeVek - burnAmount;
        if (burnAmount > 0) {
            feeToken.safeTransfer(BURN_ADDRESS, burnAmount);
        }
        if (treasuryAmount > 0) {
            feeToken.safeTransfer(treasury, treasuryAmount);
        }
    }

    // Allow contract to receive native tokens
    receive() external payable {}
}
