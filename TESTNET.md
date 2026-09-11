# Testnet — Vektes v2 on Sepolia

VektesProtocolV2 is live on **Ethereum Sepolia** so you can try the v2 flows — **subscriptions**,
**claim-by-link**, airdrops, scheduled transfers — before mainnet. Fee-free, with open-mint test tokens.
This deployment is the **CertiK-audited code** (tag `audit-2.6.0`, final report 2026-09-11), redeployed
2026-09-11. **Testnet only; mock tokens; the mainnet contract is a separate deploy owned by the Safe.**

## Addresses (Sepolia · chainId 11155111)

| Contract | Address |
|---|---|
| **VektesProtocolV2** (`audit-2.6.0`) | [`0x9322b811895Ed1384C1381f830c67Faa659c863A`](https://sepolia.etherscan.io/address/0x9322b811895Ed1384C1381f830c67Faa659c863A#code) |
| **tUSDC** (test USDC, 6 dec, open mint) | [`0xC1B62247Bb45cBE871318572db795ef88E0876F1`](https://sepolia.etherscan.io/address/0xC1B62247Bb45cBE871318572db795ef88E0876F1#writeContract) |
| **tUSDT** (test USDT, 6 dec, open mint) | [`0x45785DBEf68B4F8080ac4ee7961F29c80da5e7B9`](https://sepolia.etherscan.io/address/0x45785DBEf68B4F8080ac4ee7961F29c80da5e7B9#writeContract) |
| WETH (Sepolia canonical, used for the native deliver-or-credit fallback) | `0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14` |

All three are **source-verified** on Sepolia Etherscan (use the **Contract → Write** tab to interact).
Config: **all fee tiers 0 bps** (fee-free); native ETH + both stables wired to Sepolia Chainlink feeds
(`ETH/USD`, `USDC/USD`) with a generous staleness window.

> The previous testnet deployment `0x7Bc4bA8b…54a8` (pre-audit `audit-2.3.0` code, one-arg constructor,
> older function signatures) is superseded — don't build against it.

## What changed at `audit-2.6.0` (if you integrated against the old testnet)

- **Constructor** is `(treasury, weth)`.
- **`maxFee` is a strict cap** (in the transfer asset) on every fee-bearing call; `0` no longer means
  "no cap". `send`/`sendNative` keep a no-`maxFee` overload; **`createClaimable`, `createClaimableNative`,
  `createCampaign`, `topUpCampaign` and `claimAllowance` now take a trailing `uint256 maxFee`**.
  Protocol-wide ceiling `MAX_FEE_BPS = 1000` (1%).
- **Deliver-or-credit:** a payout that can't be pushed never reverts — native ETH is wrapped to **WETH**
  and delivered; an ERC-20 the token won't deliver is credited and pulled with `withdraw(token, to)`.
  Contract beneficiaries must be able to hold WETH or call `withdraw`.
- **Reject any time before release**; claims/campaigns reject once `expiry` has passed (reclaim only).

## Get test funds

1. **Sepolia ETH** for gas — any faucet (e.g. `sepoliafaucet.com`, Google Cloud Web3 faucet).
2. **Test stablecoins** — the mocks have **open mint**. On the tUSDC (or tUSDT) Etherscan page →
   **Write Contract** → `mint(to, amount)`:
   - `to` = your address
   - `amount` = raw units (6 decimals) → **`1000000000`** = 1,000 tUSDC.

## Try a subscription (§12) via Etherscan

1. **Approve** the protocol to pull tUSDC: on tUSDC → Write → `approve(spender, amount)` with
   `spender =` the protocol address, `amount =` a large number (e.g. `100000000000`).
2. **Create the plan:** on the protocol → Write → `createAllowance`:
   - `token` = tUSDC address
   - `recipient` = the merchant address (any address you control as the payee)
   - `amountPerPeriod` = e.g. `10000000` (10 tUSDC)
   - `periodLength` = seconds per cycle — use a **short value like `300`** (5 min) to see cycles quickly
   - `startTime` = `0` (charge immediately) or a future Unix time (a free trial)
   - `endTime` = a future Unix time **after** startTime (required) — e.g. a year out
   - `maxArrears` = `3` (max cycles that can be caught up; older ones lapse)
   - `txCode` = any unique 32-byte value, e.g. `0x0000…0001`
3. **Charge it:** from the **recipient** account → protocol → Write → `claimAllowance(sender, recipient, txCode, maxFee)`
   (`maxFee` = the most fee you'll accept, in token units — with fees at 0 bps, `0` works).
   Do it again after a `periodLength` elapses to collect the next cycle. Cancel with `cancelAllowance`,
   renew/extend with `extendAllowance`.

## Try claim-by-link (§10)

- `createClaimable(token, amount, txCode, claimAddr, expiry, maxFee)` locks funds to a one-time key; the
  holder of that key signs and calls `claimTo(...)` to any address (front-run-safe) **before `expiry`**;
  after expiry only the sender's `reclaim` works. See the docs / contract NatSpec.

## Reproduce this deployment

```bash
# set SEPOLIA_RPC_URL + a funded PRIVATE_KEY in .env, then:
npm ci
npm run deploy:sepolia-demo
```

`scripts/deploy-sepolia-demo.js` deploys the protocol + open-mint `tUSDC`/`tUSDT`, wires native ETH and both
stables to the real Sepolia Chainlink feeds, and launches fee-free — writing the addresses to
`deployment-sepolia.json`. It's Sepolia-only by design (treasury = deployer; mock, open-mint tokens).

## Notes

- **Testnet only.** Mock tokens are open-mint and worthless; the deployer is the temporary owner/treasury.
- **Not the mainnet deployment.** The mainnet v2 contract is a separate deploy of the same `audit-2.6.0`
  code, owned by the 2-of-3 Gnosis Safe — see `MAINNET.md` for the live address.
- A friendly demo UI for these flows is in progress — for now the verified Etherscan **Write** tabs are the
  interface.
