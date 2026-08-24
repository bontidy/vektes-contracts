const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time, loadFixture } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

// Deterministic LCG so any failure reproduces exactly (no Math.random).
function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}
const pick = (rng, arr) => arr[Math.floor(rng() * arr.length)];
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1));

describe("VektesProtocol — invariants (randomized)", function () {
  async function fixture() {
    const signers = await ethers.getSigners();
    const [owner] = signers;
    const senders = signers.slice(1, 4);
    const recipients = signers.slice(4, 7);

    const MockToken = await ethers.getContractFactory("MockERC20");
    const usdc = await MockToken.deploy("USD Coin", "USDC", 6);
    await usdc.waitForDeployment();

    const VektesProtocol = await ethers.getContractFactory("VektesProtocol");
    const protocol = await VektesProtocol.deploy(owner.address);
    await protocol.waitForDeployment();
    await protocol.setTokenSupport(await usdc.getAddress(), true);

    const MockAgg = await ethers.getContractFactory("MockV3Aggregator");
    const feed = await MockAgg.deploy(8, 1_00000000); // $1.00
    await feed.waitForDeployment();
    await protocol.setPriceFeed(await usdc.getAddress(), await feed.getAddress(), 86400);

    // $VEK fee token + USD feed ($1). Protocol fees are charged in $VEK.
    const vek = await MockToken.deploy("Vektes", "VEK", 18);
    await vek.waitForDeployment();
    const vekFeed = await MockAgg.deploy(8, 1_00000000);
    await vekFeed.waitForDeployment();
    await protocol.setFeeToken(await vek.getAddress());
    await protocol.setPriceFeed(await vek.getAddress(), await vekFeed.getAddress(), 86400);

    for (const s of senders) {
      await usdc.mint(s.address, ethers.parseUnits("100000000", 6));
      await usdc.connect(s).approve(await protocol.getAddress(), ethers.MaxUint256);
      await vek.mint(s.address, ethers.parseUnits("100000000", 18));
      await vek.connect(s).approve(await protocol.getAddress(), ethers.MaxUint256);
    }
    return { protocol, usdc, vek, senders, recipients };
  }

  it("holds solvency, fee bounds, dedup and claim-once over a random op sequence", async function () {
    const { protocol, usdc, senders, recipients } = await loadFixture(fixture);
    const rng = makeRng(0xc0ffee);
    const usdcAddr = await usdc.getAddress();
    const pAddr = await protocol.getAddress();

    // Model of scheduled (locked) obligations the contract must be able to pay.
    const obligations = new Map(); // key -> { sender, recipient, txCode, net, claimed }
    let outstanding = 0n; // Σ unclaimed scheduled net amounts
    let codeCounter = 0;

    // Solvency invariant: the contract's USDC balance exactly backs its obligations.
    async function assertSolvency() {
      expect(await usdc.balanceOf(pAddr)).to.equal(outstanding);
    }

    for (let i = 0; i < 80; i++) {
      const roll = rng();

      if (roll < 0.5) {
        // Scheduled send -> creates an obligation.
        const sender = pick(rng, senders);
        const recipient = pick(rng, recipients);
        const amount = ethers.parseUnits(String(randInt(rng, 1, 5000)), 6);
        const txCode = ethers.encodeBytes32String("F-" + codeCounter++);
        const settle = (await time.latest()) + randInt(rng, 1, 10) * 86400;

        await protocol.connect(sender).send(usdcAddr, recipient.address, amount, txCode, settle);

        const t = await protocol.getTransfer(sender.address, recipient.address, txCode);
        expect(t.amount).to.equal(amount); // full amount owed to recipient (no skim; fee is in $VEK)

        const key = `${sender.address}|${recipient.address}|${txCode}`;
        obligations.set(key, { sender, recipient, txCode, net: t.amount, claimed: false });
        outstanding += t.amount;
      } else if (roll < 0.75) {
        // Instant send -> passes through; solvency (locked balance) unchanged.
        const sender = pick(rng, senders);
        const recipient = pick(rng, recipients);
        const amount = ethers.parseUnits(String(randInt(rng, 1, 5000)), 6);
        const txCode = ethers.encodeBytes32String("I-" + codeCounter++);

        const before = await usdc.balanceOf(recipient.address);
        await protocol.connect(sender).send(usdcAddr, recipient.address, amount, txCode, 0);
        const received = (await usdc.balanceOf(recipient.address)) - before;
        expect(received).to.equal(amount); // recipient gets the full amount
      } else if (roll < 0.9) {
        // Advance time and claim a settled obligation, if any.
        await time.increase(randInt(rng, 1, 4) * 86400);
        const open = [...obligations.values()].filter((o) => !o.claimed);
        if (open.length) {
          const o = pick(rng, open);
          if (await protocol.isClaimable(o.sender.address, o.recipient.address, o.txCode)) {
            const before = await usdc.balanceOf(o.recipient.address);
            await protocol.connect(o.recipient).claim(o.sender.address, o.txCode);
            expect((await usdc.balanceOf(o.recipient.address)) - before).to.equal(o.net);

            o.claimed = true;
            outstanding -= o.net;

            // claim-once: a second claim must revert.
            await expect(
              protocol.connect(o.recipient).claim(o.sender.address, o.txCode)
            ).to.be.revertedWithCustomError(protocol, "AlreadyClaimed");
          }
        }
      } else {
        // Dedup: reusing an existing (sender, recipient, code) triple must revert.
        const existing = [...obligations.values()][0];
        if (existing) {
          await expect(
            protocol
              .connect(existing.sender)
              .send(usdcAddr, existing.recipient.address, ethers.parseUnits("1", 6), existing.txCode, 0)
          ).to.be.revertedWithCustomError(protocol, "DuplicateTransactionCode");
        }
      }

      await assertSolvency();
    }

    // Drain: warp past every settlement date, claim all, contract must end empty.
    await time.increase(30 * 86400);
    for (const o of obligations.values()) {
      if (!o.claimed) {
        await protocol.connect(o.recipient).claim(o.sender.address, o.txCode);
        o.claimed = true;
        outstanding -= o.net;
      }
    }
    expect(outstanding).to.equal(0n);
    expect(await usdc.balanceOf(pAddr)).to.equal(0n);
  });

  it("always delivers the full amount; $VEK fee stays within the 0.02% max tier", async function () {
    const { protocol, usdc, vek, senders, recipients } = await loadFixture(fixture);
    const rng = makeRng(0x1234abcd);
    const usdcAddr = await usdc.getAddress();
    const sender = senders[0];
    const recipient = recipients[0];
    let codeCounter = 0;

    for (let i = 0; i < 40; i++) {
      const amount = ethers.parseUnits(String(randInt(rng, 1, 2_000_000)), 6);
      const txCode = ethers.encodeBytes32String("M-" + codeCounter++);
      const rBefore = await usdc.balanceOf(recipient.address);
      const vBefore = await vek.balanceOf(sender.address);

      await protocol.connect(sender).send(usdcAddr, recipient.address, amount, txCode, 0);

      // Recipient always receives the FULL amount — no USDC is ever skimmed.
      expect((await usdc.balanceOf(recipient.address)) - rBefore).to.equal(amount);

      // Fee is charged in $VEK and never exceeds 0.02% of USD value.
      // usd6 == amount (USDC 6-dec @ $1); $VEK @ $1 -> scale USD(6-dec) to VEK(18-dec) by 1e12.
      const feeVek = vBefore - (await vek.balanceOf(sender.address));
      const maxFeeVek = ((amount * 20n) / 100000n) * (10n ** 12n);
      expect(feeVek <= maxFeeVek).to.equal(true);
    }
  });
});
