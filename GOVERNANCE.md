# Governance & Ownership — Vektes Protocol

## Current state

All three contracts (`VektesProtocol`, `VektesToken`, `VektesVesting`) use OpenZeppelin
**`Ownable2Step`**. On Sepolia (`audit-1.1.0`) ownership is held by a **Gnosis Safe multisig**
(`0x6ec24b860551a3491fDb9E4AD78C5Ca751106BeF`) — no single EOA controls fee parameters, price
feeds, treasury, or pause. The mainnet Safe will be a higher-threshold multisig (see below).

Owner-gated functions:

| Contract | onlyOwner functions |
|---|---|
| `VektesProtocol` | `updateFeeTier`, `setTreasury`, `setBurnPercentage`, `setTokenSupport`, `setPriceFeed`, `setStalePriceThreshold`, `setFeeToken`, `pause`, `unpause` |
| `VektesVesting` | `createSchedule`, `revoke` |
| `VektesToken` | *(none — `Ownable2Step` is inert; no owner-gated logic)* |

## Privileged-roles disclosure (CertiK VEK-02)

Public, plain-language disclosure of every privileged capability and who holds it.

**Who holds the keys.** The `owner` of all three contracts is the **Gnosis Safe multisig**
(Sepolia: `0x6ec24b860551a3491fDb9E4AD78C5Ca751106BeF`; mainnet Safe + signer set published
before launch). Handoff uses `Ownable2Step` (the Safe must call `acceptOwnership()`), so a
mistyped target can never brick control.

**What the owner CAN do:**

- Set fee tiers (`updateFeeTier`), the fee token (`setFeeToken`), the treasury address
  (`setTreasury`), and the burn split (`setBurnPercentage`).
- Whitelist tokens (`setTokenSupport`) and register/adjust their Chainlink price feeds and
  staleness thresholds (`setPriceFeed`, `setStalePriceThreshold`).
- Pause / unpause **new inflows** (`pause`/`unpause`).
- Create and revoke vesting schedules (`createSchedule`, `revoke` — revoke returns only the
  *unvested* remainder).

**What the owner CANNOT do (hard limits in code):**

- Cannot reverse, cancel, redirect, or claw back any submitted transfer (sender-irrevocable).
- Cannot seize or move users' locked/scheduled funds, or mint $VEK (no mint function exists).
- Cannot trap funds by pausing — `claim`, `batchClaim`, and `rejectTransfer` stay open while
  paused; pause only blocks *new* `send`/`sendNative`.
- Cannot set a fee above the top tier; senders can further bound it per-transfer with
  `maxFeeVek`.

**Planned hardening (pre-mainnet):** add a **Timelock** on parameter changes (public delay
between queue and execution) plus an `AccessControl` split — a fast, low-threshold **Guardian**
that can *only* pause, and a higher-bar/timelocked **admin** for parameter changes. Tracked
below under "The pause tradeoff".

## Target: multisig owner (Gnosis Safe)

Move ownership of all three contracts to a **Gnosis Safe** multisig (e.g. **3-of-5**). No signer
can act unilaterally; every admin action needs a threshold of signatures.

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
   (e.g. `setBurnPercentage`) from the Safe to confirm control.

## The pause tradeoff

`pause()`/`unpause()` become multisig actions, so **emergency pause is only as fast as your
signers can gather a threshold of signatures**. Note that pausing **cannot trap user funds** —
`claim`, `batchClaim`, and `rejectTransfer` remain callable while paused, so recipients can
always withdraw and senders can always be refunded; pause only blocks *new* transfers.
Mitigations for pause latency:

- Keep an **on-call subset** of signers reachable, or use a **lower threshold** Safe dedicated
  to pausing.
- **Future hardening (not yet implemented):** split roles via `AccessControl` — a fast, low-
  threshold **Guardian** that can *only* pause, plus a higher-bar/timelocked **admin** for
  parameter changes. This keeps emergency response instant while making privileged parameter
  changes deliberate. Tracked as a pre-mainnet item.

## Caveats

- Contracts use **`Ownable2Step`**: a transfer must be *accepted* by the new owner, so a
  mistyped `MULTISIG_ADDRESS` cannot brick control (an unaccepted transfer is a no-op until
  acceptance and can be re-pointed). Still double-check the address.
- `VektesToken`'s ownership is **inert** (no owner-gated functions). You may transfer it for
  consistency or **renounce** it; either is safe.
- Renouncing ownership of `VektesProtocol`/`VektesVesting` would permanently disable all admin
  functions (including `pause`) — do **not** renounce those unless that is explicitly intended.
