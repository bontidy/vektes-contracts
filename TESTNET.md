# Testnet — Vektes v2 on Sepolia

VektesProtocolV2 (pending mainnet re-audit) is live on **Ethereum Sepolia** so you can try the v2 flows —
**subscriptions**, **claim-by-link**, airdrops, scheduled transfers — before mainnet. Fee-free, with
open-mint test tokens. **Testnet only; not audited; will be redeployed for mainnet.**

## Addresses (Sepolia · chainId 11155111)

| Contract | Address |
|---|---|
| **VektesProtocolV2** | [`0x7Bc4bA8b1595E86D8A3A10856D786980Eda454a8`](https://sepolia.etherscan.io/address/0x7Bc4bA8b1595E86D8A3A10856D786980Eda454a8#code) |
| **tUSDC** (test USDC, 6 dec, open mint) | [`0x41Db6B337619Ec18baf593d65E4C5C28920d589E`](https://sepolia.etherscan.io/address/0x41Db6B337619Ec18baf593d65E4C5C28920d589E#writeContract) |
| **tUSDT** (test USDT, 6 dec, open mint) | [`0x5bF20bB537f2A8ad6F11DDb7FBF31c9A8e1E7A15`](https://sepolia.etherscan.io/address/0x5bF20bB537f2A8ad6F11DDb7FBF31c9A8e1E7A15#writeContract) |

All three are **source-verified** on Sepolia Etherscan (use the **Contract → Write** tab to interact).
Config: **all fee tiers 0 bps** (fee-free); native ETH + both stables wired to Sepolia Chainlink feeds
(`ETH/USD`, `USDC/USD`) with a generous staleness window.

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
3. **Charge it:** from the **recipient** account → protocol → Write → `claimAllowance(sender, recipient, txCode)`.
   Do it again after a `periodLength` elapses to collect the next cycle. Cancel with `cancelAllowance`,
   renew/extend with `extendAllowance`.

## Try claim-by-link (§10)

- `createClaimable(token, amount, txCode, claimAddr, expiry)` locks funds to a one-time key; the holder of
  that key signs and calls `claimTo(...)` to any address (front-run-safe). See the docs / contract NatSpec.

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
- **Not the mainnet deployment.** v2 is pending CertiK re-audit; the mainnet contract will be a fresh deploy
  owned by the 2-of-3 Gnosis Safe.
- A friendly demo UI for these flows is in progress — for now the verified Etherscan **Write** tabs are the
  interface.
