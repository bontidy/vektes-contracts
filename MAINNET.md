# Vektes Protocol — Ethereum Mainnet Deployment

v1 deployed **2026-07-31** from the CertiK-audited `audit-1.1.0` code (final report: 0 Critical/Major,
7 Resolved / 3 Acknowledged). **v2 deployed 2026-09-11** from the CertiK-audited `audit-2.6.0` code
(final report 2026-09-11: 6 Resolved / 1 Acknowledged; the one Major finding was resolved). Same source + compiler settings
as the audited builds; both protocol contracts are Etherscan "exact match" verified.

## Contracts (Ethereum mainnet, chainId 1)

| Contract | Address | Etherscan |
|---|---|---|
| **VEK Token** | `0xb4fa28e9dBA552dF8a55579Bc9494f0F7486d215` | [verified](https://etherscan.io/address/0xb4fa28e9dBA552dF8a55579Bc9494f0F7486d215#code) |
| **Vesting** | `0xcC77f6D5A6669DFf68d111D5caDf87a71d6568dc` | [verified](https://etherscan.io/address/0xcC77f6D5A6669DFf68d111D5caDf87a71d6568dc#code) |
| **Protocol v2** (`VektesProtocolV2`, `audit-2.6.0`) — **current** | `0x1340cf73cbF9d62eDfC7ECCea49aCdbA420EAd34` | [verified](https://etherscan.io/address/0x1340cf73cbF9d62eDfC7ECCea49aCdbA420EAd34#code) |
| **Protocol v1** (`VektesProtocol`, `audit-1.1.0`) — live, immutable, retired — no new transfers | `0xd0554A67EB0438a28A31adFc8D4CfBb4ec50E8B7` | [verified](https://etherscan.io/address/0xd0554A67EB0438a28A31adFc8D4CfBb4ec50E8B7#code) |

v2 is a **standalone** contract: it shares no state with v1 and there is no migration. Transfers already
scheduled on v1 are claimed on v1; new integrations should use v2. Constructor args (for verification):
treasury `0xBdCDb466c70E21A985E7eA02Be6E838aD5c00207`, WETH `0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2`.

## Governance

- **Owner:** Gnosis Safe **2-of-3** multisig `0xBdCDb466c70E21A985E7eA02Be6E838aD5c00207`
  (signers `0x72780cEd…2D2111c`, `0x583226F5…13Ed19CD`, `0xAE9a0F44…2AF99f6c3`).
- Handoff via `Ownable2Step` (deployer → Safe transfer, Safe accepts). Verify with
  `npm run verify-accept-mainnet` (v1) / `npm run accept:v2` (v2).
- **v2 handoff complete (2026-09-11):** deployed from a throwaway key `0x6e5BF48A…814b8`,
  `transferOwnership(Safe)` (tx `0xc94cbb82…fcb3f`), then the Safe executed `acceptOwnership()` (2-of-3).
  `owner()` = the Safe, `pendingOwner()` = none (`npm run accept:v2` → HANDOFF COMPLETE). The throwaway
  key was destroyed after its dust was swept.
- **Open hardening item (CertiK VEK-02 / VEV-01, acknowledged):** a ~48h Timelock on owner actions.
  The 2-of-3 Safe satisfies the "≥⅔ multisig" part; signers are listed above.

## Launch configuration

- **v1 fees (legacy): free launch.** All fee tiers set to **0 bps** (`FREE_LAUNCH`), so every transfer is free
  and no `$VEK` price oracle is required. Paid tiers (0.005 / 0.01 / 0.02%) can be restored later by
  the Safe via `updateFeeTier`, once a `$VEK/USD` feed exists.
- **Supported assets at launch:** native **ETH**, **USDC**, **USDT** (Chainlink USD feeds wired;
  ETH/USD staleness 3600s on v1 / 7200s on v2, stablecoins 90000s). Additional tokens need
  `setTokenSupport` + a feed.
- **v2 launch configuration (2026-09-11):** all four fee tiers **0 bps** (`FREE_LAUNCH`); USDC + USDT
  supported with their Chainlink feeds; **$VEK supported and fee-exempt** (free VEK-to-VEK, no oracle on
  that path); `MAX_FEE_BPS` = 1000 (immutable 1% ceiling); WETH fallback wired to canonical WETH.
  In-kind fees and buy-and-burn stay dormant until the Safe enables a tier.
- **Token supply:** fixed 1,000,000,000 VEK, minted once to the Safe (no mint function). Distribution
  is executed *from* the Safe — fund vesting, seed liquidity, etc. — and is on-chain / verifiable.

## Distribution (on-chain, current)

- **Safe** `0xBdCD…0207`: ~739.9M VEK (~74%) — treasury reserve, multisig-held, **not time-locked**.
- **Team & insider lock:** 250M VEK (25%) in **UNCX** vesting (`vestingId 5035`) — 1-year cliff to
  2027-08-04, then linear to 2030-08-04. (`VektesVesting` above is deployed but not used for this lock.)
- **Liquidity:** ~9.5M VEK in the Uniswap v3 VEK/USDT 1% pool `0x95a0…244d`, LP NFT #1344498 locked on UNCX
  (lock #1104) to ~2027-08-04.
- Small public float. Live figures: [vektes.com/#supply](https://vektes.com/#supply) and [vektes.com/vesting](https://vektes.com/vesting).
