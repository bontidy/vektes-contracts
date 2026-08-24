# Vektes Protocol - Smart Contracts

> The settlement layer for the internet. Every transfer is final.

## Overview

Vektes Protocol is a Layer 2 payment network featuring:
- **Unique transaction codes** - User-provided dedup keys (per-recipient) to prevent duplicate payments
- **Settlement dates** - Time-locked transfers that release on a specified date
- **Tiered protocol fees** - Free under $10K/month, scaling fees above
- **Multi-asset support** - USDC, ETH, WETH, and any ERC-20
- **Recipient-only rejection** - Senders can never cancel; a recipient may decline a pending transfer, refunding the sender

## Contracts

| Contract | Description |
|----------|-------------|
| `VektesProtocol.sol` | Core settlement protocol with transfers, claims, fees |
| `VektesToken.sol` | $VEK utility token (1B fixed supply, ERC-20) |
| `VektesVesting.sol` | Token vesting with cliff + linear schedules |
| `mocks/MockERC20.sol` | Test token for development |

## Quick Start

```bash
# Install dependencies
npm install

# Compile contracts
npm run compile

# Run tests
npm run test

# Run tests with gas reporting
REPORT_GAS=true npm run test

# Run coverage
npm run test:coverage

# Deploy to local hardhat network
npx hardhat node  # (in separate terminal)
npm run deploy:local

# Deploy to Sepolia testnet
npm run deploy:sepolia
```

## Setup

1. Copy `.env.example` to `.env`
2. Fill in your RPC URLs, private key, and allocation addresses
3. Run `npm install`

## Architecture

```
Sender                          VektesProtocol                    Recipient
  |                                  |                              |
  |-- send(token, to, amount, ------>|                              |
  |       txCode, settlementDate)    |                              |
  |                                  |-- [if instant] transfer ---->|
  |                                  |-- [if scheduled] lock funds  |
  |                                  |                              |
  |                                  |<---- claim(sender, txCode) --|
  |                                  |-- [if settled] release ----->|
```

## Fee Tiers

| Monthly Volume (per sender) | Protocol Fee |
|-----------------------------|-------------|
| $0 - $10,000 | 0% (free) |
| $10,000 - $100,000 | 0.005% |
| $100,000 - $1,000,000 | 0.01% |
| $1,000,000+ | 0.02% |

**Fees are charged in $VEK** (converted from the transfer's USD value via the $VEK price feed),
pulled from the sender separately — the recipient always receives the full transfer amount.
Senders can quote the exact fee with `previewFee(...)` and pass a **`maxFeeVek` slippage cap** to
`send`/`sendNative` (`0` = no cap), so a moved/manipulated feed can never pull more $VEK than
agreed. Fee split: 50% to a burn address / 50% to treasury (split is a governance parameter).

### Fee flow for integrators (notify → approve → send)

A dApp should surface the $VEK fee to the sender *before* they sign, and let them approve or
cancel. The contract supports this:

1. **Quote** — call `previewFee(sender, token, amount)` to get the exact $VEK fee (it mirrors
   what `send` will charge, including the current transfer's own tier).
2. **Show & confirm** — display the fee (and that the recipient gets the full amount); the user
   approves or declines in the UI.
3. **Allowance** — ensure the sender has approved the protocol to spend at least that much $VEK.
4. **Send with a cap** — call the 6-arg `send`/4-arg `sendNative` passing `maxFeeVek` (e.g. the
   quote + a small tolerance). If the feed moved past the cap between quote and execution, the
   tx reverts (`FeeExceedsMax`) instead of over-charging.

## Token ($VEK)

- **Total Supply:** 1,000,000,000 (1 Billion)
- **Type:** Fixed supply (ERC-20 Burnable)
- **Standard:** ERC-20 + ERC-2612 (Permit)
- **Uses:** Paying protocol fees (settlement), network gas, governance

### Allocation

| Category | % | Tokens | Vesting |
|----------|---|--------|---------|
| Community & Ecosystem | 40% | 400M | 10% TGE, 4yr linear |
| Treasury / DAO | 25% | 250M | 6mo cliff, 3yr linear |
| Founding Team | 15% | 150M | 1yr cliff, 3yr linear |
| Liquidity | 10% | 100M | Available at launch |
| Early Supporters | 7% | 70M | 25% TGE, 1yr linear |
| Advisors | 3% | 30M | 1yr cliff, 2yr linear |

## Security

- ReentrancyGuard on all state-changing functions
- SafeERC20 for non-standard token compatibility
- Pausable emergency stop
- Custom errors for gas efficiency
- No sender cancellation; only the recipient can reject a pending transfer (funds refund to sender)

See [`SECURITY.md`](SECURITY.md) for the threat model, static-analysis triage, and the
[**Audits**](SECURITY.md#audits) table (report links go there once complete). **Status: v1 audited
by CertiK; v2 pending re-audit — see `SECURITY.md`.**

## Deployment Order

1. Deploy `VektesToken` with 6 allocation addresses
2. Deploy `VektesVesting` with token address
3. Create vesting schedules for team/treasury/advisors
4. Deploy `VektesProtocol` with treasury address
5. Whitelist supported tokens (or enable open support)
6. Unpause protocol

## License

MIT
