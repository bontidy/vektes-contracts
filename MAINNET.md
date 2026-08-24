# Vektes Protocol — Ethereum Mainnet Deployment

Deployed **2026-07-31** from the CertiK-audited `audit-1.1.0` code (final report: 0 Critical/Major,
7 Resolved / 3 Acknowledged). Same source + compiler settings as the audited build.

## Contracts (Ethereum mainnet, chainId 1)

| Contract | Address | Etherscan |
|---|---|---|
| **VEK Token** | `0xb4fa28e9dBA552dF8a55579Bc9494f0F7486d215` | [verified](https://etherscan.io/address/0xb4fa28e9dBA552dF8a55579Bc9494f0F7486d215#code) |
| **Vesting** | `0xcC77f6D5A6669DFf68d111D5caDf87a71d6568dc` | [verified](https://etherscan.io/address/0xcC77f6D5A6669DFf68d111D5caDf87a71d6568dc#code) |
| **Protocol** | `0xd0554A67EB0438a28A31adFc8D4CfBb4ec50E8B7` | [verified](https://etherscan.io/address/0xd0554A67EB0438a28A31adFc8D4CfBb4ec50E8B7#code) |

## Governance

- **Owner:** Gnosis Safe **2-of-3** multisig `0xBdCDb466c70E21A985E7eA02Be6E838aD5c00207`
  (signers `0x72780cEd…2D2111c`, `0x583226F5…13Ed19CD`, `0xAE9a0F44…2AF99f6c3`).
- Handoff via `Ownable2Step` (deployer → Safe transfer, Safe accepts). Verify with
  `npm run verify-accept-mainnet`.
- **Pending pre-mainnet-hardening (CertiK VEK-02):** a ~48h Timelock + public signer/timelock
  disclosure. The 2-of-3 Safe satisfies the "≥⅔ multisig" part.

## Launch configuration

- **Fees: free launch.** All fee tiers set to **0 bps** (`FREE_LAUNCH`), so every transfer is free
  and no `$VEK` price oracle is required. Paid tiers (0.005 / 0.01 / 0.02%) can be restored later by
  the Safe via `updateFeeTier`, once a `$VEK/USD` feed exists.
- **Supported assets at launch:** native **ETH**, **USDC**, **USDT** (Chainlink USD feeds wired;
  ETH/USD staleness 7200s, stablecoins 90000s). Additional tokens need `setTokenSupport` + a feed.
- **Token supply:** fixed 1,000,000,000 VEK, minted once to the Safe (no mint function). Distribution
  is executed *from* the Safe — fund vesting, seed liquidity, etc. — and is on-chain / verifiable.

## Distribution — next steps (from the Safe)

The entire supply currently sits in the Safe. To execute the plan: seed the liquidity pool, and fund
`VektesVesting` by approving it and calling `createSchedule` per beneficiary (team/advisors/early
supporters), so those allocations vest on-chain. **The public token-distribution page is still
pending securities-counsel review before publishing.**
