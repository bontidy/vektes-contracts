// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/access/Ownable2Step.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/Pausable.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "@openzeppelin/contracts/utils/cryptography/EIP712.sol";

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

/// @notice Minimal Wrapped-ETH interface for the VEV-03 native fallback (wrap-on-failed-push).
interface IWETH {
    function deposit() external payable;
}

/**
 * @title VektesProtocolV2
 * @notice Core settlement protocol for the Vektes Protocol — v2.
 * @dev A NEW, standalone deployment (v1 at 0xd0554A67…E8B7 stays live and immutable; there is no
 *      upgrade/migration path between them — v2 simply receives new flow). Differences from v1:
 *
 *      §1 Permissionless push-release. Scheduled transfers are no longer pull-to-claim. On/after the
 *         settlement date ANYONE may `release(...)` — funds always go to the recipient fixed at send()
 *         time, so a third-party caller can only complete the intended payment. Before the date, only
 *         the recipient may `reject(...)` (refund to sender). `claim()` is removed.
 *      §5 In-kind fees + buy-and-burn. The protocol fee is taken in the ASSET being transferred
 *         (stablecoin / ETH), not in $VEK — users never need to hold $VEK. The tier (bps) is still set
 *         by the transfer's USD value via Chainlink; the fee is that percentage of the transfer in the
 *         same asset. Fees ACCRUE in-contract (per token) and are swept to the treasury via
 *         withdrawFees(); the periodic buy-and-burn of $VEK happens OFF this contract (keeper / treasury
 *         / separate buyback contract), keeping a DEX router out of the escrow contract.
 *      §7 Fee-exempt assets. Owner-gated feeExempt[token] skips the USD oracle, volume accounting and
 *         fee entirely (enables free $VEK-to-$VEK with zero oracle risk), while keeping dedup +
 *         settlement date + reject/release.
 *      §4 permit / releaseMany / richer events for reduced friction and off-chain reconciliation.
 *
 *      Launch config is fee-free (all tiers 0 bps), so fees + buy-and-burn are dormant until activated
 *      by the owner. Deferred to a later version: hashlock claim-secret; Timelock/Guardian governance.
 *
 * @author Vektes Protocol
 * @custom:website https://vektes.com
 */
