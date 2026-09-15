# Vektes Protocol — Features

Vektes is a neutral, on-chain **settlement primitive** for final, scheduled, deduplicated payments on
Ethereum. Platforms embed it to settle real payments with finality; end users can also use it directly via
the app.

**Status legend:** 🟢 **Live** (Ethereum mainnet) · v1 `0xd055…E8B7` (live, retired — no new transfers) · **v2 `0x1340…Ad34` — CertiK-audited (`audit-2.6.0`, final 2026-09-11), deployed 2026-09-11**

---

## Core settlement primitives — 🟢 live (in both v1 and v2)

- **Multi-asset transfers** — native ETH, USDC, USDT, and other curated ERC-20s.
- **Unique transaction codes + deduplication** — every transfer carries a per-recipient code; the contract rejects any reuse (no duplicate payments).
- **Instant transfers** — `settlementDate = 0` delivers in the same transaction.
- **Scheduled / time-locked transfers** — funds held until a chosen settlement date (Net-30, payroll, milestones) with no third-party escrow.
- **Sender finality (irrevocability)** — once sent, a payment can't be cancelled, reversed, or redirected by the sender. Eliminates chargebacks.
- **Recipient rejection** — the recipient may decline a pending transfer, auto-refunding the sender.
- **Tiered protocol fees by monthly volume** — the fee tier is set by monthly USD volume (Chainlink-priced), with a **free tier under $10K/month per sender**.
- **Curated token whitelist** — standard ERC-20s only (fee-on-transfer / rebasing tokens excluded).
- **Fee-on-transfer-safe accounting** — credits the *actual* balance received (balance-delta), so the contract stays solvent.
- **Oracle safety** — per-feed Chainlink staleness bounds and positive-price checks.
- **Pausable** — new transfers can be paused in an emergency; **exit paths never trap locked funds**.
- **Two-step ownership** — `Ownable2Step`, owned by a **2-of-3 Gnosis Safe**.

### v1 fee & claim model — 🟢 live
- **Fee charged in $VEK**, separate from the principal (recipient receives 100%); 50% burned, 50% to treasury.
- **Pull-based claim** — the recipient calls `claim()` (or `batchClaim()`) after the settlement date.

---

## New & improved in v2 — 🟢 live on mainnet (CertiK-audited, deployed 2026-09-11)

| Area | Feature | What it adds |
|---|---|---|
| §1 | **Permissionless push-release** | After the date, **anyone** can `release()` funds to the fixed recipient — no more "forgot to claim." `releaseMany()` batches many at once; the recipient may `reject` any time before release. An **undeliverable** payout never reverts or strands funds: un-pushable **native ETH is wrapped to WETH and delivered** to the recipient, and a frozen/blocklisted **ERC-20 is credited for pull-withdrawal** (`withdraw`) — so one bad recipient can't lock its escrow or revert a batch. |
| §5 | **In-kind fees + buy-and-burn** | The fee is taken in the **asset being sent** (stablecoin/ETH), not $VEK — users never need to hold $VEK. Fees accrue per-token and are swept to the treasury; $VEK is bought back and burned **off-chain**, giving buy-pressure + deflation without the friction. |
| §7 | **Fee-exempt assets** | Owner-flagged tokens skip the oracle and fee entirely → **free $VEK-to-$VEK** transfers with zero oracle risk. |
| §4 | **One-signature sends** | `sendWithPermit` (EIP-2612) — a single signed action instead of approve-then-send; richer events for off-chain reconciliation. |
| §9 | **Sender date-shortening** | The sender can bring a scheduled date **earlier only** (never later) — accelerate a payment without weakening finality. |
| §10 | **Claim-by-link (no recipient address)** | Send to a shareable **link/code** instead of a wallet address; the recipient claims to any wallet they choose. **Front-run-safe** (the payout address is bound into an EIP-712 signature) with an **expiry → sender-reclaim** path so a lost link isn't lost funds. |
| §11 | **Airdrop campaigns** | Fund one pool under a shared link and let many recipients each claim a **fixed amount, once per wallet** — no recipient wallets collected upfront. Supports top-ups and reclaim of the remainder. |
| §12 | **Recurring allowance (card / direct-debit)** | **Crypto autopay**: the customer authorises once, the merchant charges a **fixed amount each period** from the customer's wallet. **Charge upfront or on a date** (a future start = **free trial**); a **required end date** (app default ~1 year) that the sender can **extend/renew** anytime; **cancel anytime**. Collection is **resumable** — a declined/short cycle retries next time, just like a card — with a per-contract **`maxArrears` grace cap** so a long-dormant order can never be drained in bulk. A sender **hard-cancel forfeits** unclaimed periods (advance-payment model — charge promptly). It's **debit, not credit** (funds must exist; no chargebacks). ERC-20 only. |

**v2 launch posture:** deployed **fee-free** (all tiers 0 bps), so in-kind fees + buy-and-burn stay dormant until switched on. Same 2-of-3 Safe owner; the **$VEK token, vesting, and liquidity are unchanged** (no token migration, no holder disruption) — v2 is a new settlement contract that receives new flow while v1 drains naturally.

---

## $VEK token & ecosystem

- **$VEK** — fixed **1,000,000,000** supply, no mint function, `ERC20Permit`, burnable. Team/insider allocation vested (1-yr cliff + 3-yr linear, UNCX); liquidity locked 12 months.
- **Market** — Uniswap v3 VEK/USDT pool.
- **Security** — CertiK-audited: v1 `audit-1.1.0` (0 Critical / 0 Major, 2026-07-30) and v2 `audit-2.6.0` (0 Critical / 0 Major, 6 Resolved / 1 Acknowledged, final 2026-09-11).
- **Apps** — public dApp at **app.vektes.com**; **Alaru** is the first integrating platform (settles gig-work payouts through Vektes).

---

## Scope: a primitive, not a product

Vektes deliberately **excludes** arbitration/dispute resolution, milestones/partial payments, streaming,
identity/KYC, and refunds-on-non-delivery — these require trusted parties and belong at the **platform layer**
(e.g. Alaru provides disputes, milestones, identity, and fiat rails, settling final payments through Vektes).
For bare-protocol use with an untrusted counterparty, Vektes is **finality-only**.

**Deferred to a later v2.x:** mandatory hashlock (a claim-secret / 2FA) on *all* transfers; a Timelock +
pause-only Guardian governance layer.
