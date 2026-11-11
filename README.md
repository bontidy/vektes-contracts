# Vektes Protocol — Smart Contracts

[![tests](https://github.com/bontidy/vektes-contracts/actions/workflows/test.yml/badge.svg)](https://github.com/bontidy/vektes-contracts/actions/workflows/test.yml)
[![coverage](https://img.shields.io/badge/coverage-~98%25-brightgreen)](#security)
[![v2 audit](https://img.shields.io/badge/v2%20audit-CertiK%20audit--2.6.0%20final-1f6feb)](SECURITY.md#audits)
[![mainnet](https://img.shields.io/badge/mainnet-v2%20live-2ea043)](MAINNET.md)
[![testnet](https://img.shields.io/badge/testnet-Sepolia%20live-8250df)](TESTNET.md)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Solidity](https://img.shields.io/badge/solidity-0.8.28-363636)](hardhat.config.js)

> The settlement layer for on-chain payments. Every transfer is final.

Vektes is a neutral, non-custodial **settlement primitive** on Ethereum. It adds wire-transfer-style
guarantees to ordinary token transfers — **deduplication** (a per-recipient code makes double-sends
impossible), **settlement scheduling** (hold funds until a chosen date), **sender-irrevocability**, and
**recipient rejection** of scheduled transfers before release. Platforms embed it to settle real payments with finality;
end users can also use it directly.

**📋 [FEATURES.md](FEATURES.md)** — the full, current feature list.

## Versions

| Version | Contract | Status |
|---|---|---|
| **v2** — current | `VektesProtocolV2.sol` | **Live on Ethereum mainnet** at [`0x1340cf73cbF9d62eDfC7ECCea49aCdbA420EAd34`](https://etherscan.io/address/0x1340cf73cbF9d62eDfC7ECCea49aCdbA420EAd34#code) (deployed 2026-09-11). CertiK-audited at tag `audit-2.6.0` (final 2026-09-11: 6 Resolved / 1 Acknowledged, no open Critical or Major findings). Standalone — no shared state or migration with v1. Also on Sepolia → [TESTNET.md](TESTNET.md). |
| **v1** — legacy | `VektesProtocol.sol` | **Live on Ethereum mainnet** at `0xd0554A67…E8B7`, immutable, retired (no new transfers). CertiK-audited (0 Critical / 0 Major). No new integrations. |

The `$VEK` token and vesting are unchanged across versions (no token migration).

## Contracts

| Contract | Description |
|----------|-------------|
| `VektesProtocol.sol` | v1 settlement protocol (legacy, retired) — transfers, pull-to-claim, fee-in-$VEK |
| `VektesProtocolV2.sol` | v2 settlement protocol — permissionless release, in-kind fees, claim-by-link, airdrops, recurring subscriptions |
| `VektesToken.sol` | `$VEK` token (1B fixed supply, ERC-20 + ERC-2612 permit, burnable) |
| `VektesVesting.sol` | Token vesting with cliff + linear schedules |
| `mocks/` | Test doubles (ERC-20, ERC-2612 permit token, fee-on-transfer token, Chainlink aggregator) |

## What v2 adds

- **§1 Permissionless release** — scheduled transfers are pushed to the fixed recipient by *anyone* on/after
  the settlement date (no "forgot to claim"); `releaseMany` batches. `reject` (recipient-only) stays open any
  time **before release**, before or after the date. Replaces v1's `claim`/`batchClaim`. An undeliverable
  payout never reverts: native ETH falls back to WETH, an ERC-20 is credited for `withdraw`.
- **§5 In-kind fees** — any fee is taken in the **asset being sent** (never `$VEK`), so users never need to
  hold `$VEK`; fees accrue per-token and can only be swept to the treasury. An immutable `MAX_FEE_BPS` caps
  every tier at 1%. Any `$VEK` buy-and-burn from swept fees would happen **off-chain** (no DEX router in the
  escrow contract).
- **§7 Fee-exempt assets** — owner-flagged tokens skip the oracle and fee entirely; `$VEK` is fee-exempt.
- **§4 One-signature sends** — `sendWithPermit` (EIP-2612).
- **§9 Shorten settlement date** — the sender may bring a scheduled date *earlier* only.
- **§10 Claim-by-link** — send to a shareable, signature-verified link instead of an address (front-run-safe;
  expiry → sender-reclaim).
- **§11 Airdrop campaigns** — one funded link, many recipients each claim a fixed amount, once per wallet.
- **§12 Recurring subscriptions** — crypto **card-on-file / direct-debit**: authorise once, the merchant
  charges a fixed amount each period. Immediate or scheduled first charge (a future start = free trial),
  required + extendable term, **resumable** collection (a declined cycle retries), a `maxArrears` grace cap
  (older cycles lapse — no bulk drain), and sender cancel. Debit, not credit; ERC-20 only.

Current posture: **fee-free** (all tiers 0 bps on mainnet) — no fee is charged until the owner Safe enables a tier.

## Quick Start

```bash
npm install            # install dependencies
npm run compile        # compile contracts
npm run test           # run the full test suite
REPORT_GAS=true npm run test   # with gas reporting
npm run test:coverage  # coverage

npx hardhat node       # local chain (separate terminal)
npm run deploy:local   # deploy to it
npm run deploy:sepolia # deploy to Sepolia testnet
```

Solidity **0.8.28**, `viaIR`, optimizer 200 runs, `evmVersion: cancun`.

## Setup

1. Copy `.env.example` to `.env`.
2. Fill in your RPC URLs, a deploy key, and (for token deployment) the allocation addresses.
3. `npm install`.

`.env` is git-ignored; never commit real keys. Deploy from a throwaway key and hand ownership to the
2-of-3 Gnosis Safe (`Ownable2Step`).

## Fees (v2)

**All fee tiers are 0 bps on mainnet today — transfers are free.** The table is the standard schedule the
owner Safe *could* enable via `updateFeeTier`; the contract caps any tier at **1%** (`MAX_FEE_BPS`, immutable).

Tiers are keyed to the **sender's rolling ~30-day USD volume** (Chainlink-priced, used only for tiering).

| Monthly volume (per sender) | Standard rate (not active) | On-chain today |
|---|---|---|
| ≤ $10,000 | 0% (free) | 0 |
| ≤ $100,000 | 0.005% | 0 |
| ≤ $1,000,000 | 0.01% | 0 |
| > $1,000,000 | 0.02% | 0 |

Any fee is taken **in the asset being transferred** (`fee = amount × feeBps / 100_000`); the recipient
receives `amount − fee`. Fee-exempt tokens (`$VEK`) are never charged.

Quote the exact fee with `previewFee(sender, token, amount)` and pass it (or the 1% ceiling) as the
per-call **`maxFee`**. `maxFee` is a **strict cap: `0` means "accept no fee"**, not "no cap"; the call reverts
`FeeExceedsMax` if the fee would exceed it. See the [fee model docs](https://vektes.com/docs/fee-model.html).

*Legacy v1 (retired) charged fees separately in `$VEK`, 50% burned / 50% treasury; that model does not apply to v2.*

**Supported tokens** are a curated allowlist of standard ERC-20s (fee-on-transfer / rebasing tokens excluded),
plus native ETH via `sendNative`.

## Token (`$VEK`)

- **Supply:** fixed 1,000,000,000 — no mint function, ever. ERC-20 + ERC-2612 permit, burnable.
- **On the protocol:** a supported, fee-exempt settlement asset in v2. Protocol fees are not paid in `$VEK`.

On-chain distribution (the chain is authoritative; live figures at [vektes.com/#supply](https://vektes.com/#supply)):

| Holder | % | Tokens | Lock |
|---|---|---|---|
| Treasury reserve — 2-of-3 Safe `0xBdCD…0207` | ~74% | ~739.9M | Multisig-held, not time-locked |
| Team & insider vesting — UNCX | 25% | 250M | 1-yr cliff to 2027-08-04, then linear to 2030-08-04 |
| Liquidity — Uniswap v3 VEK/USDT | ~0.95% | ~9.5M | UNCX LP lock to ~2027-08-04 |
| Public float | <0.1% | — | — |

*The six-bucket split in early drafts of the whitepaper was never deployed.*

## Security

- `ReentrancyGuard` on every state-changing external entry point; checks-effects-interactions throughout.
- `SafeERC20`; balance-delta accounting (fee-on-transfer-safe); per-feed Chainlink staleness checks.
- `Pausable` emergency stop — **exit paths never trap locked funds**.
- Two-step ownership (`Ownable2Step`), owned by a 2-of-3 Gnosis Safe. Custom errors for gas efficiency.

See [`SECURITY.md`](SECURITY.md) for the threat model, static-analysis triage, and the
[**Audits**](SECURITY.md#audits) table. **Status: v2 CertiK-audited (final 2026-09-11, tag `audit-2.6.0`;
all code findings resolved, the centralisation finding acknowledged). v1 audited at `audit-1.1.0`.**

## Deployment order

1. Deploy `VektesToken` (mainnet: full supply minted to the Safe).
2. Deploy `VektesVesting` (with the token address); create the team/treasury/advisor schedules.
3. Deploy the settlement protocol (`VektesProtocol` / `VektesProtocolV2`) with the treasury address.
4. Register supported tokens + Chainlink price feeds.
5. Transfer ownership to the Safe (`Ownable2Step` — the Safe calls `acceptOwnership`).

## License

[MIT](LICENSE)