contract VektesProtocolV2 is Ownable2Step, ReentrancyGuard, Pausable, EIP712 {
    using SafeERC20 for IERC20;

    // ═══════════════════════════════════════════════════════════════════
    //                          STRUCTS
    // ═══════════════════════════════════════════════════════════════════

    struct Transfer {
        address token;          // ERC-20 token address (address(0) = native ETH)
        address sender;         // Who sent the funds
        address recipient;      // Who receives the funds (fixed at send time)
        uint256 amount;         // NET amount owed to recipient (fee already deducted)
        uint256 fee;            // Fee retained in the transfer asset (refunded on reject; accrued on release)
        uint256 settlementDate; // On/after this, anyone may release()
        uint256 createdAt;      // Block timestamp of creation
        bytes32 txCode;         // User-provided unique code
        bool released;          // Whether funds were pushed to the recipient
        bool rejected;          // Whether recipient rejected before the date (refunded to sender)
        uint256 usdVolume;      // VEV-05: USD-6 volume this transfer added to the sender's monthly tally
        uint256 volumePeriod;   // VEV-05: the volume period (block.timestamp/30d) it was counted in
    }

    struct FeeTier {
        uint256 threshold;      // Monthly volume threshold (USD-equivalent, 6 decimals)
        uint256 feeBps;         // Fee rate in units of 0.001% (e.g. 5 = 0.005%); fee = amount * feeBps / 100_000
    }

    /// @notice §10 A no-recipient "claim-by-link" escrow. Claimable by whoever proves control of the
    ///         one-time `claimAddr` key by signing the payout address (front-run-safe). Expiry enables
    ///         sender-reclaim of a never-claimed (lost-link) payment.
    struct Claimable {
        address token;          // ERC-20 (address(0) = native ETH)
        address sender;         // Creator (and reclaim destination)
        address claimAddr;      // Address of the one-time claim key; the private key is the shared "code"
        uint256 amount;         // NET claimable (fee already deducted)
        uint256 fee;            // Fee held with the escrow (accrued on claim, refunded on reclaim)
        uint256 expiry;         // On/after this, the sender may reclaim if still unclaimed
        uint256 createdAt;
        bytes32 txCode;
        bool claimed;
        bool reclaimed;
    }

    /// @notice §11 An airdrop "campaign": one funded pool under a shared claim key, from which many
    ///         recipients each claim a fixed amount — once per payout address. ERC-20 only. Same
    ///         front-run-safe EIP-712 payout binding as a single claim-by-link.
    struct Campaign {
        address token;
        address sender;
        address campaignKey;     // shared key; the link (handed to recipients) holds its private key
        uint256 amountPerClaim;  // fixed amount delivered per claim
        uint256 remaining;       // distributable pool left (net of fee; sender may top up)
        uint256 expiry;          // on/after this, the sender may reclaim the remainder
        uint256 createdAt;
        bytes32 txCode;
        bool closed;             // reclaimed
    }

    /// @notice §12 A recurring "standing order": a fixed per-period amount owed to a NAMED recipient who
    ///         pulls it each period. PULL-FROM-SENDER (no escrow) — funds move sender→recipient only at
    ///         claim time, drawn from the sender's standing ERC-20 allowance to this contract. A claim
    ///         therefore succeeds only while the sender keeps enough balance + approval, so arrears are
    ///         best-effort, exactly like a bank standing order / direct debit. Missed periods accumulate and
    ///         can be claimed later in a single call — but only the most recent `maxArrears` unlocked periods
    ///         (older unclaimed ones lapse, so a long-dormant order can't be drained en masse on a windfall);
    ///         a period can never be claimed twice. ERC-20 only (native ETH has no transferFrom). A sender
    ///         `cancel` is a HARD STOP — it terminates the order and FORFEITS every unclaimed period (the
    ///         payment is treated as an advance for services still to be rendered), so the recipient's only
    ///         protection is to claim promptly.
    struct Allowance {
        address token;
        address sender;          // Funder — the standing allowance is pulled from here at claim time
        address recipient;       // Named payee (funds can only ever go here)
        uint256 amountPerPeriod; // Fixed amount owed each period
        uint256 periodLength;    // Seconds per period (e.g. 30 days for a monthly allowance)
        uint256 startTime;       // When the FIRST period unlocks (now = immediate); each next unlocks +periodLength
        uint256 claimedPeriods;  // Periods already paid out / lapsed (advances monotonically)
        uint256 endTime;         // Required hard end date (no period accrues past it); sender-extendable (renew)
        uint256 maxArrears;      // Max unclaimed periods claimable at once; older unclaimed periods lapse (anti-zombie)
        bytes32 txCode;
        bool    cancelled;       // Sender hard-cancelled → all unclaimed periods forfeited; no further claims
    }

    // ═══════════════════════════════════════════════════════════════════
    //                          STATE
    // ═══════════════════════════════════════════════════════════════════

    /// @notice All scheduled transfers indexed by their unique key keccak256(sender, recipient, txCode)
    mapping(bytes32 => Transfer) public transfers;

    /// @notice Dedup: tracks used codes per sender→recipient pair
    mapping(bytes32 => bool) public usedCodes;

    /// @notice Monthly volume tracking per sender (resets each ~30-day period)
    mapping(address => uint256) public monthlyVolume;
    mapping(address => uint256) public volumeResetMonth;

    /// @notice Fee tiers (sorted ascending by threshold)
    FeeTier[] public feeTiers;

    /// @notice Treasury address — the ONLY destination withdrawFees() can send accrued fees to.
    address public treasury;

    /// @notice Total transfers processed (instant + scheduled)
    uint256 public totalTransfers;

    /// @notice Supported-token whitelist (curated). List only standard ERC-20s — NOT fee-on-transfer /
    ///         rebasing tokens (VEK-04/05). Native ETH (address(0)) does not require whitelisting.
    mapping(address => bool) public supportedTokens;

    /// @notice Chainlink USD price feed per token (address(0) = native ETH). Not required for feeExempt tokens.
    mapping(address => AggregatorV3Interface) public priceFeeds;

    /// @notice Max age (seconds) of a price answer before it is stale, PER feed/token. (VEK-08)
    mapping(address => uint256) public stalePriceThreshold;

    /// @notice §7 Owner-gated fee-exempt flag. For a flagged token, _send/_sendNative skip the USD
    ///         oracle, volume accounting and the fee entirely — no price feed required, no fee.
    mapping(address => bool) public feeExempt;

    /// @notice §5 In-kind fees earned by the protocol, per token (address(0) = native ETH), awaiting a
    ///         withdrawFees() sweep to treasury. Only fees from COMPLETED transfers (instant, or released)
    ///         are counted here — a scheduled transfer's fee stays with its escrow until it resolves, so
    ///         withdrawFees() can never touch locked user funds or race an unresolved escrow.
    mapping(address => uint256) public accruedFees;

    /// @notice §10 Claim-by-link escrows, keyed keccak256(sender, claimAddr, txCode).
    mapping(bytes32 => Claimable) public claimables;

    /// @notice §11 Airdrop campaigns, keyed keccak256(sender, campaignKey, txCode).
    mapping(bytes32 => Campaign) public campaigns;

    /// @notice §11 One-claim-per-address guard: campaign key → payout address → already claimed.
    mapping(bytes32 => mapping(address => bool)) public campaignClaimed;

    /// @notice §12 Recurring allowances (standing orders), keyed keccak256(sender, recipient, txCode).
    mapping(bytes32 => Allowance) public allowances;

    /// @dev Native ETH is treated as 18 decimals for USD conversion
    uint8 private constant NATIVE_DECIMALS = 18;

    /// @notice VEV-04: immutable hard cap on any fee tier. fee = amount * feeBps / 100_000, so 1000 = 1%.
    ///         `updateFeeTier` rejects any feeBps above this — the owner can never charge more than 1%.
    uint256 public constant MAX_FEE_BPS = 1000;

    /// @notice VEV-03: canonical Wrapped-ETH. When a native payout can't be pushed to a recipient (a
    ///         contract with no payable `receive`), the ETH is wrapped and delivered as WETH — an ERC-20
    ///         transfer can't be blocked by a missing receive — so funds reach the recipient rather than
    ///         requiring it to be able to call `withdraw`. Immutable; set once at deployment.
    address public immutable WETH;

    /// @notice VEV-03: pull-based withdrawal credits. When a push settlement (release / reclaim) can't be
    ///         delivered to a fixed destination (non-payable contract, frozen ERC-20, etc.), the amount is
    ///         credited here instead of reverting, and the beneficiary pulls it via withdraw() to an address
    ///         of their choosing. Keyed beneficiary → token (address(0) = native ETH) → amount.
    mapping(address => mapping(address => uint256)) public withdrawable;

    /// @dev EIP-712 type hash for a claim authorization. The claim key signs this over the chosen
    ///      payout address, so the funds can only go where the signature says (anti-front-run).
    bytes32 private constant CLAIM_TYPEHASH =
        keccak256("Claim(address sender,address claimAddr,bytes32 txCode,address payoutTo)");

    // ═══════════════════════════════════════════════════════════════════
    //                          EVENTS
    // ═══════════════════════════════════════════════════════════════════

    event TransferCreated(
        bytes32 indexed transferKey,
        address indexed sender,
        address indexed recipient,
        address token,
        uint256 amount,         // net owed to recipient
        uint256 fee,
        bytes32 txCode,
        uint256 settlementDate,
        uint256 createdAt
    );

    /// @notice Emitted when a scheduled transfer is released to its recipient. `caller` is whoever
    ///         submitted the release (recipient, sender's backend, or a keeper) — richer than v1's
    ///         TransferClaimed for off-chain reconciliation.
    event TransferReleased(
        bytes32 indexed transferKey,
        address indexed recipient,
        address indexed caller,
        address token,
        uint256 amount,
        uint256 timestamp
    );

    event TransferRejected(
        bytes32 indexed transferKey,
        address indexed recipient,
        address indexed sender,
        address token,
        uint256 amount,         // net refunded to sender (plus its fee is also refunded)
        uint256 rejectedAt
    );

    /// @notice VEV-03: emitted when a push settlement could not be delivered and the amount was credited
    ///         to the beneficiary's withdrawable balance instead of reverting.
    event PayoutDeferred(address indexed beneficiary, address indexed token, uint256 amount);

    /// @notice VEV-03: emitted when a beneficiary pulls a previously deferred credit to a chosen address.
    event Withdrawn(address indexed beneficiary, address indexed token, address to, uint256 amount);

    /// @notice VEV-03: emitted when a failed native push was wrapped to WETH and delivered to the recipient.
    event PayoutWrapped(address indexed beneficiary, uint256 amount);

    /// @notice Emitted when a sender brings a scheduled transfer's settlement date EARLIER.
    event SettlementDateShortened(
        bytes32 indexed transferKey,
        address indexed sender,
        uint256 oldSettlementDate,
        uint256 newSettlementDate
    );

    event InstantTransfer(
        address indexed sender,
        address indexed recipient,
        address token,
        uint256 amount,         // net delivered to recipient
        uint256 fee,
        bytes32 txCode,
        uint256 timestamp
    );

    // §10 Claim-by-link
    event ClaimableCreated(
        bytes32 indexed key,
        address indexed sender,
        address indexed claimAddr,
        address token,
        uint256 amount,
        uint256 fee,
        bytes32 txCode,
        uint256 expiry,
        uint256 createdAt
    );
    event ClaimableClaimed(
        bytes32 indexed key,
        address indexed claimAddr,
        address indexed payoutTo,
        address caller,
        address token,
        uint256 amount,
        uint256 timestamp
    );
    event ClaimableReclaimed(
        bytes32 indexed key,
        address indexed sender,
        address token,
        uint256 amount,
        uint256 timestamp
    );

    // §11 Airdrop campaigns
    event CampaignCreated(
        bytes32 indexed key,
        address indexed sender,
        address indexed campaignKey,
        address token,
        uint256 amountPerClaim,
        uint256 pool,
        bytes32 txCode,
        uint256 expiry
    );
    event CampaignToppedUp(bytes32 indexed key, address indexed sender, uint256 added, uint256 remaining);
    event CampaignClaimed(
        bytes32 indexed key,
        address indexed campaignKey,
        address indexed payoutTo,
        address token,
        uint256 amount,
        uint256 remaining
    );
    event CampaignReclaimed(bytes32 indexed key, address indexed sender, address token, uint256 amount);

    // §12 Recurring allowances (standing orders)
    event AllowanceCreated(
        bytes32 indexed key,
        address indexed sender,
        address indexed recipient,
        address token,
        uint256 amountPerPeriod,
        uint256 periodLength,
        uint256 startTime,
        uint256 endTime,
        uint256 maxArrears,
        bytes32 txCode
    );
    event AllowanceClaimed(
        bytes32 indexed key,
        address indexed recipient,
        address token,
        uint256 periodsPaid,
        uint256 amountNet,
        uint256 fee,
        uint256 claimedPeriods,
        uint256 timestamp
    );
    event AllowanceCancelled(bytes32 indexed key, address indexed sender, address indexed recipient, uint256 endTime);
    event AllowanceExtended(bytes32 indexed key, address indexed sender, address indexed recipient, uint256 oldEndTime, uint256 newEndTime);

    event FeesWithdrawn(address indexed token, address indexed to, uint256 amount);
    event FeeExemptUpdated(address indexed token, bool exempt);
    event FeeTierUpdated(uint256 index, uint256 threshold, uint256 feeBps);
    event TreasuryUpdated(address indexed oldTreasury, address indexed newTreasury);
    event TokenSupportUpdated(address indexed token, bool supported);
    event PriceFeedUpdated(address indexed token, address indexed feed);
    event StalePriceThresholdUpdated(address indexed token, uint256 newValue);

    // ═══════════════════════════════════════════════════════════════════
    //                          ERRORS
    // ═══════════════════════════════════════════════════════════════════

    error DuplicateTransactionCode(bytes32 txCode, address recipient);
    error TransferNotFound(bytes32 transferKey);
    error NotRecipient(address caller, address expectedRecipient);
    error SettlementDateNotReached(uint256 settlementDate, uint256 currentTime);
    error AlreadyReleased(bytes32 transferKey);
    error AlreadyRejected(bytes32 transferKey);
    error ZeroAmount();
    error ZeroAddress();
    error TokenNotSupported(address token);
    error PriceFeedNotSet(address token);
    error InvalidPrice(address token);
    error StalePrice(address token);
    error FeeExceedsMax(uint256 fee, uint256 maxFee);
    error ExceedsAccruedFees(address token, uint256 requested, uint256 available);
    error CannotExtendSettlement(uint256 currentDate, uint256 newDate);
    error ClaimableNotFound(bytes32 key);
    error InvalidExpiry();
    error AlreadyClaimed(bytes32 key);
    error AlreadyReclaimed(bytes32 key);
    error ExpiryNotReached(uint256 expiry, uint256 currentTime);
    error InvalidSignature();
    error CampaignNotFound(bytes32 key);
    error CampaignClosed(bytes32 key);
    error CampaignEmpty(bytes32 key);
    error AlreadyClaimedCampaign(bytes32 key, address payoutTo);
    error InvalidCampaignParams();
    error AllowanceNotFound(bytes32 key);
    error InvalidPeriod();
    error NothingDue(bytes32 key);
    error FunderUnfunded(bytes32 key);
    error AllowanceEnded(bytes32 key);
    error InvalidMaxArrears();
    error ClaimWindowClosed(uint256 expiry, uint256 currentTime); // VEV-02
    error InvalidRecipient();                                     // VEV-06 (address(this) as destination)
    error FeeExceedsCap(uint256 feeBps, uint256 maxBps);          // VEV-04
    error NothingToWithdraw();                                    // VEV-03 pull
    error Unauthorized();                                         // VEV-03 self-only _payout
    error NativeTransferFailed();                                 // a native .call payout failed
    error ArrayLengthMismatch();
    error InvalidTierIndex();
    error ZeroThreshold();
    error NoPriceFeed();

    // ═══════════════════════════════════════════════════════════════════
    //                        CONSTRUCTOR
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Deploys the settlement protocol with the default fee-tier schedule (0 bps free tier first).
    /// @param _treasury Address that receives swept protocol fees (the 2-of-3 Gnosis Safe at launch).
    /// @param _weth Canonical Wrapped-ETH for the native deliver-or-credit fallback (VEV-03).
    constructor(address _treasury, address _weth) Ownable(msg.sender) EIP712("VektesProtocolV2", "2") {
        if (_treasury == address(0)) revert ZeroAddress();
        if (_weth == address(0)) revert ZeroAddress();
        treasury = _treasury;
        WETH = _weth;

        // Default fee tiers (thresholds in 6-decimal USD equivalent). Launch flips all to 0 bps (free).
        feeTiers.push(FeeTier(10_000e6, 0));         // $0-10K/month  → 0%
        feeTiers.push(FeeTier(100_000e6, 5));        // $10K-100K     → 0.005%
        feeTiers.push(FeeTier(1_000_000e6, 10));     // $100K-1M      → 0.01%
        feeTiers.push(FeeTier(type(uint256).max, 20)); // $1M+        → 0.02%
    }

    // ═══════════════════════════════════════════════════════════════════
    //                      SEND (create transfer)
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Send an ERC-20 transfer with a unique code and optional settlement date.
    /// @param token ERC-20 token address (must be supported).
    /// @param to Recipient (fixed; funds can only ever go here).
    /// @param amount Amount to pull from the sender; the recipient receives amount minus the in-kind fee.
    /// @param txCode User-provided unique code (per sender→recipient).
    /// @param settlementDate Unix time when release becomes possible (0 or past = instant, same-tx delivery).
    function send(address token, address to, uint256 amount, bytes32 txCode, uint256 settlementDate)
        external nonReentrant whenNotPaused
    {
        _send(token, to, amount, txCode, settlementDate, type(uint256).max);
    }

    /// @notice Same as send, but reverts if the in-kind fee would exceed `maxFee` (in the transfer asset).
    /// @dev Slippage guard against a tier-boundary move; `maxFee = 0` disables the cap. Quote with previewFee().
    function send(address token, address to, uint256 amount, bytes32 txCode, uint256 settlementDate, uint256 maxFee)
        external nonReentrant whenNotPaused
    {
        _send(token, to, amount, txCode, settlementDate, maxFee);
    }

    /// @notice §4 Single-signature send for ERC-2612 tokens (e.g. USDC): permit + send in one tx, no
    ///         separate approve. `permit` is wrapped so a front-run of the permit can't brick the send
    ///         (the subsequent transferFrom still works from the resulting/pre-existing allowance).
    function sendWithPermit(
        address token,
        address to,
        uint256 amount,
        bytes32 txCode,
        uint256 settlementDate,
        uint256 maxFee,
        uint256 deadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external nonReentrant whenNotPaused {
        try IERC20Permit(token).permit(msg.sender, address(this), amount, deadline, v, r, s) {} catch {}
        _send(token, to, amount, txCode, settlementDate, maxFee);
    }

    function _send(
        address token,
        address to,
        uint256 amount,
        bytes32 txCode,
        uint256 settlementDate,
        uint256 maxFee
    ) internal {
        if (amount == 0) revert ZeroAmount();
        if (to == address(0)) revert ZeroAddress();
        if (to == address(this)) revert InvalidRecipient(); // VEV-06
        if (!supportedTokens[token]) revert TokenNotSupported(token);

        bytes32 codeKey = keccak256(abi.encodePacked(msg.sender, to, txCode));
        if (usedCodes[codeKey]) revert DuplicateTransactionCode(txCode, to);
        usedCodes[codeKey] = true;

        // Pull first, credit the ACTUAL received balance (FoT/rebasing-safe, VEK-07).
        uint256 balBefore = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = IERC20(token).balanceOf(address(this)) - balBefore;

        (uint256 net, uint256 fee, uint256 usdValue) = _applyFee(msg.sender, token, received, maxFee);

        totalTransfers++;

        bool instant = settlementDate <= block.timestamp;
        if (!instant) {
            // Escrow holds both `net` (owed to recipient) and `fee` (pending) until the transfer resolves.
            transfers[codeKey] = Transfer({
                token: token,
                sender: msg.sender,
                recipient: to,
                amount: net,
                fee: fee,
                settlementDate: settlementDate,
                createdAt: block.timestamp,
                txCode: txCode,
                released: false,
                rejected: false,
                usdVolume: usdValue,             // VEV-05: reversed on reject if still in-period
                volumePeriod: _getCurrentMonth()
            });
            emit TransferCreated(codeKey, msg.sender, to, token, net, fee, txCode, settlementDate, block.timestamp);
        } else {
            // Instant: the transfer is complete, so its fee is earned now.
            if (fee > 0) accruedFees[token] += fee;
            IERC20(token).safeTransfer(to, net);
            emit InstantTransfer(msg.sender, to, token, net, fee, txCode, block.timestamp);
        }
    }

    /// @notice Send native ETH with a unique code and optional settlement date. Recipient receives
    ///         msg.value minus the in-kind fee.
    function sendNative(address to, bytes32 txCode, uint256 settlementDate)
        external payable nonReentrant whenNotPaused
    {
        _sendNative(to, txCode, settlementDate, type(uint256).max);
    }

    /// @notice Same as sendNative, with an in-kind fee slippage cap (0 = no cap). See send().
    function sendNative(address to, bytes32 txCode, uint256 settlementDate, uint256 maxFee)
        external payable nonReentrant whenNotPaused
    {
        _sendNative(to, txCode, settlementDate, maxFee);
    }

    function _sendNative(address to, bytes32 txCode, uint256 settlementDate, uint256 maxFee) internal {
        if (msg.value == 0) revert ZeroAmount();
        if (to == address(0)) revert ZeroAddress();
        if (to == address(this)) revert InvalidRecipient(); // VEV-06

        bytes32 codeKey = keccak256(abi.encodePacked(msg.sender, to, txCode));
        if (usedCodes[codeKey]) revert DuplicateTransactionCode(txCode, to);
        usedCodes[codeKey] = true;

        (uint256 net, uint256 fee, uint256 usdValue) = _applyFee(msg.sender, address(0), msg.value, maxFee);

        totalTransfers++;

        bool instant = settlementDate <= block.timestamp;
        if (!instant) {
            transfers[codeKey] = Transfer({
                token: address(0),
                sender: msg.sender,
                recipient: to,
                amount: net,
                fee: fee,
                settlementDate: settlementDate,
                createdAt: block.timestamp,
                txCode: txCode,
                released: false,
                rejected: false,
                usdVolume: usdValue,             // VEV-05
                volumePeriod: _getCurrentMonth()
            });
            emit TransferCreated(codeKey, msg.sender, to, address(0), net, fee, txCode, settlementDate, block.timestamp);
        } else {
            if (fee > 0) accruedFees[address(0)] += fee;
            (bool ok, ) = payable(to).call{value: net}("");
            if (!ok) revert NativeTransferFailed();
            emit InstantTransfer(msg.sender, to, address(0), net, fee, txCode, block.timestamp);
        }
    }

    /// @notice Compute (net, fee) for a transfer. Fee-exempt tokens skip the oracle, volume and fee.
    /// @dev Volume is updated for priced tokens even when the current bps is 0, so senders still progress
    ///      through tiers. The fee is a straight percentage of the received asset — no $VEK price is read.
    function _applyFee(address sender, address token, uint256 received, uint256 maxFee)
        internal returns (uint256 net, uint256 fee, uint256 usdValue)
    {
        if (feeExempt[token]) return (received, 0, 0);

        usdValue = _toUsd6(token, received);
        _updateMonthlyVolume(sender, usdValue);
        uint256 bps = _feeBps(sender);
        if (bps == 0) return (received, 0, usdValue);

        fee = (received * bps) / 100_000;
        // VEV-04: maxFee is now ALWAYS a strict cap (no "0 == disabled" special case), so a caller can
        // demand a zero fee and a previewFee()==0 is honored. Internal callers that want no cap pass
        // type(uint256).max.
        if (fee > maxFee) revert FeeExceedsMax(fee, maxFee);
        net = received - fee;
    }

    /// @notice Pull `amount` of `token` from the caller, credit the actual received balance (FoT-safe),
    ///         apply + accrue the in-kind fee, and return the net. Used by the campaign funding paths.
    function _pullWithFee(address token, uint256 amount, uint256 maxFee) internal returns (uint256 net) {
        uint256 balBefore = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = IERC20(token).balanceOf(address(this)) - balBefore;
        uint256 fee;
        (net, fee, ) = _applyFee(msg.sender, token, received, maxFee); // VEV-04: caller-supplied cap
        if (fee > 0) accruedFees[token] += fee;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                 RELEASE / REJECT (resolve transfer)
    // ═══════════════════════════════════════════════════════════════════

    // NOTE: release/releaseMany/reject are intentionally NOT whenNotPaused — a pause must never trap
    // funds already locked in the contract.

    /// @notice §1 Release a settled transfer to its recipient. Permissionless: ANYONE may call on/after
    ///         the settlement date. Funds always go to the recipient fixed at send() time, so a
    ///         third-party caller can only complete the intended payment.
    /// @param sender Original sender.
    /// @param recipient Original recipient (funds go here regardless of msg.sender).
    /// @param txCode The code used in the original send.
    function release(address sender, address recipient, bytes32 txCode) external nonReentrant {
        bytes32 key = keccak256(abi.encodePacked(sender, recipient, txCode));
        _release(key);
    }

    /// @notice §4 Release many due transfers in one tx (keeper/platform batch). Invalid/not-yet-due/
    ///         already-resolved entries are skipped.
    function releaseMany(
        address[] calldata senders,
        address[] calldata recipients,
        bytes32[] calldata txCodes
    ) external nonReentrant {
        uint256 n = senders.length;
        if (n != recipients.length || n != txCodes.length) revert ArrayLengthMismatch();
        for (uint256 i = 0; i < n; i++) {
            bytes32 key = keccak256(abi.encodePacked(senders[i], recipients[i], txCodes[i]));
            Transfer storage t = transfers[key];
            if (t.amount == 0) continue;
            if (block.timestamp < t.settlementDate) continue;
            if (t.released || t.rejected) continue;
            _release(key);
        }
    }

    function _release(bytes32 key) internal {
        Transfer storage t = transfers[key];
        if (t.amount == 0) revert TransferNotFound(key);
        if (block.timestamp < t.settlementDate) revert SettlementDateNotReached(t.settlementDate, block.timestamp);
        if (t.released) revert AlreadyReleased(key);
        if (t.rejected) revert AlreadyRejected(key);

        t.released = true;
        // The transfer is now complete → its fee is earned.
        if (t.fee > 0) accruedFees[t.token] += t.fee;

        // VEV-03/07: deliver to the fixed recipient; if the push can't be delivered (non-payable contract,
        // frozen token, ...) credit it for pull-withdrawal instead of reverting — so one bad recipient can
        // neither permanently strand its own escrow nor, inside releaseMany, revert everyone else's release.
        _deliverOrCredit(t.token, t.recipient, t.amount);

        emit TransferReleased(key, t.recipient, msg.sender, t.token, t.amount, block.timestamp);
    }

    // ═══════════════════════════════════════════════════════════════════
    //         VEV-03/07: deliver-or-credit (pull fallback) + withdraw
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Performs the actual outbound transfer. SELF-ONLY: invoked as `this._payout(...)` from
    ///         within a try/catch, so a failed delivery is caught and credited rather than reverting the
    ///         whole call. Not `nonReentrant` on purpose — it runs inside an already-guarded entrypoint.
    function _payout(address token, address to, uint256 amount) external {
        if (msg.sender != address(this)) revert Unauthorized();
        if (token == address(0)) {
            (bool ok, ) = payable(to).call{value: amount}("");
            if (!ok) revert NativeTransferFailed();
        } else {
            IERC20(token).safeTransfer(to, amount);
        }
    }

    /// @notice Try to deliver `amount` of `token` to `beneficiary`; on failure recover the funds without
    ///         reverting. For NATIVE ETH (VEV-03), a failed push (recipient with no payable `receive`) is
    ///         wrapped to WETH and delivered as an ERC-20 — which can't be blocked by a missing receive — so
    ///         the funds reach the recipient without it needing to call `withdraw`. For an ERC-20 whose
    ///         transfer fails (e.g. a token that froze/blocklisted the address), the amount is credited to
    ///         the beneficiary's withdrawable balance for a later pull via withdraw(token, to). Callers must
    ///         already hold the reentrancy guard.
    function _deliverOrCredit(address token, address beneficiary, uint256 amount) internal returns (bool) {
        if (amount == 0) return true;
        try this._payout(token, beneficiary, amount) {
            return true;
        } catch {
            if (token == address(0)) {
                // Native push failed → wrap to WETH and deliver the ERC-20 to the recipient.
                IWETH(WETH).deposit{value: amount}();
                try this._payout(WETH, beneficiary, amount) {
                    emit PayoutWrapped(beneficiary, amount);
                    return true;
                } catch {
                    // Extreme edge (a WETH that could block the transfer) — still recoverable via pull.
                    withdrawable[beneficiary][WETH] += amount;
                    emit PayoutDeferred(beneficiary, WETH, amount);
                    return false;
                }
            }
            withdrawable[beneficiary][token] += amount;
            emit PayoutDeferred(beneficiary, token, amount);
            return false;
        }
    }

    /// @notice VEV-03: pull a previously-deferred credit to an address of your choosing. This is the
    ///         recovery path when a fixed-destination push could not be delivered — e.g. a recipient
    ///         contract that can't receive the asset, or a token that froze the original address.
    /// @param token The credited asset (address(0) = native ETH).
    /// @param to Where to send it (you choose — need not be the original destination).
    function withdraw(address token, address to) external nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        uint256 amt = withdrawable[msg.sender][token];
        if (amt == 0) revert NothingToWithdraw();
        withdrawable[msg.sender][token] = 0; // effects before interaction; a failed `to` reverts and restores the credit
        if (token == address(0)) {
            (bool ok, ) = payable(to).call{value: amt}("");
            if (!ok) revert NativeTransferFailed();
        } else {
            IERC20(token).safeTransfer(to, amt);
        }
        emit Withdrawn(msg.sender, token, to, amt);
    }

    /// @notice §1 Recipient declines a pending scheduled transfer at ANY time until it is released; the
    ///         full escrow (net + fee) is refunded to the ORIGINAL SENDER. Only the recipient may call;
    ///         the sender can never cancel, reverse, or redirect. After the settlement date this races
    ///         release() (whichever lands first wins); a released transfer can no longer be rejected.
    function reject(address sender, bytes32 txCode) external nonReentrant {
        bytes32 key = keccak256(abi.encodePacked(sender, msg.sender, txCode));
        Transfer storage t = transfers[key];

        if (t.amount == 0) revert TransferNotFound(key);
        if (msg.sender != t.recipient) revert NotRecipient(msg.sender, t.recipient);
        if (t.released) revert AlreadyReleased(key);
        if (t.rejected) revert AlreadyRejected(key);

        t.rejected = true;

        // VEV-05: undo this transfer's contribution to the sender's monthly fee volume, but only while that
        // volume is still live (same 30-day period, not already reset). Saturating subtraction for safety.
        if (t.usdVolume > 0 && t.volumePeriod == _getCurrentMonth() && volumeResetMonth[t.sender] == t.volumePeriod) {
            uint256 v = monthlyVolume[t.sender];
            monthlyVolume[t.sender] = v > t.usdVolume ? v - t.usdVolume : 0;
        }

        // Full unwind: refund net + fee to the sender (the fee was never accrued for a scheduled transfer).
        // VEV-03: credit the sender for pull-withdrawal if the push can't be delivered, instead of reverting.
        uint256 refund = t.amount + t.fee;
        _deliverOrCredit(t.token, t.sender, refund);

        emit TransferRejected(key, t.recipient, t.sender, t.token, t.amount, block.timestamp);
    }

    /// @notice The SENDER may bring a scheduled transfer's settlement date EARLIER (never later). This
    ///         only accelerates payment to the same recipient, so it does not weaken sender-finality —
    ///         the sender still cannot cancel, reverse, or redirect. Not pausable (like release/reject).
    /// @dev Sender-only by construction: the key binds msg.sender as the sender, so a non-sender's key
    ///      simply won't be found. `newDate` must be strictly less than the current date (0/past is allowed,
    ///      which makes the transfer immediately releasable; the recipient's reject option stays open until release).
    /// @param recipient Original recipient.
    /// @param txCode The code used in the original send.
    /// @param newDate The new, earlier settlement date.
    function shortenSettlementDate(address recipient, bytes32 txCode, uint256 newDate) external {
        bytes32 key = keccak256(abi.encodePacked(msg.sender, recipient, txCode));
        Transfer storage t = transfers[key];

        if (t.amount == 0) revert TransferNotFound(key);
        if (t.released) revert AlreadyReleased(key);
        if (t.rejected) revert AlreadyRejected(key);
        if (newDate >= t.settlementDate) revert CannotExtendSettlement(t.settlementDate, newDate);

        uint256 old = t.settlementDate;
        t.settlementDate = newDate;
        emit SettlementDateShortened(key, msg.sender, old, newDate);
    }

    // ═══════════════════════════════════════════════════════════════════
    //              §10 CLAIM-BY-LINK (no recipient address)
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Lock an ERC-20 payment to a one-time claim key instead of a recipient address. Whoever
    ///         holds the key (shared as a link) can later claim it to an address of their choice; if it's
    ///         never claimed, the sender may reclaim after `expiry`.
    /// @param token ERC-20 token (must be supported).
    /// @param amount Amount to pull; the claimant receives amount minus the in-kind fee.
    /// @param txCode Unique code (per sender→claimAddr).
    /// @param claimAddr Address of the one-time claim keypair (the private key is the shareable "code").
    /// @param expiry Unix time on/after which the sender may reclaim if unclaimed (must be in the future).
    /// @notice Create a claim-by-link escrow. `maxFee` (VEV-04) caps the in-kind fee (0 = require a zero
    ///         fee; type(uint256).max = no cap). Front-run-safe claim + expiry-reclaim.
    function createClaimable(address token, uint256 amount, bytes32 txCode, address claimAddr, uint256 expiry, uint256 maxFee)
        external nonReentrant whenNotPaused
    {
        _createClaimable(token, amount, txCode, claimAddr, expiry, maxFee);
    }

    function _createClaimable(address token, uint256 amount, bytes32 txCode, address claimAddr, uint256 expiry, uint256 maxFee) internal {
        if (amount == 0) revert ZeroAmount();
        if (claimAddr == address(0)) revert ZeroAddress();
        if (!supportedTokens[token]) revert TokenNotSupported(token);
        if (expiry <= block.timestamp) revert InvalidExpiry();

        bytes32 key = keccak256(abi.encodePacked(msg.sender, claimAddr, txCode));
        if (usedCodes[key]) revert DuplicateTransactionCode(txCode, claimAddr);
        usedCodes[key] = true;

        uint256 balBefore = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = IERC20(token).balanceOf(address(this)) - balBefore;

        (uint256 net, uint256 fee, ) = _applyFee(msg.sender, token, received, maxFee);
        totalTransfers++;
        _storeClaimable(key, token, claimAddr, net, fee, txCode, expiry);
    }

    /// @notice Native-ETH version of createClaimable. The claimant receives msg.value minus the fee.
    /// @notice Native-ETH claim-by-link. `maxFee` (VEV-04) caps the in-kind fee (0 = require a zero fee).
    function createClaimableNative(bytes32 txCode, address claimAddr, uint256 expiry, uint256 maxFee)
        external payable nonReentrant whenNotPaused
    {
        _createClaimableNative(txCode, claimAddr, expiry, maxFee);
    }

    function _createClaimableNative(bytes32 txCode, address claimAddr, uint256 expiry, uint256 maxFee) internal {
        if (msg.value == 0) revert ZeroAmount();
        if (claimAddr == address(0)) revert ZeroAddress();
        if (expiry <= block.timestamp) revert InvalidExpiry();

        bytes32 key = keccak256(abi.encodePacked(msg.sender, claimAddr, txCode));
        if (usedCodes[key]) revert DuplicateTransactionCode(txCode, claimAddr);
        usedCodes[key] = true;

        (uint256 net, uint256 fee, ) = _applyFee(msg.sender, address(0), msg.value, maxFee);
        totalTransfers++;
        _storeClaimable(key, address(0), claimAddr, net, fee, txCode, expiry);
    }

    function _storeClaimable(
        bytes32 key,
        address token,
        address claimAddr,
        uint256 net,
        uint256 fee,
        bytes32 txCode,
        uint256 expiry
    ) internal {
        claimables[key] = Claimable({
            token: token,
            sender: msg.sender,
            claimAddr: claimAddr,
            amount: net,
            fee: fee,
            expiry: expiry,
            createdAt: block.timestamp,
            txCode: txCode,
            claimed: false,
            reclaimed: false
        });
        emit ClaimableCreated(key, msg.sender, claimAddr, token, net, fee, txCode, expiry, block.timestamp);
    }

    /// @notice Claim a claim-by-link payment to `payoutTo`. Front-run-safe: the claim key must sign an
    ///         EIP-712 `Claim` that INCLUDES `payoutTo`, so the funds can only go to the signed address —
    ///         a watcher who copies the signature from the mempool cannot redirect it. Not pausable
    ///         (funds must never be trapped).
    /// @param sender Original creator.
    /// @param claimAddr The claim key's address.
    /// @param txCode The code used at creation.
    /// @param payoutTo Where the claimant wants the funds (signed by the claim key).
    /// @param signature EIP-712 signature over Claim(sender, claimAddr, txCode, payoutTo) by the claim key.
    function claimTo(
        address sender,
        address claimAddr,
        bytes32 txCode,
        address payoutTo,
        bytes calldata signature
    ) external nonReentrant {
        if (payoutTo == address(0)) revert ZeroAddress();
        if (payoutTo == address(this)) revert InvalidRecipient(); // VEV-06

        bytes32 key = keccak256(abi.encodePacked(sender, claimAddr, txCode));
        Claimable storage c = claimables[key];
        if (c.amount == 0) revert ClaimableNotFound(key);
        if (c.claimed) revert AlreadyClaimed(key);
        if (c.reclaimed) revert AlreadyReclaimed(key);
        // VEV-02: claim window closes at expiry, making claim and sender-reclaim mutually exclusive.
        if (block.timestamp >= c.expiry) revert ClaimWindowClosed(c.expiry, block.timestamp);

        bytes32 structHash = keccak256(abi.encode(CLAIM_TYPEHASH, sender, claimAddr, txCode, payoutTo));
        address signer = ECDSA.recover(_hashTypedDataV4(structHash), signature);
        if (signer != claimAddr) revert InvalidSignature();

        c.claimed = true;
        if (c.fee > 0) accruedFees[c.token] += c.fee;

        if (c.token == address(0)) {
            (bool ok, ) = payable(payoutTo).call{value: c.amount}("");
            if (!ok) revert NativeTransferFailed();
        } else {
            IERC20(c.token).safeTransfer(payoutTo, c.amount);
        }
        emit ClaimableClaimed(key, claimAddr, payoutTo, msg.sender, c.token, c.amount, block.timestamp);
    }

    /// @notice Sender reclaims a never-claimed claim-by-link payment after its expiry (lost-link recovery).
    ///         Sender-only by key construction. Not pausable. Refunds net + fee.
    function reclaim(address claimAddr, bytes32 txCode) external nonReentrant {
        bytes32 key = keccak256(abi.encodePacked(msg.sender, claimAddr, txCode));
        Claimable storage c = claimables[key];
        if (c.amount == 0) revert ClaimableNotFound(key);
        if (c.claimed) revert AlreadyClaimed(key);
        if (c.reclaimed) revert AlreadyReclaimed(key);
        if (block.timestamp < c.expiry) revert ExpiryNotReached(c.expiry, block.timestamp);

        c.reclaimed = true;
        uint256 refund = c.amount + c.fee;
        // VEV-03: credit the sender for pull-withdrawal if the refund push can't be delivered.
        _deliverOrCredit(c.token, c.sender, refund);
        emit ClaimableReclaimed(key, c.sender, c.token, c.amount, block.timestamp);
    }

    // ═══════════════════════════════════════════════════════════════════
    //              §11 AIRDROP CAMPAIGNS (one code, many claims)
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Fund an airdrop campaign: many recipients each claim a fixed `amountPerClaim`, once per
    ///         payout address, by holding the campaign link (which carries `campaignKey`'s private key).
    ///         ERC-20 only. The fee (if any) is charged on the funded pool at creation.
    /// @param token ERC-20 token (supported).
    /// @param amountPerClaim Fixed amount each claim delivers.
    /// @param poolAmount Total to fund now (must cover at least one claim after fee); top up later via topUpCampaign.
    /// @param campaignKey Shared claim-key address; its private key is embedded in the shared link.
    /// @param txCode Unique code (per sender→campaignKey).
    /// @param expiry Unix time on/after which the sender may reclaim the remainder.
    /// @notice Fund an airdrop campaign. `maxFee` (VEV-04) caps the in-kind fee on the funded pool.
    function createCampaign(
        address token,
        uint256 amountPerClaim,
        uint256 poolAmount,
        address campaignKey,
        bytes32 txCode,
        uint256 expiry,
        uint256 maxFee
    ) external nonReentrant whenNotPaused {
        _createCampaign(token, amountPerClaim, poolAmount, campaignKey, txCode, expiry, maxFee);
    }

    function _createCampaign(
        address token,
        uint256 amountPerClaim,
        uint256 poolAmount,
        address campaignKey,
        bytes32 txCode,
        uint256 expiry,
        uint256 maxFee
    ) internal {
        if (amountPerClaim == 0 || poolAmount < amountPerClaim) revert InvalidCampaignParams();
        if (campaignKey == address(0)) revert ZeroAddress();
        if (!supportedTokens[token]) revert TokenNotSupported(token);
        if (expiry <= block.timestamp) revert InvalidExpiry();

        bytes32 key = keccak256(abi.encodePacked(msg.sender, campaignKey, txCode));
        if (usedCodes[key]) revert DuplicateTransactionCode(txCode, campaignKey);
        usedCodes[key] = true;

        uint256 net = _pullWithFee(token, poolAmount, maxFee);
        if (net < amountPerClaim) revert InvalidCampaignParams();

        totalTransfers++;
        campaigns[key] = Campaign({
            token: token,
            sender: msg.sender,
            campaignKey: campaignKey,
            amountPerClaim: amountPerClaim,
            remaining: net,
            expiry: expiry,
            createdAt: block.timestamp,
            txCode: txCode,
            closed: false
        });
        emit CampaignCreated(key, msg.sender, campaignKey, token, amountPerClaim, net, txCode, expiry);
    }

    /// @notice Sender adds more funds to a live campaign (fee applies to the top-up). Sender-only by key.
    /// @notice Top up a live campaign. `maxFee` (VEV-04) caps the in-kind fee on the top-up.
    function topUpCampaign(address campaignKey, bytes32 txCode, uint256 addAmount, uint256 maxFee) external nonReentrant whenNotPaused {
        _topUpCampaign(campaignKey, txCode, addAmount, maxFee);
    }

    function _topUpCampaign(address campaignKey, bytes32 txCode, uint256 addAmount, uint256 maxFee) internal {
        if (addAmount == 0) revert ZeroAmount();
        bytes32 key = keccak256(abi.encodePacked(msg.sender, campaignKey, txCode));
        Campaign storage c = campaigns[key];
        if (c.amountPerClaim == 0) revert CampaignNotFound(key);
        if (c.closed) revert CampaignClosed(key);

        uint256 net = _pullWithFee(c.token, addAmount, maxFee);
        c.remaining += net;
        emit CampaignToppedUp(key, msg.sender, net, c.remaining);
    }

    /// @notice Claim one fixed payout from a campaign to `payoutTo`. Front-run-safe (the campaign key
    ///         signs an EIP-712 `Claim` that includes `payoutTo`) and limited to one claim per payout
    ///         address per campaign. Not pausable.
    function claimCampaign(
        address sender,
        address campaignKey,
        bytes32 txCode,
        address payoutTo,
        bytes calldata signature
    ) external nonReentrant {
        if (payoutTo == address(0)) revert ZeroAddress();
        if (payoutTo == address(this)) revert InvalidRecipient(); // VEV-06
        bytes32 key = keccak256(abi.encodePacked(sender, campaignKey, txCode));
        Campaign storage c = campaigns[key];
        if (c.amountPerClaim == 0) revert CampaignNotFound(key);
        if (c.closed) revert CampaignClosed(key);
        // VEV-02: claim window closes at expiry, making claim and sender-reclaim mutually exclusive.
        if (block.timestamp >= c.expiry) revert ClaimWindowClosed(c.expiry, block.timestamp);
        if (c.remaining < c.amountPerClaim) revert CampaignEmpty(key);
        if (campaignClaimed[key][payoutTo]) revert AlreadyClaimedCampaign(key, payoutTo);

        bytes32 structHash = keccak256(abi.encode(CLAIM_TYPEHASH, sender, campaignKey, txCode, payoutTo));
        if (ECDSA.recover(_hashTypedDataV4(structHash), signature) != campaignKey) revert InvalidSignature();

        campaignClaimed[key][payoutTo] = true;
        uint256 amt = c.amountPerClaim;
        c.remaining -= amt;

        IERC20(c.token).safeTransfer(payoutTo, amt);
        emit CampaignClaimed(key, campaignKey, payoutTo, c.token, amt, c.remaining);
    }

    /// @notice Sender reclaims the unclaimed remainder of a campaign after its expiry. Sender-only. Not pausable.
    function reclaimCampaign(address campaignKey, bytes32 txCode) external nonReentrant {
        bytes32 key = keccak256(abi.encodePacked(msg.sender, campaignKey, txCode));
        Campaign storage c = campaigns[key];
        if (c.amountPerClaim == 0) revert CampaignNotFound(key);
        if (c.closed) revert CampaignClosed(key);
        if (block.timestamp < c.expiry) revert ExpiryNotReached(c.expiry, block.timestamp);

        c.closed = true;
        uint256 refund = c.remaining;
        c.remaining = 0;
        // VEV-03: credit the sender for pull-withdrawal if the refund push can't be delivered (no-op if 0).
        _deliverOrCredit(c.token, c.sender, refund);
        emit CampaignReclaimed(key, c.sender, c.token, refund);
    }

    // ═══════════════════════════════════════════════════════════════════
    //          §12 RECURRING ALLOWANCE (standing order / direct debit)
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Create a recurring standing order to a NAMED recipient. Only the caller (the sender/funder)
    ///         can create it, and the recipient is fixed here and can never be changed. No funds are locked
    ///         now — this only records the schedule. Each period the recipient may pull `amountPerPeriod`
    ///         from the sender's wallet via the sender's standing ERC-20 allowance to this contract. Because
    ///         funds are pulled from the sender at claim time (not escrowed), a claim succeeds only while the
    ///         sender keeps enough balance + approval — arrears are best-effort, exactly like a bank standing
    ///         order. The sender MUST separately approve() this contract for the token. ERC-20 only.
    /// @param token ERC-20 token (must be supported).
    /// @param recipient Named payee (fixed for the life of the allowance; funds can only ever go here).
    /// @param amountPerPeriod Fixed amount owed each period.
    /// @param periodLength Seconds per period (e.g. 30 days for a monthly allowance).
    /// @param startTime When the FIRST payment unlocks: 0 = now (the first pull is immediate). Set a future
    ///        time to delay the first pull to a sender-chosen date (each later period unlocks one periodLength
    ///        after that); a past time makes several periods immediately claimable at once.
    /// @param endTime REQUIRED hard end date (must be after startTime) — no open-ended orders. No period
    ///        accrues past it, so the recipient can never charge beyond endTime (periods unlocked before it stay
    ///        claimable, within the grace window). The sender can push it out later via `extendAllowance`
    ///        (renew). The app defaults this to ~1 year from the start.
    /// @param maxArrears Max number of unclaimed periods the recipient can ever claim at once (must be ≥ 1).
    ///        Older unclaimed periods lapse automatically, so a long-dormant order can't be drained in bulk
    ///        when the sender's wallet is later funded (anti-"zombie-billing"). e.g. 1 = strict use-it-or-lose-
    ///        it; 3 = up to three recent missed periods recoverable.
    /// @param txCode Unique code (per sender→recipient), so one sender can run several allowances to a payee.
    function createAllowance(
        address token,
        address recipient,
        uint256 amountPerPeriod,
        uint256 periodLength,
        uint256 startTime,
        uint256 endTime,
        uint256 maxArrears,
        bytes32 txCode
    ) external whenNotPaused {
        if (amountPerPeriod == 0) revert ZeroAmount();
        if (recipient == address(0)) revert ZeroAddress();
        if (!supportedTokens[token]) revert TokenNotSupported(token);
        if (periodLength == 0) revert InvalidPeriod();
        if (maxArrears == 0) revert InvalidMaxArrears();

        uint256 start = startTime == 0 ? block.timestamp : startTime;
        if (endTime <= start) revert InvalidExpiry(); // end date is required and must be after the start

        bytes32 key = keccak256(abi.encodePacked(msg.sender, recipient, txCode));
        if (usedCodes[key]) revert DuplicateTransactionCode(txCode, recipient);
        usedCodes[key] = true;

        allowances[key] = Allowance({
            token: token,
            sender: msg.sender,
            recipient: recipient,
            amountPerPeriod: amountPerPeriod,
            periodLength: periodLength,
            startTime: start,
            claimedPeriods: 0,
            endTime: endTime,
            maxArrears: maxArrears,
            txCode: txCode,
            cancelled: false
        });
        emit AllowanceCreated(key, msg.sender, recipient, token, amountPerPeriod, periodLength, start, endTime, maxArrears, txCode);
    }

    /// @notice Recipient pulls accrued periods — recent arrears included, but only up to the `maxArrears` grace
    ///         window (older unclaimed periods have lapsed). Best-effort & RESUMABLE, like a card / direct-debit
    ///         charge: it pays as many WHOLE claimable periods as the sender can currently cover (balance ∩
    ///         standing approval); if the sender is short, it collects what it can and the rest simply isn't
    ///         collected this time — billing keeps running and the merchant can retry next cycle (still bounded
    ///         by `maxArrears`). A missed pull does NOT end the order. Reverts with NothingDue if no whole
    ///         period is claimable (a period can never be claimed twice), FunderUnfunded if the sender can't
    ///         cover even one period right now (retry later — no state change), or AllowanceEnded if the sender
    ///         has hard-cancelled (all unclaimed periods are then forfeited). Not pausable.
    /// @param sender The allowance's funder.
    /// @param recipient The named payee (must be the caller).
    /// @param txCode The code used at creation.
    /// @notice Claim due periods of a standing order. `maxFee` (VEV-04) caps the in-kind fee on the pulled amount (0 = require
    ///         zero fee). The fee is charged against the funder's pulled amount; the cap protects the
    ///         recipient's net if a fee tier / oracle / volume change moves the fee between intent and claim.
    function claimAllowance(address sender, address recipient, bytes32 txCode, uint256 maxFee) external nonReentrant {
        _claimAllowance(sender, recipient, txCode, maxFee);
    }

    function _claimAllowance(address sender, address recipient, bytes32 txCode, uint256 maxFee) internal {
        bytes32 key = keccak256(abi.encodePacked(sender, recipient, txCode));
        Allowance storage a = allowances[key];
        if (a.amountPerPeriod == 0) revert AllowanceNotFound(key);
        if (a.cancelled) revert AllowanceEnded(key); // sender hard-cancelled → all unclaimed periods forfeited
        if (msg.sender != a.recipient) revert NotRecipient(msg.sender, a.recipient);

        (uint256 unlocked, uint256 floor) = _accrual(a);
        uint256 due = unlocked > floor ? unlocked - floor : 0; // ≤ maxArrears (older unclaimed periods lapsed)
        if (due == 0) revert NothingDue(key);

        // Best-effort & resumable: pay as many whole periods as the funder can cover right now (balance ∩
        // approval). Any shortfall is simply not collected this time — the order is NOT frozen; billing keeps
        // accruing and the merchant retries next cycle (bounded by maxArrears). If not even one period is
        // affordable, revert with no state change so the merchant can retry later.
        uint256 affordable = _funderSpendable(a.token, a.sender) / a.amountPerPeriod;
        uint256 pay = due < affordable ? due : affordable;
        if (pay == 0) revert FunderUnfunded(key);

        // Effects before interaction: advance the counter past both the lapsed periods (up to `floor`) and the
        // paid ones, so a period can't be double-claimed, lapsed periods can't be revived, and a reentered
        // call sees nothing more affordable. Any unpaid-but-still-claimable periods remain for the next cycle.
        a.claimedPeriods = floor + pay;
        uint256 gross = pay * a.amountPerPeriod;

        // Pull from the FUNDER (not the caller), credit the actual received balance (FoT-safe), apply the
        // in-kind fee attributed to the funder, and deliver the net to the recipient.
        uint256 balBefore = IERC20(a.token).balanceOf(address(this));
        IERC20(a.token).safeTransferFrom(a.sender, address(this), gross);
        uint256 received = IERC20(a.token).balanceOf(address(this)) - balBefore;

        (uint256 net, uint256 fee, ) = _applyFee(a.sender, a.token, received, maxFee); // VEV-04: caller cap
        if (fee > 0) accruedFees[a.token] += fee;

        IERC20(a.token).safeTransfer(a.recipient, net);
        emit AllowanceClaimed(key, a.recipient, a.token, pay, net, fee, a.claimedPeriods, block.timestamp);
    }

    /// @notice Sender HARD-cancels the standing order: it terminates immediately and the recipient FORFEITS
    ///         every unclaimed period (arrears included). The payment is treated as an advance for services
    ///         still to be rendered, so once the sender cancels there is nothing left to claim — the
    ///         recipient's only protection is to have claimed promptly. Sender-only by key construction;
    ///         reverts if already cancelled. Not pausable.
    function cancelAllowance(address recipient, bytes32 txCode) external {
        bytes32 key = keccak256(abi.encodePacked(msg.sender, recipient, txCode));
        Allowance storage a = allowances[key];
        if (a.amountPerPeriod == 0) revert AllowanceNotFound(key);
        if (a.cancelled) revert AllowanceEnded(key);
        a.cancelled = true;
        emit AllowanceCancelled(key, msg.sender, a.recipient, block.timestamp);
    }

    /// @notice Sender pushes the end date out — renews the standing order. Extend-only: `newEndTime` must be
    ///         strictly later than the current end (to bring it in early, use `cancelAllowance`, which forfeits).
    ///         Sender-only by key construction; reverts if the order was hard-cancelled. Extending a lapsed
    ///         order resumes it — the grace cap (`maxArrears`) still bounds what can be charged for the gap.
    function extendAllowance(address recipient, bytes32 txCode, uint256 newEndTime) external {
        bytes32 key = keccak256(abi.encodePacked(msg.sender, recipient, txCode));
        Allowance storage a = allowances[key];
        if (a.amountPerPeriod == 0) revert AllowanceNotFound(key);
        if (a.cancelled) revert AllowanceEnded(key);
        if (newEndTime <= a.endTime) revert InvalidExpiry(); // extend only — strictly later
        uint256 oldEndTime = a.endTime;
        a.endTime = newEndTime;
        emit AllowanceExtended(key, msg.sender, a.recipient, oldEndTime, newEndTime);
    }

    /// @notice `(unlocked, floor)` for an allowance. `unlocked` = whole periods available so far — the FIRST
    ///         unlocks AT startTime (so `startTime = now` is claimable immediately), each next one periodLength
    ///         later, capped at a sender-set end date (`endTime`) if any.
    ///         `floor` = the lowest still-claimable period index: it never drops below what's already claimed
    ///         or lapsed, and the **grace cap** raises it so only the most recent `maxArrears` unlocked periods
    ///         remain claimable — older unclaimed periods LAPSE, so a long-dormant order can't be drained in
    ///         bulk when the wallet is later funded (anti-"zombie-billing"). (A sender hard-cancel is separate:
    ///         `cancelled` blocks all claims — see cancelAllowance.)
    function _accrual(Allowance storage a) internal view returns (uint256 unlocked, uint256 floor) {
        uint256 boundary = block.timestamp;
        if (a.endTime < boundary) boundary = a.endTime;              // required end date caps accrual
        if (boundary < a.startTime) return (0, 0);                   // first period not unlocked yet
        unlocked = (boundary - a.startTime) / a.periodLength + 1;
        floor = a.claimedPeriods;
        if (unlocked > a.maxArrears && unlocked - a.maxArrears > floor) floor = unlocked - a.maxArrears;
    }

    /// @notice Whole periods currently claimable — unlocked minus what's already claimed/lapsed, bounded by
    ///         the `maxArrears` grace window (so the result is at most `maxArrears`).
    function _periodsDue(Allowance storage a) internal view returns (uint256) {
        (uint256 unlocked, uint256 floor) = _accrual(a);
        if (unlocked <= floor) return 0;
        return unlocked - floor;
    }

    /// @notice What the funder can currently pay toward an allowance: the lesser of their token balance and
    ///         their standing approval to this contract. Used to cap a best-effort claim.
    function _funderSpendable(address token, address funder) internal view returns (uint256) {
        uint256 bal = IERC20(token).balanceOf(funder);
        uint256 allow = IERC20(token).allowance(funder, address(this));
        return bal < allow ? bal : allow;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                      VIEW FUNCTIONS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Get transfer details by sender, recipient, and code.
    function getTransfer(address sender, address recipient, bytes32 txCode)
        external view returns (Transfer memory)
    {
        return transfers[keccak256(abi.encodePacked(sender, recipient, txCode))];
    }

    /// @notice Get claim-by-link details by sender, claim address, and code.
    function getClaimable(address sender, address claimAddr, bytes32 txCode)
        external view returns (Claimable memory)
    {
        return claimables[keccak256(abi.encodePacked(sender, claimAddr, txCode))];
    }

    /// @notice Get campaign details by sender, campaign key, and code.
    function getCampaign(address sender, address campaignKey, bytes32 txCode)
        external view returns (Campaign memory)
    {
        return campaigns[keccak256(abi.encodePacked(sender, campaignKey, txCode))];
    }

    /// @notice Whether `who` has already claimed from the given campaign.
    function hasClaimedCampaign(address sender, address campaignKey, bytes32 txCode, address who)
        external view returns (bool)
    {
        return campaignClaimed[keccak256(abi.encodePacked(sender, campaignKey, txCode))][who];
    }

    /// @notice Get a recurring allowance (§12) by sender, recipient, and code.
    function getAllowance(address sender, address recipient, bytes32 txCode)
        external view returns (Allowance memory)
    {
        return allowances[keccak256(abi.encodePacked(sender, recipient, txCode))];
    }

    /// @notice Preview an allowance claim: whole periods currently claimable and their gross amount. This is
    ///         the ENTITLEMENT only — it does NOT check whether the sender currently holds the balance /
    ///         approval to cover it (pull-from-sender is best-effort).
    function previewAllowanceClaim(address sender, address recipient, bytes32 txCode)
        external view returns (uint256 periodsDue, uint256 grossAmount)
    {
        Allowance storage a = allowances[keccak256(abi.encodePacked(sender, recipient, txCode))];
        if (a.amountPerPeriod == 0 || a.cancelled) return (0, 0); // cancelled → nothing claimable (forfeited)
        periodsDue = _periodsDue(a);
        grossAmount = periodsDue * a.amountPerPeriod;
    }

    /// @notice Whether a code has been used for a sender→recipient pair.
    function isCodeUsed(address sender, address recipient, bytes32 txCode) external view returns (bool) {
        return usedCodes[keccak256(abi.encodePacked(sender, recipient, txCode))];
    }

    /// @notice Whether a transfer can be released right now (exists, unresolved, past its settlement date).
    function isReleasable(address sender, address recipient, bytes32 txCode) external view returns (bool) {
        Transfer storage t = transfers[keccak256(abi.encodePacked(sender, recipient, txCode))];
        return (t.amount > 0 && !t.released && !t.rejected && block.timestamp >= t.settlementDate);
    }

    /// @notice Preview the in-kind protocol fee (in the transfer asset) for `amount` of `token`.
    /// @dev Mirrors _applyFee: the transfer's own value counts toward the sender's tier, so this equals
    ///      the fee actually charged and is safe to pass as `maxFee`. Returns 0 for fee-exempt tokens.
    function previewFee(address sender, address token, uint256 amount) external view returns (uint256) {
        if (feeExempt[token]) return 0;
        uint256 usdValue = _toUsd6(token, amount);
        uint256 bps = _feeBpsForVolume(_currentVolume(sender) + usdValue);
        if (bps == 0) return 0;
        return (amount * bps) / 100_000;
    }

    /// @notice Current fee tier for a sender based on their monthly volume.
    function getCurrentTier(address sender) external view returns (uint256 tierIndex, uint256 feeBps) {
        uint256 volume = _currentVolume(sender);
        for (uint256 i = 0; i < feeTiers.length; i++) {
            if (volume <= feeTiers[i].threshold) return (i, feeTiers[i].feeBps);
        }
        return (feeTiers.length - 1, feeTiers[feeTiers.length - 1].feeBps);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                      ADMIN FUNCTIONS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice §5 Sweep accrued in-kind fees (from completed transfers only) to the treasury. Cannot
    ///         touch escrowed user funds — it only spends the `accruedFees` accounting. The treasury/keeper
    ///         performs the buy-and-burn of $VEK off this contract.
    function withdrawFees(address token, uint256 amount) external onlyOwner nonReentrant {
        if (amount == 0) revert ZeroAmount();
        uint256 avail = accruedFees[token];
        if (amount > avail) revert ExceedsAccruedFees(token, amount, avail);
        accruedFees[token] = avail - amount;

        if (token == address(0)) {
            (bool ok, ) = payable(treasury).call{value: amount}("");
            if (!ok) revert NativeTransferFailed();
        } else {
            IERC20(token).safeTransfer(treasury, amount);
        }
        emit FeesWithdrawn(token, treasury, amount);
    }

    /// @notice §7 Flag a token fee-exempt (skips oracle/volume/fee) or clear it. Owner-gated & curated.
    function setFeeExempt(address token, bool exempt) external onlyOwner {
        feeExempt[token] = exempt;
        emit FeeExemptUpdated(token, exempt);
    }

    /// @notice Update a fee tier's volume threshold and rate (units of 0.001%).
    function updateFeeTier(uint256 index, uint256 threshold, uint256 feeBps) external onlyOwner {
        if (index >= feeTiers.length) revert InvalidTierIndex();
        if (feeBps > MAX_FEE_BPS) revert FeeExceedsCap(feeBps, MAX_FEE_BPS); // VEV-04
        feeTiers[index] = FeeTier(threshold, feeBps);
        emit FeeTierUpdated(index, threshold, feeBps);
    }

    /// @notice Set the treasury (the only destination withdrawFees() can send to).
    function setTreasury(address _treasury) external onlyOwner {
        if (_treasury == address(0)) revert ZeroAddress();
        emit TreasuryUpdated(treasury, _treasury);
        treasury = _treasury;
    }

    /// @notice Whitelist or de-list an ERC-20 (curated; standard ERC-20s only — no FoT/rebasing).
    function setTokenSupport(address token, bool supported) external onlyOwner {
        supportedTokens[token] = supported;
        emit TokenSupportUpdated(token, supported);
    }

    /// @notice Set (or clear) the Chainlink USD feed and per-feed staleness threshold for a token
    ///         (address(0) = native ETH). Not required for feeExempt tokens.
    function setPriceFeed(address token, address feed, uint256 threshold) external onlyOwner {
        if (feed == address(0)) {
            threshold = 0;
        } else {
            if (threshold == 0) revert ZeroThreshold();
        }
        priceFeeds[token] = AggregatorV3Interface(feed);
        stalePriceThreshold[token] = threshold;
        emit PriceFeedUpdated(token, feed);
        emit StalePriceThresholdUpdated(token, threshold);
    }

    /// @notice Update just the staleness threshold for an already-registered feed.
    function setStalePriceThreshold(address token, uint256 newThreshold) external onlyOwner {
        if (newThreshold == 0) revert ZeroThreshold();
        if (address(priceFeeds[token]) == address(0)) revert NoPriceFeed();
        emit StalePriceThresholdUpdated(token, newThreshold);
        stalePriceThreshold[token] = newThreshold;
    }

    /// @notice Pause new transfers (send/sendNative). Exit paths (release/releaseMany/reject) stay open.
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

    /// @notice Convert a token amount to a 6-decimal USD-equivalent using its Chainlink feed.
    function _toUsd6(address token, uint256 amount) internal view returns (uint256) {
        AggregatorV3Interface feed = priceFeeds[token];
        if (address(feed) == address(0)) revert PriceFeedNotSet(token);

        (, int256 price, , uint256 updatedAt, ) = feed.latestRoundData();
        if (price <= 0) revert InvalidPrice(token);
        if (block.timestamp - updatedAt > stalePriceThreshold[token]) revert StalePrice(token);

        uint8 feedDecimals = feed.decimals();
        uint8 tokenDecimals = token == address(0) ? NATIVE_DECIMALS : IERC20Metadata(token).decimals();

        // usd6 = amount * price * 1e6 / (10^tokenDecimals * 10^feedDecimals); mulDiv carries 512-bit product.
        uint256 denominator = (10 ** tokenDecimals) * (10 ** feedDecimals);
        return Math.mulDiv(amount, uint256(price) * 1e6, denominator);
    }

    function _getCurrentMonth() internal view returns (uint256) {
        return block.timestamp / 30 days;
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

    /// @notice Fee tier (units of 0.001%) for a given volume.
    function _feeBpsForVolume(uint256 volume) internal view returns (uint256) {
        for (uint256 i = 0; i < feeTiers.length; i++) {
            if (volume <= feeTiers[i].threshold) return feeTiers[i].feeBps;
        }
        return feeTiers[feeTiers.length - 1].feeBps;
    }

    /// @notice Current fee tier (units of 0.001%) for a sender's monthly volume.
    function _feeBps(address sender) internal view returns (uint256) {
        return _feeBpsForVolume(_currentVolume(sender));
    }

    // No receive()/fallback on purpose: a plain ETH send (empty calldata) reverts. Native funds only ever
    // enter via the payable functions (sendNative / createClaimableNative), so the contract never holds
    // untracked, unwithdrawable ETH. (Resolves self-review finding F1.)
}
