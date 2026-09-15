# Vektes Protocol — Smart Contracts

[![tests](https://github.com/bontidy/vektes-contracts/actions/workflows/test.yml/badge.svg)](https://github.com/bontidy/vektes-contracts/actions/workflows/test.yml)
[![coverage](https://img.shields.io/badge/coverage-~98%25-brightgreen)](#security)
[![v1 audit](https://img.shields.io/badge/v1%20audit-CertiK%200%20crit%20%2F%200%20major-1f6feb)](SECURITY.md#audits)
[![v2 audit](https://img.shields.io/badge/v2%20audit-CertiK%200%20crit%20%2F%200%20major-1f6feb)](SECURITY.md#audits)
[![testnet](https://img.shields.io/badge/testnet-Sepolia%20live-8250df)](TESTNET.md)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Solidity](https://img.shields.io/badge/solidity-0.8.28-363636)](hardhat.config.js)

> The settlement layer for on-chain payments. Every transfer is final.

Vektes is a neutral, non-custodial **settlement primitive** on Ethereum. It adds wire-transfer-style
guarantees to ordinary token transfers — **deduplication** (a per-recipient code makes double-sends
impossible), **settlement scheduling** (hold funds until a chosen date), **sender-irrevocability**, and
**recipient rejection** of pending transfers. Platforms embed it to settle real payments with finality;
end users can also use it directly.

**📋 [FEATURES.md](FEATURES.md)** — the full, current feature list.

## Versions

| Version | Contract | Status |
|---|---|---|
| **v2** — current | `VektesProtocolV2.sol` | **Live on Ethereum mainnet** at [`0x1340cf73cbF9d62eDfC7ECCea49aCdbA420EAd34`](https://etherscan.io/address/0x1340cf73cbF9d62eDfC7ECCea49aCdbA420EAd34#code) (deployed 2026-09-11). CertiK-audited at tag `audit-2.6.0` (0 Critical / 0 Major, final 2026-09-11). Standalone — no shared state or migration with v1. Also on Sepolia → [TESTNET.md](TESTNET.md). |
| **v1** — legacy | `VektesProtocol.sol` | **Live on Ethereum mainnet** at `0xd0554A67…E8B7`, immutable, retired (no new transfers). CertiK-audited (0 Critical / 0 Major). No new integrations. |

The `$VEK` token and vesting are unchanged across versions (no token migration).

## Contracts

| Contract | Description |
|----------|-------------|
| `VektesProtocol.sol` | v1 settlement protocol (live) — transfers, pull-to-claim, fee-in-$VEK |
| `VektesProtocolV2.sol` | v2 settlement protocol — permissionless release, in-kind fees, claim-by-link, airdrops, recurring subscriptions |
| `VektesToken.sol` | `$VEK` utility token (1B fixed supply, ERC-20 + ERC-2612 permit, burnable) |
| `VektesVesting.sol` | Token vesting with cliff + linear schedules |
| `mocks/` | Test doubles (ERC-20, ERC-2612 permit token, fee-on-transfer token, Chainlink aggregator) |

## What v2 adds

- **§1 Permissionless release** — scheduled transfers are pushed to the fixed recipient by *anyone* on/after
  the settlement date (no "forgot to claim"); `releaseMany` batches. `reject` (recipient-only) is tightened to
  strictly before the date. Replaces v1's `claim`/`batchClaim`.
- **§5 In-kind fees + buy-and-burn** — the fee is taken in the **asset being sent** (not `$VEK`), so users
  never need to hold `$VEK`; fees accrue per-token and are swept to the treasury, and `$VEK` is bought back and
  burned **off-chain** (no DEX router in the escrow contract).
- **§7 Fee-exempt assets** — owner-flagged tokens skip the oracle and fee entirely (e.g. free `$VEK`↔`$VEK`).
- **§4 One-signature sends** — `sendWithPermit` (EIP-2612).
- **§9 Shorten settlement date** — the sender may bring a scheduled date *earlier* only.
- **§10 Claim-by-link** — send to a shareable, signature-verified link instead of an address (front-run-safe;
  expiry → sender-reclaim).
- **§11 Airdrop campaigns** — one funded link, many recipients each claim a fixed amount, once per wallet.
- **§12 Recurring subscriptions** — crypto **card-on-file / direct-debit**: authorise once, the merchant
  charges a fixed amount each period. Immediate or scheduled first charge (a future start = free trial),
  required + extendable term, **resumable** collection (a declined cycle retries), a `maxArrears` grace cap
  (older cycles lapse — no bulk drain), and sender cancel. Debit, not credit; ERC-20 only.

Launch posture: **fee-free** (all tiers 0 bps) — fees + buy-and-burn stay dormant until switched on.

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

## Fees

Fees are tiered by the **sender's rolling ~30-day volume** (Chainlink-priced), with a **free tier under
$10K/month**. The recipient always receives the full transfer amount.

| Monthly volume (per sender) | Rate |
|---|---|
| ≤ $10,000 | 0% (free) |
| ≤ $100,000 | 0.005% |
| ≤ $1,000,000 | 0.01% |
| > $1,000,000 | 0.02% |

- **v1 (live):** the fee is charged in **`$VEK`**, separately from the principal; 50% burned / 50% treasury.
- **v2:** the fee is taken **in the asset being transferred** (no `$VEK` needed to transact); it accrues
  on-chain and is swept to the treasury, and `$VEK` is bought back and burned off-chain.

Quote the exact fee with `previewFee(sender, token, amount)` and pass a per-transaction **`maxFee`** cap so a
moved/manipulated feed can never over-charge (`0` = no cap).

**Supported tokens** are a curated allowlist of standard ERC-20s (fee-on-transfer / rebasing tokens excluded),
plus native ETH via `sendNative`.

## Token (`$VEK`)

- **Supply:** fixed 1,000,000,000 — no mint function, ever. ERC-20 + ERC-2612 permit, burnable.
- **Uses:** protocol-fee utility (v1), governance, ecosystem incentives.

| Allocation | % | Tokens | Vesting |
|---|---|---|---|
| Community & Ecosystem | 40% | 400M | 10% TGE, 4yr linear |
| Treasury / DAO | 25% | 250M | 6mo cliff, 3yr linear |
| Founding Team | 15% | 150M | 1yr cliff, 3yr linear |
| Liquidity | 10% | 100M | at launch |
| Early Supporters | 7% | 70M | 25% TGE, 1yr linear |
| Advisors | 3% | 30M | 1yr cliff, 2yr linear |

## Security

- `ReentrancyGuard` on every state-changing external entry point; checks-effects-interactions throughout.
- `SafeERC20`; balance-delta accounting (fee-on-transfer-safe); per-feed Chainlink staleness checks.
- `Pausable` emergency stop — **exit paths never trap locked funds**.
- Two-step ownership (`Ownable2Step`), owned by a 2-of-3 Gnosis Safe. Custom errors for gas efficiency.

See [`SECURITY.md`](SECURITY.md) for the threat model, static-analysis triage, and the
[**Audits**](SECURITY.md#audits) table. **Status: v1 and v2 both CertiK-audited (0 Critical / 0 Major);
v2 final report 2026-09-11 (tag `audit-2.6.0`).**

## Deployment order

1. Deploy `VektesToken` (with the 6 allocation addresses).
2. Deploy `VektesVesting` (with the token address); create the team/treasury/advisor schedules.
3. Deploy the settlement protocol (`VektesProtocol` / `VektesProtocolV2`) with the treasury address.
4. Register supported tokens + Chainlink price feeds.
5. Transfer ownership to the Safe (`Ownable2Step` — the Safe calls `acceptOwnership`).

## License

[MIT](LICENSE)
