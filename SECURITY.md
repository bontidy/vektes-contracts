# Security Notes — Vektes Protocol

This document records the static-analysis triage and the accepted-risk rationale for the
Vektes contracts. It is intended as context for external auditors. For roles, ownership, and
governance, see [`GOVERNANCE.md`](GOVERNANCE.md); scope and invariants are documented in the
contract NatSpec.

## Audits

External audit reports are **public** — link each one here and keep the status current.

| Firm | Scope | Audited commit / tag | Date | Report | Status |
|---|---|---|---|---|---|
| **CertiK** | `VektesProtocol`, `VektesToken`, `VektesVesting` | `audit-1.1.0` | 2026-07-30 | [Final](https://skyharbor.certik.com/shared-report/d03cb7fb-cc0a-4903-b60c-77cc6efec458) | ✅ Final — 7 Resolved / 3 Acknowledged |

**CertiK final result (2026-07-30):** 10 findings — 0 Critical, 0 Major, 2 Centralization, 3 Medium,
3 Minor, 2 Informational; **7 Resolved, 3 Acknowledged, 0 Declined**. All code findings
(VEK-03…08, VEK-10) are **Resolved**. The 3 acknowledged are operational/by-design: VEK-01
(token distribution) and VEK-02 (owner privileges) are centralization items, and VEK-11 (native
instant-transfer gas griefing — no fund loss) is informational.

> **CertiK note on VEK-02:** the Sepolia Safe currently has **one signer**. For full mitigation
> (not just acknowledgement), CertiK recommends a **⅔ / ⅗ multisig + ~48h Timelock + a public
> link disclosing signers/timelock**. Tracked as pre-mainnet hardening in `GOVERNANCE.md`.

- **Bug bounty:** _TBD_ (e.g. Immunefi) — link when live.
- Audits are two rounds: initial report → fixes → re-review/final report.

## CertiK remediation → final dispositions (2026-07-30)

CertiK's final status is the last column (verbatim from the report).

| ID | Sev | Finding | Resolution | CertiK final |
|---|---|---|---|---|
| VEK-03 | Med | Vesting `scheduleId` collision (same-block dup overwrites, locks tokens) | id includes `scheduleIds.length` nonce + existence check | ✅ Resolved |
| VEK-04 | Med | FoT tokens under-deliver on outbound vs. recorded amount | curated whitelist (standard tokens only); **open-token mode removed** | ✅ Resolved |
| VEK-05 | Med | Rebasing tokens can undercollateralize scheduled transfers | same (rebasing tokens not whitelisted; open mode removed) | ✅ Resolved |
| VEK-06 | Min | No `vestingDuration > cliffDuration` check | require added | ✅ Resolved |
| VEK-07 | Min | Volume/fee computed from nominal (not received) for FoT | `usdValue` now derived from actual `received` | ✅ Resolved |
| VEK-08 | Min | Single global `stalePriceThreshold` for all feeds | per-feed threshold (`mapping`), set in `setPriceFeed` | ✅ Resolved |
| VEK-10 | Info | Misleading fee-unit comments (code was correct) | comments corrected | ✅ Resolved |
| VEK-11 | Info | Native instant-transfer `.call` gas griefing (no fund loss) | Acknowledged — documented; no fixed-gas cap by design (would break contract recipients) | 🟡 Acknowledged |
| VEK-01 | Cent | Initial token distribution | Mainnet allocations to the multisig / vesting (UNCX) are on-chain and verifiable | 🟡 Acknowledged |
| VEK-02 | Cent | Owner privileges | Multisig owner (Safe `0x6ec2…06BeF`, done) + disclosure ([`GOVERNANCE.md`](GOVERNANCE.md)); **⅔/⅗ + Timelock + public link still pending** (Safe is 1-signer today) | 🟡 Acknowledged |

*(Numbering follows CertiK's final report: the preliminary "VEK-09" native gas-griefing item is
**VEK-11** in the final; there is no VEK-09 in the final numbering.)*

> An audit is a point-in-time expert review, **not** a guarantee that the code is free of bugs.

## Tooling

- **Slither** `0.11.5` — `slither . --exclude-dependencies --filter-paths "node_modules|mocks"`.
  Re-run after the fee-in-$VEK / slippage-cap / pause / Ownable2Step changes: no new findings
  (`reentrancy-benign` and `unindexed-event-address` from the first pass are now resolved).
- **Mythril** — run via its Docker image in CI (`docker run -v $PWD:/t mythril/myth analyze /t/<flattened>.sol`);
  it does not build on Python 3.14 locally. Not yet run.
- Compiler: Solidity `0.8.28`, `evmVersion: cancun`, optimizer 200 runs, `viaIR: true`
- Test suite: 99 passing; `VektesProtocol.sol` at ~98% statement / 100% function coverage,
  including randomized invariant/fuzz tests (solvency, fee bounds, dedup, claim-once).

## Primary controls

- **`ReentrancyGuard`** on every state-changing external entry point (`send`, `sendNative`, `claim`, `batchClaim`).
- **Checks-Effects-Interactions**: `claim`/`batchClaim` set `claimed = true` before the payout; `rejectTransfer` sets `cancelled = true` before refunding; `send`/`sendNative` write bookkeeping (counters) before outbound transfers.
- **`Pausable`** emergency stop on *inflows* only (`send`/`sendNative`); exit paths stay open. **`SafeERC20`** for non-standard tokens.
- **Curated token whitelist only** (open-token mode removed in `audit-1.1.0`; standard ERC-20s only, no fee-on-transfer/rebasing) plus a **required USD price feed per token** with positivity + **per-feed** staleness guards.

## Slither findings — triage

| Detector | Location | Disposition |
|---|---|---|
| `reentrancy-eth` | `batchClaim` | **Mitigated.** Function is `nonReentrant`; each transfer's `claimed` flag is set before its payout. Flag arises from Slither's cross-iteration analysis + non-guarded `view` funcs (`getTransfer`/`isClaimable`), which cannot be exploited under the guard. |
| `reentrancy-benign` | `sendNative` | **Mitigated.** `nonReentrant` guards the function; outbound calls go to `BURN_ADDRESS` (no code) and the owner-set `treasury`. Counters now written before interactions; the scheduled-path record write remains after fee distribution but is unreachable for reentry under the guard. |
| `calls-loop` / `low-level-calls` | `batchClaim`, native sends | **Accepted.** Native ETH requires `.call`; in `batchClaim` all calls target `msg.sender` (the claimer) only, so no third-party griefing, and the loop is bounded by the caller's own input. |
| `timestamp` | settlement comparisons | **Accepted by design.** Settlement dates are inherently `block.timestamp`-based; sub-minute validator drift is immaterial to Net-30/Net-60-scale timelocks. |
| `unused-return` | `_toUsd6` → `latestRoundData()` | **Accepted.** Only `answer` and `updatedAt` are consumed; both are validated (`InvalidPrice`, `StalePrice`). `roundId`/`answeredInRound` are not required under current Chainlink guidance. |
| `unindexed-event-address` | `TreasuryUpdated`, `TokenSupportUpdated` | **Fixed.** Address parameters are now `indexed`. |
| `naming-convention` | `_treasury`, `_burnPercentage` params | **Accepted.** Leading-underscore setter params are consistent with the constructor style across the codebase. |
| `cache-array-length` | fee-tier loops | **Accepted.** `feeTiers` has 4 elements; caching yields negligible gas. |

## Known design considerations (for audit)

1. **Oracle trust & decimals.** Fee tiers depend on owner-registered Chainlink feeds. `_toUsd6`
   uses `Math.mulDiv` (512-bit intermediate) and the token's own `decimals()`. Tokens whose
   `decimals()` is extreme (≥ ~77) would revert on `10 ** decimals`; such tokens are not
   expected to be whitelisted.
2. **Fee-on-transfer / rebasing tokens — not supported.** `send` credits the *actual balance
   received* (`balanceOf` delta) and derives volume/fee from it, so inbound accounting stays
   solvent. But **outbound** delivery of FoT tokens still under-sends vs. the recorded amount
   (CertiK VEK-04), and rebasing can undercollateralize scheduled transfers (VEK-05). These are
   handled by policy: the **open-token mode was removed** and only **standard ERC-20s** are
   whitelisted. (The $VEK fee token is likewise a standard, owner-set token.)
3. **Fees are charged in $VEK.** Protocol fees are computed in USD, converted to $VEK via the
   fee token's feed, and pulled from the sender separately. Recipients always receive the full
   transfer amount. Free-tier transfers require no $VEK; paid-tier transfers revert
   (`FeeTokenNotSet` / `PriceFeedNotSet`) if the fee token/feed is unconfigured. A manipulated
   $VEK feed can only distort the (tiny, capped) fee — never principal — and senders can bound
   it with a **`maxFeeVek` slippage cap** on `send`/`sendNative` (quoted by `previewFee`, which
   mirrors the actual charge), fully neutralizing over-charge from the sender's side.
4. **Pause never traps funds.** `pause` blocks `send`/`sendNative` (new inflows) only;
   `claim`, `batchClaim`, and `rejectTransfer` remain callable while paused so users can
   always exit.
5. **Volume self-inclusion.** A transfer's own USD value is counted toward the sender's monthly
   volume before its fee tier is selected (intended behavior).
6. **Vesting cliff semantics.** With `cliffDuration = 0` and a non-zero `initialRelease`, linear
   vesting begins at `startTime` (so a sliver accrues immediately beyond the TGE amount).
7. **Governance.** Admin functions use **`Ownable2Step`** (accept-based handoff). Ownership on
   Sepolia is held by a Gnosis Safe multisig; a fast Guardian-pause role split is a planned
   pre-mainnet hardening.
8. **Recipient rejection.** `rejectTransfer` lets the *recipient only* decline a pending
   (unclaimed) scheduled transfer, refunding the original sender. The sender can never
   cancel, reverse, or redirect. This intentionally relaxes the earlier "no cancellation
   whatsoever" property to a **sender-irrevocable / recipient-declinable** model. Guarded by
   `nonReentrant` and CEI (`cancelled` set before the refund); `claim`/`batchClaim`/
   `isClaimable` all honor the `cancelled` flag to prevent any double-spend.

## Recommended pre-mainnet steps

- Independent professional audit(s) and an Immunefi bug bounty.
- Foundry/Echidna stateful invariant fuzzing (solvency, claim-once, dedup, fee bounds).
- Move ownership to a multisig + timelock.
