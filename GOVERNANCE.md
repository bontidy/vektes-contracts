# Governance & Ownership — Vektes Protocol

## Current state (Ethereum mainnet)

All contracts use OpenZeppelin **`Ownable2Step`** and are owned by the **2-of-3 Gnosis Safe**
`0xBdCDb466c70E21A985E7eA02Be6E838aD5c00207` (signers `0x72780cEd…2D2111c`, `0x583226F5…13Ed19CD`,
`0xAE9a0F44…2AF99f6c3`). No single key can act alone. Addresses and handoff transactions: [`MAINNET.md`](MAINNET.md).

| Contract | onlyOwner functions |
|---|---|
| `VektesProtocolV2` (current, `0x1340…Ad34`) | `updateFeeTier`, `setFeeExempt`, `setTreasury`, `withdrawFees`, `setTokenSupport`, `setPriceFeed`, `setStalePriceThreshold`, `pause`, `unpause` |
| `VektesProtocol` (v1, retired, `0xd055…E8B7`) | `updateFeeTier`, `setTreasury`, `setBurnPercentage`, `setTokenSupport`, `setPriceFeed`, `setStalePriceThreshold`, `setFeeToken`, `pause`, `unpause` |
| `VektesVesting` | `createSchedule`, `revoke` (not used for the insider lock, which is on UNCX) |
| `VektesToken` | *(none — `Ownable2Step` is inert; no owner-gated logic)* |

## Privileged-roles disclosure — v2 (CertiK VEV-01 / VEK-02)

**What the owner CAN do on v2:**

- Set fee tiers (`updateFeeTier`) — **never above 1%** (`MAX_FEE_BPS`, immutable). All tiers are 0 today.
- Flag tokens fee-exempt (`setFeeExempt`; `$VEK` is exempt), and whitelist tokens and their Chainlink feeds
  and staleness thresholds (`setTokenSupport`, `setPriceFeed`, `setStalePriceThreshold`).
- Set the fee destination (`setTreasury`) and sweep **accrued fees only**, **only to `treasury()`**
  (`withdrawFees`).
- Pause / unpause **new commitments** (`pause`/`unpause`).

**What the owner CANNOT do (hard limits in code):**

- Cannot reverse, cancel, redirect, delay or claw back any committed transfer, claim-link, campaign or
  allowance, and cannot touch user escrow (only `accruedFees` can be swept).
- Cannot upgrade the contract (non-upgradeable), mint $VEK (no mint function), or rescue arbitrary tokens.
- Cannot trap funds by pausing — `release`, `releaseMany`, `reject`, `claimTo`, `claimCampaign`, `reclaim`,
  `reclaimCampaign`, `withdraw`, `claimAllowance` and `cancelAllowance` stay open while paused.
- Cannot charge a sender more than the `maxFee` that sender passed, or more than 1%.

**Open hardening:** a ~48h **Timelock** on owner actions, and optionally a pause-only **Guardian** role
(CertiK's recommendation; acknowledged, not yet implemented). Tracked below under "The pause tradeoff".

## How ownership is handed to the Safe

This is the procedure used for every deployment (done for mainnet v1 and v2). No signer can act
unilaterally; every admin action needs a threshold of signatures.

### Steps

1. **Create the Safe** at <https://app.safe.global> on the target network with your signer set
   and threshold. Copy the Safe address.
2. Put it in `.env`:
   ```env
   MULTISIG_ADDRESS=0xYourGnosisSafeAddress
   ```
3. **Check current owners** (optional):
   ```bash
   npm run check-owners -- --network sepolia
   ```
4. **Initiate the transfer** (the deployer signs three `transferOwnership` txs). Contracts use
   **`Ownable2Step`**, so this only sets a *pending* owner — ownership does not move yet:
   ```bash
   npm run transfer-ownership -- --network sepolia
   ```
   The script refuses to target an address with no code (guards against EOA/typo); override
   with `FORCE=1` only if you truly intend an EOA owner.
5. **Accept from the Safe** — from the multisig, call `acceptOwnership()` on **each** contract
   (Safe UI → New transaction → Transaction Builder). Only after acceptance does ownership move.
6. **Verify** with `npm run check-owners` (shows owner + any pending) and execute one admin call
   (e.g. `setStalePriceThreshold` to its current value) from the Safe to confirm control.

## The pause tradeoff

`pause()`/`unpause()` become multisig actions, so **emergency pause is only as fast as your
signers can gather a threshold of signatures**. Note that pausing **cannot trap user funds** —
every exit path (on v2: `release`, `reject`, `claimTo`, `reclaim`, `withdraw`, etc.; on v1: `claim`,
`batchClaim`, `rejectTransfer`) remains callable while paused, so recipients can always be paid and senders
can always be refunded; pause only blocks *new* commitments.
Mitigations for pause latency:

- Keep an **on-call subset** of signers reachable, or use a **lower threshold** Safe dedicated
  to pausing.
- **Future hardening (not yet implemented):** split roles via `AccessControl` — a fast, low-
  threshold **Guardian** that can *only* pause, plus a higher-bar/timelocked **admin** for
  parameter changes. This keeps emergency response instant while making privileged parameter
  changes deliberate. Open hardening item.

## Caveats

- Contracts use **`Ownable2Step`**: a transfer must be *accepted* by the new owner, so a
  mistyped `MULTISIG_ADDRESS` cannot brick control (an unaccepted transfer is a no-op until
  acceptance and can be re-pointed). Still double-check the address.
- `VektesToken`'s ownership is **inert** (no owner-gated functions). You may transfer it for
  consistency or **renounce** it; either is safe.
- Renouncing ownership of `VektesProtocolV2`/`VektesProtocol`/`VektesVesting` would permanently disable all admin
  functions (including `pause`) — do **not** renounce those unless that is explicitly intended.
